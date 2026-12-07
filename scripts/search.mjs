#!/usr/bin/env node
/**
 * easy-websearch — multi-engine web search with RRF fusion and graceful
 * degradation. Zero npm dependencies. Node >= 18.
 *
 * This file is the pipeline and nothing else. The pieces live in:
 *   cli.mjs               flags, help text, config file, name suggestions
 *   query.mjs             query shaping and intent routing
 *   http.mjs              proxy, cookies, retries, charset, HTML text helpers
 *   engines/scrape.mjs    scraped SERPs (HTML in, hits out)
 *   engines/api.mjs       API engines (JSON/MCP in, hits out)
 *   engines/registry.mjs  what exists, what it needs, which pool it joins
 *   rank.mjs              fusion, near-duplicate collapse, off-topic filtering
 *   state.mjs             cooldowns and multi-key pools
 *
 * Reliability-first: each engine runs independently with its own timeout;
 * failures never abort the run. Output reports per-engine status.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  parseArgs, printHelp, resolveEngineName, suggestEngine, applyKeyAliases,
} from "./cli.mjs";
import{  ENGINES, availableEngines, engineTier } from "./engines/registry.mjs";
import{  buildQuery, routeAuto, extractIntlQuery } from "./query.mjs";
import{  fuse, isOffTopicScrapedHit, looksLikeJunk } from "./rank.mjs";
import {
  fetchText, setForceDirect, stripTags, parseJson, httpBodyError,
  shouldBypassProxyUrl, DEFAULT_TIMEOUT,
} from "./http.mjs";
import{  normalizeUrl, dedupeNearDuplicates, diversifyByDomain, assessConfidence } from "./fuse.mjs";
import {
  classifyFailure, cooldownMsFor, describeKind, FAILURE_KIND, KeyPool, numOr,
} from "./cooldown.mjs";
import {
  cooldownPath, loadCooldowns, saveCooldowns, engineBenched, installKeyPools, KEY_POOLS,
} from "./state.mjs";
import{  redactSecrets, oneLine, truncateText } from "./safe-text.mjs";
import{  TIME_AWARE_ENGINES } from "./time-range.mjs";
import{  searxngBaseAndAuth, arxivQueryParams } from "./engines/api.mjs";
import {
  parseDdgHtml, parseDdgLite, parseBingResults, parseBingRss, parseBaiduResults,
  parseSo360Desktop, parseSo360Mobile, parseBingNewsRss,
} from "./engines/scrape.mjs";

const USAGE_HINT = 'Usage: node search.mjs "query" [-n 10] [--days 7] [--site d] [--engine ddg,bing] [--json]';

// Env aliases are applied before anything reads a key, so availability checks
// and the engines themselves agree about what is configured.
applyKeyAliases();

/**
 * Status row for an engine that was benched instead of queried. It carries the
 * recorded kind and the remaining minutes, because "skipped" on its own makes a
 * benched engine look like a live failure to whoever reads the JSON.
 */
function cooldownSkipStatus(entry, now) {
  const kind = entry.kind || FAILURE_KIND.UNKNOWN;
  const mins = Math.max(0, Math.round((numOr(entry.until) - now) / 60000));
  const why = entry.reason || "recent failure";
  return {
    ok: false, count: 0, ms: 0, kind, skipped: true,
    error: "skipped (cooldown " + mins + "m, " + describeKind(kind) + ": " + why + ")",
  };
}

// ───────────────────────────────────────────────────── stage 1: parse ----
/**
 * argv in, a validated request out. Everything that can reject the command line
 * happens here, before any network call, so a typo never costs a request.
 */
function parseStage(argv) {
  const args = parseArgs(argv);
  if (args.help) {
    printHelp();
    return null;
  }
  if (!args.query) {
    console.error("Error: query is required\n" + USAGE_HINT + "\nRun with --help for details.");
    process.exit(2);
  }
  // --fast is for quick lookups: its pool is small but the scrapers rotate
  // endpoints on failure, so the default 8s timeout turned a dead ddg into a
  // 16s wall. Quick lookups want a short fuse by default.
  setForceDirect(args.direct || process.env.EASY_WEB_SEARCH_DIRECT === "1");
  if (args.fast && args.timeout === DEFAULT_TIMEOUT) args.timeout = 4000;
  if (args.engines) {
    const requested = args.engines.split(",").map((s) => s.trim()).filter(Boolean);
    const resolved = [];
    const unknown = [];
    for (const raw of requested) {
      const name = resolveEngineName(raw);
      if (name) {
        if (!resolved.includes(name)) resolved.push(name);
      } else {
        unknown.push(raw);
      }
    }
    if (unknown.length) {
      // Name what is wrong, suggest a fix, and keep the full list behind --help
      // instead of dumping 70 names on every typo.
      for (const raw of unknown) {
        const guess = suggestEngine(raw);
        console.error("Unknown engine: " + raw + (guess ? ' — did you mean "' + guess + '"?' : ""));
      }
      console.error("Run with --help for the full engine list, or --engine to pick from it.");
      process.exit(2);
    }
    args.engines = resolved.join(",");
  }
  return args;
}

