import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cacheEnabled, cacheSet } from "../scripts/cache.mjs";
import { updateCooldowns } from "../scripts/state.mjs";
import { parseArgs } from "../scripts/cli.mjs";
import { keyId } from "../scripts/cooldown.mjs";

const repo = dirname(fileURLToPath(import.meta.url));
const server = join(repo, "..", "server.mjs");
const temp = mkdtempSync(join(tmpdir(), "ews-read-only-"));
const python = process.argv[2] || "";
const socketSet = new Set();
const requests = [];
const fixture = createServer((request, response) => {
  requests.push(request.url);
  const url = new URL(request.url || "/", "http://127.0.0.1");
  if (url.pathname === "/page") {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8", connection: "close" });
    response.end("<!doctype html><html><head><title>Read-only page fixture</title></head><body>" +
      "<main><h1>Offline page evidence</h1>" +
      "<p>This fixture verifies that the standalone page reader can fetch and extract content " +
      "without writing its page cache or cooldown state. It intentionally contains enough prose " +
      "to pass the minimum extraction length used by the direct reader.</p>" +
      "<p>The same endpoint is used by the Node CLI, the Python CLI, and the MCP read_page tool. " +
      "A successful read must return the page body while leaving the isolated cache directory empty.</p>" +
      "</main></body></html>");
    return;
  }
  if (url.pathname === "/search" && url.searchParams.get("q") === "failure") {
    response.writeHead(500, { "content-type": "application/json; charset=utf-8", connection: "close" });
    response.end(JSON.stringify({ error: "fixture failure" }));
    return;
  }
  response.writeHead(200, { "content-type": "application/json; charset=utf-8", connection: "close" });
  response.end(JSON.stringify({ results: [{
    title: "Read-only fixture",
    url: "https://fixture.example/read-only",
    content: "Offline evidence.",
  }] }));
});
fixture.on("connection", socket => {
  socketSet.add(socket);
  socket.once("close", () => socketSet.delete(socket));
});
await new Promise((resolve, reject) => {
  fixture.once("error", reject);
  fixture.listen(0, "127.0.0.1", resolve);
});
const base = `http://127.0.0.1:${fixture.address().port}`;
const fixturePage = `${base}/page`;

