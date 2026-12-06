#!/usr/bin/env node
/**
 * fuse — URL normalisation, RRF fusion, near-duplicate collapse, domain
 * diversity and confidence scoring. Zero npm deps, Node >= 18.
 *
 * Extracted from search.mjs so the CLI, the MCP server and the research
 * collector rank results the same way. Every consumer had its own copy of
 * "merge by URL, sort by score" before, which is why the MCP server never got
 * the junk filter or the site filter.
 */

// Tracking parameters that never change the document. Dropping them is what
// lets two URLs for the same article fuse into one hit. Matching is by exact
// name (plus explicit prefixes) because the old prefix regex swallowed real
// parameters: "reference" matched "ref", "scenario" matched "scene".
const TRACKING_EXACT = new Set([
  "ref", "ref_src", "referrer", "fbclid", "gclid", "gclsrc", "dclid", "msclkid",
  "yclid", "mc_cid", "mc_eid", "igshid", "igsh", "mkt_tok", "_hsenc", "_hsmi",
  "hsctatracking", "trk", "trkcampaign", "sc_cid", "sr_share", "spm", "scm",
  "scene", "isappinstalled", "clicktime", "enterid", "share_token",
  "share_source", "from_source", "ops_request_misc", "request_id", "biz_id",
  "utm", "wt_mc", "vero_id", "vero_conv", "wickedid", "oly_enc_id", "oly_anon_id",
  "cmpid", "campaign", "campaign_id", "adgroupid", "ad_id", "sourceid",
  "wt.zn", "trk_contact", "trk_msg", "trk_module", "trk_sid",
]);
const TRACKING_PREFIX = /^(utm_|trk_|hsa_|pk_|mtm_|matomo_|piwik_|ga_|_ga$|__hs|ns_)/i;

/** True when a query parameter only carries campaign/share noise. */
export function isTrackingParam(name) {
  const k = String(name).toLowerCase();
  return TRACKING_EXACT.has(k) || TRACKING_PREFIX.test(k);
}

/**
 * Canonical form used as the dedupe key (and as the display URL when the
 * engine returned it clean). Drops tracking params and the fragment. Query
 * order is preserved on purpose: the result is also the URL a user clicks, and
 * reordering parameters rewrites citations for no dedupe gain.
 */
import { arxivIdentifier, doiIdentifier, withoutArxivVersion } from "./identifiers.mjs";

/**
 * Collapse the many spellings of one scholarly identifier onto its canonical
 * landing page, or return null when the URL is not an identifier resolver.
 *
 * arXiv links arrive as /abs, /pdf, /html and /format, with or without a version
 * suffix; a paper cited by two engines would otherwise count as two sources.
 */
export function canonicalIdentifierUrl(u) {
  let x;
  try {
    x = new URL(u);
  } catch {
    return null;
  }
  if (x.username || x.password) return null;
  const doi = doiIdentifier(u);
  if (doi) return `https://doi.org/${doi}`;
  const arxiv = arxivIdentifier(u);
  if (arxiv) return `https://arxiv.org/abs/${withoutArxivVersion(arxiv)}`;
  return null;
}

export function normalizeUrl(u) {
  const canonical = canonicalIdentifierUrl(u);
  if (canonical) return canonical;
  try {
    const x = new URL(u);
    x.hash = "";
    const kept = [];
    for (const [k, v] of x.searchParams.entries()) {
      if (!isTrackingParam(k)) kept.push([k, v]);
    }
    x.search = "";
    for (const [k, v] of kept) x.searchParams.append(k, v);
    let s = x.toString();
    if (s.endsWith("/")) s = s.slice(0, -1);
    return s;
  } catch {
    return u;
  }
}

/** Bare host for grouping/diversity: lowercase, no www., no port. */
/**
 * Common two-part public suffixes (co.uk / com.cn / co.jp …). Not the full
 * public suffix list — just the ones public search actually trips over; an
 * unknown suffix degrades to "last two labels".
 */
