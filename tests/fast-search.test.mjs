import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// The real search engines point at a loopback fixture. With a high per-attempt
// timeout, a dropped response can only finish promptly via the fast deadline.
const nodeSearch = fileURLToPath(new URL("../scripts/search.mjs", import.meta.url));
const pythonSearch = fileURLToPath(new URL("../scripts/search.py", import.meta.url));
const mcpServer = fileURLToPath(new URL("../server.mjs", import.meta.url));
const python = process.argv[2];
const clients = [
  { name: "node", command: process.execPath, prefix: [nodeSearch] },
  { name: "mcp", command: process.execPath, prefix: [mcpServer] },
];
if (python) clients.push({ name: "python", command: python, prefix: ["-B", pythonSearch] });

const degoogHit = { url: "https://degoog.example.test/first", title: "First local result", snippet: "Degoog fixture." };
const searxngHit = { url: "https://searxng.example.test/second", title: "Second local result", content: "SearXNG fixture." };
const fastBudgetMs = 4_000;
const cases = new Map();
const sockets = new Set();
const tempRoot = realpathSync(tmpdir());
const tempDir = mkdtempSync(join(tempRoot, "ews-fast-search-"));

function sendJson(response, status, body) {
  response.writeHead(status, { "content-type": "application/json", connection: "close" });
  response.end(JSON.stringify(body));
}

function stallResponse(request, response, scenario) {
  scenario.hangStarted = true;
  request.socket.once("close", scenario.hangClosed);
  response.writeHead(200, { "content-type": "application/json" });
  response.write('{"results":[');
}

function respond(request, response) {
  const url = new URL(request.url, "http://127.0.0.1");
  const [, caseName, ...segments] = url.pathname.split("/");
  const scenario = cases.get(caseName);
  if (!scenario) {
    sendJson(response, 404, { error: "unknown fixture case" });
    return;
  }
  scenario.firstRequestAt ??= performance.now();
  switch (segments.join("/")) {
    case "degoog/api/search":
      if (scenario.providerFailure) sendJson(response, 503, { error: "fixture service unavailable" });
      else if (scenario.oneSecondTimeout) stallResponse(request, response, scenario);
      else sendJson(response, 200, { results: [degoogHit] });
      break;
    case "searxng/search":
      if (scenario.stalls) {
        response.writeHead(302, { location: `/${caseName}/hang`, connection: "close" });
        response.end();
      } else {
        sendJson(response, 200, { results: [searxngHit] });
      }
      break;
    case "hang":
      stallResponse(request, response, scenario);
      break;
    default:
      sendJson(response, 404, { error: "unknown fixture endpoint" });
  }
}

// Reply only after the request body has been consumed. Answering a POST (and
// closing the connection) while its body is still in flight makes Windows reset
// the loopback socket — the client sees WinError 10053 — which flaked the
// python-healthy scenario in about one run in ten under host load.
const fixture = createServer((request, response) => {
  request.once("end", () => respond(request, response));
  request.once("error", () => {});
  request.resume();
});
fixture.on("connection", (socket) => {
  sockets.add(socket);
  socket.once("close", () => sockets.delete(socket));
});

