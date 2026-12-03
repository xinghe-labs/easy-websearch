#!/usr/bin/env node
/**
 * easy-websearch research — multi-round evidence collector.
 * Zero npm dependencies. Node >= 18.
 *
 * Collects structured evidence (NOT a summary — the agent writes the answer):
 *   1. Decomposes the question into sub-queries (agent-provided or rule-based)
 *   2. Runs parallel searches across the engine pool
 *   3. Fetches top pages per sub-query (title + first chars as evidence)
 *   4. Compiles a cross-hit annotated evidence pack
 *
 * Usage:
 *   node scripts/research.mjs "question" [options]
 *
 * Options:
 *   --queries "q1,q2,…"   explicit sub-queries (agent-provided, best quality)
 *   --depth 2             pages to fetch per sub-query (default 2)
 *   --lang zh|en          language boost
 *   --since 7d            time window for the searches (see search --help)
 *   --max-searches 8      search budget cap (default 8)
 *   --max-fetches 12      fetch budget cap (default 12)
 *   --timeout 8           per-engine timeout (seconds)
 *   --json                machine-readable output
 *   --direct              bypass proxy for all requests
 */
import {
  ENGINES, availableEngines, normalizeUrl, setForceDirect, engineBenched,
} from "./search.mjs";
import { fetchReadable } from "./page.mjs";
import { fuseResults, dedupeNearDuplicates, diversifyByDomain, assessEvidenceQuality, assessConfidence } from "./fuse.mjs";
import { isOffTopicScrapedHit } from "./rank.mjs";
import { smartTruncate, stripForgedMarkers, truncateText, estimateTokens, redactSecrets, fenceUntrusted } from "./safe-text.mjs";
import { cacheGet, cacheSet, cacheEnabled } from "./cache.mjs";
import { classifyFailure } from "./cooldown.mjs";
import { parseTimeRange, daysOf } from "./time-range.mjs";