const MULTI_PART_SUFFIXES = new Set([
  "com.cn", "net.cn", "org.cn", "gov.cn", "edu.cn", "ac.cn",
  "com.hk", "org.hk", "net.hk", "edu.hk", "gov.hk",
  "com.tw", "org.tw", "net.tw", "edu.tw", "gov.tw",
  "co.jp", "or.jp", "ne.jp", "ac.jp", "go.jp",
  "co.kr", "or.kr", "ne.kr", "go.kr", "re.kr",
  "co.uk", "org.uk", "ac.uk", "gov.uk", "me.uk", "net.uk", "sch.uk",
  "com.au", "net.au", "org.au", "edu.au", "gov.au",
  "co.nz", "net.nz", "org.nz", "govt.nz", "ac.nz",
  "co.za", "org.za", "net.za", "gov.za",
  "co.in", "net.in", "org.in", "gov.in", "ac.in",
  "com.sg", "com.my", "com.ph", "com.pk", "com.vn", "co.th", "co.id",
  "com.br", "com.mx", "com.ar", "com.tr", "com.ua", "com.pl", "com.ru",
  "co.il", "com.sa", "com.eg", "com.ng", "co.ke",
]);

/**
 * Registrable domain (eTLD+1) for every "same site" judgement.
 *
 * Grouping by hostname would count blog.example.com and download.example.com as
 * two independent sources — the opposite of what a diversity check wants. IPs,
 * localhost and single-label hosts come back as-is.
 */
