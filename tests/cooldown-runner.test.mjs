import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { ENGINES, makeRunner } from "../scripts/search.mjs";

const run = promisify(execFile);
const python = process.argv[2];
const script = (name) => fileURLToPath(new URL(`../scripts/${name}`, import.meta.url));
const tempRoot = realpathSync(tmpdir());
const root = mkdtempSync(join(tempRoot, "ews-cooldown-runner-"));
const preload = join(root, "fixture.cjs");
const deniedKey = "fixture-denied-credential";
const backupKey = "fixture-backup-credential";
const keyId = (key) => createHash("sha256").update(key).digest("hex").slice(0, 12);
const tools = ["global_search", "zhihu_search"];
const engines = ["zhihu", "zhihusite"];
const zhihuUrl = "https://developer.zhihu.com/api/mcp/v1";
const braveUrl = "https://api.search.brave.com/res/v1/web/search?";
const result = { title: "Loopback search result", url: "https://example.test/article", content: "Test evidence." };
let scenario;
let ordering;
let braveMode = "server";
const braveKeysSeen = [];

function replyJson(response, status, body, headers = {}) {
  response.writeHead(status, { "content-type": "application/json", connection: "close", ...headers });
  response.end(JSON.stringify(body));
}

function reply(response, result) {
  replyJson(response, 200, { result: { content: [{ type: "text", text: JSON.stringify(result) }] } });
}

const fixture = createServer((request, response) => {
  const pathname = new URL(request.url, "http://127.0.0.1").pathname;
  if (pathname === "/old/search" || pathname === "/new/search") {
    const older = pathname === "/old/search";
    if (older) request.socket.once("close", ordering.oldResponseClosed);
    const fails = ordering.bothFail || older === ordering.oldFails;
    const headers = older && ordering.bothFail ? { "retry-after": "7200" } : {};
    replyJson(response, fails ? 503 : 200, fails ? { error: "temporary outage" } : { results: [result] }, headers);
    return;
  }
  if (pathname === "/peer/api/search") {
    request.resume();
    ordering.peerReady(() => replyJson(response, 200, { results: [result] }));
    return;
  }
  if (pathname === "/default/api/search" || pathname === "/default/search") {
    request.resume();
    replyJson(response, 200, { results: [result] });
    return;
  }
  if (pathname === "/unavailable") {
    request.resume();
    replyJson(response, 404, { error: "unused fixture provider" });
    return;
  }
  if (pathname === "/brave") {
    const key = request.headers["x-subscription-token"];
    braveKeysSeen.push(key);
    if (braveMode === "rotate") {
      if (key === deniedKey) replyJson(response, 429, { error: "credential quota exceeded" }, { "retry-after": "7200" });
      else replyJson(response, 200, { web: { results: [result] } });
    } else replyJson(response, 503, { error: "temporary outage" });
    return;
  }
  let body = "";
  request.setEncoding("utf8").on("data", (chunk) => { body += chunk; });
  request.on("end", () => {
    const tool = JSON.parse(body).params.name;
    const key = (request.headers.authorization || "").replace(/^Bearer /, "");
    scenario.received[tool].push(key);
    if (key === deniedKey) {
      const reject = () => reply(response, { code: 40001, message: `authentication failed for ${deniedKey}` });
      if (scenario.race) {
        scenario.deny[tool] = reject;
        // Hold both first attempts. Let one provider start using the backup
        // before the other receives its failure for the original credential.
        if (tools.every((name) => scenario.deny[name])) scenario.deny.global_search();
      } else reject();
      return;
    }
    if (scenario.race && tool === "global_search") scenario.deny.zhihu_search?.();
    reply(response, { code: 0, data: { items: [{
      title: `Fixture result for ${tool}`,
      url: `https://${tool.replace("_", "-")}.example.test/result`,
      summary: "Offline search result.",
    }] } });
  });
});

const clients = [{ name: "node", command: process.execPath, prefix: [script("search.mjs")] }];
if (python) clients.push({ name: "python", command: python, prefix: ["-B", script("search.py")] });

async function invokeSearch(client, env, args, code, { direct = true } = {}) {
  let output;
  try {
    output = await run(client.command, [...client.prefix, ...args, ...(direct ? ["--direct"] : []), "--json"],
      { env, timeout: 12_000 });
  } catch (error) {
    assert.equal(error.code, code, error.stderr || error.stdout || error.message);
    return JSON.parse(error.stdout);
  }
  assert.equal(code, 0, output.stdout);
  return JSON.parse(output.stdout);
}

async function invoke(client, env, { flags = [], race = false, code = 0 } = {}) {
  scenario = { race, deny: {}, received: { global_search: [], zhihu_search: [] } };
  const output = await invokeSearch(client, env, ["offline shared credential fixture", "--engine", engines.join(","), ...flags], code);
  assert.ok(!JSON.stringify(output).includes(deniedKey), "credential leaked to search output");
  return output;
}