// ────────────────────────────────────────────── CLI ──
const argv = process.argv.slice(2);
const USAGE = 'Usage: node scripts/research.mjs "question" [--queries "q1,q2,q3"] [--depth 2] [--lang zh] [--since 7d] [--max-searches 8] [--max-fetches 12] [--excerpt-chars 2000] [--no-cache] [--json]';
const flags = { queries: "", depth: 2, lang: "", since: "", maxSearches: 8, maxFetches: 12, timeout: 8, json: false, direct: false, excerptChars: 2000, noCache: false };
const rest = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  // --help must never be treated as a question: it would launch a full
  // research run against the literal word "--help".
  if (a === "--help" || a === "-h") { console.log(USAGE); process.exit(0); }
  if (a === "--queries") flags.queries = argv[++i] || "";
  else if (a === "--depth") flags.depth = parseInt(argv[++i], 10) || 2;
  else if (a === "--lang") flags.lang = argv[++i] || "";
  else if (a === "--since") flags.since = argv[++i] || "";
  else if (a === "--max-searches") flags.maxSearches = parseInt(argv[++i], 10) || 8;
  else if (a === "--max-fetches") flags.maxFetches = parseInt(argv[++i], 10) || 12;
  else if (a === "--timeout") flags.timeout = parseInt(argv[++i], 10) || 8;
  else if (a === "--excerpt-chars") flags.excerptChars = parseInt(argv[++i], 10) || 2000;
  else if (a === "--no-cache") flags.noCache = true;
  else if (a === "--json") flags.json = true;
  else if (a === "--direct") flags.direct = true;
  else rest.push(a);
}
const question = rest.join(" ").trim().replace(/^["']+|["']+$/g, "");
if (!question) {
  console.error(USAGE);
  process.exit(2);
}

if (flags.noCache) process.env.EASY_WEB_SEARCH_NO_CACHE = "1";
// One window object for every sub-search: research is where "latest" matters
// most, and the quality gate can only vouch for freshness if the searches were
// actually filtered.
flags.time = parseTimeRange(flags.since);
if (flags.direct || process.env.EASY_WEB_SEARCH_DIRECT === "1") setForceDirect(true);


// ─────────────────────────────── sub-query generation ──
function defaultSubQueries(q) {
  const subs = [q];
  const cjk = /[\u4e00-\u9fa5]/.test(q);
  // English keyword extraction for cross-language coverage
  const ascii = q.match(/[A-Za-z][A-Za-z0-9+#./ _-]{2,}/g);
  if (ascii && ascii.length && !/^[a-zA-Z0-9\s]+$/.test(q.trim())) {
    const en = ascii.map(s => s.trim()).filter(s => s.length >= 3);
    if (en.length) subs.push(en.join(" "));
  }
  // CJK → EN or EN → CJK variant
  if (cjk) {
    // Add a "什么/如何" variant for Chinese queries
    if (!/什么|如何|怎么|为什么/.test(q)) subs.push(`${q} 是什么`);
    if (!/教程|入门|使用/.test(q)) subs.push(`${q} 教程`);
  } else {
    if (!/tutorial|how to|guide/.test(q.toLowerCase())) subs.push(`${q} tutorial`);
    if (!/best|comparison|review/.test(q.toLowerCase())) subs.push(`${q} best practices`);
  }
  return subs.slice(0, 6);
}

const subQueries = flags.queries
  ? flags.queries.split(",").map(s => s.trim()).filter(Boolean).slice(0, 6)
  : defaultSubQueries(question);

const budget = { searches: 0, fetches: 0, fetch_failures: 0, cache_hits: 0, tokens: 0 };
const evidence = [];       // per-sub-query results
const urlHits = new Map(); // url → { engines: Set, count }

// ─────────────────────────────────────────── searching ──
async function runSearch(subQuery) {
  if (budget.searches >= flags.maxSearches) return null;
  budget.searches++;
  const engineCtx = { query: subQuery, n: 5, days: daysOf(flags.time), time: flags.time, lang: flags.lang, timeout: flags.timeout * 1000, engines: "", json: true, site: [], excludeSite: [], direct: flags.direct, env: Object.fromEntries(Object.entries(process.env).filter(([k]) => k.endsWith('_API_KEY') || k === 'SEARXNG_BASE_URL')) };
  const engines = availableEngines("");
  const usable = engines.filter(name => {
    const e = ENGINES[name];
    if (!e) return false;
    if (typeof e === "object") {
      if (e.key && !process.env[e.key] && !e.optionalKey) return false;
      if (e.backup || e.auto) return false;
    }
    // A deep run is expensive; skip engines the search path already benched.
    return !engineBenched(name);
  });
  if (!usable.length) return { subQuery, results: [], engines_used: [] };

  const statuses = await Promise.all(usable.map(async (name) => {
    const e = ENGINES[name];
    const fn = typeof e === "function" ? e : e.fn;
    const t0 = Date.now();
    try {
      const results = await fn(engineCtx);
      return { name, ok: true, results, ms: Date.now() - t0 };
    } catch (err) {
      return { name, ok: false, results: [], ms: Date.now() - t0, error: redactSecrets(err.message), kind: classifyFailure(err) };
    }
  }));

  // RRF fusion — shared with the CLI so a research hit and a search hit rank
  // the same way. Then collapse near-duplicates, stop one site from owning
  // every slot, and drop off-topic scraped junk before the 8-hit cut, exactly
  // like the search main path.
  const fused = diversifyByDomain(
    dedupeNearDuplicates(fuseResults(statuses.filter(s => s.ok), { rrfK: 60 })),
    { maxPerDomain: 3 },
  )
    .filter(r => !isOffTopicScrapedHit(r, subQuery))
    .slice(0, 8)
    .map(r => ({ title: r.title, url: r.url, snippet: r.snippet, score: r.score, engines: r.engines }));
  for (const r of fused) {
    const norm = normalizeUrl(r.url);
    if (!urlHits.has(norm)) urlHits.set(norm, { engines: new Set(), count: 0 });
    const h = urlHits.get(norm);
    h.count++;
    for (const e of r.engines) h.engines.add(e);
  }
  return { subQuery, results: fused, engines_used: statuses.map(s => s.name) };
}

// ─────────────────────────────────────────── fetching ──
async function fetchPage(url) {
  if (budget.fetches >= flags.maxFetches) return null;
  // Cache first: a follow-up question on the same topic re-fetches the same
  // pages, and re-downloading them is slow and rate-limit bait. The key is the
  // normalised URL so a tracking-parameter variant hits the same cache entry.
  const cacheKey = `page:${normalizeUrl(url)}`;
  const cached = cacheGet(cacheKey);
  if (cached) {
    budget.cache_hits++;
    return { ...cached, cached: true };
  }
  budget.fetches++;
  try {
    // Same chain as `fetch.mjs` (direct → keyless readers → firecrawl → jina).
    // A bare direct fetch here meant an evidence pack routinely reported
    // "0 pages fetched" for sites that block datacenter IPs.
    const got = await fetchReadable(url, {
      timeout: Math.max(flags.timeout * 1500, 12000),
      maxChars: flags.excerptChars,
      direct: flags.direct,
    });
    if (!got.ok) return { url, ok: false, reason: redactSecrets(got.error || "fetch failed") };
    // Keep the head plus the blocks that mention the question, not just the
    // first N chars of a page whose answer is in the middle.
    // Clean the page's own forged framing before truncation: smartTruncate's
    // real "… [N chars omitted] …" marker is ours and must survive the fence.
    const excerpt = smartTruncate(stripForgedMarkers(got.content), flags.excerptChars, { query: question });
    const value = { url, ok: true, chars: got.chars, via: got.via, excerpt };
    // The page's own date is the only freshness evidence in the pack.
    if (got.date) {
      value.date = got.date;
      value.date_kind = got.date_kind;
    }
    cacheSet(cacheKey, value);
    return value;
  } catch (e) {
    // Page fetch errors carry URLs (and sometimes credentials in them) — mask.
    return { url, ok: false, reason: redactSecrets(e.message) };
  }
}

// ─────────────────────────────────────────── main loop ──
// Phase 1: parallel searches
const searchPromises = subQueries.map(q => runSearch(q));
const searchResults = await Promise.all(searchPromises);

// Phase 2: pick top URLs per sub-query → fetch
const fetchTargets = [];
const seen = new Set();
for (const sr of searchResults.filter(Boolean)) {
  for (const r of sr.results.slice(0, flags.depth)) {
    const norm = normalizeUrl(r.url);
    if (seen.has(norm)) continue;
    seen.add(norm);
    fetchTargets.push(r.url);
  }
}
const fetchResults = await Promise.all(fetchTargets.slice(0, flags.maxFetches).map(fetchPage));
// Count failures per fetch attempt (not per attachment: one URL can appear
// under several sub-queries).
for (const f of fetchResults) if (f && !f.ok) budget.fetch_failures++;

// Phase 3: attach fetch results to evidence. Key by the normalised URL so a
// clean URL and its tracking-parameter variant resolve to the same fetched page.
const fetchByUrl = new Map(fetchResults.filter(Boolean).map(f => [normalizeUrl(f.url), f]));
for (const sr of searchResults.filter(Boolean)) {
  for (const r of sr.results) {
    const f = fetchByUrl.get(normalizeUrl(r.url));
    if (f?.ok) {
      r.fetched = true;
      // Fence page text: it is attacker-controlled data, and a reader must be
      // able to tell where the tool's words end and the page's begin.
      // The body was pre-cleaned before truncation, so skip the second pass:
      // it would erase smartTruncate's real omitted-character count.
      r.content_excerpt = fenceUntrusted(f.excerpt, { source: r.url, sanitize: false });
      if (f.via) r.fetch_via = f.via;
      if (f.cached) r.from_cache = true;
      // The page's own date — the only freshness evidence in the pack.
      if (f.date) {
        r.date = f.date;
        r.date_kind = f.date_kind;
      }
      budget.tokens += estimateTokens(r.content_excerpt);
    }
    // A failed page fetch must be visible: the agent is told to read
    // content_excerpt, and its absence would otherwise be indistinguishable
    // from "this page had nothing".
    else if (f) { r.fetch_error = f.reason || "fetch failed"; }
  }
  evidence.push(sr);
}

// Phase 4: cross-hit analysis — agreement is counted per *engine*, not per
// sub-query: one engine returning a URL in three sub-queries is still one
// confirmation. Ties break on sub-query appearances, then URL, for determinism.
const crossHits = [...urlHits.entries()]
  .filter(([, h]) => h.engines.size >= 2)
  .map(([url, h]) => ({ url, engines: [...h.engines].sort(), count: h.engines.size, seen: h.count }))
  .sort((a, b) => {
    if (b.count !== a.count) return b.count - a.count;
    if (b.seen !== a.seen) return b.seen - a.seen;
    if (a.url === b.url) return 0;
    return a.url < b.url ? -1 : 1;
  })
  .slice(0, 15)
  .map(({ seen, ...hit }) => hit);

// ─────────────────────────────────────────── output ──
const quality = assessEvidenceQuality({ evidence, crossHits, fetchStats: { failures: budget.fetch_failures } });
const confidence = assessConfidence({
  statuses: evidence.map(e => ({ ok: (e.results || []).length > 0, name: e.subQuery })),
  results: evidence.flatMap(e => e.results || []),
});
const evidencePack = {
  question,
  sub_queries: subQueries,
  evidence,
  cross_hits: crossHits,
  budget_used: budget,
  // "Is this pack strong enough to write a cited answer from?" — answered
  // before the agent spends tokens reading excerpts.
  quality,
  confidence,
  cache_enabled: cacheEnabled(),
  coverage: {},
};
// Only present when a window was asked for, so the shape stays stable for
// callers that never use --since.
if (flags.time) evidencePack.time_window = flags.time;

// (coverage: per-engine hit contributions across the collected evidence)
const engineCounts = {};
for (const sr of evidence) {
  for (const r of sr.results || []) {
    for (const e of r.engines || []) engineCounts[e] = (engineCounts[e] || 0) + 1;
  }
}
evidencePack.coverage = engineCounts;

if (flags.json) {
  console.log(JSON.stringify(evidencePack, null, 2));
} else {
  console.log(`═══ research: ${question} ═══`);
  console.log(`子查询 ${subQueries.length} 个 · 搜索 ${budget.searches} 次 · 抓取 ${budget.fetches} 页 · 缓存命中 ${budget.cache_hits} · 交叉命中 ${crossHits.length} 个 URL`);
  console.log(`证据质量: ${quality.level}（${quality.sources} 个来源 / ${quality.domains} 个域名 / ${quality.fetched} 页正文）${quality.notes.length ? ` — ${quality.notes.join("；")}` : ""}\n`);
  for (const sr of evidence) {
    console.log(`── ${sr.subQuery} ──`);
    for (const r of (sr.results || []).slice(0, 5)) {
      console.log(`  ${r.title}`);
      let fetched = "";
      if (r.fetched) fetched = " 📄已抓取";
      else if (r.fetch_error) fetched = " ⚠抓取失败";
      console.log(`    ${r.url}  [${r.engines.join(", ")}]${fetched}`);
      if (r.snippet) console.log(`    ${truncateText(r.snippet, 120)}`);
    }
  }
  if (crossHits.length) {
    console.log(`\n── 交叉命中（多引擎共同认可）──`);
    for (const c of crossHits.slice(0, 5)) console.log(`  ${c.count}× ${c.url}`);
  }
  console.log(`预算: 搜索 ${budget.searches}/${flags.maxSearches} · 抓取 ${budget.fetches}/${flags.maxFetches}${budget.fetch_failures ? `（失败 ${budget.fetch_failures}）` : ""}`);
  console.log(`下一步: 将本证据包交给 agent 总结（结论需带 URL，冲突来源并列呈现）`);
}
