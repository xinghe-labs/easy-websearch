#!/usr/bin/env node
/**
 * easy-websearch MCP Server
 * Protocol: JSON-RPC 2.0 over stdio (NDJSON)
 * Zero npm dependencies. Node >= 18.
 *
 * Engines are loaded from the shared registry. The default pool works
 *   without API keys.
 *
 * Tools:
 *   web_search      — multi-engine search with RRF fusion
 *   read_page       — URL → Markdown page reader
 *   deep_research   — multi-round evidence collector
 *   engine_status   — engine health check
 *
 * Setup (Claude Desktop / Cursor / any MCP client):
 *   { "mcpServers": { "easy-websearch": { "command": "node", "args": ["<path>/server.mjs"] } } }
 *
 * Or via npx: { "command": "npx", "args": ["-y", "easy-websearch", "mcp-serve"] }
 */
import readline from "node:readline";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { ENGINES, engineTier } from "./scripts/search.mjs";
import { KeyPool, resolveKeys, describeKind } from "./scripts/cooldown.mjs";
import { loadCooldowns, engineCooldownApplies } from "./scripts/state.mjs";

// ────────────────────────────────────────── state ──
import { readFileSync } from "node:fs";
// package.json is only used for the advertised version — never let a broken or
// missing file take the whole MCP server down.
let pkgVersion = "0.0.0";
try {
  pkgVersion = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")).version || pkgVersion;
} catch { /* fall back to the placeholder version */ }
const SERVER_INFO = { name: "easy-websearch", version: pkgVersion };
const PROTOCOL_VERSION = "2024-11-05";
const MAX_PAGE_CHARS = 60_000;

