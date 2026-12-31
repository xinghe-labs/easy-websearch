/**
 * Command line surface: flags, help text, config file, engine-name suggestions.
 * Everything user-visible about "how do I ask for this" lives here, so the help
 * text and the parser are written next to each other and cannot disagree.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import{  TIME_AWARE_ENGINES, parseTimeRange } from "./time-range.mjs";
import{  ENGINES, engineTier } from "./engines/registry.mjs";

const KEY_ALIASES = {
  MOONSHOT_API_KEY: ["KIMI_API_KEY"],
  GOOGLE_API_KEY: ["GOOGLE_CSE_API_KEY"],
  S2_API_KEY: ["SEMANTIC_SCHOLAR_API_KEY"],
};
function applyKeyAliases(env = process.env) {
  for (const [canonical, aliases] of Object.entries(KEY_ALIASES)) {
    if (env[canonical]) continue;
    const found = aliases.find((name) => env[name]);
    if (found) env[canonical] = env[found];
  }
}
function loadConfig() {
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  const p = path.join(base, "easy-websearch", "config.json");
  try {
    const config = JSON.parse(fs.readFileSync(p, "utf8").replace(/^\uFEFF/, ""));
    return config && typeof config === "object" && !Array.isArray(config) ? config : {};
  } catch { return {}; }
}
const USAGE = 'Usage: node search.mjs "query" [-n 10] [--days 7] [--since 7d|2026-01-01] [--site d] [--exclude-site d] [--lang zh] [--engine ddg,bing] [--timeout 8] [--no-cooldown] [--read-only] [--direct] [--json]';
const VALUE_FLAGS = new Set(["-n", "--num", "--days", "--since", "--site", "--exclude-site", "--lang", "--engine", "--timeout", "--max-per-domain"]);
const KNOWN_FLAGS = new Set([...VALUE_FLAGS, "--json", "--no-cooldown", "--read-only", "--no-dedupe", "--direct", "--fast", "--help", "-h"]);
// Shared with cli.py: 2,147,483,000 ms stays inside a 32-bit millisecond timer
// (Node's setTimeout overflows to 1 ms above 2^31-1) and inside settimeout().
const MAX_TIMEOUT_SECONDS = 2147483;
/** `--site a.com,b.com` and repeated `--site a.com --site b.com` are equivalent. */
function pushSites(list, value) {
  for (const item of String(value || "").split(",")) {
    const site = item.trim();
    if (site) list.push(site);
  }
}
const ENGINE_ALIASES = {
  duckduckgo: "ddg", ddg_html: "ddg", ddg_lite: "ddg",
  google: "serper", googlesearch: "serper", googlecse: "googlecse",
  sogou: "sogouweb", sogou_web: "sogouweb", "360": "so360", so: "so360",
  baidu_search: "baidu", bing_cn: "bing", bingcn: "bing",
  gh: "github", wiki: "wikipedia", wikipedia_zh: "wikipedia",
  arxiv_org: "arxiv", hf: "huggingface", huggface: "huggingface",
  semantischolar: "semanticscholar", s2: "semanticscholar",
  exa_mcp: "examcp", exa_mcp_free: "examcp", parallel_mcp: "parallelmcp",
  para: "parallel", context7_docs: "context7", deepwiki_mcp: "deepwiki",
  tavily_search: "tavily", brave_search: "brave", firecrawl_search: "firecrawl",
};
function resolveEngineName(raw) {
  const n = String(raw || "").trim().toLowerCase();
  if (ENGINES[n]) return n;
  if (ENGINE_ALIASES[n] && ENGINES[ENGINE_ALIASES[n]]) return ENGINE_ALIASES[n];
  return null;
}
function editDistance(a, b) {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 0; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i][j] = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
  }
  return dp[a.length][b.length];
}
function suggestEngine(raw) {
  const n = String(raw || "").trim().toLowerCase();
  let best = null;
  let bestD = Infinity;
  for (const name of Object.keys(ENGINES)) {
    const d = editDistance(n, name);
    if (d < bestD) { bestD = d; best = name; }
  }
  return bestD <= Math.max(2, Math.floor(n.length / 3)) ? best : null;
}
function printHelp() {
  // Engine lists are derived from the registry, so --help can never advertise a
  // stale subset again.
  const names = Object.keys(ENGINES);
  const tiers = { always: [], "on intent": [], "opt-in": [], "self-hosted": [], "local cli": [], "need a key": [] };
  for (const n of names) tiers[engineTier(n)].push(n);
  const wrap = (arr) => arr.join(", ");
  // Only print groups that have members — an empty "local cli" row is noise.
  const GROUPS = [
    ["always on", "always", ""],
    ["on intent", "on intent", ""],
    ["opt-in", "opt-in", "   (--engine or EASY_WEB_SEARCH_ENGINES)"],
    ["self-hosted", "self-hosted", "   (point the URL at your own instance)"],
    ["local cli", "local cli", ""],
    ["need a key", "need a key", ""],
  ];
  const engineLines = GROUPS
    .filter(([, key]) => tiers[key].length)
    .map(([label, key, hint]) => `  ${label.padEnd(11)} ${wrap(tiers[key])}${hint}`)
    .join("\n");

  console.log(USAGE);
  console.log(`
Engines (${names.length} total):
${engineLines}

Options:
  -n, --num <k>           max results, a positive integer (default 10)
  --days <n>              time window in days (fractions allowed)
  --since <when>          time window: day|week|month|year, 12h|3d|2mo|1y, or
                          2026-01-01. Honoured by: ${[...TIME_AWARE_ENGINES].join(", ")}.
                          Other engines still run and say they ignored it.
  --site <domain>         restrict to domain (repeatable)
  --exclude-site <domain> exclude domain (repeatable)
  --lang <zh|en>          language/region boost
  --engine <a,b,c>        restrict/enable engines (comma-separated, aliases ok)
  --fast                  return completed results after at most 4s of engine work
  --timeout <sec>         per-attempt timeout (default 8)
  --max-per-domain <k>    cap hits per site in the head of the list (default 3, 0 = off)
  --no-dedupe             keep near-duplicate hits (syndicated copies) that would be collapsed
  --no-cooldown           ignore the failure cooldown for this run
  --read-only             disable page caching and cooldown/state writes
  --direct                bypass any proxy for all engines (see README Troubleshooting)
  --json                  machine-readable output (adds ok / all_failed)
  --                      treat the remaining arguments as query text
  -h, --help              show this help

Config: ~/.config/easy-websearch/config.json
Run scripts/doctor.mjs to check engine health.`);
}
function parseSinceFlag(value) {
  const time = parseTimeRange(value);
  if (!time) {
    console.error("Invalid value for --since. Use a time window such as 7d, week, or a calendar date in YYYY-MM-DD format.");
    process.exit(2);
  }
  return time;
}

