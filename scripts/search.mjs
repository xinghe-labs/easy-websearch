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
import { fork } from "node:child_process";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import {
  parseArgs, printHelp, resolveEngineName, suggestEngine, applyKeyAliases,
} from "./cli.mjs";
import{  ENGINES, availableEngines, engineTier } from "./engines/registry.mjs";
import{  buildQuery, routeAuto, extractIntlQuery } from "./query.mjs";
import{  fuse, isOffTopicScrapedHit, looksLikeJunk } from "./rank.mjs";
import {
  fetchText, setForceDirect, stripTags, parseJson, httpBodyError,
  shouldBypassProxyUrl, withTimeoutLimit,
} from "./http.mjs";
import {
  normalizeUrl, fuseResults, dedupeNearDuplicates, diversifyByDomain, assessConfidence,
} from "./fuse.mjs";
import {
  classifyFailure, cooldownMsFor, describeKind, FAILURE_KIND, keyId, KeyPool, numOr, resolveKeys,
} from "./cooldown.mjs";
import {
  cooldownPath, loadCooldowns, updateCooldowns, engineBenched, engineCooldownApplies, installKeyPools,
} from "./state.mjs";
import{  redactSecrets, oneLine, truncateText } from "./safe-text.mjs";
import{  TIME_AWARE_ENGINES } from "./time-range.mjs";
import{  searxngBaseAndAuth, arxivQueryParams } from "./engines/api.mjs";
import {
  parseDdgHtml, parseDdgLite, parseBingResults, parseBingRss, parseBaiduResults,
  parseSo360Desktop, parseSo360Mobile, parseBingNewsRss,
} from "./engines/scrape.mjs";

const USAGE_HINT = 'Usage: node search.mjs "query" [-n 10] [--days 7] [--site d] [--engine ddg,bing] [--json]';
const FAST_SEARCH_TIMEOUT = 4000;
const FAST_WORKER_FLAG = "--fast-worker";
const DEADLINE_KIND = "deadline_exceeded";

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
  setForceDirect(args.direct || process.env.EASY_WEB_SEARCH_DIRECT === "1");
  if (args.readOnly) {
    process.env.EASY_WEB_SEARCH_READ_ONLY = "1";
    process.env.EASY_WEB_SEARCH_NO_CACHE = "1";
  }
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
  const inCooldown = engines.filter((n) => numOr(state[n] && state[n].until) > now
    && engineCooldownApplies(n, state[n]));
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
function makeRunner(ctx, keyState, publishKeyOutcome) {
  const keyPool = new KeyPool({ state: { ...keyState } });
  return async function (name) {
    const e = ENGINES[name];
    const fn = typeof e === "function" ? e : e.fn;
    const keyEnv = e.key;
    const keys = keyEnv && e.setup !== "instance" ? resolveKeys(name, keyEnv) : [];
    if (keyEnv && e.setup !== "instance" && !e.optionalKey && !keys.length) {
      return { name, ok: false, count: 0, ms: 0, results: [], skipped: true,
        kind: FAILURE_KIND.CONFIG, error: `missing key: set ${keyEnv} or EASY_WEB_SEARCH_${name.toUpperCase()}_KEYS` };
    }
    const started = performance.now();
    let attempts = 0;
    let failure;

    function record(outcome) {
      keyPool.applyOutcome(outcome);
      publishKeyOutcome?.(outcome);
    }

    for (const key of keys.length ? keys : [null]) {
      if (attempts >= 3) break;
      if (key && keyPool.isCooling(key)) continue;
      attempts++;
      const attemptStarted = Date.now();
      const attemptCtx = key ? { ...ctx, env: { ...ctx.env, [keyEnv]: key } } : ctx;
      try {
        const results = await withTimeoutLimit(ctx.timeoutLimit, () => fn(attemptCtx));
        if (key) record({ id: keyId(key), at: attemptStarted });
        const completedAt = Date.now();
        return { name, ok: true, count: results.length, ms: Math.floor(performance.now() - started),
          completedAt, results, error: "", attempts };
      } catch (err) {
        const kind = classifyFailure(err, undefined, { keyless: !keyEnv });
        const message = String(err?.message ?? err);
        const error = redactSecrets(key ? message.replaceAll(key, "[REDACTED]") : message);
        const resetMs = err?.resetMs;
        failure = { kind, error, resetMs };
        if (!key || (kind !== FAILURE_KIND.AUTH && kind !== FAILURE_KIND.RATE_LIMIT)) break;
        record({ id: keyId(key), kind, at: Date.now(), reason: error, resetMs });
      }
    }
    if (!attempts) {
      return { name, ok: false, count: 0, ms: 0, results: [], skipped: true,
        error: "skipped (all configured keys are in cooldown)" };
    }
    const retryPending = failure && (failure.kind === FAILURE_KIND.AUTH || failure.kind === FAILURE_KIND.RATE_LIMIT)
      && keys.some((key) => !keyPool.isCooling(key));
    const completedAt = Date.now();
    return { name, ok: false, count: 0, ms: Math.floor(performance.now() - started),
      completedAt, results: [], attempts, ...failure,
      ...(retryPending ? { note: "credential retry limit reached; other keys remain available for the next search" } : {}) };
  };
}