// ─────────────────────────────── tool definitions ──
const TOOLS = [
  {
    name: "web_search",
    description:
      "Multi-engine web search with Reciprocal Rank Fusion. Queries available " +
      `engines in parallel from a catalogue of ${Object.keys(ENGINES).length}. 11 keyless engines out of the box ` +
      "(DuckDuckGo, Bing, Baidu, Sogou, 360, Mwmbl, Degoog, Exa MCP, Parallel " +
      "MCP, Toutiao, Keenable), plus searxng when SEARXNG_BASE_URL is set and keyed providers " +
      "when their key is configured. Returns ranked results with per-engine " +
      "attribution. Works with zero API keys.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "The search query" },
        lang: { type: "string", enum: ["zh", "en"], description: "Language/region boost" },
        n: { type: "integer", description: "Max results (default 10)", minimum: 1, maximum: 50, default: 10 },
        engines: { type: "string", description: "Comma-separated engine names to restrict/enable" },
        site: { type: "string", description: "Only return hits from these domains (comma-separated)" },
        exclude_site: { type: "string", description: "Drop hits from these domains (comma-separated)" },
        since: { type: "string", description: "Time window: day|week|month|year, 12h|3d|2mo|1y, or 2026-01-01. Applied only by engines that support it; the rest report a note." },
        days: { type: "number", description: "Time window in days, including fractions. Use 0 to clear the configured window. since takes precedence." },
        fast: { type: "boolean", description: "Use a smaller default pool and a 4-second search deadline. Returns completed hits and identifies any engines canceled at the deadline." },
        direct: { type: "boolean", description: "Bypass proxy for all engines" },
        no_cooldown: { type: "boolean", description: "Ignore the failure cooldown for this run" },
        read_only: { type: "boolean", description: "Disable page caching and cooldown/state writes for this run" },
        no_dedupe: { type: "boolean", description: "Keep near-duplicate hits that would be collapsed" },
        max_per_domain: { type: "number", description: "Cap hits per site in the head of the list (default 3, 0 = off)", minimum: 0, maximum: 50, default: 3 },
        timeout: { type: "number", description: "Per-attempt timeout in seconds (default 8)", minimum: 1, maximum: 60 },
      },
      required: ["query"],
    },
  },
  {
    name: "read_page",
    description:
      "Read a URL as Markdown. Five-step fallback chain: direct fetch → " +
      "exa MCP reader (keyless) → parallel MCP reader (keyless) → Firecrawl " +
      "(if FIRECRAWL_API_KEY) → r.jina.ai reader. Returns clean Markdown.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "The URL to read" },
        max_chars: { type: "integer", description: "Max body length (default 8000, 0 returns metadata and an empty body)",
          minimum: 0, maximum: MAX_PAGE_CHARS, default: 8000 },
        read_only: { type: "boolean", description: "Disable page caching and cooldown/state writes for this run" },
        direct: { type: "boolean", description: "Bypass proxy for page fetch" },
        timeout: { type: "number", description: "Per-attempt page fetch timeout in seconds (direct default 15)", minimum: 1, maximum: 60 },
      },
      required: ["url"],
    },
  },
  {
    name: "deep_research",
    description:
      "Multi-round evidence collector. Decomposes the question into sub-queries, " +
      "runs parallel searches, fetches top pages, and outputs a structured evidence " +
      "pack with cross-hit annotations. The agent reads this and writes the cited answer.",
    inputSchema: {
      type: "object",
      properties: {
        question: { type: "string", description: "The research question" },
        queries: { type: "string", description: "Comma-separated sub-queries (agent-provided, best quality)" },
        depth: { type: "number", description: "Pages to fetch per sub-query (default 2, 0 skips page reads)", minimum: 0, maximum: 5, default: 2 },
        lang: { type: "string", enum: ["zh", "en"], description: "Language boost" },
        since: { type: "string", description: "Time window: day|week|month|year, 12h|3d|2mo|1y, or 2026-01-01" },
        engines: { type: "string", description: "Comma-separated engine names to restrict/enable" },
        site: { type: "string", description: "Only return hits from these domains (comma-separated)" },
        exclude_site: { type: "string", description: "Drop hits from these domains (comma-separated)" },
        direct: { type: "boolean", description: "Bypass proxy for all requests" },
        max_searches: { type: "number", description: "Search budget (default 8, 0 skips searches)", minimum: 0, maximum: 20, default: 8 },
        max_fetches: { type: "number", description: "Page-fetch budget (default 12, 0 skips page reads)", minimum: 0, maximum: 30, default: 12 },
        no_cache: { type: "boolean", description: "Ignore the page cache for this run" },
        read_only: { type: "boolean", description: "Disable page caching and cooldown/state writes for this run" },
        excerpt_chars: { type: "integer", description: "Characters of page text kept per fetched page (default 2000)", minimum: 200, maximum: 20000, default: 2000 },
        timeout: { type: "number", description: "Per-attempt timeout for searches and page reads, in seconds (search defaults to 8)", minimum: 1, maximum: 60 },
      },
      required: ["question"],
    },
  },
  {
    name: "engine_status",
    description:
      "Engine health check — which engines are reachable, which keys are configured, " +
      "cooldown state. Static inventory by default; `probe: true` runs a live check " +
      "(one tiny query per engine, a few seconds) and reports OK/SKIP/WARN/FAIL.",
    inputSchema: {
      type: "object",
      properties: {
        probe: { type: "boolean", description: "Live-test every engine instead of reporting configuration only" },
        direct: { type: "boolean", description: "With probe: bypass the proxy (answers \"would this work without my proxy?\")" },
        clear_cooldown: { type: "boolean", description: "Clear the failure-cooldown state before reporting (runs doctor --clear-cooldown)" },
      },
      required: [],
    },
  },
];

// ─────────────────────────────── tool implementations ──
// Every tool delegates to the CLI script that owns the logic instead of
// re-implementing it. The previous inline copies had drifted: they followed
// redirects without the SSRF guard, decoded bodies as UTF-8 regardless of the
// declared charset, ignored cooldowns and key pools, and truncated page text
// mid-emoji. One implementation, two front doors.
const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), "scripts");

function runCli(script, args, { timeoutMs = 90_000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [join(SCRIPTS, script), ...args], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    // A hung engine must not hang the MCP call forever: the client has its own
    // timeout, and a killed child leaves the answer at "no result" instead of
    // a wedged server.
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("error", (e) => { clearTimeout(timer); resolve({ code: -1, stdout, stderr: String(e.message), timedOut }); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, stdout, stderr, timedOut }); });
  });
}