function parseUnsignedInteger(value) {
  const number = Number(value);
  return /^\+?[0-9]+$/.test(value.trim()) && Number.isSafeInteger(number) ? number : null;
}

function parseCountFlag(value, flag, minimum = 0) {
  const count = parseUnsignedInteger(value);
  if (count === null || count < minimum) {
    console.error(`Invalid value for ${flag}. Use a ${minimum ? "positive" : "nonnegative"} whole number.`);
    process.exit(2);
  }
  return count;
}

function parseNonnegativeDecimal(value) {
  const number = Number(value);
  return /^\+?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/.test(value.trim())
    && Number.isFinite(number) ? number : null;
}

function parseDaysFlag(value) {
  const days = parseNonnegativeDecimal(value);
  if (days === null) {
    console.error("Invalid value for --days. Use a nonnegative number of days, or --since for values like 3d.");
    process.exit(2);
  }
  return days;
}

function parseTimeoutFlag(value) {
  const seconds = parseUnsignedInteger(value);
  if (seconds === null || seconds <= 0) {
    console.error("Invalid value for --timeout. Use a positive whole number of seconds.");
    process.exit(2);
  }
  return Math.min(seconds, MAX_TIMEOUT_SECONDS) * 1000;
}

function parseArgs(argv) {
  const config = loadConfig();
  const seconds = typeof config.timeout === "number" || typeof config.timeout === "string"
    ? parseNonnegativeDecimal(String(config.timeout)) : null;
  const timeout = Math.min(seconds, MAX_TIMEOUT_SECONDS) * 1000;
  const args = {
    query: "", n: config.n ?? 10, days: config.days ?? 0, site: [], excludeSite: [], lang: config.lang || "",
    engines: config.engines || "", timeout: timeout > 0 && Number.isFinite(timeout) ? timeout : 8000,
    json: false, noCooldown: false, readOnly: false, direct: config.direct === true, help: false,
    noDedupe: config.noDedupe === true, maxPerDomain: config.maxPerDomain ?? 3,
  };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") { rest.push(...argv.slice(i + 1)); break; }
    if (a === "--help" || a === "-h") { args.help = true; continue; }
    if (a.startsWith("-") && a !== "-" && !KNOWN_FLAGS.has(a)) {
      console.error(`Unknown option: ${a}\n${USAGE}\nRun with --help for details.`);
      process.exit(2);
    }
    if (VALUE_FLAGS.has(a) && (i + 1 >= argv.length || argv[i + 1].startsWith("-"))) {
      console.error(`Missing value for option: ${a}\n${USAGE}`);
      process.exit(2);
    }
    if (a === "-n" || a === "--num") args.n = parseCountFlag(argv[++i], a, 1);
    else if (a === "--days") args.days = parseDaysFlag(argv[++i]);
    else if (a === "--since") {
      args.since = argv[++i];
      args.time = parseSinceFlag(args.since);
    }
    else if (a === "--site") pushSites(args.site, argv[++i]);
    else if (a === "--exclude-site") pushSites(args.excludeSite, argv[++i]);
    else if (a === "--lang") args.lang = argv[++i];
    else if (a === "--engine") args.engines = argv[++i];
    else if (a === "--timeout") args.timeoutLimit = args.timeout = parseTimeoutFlag(argv[++i]);
    else if (a === "--json") args.json = true;
    else if (a === "--no-cooldown") args.noCooldown = true;
    else if (a === "--read-only") args.readOnly = true;
    else if (a === "--no-dedupe") args.noDedupe = true;
    else if (a === "--max-per-domain") args.maxPerDomain = parseCountFlag(argv[++i], a);
    else if (a === "--fast") args.fast = true;
    else if (a === "--direct") args.direct = true;
    else rest.push(a);
  }
  args.query = rest.join(" ").trim();
  // --since is the richer spelling (12h / 3d / 2mo / 1y / 2026-01-01);
  // --days also accepts fractional days. Both collapse into one window
  // object the engines can translate.
  args.time ??= args.days > 0 ? { days: args.days } : undefined;
  return args;
}
export {
  MAX_TIMEOUT_SECONDS, applyKeyAliases, loadConfig, resolveEngineName, suggestEngine, printHelp, parseArgs, parseSinceFlag, parseTimeoutFlag, parseUnsignedInteger,
};
