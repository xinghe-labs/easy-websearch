#!/usr/bin/env node
/**
 * easy-websearch research — multi-round evidence collector.
 * Zero npm dependencies. Node >= 18.
 *
 * Collects structured evidence (NOT a summary — the agent writes the answer):
 *   1. Decomposes the question into sub-queries (agent-provided or rule-based)
 *   2. Runs parallel searches across the engine pool (intent-routed, like search)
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
 *   --engine ddg,bing     comma-separated engine list (overrides the default pool)
 *   --site example.com    restrict to a domain (repeatable)
 *   --exclude-site foo.com  drop a domain (repeatable)
 *   --max-searches 8      search budget cap (default 8)
 *   --max-fetches 12      fetch budget cap (default 12)
 *   --timeout 8           per-attempt timeout for searches and page reads (seconds)
 *   --json                machine-readable output
 *   --direct              bypass proxy for all requests
 */
import {
  availableEngines, setForceDirect, engineBenched, makeRunner, recordCooldowns,
} from "./search.mjs";
import { applyKeyAliases, parseSinceFlag, parseTimeoutFlag, parseUnsignedInteger, resolveEngineName } from "./cli.mjs";
import { buildQuery, routeAuto } from "./query.mjs";
import { loadCooldowns, updateCooldowns } from "./state.mjs";
import { isEngineAvailable } from "./engines/registry.mjs";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fetchReadable, jinaUpstreamError, pageDateFields } from "./page.mjs";
import {
  fuseResults, filterBySite, researchResultUrlKey, pageUrlKey, dedupeNearDuplicates, diversifyByDomain,
  evidenceSourceUrl, assessEvidenceQuality, assessConfidence,
} from "./fuse.mjs";
import { isOffTopicScrapedHit } from "./rank.mjs";
import { smartTruncate, stripForgedMarkers, truncateText, estimateTokens, redactSecrets, fenceUntrusted, oneLine } from "./safe-text.mjs";
import { cacheGet, cacheSet, cacheEnabled } from "./cache.mjs";
import { daysOf } from "./time-range.mjs";


// ─────────────────────────────── pure helpers (import-safe) ──
/**
 * Attach fetch results by page URL, preserving host, format, and version while
 * sharing the fetch with tracking-parameter variants. Mutates the
 * result rows in place and returns the estimated token cost of the excerpts it
 * attached (the caller adds it to its budget).
 */
function attachFetchResults(searchResults, fetchResults) {
  const fetchByUrl = new Map((fetchResults || []).filter(Boolean).map((f) => [pageUrlKey(f.url), f]));
  let tokens = 0;
  for (const sr of searchResults || []) {
    for (const r of (sr && sr.results) || []) {
      const f = fetchByUrl.get(pageUrlKey(r.url));
      if (f && f.ok) {
        r.fetched = true;
        // Fence page text: it is attacker-controlled data, and a reader must be
        // able to tell where the tool's words end and the page's begin.
        // The body was pre-cleaned before truncation, so skip the second pass:
        // it would erase smartTruncate's real omitted-character count.
        r.content_excerpt = fenceUntrusted(f.excerpt, { source: f.final_url || r.url, sanitize: false });
        if (f.final_url && f.final_url !== r.url) r.final_url = f.final_url;
        if (f.via) r.fetch_via = f.via;
        if (f.cached) r.from_cache = true;
        Object.assign(r, pageDateFields(f));
        tokens += estimateTokens(r.content_excerpt);
      }
      // A failed page fetch must be visible: the agent is told to read
      // content_excerpt, and its absence would otherwise be indistinguishable
      // from "this page had nothing".
      else if (f) {
        r.fetch_error = f.reason || "fetch failed";
      }
    }
  }
  return tokens;
}

function evidenceHits(evidence) {
  const hits = new Map();
  for (const sr of evidence || []) {
    const seen = new Set();
    for (const r of sr?.results || []) {
      const source = evidenceSourceUrl(r);
      const key = pageUrlKey(source);
      if (!hits.has(key)) hits.set(key, { url: r.url, source, engines: new Set(), seen: 0 });
      const hit = hits.get(key);
      if (r.url === key) {
        hit.url = key;
        hit.source = source;
      }
      if (!seen.has(key)) hit.seen++;
      seen.add(key);
      for (const engine of r.engines || []) hit.engines.add(engine);
    }
  }
  return [...hits].map(([key, hit]) => ({ key, ...hit, engines: [...hit.engines].sort() }));
}