function runFastWorker() {
  // An outer caller can kill the search command before its own deadline.
  // Exit on IPC disconnect so no engine work survives a dead parent.
  process.once("disconnect", () => process.exit());
  process.once("message", async ({ ctx, engines, keyState, noCooldown }) => {
    const publish = (message) => {
      if (process.connected) process.send(message, () => {});
    };
    try {
      setForceDirect(ctx.direct || process.env.EASY_WEB_SEARCH_DIRECT === "1");
      const publishOutcome = noCooldown ? null : (keyOutcome) => publish({ keyOutcome });
      const runEngine = makeRunner(ctx, keyState, publishOutcome);
      await Promise.all(engines.map(async (name) => {
        publish({ status: await runEngine(name) });
      }));
    } catch (err) {
      publish({ error: redactSecrets(err.message) });
    }
  });
}

/** Isolate engine work so the deadline can also stop DNS and stalled redirects. */
function runFastPool(ctx, engines, keyState, publishOutcome) {
  return new Promise((resolve, reject) => {
    const deadline = performance.now() + FAST_SEARCH_TIMEOUT;
    const child = fork(fileURLToPath(import.meta.url), [FAST_WORKER_FLAG], {
      stdio: ["ignore", "ignore", "inherit", "ipc"],
      execArgv: [],
    });
    const completed = new Map();
    let expired = false;
    let stopping = false;
    let workerError;

    function stop() {
      if (stopping) return;
      stopping = true;
      clearTimeout(timer);
      child.kill("SIGKILL");
    }

    function expire() {
      expired = true;
      stop();
    }

    function fail(err) {
      if (stopping) return;
      workerError = err;
      stop();
    }

    const timer = setTimeout(expire, Math.max(0, Math.ceil(deadline - performance.now())));
    child.on("message", (message) => {
      if (stopping) return;
      if (performance.now() >= deadline) { expire(); return; }
      if (message.status) {
        completed.set(message.status.name, message.status);
        if (completed.size === engines.length) stop();
      } else if (message.keyOutcome) {
        publishOutcome?.(message.keyOutcome);
      } else if (message.error) {
        fail(new Error(message.error));
      }
    });
    child.on("error", fail);
    child.on("close", () => {
      clearTimeout(timer);
      if (!expired && completed.size !== engines.length) {
        reject(workerError || new Error("fast search worker exited before reporting all engines"));
        return;
      }
      resolve(engines.map((name) => completed.get(name) ?? {
        name, ok: false, count: 0, ms: FAST_SEARCH_TIMEOUT, results: [],
        kind: DEADLINE_KIND, error: "fast search deadline reached",
      }));
    });
    child.send({ ctx, engines, keyState, noCooldown: !publishOutcome }, (err) => {
      if (err) fail(err);
    });
  });
}

