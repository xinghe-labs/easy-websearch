#!/usr/bin/env node
/**
 * easy-websearch doctor — diagnose engine availability and configuration.
 * Zero npm dependencies. Node >= 18.
 *
 * Usage:
 *   node doctor.mjs [--timeout 8] [--json] [--strict] [--direct]
 *                   [--health-dir docs] [--clear-cooldown]
 *
 * Runs one tiny real search per available engine (concurrently) and reports
 * per-engine status, latency, and configuration gaps.
 *
 * --health-dir writes a machine-readable snapshot (engine-health.json) plus a
 * rendered status page (engine-health.md) into that directory. In this mode
 * probes run one at a time so each engine's requests can be attributed to
 * direct vs proxy egress; nothing else about the probe changes.
 *
 * Status: OK | SKIP (key not set) | WARN (transient: anti-bot, rate limit,
 * timeout, unparsable response) | FAIL (real problem, e.g. bad config).
 * By default transient failures are reported as WARN and do NOT change the
 * exit code — public engines block datacenter exits all the time and that is
 * not a broken install. `--strict` treats every failure as FAIL.
 *
 * Exit code: 0 all tested engines OK or WARN, 1 any FAIL, 2 nothing testable.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ENGINES, availableEngines, setForceDirect } from "./search.mjs";
import { engineTier } from "./engines/registry.mjs";
import { setFetchStub, shouldBypassProxyUrl } from "./http.mjs";
import { buildHealthSnapshot, renderHealthMarkdown } from "./health.mjs";
import { classifyFailure, describeKind, resolveKeys, KeyPool, withKeyRetry, FAILURE_KIND } from "./cooldown.mjs";
import { redactSecrets, oneLine } from "./safe-text.mjs";
import { clearCooldowns, cooldownPath, loadCooldowns, engineCooldownApplies } from "./state.mjs";

const args = process.argv.slice(2);
const getOpt = (name, dflt) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : dflt;
};
const timeoutSec = parseInt(getOpt("--timeout", "8"), 10) || 8;
const asJson = args.includes("--json");
const strict = args.includes("--strict");
const healthDir = getOpt("--health-dir", "") || "";
const proxyEnv = process.env.HTTPS_PROXY || process.env.https_proxy ||
  process.env.HTTP_PROXY || process.env.http_proxy || "";
const forceDirect = args.includes("--direct") || process.env.EASY_WEB_SEARCH_DIRECT === "1";

// Failures that say "the network/engine is having a bad day", not "your
// install is broken". Demoted to WARN unless --strict is passed. The failure
// classifier decides first; this regex is the fallback for messages the
// classifier cannot place.
const TRANSIENT =
  /anti-bot|security verification|captcha|challenge|anomaly|blocked|rate limit|too many requests|\b429\b|\btimeout\b|no results parsed|HTTP 202|HTTP 403|HTTP 5\d\d/i;
if (forceDirect) {
  setForceDirect(true);
}
const timeoutMs = timeoutSec * 1000;

// --clear-cooldown: reset the failure-cooldown state and exit.
if (args.includes("--clear-cooldown")) {
  const file = cooldownPath();
  try {
    if (clearCooldowns()) console.log(`cooldown state cleared: ${file}`);
    else console.log(`no cooldown state to clear (${file})`);
  } catch (error) {
    console.error(`failed to clear cooldown state (${file}): ${error.message}`);
    process.exit(1);
  }
  process.exit(0);
}

const ALL = Object.keys(ENGINES);
const defaultSet = availableEngines("");
const optIn = (process.env.EASY_WEB_SEARCH_ENGINES || "")
  .split(",").map((s) => s.trim()).filter(Boolean);

const ctx = { query: "hello world", n: 1, days: 0, lang: "", timeout: timeoutMs, engines: "", json: false };
// Probes for vertical engines the shared phrase cannot exercise: OSV's package
// lookup requires an ecosystem and "hello world" names none.
const PROBE_QUERIES = { osv: "lodash npm" };

// --health-dir: record whether each engine's outgoing requests go direct or
// through the proxy, so the published snapshot can show the route per engine.
// The recorder delegates to the real transport and is only installed in this
// mode; probes run sequentially so a single capture slot is enough.
let healthCapture = null;
if (healthDir) {
  setFetchStub((url, opts, real) => {
    const cap = healthCapture;
    if (cap) {
      cap.requests += 1;
      const https = /^https:/i.test(String(url));
      if (proxyEnv && https && !forceDirect && !shouldBypassProxyUrl(url)) cap.proxy += 1;
    }
    return real(url, opts);
  });
}

// Surface cooldown state so users see why an engine was being skipped, with
// the failure kind and the remaining minutes (a 6h auth bench and a 2min
// captcha bench are very different news).
const cooldownState = loadCooldowns();
const cooldownNote = (name) => {
  const cd = cooldownState[name];
  if (!cd?.until || cd.until <= Date.now() || !engineCooldownApplies(name, cd)) return "";
  const mins = Math.ceil((cd.until - Date.now()) / 60000);
  const kind = cd.kind ? `${describeKind(cd.kind)}; ` : "";
  return ` [cooldown ${mins}m: ${kind}${cd.reason || "recent failure"}]`;
};

// Engines configured with a key pool (EASY_WEB_SEARCH_<ENGINE>_KEYS=k1,k2).
// Worth surfacing: it changes what a 429 means for that engine.
const pools = [];
for (const [name, e] of Object.entries(ENGINES)) {
  if (typeof e !== "object" || !e.key) continue;
  if (e.setup === "instance") continue;
  const n = resolveKeys(name, e.key).length;
  if (n > 1) pools.push(`${name}(${n} keys)`);
}

// Where to apply for each engine's key (shown in SKIP notes — BYOK friction
// should be near zero).
// A self-hosted engine's env var is an endpoint, not a credential: say where to
// point it instead of where to sign up.
const INSTANCE_HINTS = {
  SEARXNG_BASE_URL: "point it at your SearXNG instance (README: SearXNG)",
  NINEROUTER_BASE_URL: "point it at your router base URL, e.g. https://your-router/v1",
};

const KEY_URLS = {
  BRAVE_API_KEY: "brave.com/search/api",
  TAVILY_API_KEY: "app.tavily.com",
  SERPER_API_KEY: "serper.dev",
  EXA_API_KEY: "dashboard.exa.ai",
  FIRECRAWL_API_KEY: "firecrawl.dev",
  BOCHA_API_KEY: "open.bochaai.com",
  METASO_API_KEY: "metaso.cn/search-api/api-keys",
  LINKUP_API_KEY: "linkup.so",
  OLLAMA_API_KEY: "ollama.com → Account → API keys",
  ANYSEARCH_API_KEY: "anysearch.com",
  KEENABLE_API_KEY: "keenable.ai",
  GOOGLE_API_KEY: "console.cloud.google.com → APIs → Custom Search API",
  GOOGLE_CX: "programmablesearchengine.google.com → search engine id",
  GITEE_TOKEN: "gitee.com/profile/personal_access_tokens",
  S2_API_KEY: "semanticscholar.org/product/api (free, lifts 429s)",
  SERPAPI_API_KEY: "serpapi.com/manage-api-key",
  SERPBASE_API_KEY: "serpbase.dev",
  SEARCHAPI_API_KEY: "www.searchapi.io",
  SERPLY_API_KEY: "serply.io",
  XCRAWL_API_KEY: "xcrawl.com",
  KAGI_API_KEY: "kagi.com/settings?p=api",
  SERPDIVE_API_KEY: "serpdive.com/dashboard/keys",
  VALYU_API_KEY: "platform.valyu.ai",
  YOU_API_KEY: "you.com/platform/api-keys",
  JINA_API_KEY: "jina.ai/api-dashboard",
  SEARCH1API_API_KEY: "dashboard.search1api.com",
  SEARCHINFINITY_API_KEY: "console.byteplus.com/search-infinity/api-key",
  QUERIT_API_KEY: "querit.ai/en/dashboard/api-keys",
  SOFYA_API_KEY: "sofya.co/dashboard",
  OUTCRAWL_API_KEY: "outcrawl.ai",
  CERAMIC_API_KEY: "platform.ceramic.ai/keys",
  TINYFISH_API_KEY: "agent.tinyfish.ai/api-keys",
  TABSTACK_API_KEY: "console.tabstack.ai",
  PARALLEL_API_KEY: "platform.parallel.ai",
  DEEPSEEK_API_KEY: "platform.deepseek.com/api_keys",
  KIMI_API_KEY: "platform.moonshot.cn",
  PERPLEXITY_API_KEY: "perplexity.ai/settings/api",
  OPENAI_API_KEY: "platform.openai.com/api-keys",
  XAI_API_KEY: "console.x.ai",
  GEMINI_API_KEY: "aistudio.google.com/apikey",
  MISTRAL_API_KEY: "console.mistral.ai/api-keys",
  BAIZHI_API_KEY: "agent-toolkit.app.baizhi.cloud",
  ZAI_API_KEY: "open.bigmodel.cn",
  ZHIHU_API_KEY: "developer.zhihu.com",
  YANDEX_API_KEY: "Yandex Cloud → Search API v2 (Api-Key)",
  YANDEX_FOLDER_ID: "console.cloud.yandex.com → folder id that owns the key",
  ANTHROPIC_API_KEY: "console.anthropic.com → API keys",
  NINEROUTER_BASE_URL: "self-hosted — set the router base URL (…/v1)",
  CLOUDFLARE_API_TOKEN: "dash.cloudflare.com → API Tokens (+ CLOUDFLARE_ACCOUNT_ID)",
  BRIGHTDATA_API_KEY: "brightdata.com (+ BRIGHTDATA_ZONE)",
};

// Engines whose request shape was written from the provider's docs and covered
// by parser unit tests, but never exercised against the live endpoint (no key
// was available when they were added). Listed separately so nobody reads a
// green doctor as "this endpoint is known good".
const UNVERIFIED = new Set(["zhihu", "zhihusite", "yandex", "claude", "deepseek"]);

const STATUS_MARK = { OK: "✓", FAIL: "✗", WARN: "⚠", SKIP: "–" };

const probeEngine = async (name) => {

  const e = ENGINES[name];
  const key = typeof e === "function" ? null : e.key;
  const optionalKey = typeof e === "object" && !!e.optionalKey;
  const backup = typeof e === "object" && !!e.backup;
  const keys = key && e.setup !== "instance" ? resolveKeys(name, key) : [];
  // An engine can need more than one variable (yandex wants a key AND the
  // billing folder it belongs to). Missing any of them is a SKIP, not a FAIL.
  const missing = [];
  if (key && !(e.setup === "instance" ? process.env[key] : keys.length) && !optionalKey) missing.push(key);
  if (typeof e === "object" && Array.isArray(e.extraKeys)) {
    for (const extra of e.extraKeys) if (!process.env[extra]) missing.push(extra);
  }
  const keyMissing = missing.length > 0;
  const enabled = defaultSet.includes(name) || optIn.includes(name);
  if (keyMissing) {
    // "get it: <signup>" is wrong advice for a prerequisite that is not a
    // credential — a self-hosted instance or a local CLI is configured, not
    // applied for. Say what to do instead of where to sign up.
    const setup = typeof e === "object" ? e.setup : null;
    let note;
    if (setup === "instance") note = `${key} not set — ${INSTANCE_HINTS[key] || "point it at your own instance (see README)"}`;
    else if (setup === "cli") note = `${key} not set — install the local CLI (README)`;
    else {
      const urls = missing.map((v) => KEY_URLS[v]).filter(Boolean);
      note = `${missing.join(" + ")} not set${urls.length ? ` — get it: ${urls.join(" ; ")}` : ""}`;
    }
    return { engine: name, status: "SKIP", ms: 0, note };
  }
  const t0 = Date.now();
  const probeCtx = PROBE_QUERIES[name] ? { ...ctx, query: PROBE_QUERIES[name] } : ctx;
  try {
    const fn = typeof e === "function" ? e : e.fn;
    let results;
    if (keys.length) {
      const pool = new KeyPool({ state: { ...cooldownState.__keys } });
      const outcome = await withKeyRetry(keys, (credential) =>
        fn({ ...probeCtx, env: { ...process.env, [key]: credential } }), { pool });
      if (!outcome.ok) {
        if (outcome.tried.every((attempt) => attempt.skipped)) {
          return { engine: name, status: "SKIP", ms: Date.now() - t0,
            note: "all configured keys are in cooldown" };
        }
        throw outcome.error;
      }
      results = outcome.value;
    } else results = await fn(probeCtx);
    return {
      engine: name, status: "OK", ms: Date.now() - t0,
      note: `${results.length} result${results.length === 1 ? "" : "s"}` +
        (backup ? " [backup]" : "") + (enabled ? "" : " [not in default set]") + cooldownNote(name),
    };
  } catch (err) {
    // Error strings end up in terminals, JSON output and bug reports.
    let message = err.message || "unknown error";
    for (const credential of [...keys].sort((a, b) => b.length - a.length)) {
      message = message.replaceAll(credential, "[REDACTED]");
    }
    const msg = redactSecrets(message);
    const kind = classifyFailure(err);
    return {
      engine: name, status: "FAIL", ms: Date.now() - t0, kind, backup,
      note: msg + (backup ? " [backup]" : "") + cooldownNote(name),
    };
  }
};

let rows;
if (healthDir) {
  rows = [];
  for (const name of ALL) {
    healthCapture = { requests: 0, proxy: 0 };
    const row = await probeEngine(name);
    row.requests = healthCapture.requests;
    row.route = healthCapture.requests === 0 ? null : healthCapture.proxy > 0 ? "proxy" : "direct";
    rows.push(row);
  }
  healthCapture = null;
} else {
  rows = await Promise.all(ALL.map(probeEngine));
}

// A vertical engine that needs a specific query shape (deepwiki wants an
// owner/repo) has not failed — the probe query simply does not apply.
for (const r of rows) {
  // Tag the engines whose live endpoint has never answered: they are SKIPs for
  // the usual reason (no key), but a green doctor must not read as proof.
  if (r.status === "SKIP" && UNVERIFIED.has(r.engine)) {
    r.unverified = true;
  }
  if (r.status === "FAIL" && /no owner\/repo in query/i.test(r.note)){ 
    r.status = "SKIP";
    r.note = "needs an owner/repo in the query — not a failure";
  }
}
const tested = rows.filter((r) => r.status !== "SKIP");
if (!strict) {
  for (const r of rows) {
    if (r.status !== "FAIL") continue;
    // The classifier knows "this is a captcha" vs "this key is dead"; the
    // regex only covers messages it could not place.
    const transientKind = r.kind === FAILURE_KIND.BLOCKED || r.kind === FAILURE_KIND.RATE_LIMIT ||
      r.kind === FAILURE_KIND.TIMEOUT || r.kind === FAILURE_KIND.SERVER ||
      r.kind === FAILURE_KIND.NETWORK || r.kind === FAILURE_KIND.EMPTY;
    const unenabledBackup = Boolean(r.backup) && !optIn.includes(r.engine);
    if (transientKind || TRANSIENT.test(r.note) || unenabledBackup) r.status = "WARN";
  }
}
const failed = rows.filter((r) => r.status === "FAIL");
const warned = rows.filter((r) => r.status === "WARN");
const proxy = proxyEnv;
const SCRAPE = ["ddg", "bing", "baidu", "sogouweb", "so360"];
const scrapeFailed = failed.filter((r) => SCRAPE.includes(r.engine));
const proxyHint = (proxy && scrapeFailed.length >= 2)
  ? [`hint: ${scrapeFailed.length} scrape engines failed while a proxy is active —`,
     `      anti-bot layers block datacenter proxy exits. Bypass with:`,
     `      no_proxy=<domain>  |  EASY_WEB_SEARCH_DIRECT=1  |  doctor --direct`]
  : [];

if (healthDir) {
  const snapshot = buildHealthSnapshot({
    generatedAt: new Date().toISOString(),
    probe: {
      runner: process.env.GITHUB_ACTIONS === "true" ? "github-actions" : "local",
      runtime: `node ${process.version}`,
      os: `${process.platform} ${process.arch}`,
      query: ctx.query,
      timeout_s: timeoutSec,
      proxy_env: Boolean(proxyEnv),
      direct_flag: forceDirect,
    },
    rows: rows.map((r) => ({ ...r, tier: engineTier(r.engine) })),
  });
  mkdirSync(healthDir, { recursive: true });
  const jsonPath = join(healthDir, "engine-health.json");
  const mdPath = join(healthDir, "engine-health.md");
  writeFileSync(jsonPath, JSON.stringify(snapshot, null, 2) + "\n");
  writeFileSync(mdPath, renderHealthMarkdown(snapshot));
  console.error(`health snapshot written: ${jsonPath}, ${mdPath}`);
}

if (asJson) {
  console.log(JSON.stringify({
    node: process.version,
    proxy: proxy || null,
    cooldownStateFile: cooldownPath(),
    keyPools: pools,
    hints: proxyHint,
    engines: rows,
    strict,
    summary: { tested: tested.length, failed: failed.length, warned: warned.length,
      skipped: rows.filter((r) => r.status === "SKIP" && !r.unverified).length,
      unverified: rows.filter((r) => r.unverified).length },
  }, null, 2));
} else {
  console.log(`easy-websearch doctor — node ${process.version}${proxy ? ` | proxy: ${proxy}` : " | no proxy env"}${strict ? " | strict" : ""}`);
  if (pools.length) console.log(`key pools: ${pools.join(", ")} — a 401/429 rotates to the next key before the engine is benched`);
  const w = Math.max(...rows.map((r) => r.engine.length)) + 2;
  const printRow = (r) =>
    console.log(`  ${STATUS_MARK[r.status] || "-"} ${r.engine.padEnd(w)} ${r.status.padEnd(5)} ${String(r.ms).padStart(5)}ms  ${oneLine(r.note, 200)}`);
  const unverified = rows.filter((r) => r.unverified);
  for (const r of rows) if (!r.unverified) printRow(r);
  if (unverified.length) {
    console.log("");
    console.log("unverified over the wire (" + unverified.length + ") — request shape written from the docs,");
    console.log("parser unit-tested, live endpoint never run. Treat these as unproven.");
    for (const r of unverified) printRow(r);
  }
  const skipped = rows.filter((r) => r.status === "SKIP").length - unverified.length;
  console.log(`\n${tested.length} tested, ${skipped} skipped, ${unverified.length} unverified, ${failed.length} failed, ${warned.length} warned`);
  if (skipped > 0) {
    console.log(`– = optional engines with no key configured (${skipped}). Nothing is broken —`);
    console.log(`  set a key to enable one; each SKIP line above names the variable and signup URL.`);
  }
  if (warned.length && !strict) {
    console.log("⚠ = transient (anti-bot / rate limit / timeout) — expected on public engines, not an install problem");
    console.log("  run with --strict to treat these as failures");
  }
  for (const line of proxyHint) console.log(line);
}
process.exit(failed.length ? 1 : tested.length ? 0 : 2);