const textResult = (text) => ({ content: [{ type: "text", text }] });
const errorResult = (text) => ({ content: [{ type: "text", text }], isError: true });

/** Append `flag value` only when the caller supplied one. */
function pushFlag(cliArgs, flag, value) {
  if (value) cliArgs.push(flag, String(value));
}

/** `site: "a.com,b.com"` → repeated `--site a.com --site b.com` (the CLI takes repeats). */
function pushSites(cliArgs, flag, value) {
  if (value === undefined || value === null) return;
  for (const item of String(value).split(",")) {
    const site = item.trim();
    if (site) cliArgs.push(flag, site);
  }
}

async function toolWebSearch(args) {
  const { query, lang, n = 10, engines: engineFilter, days, direct = false,
    site, exclude_site: excludeSite, since, fast,
    no_cooldown: noCooldown, read_only: readOnly, no_dedupe: noDedupe, max_per_domain: maxPerDomain, timeout } = args;
  if (!query || typeof query !== "string") return errorResult("Error: `query` is required");
  if (!Number.isSafeInteger(n) || n < 1) return errorResult("Error: `n` must be a positive whole number");

  const cliArgs = ["--json", "-n", String(Math.min(n, 50))];
  pushFlag(cliArgs, "--lang", lang);
  if (days || days === 0) cliArgs.push("--days", String(days));
  if (since !== undefined) cliArgs.push("--since", String(since));
  pushSites(cliArgs, "--site", site);
  pushSites(cliArgs, "--exclude-site", excludeSite);
  pushFlag(cliArgs, "--engine", engineFilter);
  if (fast) cliArgs.push("--fast");
  if (direct) cliArgs.push("--direct");
  if (noCooldown) cliArgs.push("--no-cooldown");
  if (readOnly) cliArgs.push("--read-only");
  if (noDedupe) cliArgs.push("--no-dedupe");
  // 0 is a real value here ("off"), not "unset".
  if (maxPerDomain !== undefined && maxPerDomain !== null) {
    cliArgs.push("--max-per-domain", String(Math.trunc(Math.min(Math.max(Number(maxPerDomain) || 0, 0), 50))));
  }
  if (timeout !== undefined && timeout !== null) {
    cliArgs.push("--timeout", String(Math.trunc(Math.min(Math.max(Number(timeout) || 1, 1), 60))));
  }
  // Queries are opaque text, including text that is itself a recognized flag.
  cliArgs.push("--", query);

  const { code, stdout, stderr, timedOut } = await runCli("search.mjs", cliArgs);
  if (timedOut) return errorResult("Error: search timed out after 90s");
  let payload;
  try { payload = JSON.parse(stdout); } catch {
    return errorResult(`Error: search failed (exit ${code})${stderr ? `: ${stderr.trim().slice(0, 300)}` : ""}`);
  }
  // Pass the CLI payload through unchanged: `confidence` describes search
  // coverage, and per-engine status explains gaps.
  return textResult(JSON.stringify(payload, null, 2));
}

async function toolReadPage(args) {
  const { url, max_chars: maxChars = 8000, direct = false, read_only: readOnly, timeout } = args;
  if (!url || typeof url !== "string") return errorResult("Error: `url` is required");
  if (!Number.isSafeInteger(maxChars) || maxChars < 0) {
    return errorResult("Error: `max_chars` must be a nonnegative whole number");
  }
  const cap = Math.min(maxChars, MAX_PAGE_CHARS);
  const cliArgs = [url, "--json", "--max-chars", String(cap)];
  if (direct) cliArgs.push("--direct");
  if (readOnly) cliArgs.push("--read-only");
  if (timeout !== undefined && timeout !== null) {
    cliArgs.push("--timeout", String(Math.trunc(Math.min(Math.max(Number(timeout) || 1, 1), 60))));
  }
  const { stdout, timedOut } = await runCli("fetch.mjs", cliArgs);
  if (timedOut) return errorResult("Error: page fetch timed out after 90s");
  let payload;
  try { payload = JSON.parse(stdout); } catch { return errorResult("Error: page fetch produced no output"); }
  if (!payload.ok) return errorResult(`Failed: ${payload.error || "unknown error"}`);
  // `content` is already fenced by fetch.mjs — the caller sees where the
  // page's words begin and end. The one-line metadata header sits OUTSIDE that
  // fence, so provenance stays trusted while the page body does not.
  const dates = [];
  if (payload.published_date) dates.push(`published ${payload.published_date}`);
  if (payload.modified_date) dates.push(`modified ${payload.modified_date}`);
  if (!dates.length && payload.date) dates.push(`dated ${payload.date}`);
  const header = `[via ${payload.via} · ${payload.chars} chars` +
    `${payload.truncated ? ` (truncated to ${cap})` : ""}` +
    `${dates.length ? ` · ${dates.join(" · ")}` : ""}]\n`;
  return textResult(header + payload.content);
}

