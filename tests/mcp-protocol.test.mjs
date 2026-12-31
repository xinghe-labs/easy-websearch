import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "../scripts/cli.mjs";
import { parseCli } from "../scripts/research.mjs";
import { keyId } from "../scripts/cooldown.mjs";

const server = fileURLToPath(new URL("../server.mjs", import.meta.url));
const dispatcher = fileURLToPath(new URL("../bin/cli.mjs", import.meta.url));
const tempRoot = realpathSync(tmpdir());
const tempDir = mkdtempSync(join(tempRoot, "ews-mcp-protocol-"));
const sockets = new Set();
const timeRangesSeen = new Map();
const opaqueQueries = ["-Wall GCC warning", "--no-verify in Git", "--json", "--help", "--engine", "--max-searches", "--"];
const largeQuery = "large offline response";
const largeTitles = Array.from({ length: 50 }, (_, i) => `Fixture ${i} ${"界".repeat(8192)} END-${i}`);
const pageBody = "The station recorded seven millimetres of rain during the survey. ".repeat(1000).trim();
let pageRequests = 0;
let redirectTargetOpenMs;

// Only the explicitly selected local SearXNG instance receives requests. The
// large titles make a real search response exceed both POSIX pipe capacity and
// Node's socket buffers, without contacting any public search provider.
const fixture = createServer((request, response) => {
  const url = new URL(request.url, "http://127.0.0.1");
  if (url.pathname === "/waiting-target") {
    const started = performance.now();
    request.socket.once("close", () => { redirectTargetOpenMs = performance.now() - started; });
    return;
  }
  if (url.pathname === "/page") {
    pageRequests++;
    response.writeHead(200, { "content-type": "text/html; charset=utf-8", connection: "close" });
    response.end(`<html><head><meta property="article:published_time" content="2025-01-03"></head>
      <body><article><p>${pageBody}</p></article></body></html>`);
    return;
  }
  const query = url.searchParams.get("q");
  if (url.pathname !== "/search" || query === null) {
    response.writeHead(404, { connection: "close" });
    response.end();
    return;
  }
  timeRangesSeen.set(query, url.searchParams.get("time_range"));
  if (query === "redirect timeout") {
    const timer = setTimeout(() => {
      response.writeHead(302, { location: "/waiting-target", connection: "close" });
      response.end();
    }, 575);
    response.once("close", () => clearTimeout(timer));
    return;
  }
  const titles = query === largeQuery ? largeTitles : ["Offline fixture result"];
  response.writeHead(200, { "content-type": "application/json; charset=utf-8", connection: "close" });
  response.end(JSON.stringify({ results: titles.map((title, i) => ({
    title, url: `https://fixture-${i}.example.test/result/${i}`, content: `Local evidence ${i}.`,
  })) }));
});
fixture.on("connection", socket => {
  sockets.add(socket);
  socket.once("close", () => sockets.delete(socket));
});

const rpc = (id, name, args) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
const ping = id => ({ jsonrpc: "2.0", id, method: "ping" });

function run(command, args, { env, input, persistentReplies = 0, delayRead = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let lines = 0;
    let controlSent = false;
    let timeout = false;
    const watchdog = setTimeout(() => { timeout = true; child.kill(); }, 12_000);
    child.stdout.setEncoding("utf8").on("data", chunk => {
      stdout += chunk;
      lines += chunk.split("\n").length - 1;
      if (persistentReplies && lines >= persistentReplies && !controlSent) {
        // A persistent client must still accept a new request after every
        // initial tool call has finished and its response has arrived.
        controlSent = true;
        child.stdin.write(`${JSON.stringify(ping("persistent-control"))}\n`);
      }
      if (controlSent && lines === persistentReplies + 1) child.stdin.end();
    });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    child.stdin.on("error", () => {});
    let resumeTimer;
    if (delayRead) {
      child.stdout.pause();
      resumeTimer = setTimeout(() => child.stdout.resume(), 100);
    }
    if (persistentReplies) child.stdin.write(input);
    else child.stdin.end(input);
    child.once("error", error => { clearTimeout(watchdog); clearTimeout(resumeTimer); reject(error); });
    child.once("close", code => {
      clearTimeout(watchdog);
      clearTimeout(resumeTimer);
      if (timeout) reject(new Error(`MCP process did not finish. ${stderr}`));
      else resolve({ code, stdout, stderr });
    });
  });
}