// ───────────────────────────────────────────────────── stage 2: route ----
/**
 * Which engines answer this query, in what order, and which are benched. Reads
 * cooldown state but does not write it: routing must stay side-effect free so a
 * dry run cannot poison the bench lengths.
 */
function routeStage(args) {
  const ctx = Object.assign({}, args, { query: buildQuery(args) });
  let engines;
  if (args.fast && !args.engines) {
    // Quick lookups: skip the slow/unreliable scrapers and the verticals.
    const fastSet = ["ddg", "bing", "examcp", "parallelmcp"];
    engines = fastSet.filter((n) => ENGINES[n]);
  } else {
    engines = availableEngines(args.engines);
  }
  if (engines.length === 0) {
    console.error("No search engines available (baseline ddg/bing need network; keyed engines need their env vars).\nValid engines: " + Object.keys(ENGINES).join(", "));
    process.exit(2);
  }
  // Query-intent routing: auto tier joins only on strong signals (default
  // selection only; explicit --engine overrides the whole list anyway).
  if (!args.engines) {
    const routed = routeAuto(ctx.query);
    for (const n of routed.engines) {
      if (!engines.includes(n)) engines.push(n);
    }
    // Only expose the extracted ASCII run to vertical engines (they opt in via
    // ctx.intlQuery). Rewriting ctx.query would drop the Chinese half of a
    // mixed query for every general-web engine.
    if (routed.engines.length) ctx.intlQuery = routed.intlQuery;
  }

  // Skip engines in active cooldown (default selection only; explicit
  // --engine always wins). Never skip down to zero engines.
  const state = args.noCooldown ? {} : loadCooldowns();
  const now = Date.now();
  const inCooldown = engines.filter((n) => numOr(state[n] && state[n].until) > now);
  const cooldownSkipped = [];
  if (!args.engines && inCooldown.length && inCooldown.length < engines.length) {
    for (const n of inCooldown) {
      cooldownSkipped.push(Object.assign({ name: n }, cooldownSkipStatus(state[n] || {}, now)));
    }
    engines = engines.filter((n) => !inCooldown.includes(n));
  }
  return{  ctx: ctx, engines: engines, state: state, cooldownSkipped: cooldownSkipped };
}

// ─────────────────────────────────────────────────────── stage 3: run ----
/**
 * One engine, one timeout, one classification. A keyed engine with a pool
 * retries on the next key when (and only when) the failure is about the key.
 */
function makeRunner(ctx, args, state) {
  const keyPool = new KeyPool({
    state: state.__keys && typeof state.__keys === "object" ? state.__keys : {},
    persist: function (next) {
      state.__keys = next;
      if (!args.noCooldown) saveCooldowns(state);
    },
  });
  return async function (name) {
    // Idempotent and lazy on purpose: the pool must exist wherever an engine is
    // actually invoked, so this cannot drift out of sync with the run path the
    // way a one-shot call in main() did.
    installKeyPools();
    const e = ENGINES[name];
    const fn = typeof e === "function" ? e : e.fn;
    const keyEnv = typeof e === "object" ? e.key : null;
    const pool = keyEnv ? KEY_POOLS.get(keyEnv) : null;
    const t0 = Date.now();
    let attempts = 0;
    let lastErr = null;
    const maxAttempts = pool ? Math.min(pool.keys.length, 3) : 1;
    while (attempts < maxAttempts) {
      attempts++;
      try {
        const results = await fn(ctx);
        if (keyEnv && pool) keyPool.succeed(process.env[keyEnv]);
        const row ={  name: name, ok: true, count: results.length, ms: Date.now() - t0, results: results, error: "" };
        if (attempts > 1) row.attempts = attempts;
        return row;
      } catch (err) {
        lastErr = err;
        const kind = classifyFailure(err, undefined,{  keyless: !keyEnv });
        if (keyEnv && pool) {
          keyPool.fail(process.env[keyEnv], kind,{  resetMs: err.resetMs === undefined ? null : err.resetMs, reason: err.message });
        }
        // Another key helps only for a dead or exhausted credential. A block,
        // a timeout or a 5xx would fail identically with the next key.
        if (!pool || (kind !== FAILURE_KIND.AUTH && kind !== FAILURE_KIND.RATE_LIMIT)) break;
        const next = keyPool.pick(pool.keys.filter((k) => k !== process.env[keyEnv]));
        if (!next) break;
        process.env[keyEnv] = next;
      }
    }
    const kind = classifyFailure(lastErr, undefined,{  keyless: !keyEnv });
    const row = {
      name: name, ok: false, count: 0, ms: Date.now() - t0, results: [],
      // Error strings end up in JSON, logs and bug reports — mask credentials.
      error: redactSecrets(lastErr && lastErr.message ? lastErr.message : "unknown error"),
      kind: kind,
    };
    if (lastErr && lastErr.resetMs) row.resetMs = lastErr.resetMs;
    if (attempts > 1) row.attempts = attempts;
    return row;
  };
}