async function toolDeepResearch(args) {
  const { question, queries, depth = 2, lang, since, engines: engineFilter, site,
    exclude_site: excludeSite, direct = false, max_searches: maxSearches, max_fetches: maxFetches,
    no_cache: noCache, read_only: readOnly, excerpt_chars: excerptChars, timeout } = args;
  if (!question || typeof question !== "string") return errorResult("Error: `question` is required");
  if (excerptChars !== undefined && (!Number.isSafeInteger(excerptChars) || excerptChars < 200)) {
    return errorResult("Error: `excerpt_chars` must be a whole number of at least 200");
  }
  const cliArgs = ["--json"];
  const appendBudget = (flag, value, fallback, maximum) => {
    if (value == null) return;
    const number = Number(value);
    const budget = Number.isFinite(number) ? Math.min(Math.max(Math.trunc(number), 0), maximum) : fallback;
    cliArgs.push(flag, String(budget));
  };
  appendBudget("--depth", depth, 2, 5);
  if (queries != null) cliArgs.push(`--queries=${queries}`);
  pushFlag(cliArgs, "--lang", lang);
  if (since !== undefined) cliArgs.push("--since", String(since));
  pushFlag(cliArgs, "--engine", engineFilter);
  pushSites(cliArgs, "--site", site);
  pushSites(cliArgs, "--exclude-site", excludeSite);
  if (direct) cliArgs.push("--direct");
  appendBudget("--max-searches", maxSearches, 8, 20);
  appendBudget("--max-fetches", maxFetches, 12, 30);
  if (noCache) cliArgs.push("--no-cache");
  if (readOnly) cliArgs.push("--read-only");
  if (excerptChars !== undefined) {
    cliArgs.push("--excerpt-chars", String(Math.min(excerptChars, 20000)));
  }
  if (timeout != null) cliArgs.push("--timeout", String(Math.trunc(Math.min(Math.max(Number(timeout) || 1, 1), 60))));
  cliArgs.push("--", question);

  const { code, stdout, stderr, timedOut } = await runCli("research.mjs", cliArgs, { timeoutMs: 300_000 });
  if (timedOut) return errorResult("Error: deep_research timed out after 300s");
  let payload;
  try { payload = JSON.parse(stdout); } catch {
    return errorResult(`Error: deep_research failed (exit ${code})${stderr ? `: ${stderr.trim().slice(0, 300)}` : ""}`);
  }
  return textResult(JSON.stringify(payload, null, 2));
}


function staticEngineInventory() {
  // Cooldown state is part of engine health: an engine that is benched for 6h
  // after a 401 looks identical to a healthy one if we only report keys.
  const cooldown = loadCooldowns();
  const now = Date.now();
  const keyPool = new KeyPool({ state: cooldown.__keys, now: () => now });
  const engines = Object.keys(ENGINES).map((name) => {
    const e = ENGINES[name];
    const key = typeof e === "object" ? e.key : null;
    const keys = key && e.setup !== "instance" ? resolveKeys(name, key) : [];
    const configured = !key || (e.setup === "instance" ? Boolean(process.env[key]) : keys.length > 0);
    const keyWaits = keys.map((credential) => keyPool.remainingMs(credential)).filter((ms) => ms > 0);
    const cd = cooldown[name];
    const cdActive = Boolean(cd?.until && cd.until > now && engineCooldownApplies(name, cd));
    return {
      name, tier: engineTier(name),
      key_configured: configured,
      key_env: key || null,
      ...(keys.length > 1 ? { key_pool: keys.length } : {}),
      ...(keyWaits.length ? {
        key_cooldown: {
          cooling: keyWaits.length,
          available: keys.length - keyWaits.length,
          next_reset_minutes: Math.ceil(Math.min(...keyWaits) / 60000),
        },
      } : {}),
      ...(cdActive ? {
        cooldown: {
          until: new Date(cd.until).toISOString(),
          minutes_left: Math.ceil((cd.until - now) / 60000),
          kind: cd.kind ? describeKind(cd.kind) : "unknown",
          reason: cd.reason || "",
        },
      } : {}),
    };
  });
  return { total: engines.length, engines };
}