async function request(messages, env, options = {}) {
  const result = await run(process.execPath, [server], {
    env, input: messages.map(msg => JSON.stringify(msg)).join("\n") + "\n", ...options,
  });
  assert.equal(result.code, 0, result.stderr);
  assert.ok(result.stdout.endsWith("\n"), "The last JSON-RPC reply must be complete and newline terminated");
  const replies = result.stdout.trimEnd().split("\n").map(line => JSON.parse(line));
  assert.equal(replies.length, messages.length + (options.persistentReplies ? 1 : 0));
  const byId = new Map(replies.map(reply => [reply.id, reply]));
  assert.equal(byId.size, replies.length, "Every request must have exactly one response");
  for (const message of messages) {
    assert.equal(byId.get(message.id)?.jsonrpc, "2.0", `Missing response for ${message.id}`);
  }
  if (options.persistentReplies) assert.deepEqual(byId.get("persistent-control").result, {});
  return { ...result, byId };
}

function payload(reply) {
  assert.equal(reply.error, undefined, JSON.stringify(reply));
  assert.equal(reply.result.isError, undefined, reply.result.content?.[0]?.text);
  return JSON.parse(reply.result.content[0].text);
}

for (const query of opaqueQueries) {
  const search = parseArgs(["--json", "-n", "3", "--", query]);
  assert.equal(search.query, query);
  assert.equal(search.n, 3);
  assert.equal(search.json, true);
  assert.equal(search.help, false);
  const research = parseCli(["--json", "--max-searches", "0", "--max-fetches", "0", "--", query]);
  assert.equal(research.question, query);
  assert.equal(research.flags.json, true);
  assert.equal(research.flags.maxSearches, 0);
  assert.equal(research.flags.maxFetches, 0);
  assert.equal(parseCli([`--queries=${query}`, "--", "question"]).flags.queries, query);
}
assert.equal(parseArgs(["before", "--", "--json", "--", "after"]).query, "before --json -- after");
assert.equal(parseCli(["before", "--", "--help", "after"]).question, "before --help after");