/**
 * Run the pool, then fold the outcome back into cooldown state. Successes
 * clear, failures arm a cooldown, and an engine that keeps answering with zero
 * hits is benched too — a dead upstream should stop taking a slot on every run
 * instead of costing seconds for nothing.
 */
async function runStage(ctx, engines, args, state) {
  const runEngine = makeRunner(ctx, args, state);
  const statuses = await Promise.all(engines.map(runEngine));

  const EMPTY_STREAK_LIMIT = 2;
  let dirty = false;
  for (const s of statuses) {
    const prev = state[s.name];
    if (s.ok && s.count > 0) {
      if (prev) {
        delete state[s.name];
        dirty = true;
      }
    } else if (s.ok) {
      const zeros = (prev && prev.zeros ? prev.zeros : 0) + 1;
      if (zeros >= EMPTY_STREAK_LIMIT) {
        state[s.name] = {
          until: Date.now() + cooldownMsFor(FAILURE_KIND.EMPTY),
          reason: "no results in " + zeros + " consecutive queries",
          kind: FAILURE_KIND.EMPTY,
          zeros: zeros,
        };
        dirty = true;
      } else if (!prev || prev.zeros !== zeros) {
        state[s.name] = Object.assign({}, prev || {}, { zeros: zeros });
        dirty = true;
      }
    } else {
      // The bench length follows the failure kind: a 401 is a dead credential
      // (6h), a 429 uses the server's Retry-After when present, a captcha is
      // minutes. Never shorten a cooldown that is already running — a transient
      // blip must not override a 6h auth bench.
      const failures = (prev && prev.failures ? prev.failures : 0) + 1;
      const kind = s.kind || classifyFailure(s.error);
      const ms = cooldownMsFor(kind, failures, s.resetMs === undefined ? null : s.resetMs);
      const until = Math.max(numOr(prev && prev.until), Date.now() + ms);
      state[s.name] ={  until: until, reason: oneLine(s.error, 120), failures: failures, kind: kind };
      dirty = true;
    }
  }
  if (dirty && !args.noCooldown) saveCooldowns(state);

  // "ok but zero hits" is not a failure. Label it so a caller never mistakes
  // an idle engine for a broken one.
  for (const s of statuses) {
    if (s.ok && s.count === 0) s.note = "reachable, no hits for this query";
  }

  // A time window is only honoured by engines that have a provider parameter
  // for it (see TIME_AWARE_ENGINES). Say so per engine instead of letting a
  // filtered search look unfiltered.
  if (args.time) {
    for (const s of statuses) {
      if (s.ok && !TIME_AWARE_ENGINES.has(s.name)) s.note = "time window not applied by this engine";
    }
  }
  return statuses;
}

// ──────────────────────────────────────────────────── stage 4: render ----
/**
 * Fuse, filter, then print. The visible page is ten *different* hits when ten
 * exist: syndicated copies collapse and one site cannot own every slot.
 */