async function checkOrdering(older, newer, base, oldFails, bothFail = false) {
  const cache = join(root, `ordering-${older.name}-${oldFails}-${bothFail}`);
  const ledger = join(cache, "easy-websearch", "cooldowns.json");
  const env = { ...process.env, XDG_CACHE_HOME: cache, XDG_CONFIG_HOME: root,
    DEGOOG_URL: `${base}/peer`, DEGOOG_API_KEY: "", PYTHONDONTWRITEBYTECODE: "1" };
  ordering = { oldFails, bothFail };
  const closed = new Promise(resolve => { ordering.oldResponseClosed = resolve; });
  const peer = new Promise(resolve => { ordering.peerReady = resolve; });
  const oldSearch = invokeSearch(older, { ...env, SEARXNG_BASE_URL: `${base}/old` },
    ["older request", "--engine", "searxng,degoog", "--timeout", "10"], 0);
  let releasePeer;
  try {
    [, releasePeer] = await Promise.race([Promise.all([closed, peer]), oldSearch.then(() => {
      throw new Error("older search exited before the newer search could run");
    })]);
    await invokeSearch(newer, { ...env, SEARXNG_BASE_URL: `${base}/new` },
      ["newer request", "--engine", "searxng"], oldFails && !bothFail ? 0 : 1);
    const latest = JSON.parse(readFileSync(ledger, "utf8")).searxng;
    assert.ok(latest.updated_at > 0);
    assert.equal(latest.until === 0, oldFails && !bothFail);
    releasePeer();
    releasePeer = undefined;
    const old = await oldSearch;
    assert.equal(old.engines.find(engine => engine.name === "searxng").ok, !oldFails);
    const merged = JSON.parse(readFileSync(ledger, "utf8")).searxng;
    if (bothFail) {
      assert.ok(merged.until > latest.until + 6_000_000, "the longer provider reset must survive delayed writeback");
      assert.equal(merged.updated_at, latest.updated_at);
      assert.equal(merged.failures, latest.failures + 1);
      assert.equal(merged.kind, "server");
    } else {
      assert.deepEqual(merged, latest,
        "the earlier engine response must not overwrite the later outcome when its search exits last");
    }
  } finally {
    releasePeer?.();
  }
}

