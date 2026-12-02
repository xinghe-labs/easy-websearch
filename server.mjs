#!/usr/bin/env node
/**
 * easy-websearch MCP Server
 * Protocol: JSON-RPC 2.0 over stdio (NDJSON)
 * Zero npm dependencies. Node >= 18.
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
 * Or via npx: { "command": "npx", "args": ["-y", "easy-websearch-mcp"] }
 */
import readline from "node:readline";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { ENGINES, cooldownPath } from "./scripts/search.mjs";
import { parseKeyList, describeKind } from "./scripts/cooldown.mjs";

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

// ─────────────────────────────── tool definitions ──
const TOOLS = [
  {
    name: "web_search",
    description:
      "Multi-engine web search with Reciprocal Rank Fusion. Searches 15+ engines " +
      "in parallel (DuckDuckGo, Bing, Baidu, Sogou, 360, Wikipedia, StackExchange, " +
      "HN, GitHub, Juejin, arXiv, Mwmbl, CSDN, OpenAlex, Crossref, PubMed, " +
      "HuggingFace — plus 9 more with API keys). Returns ranked results with " +
      "per-engine attribution. Works with zero API keys.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "The search query" },
        lang: { type: "string", enum: ["zh", "en"], description: "Language/region boost" },
        n: { type: "number", description: "Max results (default 10)", default: 10 },
        engines: { type: "string", description: "Comma-separated engine names to restrict/enable" },
        days: { type: "number", description: "Time window in days" },
        direct: { type: "boolean", description: "Bypass proxy for all engines" },
      },
      required: ["query"],
    },
  },
  {
    name: "read_page",
    description:
      "Read a URL as Markdown. Fallback chain: direct fetch → Firecrawl (if key) → " +
      "r.jina.ai reader. Returns the page content as clean Markdown.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "The URL to read" },
        max_chars: { type: "number", description: "Max content length (default 8000)", default: 8000 },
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
        depth: { type: "number", description: "Pages to fetch per sub-query (default 2)", default: 2 },
        lang: { type: "string", enum: ["zh", "en"], description: "Language boost" },
      },
      required: ["question"],
    },
  },
  {
    name: "engine_status",
    description: "Engine health check — which engines are reachable, which keys are configured, cooldown state.",
    inputSchema: { type: "object", properties: {} },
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

async function toolWebSearch(args) {
  const { query, lang, n = 10, engines: engineFilter, days = 0, direct = false } = args;
  if (!query || typeof query !== "string") return textResult("Error: `query` is required");

  const cliArgs = [query, "--json", "-n", String(Math.min(Math.max(Number(n) || 10, 1), 50))];
  if (lang) cliArgs.push("--lang", String(lang));
  if (days) cliArgs.push("--days", String(days));
  if (engineFilter) cliArgs.push("--engine", String(engineFilter));
  if (direct) cliArgs.push("--direct");

  const { code, stdout, stderr, timedOut } = await runCli("search.mjs", cliArgs);
  if (timedOut) return textResult("Error: search timed out after 90s");
  let payload;
  try { payload = JSON.parse(stdout); } catch {
    return textResult(`Error: search failed (exit ${code})${stderr ? `: ${stderr.trim().slice(0, 300)}` : ""}`);
  }
  // Pass the CLI payload through unchanged: `confidence` tells the caller how
  // much corroboration the hit list has, and per-engine status explains gaps.
  return textResult(JSON.stringify(payload, null, 2));
}

async function toolReadPage(args) {
  const { url, max_chars = 8000 } = args;
  if (!url || typeof url !== "string") return textResult("Error: `url` is required");
  const cap = Math.min(Math.max(Number(max_chars) || 8000, 500), 60_000);
  const { stdout, timedOut } = await runCli("fetch.mjs", [url, "--json", "--max-chars", String(cap)]);
  if (timedOut) return textResult("Error: page fetch timed out after 90s");
  let payload;
  try { payload = JSON.parse(stdout); } catch { return textResult("Error: page fetch produced no output"); }
  if (!payload.ok) return textResult(`Failed: ${payload.error || "unknown error"}`);
  // `content` is already fenced by fetch.mjs — the caller sees where the
  // page's words begin and end.
  return textResult(payload.content);
}

async function toolDeepResearch(args) {
  const { question, queries, depth = 2, lang } = args;
  if (!question || typeof question !== "string") return textResult("Error: `question` is required");
  const cliArgs = [question, "--json", "--depth", String(Math.min(Math.max(Number(depth) || 2, 1), 5))];
  if (queries) cliArgs.push("--queries", String(queries));
  if (lang) cliArgs.push("--lang", String(lang));

  const { code, stdout, stderr, timedOut } = await runCli("research.mjs", cliArgs, { timeoutMs: 300_000 });
  if (timedOut) return textResult("Error: deep_research timed out after 300s");
  let payload;
  try { payload = JSON.parse(stdout); } catch {
    return textResult(`Error: deep_research failed (exit ${code})${stderr ? `: ${stderr.trim().slice(0, 300)}` : ""}`);
  }
  return textResult(JSON.stringify(payload, null, 2));
}


function toolEngineStatus() {
  // Cooldown state is part of engine health: an engine that is benched for 6h
  // after a 401 looks identical to a healthy one if we only report keys.
  let cooldown = {};
  try { cooldown = JSON.parse(readFileSync(cooldownPath(), "utf8")) || {}; } catch { /* none */ }
  const engines = Object.keys(ENGINES).map((name) => {
    const e = ENGINES[name];
    const key = typeof e === "object" ? e.key : null;
    const tier = typeof e === "object"
      ? (e.backup ? "backup" : e.auto ? "auto" : key ? "keyed" : "baseline")
      : "baseline";
    const keys = key ? parseKeyList(process.env[key] || "").length : 0;
    const cd = cooldown[name];
    const cdActive = Boolean(cd?.until && cd.until > Date.now());
    return {
      name, tier,
      key_configured: key ? keys > 0 : true,
      key_env: key || null,
      ...(keys > 1 ? { key_pool: keys } : {}),
      ...(cdActive ? {
        cooldown: {
          until: new Date(cd.until).toISOString(),
          minutes_left: Math.ceil((cd.until - Date.now()) / 60000),
          kind: cd.kind ? describeKind(cd.kind) : "unknown",
          reason: cd.reason || "",
        },
      } : {}),
    };
  });
  return {
    content: [{
      type: "text",
      text: JSON.stringify({ total: engines.length, engines }, null, 2),
    }],
  };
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

// A one-shot client (echo … | node server.mjs) closes stdin immediately; the
// process must not exit before in-flight tool calls have answered.
let pendingCalls = 0;
let stdinClosed = false;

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
    Promise.resolve(handler(toolArgs || {}))
      .then(
        (result) => send({ jsonrpc: "2.0", id: msg.id, result }),
        (err) => send({
          jsonrpc: "2.0", id: msg.id,
          result: { content: [{ type: "text", text: `Error: ${err.message}` }], isError: true },
        })
      )
      .finally(() => {
        pendingCalls--;
        if (stdinClosed && pendingCalls === 0) process.exit(0);
      });
  } else if (msg.method === "ping") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (msg.id !== undefined) {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } });
  }
});

rl.on("close", () => {
  stdinClosed = true;
  if (pendingCalls === 0) process.exit(0);
});