/**
 * Run the pool, then fold the outcome back into cooldown state. Successes
 * clear, failures arm a cooldown, and an engine that keeps answering with zero
 * hits is benched too — a dead upstream should stop taking a slot on every run
 * instead of costing seconds for nothing.
 */
async function runStage(ctx, engines, args, state) {
  const keyOutcomes = [];
  const publishOutcome = args.noCooldown ? null : (outcome) => keyOutcomes.push(outcome);
  const statuses = args.fast && engines.length
    ? await runFastPool(ctx, engines, state.__keys, publishOutcome)
    : await Promise.all(engines.map(makeRunner(ctx, state.__keys, publishOutcome)));
  const attempted = statuses.some((status) => !status.skipped && status.kind !== DEADLINE_KIND);
  if (!args.noCooldown && (attempted || keyOutcomes.length)) {
    updateCooldowns((fresh) => recordCooldowns(fresh, statuses, keyOutcomes), { fast: args.fast });
  }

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

function recordCooldowns(state, statuses, keyOutcomes) {
  const EMPTY_STREAK_LIMIT = 2;
  const keyPool = new KeyPool({ state: state.__keys });
  for (const outcome of keyOutcomes) keyPool.applyOutcome(outcome);
  let dirty = keyPool.dirty;
  if (keyPool.dirty) {
    if (Object.keys(keyPool.state).length) state.__keys = keyPool.state;
    else delete state.__keys;
  }
  for (const s of statuses) {
    if (s.skipped || s.kind === DEADLINE_KIND) continue;
    const previous = state[s.name];
    const updatedAt = numOr(previous?.updated_at);
    const hasHits = s.ok && s.count > 0;
    const recovered = previous?.until === 0 && !previous.zeros && !previous.kind;
    // Another process may have committed a newer result while a peer engine
    // was still running. A hit wins ties at the clock's millisecond precision.
    if ((updatedAt > s.completedAt && (s.ok || recovered)) ||
        (updatedAt === s.completedAt && recovered && !hasHits)) continue;
    const prev = engineCooldownApplies(s.name, previous) ? previous : undefined;
    if (hasHits) {
      state[s.name] = { until: 0, updated_at: s.completedAt };
    } else if (s.ok) {
      const zeros = numOr(prev?.zeros) + 1;
      if (zeros >= EMPTY_STREAK_LIMIT) {
        state[s.name] = {
          until: s.completedAt + cooldownMsFor(FAILURE_KIND.EMPTY),
          reason: "no results in " + zeros + " consecutive queries",
          kind: FAILURE_KIND.EMPTY,
          zeros,
          updated_at: s.completedAt,
        };
      } else {
        state[s.name] = { ...prev, zeros, updated_at: s.completedAt };
      }
    } else {
      const kind = s.kind || classifyFailure(s.error);
      if (!engineCooldownApplies(s.name, { kind })) {
        if (previous && !prev) {
          state[s.name] = { until: 0, updated_at: s.completedAt };
          dirty = true;
        }
        continue;
      }
      // Only an applicable prior cooldown can contribute its duration or failures.
      const failures = numOr(prev?.failures) + 1;
      const ms = cooldownMsFor(kind, failures, s.resetMs ?? null);
      const until = s.completedAt + ms;
      const record = numOr(prev?.until) > until ? prev : { until, reason: oneLine(s.error, 120), kind };
      state[s.name] = { ...record, failures, updated_at: Math.max(updatedAt, s.completedAt) };
    }
    dirty = true;
  }
  return dirty;
}

// ──────────────────────────────────────────────────── stage 4: render ----
/**
 * Filter, fuse, then print. The visible page is ten *different* hits when ten
 * exist: syndicated copies collapse and one site cannot own every slot.
 */
function renderStage(args, ctx, statuses, allEngines) {
  let ranked = fuseResults(statuses.filter((s) => s.ok), {
    sites: args.site, excludeSites: args.excludeSite,
  });
  // Collapse syndicated copies (the same article on a mirror, a partner or a
  // content farm) and stop one site from owning every slot. Both run before
  // the -n cut so the visible page is ten *different* hits when ten exist.
  if (!args.noDedupe) ranked = dedupeNearDuplicates(ranked);
  ranked = diversifyByDomain(ranked,{  maxPerDomain: args.maxPerDomain });
  const fused = ranked.filter((r) => !isOffTopicScrapedHit(r, ctx.query)).slice(0, args.n);

  const completed = statuses.filter((st) => !st.skipped && st.kind !== DEADLINE_KIND);
  const cancelledEngines = statuses.filter((st) => st.kind === DEADLINE_KIND).map((st) => st.name);
  const partial = cancelledEngines.length > 0;
  const answered = completed.filter((st) => st.ok);
  const failedEngines = completed.filter((st) => !st.ok).map((st) => st.name);
  const skippedEngines = allEngines.filter((st) => st.skipped).map((st) => st.name);
  const allFailed = !partial && completed.length > 0 && answered.length === 0;
  // How far should the caller trust this set? Assess over engines actually
  // attempted on this request so cooldown-skipped engines do not contradict
  // `engines_failed` (matching search.py).
  const confidence = assessConfidence({ statuses: completed, results: fused });

  if (args.json) {
    const engines = allEngines.map(function (st) {
      const row ={  name: st.name, ok: st.ok, count: st.count, ms: st.ms, error: st.error };
      if (!st.ok && st.kind) row.kind = st.kind;
      if (st.skipped) row.skipped = true;
      if (st.resetMs != null) row.reset_ms = st.resetMs;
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
      ...(partial ? { partial: true, engines_cancelled: cancelledEngines } : {}),
      // kind/reset_ms let a caller tell "quota exhausted, retry in 2m" from
      // "captcha wall, try another engine" without parsing English.
      engines: engines,
      confidence: confidence,
      results: results,
    }, null, 2));
    if (answered.length === 0) process.exitCode = 1;
    return;
  }
  const engineLine = allEngines
    .map(function (s) {
      let state;
      if (s.ok) state = s.count + " results";
      else if (s.kind === DEADLINE_KIND) state = "cancelled (" + s.error + ")";
      else if (s.skipped) state = s.error;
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
    console.error(partial ? "No results before the fast search deadline." : "No results from any engine.");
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
  let statuses;
  try {
    statuses = await runStage(routed.ctx, routed.engines, args, routed.state);
  } catch (err) {
    if (!args.fast) throw err;
    console.error("Error: fast search failed: " + redactSecrets(err.message));
    process.exitCode = 1;
    return;
  }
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
if (isEntryScript(import.meta.url)) {
  if (process.send && process.argv[2] === FAST_WORKER_FLAG) runFastWorker();
  else await main();
}

// Public surface kept at the old path: doctor.mjs, research.mjs, server.mjs and
// the test suites import from here, and moving the code is not a reason to make
// them all change their imports.
export {
  ENGINES, availableEngines, parseArgs, buildQuery, looksLikeJunk, isOffTopicScrapedHit, makeRunner, recordCooldowns,
  cooldownPath, searxngBaseAndAuth, setForceDirect, shouldBypassProxyUrl, routeAuto,
  extractIntlQuery,
  fetchText, stripTags, parseJson, normalizeUrl, fuse, httpBodyError,
  engineBenched, installKeyPools, arxivQueryParams, engineTier,
  parseDdgHtml, parseDdgLite, parseBingResults, parseBingRss, parseBaiduResults,
  parseSo360Desktop, parseSo360Mobile, parseBingNewsRss,
};