function run(command, args, extraEnv = {}, existingCache = "") {
  return new Promise((resolve, reject) => {
    const cache = existingCache || mkdtempSync(join(temp, "case-"));
    const env = { ...process.env, XDG_CACHE_HOME: cache, XDG_CONFIG_HOME: cache,
      SEARXNG_BASE_URL: base, EASY_WEB_SEARCH_ALLOW_PRIVATE: "1",
      PYTHONDONTWRITEBYTECODE: "1", ...extraEnv };
    const child = spawn(command, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", code => resolve({ cache, code, stdout, stderr }));
  });
}
function statePaths(cache) {
  const state = join(cache, "easy-websearch");
  return {
    state,
    ledger: join(state, "cooldowns.json"),
    pages: join(state, "pages"),
    entries: existsSync(state) ? readdirSync(state) : [],
  };
}
function assertNoState(cache, label) {
  const paths = statePaths(cache);
  assert.deepEqual(paths.entries, [], `${label} created persistent state: ${paths.entries.join(", ")}`);
  assert.equal(existsSync(paths.ledger), false, `${label} created cooldowns.json`);
  assert.equal(existsSync(paths.pages), false, `${label} created pages/`);
}
async function checkDirectFunctions() {
  for (const [label, readOnlyValue, noCacheValue] of [
    ["normal", undefined, undefined],
    ["no-cache", undefined, "1"],
    ["read-only", "1", undefined],
  ]) {
    const cache = mkdtempSync(join(temp, "direct-"));
    process.env.XDG_CACHE_HOME = cache;
    if (readOnlyValue) process.env.EASY_WEB_SEARCH_READ_ONLY = readOnlyValue;
    else delete process.env.EASY_WEB_SEARCH_READ_ONLY;
    if (noCacheValue) process.env.EASY_WEB_SEARCH_NO_CACHE = noCacheValue;
    else delete process.env.EASY_WEB_SEARCH_NO_CACHE;
    const pageCacheEnabled = !readOnlyValue && !noCacheValue;
    assert.equal(cacheEnabled(), pageCacheEnabled, `cacheEnabled mismatch in ${label}`);
    assert.equal(cacheSet("fixture-key", { ok: true }), pageCacheEnabled, `cacheSet mismatch in ${label}`);
    assert.equal(updateCooldowns(state => { state.fixture = { until: Date.now() + 60_000 }; return true; }),
      !readOnlyValue, `updateCooldowns mismatch in ${label}`);
    if (readOnlyValue) assertNoState(cache, `direct ${label}`);
    if (noCacheValue) {
      const paths = statePaths(cache);
      assert.equal(existsSync(paths.ledger), true, "no-cache must leave cooldown bookkeeping enabled");
      assert.equal(existsSync(paths.pages), false, "no-cache must disable the page cache");
      assert.deepEqual(paths.entries, ["cooldowns.json"], "no-cache wrote unexpected state");
    }
  }
  delete process.env.EASY_WEB_SEARCH_READ_ONLY;
  delete process.env.EASY_WEB_SEARCH_NO_CACHE;
}
async function checkClients() {
  const clients = [{
    name: "node", command: process.execPath,
    searchPrefix: [join(repo, "../scripts/search.mjs")],
    fetchPrefix: [join(repo, "../scripts/fetch.mjs")],
    researchPrefix: [join(repo, "../scripts/research.mjs")],
  }];
  if (python) clients.push({
    name: "python", command: python,
    searchPrefix: ["-B", join(repo, "../scripts/search.py")],
    fetchPrefix: ["-B", join(repo, "../scripts/fetch.py")],
    researchPrefix: ["-B", join(repo, "../scripts/research.py")],
  });
  for (const client of clients) {
    for (const [name, args, env] of [
      ["flag", ["fixture", "--engine", "searxng", "--direct", "--read-only", "--json"], {}],
      ["env", ["fixture", "--engine", "searxng", "--direct", "--json"], { EASY_WEB_SEARCH_READ_ONLY: "1" }],
    ]) {
      const result = await run(client.command, [...client.searchPrefix, ...args], env);
      assert.equal(result.code, 0, `${client.name} search ${name}: ${result.stderr || result.stdout}`);
      assertNoState(result.cache, `${client.name} search ${name}`);
    }
    const failedSearch = await run(client.command, [...client.searchPrefix, "failure",
      "--engine", "searxng", "--direct", "--read-only", "--json"]);
    assert.equal(failedSearch.code, 1, `${client.name} failed search: ${failedSearch.stderr || failedSearch.stdout}`);
    assert.equal(JSON.parse(failedSearch.stdout).engines.find(engine => engine.name === "searxng").ok,
      false, `${client.name} failure fixture unexpectedly succeeded`);
    assertNoState(failedSearch.cache, `${client.name} failed search read_only`);
    const fetched = await run(client.command, [...client.fetchPrefix, fixturePage,
      "--allow-private", "--direct", "--read-only", "--max-chars", "2000", "--json"]);
    assert.equal(fetched.code, 0, `${client.name} fetch: ${fetched.stderr || fetched.stdout}`);
    const fetchedPayload = JSON.parse(fetched.stdout);
    assert.equal(fetchedPayload.ok, true, `${client.name} fetch failed: ${fetchedPayload.error}`);
    assert.equal(fetchedPayload.via, "direct");
    assert.match(fetchedPayload.content, /Offline page evidence/);
    assertNoState(fetched.cache, `${client.name} fetch read_only`);
    for (const [name, args, env] of [
      ["flag", ["fixture", "--queries", "fixture", "--engine", "searxng", "--direct",
        "--max-searches", "1", "--max-fetches", "0", "--read-only", "--json"], {}],
      ["env", ["fixture", "--queries", "fixture", "--engine", "searxng", "--direct",
        "--max-searches", "1", "--max-fetches", "0", "--json"], { EASY_WEB_SEARCH_READ_ONLY: "1" }],
    ]) {
      const result = await run(client.command, [...client.researchPrefix, ...args], env);
      assert.equal(result.code, 0, `${client.name} research ${name}: ${result.stderr || result.stdout}`);
      assertNoState(result.cache, `${client.name} research ${name}`);
      assert.equal(JSON.parse(result.stdout).cache_enabled, false,
        `${client.name} research ${name} reported the page cache enabled`);
    }
    const noCache = await run(client.command, [...client.researchPrefix, "fixture", "--queries", "fixture",
      "--engine", "searxng", "--direct", "--max-searches", "1", "--max-fetches", "0", "--no-cache", "--json"]);
    assert.equal(noCache.code, 0, `${client.name} research --no-cache: ${noCache.stderr || noCache.stdout}`);
    assert.equal(JSON.parse(noCache.stdout).cache_enabled, false,
      `${client.name} research --no-cache reported the page cache enabled`);
    assert.equal(existsSync(join(noCache.cache, "easy-websearch", "pages")), false,
      `${client.name} research --no-cache wrote the page cache`);
  }
}
async function checkCooldownLedger() {
  const clients = [{
    name: "node", command: process.execPath,
    searchPrefix: [join(repo, "../scripts/search.mjs")],
  }];
  if (python) clients.push({
    name: "python", command: python,
    searchPrefix: ["-B", join(repo, "../scripts/search.py")],
  });
  // Offline stubs: a buggy runtime that ignores per-key cooldowns must fail
  // here instead of reaching developer.zhihu.com.
  const zhihuUrl = "https://developer.zhihu.com/api/mcp/v1";
  const localZhihu = `${base}/zhihu-fixture`;
  const stubDir = mkdtempSync(join(temp, "cooldown-stub-"));
  const preload = join(stubDir, "fixture.cjs");
  writeFileSync(preload, `
const http = require("node:http");
const https = require("node:https");
https.request = (url, options, callback) => {
  if (url !== ${JSON.stringify(zhihuUrl)}) throw new Error("unexpected fixture URL " + url);
  return http.request(${JSON.stringify(localZhihu)}, options, callback);
};
`);
  writeFileSync(join(stubDir, "sitecustomize.py"), `
from http_io import _http_text_real, set_fetch_stub
def fixture(url, method, headers, data, timeout, direct):
    if url != ${JSON.stringify(zhihuUrl)}:
        raise RuntimeError("unexpected fixture URL " + url)
    return _http_text_real(${JSON.stringify(localZhihu)}, method, headers, data, timeout, True)
set_fetch_stub(fixture)
`);
  const keys = ["fixture-readonly-key-one", "fixture-readonly-key-two"];
  for (const client of clients) {
    const cache = mkdtempSync(join(temp, "cooldown-"));
    const ledger = join(cache, "easy-websearch", "cooldowns.json");
    mkdirSync(dirname(ledger), { recursive: true });
    const now = Date.now();
    const seeded = JSON.stringify({
      __keys: Object.fromEntries(keys.map(key => [keyId(key),
        { until: now + 3_600_000, kind: "auth", failures: 1, updated_at: now }])),
    });
    writeFileSync(ledger, seeded);
    const requestsBefore = requests.length;
    const result = await run(client.command, [...client.searchPrefix, "fixture",
      "--engine", "zhihu", "--direct", "--read-only", "--json"], {
      EASY_WEB_SEARCH_ZHIHU_KEYS: keys.join(","),
      ZHIHU_API_KEY: "",
      NODE_OPTIONS: `--require "${preload.split(String.fromCharCode(92)).join("/")}"`,
      PYTHONPATH: [stubDir, join(repo, "../scripts")].join(delimiter),
    }, cache);
    assert.equal(result.code, 1, `${client.name} cooldown search: ${result.stderr || result.stdout}`);
    const payload = JSON.parse(result.stdout);
    assert.deepEqual(payload.engines_skipped, ["zhihu"], `${client.name} cooldown search engines_skipped`);
    assert.equal(payload.all_failed, false, `${client.name} cooldown search all_failed`);
    assert.equal(payload.ok, false, `${client.name} cooldown search ok`);
    assert.deepEqual(payload.results, [], `${client.name} cooldown search results`);
    const zhihu = payload.engines.find(engine => engine.name === "zhihu");
    assert.equal(zhihu.skipped, true, `${client.name} cooldown engine row skipped`);
    assert.equal(zhihu.ok, false, `${client.name} cooldown engine row ok`);
    assert.equal(zhihu.error, "skipped (all configured keys are in cooldown)",
      `${client.name} cooldown engine row error`);
    assert.equal(requests.length, requestsBefore,
      `${client.name} cooldown search reached the fixture server: ${requests.slice(requestsBefore).join(", ")}`);
    assert.equal(readFileSync(ledger, "utf8"), seeded,
      `${client.name} read-only search rewrote the cooldown ledger`);
    assert.deepEqual(statePaths(cache).entries, ["cooldowns.json"],
      `${client.name} read-only search wrote unexpected state: ${statePaths(cache).entries.join(", ")}`);
  }
}
async function mcpRpc(cache, message) {
  const result = await new Promise((resolve, reject) => {
    const env = { ...process.env, XDG_CACHE_HOME: cache, XDG_CONFIG_HOME: cache,
      SEARXNG_BASE_URL: base, EASY_WEB_SEARCH_ALLOW_PRIVATE: "1", PYTHONDONTWRITEBYTECODE: "1" };
    const child = spawn(process.execPath, [server], { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    const timer = setTimeout(() => { child.kill(); reject(new Error("MCP timed out")); }, 12_000);
    child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", code => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.stdin.end(JSON.stringify(message) + "\n");
  });
  assert.equal(result.code, 0, result.stderr);
  return JSON.parse(result.stdout.trim());
}
async function mcpRequest(cache, name, args) {
  const reply = await mcpRpc(cache, { jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name, arguments: args } });
  assert.equal(reply.result.isError, undefined, reply.result.content?.[0]?.text);
  return reply.result;
}
try {
  await checkDirectFunctions();
  await checkClients();
  await checkCooldownLedger();
  const schemaCache = mkdtempSync(join(temp, "schema-"));
  const listed = await mcpRpc(schemaCache, {
    jsonrpc: "2.0", id: 1, method: "tools/list", params: {},
  });
  const schemas = Object.fromEntries(listed.result.tools.map(tool => [tool.name, tool.inputSchema.properties]));
  for (const name of ["web_search", "read_page", "deep_research"]) {
    assert.equal(schemas[name].read_only.type, "boolean", `${name} is missing the read_only schema`);
  }
  const searchCache = mkdtempSync(join(temp, "mcp-search-"));
  await mcpRequest(searchCache, "web_search", {
    query: "fixture", engines: "searxng", direct: true, read_only: true,
  });
  assertNoState(searchCache, "MCP web_search read_only");
  const pageCache = mkdtempSync(join(temp, "mcp-page-"));
  const pageReply = await mcpRequest(pageCache, "read_page", {
    url: fixturePage, direct: true, read_only: true, max_chars: 2000,
  });
  assert.match(pageReply.content?.[0]?.text || "", /Offline page evidence/);
  assertNoState(pageCache, "MCP read_page read_only");
  const researchCache = mkdtempSync(join(temp, "mcp-research-"));
  await mcpRequest(researchCache, "deep_research", {
    question: "fixture", queries: "fixture", engines: "searxng", direct: true,
    max_searches: 1, max_fetches: 0, read_only: true,
  });
  assertNoState(researchCache, "MCP deep_research read_only");
  const parsed = parseArgs(["fixture", "--read-only"]);
  assert.equal(parsed.readOnly, true);
  console.log("read-only tests passed");
} finally {
  for (const socket of socketSet) socket.destroy();
  await new Promise(resolve => fixture.close(resolve));
  rmSync(temp, { recursive: true, force: true });
}