export function domainOf(u) {
  let host;
  try {
    host = new URL(u).hostname.toLowerCase();
  } catch {
    return "";
  }
  host = host.replace(/\.+$/, "").replace(/^www\./, "");
  if (!host.includes(".") || host.includes(":") || /^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return host;
  const parts = host.split(".");
  if (parts.length <= 2) return host;
  const last2 = parts.slice(-2).join(".");
  return MULTI_PART_SUFFIXES.has(last2) ? parts.slice(-3).join(".") : last2;
}

/**
 * Reciprocal Rank Fusion over per-engine result lists. `score` sums
 * 1/(k + rank) so a hit confirmed by two engines outranks a single-engine hit
 * that only one engine ranked first.
 */
export function fuseResults(engineResults, { rrfK = 60 } = {}) {
  const byUrl = new Map();
  for (const { name, results } of engineResults) {
    (results || []).forEach((r, idx) => {
      if (!r || !r.url) return;
      const key = normalizeUrl(r.url);
      if (!byUrl.has(key)) {
        byUrl.set(key, {
          title: r.title || "",
          url: r.url,
          snippet: r.snippet || "",
          score: 0,
          engines: [],
          ranks: [],
        });
      }
      const item = byUrl.get(key);
      // Prefer the already-clean URL for display/citation when one arrives.
      if (item.url !== key && r.url === key) item.url = r.url;
      item.score += 1 / (rrfK + idx + 1);
      if (!item.engines.includes(name)) item.engines.push(name);
      // Sorted so the printed engine list does not depend on which parallel
      // engine answered first (keeps node/python output identical).
      item.engines.sort();
      item.ranks.push(idx + 1);
      if ((item.snippet || "").length < (r.snippet || "").length) item.snippet = r.snippet;
      if ((item.title || "").length < (r.title || "").length) item.title = r.title;
    });
  }
  return [...byUrl.values()].sort((a, b) => b.score - a.score);
}

// ─────────────────────────────────────── near-duplicate collapse ──
// RRF only merges identical URLs. The same article republished on a mirror,
// a syndication partner and a content farm stays three separate hits and eats
// three slots. MinHash over title+snippet shingles catches those without a
// quadratic string comparison.

function fnv1a32(str, seed = 0) {
  let h = (0x811c9dc5 ^ seed) >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

const SEEDS = [0x9e3779b1, 0x85ebca6b, 0xc2b2ae35, 0x27d4eb2f, 0x165667b1, 0xd3a2646c,
  0xfd7046c5, 0xb55a4f09, 0x9e3779b9, 0x7f4a7c15, 0x94d049bb, 0x2545f491,
  0x369dea0f, 0x1b873593, 0xcc9e2d51, 0x0b5a1b3f];

function tokens(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[\u0000-\u002f\u003a-\u0040\u005b-\u0060\u007b-\u007f]+/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 1)
    // CJK has no spaces: split runs into bigrams so two Chinese headlines that
    // share most characters are actually comparable.
    .flatMap((w) => {
      if (!/[\u3400-\u9fff]/.test(w) || w.length <= 2) return [w];
      const out = [];
      for (let i = 0; i + 1 < w.length; i++) out.push(w.slice(i, i + 2));
      return out;
    });
}

/** MinHash signature (16 hashes) of 3-shingles over title + snippet. */
export function minhashSignature(text, shingleSize = 3) {
  const toks = tokens(text);
  if (!toks.length) return new Uint32Array(SEEDS.length);
  const shingles = [];
  if (toks.length < shingleSize) {
    for (const t of toks) shingles.push(t);
  } else {
    for (let i = 0; i + shingleSize <= toks.length; i++) {
      shingles.push(toks.slice(i, i + shingleSize).join(" "));
    }
  }
  const sig = new Uint32Array(SEEDS.length).fill(0xffffffff);
  for (const sh of shingles) {
    for (let i = 0; i < SEEDS.length; i++) {
      const h = fnv1a32(sh, SEEDS[i]);
      if (h < sig[i]) sig[i] = h;
    }
  }
  return sig;
}

/** Estimated Jaccard similarity from two MinHash signatures (0..1). */
export function signatureSimilarity(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let same = 0;
  for (let i = 0; i < a.length; i++) if (a[i] === b[i]) same++;
  return same / a.length;
}

/**
 * Drop near-duplicate hits, keeping the higher-ranked one (input must be
 * sorted by score). Two hits on the same domain are only compared when their
 * signatures are very close; hits on different domains are the interesting
 * case (syndicated copies) and use `threshold`.
 */
export function dedupeNearDuplicates(items, { threshold = 0.8, maxCompare = 200 } = {}) {
  const kept = [];
  for (const item of items) {
    const text = `${item.title || ""} ${item.snippet || ""}`;
    const sig = minhashSignature(text);
    const domain = domainOf(item.url);
    let dupOf = null;
    for (const k of kept) {
      if (k._domain !== domain && signatureSimilarity(sig, k._sig) >= threshold) { dupOf = k; break; }
    }
    if (dupOf) {
      dupOf.duplicates = dupOf.duplicates || [];
      dupOf.duplicates.push(item.url);
      continue;
    }
    kept.push({ ...item, _sig: sig, _domain: domain });
    if (kept.length >= maxCompare) {
      // Beyond the compare budget keep everything else as-is (score order is
      // already meaningful; a false merge is worse than a missed one).
      const rest = items.slice(items.indexOf(item) + 1);
      kept.push(...rest);
      break;
    }
  }
  return kept.map(({ _sig, _domain, ...rest }) => rest);
}

/**
 * Keep the ranking honest when one site wins on volume: results beyond
 * `maxPerDomain` are moved to the end instead of being dropped, so `-n 10`
 * still returns ten hits when ten exist.
 */
export function diversifyByDomain(items, { maxPerDomain = 3 } = {}) {
  if (!Number.isFinite(maxPerDomain) || maxPerDomain <= 0) return items;
  // Group in first-seen order, then emit round-robin: the best hit of every
  // domain keeps the position RRF gave it, while the 2nd/3rd hits from one site
  // stop forming a block. Nothing is dropped — anything past the cap moves to
  // the tail instead of disappearing.
  const groups = new Map();
  for (const it of items) {
    const d = domainOf(it.url);
    if (!groups.has(d)) groups.set(d, []);
    groups.get(d).push(it);
  }
  const head = [];
  const overflow = [];
  const deepest = Math.max(...[...groups.values()].map((g) => g.length));
  for (let round = 0; round < deepest; round++) {
    for (const group of groups.values()) {
      if (round >= group.length) continue;
      (round < maxPerDomain ? head : overflow).push(group[round]);
    }
  }
  return [...head, ...overflow];
}

/** Content farms and UGC aggregators: worth a second look, not a blocker. */
const AGGREGATOR_DOMAIN = /(^|\.)(zhihu|sohu|sina|163|qq|toutiao|baijiahao|csdn|jianshu|medium|substack|reddit|quora|stackexchange)\./i;

/** Domain concentration + aggregator share, in one pass over the hits. */
function domainSpread(results) {
  const domains = new Map();
  for (const r of results) {
    const d = domainOf(r.url);
    domains.set(d, (domains.get(d) || 0) + 1);
  }
  const topDomain = [...domains.entries()].sort((a, b) => b[1] - a[1])[0];
  return {
    topDomain,
    topShare: topDomain ? topDomain[1] / results.length : 0,
    aggregator: [...domains.keys()].some((d) => AGGREGATOR_DOMAIN.test(d)),
  };
}

/**
 * How much should the caller trust this result set? Cheap, explainable rules —
 * the agent decides what to do with it, the search tool never hides results.
 */
export function assessConfidence({ statuses = [], results = [] } = {}) {
  const okEngines = statuses.filter((s) => s.ok);
  const failed = statuses.filter((s) => !s.ok);
  const notes = [];
  if (!results.length) {
    notes.push(okEngines.length ? "no hits from any answering engine" : "no engine answered");
    return { level: "low", score: 0, notes };
  }
  const domains = domainSpread(results);
  const { topDomain, topShare } = domains;
  const confirmed = results.filter((r) => (r.engines || []).length >= 2).length;
  const confirmedRatio = confirmed / results.length;

  let score = 0;
  score += Math.min(okEngines.length, 4) / 4 * 0.4;
  score += Math.min(results.length, 8) / 8 * 0.2;
  score += confirmedRatio * 0.25;
  score += (1 - Math.min(topShare, 1)) * 0.15;
  if (okEngines.length <= 1) {
    score *= 0.5;
    notes.push(`only ${okEngines.length} engine answered — no cross-engine confirmation`);
  }
  if (topShare >= 0.6) notes.push(`${Math.round(topShare * 100)}% of hits come from ${topDomain[0]}`);
  if (domains.aggregator) {
    notes.push("includes aggregator/UGC content — worth a second look");
    score *= 0.9;
  }
  if (failed.length >= 2) notes.push(`${failed.length} engines failed (${[...new Set(failed.map((f) => f.kind || "error"))].join(", ")})`);
  if (results.length < 3) notes.push("fewer than 3 hits — treat as a lead, not a conclusion");
  if (confirmedRatio >= 0.5) notes.push(`${confirmed}/${results.length} hits confirmed by 2+ engines`);

  let level = "fair";
  if (score >= 0.6) level = "high";
  else if (score < 0.35) level = "low";
  return { level, score: Math.round(score * 100) / 100, notes };
}

/**
 * Evidence quality gate for the research collector. Answers "is this pack
 * strong enough to write a cited answer from?" before the agent burns tokens.
 */
export function assessEvidenceQuality({ evidence = [], crossHits = [], fetchStats = {} } = {}) {
  const urls = new Set();
  const domains = new Set();
  const fetchedUrls = new Set();
  const datedUrls = new Set();
  let hits = 0;
  for (const group of evidence) {
    for (const r of group.results || []) {
      if (!r || !r.url) continue;
      hits++;
      const norm = normalizeUrl(r.url);
      urls.add(norm);
      const d = domainOf(r.url);
      if (d) domains.add(d);
      if (r.fetched) fetchedUrls.add(norm);
      if (r.date) datedUrls.add(norm);
    }
  }
  const sources = urls.size;
  const domainCount = domains.size;
  const fetched = fetchedUrls.size;
  const dated = datedUrls.size;
  const fetchFailures = fetchStats.failures || 0;
  const notes = [];

  let level;
  if (sources === 0) level = "insufficient";
  else if (sources < 3) level = "insufficient";
  else if (fetched === 0) level = "weak";
  else if (domainCount < 2) level = "weak";
  else if (sources >= 6 && domainCount >= 3 && fetched >= 3) level = "strong";
  else level = "fair";

  if (sources < 3) notes.push(`only ${sources} distinct sources`);
  if (domainCount < 2) notes.push(`all hits from ${domainCount || 0} domain(s) — no independent confirmation`);
  if (fetched === 0) notes.push("no page content fetched — titles and snippets only");
  if (fetchFailures) notes.push(`${fetchFailures} page fetches failed`);
  if (crossHits.length) notes.push(`${crossHits.length} URLs confirmed by 2+ engines`);
  else notes.push("no cross-engine agreement on any URL");
  // Freshness is a separate axis from coverage: a pack can be strong on sources
  // and still say nothing about how old they are.
  if (fetched > 0 && dated === 0) {
    notes.push("no fetched page carries a publish date — freshness unverified");
  } else if (dated > 0) {
    notes.push(`${dated} of ${fetched || dated} fetched pages carry a date`);
  }

  const score = Math.min(1, (Math.min(sources, 8) / 8) * 0.4 +
    (Math.min(domainCount, 4) / 4) * 0.3 + (Math.min(fetched, 4) / 4) * 0.3);
  return {
    level,
    score: Math.round(score * 100) / 100,
    sources,
    domains: domainCount,
    hits,
    fetched,
    dated,
    fetch_failures: fetchFailures,
    notes,
  };
}