function runProcess(client, args, { env, input }) {
  return new Promise((resolve, reject) => {
    const child = spawn(client.command, [...client.prefix, ...args], { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const watchdog = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, 13_000);
    child.stdout.setEncoding("utf8").on("data", (data) => { stdout += data; });
    child.stderr.setEncoding("utf8").on("data", (data) => { stderr += data; });
    child.stdin.on("error", () => {}); // report startup errors through the process outcome
    child.stdin.end(input);
    child.on("error", (error) => { clearTimeout(watchdog); reject(error); });
    child.on("close", (code) => {
      clearTimeout(watchdog);
      if (timedOut) reject(new Error(`${client.name} did not exit before the test watchdog. ${stderr}`));
      else resolve({ code, stdout, stderr, closedAt: performance.now() });
    });
  });
}

async function waitForHangClose(scenario) {
  assert.equal(scenario.hangStarted, true, "the client must start the stalled request");
  let watchdog;
  try {
    await Promise.race([
      scenario.whenHangClosed,
      new Promise((_, reject) => {
        watchdog = setTimeout(() => reject(new Error("the stalled socket stayed open")), 2_000);
      }),
    ]);
  } finally {
    clearTimeout(watchdog);
  }
}

async function runScenario(client, name, { fast, stalls = false, providerFailure = false, oneSecondTimeout = false }) {
  const caseName = `${client.name}-${name}`;
  const scenario = { stalls, providerFailure, oneSecondTimeout };
  scenario.whenHangClosed = new Promise((resolve) => { scenario.hangClosed = resolve; });
  cases.set(caseName, scenario);

  const { port } = fixture.address();
  const base = `http://127.0.0.1:${port}/${caseName}`;
  const cacheDir = join(tempDir, caseName);
  const env = {
    ...process.env,
    XDG_CACHE_HOME: cacheDir,
    XDG_CONFIG_HOME: tempDir,
    DEGOOG_URL: `${base}/degoog`,
    DEGOOG_API_KEY: "",
    SEARXNG_BASE_URL: `${base}/searxng`,
    PYTHONDONTWRITEBYTECODE: "1",
  };
  const query = "local fast search fixture";
  const engines = "degoog,searxng";
  const timeout = oneSecondTimeout ? 1 : 20;
  const args = [query, "--engine", engines, "--timeout", String(timeout), "--direct", "--json"];
  if (fast) args.push("--fast");
  const mcp = client.name === "mcp";
  let payload;
  try {
    const result = await runProcess(client, mcp ? [] : args, {
      env,
      input: mcp ? `${JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "web_search", arguments: { query, engines, timeout, direct: true, fast } },
      })}\n` : undefined,
    });
    assert.equal(result.code, !mcp && stalls && providerFailure ? 1 : 0, result.stderr || result.stdout);
    payload = JSON.parse(result.stdout);
    if (mcp) {
      assert.equal(payload.result?.isError, undefined, result.stdout);
      payload = JSON.parse(payload.result.content[0].text);
    }
    assert.equal(typeof scenario.firstRequestAt, "number", "the client must reach the loopback fixture");
    if (stalls) {
      await waitForHangClose(scenario);
      const wallMs = result.closedAt - scenario.firstRequestAt;
      assert.ok(wallMs < fastBudgetMs + 3_000, `fast search took ${Math.round(wallMs)} ms after the first request`);
      assert.equal(payload.partial, true);
      assert.equal(payload.all_failed, false);
      assert.deepEqual(payload.engines_cancelled, ["searxng"]);
      const { ok, count, kind, error, ms } = payload.engines.find((engine) => engine.name === "searxng");
      assert.deepEqual({ ok, count, kind, error }, {
        ok: false, count: 0, kind: "deadline_exceeded", error: "fast search deadline reached",
      });
      assert.ok(ms >= fastBudgetMs - 200 && ms < fastBudgetMs + 2_000, `cancellation reported ${ms} ms`);
    } else {
      assert.equal(payload.partial, undefined);
      assert.equal(payload.engines_cancelled, undefined);
      if (fast) assert.ok(result.closedAt - scenario.firstRequestAt < 3_500, "fast search waited despite all engines finishing");
    }
    if (oneSecondTimeout) {
      await waitForHangClose(scenario);
      const degoog = payload.engines.find((engine) => engine.name === "degoog");
      assert.equal(degoog.kind, "timeout");
      assert.ok(degoog.ms >= 800 && degoog.ms < 2_500, `per-attempt timeout reported ${degoog.ms} ms`);
    }
    const expected = [];
    if (!providerFailure && !oneSecondTimeout) expected.push(degoogHit.url);
    if (!stalls) expected.push(searxngHit.url);
    assert.equal(payload.ok, expected.length > 0);
    assert.deepEqual(payload.results.map((result) => result.url).sort(), expected.sort());
    assert.deepEqual(payload.engines_failed, providerFailure || oneSecondTimeout ? ["degoog"] : []);

    const cooldownFile = join(cacheDir, "easy-websearch", "cooldowns.json");
    const cooldowns = existsSync(cooldownFile) ? JSON.parse(readFileSync(cooldownFile, "utf8")) : {};
    assert.equal(cooldowns.searxng?.until ?? 0, 0, "the search budget must not bench a healthy provider");
    assert.equal(cooldowns.degoog?.until > Date.now(), providerFailure || oneSecondTimeout,
      "a real provider failure should still trigger cooldown");
  } catch (error) {
    const detail = payload?.engines ? ` [engines=${JSON.stringify(payload.engines)}]` : "";
    throw new Error(`${caseName}: ${error.message}${detail}`, { cause: error });
  }
}

try {
  await new Promise((resolve, reject) => {
    fixture.once("error", reject);
    fixture.listen(0, "127.0.0.1", resolve);
  });
  // Scenarios run one at a time per client, with clients in parallel. Starting
  // all fifteen at once made the four-second deadline race a dozen interpreter
  // startups instead of the stalled provider (flaked under host load), and
  // the fixture is per-process anyway, so nothing is shared across scenarios.
  const scenarios = [
    ["partial", { fast: true, stalls: true }],
    ["no-hits", { fast: true, stalls: true, providerFailure: true }],
    ["healthy", { fast: false }],
    ["early-failure", { fast: true, providerFailure: true }],
    ["explicit-timeout", { fast: true, oneSecondTimeout: true }],
  ];
  const outcomes = await Promise.allSettled(clients.map(async (client) => {
    for (const [name, options] of scenarios) await runScenario(client, name, options);
  }));
  const failures = outcomes.filter((outcome) => outcome.status === "rejected").map((outcome) => outcome.reason);
  if (failures.length) throw new AggregateError(failures, "Fast search scenarios failed");
  console.log(`Fast search deadlines, results, and cooldowns verified for ${clients.map((client) => client.name).join(", ")}.`);
} finally {
  for (const socket of sockets) socket.destroy();
  await new Promise((resolve) => fixture.close(resolve));
  assert.equal(dirname(realpathSync(tempDir)), tempRoot, "refusing to remove a directory outside the test temp root");
  rmSync(tempDir, { recursive: true, force: true });
}
