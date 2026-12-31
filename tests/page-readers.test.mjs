import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { keyId } from "../scripts/cooldown.mjs";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const work = join(repo, "work");
mkdirSync(work, { recursive: true });
const scratch = mkdtempSync(join(work, "page-readers-"));
const originalEnv = { ...process.env };
const originalRequest = { http: http.request, https: https.request };
const originalArgv = process.argv;
const originalSetTimeout = globalThis.setTimeout;
const pageUrl = "https://article.fixture/article";
const firstKey = "offline-fixture-first-key";
const secondKey = "offline-fixture-second-key";
const markdown = "Firecrawl successfully extracted the readable article. ".repeat(20);
const fullText = "Background material unrelated to objective.\n\n".repeat(600).slice(0, 24000)
  + "\n\nOMEGA cap schedule: evidence beyond twenty thousand characters.\n\n" + "Appendix. ".repeat(1000);
let mode, calls, failures, lastScheduledTimeout, serial = 0;
const deadlines = new WeakMap();

function configure(lane, options = {}) {
  process.env.XDG_CACHE_HOME = join(scratch, lane);
  delete process.env.FIRECRAWL_API_KEY;
  delete process.env.EASY_WEB_SEARCH_FIRECRAWL_KEYS;
  if (options.key) process.env.FIRECRAWL_API_KEY = options.key;
  if (options.named) process.env.EASY_WEB_SEARCH_FIRECRAWL_KEYS = options.named;
  mode = options.mode || "failed-readers";
  failures = options.failures || new Map();
  calls = [];
  if (options.cooling) {
    const directory = join(process.env.XDG_CACHE_HOME, "easy-websearch");
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, "cooldowns.json"), JSON.stringify({ __keys: Object.fromEntries(
      options.cooling.map(key => [keyId(key), { until: Date.now() + 60000, kind: "rate_limit" }])) }));
  }
}

function route(url, options, body, timeout) {
  const host = new URL(url).hostname;
  calls.push({ host, authorization: options.headers?.authorization, body, timeout });
  if (host === "degoog.fixture") return [200, JSON.stringify({ results: [{
    title: "OMEGA operating report", url: pageUrl, snippet: "Annual operating report.",
  }] })];
  if (host === "article.fixture") {
    if (mode === "direct-redirect" && new URL(url).pathname === "/article") return [302, "", { location: "https://article.fixture/final" }];
    if (["direct-date", "direct-redirect"].includes(mode)) return [200, `<article><p>${markdown}</p></article>
      <script type="application/ld+json">{"@graph":[
      {"@type":"Article","mainEntityOfPage":"https://other.fixture/related","datePublished":"2026-12-01"},
      {"@type":"Article","@id":"${url}#article","datePublished":"2020-01-01"}]}</script>`];
    return [403, "Blocked by origin"];
  }
  if (host === "mcp.exa.ai") {
    if (["provider-prefix", "provider-exact", "early-reader"].includes(mode)) {
      const cap = JSON.parse(body).params.arguments.maxCharacters;
      // The upstream formatter adds the title and URL after capping article text.
      const prefix = mode === "provider-exact" ? "" : `# Reader title\nURL: ${pageUrl}\n\n`;
      return [200, JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [
        { type: "text", text: prefix + fullText.slice(0, cap) },
      ] } })];
    }
    return [200, JSON.stringify({ result: { isError: true } })];
  }
  if (host === "search.parallel.ai" && mode === "parallel-invalid") {
    return [200, JSON.stringify({ result: { content: [{ type: "text", text: "[]" }] } })];
  }
  if (host === "search.parallel.ai") return mode === "parallel-success"
    ? [200, JSON.stringify({ result: { content: [{ type: "text", text: JSON.stringify({
      results: [{ title: "Parallel reader", excerpts: [markdown] }],
    }) }] } })] : [503, "{}"];
  if (host === "api.firecrawl.dev") {
    const key = options.headers.authorization.slice(7);
    const failure = failures.get(key);
    if (failure instanceof Error) throw failure;
    if (failure && typeof failure === "object") return [failure.status, failure.body, failure.headers];
    if (failure) return [failure, JSON.stringify({ success: false, error: `${key}: ${failure === 401 ? "invalid key" : "quota exceeded"}` })];
    return [200, JSON.stringify({ success: true, data: { markdown } })];
  }
  if (host === "r.jina.ai") {
    if (mode === "jina-failure") return [503, "Unavailable"];
    if (["jina-403", "jina-429", "jina-long-429"].includes(mode)) {
      const source = mode === "jina-long-429" ? `URL Source: ${pageUrl}/${"a".repeat(700)}\n` : "";
      return [200, `Title: Fixture\n${source}Warning: Target URL returned error ${mode.slice(-3)}\n\nMarkdown Content:\n${markdown}`];
    }
    if (mode === "jina-warning-in-article") {
      return [200, `Title: Fixture\n\nMarkdown Content:\nWarning: Target URL returned error 429\n${markdown}`];
    }
    return [200, "Jina fallback article content. ".repeat(20)];
  }
  throw new Error(`Unexpected fixture host ${host}`);
}