try {
  fixture.listen(0, "127.0.0.1");
  await once(fixture, "listening");
  const dateNow = Date.now;
  const degoog = ENGINES.degoog;
  let wallTime = dateNow();
  try {
    Date.now = () => wallTime;
    const runEngine = makeRunner({}, {});
    for (const fails of [false, true]) {
      ENGINES.degoog = () => {
        wallTime -= 2000;
        if (fails) throw new Error("fixture request timed out");
        return [];
      };
      const status = await runEngine("degoog");
      assert.equal(status.ok, !fails);
      assert.equal(status.completedAt, wallTime);
      assert.ok(Number.isInteger(status.ms) && status.ms >= 0, `wall-clock rollback reported ${status.ms} ms`);
    }
  } finally {
    Date.now = dateNow;
    ENGINES.degoog = degoog;
  }
  const base = `http://127.0.0.1:${fixture.address().port}`;
  const localUrl = `${base}/fixture`;
  // Redirect the real adapters' HTTP requests, including in fast workers.
  writeFileSync(preload, `
const http = require("node:http");
const https = require("node:https");
const localPrefix = ${JSON.stringify(`${base}/`)};
const request = http.request;
const unavailable = localPrefix + "unavailable";
http.request = (url, options, callback) => {
  if (typeof url === "string" && url.startsWith(localPrefix)) return request(url, options, callback);
  return request(unavailable, { method: options?.method }, typeof options === "function" ? options : callback);
};
https.request = (url, options, callback) => {
  if (url === ${JSON.stringify(zhihuUrl)}) return http.request(${JSON.stringify(localUrl)}, options, callback);
  if (url.startsWith(${JSON.stringify(braveUrl)})) return http.request(${JSON.stringify(`${base}/brave`)}, options, callback);
  return request(unavailable, { method: options.method }, callback);
};
`);
  if (python) writeFileSync(join(root, "sitecustomize.py"), `
from http_io import _http_text_real, set_fetch_stub

def fixture(url, method, headers, data, timeout, direct):
    if url == ${JSON.stringify(zhihuUrl)}:
        target = ${JSON.stringify(localUrl)}
    elif url.startswith(${JSON.stringify(braveUrl)}):
        target = ${JSON.stringify(`${base}/brave`)}
    elif url.startswith(${JSON.stringify(`${base}/`)}):
        target = url
    else:
        target = ${JSON.stringify(`${base}/unavailable`)}
    return _http_text_real(target, method, headers, data, timeout, True)

set_fetch_stub(fixture)
`);
  for (const client of clients) {
    for (const fast of [false, true]) {
      const cache = join(root, client.name + (fast ? "-fast" : ""));
      const env = {
        ...process.env,
        NODE_OPTIONS: `--require "${preload.replaceAll("\\", "/")}"`,
        PYTHONPATH: [root, script("")].join(delimiter),
        PYTHONDONTWRITEBYTECODE: "1",
        XDG_CACHE_HOME: cache,
        XDG_CONFIG_HOME: root,
        ZHIHU_API_KEY: `${deniedKey},${backupKey}`,
        EASY_WEB_SEARCH_ZHIHU_KEYS: "",
        EASY_WEB_SEARCH_ZHIHUSITE_KEYS: "",
      };
      const flags = fast ? ["--fast"] : [];
      const first = await invoke(client, env, { flags, race: true });
      assert.deepEqual(first.engines_ok.sort(), engines);
      for (const tool of tools) {
        assert.deepEqual(scenario.received[tool], [deniedKey, backupKey], `${client.name} ${tool} (fast=${fast})`);
      }
      assert.ok(first.engines.every((row) => row.attempts === 2));

      const ledger = join(cache, "easy-websearch", "cooldowns.json");
      const rawState = readFileSync(ledger, "utf8");
      assert.ok(!rawState.includes(deniedKey) && !rawState.includes(backupKey));
      const state = JSON.parse(rawState);
      for (const name of engines) {
        assert.equal(state[name].until, 0);
        assert.ok(state[name].updated_at > 0);
      }
      assert.deepEqual(Object.keys(state.__keys).sort(), [keyId(deniedKey), keyId(backupKey)].sort());
      assert.equal(state.__keys[keyId(deniedKey)].failures, 2);
      assert.equal(state.__keys[keyId(backupKey)].until, 0);

      const retry = await invoke(client, env, { flags });
      assert.deepEqual(retry.engines_ok.sort(), engines);
      for (const tool of tools) assert.deepEqual(scenario.received[tool], [backupKey]);

      state.__keys[keyId(backupKey)] = { until: Date.now() + 60_000, kind: "auth" };
      const bothCooled = JSON.stringify(state);
      writeFileSync(ledger, bothCooled);
      const skipped = await invoke(client, env, { flags, code: 1 });
      assert.equal(skipped.all_failed, false);
      assert.deepEqual(skipped.engines_skipped.sort(), engines);
      assert.deepEqual(skipped.engines_failed, []);
      assert.ok(skipped.engines.every((row) => row.skipped));
      for (const tool of tools) assert.deepEqual(scenario.received[tool], []);
      assert.equal(readFileSync(ledger, "utf8"), bothCooled);

      const named = await invoke(client, {
        ...env, ZHIHU_API_KEY: "",
        EASY_WEB_SEARCH_ZHIHU_KEYS: "global-only-credential",
        EASY_WEB_SEARCH_ZHIHUSITE_KEYS: "site-only-credential",
      }, { flags });
      assert.deepEqual(named.engines_ok.sort(), engines);
      assert.deepEqual(scenario.received.global_search, ["global-only-credential"]);
      assert.deepEqual(scenario.received.zhihu_search, ["site-only-credential"]);
    }
    const cache = join(root, `${client.name}-replaced-credential`);
    const stateDir = join(cache, "easy-websearch");
    mkdirSync(stateDir, { recursive: true });
    const ledger = join(stateDir, "cooldowns.json");
    const stale = { kind: "auth", failures: 3, until: Date.now() + 6 * 3600_000 };
    writeFileSync(ledger, JSON.stringify({ brave: stale, __keys: { [keyId(deniedKey)]: stale } }));
    const env = { ...process.env, XDG_CACHE_HOME: cache, XDG_CONFIG_HOME: root,
      NODE_OPTIONS: `--require "${preload.replaceAll("\\", "/")}"`, PYTHONPATH: [root, script("")].join(delimiter),
      PYTHONDONTWRITEBYTECODE: "1", EASY_WEB_SEARCH_BRAVE_KEYS: "", BRAVE_API_KEY: backupKey };
    await invokeSearch(client, env, ["offline replacement credential", "--engine", "brave"], 1);
    const state = JSON.parse(readFileSync(ledger, "utf8"));
    assert.deepEqual(braveKeysSeen.splice(0), [backupKey]);
    assert.equal(state.brave.kind, "server");
    assert.equal(state.brave.failures, 1);
    assert.equal(state.brave.until - state.brave.updated_at, 120_000);
    assert.deepEqual(state.__keys[keyId(deniedKey)], stale);

    await invokeSearch(client, env, ["offline repeat engine failure", "--engine", "brave"], 1);
    const repeated = JSON.parse(readFileSync(ledger, "utf8")).brave;
    assert.deepEqual(braveKeysSeen.splice(0), [backupKey]);
    assert.equal(repeated.failures, 2);
    assert.equal(repeated.until - repeated.updated_at, 900_000);

    const active = { ...stale, kind: "server" };
    writeFileSync(ledger, JSON.stringify({ ...state, brave: active }));
    await invokeSearch(client, env, ["offline configured engine cooldown", "--engine", "brave"], 1);
    const continued = JSON.parse(readFileSync(ledger, "utf8")).brave;
    assert.deepEqual(braveKeysSeen.splice(0), [backupKey]);
    assert.equal(continued.until, active.until);
    assert.equal(continued.failures, active.failures + 1);

    const defaultEnv = Object.fromEntries(Object.entries(env).filter(([key]) =>
      key === "BRAVE_API_KEY" || !/(?:_API_KEY|_KEYS|_TOKEN)$/.test(key)));
    Object.assign(defaultEnv, { EASY_WEB_SEARCH_DIRECT: "1", EASY_WEB_SEARCH_ENGINES: "", NO_PROXY: "",
      DEGOOG_URL: `${base}/default`, SEARXNG_BASE_URL: `${base}/default`, HTTPS_PROXY: "http://127.0.0.1:9" });
    const skipped = await invokeSearch(client, defaultEnv,
      ["offline default cooldown", "--timeout", "4"], 0, { direct: false });
    assert.equal(skipped.engines.find(engine => engine.name === "brave").skipped, true);
    assert.deepEqual(braveKeysSeen, []);
    const before = readFileSync(ledger, "utf8");
    const bypassed = await invokeSearch(client, defaultEnv,
      ["offline default cooldown bypass", "--no-cooldown", "--timeout", "4"], 0, { direct: false });
    assert.equal(bypassed.engines.find(engine => engine.name === "brave").kind, "server");
    assert.deepEqual(braveKeysSeen.splice(0), [backupKey]);
    assert.equal(readFileSync(ledger, "utf8"), before);
  }
  await checkOrdering(clients[0], clients.at(-1), base, true);
  await checkOrdering(clients.at(-1), clients[0], base, false);
  await checkOrdering(clients[0], clients.at(-1), base, true, true);
  if (python) await checkOrdering(clients.at(-1), clients[0], base, true, true);

  braveMode = "rotate";
  for (const client of clients) {
    const cache = join(root, `${client.name}-research-rotation`);
    const env = { ...process.env, XDG_CACHE_HOME: cache, XDG_CONFIG_HOME: root,
      NODE_OPTIONS: `--require "${preload.replaceAll("\\", "/")}"`, PYTHONPATH: [root, script("")].join(delimiter),
      PYTHONDONTWRITEBYTECODE: "1", EASY_WEB_SEARCH_BRAVE_KEYS: `${deniedKey},${backupKey}`, BRAVE_API_KEY: "" };
    const research = { ...client, prefix: client.prefix.map(path => path.replace(/search\.(mjs|py)$/, "research.$1")) };
    const args = ["offline research rotation", "--queries", "offline research rotation", "--engine", "brave", "--max-fetches", "0"];
    const first = await invokeSearch(research, env, args, 0);
    assert.deepEqual(braveKeysSeen.splice(0), [deniedKey, backupKey]);
    assert.equal(first.evidence[0].engine_statuses[0].attempts, 2);
    assert.equal(first.evidence[0].results.length, 1);
    const ledger = join(cache, "easy-websearch", "cooldowns.json");
    const state = JSON.parse(readFileSync(ledger, "utf8"));
    const denied = state.__keys[keyId(deniedKey)];
    assert.equal(denied.kind, "rate_limit");
    assert.equal(denied.until - denied.updated_at, 7_200_000);
    assert.equal(state.__keys[keyId(backupKey)].until, 0);
    await invokeSearch(research, env, args, 0);
    assert.deepEqual(braveKeysSeen.splice(0), [backupKey]);

    const missingEnv = { ...env, EASY_WEB_SEARCH_BRAVE_KEYS: "", BRAVE_API_KEY: "" };
    const search = await invokeSearch(client, missingEnv, ["missing key", "--engine", "brave"], 1);
    const skippedResearch = await invokeSearch(research, missingEnv, args, 0);
    for (const status of [search.engines[0], skippedResearch.evidence[0].engine_statuses[0]]) {
      assert.equal(status.skipped, true);
      assert.equal(status.kind, "config");
      assert.match(status.error, /BRAVE_API_KEY/);
    }
    assert.deepEqual(braveKeysSeen, []);
  }
  console.log("Search and research key rotation, configuration diagnostics, and cross-process cooldown ordering passed");
} finally {
  fixture.close();
  fixture.closeAllConnections?.();
  const target = realpathSync(root);
  assert.equal(dirname(target), tempRoot);
  rmSync(target, { recursive: true, force: true });
}