async function toolEngineStatus(args = {}) {
  if (args.clear_cooldown) {
    const { code, stdout, stderr, timedOut } = await runCli("doctor.mjs", ["--clear-cooldown"]);
    if (timedOut) return errorResult("Error: clearing cooldown state timed out");
    if (code !== 0) return errorResult(stderr.trim().slice(0, 300) || `Error: clearing cooldown state failed (exit ${code})`);
    // Clearing without a probe is the cheap "unstick a benched engine" path.
    if (!args.probe) {
      return textResult(JSON.stringify(
        { cleared: true, message: stdout.trim(), ...staticEngineInventory() }, null, 2));
    }
  }
  if (!args.probe) {
    return textResult(JSON.stringify(staticEngineInventory(), null, 2));
  }
  // A live probe spawns doctor, which needs seconds: only on request.
  const cliArgs = ["--json"];
  if (args.direct) cliArgs.push("--direct");
  const { code, stdout, stderr, timedOut } = await runCli("doctor.mjs", cliArgs, { timeoutMs: 180_000 });
  if (timedOut) return errorResult("Error: engine probe timed out after 180s");
  try {
    return textResult(JSON.stringify(JSON.parse(stdout), null, 2));
  } catch {
    return errorResult(`Error: probe failed (exit ${code})${stderr ? `: ${stderr.trim().slice(0, 300)}` : ""}`);
  }
}

const TOOL_HANDLERS = {
  web_search: toolWebSearch,
  read_page: toolReadPage,
  deep_research: toolDeepResearch,
  engine_status: toolEngineStatus,
};

// ─────────────────────────────── MCP protocol ──
const rl = readline.createInterface({ input: process.stdin, terminal: false });

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

// A one-shot client (echo … | node server.mjs) closes stdin immediately. Wait
// for every tool response before ending stdout, then let Node exit naturally.
// Writable.end() drains queued synchronous replies and large pipe writes too;
// process.exit() can discard them even after all handlers have completed.
let pendingCalls = 0;
let stdinClosed = false;

function finishIfIdle() {
  if (stdinClosed && pendingCalls === 0) process.stdout.end();
}

rl.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line.trim()); } catch { return; }
  if (!msg || msg.jsonrpc !== "2.0") return;

  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0", id: msg.id,
      result: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      },
    });
  } else if (msg.method === "notifications/initialized") {
    // no response needed
  } else if (msg.method === "tools/list") {
    send({ jsonrpc: "2.0", id: msg.id, result: { tools: TOOLS } });
  } else if (msg.method === "tools/call") {
    const { name, arguments: toolArgs } = msg.params || {};
    const handler = TOOL_HANDLERS[name];
    if (!handler) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: `Unknown tool: ${name}` } });
      return;
    }
    // Handlers may be sync (engine_status) or async — Promise.resolve covers both;
    // calling .then() on a sync return used to crash the whole server.
    pendingCalls++;
    Promise.resolve().then(() => handler(toolArgs || {}))
      .then(
        (result) => send({ jsonrpc: "2.0", id: msg.id, result }),
        (err) => send({
          jsonrpc: "2.0", id: msg.id,
          result: errorResult(`Error: ${err.message}`),
        })
      )
      .finally(() => {
        pendingCalls--;
        finishIfIdle();
      });
  } else if (msg.method === "ping") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (msg.id !== undefined) {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } });
  }
});

rl.on("close", () => {
  stdinClosed = true;
  finishIfIdle();
});