function mockRequest(url, options, handler) {
  assert.ok(options.signal instanceof AbortSignal);
  // The deadline timer is scheduled synchronously before the first request.
  if (!deadlines.has(options.signal)) deadlines.set(options.signal, lastScheduledTimeout);
  const timeout = deadlines.get(options.signal);
  const request = new EventEmitter();
  let body = "";
  request.write = chunk => { body += String(chunk); return true; };
  request.destroy = error => { if (error) request.emit("error", error); return request; };
  request.end = () => queueMicrotask(() => {
    try {
      const [status, content, headers] = route(String(url), options, body, timeout);
      const response = new PassThrough();
      response.statusCode = status;
      response.headers = { "content-type": "text/plain; charset=utf-8", ...headers };
      handler(response);
      response.end(Buffer.from(content));
    } catch (error) { request.emit("error", error); }
  });
  return request;
}

try {
  for (const key of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"]) delete process.env[key];
  Object.assign(process.env, { EASY_WEB_SEARCH_DIRECT: "1", EASY_WEB_SEARCH_ALLOW_PRIVATE: "1",
    EASY_WEB_SEARCH_NO_CACHE: "0", XDG_CONFIG_HOME: scratch, DEGOOG_URL: "https://degoog.fixture", DEGOOG_API_KEY: "" });
  globalThis.setTimeout = (callback, delay, ...args) => {
    lastScheduledTimeout = delay;
    return originalSetTimeout(callback, delay, ...args);
  };
  http.request = https.request = mockRequest;
  const page = await import("../scripts/page.mjs");
  for (const { name, html, expected } of JSON.parse(readFileSync(join(repo, "tests", "page-date-cases.json"), "utf8"))) {
    assert.deepEqual(page.extractPageDate(html.join("")), expected, name);
  }
  const firecrawlCalls = () => calls.filter(call => call.host === "api.firecrawl.dev");
  const read = (options = {}) => page.fetchReadable(pageUrl, { direct: true, ...options });
  for (const [lane, credentials] of [
    ["single", { key: firstKey }],
    ["pooled", { key: `${firstKey},${secondKey}` }],
    ["named-one", { named: firstKey }],
    ["named-many", { named: `${firstKey}; ${secondKey}` }],
    ["named-overrides", { key: secondKey, named: firstKey }],
  ]) {
    configure(lane, credentials);
    const before = process.env.FIRECRAWL_API_KEY;
    assert.equal((await read()).via, "firecrawl", lane);
    assert.deepEqual(firecrawlCalls().map(call => call.authorization), [`Bearer ${firstKey}`], lane);
    assert.equal(process.env.FIRECRAWL_API_KEY, before, lane);
  }
  for (const status of [401, 429, 200]) {
    configure(`rotate-${status}`, { named: `${firstKey},${secondKey},${firstKey}`, failures: new Map([[firstKey, status]]) });
    assert.equal((await read()).via, "firecrawl");
    assert.deepEqual(firecrawlCalls().map(call => call.authorization), [`Bearer ${firstKey}`, `Bearer ${secondKey}`]);
    const saved = readFileSync(join(process.env.XDG_CACHE_HOME, "easy-websearch", "cooldowns.json"), "utf8");
    assert.equal(JSON.parse(saved).__keys[keyId(firstKey)].kind, status === 401 ? "auth" : "rate_limit");
    assert.ok(!saved.includes(firstKey) && !saved.includes(secondKey), "cooldowns contain no credentials");
    calls = [];
    assert.equal((await read()).via, "firecrawl");
    assert.deepEqual(firecrawlCalls().map(call => call.authorization), [`Bearer ${secondKey}`]);
  }
  configure("cooling", { named: `${firstKey},${secondKey}`, cooling: [firstKey] });
  assert.equal((await read()).via, "firecrawl");
  assert.deepEqual(firecrawlCalls().map(call => call.authorization), [`Bearer ${secondKey}`]);
  configure("all-cooling", { named: `${firstKey},${secondKey}`, cooling: [firstKey, secondKey] });
  assert.equal((await read()).via, "r.jina.ai");
  assert.equal(firecrawlCalls().length, 0);
  configure("reset-hint", { named: `${firstKey},${secondKey}`, failures: new Map([[firstKey, {
    status: 429, body: JSON.stringify({ error: "quota exceeded" }), headers: { "retry-after": "7200" },
  }]]) });
  assert.equal((await read()).via, "firecrawl");
  const resetState = JSON.parse(readFileSync(join(process.env.XDG_CACHE_HOME, "easy-websearch", "cooldowns.json"), "utf8"));
  assert.ok(resetState.__keys[keyId(firstKey)].until - Date.now() > 7190000);
  for (const [lane, failure] of [
    ["timeout", new Error("timeout")],
    ["server", { status: 503, body: "temporary provider outage" }],
    ["bad-request", { status: 400, body: "malformed request" }],
    ["empty", { status: 200, body: JSON.stringify({ success: true, data: { markdown: "" } }) }],
  ]) {
    configure(lane, { named: `${firstKey},${secondKey}`, failures: new Map([[firstKey, failure]]) });
    assert.equal((await read()).via, "r.jina.ai", lane);
    assert.equal(firecrawlCalls().length, 1, lane);
    const ledger = join(process.env.XDG_CACHE_HOME, "easy-websearch", "cooldowns.json");
    assert.equal(existsSync(ledger), false, `${lane} cooled a credential for a provider failure`);
  }
  configure("early", { named: `${firstKey},${secondKey}`, mode: "early-reader" });
  assert.equal((await read()).via, "exa-mcp");
  assert.equal(firecrawlCalls().length, 0);
  configure("parallel", { named: firstKey, mode: "parallel-success" });
  assert.equal((await read()).via, "parallel-mcp");
  assert.equal(firecrawlCalls().length, 0);
  for (const [readerMode, via, fallbackCount] of [
    ["provider-exact", "exa-mcp", 1], ["parallel-success", "parallel-mcp", 2],
  ]) {
    configure(`timeout-${via}`, { mode: readerMode });
    assert.equal((await read()).via, via);
    assert.deepEqual(calls.map(call => call.timeout), [15000, ...Array(fallbackCount).fill(20000)]);
    for (const maxChars of [0, 120]) {
      calls = [];
      const result = await read({ timeout: 1000, maxChars });
      assert.equal(result.via, via);
      assert.equal(result.truncated, true);
      assert.equal(result.content.length, maxChars);
      assert.deepEqual(calls.map(call => call.timeout), Array(1 + fallbackCount).fill(1000));
      if (via === "exa-mcp") {
        assert.equal(JSON.parse(calls[1].body).params.arguments.maxCharacters, Math.max(100, maxChars));
      }
    }
  }
  configure("parallel-invalid", { mode: "parallel-invalid" });
  assert.equal((await read()).via, "r.jina.ai");
  for (const status of [403, 429]) {
    configure(`jina-${status}`, { mode: `jina-${status}` });
    assert.match((await read()).error, new RegExp(`Target URL returned error ${status}`));
  }
  configure("jina-warning-in-article", { mode: "jina-warning-in-article" });
  assert.equal((await read()).via, "r.jina.ai");
  configure("failed", { named: firstKey, mode: "jina-failure", failures: new Map([[firstKey, 401]]) });
  const failed = await read();
  assert.equal(failed.ok, false);
  assert.ok(!failed.error.includes(firstKey));
  for (const directMode of ["direct-date", "direct-redirect"]) {
    configure(directMode, { mode: directMode });
    const direct = await read();
    assert.equal(direct.via, "direct");
    assert.equal(direct.published_date, "2020-01-01");
  }
  const contextHtml = `<script type="application/ld+json">{"@graph":[
    {"@type":"Article","mainEntityOfPage":"https://other.fixture/related","datePublished":"2026-12-01"},
    {"@type":"Article","url":"https://article.fixture/final","datePublished":"2020-01-01"}]}</script>`;
  assert.equal(page.extractPageDate(contextHtml, { url: pageUrl, finalUrl: "https://article.fixture/final" }).published_date, "2020-01-01");

  const researchScript = join(repo, "scripts", "research.mjs");
  async function research(chars, extra = []) {
    process.argv = [process.execPath, researchScript, "OMEGA cap schedule", "--queries", "annual report",
      "--engine", "degoog", "--depth", "1", "--max-fetches", "1", "--excerpt-chars", String(chars), "--json", "--direct", ...extra];
    const originalLog = console.log;
    let output = "";
    console.log = (...args) => { output += args.join(" ") + "\n"; };
    try { await import(`${pathToFileURL(researchScript).href}?test=${serial++}`); }
    finally { console.log = originalLog; process.argv = originalArgv; }
    return JSON.parse(output);
  }
  for (const readerMode of ["provider-prefix", "provider-exact"]) {
    configure(`cap-${readerMode}`, { mode: readerMode });
    const first = await research(2000);
    assert.equal(first.budget_used.fetches, 1);
    assert.deepEqual(calls.filter(call => call.host !== "degoog.fixture").map(call => call.timeout), [12000, 20000]);
    const directory = join(process.env.XDG_CACHE_HOME, "easy-websearch", "pages");
    const saved = JSON.parse(readFileSync(join(directory, readdirSync(directory)[0]), "utf8")).value;
    assert.equal(saved.truncated, true);
    assert.equal(saved.read_limit, 20000);
    const warm = await research(2000);
    assert.deepEqual([warm.budget_used.fetches, warm.budget_used.cache_hits], [0, 1]);
    calls = [];
    const deeper = await research(6000);
    assert.equal(deeper.budget_used.fetches, 1);
    assert.equal(deeper.budget_used.cache_hits, 0);
    assert.deepEqual(calls.filter(call => call.host === "mcp.exa.ai").map(call => JSON.parse(call.body).params.arguments.maxCharacters), [30000]);
    assert.match(deeper.evidence[0].results[0].content_excerpt, /evidence beyond twenty thousand characters/);
  }
  configure("scoped-reader", { mode: "early-reader" });
  const ordinary = await research(2000);
  assert.equal(ordinary.quality.fetched, 1);
  calls = [];
  const limited = await research(2000, ["--site", "article.fixture"]);
  assert.equal(limited.quality.fetched, 0);
  assert.equal(limited.budget_used.cache_hits, 0);
  assert.match(limited.evidence[0].results[0].fetch_error, /reader destination cannot be verified/);
  assert.deepEqual(calls.map(call => call.host), ["degoog.fixture", "article.fixture"]);
  for (const readerMode of ["jina-403", "jina-429", "jina-long-429"]) {
    configure(`research-${readerMode}`, { mode: readerMode });
    const pack = await research(2000);
    assert.equal(pack.quality.fetched, 0);
    assert.equal(pack.budget_used.fetch_failures, 1);
    assert.match(pack.evidence[0].results[0].fetch_error, new RegExp(`Target URL returned error ${readerMode.slice(-3)}`));
  }
  const python = originalArgv[2];
  if (python) {
    const { stdout } = await promisify(execFile)(python, ["-B", join(repo, "tests", "page_readers_test.py")], {
      env: originalEnv, encoding: "utf8", timeout: 30000,
    });
    process.stdout.write(stdout);
  }
  console.log("Node page reader credentials, deadlines, body limits, article identity, and capped cache regressions passed.");
} finally {
  http.request = originalRequest.http;
  https.request = originalRequest.https;
  globalThis.setTimeout = originalSetTimeout;
  process.argv = originalArgv;
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  assert.ok(resolve(scratch).startsWith(resolve(work) + sep));
  rmSync(scratch, { recursive: true, force: true });
}