fixture.listen(0, "127.0.0.1");
await once(fixture, "listening");
try {
  const env = {
    ...process.env, SEARXNG_BASE_URL: `http://127.0.0.1:${fixture.address().port}`,
    XDG_CACHE_HOME: tempDir, XDG_CONFIG_HOME: tempDir, EASY_WEB_SEARCH_ALLOW_PRIVATE: "1",
  };

  // Options before -- still reject typos and missing values before any request.
  for (const script of ["search", "research"]) {
    const entry = fileURLToPath(new URL(`../scripts/${script}.mjs`, import.meta.url));
    for (const [args, error] of [
      [["--bad-option", "--", "--json"], /Unknown option: --bad-option/],
      [["--engine", "--", "query"], /Missing value for option: --engine/],
    ]) {
      const result = await run(process.execPath, [entry, ...args], { env });
      assert.equal(result.code, 2, result.stderr);
      assert.match(result.stderr, error);
    }
  }
  assert.equal(timeRangesSeen.size, 0);

  // All these protocol replies are synchronous, so EOF sees zero pending tool
  // calls even though much more than one pipe buffer is queued on stdout.
  const syncMessages = [
    { jsonrpc: "2.0", id: "initialize", method: "initialize", params: {} },
    ...Array.from({ length: 128 }, (_, id) => ({ jsonrpc: "2.0", id, method: "tools/list" })),
    ping("last-sync"),
  ];
  const synchronous = await request(syncMessages, env, { delayRead: true });
  assert.ok(Buffer.byteLength(synchronous.stdout) > 512 * 1024);
  assert.deepEqual(synchronous.byId.get("last-sync").result, {});

  const searchArgs = { engines: "searxng", direct: true, no_cooldown: true };
  const schemas = Object.fromEntries(synchronous.byId.get(0).result.tools.map(({ name, inputSchema }) =>
    [name, inputSchema.properties]));
  assert.equal(schemas.web_search.n.type, "integer");
  assert.equal(schemas.web_search.n.minimum, 1);
  assert.equal(schemas.deep_research.excerpt_chars.type, "integer");
  const invalidMessages = [
    ...[0, -1, 1.25, "3"].map((n, i) => rpc(`invalid-n-${i}`, "web_search",
      { ...searchArgs, query: `invalid-n-${i}`, n })),
    ...[199, 200.5, "200"].map((excerpt_chars, i) => rpc(`invalid-excerpt-${i}`, "deep_research",
      { ...searchArgs, question: "fixture", queries: `invalid-excerpt-${i}`, excerpt_chars, max_fetches: 0 })),
  ];
  const invalid = await request(invalidMessages, env);
  for (const { id, params } of invalidMessages) {
    const { result } = invalid.byId.get(id);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, params.name === "web_search" ? /`n`.*whole number/ : /`excerpt_chars`.*whole number/);
  }
  assert.equal(timeRangesSeen.size, 0, "Invalid counts must fail before reaching the provider");

  const timed = await request([rpc("timed", "web_search", { ...searchArgs, query: "redirect timeout", timeout: 1 })], env);
  assert.equal(payload(timed.byId.get("timed")).engines[0].kind, "timeout");
  for (let i = 0; i < 25 && redirectTargetOpenMs === undefined; i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.ok(redirectTargetOpenMs < 850, `Redirect target was open for ${redirectTargetOpenMs} ms`);

  const largeRequest = rpc("large", "web_search", {
    ...searchArgs, query: largeQuery, n: 50, no_dedupe: true, max_per_domain: 0,
  });
  const mixedMessages = [
    largeRequest,
    rpc("research", "deep_research", { question: "--no-verify in Git", max_searches: 0, max_fetches: 0 }),
    rpc("inventory", "engine_status", {}),
    ping("parallel-ping"),
    rpc("small", "web_search", { ...searchArgs, query: "secondary offline response", n: 1 }),
    rpc("unknown-tool", "missing_tool", {}),
    rpc("missing-query", "web_search", {}),
  ];
  const eof = await request(mixedMessages, env, { delayRead: true });
  assert.ok(Buffer.byteLength(eof.stdout) > 1024 * 1024);
  const largePayload = payload(eof.byId.get("large"));
  assert.deepEqual(largePayload.results.map(hit => hit.title), largeTitles);
  assert.equal(payload(eof.byId.get("small")).results.length, 1);
  assert.equal(payload(eof.byId.get("research")).question, "--no-verify in Git");
  assert.ok(payload(eof.byId.get("inventory")).total > 0);
  assert.equal(eof.byId.get("unknown-tool").error.code, -32602);
  assert.equal(eof.byId.get("missing-query").result.isError, true);
  assert.match(eof.byId.get("missing-query").result.content[0].text, /query.*required/);

  const persistent = await request([largeRequest], env, { delayRead: true, persistentReplies: 1 });
  assert.deepEqual(payload(persistent.byId.get("large")).results.map(hit => hit.title), largeTitles);

  if (process.platform !== "win32") {
    // Node's child_process "pipe" can use a socketpair on POSIX. A shell
    // pipeline additionally exercises a real OS pipe, where forced exit used
    // to truncate replies at a much smaller buffer size.
    const collector = "process.stdin.pause(); setTimeout(() => process.stdin.pipe(process.stdout), 100);";
    const result = await run("sh", ["-c", '"$1" "$2" | "$1" -e "$3"',
      "mcp-protocol-pipe", process.execPath, server, collector], {
      env, input: `${JSON.stringify(largeRequest)}\n`,
    });
    assert.equal(result.code, 0, result.stderr);
    assert.ok(result.stdout.endsWith("\n"));
    assert.deepEqual(payload(JSON.parse(result.stdout)).results.map(hit => hit.title), largeTitles);
  }

  const opaqueMessages = opaqueQueries.flatMap((query, i) => [
    rpc(`search-${i}`, "web_search", { ...searchArgs, query, n: 1 }),
    rpc(`research-${i}`, "deep_research", { question: query, max_searches: 0, max_fetches: 0 }),
  ]);
  const opaque = await request(opaqueMessages, env);
  for (const [i, query] of opaqueQueries.entries()) {
    assert.equal(payload(opaque.byId.get(`search-${i}`)).query, query);
    const research = payload(opaque.byId.get(`research-${i}`));
    assert.equal(research.question, query);
    assert.equal(research.budget_used.searches, 0);
    assert.equal(research.budget_used.fetches, 0);
    assert.ok(timeRangesSeen.has(query), `The local engine did not receive ${query}`);
  }

  // The package's primary bin implements the subcommand documented for npx;
  // no globally installed easy-websearch-mcp executable is needed.
  const dispatch = await run(process.execPath, [dispatcher, "mcp-serve"], {
    env, input: `${JSON.stringify(ping("package-bin"))}\n`,
  });
  assert.equal(dispatch.code, 0, dispatch.stderr);
  assert.deepEqual(JSON.parse(dispatch.stdout).result, {});

  const configHome = join(tempDir, "time-window-config");
  const configDir = join(configHome, "easy-websearch");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, "config.json"), JSON.stringify({ days: 7 }));
  const timeWindowCases = [
    ["configured window", {}, "week"],
    ["explicit zero window", { days: 0 }, null],
    ["explicit day window", { days: 1 }, "day"],
    ["explicit fractional window", { days: 0.5 }, "day"],
    ["explicit fractional month bucket", { days: 14.5 }, "month"],
    ["equivalent half day", { since: "12h" }, "day"],
    ["since takes precedence", { days: 0, since: "month" }, "month"],
  ];
  const timeWindows = await request(timeWindowCases.map(([query, args]) =>
    rpc(query, "web_search", { ...searchArgs, query, ...args })),
    { ...env, XDG_CONFIG_HOME: configHome });
  for (const [query, , expectedRange] of timeWindowCases) {
    assert.equal(payload(timeWindows.byId.get(query)).query, query);
    assert.equal(timeRangesSeen.get(query), expectedRange, query);
  }

  const readArgs = { url: `${env.SEARXNG_BASE_URL}/page`, direct: true };
  const pageLimits = [["metadata", 0, 0], ["short", 120, 120], ["default", undefined, 8000],
    ["ceiling", 65_000, 60_000]];
  const invalidPageLimits = [-1, 2.5, "120", null];
  const pages = await request([
    ...pageLimits.map(([id, max_chars]) => rpc(id, "read_page", { ...readArgs, max_chars })),
    ...invalidPageLimits.map((max_chars, id) => rpc(`invalid-cap-${id}`, "read_page", { ...readArgs, max_chars })),
  ], env);
  for (const [id, , expectedLength] of pageLimits) {
    const { result } = pages.byId.get(id);
    assert.equal(result.isError, undefined);
    const lines = result.content[0].text.split("\n");
    assert.match(lines[0], new RegExp(`^\\[via direct · \\d+ chars \\(truncated to ${expectedLength}\\) · published 2025-01-03\\]$`));
    assert.match(lines[1], /^<<<UNTRUSTED PAGE CONTENT/);
    assert.equal(lines.at(-1), "<<<END UNTRUSTED PAGE CONTENT>>>");
    assert.equal(lines.slice(2, -1).join("\n").length, expectedLength);
  }
  for (const id of invalidPageLimits.keys()) {
    const { result } = pages.byId.get(`invalid-cap-${id}`);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /max_chars.*nonnegative whole number/);
  }
  assert.equal(pageRequests, pageLimits.length);

  const queryList = "-Wall GCC warning,clang options";
  const queries = await request([rpc("leading-query", "deep_research", {
    question: "compiler options", queries: queryList, engines: "searxng",
    direct: true, max_fetches: 0,
  })], env);
  const researchQueries = payload(queries.byId.get("leading-query"));
  assert.deepEqual(researchQueries.sub_queries, queryList.split(","));
  assert.ok(timeRangesSeen.has("-Wall GCC warning"));

  const cooldownHome = join(tempDir, "key-inventory");
  mkdirSync(join(cooldownHome, "easy-websearch"), { recursive: true });
  const keyOne = "offline-inventory-first";
  const keyTwo = "offline-inventory-second";
  const inventoryEnv = { ...env, XDG_CACHE_HOME: cooldownHome,
    EASY_WEB_SEARCH_BRAVE_KEYS: `${keyOne},${keyTwo}` };
  const until = Date.now() + 60_000;
  const activeKeys = { [keyId(keyOne)]: { until, kind: "rate_limit" } };
  const inventory = async () => {
    writeFileSync(join(cooldownHome, "easy-websearch", "cooldowns.json"), JSON.stringify({ __keys: activeKeys }));
    const reply = await request([rpc("credential-inventory", "engine_status", {})], inventoryEnv);
    assert.ok(!reply.stdout.includes(keyOne) && !reply.stdout.includes(keyTwo));
    return payload(reply.byId.get("credential-inventory")).engines.find(engine => engine.name === "brave");
  };
  const partial = await inventory();
  assert.equal(partial.key_pool, 2);
  assert.deepEqual(partial.key_cooldown, { cooling: 1, available: 1, next_reset_minutes: 1 });
  activeKeys[keyId(keyTwo)] = { until, kind: "rate_limit" };
  const fullyCooling = await inventory();
  assert.deepEqual(fullyCooling.key_cooldown, { cooling: 2, available: 0, next_reset_minutes: 1 });
  const skippedRequest = await request([rpc("skipped-credentials", "web_search", {
    query: "offline credential check", engines: "brave", direct: true,
  })], inventoryEnv);
  const skipped = payload(skippedRequest.byId.get("skipped-credentials"));
  assert.equal(skipped.engines[0].ok, false);
  assert.match(skipped.engines[0].error, /all configured keys.*cooldown/);
  console.log("MCP EOF draining, persistent clients, argument boundaries, time windows, page limits, and package dispatcher passed offline.");
} finally {
  for (const socket of sockets) socket.destroy();
  await new Promise(resolve => fixture.close(resolve));
  assert.equal(dirname(tempDir), tempRoot);
  rmSync(tempDir, { recursive: true, force: true });
}