/**
 * Cross-hit analysis over a finished evidence pack. Agreement is counted per
 * *engine*, not per sub-query: one engine returning a URL in three sub-queries
 * is still one hit. A group displays an eligible result URL, preferring its
 * canonical URL if available. Ties break on sub-query appearances, then the canonical URL
 * (UTF-16 code-unit order, same as Python's utf-16-be byte order).
 */
function computeCrossHits(evidence, hits = evidenceHits(evidence)) {
  return hits
    .filter((hit) => hit.engines.length >= 2)
    .map((hit) => ({ ...hit, count: hit.engines.length }))
    .sort((a, b) => {
      if (b.count !== a.count) return b.count - a.count;
      if (b.seen !== a.seen) return b.seen - a.seen;
      if (a.key === b.key) return 0;
      return a.key < b.key ? -1 : 1;
    })
    .slice(0, 15)
    .map((hit) => ({ url: hit.url, engines: hit.engines, count: hit.count }));
}

/** Per-engine hit contributions across the collected evidence (not call counts). */
function computeCoverage(evidence) {
  const coverage = {};
  for (const sr of evidence || []) {
    for (const r of (sr && sr.results) || []) {
      for (const e of r.engines || []) coverage[e] = (coverage[e] || 0) + 1;
    }
  }
  return coverage;
}

/** Count each engine once, using a successful response if any query got one. */
function engineStatusesFromEvidence(evidence) {
  const byName = new Map();
  for (const sr of evidence || []) {
    for (const status of sr?.engine_statuses || []) {
      if (status.skipped) continue;
      const previous = byName.get(status.name);
      if (!previous || (status.ok && !previous.ok)) byName.set(status.name, status);
    }
  }
  return [...byName.values()];
}


// ────────────────────────────────────────────── CLI ──
const USAGE = 'Usage: node scripts/research.mjs "question" [--queries "q1,q2,q3"] [--depth 2] [--lang zh] [--since 7d] [--engine ddg,bing] [--site example.com] [--exclude-site foo.com] [--max-searches 8] [--max-fetches 12] [--timeout 8] [--excerpt-chars 2000] [--no-cache] [--read-only] [--json] [--direct]';
const VALUE_FLAGS = new Set([
  "--queries", "--depth", "--lang", "--since", "--engine", "--site", "--exclude-site",
  "--max-searches", "--max-fetches", "--timeout", "--excerpt-chars",
]);
const KNOWN_FLAGS = new Set([...VALUE_FLAGS, "--no-cache", "--read-only", "--json", "--direct", "--help", "-h"]);

function newFlags() {
  return {
    queries: null, depth: 2, lang: "", since: "", engines: "",
    site: [], excludeSite: [],
    maxSearches: 8, maxFetches: 12, timeout: 8, json: false, direct: false,
    excerptChars: 2000, noCache: false, readOnly: false,
  };
}

/**
 * argv in, a validated request out. Returns null when the command only asked
 * for help. Kept out of the module body so importing this file (tests do) never
 * parses a foreign process's argv.
 */
function parseNonNegInt(raw, flag) {
  const n = parseUnsignedInteger(raw);
  if (n === null) {
    console.error(`Invalid value for ${flag}. Use a nonnegative whole number.`);
    process.exit(2);
  }
  return n;
}

function pushSites(list, raw) {
  for (const item of String(raw || "").split(",")) {
    const s = item.trim();
    if (s) list.push(s);
  }
}