function renderStage(args, ctx, statuses, allEngines) {
  let ranked = fuse(statuses.filter((s) => s.ok));
  // --site / --exclude-site are enforced HERE, not only by handing the site:
  // operator to engines: vertical engines ignore it outright (juejin, csdn,
  // github...) and bing does not always honour it, so "restrict to domain"
  // was advisory. Filtering the fused set makes the promise true for every
  // engine.
  if (args.site.length || args.excludeSite.length) {
    const hostOf = function (u) {
      try {
        return new URL(u).hostname.replace(/^www\./, "").toLowerCase();
      } catch (e) {
        return "";
      }
    };
    const norm = function (d) {
      return d.toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, "");
    };
    const sites = args.site.map(norm).filter(Boolean);
    const excluded = args.excludeSite.map(norm).filter(Boolean);
    const inDomain = function (h, d) {
      return h === d || h.endsWith("." + d);
    };
    ranked = ranked.filter(function (r) {
      const h = hostOf(r.url);
      if (sites.length && !sites.some((d) => inDomain(h, d))) return false;
      if (excluded.some((d) => inDomain(h, d))) return false;
      return true;
    });
  }
  // Collapse syndicated copies (the same article on a mirror, a partner or a
  // content farm) and stop one site from owning every slot. Both run before
  // the -n cut so the visible page is ten *different* hits when ten exist.
  if (!args.noDedupe) ranked = dedupeNearDuplicates(ranked);
  ranked = diversifyByDomain(ranked,{  maxPerDomain: args.maxPerDomain });
  const fused = ranked.filter((r) => !isOffTopicScrapedHit(r, ctx.query)).slice(0, args.n);

  const answered = statuses.filter((st) => st.ok);
  const failedEngines = statuses.filter((st) => !st.ok).map((st) => st.name);
  const skippedEngines = allEngines.filter((st) => st.skipped).map((st) => st.name);
  const allFailed = answered.length === 0;
  // How far should the caller trust this set? Assess over engines actually
  // attempted on this request so cooldown-skipped engines do not contradict
  // `engines_failed` (matching search.py).
  const confidence = assessConfidence({ statuses, results: fused });

  if (args.json) {
    const engines = allEngines.map(function (st) {
      const row ={  name: st.name, ok: st.ok, count: st.count, ms: st.ms, error: st.error };
      if (!st.ok && st.kind) row.kind = st.kind;
      if (st.resetMs) row.reset_ms = st.resetMs;
      if (st.attempts > 1) row.attempts = st.attempts;
      if (st.note) row.note = st.note;
      return row;
    });
    const results = fused.map(function (r, i) {
      const row = {
        rank: i + 1, title: r.title, url: r.url, snippet: r.snippet,
        score: +r.score.toFixed(4), engines: r.engines,
      };
      if (r.duplicates) row.duplicates = r.duplicates;
      return row;
    });
    console.log(JSON.stringify({
      query: ctx.query,
      // Top-level status so a script can tell "nothing found" from "everything
      // broke" without walking the engines array.
      ok: fused.length > 0,
      all_failed: allFailed,
      engines_ok: answered.map((st) => st.name),
      engines_failed: failedEngines,
      ...(skippedEngines.length ? { engines_skipped: skippedEngines } : {}),
      // kind/reset_ms let a caller tell "quota exhausted, retry in 2m" from
      // "captcha wall, try another engine" without parsing English.
      engines: engines,
      confidence: confidence,
      results: results,
    }, null, 2));
    if (allFailed) process.exitCode = 1;
    return;
  }
  const engineLine = allEngines
    .map(function (s) {
      let state;
      if (s.ok) state = s.count + " results";
      else if (s.count === 0 && s.ms === 0 && s.error.startsWith("skipped")) state = s.error;
      else state = "FAILED (" + s.error + ")";
      const note = s.note ? " [" + s.note + "]" : "";
      return s.name + ": " + state + " in " + s.ms + "ms" + note;
    })
    .join("\n  ");
  console.log("engines:\n  " + engineLine + "\n");
  // One line, above the hits: "thin evidence" is the thing a reader most
  // needs to know and the thing a result list cannot show on its own.
  const confNotes = confidence.notes.length ? " — " + confidence.notes.join("; ") : "";
  console.log("confidence: " + confidence.level + confNotes + "\n");
  if (fused.length === 0) {
    console.error("No results from any engine.");
    process.exit(1);
  }
  for (const [i, r] of fused.entries()) {
    console.log((i + 1) + ". " + r.title);
    console.log("   " + r.url);
    if (r.snippet) console.log("   " + truncateText(r.snippet, 200));
    console.log("   [" + r.engines.join(", ") + "]");
  }
}

// ───────────────────────────────────────────────────────────── main ----
async function main() {
  const args = parseStage(process.argv.slice(2));
  if (!args) return;
  const routed = routeStage(args);
  const statuses = await runStage(routed.ctx, routed.engines, args, routed.state);
  renderStage(args, routed.ctx, statuses, routed.cooldownSkipped.concat(statuses));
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

// Public surface kept at the old path: doctor.mjs, research.mjs, server.mjs and
// the test suites import from here, and moving the code is not a reason to make
// them all change their imports.
export {
  ENGINES, availableEngines, parseArgs, buildQuery, looksLikeJunk, isOffTopicScrapedHit,
  cooldownPath, searxngBaseAndAuth, setForceDirect, shouldBypassProxyUrl, routeAuto,
  extractIntlQuery,
  fetchText, stripTags, parseJson, normalizeUrl, fuse, httpBodyError,
  engineBenched, installKeyPools, arxivQueryParams, engineTier,
  parseDdgHtml, parseDdgLite, parseBingResults, parseBingRss, parseBaiduResults,
  parseSo360Desktop, parseSo360Mobile, parseBingNewsRss,
};