function parseCli(argv) {
  const flags = newFlags();
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") { rest.push(...argv.slice(i + 1)); break; }
    // An attached value is opaque, including an empty string or a leading '-'.
    if (a.startsWith("--queries=")) { flags.queries = a.slice("--queries=".length); continue; }
    // Before the delimiter, --help must never be treated as a question: it
    // would launch a full research run against the literal word "--help".
    if (a === "--help" || a === "-h") { console.log(USAGE); return null; }
    // Same validation contract as `search`: reject a typo before any network
    // call, and never let a value flag swallow the next flag as its value.
    if (a.startsWith("-") && a !== "-" && !KNOWN_FLAGS.has(a)) {
      console.error(`Unknown option: ${a}\n${USAGE}\nRun with --help for details.`);
      process.exit(2);
    }
    if (VALUE_FLAGS.has(a) && (i + 1 >= argv.length || argv[i + 1].startsWith("-"))) {
      console.error(`Missing value for option: ${a}\n${USAGE}`);
      process.exit(2);
    }
    if (a === "--queries") flags.queries = argv[++i];
    else if (a === "--depth") flags.depth = parseNonNegInt(argv[++i], a);
    else if (a === "--lang") flags.lang = argv[++i] || "";
    else if (a === "--since") {
      flags.since = argv[++i];
      flags.time = parseSinceFlag(flags.since);
    }
    else if (a === "--engine") flags.engines = argv[++i] || "";
    else if (a === "--site") pushSites(flags.site, argv[++i]);
    else if (a === "--exclude-site") pushSites(flags.excludeSite, argv[++i]);
    else if (a === "--max-searches") flags.maxSearches = parseNonNegInt(argv[++i], a);
    else if (a === "--max-fetches") flags.maxFetches = parseNonNegInt(argv[++i], a);
    else if (a === "--timeout") {
      flags.timeoutLimit = parseTimeoutFlag(argv[++i]);
      flags.timeout = flags.timeoutLimit / 1000;
    }
    else if (a === "--excerpt-chars") flags.excerptChars = parseNonNegInt(argv[++i], a);
    else if (a === "--no-cache") flags.noCache = true;
    else if (a === "--read-only") flags.readOnly = true;
    else if (a === "--json") flags.json = true;
    else if (a === "--direct") flags.direct = true;
    else rest.push(a);
  }
  const question = rest.join(" ").trim().replace(/^["']+|["']+$/g, "");
  return { flags, question };
}

/** --engine names resolved through the same alias table `search` uses. */
function resolveEngineList(raw) {
  const resolved = [];
  const unknown = [];
  for (const name of String(raw || "").split(",").map((s) => s.trim()).filter(Boolean)) {
    const hit = resolveEngineName(name);
    if (hit) { if (!resolved.includes(hit)) resolved.push(hit); }
    else unknown.push(name);
  }
  return { resolved, unknown };
}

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


// ─────────────────────────────────────────── main ──
async function main() {
  const parsed = parseCli(process.argv.slice(2));
  if (!parsed) return;
  const { flags, question } = parsed;
  if (!question) {
    console.error(`Error: question is required\n${USAGE}`);
    process.exit(2);
  }

  applyKeyAliases();
  const keyState = loadCooldowns();
  const keyOutcomes = [];

  let explicitEngines = null;
  if (flags.engines) {
    const { resolved, unknown } = resolveEngineList(flags.engines);
    if (unknown.length) {
      for (const raw of unknown) console.error(`Unknown engine: ${raw}`);
      console.error("Run with --help for the full engine list, or --engine to pick from it.");
      process.exit(2);
    }
    explicitEngines = resolved;
  }

  if (flags.readOnly) {
    process.env.EASY_WEB_SEARCH_READ_ONLY = "1";
    process.env.EASY_WEB_SEARCH_NO_CACHE = "1";
  } else if (flags.noCache) {
    process.env.EASY_WEB_SEARCH_NO_CACHE = "1";
  }
  if (flags.direct || process.env.EASY_WEB_SEARCH_DIRECT === "1") setForceDirect(true);

  // --site / --exclude-site ride into every sub-query with buildQuery's rules;
  // the returned URLs are filtered locally because engine-side `site:` is only
  // advisory.
  const plannedQueries = flags.queries === null
    ? defaultSubQueries(question)
    : flags.queries.split(",").map(s => s.trim()).filter(Boolean);
  if (!plannedQueries.length) {
    console.error("--queries requires at least one nonempty query.");
    process.exit(2);
  }
  const rawSubQueries = plannedQueries.slice(0, Math.max(0, flags.maxSearches));
  const subQueries = flags.site.length || flags.excludeSite.length
    ? rawSubQueries.map((q) => buildQuery({ query: q, site: flags.site, excludeSite: flags.excludeSite }))
    : rawSubQueries;

  const budget = { searches: subQueries.length, fetches: 0, fetch_failures: 0, cache_hits: 0, tokens: 0 };

  // ─────────────────────────────────────────── searching ──
  async function runSearch(subQuery) {
    const engineCtx = { query: subQuery, n: 5, days: daysOf(flags.time), time: flags.time, lang: flags.lang, timeout: flags.timeout * 1000, timeoutLimit: flags.timeoutLimit, engines: "", json: true, site: flags.site.slice(), excludeSite: flags.excludeSite.slice(), direct: flags.direct, env: Object.fromEntries(Object.entries(process.env).filter(([k]) => k.endsWith('_API_KEY') || k === 'SEARXNG_BASE_URL')) };

    // Default pool first; without an explicit --engine the intent router wakes
    // the vertical engines this sub-query actually needs (and hands them the
    // extracted ASCII run). Explicit --engine overrides the whole list, like
    // `search --engine`.
    let names = explicitEngines ? explicitEngines.slice() : availableEngines("");
    if (!explicitEngines) {
      const routed = routeAuto(subQuery);
      for (const n of routed.engines) {
        if (names.includes(n) || !isEngineAvailable(n)) continue;
        // A deep run is expensive; skip engines the search path already benched.
        if (engineBenched(n)) continue;
        names.push(n);
      }
      if (routed.engines.length) engineCtx.intlQuery = routed.intlQuery;
      names = names.filter((name) => !engineBenched(name));
    }
    const runEngine = makeRunner(engineCtx, keyState.__keys, outcome => keyOutcomes.push(outcome));
    const statuses = await Promise.all(names.map(runEngine));

    const ranked = fuseResults(statuses.filter(s => s.ok), {
      sites: flags.site, excludeSites: flags.excludeSite, urlKey: researchResultUrlKey,
    });
    const fused = diversifyByDomain(dedupeNearDuplicates(ranked), { maxPerDomain: 3 })
      .filter(r => !isOffTopicScrapedHit(r, subQuery))
      .slice(0, 8)
      .map(r => ({ title: r.title, url: r.url, snippet: r.snippet, score: r.score, engines: r.engines }));
    return {
      subQuery,
      results: fused,
      engines_used: statuses.filter(s => !s.skipped).map(s => s.name),
      engine_statuses: statuses.map(({ results, completedAt, ...status }) => ({ ...status, count: results.length })),
    };
  }

  // ─────────────────────────────────────────── fetching ──
  const fetchCap = Math.max(flags.excerptChars * 5, 20000);
  const readLimitUnit = "utf16-code-units";
  const allowFinalUrl = flags.site.length || flags.excludeSite.length
    ? (url) => Boolean(url && filterBySite([{ url }], flags.site, flags.excludeSite).length)
    : undefined;
  const canReuse = (page) => typeof page?.content === "string" &&
    (page.via !== "r.jina.ai" || !jinaUpstreamError(page.content)) &&
    (!allowFinalUrl || (page.via === "direct" && allowFinalUrl(page.final_url)));
  function readCachedPage(key) {
    const complete = cacheGet(`${key}:complete`);
    if (canReuse(complete) && complete.truncated === false) return complete;
    const capped = cacheGet(`${key}:${readLimitUnit}`);
    if (canReuse(capped) && capped.truncated === true &&
        Number.isFinite(capped.read_limit) && capped.read_limit >= fetchCap) return capped;
    return null;
  }

  async function fetchPage(url, cacheKey) {
    try {
      const got = await fetchReadable(url, {
        timeout: flags.timeoutLimit,
        defaultTimeout: 12000,
        maxChars: fetchCap,
        direct: flags.direct, allowFinalUrl,
      });
      if (!got.ok) return { url, ok: false, reason: redactSecrets(got.error || "fetch failed") };
      const page = {
        content: stripForgedMarkers(got.content), via: got.via,
        truncated: got.truncated, read_limit: fetchCap, ...pageDateFields(got),
        ...(got.final_url ? { final_url: got.final_url } : {}),
      };
      cacheSet(`${cacheKey}:${got.truncated ? readLimitUnit : "complete"}`, page);
      return { ...page, url, ok: true };
    } catch (e) {
      // Page fetch errors carry URLs (and sometimes credentials in them) — mask.
      return { url, ok: false, reason: redactSecrets(e.message) };
    }
  }

  // ─────────────────────────────────────────── main loop ──
  const evidence = await Promise.all(subQueries.map(runSearch));
  if (keyOutcomes.length) updateCooldowns(state => recordCooldowns(state, [], keyOutcomes));

  // Phase 2: pick top URLs per sub-query → fetch
  const fetchTargets = [];
  const seen = new Set();
  const depth = flags.maxFetches > 0 ? flags.depth : 0;
  for (const sr of evidence) {
    for (const r of sr.results.slice(0, depth)) {
      const norm = pageUrlKey(r.url);
      if (seen.has(norm)) continue;
      seen.add(norm);
      fetchTargets.push(r.url);
    }
  }
  const fetchResults = [];
  const toFetch = [];
  for (const url of fetchTargets) {
    // Earlier keys could reuse a page read through a proxy with a different request path.
    // Share complete pages. Keep reads capped in different units in separate entries.
    const key = `page:v7:${pageUrlKey(url)}`;
    const cached = readCachedPage(key);
    if (cached) {
      budget.cache_hits++;
      fetchResults.push({ ...cached, url, ok: true, cached: true });
    } else if (toFetch.length < flags.maxFetches) {
      toFetch.push([url, key]);
    }
  }
  budget.fetches = toFetch.length;
  fetchResults.push(...await Promise.all(toFetch.map(([url, key]) => fetchPage(url, key))));
  // Count failures per fetch attempt (not per attachment: one URL can appear
  // under several sub-queries).
  for (const f of fetchResults) {
    if (f.ok) {
      f.excerpt = smartTruncate(f.content, flags.excerptChars, { query: question });
    } else {
      budget.fetch_failures++;
    }
  }

  // Phase 3: attach fetch results to evidence (normalised URL, so variants share).
  budget.tokens += attachFetchResults(evidence, fetchResults);

  // Phase 4: cross-hit analysis and per-engine coverage.
  const hits = evidenceHits(evidence);
  const crossHits = computeCrossHits(evidence, hits);

  // ─────────────────────────────────────────── output ──
  const quality = assessEvidenceQuality({ evidence, crossHits, fetchStats: { failures: budget.fetch_failures } });
  const confidence = assessConfidence({
    statuses: engineStatusesFromEvidence(evidence),
    results: hits.map(({ source, engines }) => ({ url: source, engines })),
  });
  const evidencePack = {
    question,
    sub_queries: subQueries,
    evidence,
    cross_hits: crossHits,
    budget_used: budget,
    quality,
    confidence,
    cache_enabled: cacheEnabled(),
    coverage: computeCoverage(evidence),
  };
  // Only present when a window was asked for, so the shape stays stable for
  // callers that never use --since.
  if (flags.time) evidencePack.time_window = flags.time;

  if (flags.json) {
    console.log(JSON.stringify(evidencePack, null, 2));
  } else {
    console.log(`═══ research: ${question} ═══`);
    console.log(`子查询 ${subQueries.length} 个 · 搜索 ${budget.searches} 次 · 抓取 ${budget.fetches} 页 · 缓存命中 ${budget.cache_hits} · 交叉命中 ${crossHits.length} 个 URL`);
    console.log(`检索覆盖: ${quality.level}（${quality.sources} 个链接 / ${quality.domains} 个域名 / ${quality.fetched} 页正文）${quality.notes.length ? ` — ${quality.notes.join("；")}` : ""}\n`);
    for (const sr of evidence) {
      console.log(`── ${sr.subQuery} ──`);
      if (!sr.results.length) {
        const answered = sr.engine_statuses.filter(s => s.ok).length;
        console.log(answered ? `  ${answered} 个引擎已响应，未保留结果` : "  无引擎成功响应");
      }
      for (const status of sr.engine_statuses) {
        if (!status.ok) console.log(`  ${status.name}: ${status.error}`);
      }
      const shown = (sr.results || []).slice(0, 5);
      for (const r of shown) {
        console.log(`  ${r.title}`);
        let fetched = "";
        if (r.fetched) fetched = " 📄已抓取";
        else if (r.fetch_error) fetched = " ⚠抓取失败";
        console.log(`    ${r.url}  [${r.engines.join(", ")}]${fetched}`);
        if (r.snippet) console.log(`    ${truncateText(r.snippet, 120)}`);
      }
      if ((sr.results || []).length > shown.length) {
        console.log(`  …（其余 ${sr.results.length - shown.length} 条略，加 --json 查看全部）`);
      }
    }
    if (crossHits.length) {
      console.log(`\n── 交叉命中（多个引擎返回同一链接）──`);
      for (const c of crossHits.slice(0, 5)) console.log(`  ${c.count}× ${c.url}`);
    }
    console.log(`预算: 搜索 ${budget.searches}/${flags.maxSearches} · 抓取 ${budget.fetches}/${flags.maxFetches}${budget.fetch_failures ? `（失败 ${budget.fetch_failures}）` : ""}`);
    console.log(`下一步: 将本证据包交给 agent 总结（结论需带 URL，冲突来源并列呈现）`);
  }
}

function isEntryScript(metaUrl) {
  if (!process.argv[1]) return false;
  const norm = (p) => {
    try { p = fs.realpathSync(p); } catch { p = path.resolve(p); }
    return process.platform === "win32" ? p.toLowerCase() : p;
  };
  return norm(fileURLToPath(metaUrl)) === norm(process.argv[1]);
}
if (isEntryScript(import.meta.url)) await main();

export {
  parseCli, filterBySite, attachFetchResults, computeCrossHits, computeCoverage,
  engineStatusesFromEvidence,
};
