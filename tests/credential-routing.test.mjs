import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const python = process.argv[2];
const repo = fileURLToPath(new URL("../", import.meta.url));
const scripts = join(repo, "scripts");
const temporary = realpathSync(tmpdir());
const root = mkdtempSync(join(temporary, "ews-credential-routing-"));
const fixtureUrl = "https://developer.zhihu.com/api/mcp/v1";
const badKeys = ["fixture-denied-one", "fixture-denied-two", "fixture-denied-three"];
const goodKey = "fixture-fourth-valid";
let received = [];
const fixture = createServer((request, response) => {
  let body = "";
  request.setEncoding("utf8").on("data", (chunk) => { body += chunk; });
  request.on("end", () => {
    const key = (request.headers.authorization || "").replace(/^Bearer /, "");
    received.push(key);
    const result = badKeys.includes(key)
      ? { code: 40001, message: "authentication failed for fixture credential" }
      : { code: 0, data: { items: [{ title: "Offline fourth credential result",
        url: "https://fixture.example.test/result", summary: "Offline result." }] } };
    response.writeHead(200, { "content-type": "application/json", connection: "close" });
    response.end(JSON.stringify({ result: { content: [{ type: "text", text: JSON.stringify(result) }] } }));
  });
});

async function invoke(command, args, env) {
  try {
    const result = await run(command, args, { env, timeout: 12_000 });
    return { ...result, code: 0 };
  } catch (error) {
    if (typeof error.code !== "number") throw error;
    return error;
  }
}

try {
  fixture.listen(0, "127.0.0.1");
  await once(fixture, "listening");
  const local = `http://127.0.0.1:${fixture.address().port}/fixture`;
  const preload = join(root, "fixture.cjs");
  writeFileSync(preload, `
const http = require("node:http");
const https = require("node:https");
https.request = (url, options, callback) => {
  if (url !== ${JSON.stringify(fixtureUrl)}) throw new Error("unexpected fixture URL " + url);
  return http.request(${JSON.stringify(local)}, options, callback);
};
`);
  if (python) writeFileSync(join(root, "sitecustomize.py"), `
from http_io import _http_text_real, set_fetch_stub
def fixture(url, method, headers, data, timeout, direct):
    if url != ${JSON.stringify(fixtureUrl)}:
        raise RuntimeError("unexpected fixture URL " + url)
    return _http_text_real(${JSON.stringify(local)}, method, headers, data, timeout, True)
set_fetch_stub(fixture)
`);
  const nodeDoctor = join(root, "doctor.mjs");
  writeFileSync(nodeDoctor, `
import { pathToFileURL } from "node:url";
const script = (name) => pathToFileURL(${JSON.stringify(scripts)} + "/" + name).href;
const { ENGINES, availableEngines } = await import(script("engines/registry.mjs"));
const { setFetchStub } = await import(script("http.mjs"));
const { routeAuto } = await import(script("query.mjs"));
const named = routeAuto("github test repo").engines;
if (!named.includes("gitee")) throw new Error("named Gitee pool omitted");
if (!availableEngines("").includes("brave")) throw new Error("Brave unavailable");
for (const name of Object.keys(ENGINES)) if (name !== "brave") delete ENGINES[name];
const observed = [];
setFetchStub(async (_url, options) => {
  const key = options.headers["x-subscription-token"]; observed.push(key);
  return key === "fixture-doctor-valid"
    ? { status: 200, body: JSON.stringify({ web: { results: [{ title: "Fixture", url: "https://fixture.example/a" }] } }) }
    : { status: 401, body: JSON.stringify({ error: "fixture auth failed" }) };
});
process.on("exit", () => process.stderr.write(JSON.stringify(observed)));
process.argv = [process.execPath, "doctor.mjs", "--json"];
await import(script("doctor.mjs"));
`);
  const pythonDoctor = join(root, "doctor-fixture.py");
  writeFileSync(pythonDoctor, `
import json, sys
sys.path.insert(0, ${JSON.stringify(scripts)})
import doctor, search
from query import route_auto
from http_io import set_fetch_stub
import os
assert "gitee" in route_auto("github test repo", dict(os.environ))["engines"]
assert any(name == "brave" for name, _ in search.available_engines("", dict(os.environ)))
for name in list(search.ENGINES):
    if name != "brave": del search.ENGINES[name]
observed = []
def fixture(url, method, headers, data, timeout, direct):
    key = headers["x-subscription-token"]; observed.append(key)
    if key == "fixture-doctor-valid":
        return 200, json.dumps({"web": {"results": [{"title": "Fixture", "url": "https://fixture.example/a"}]}})
    return 401, json.dumps({"error": "fixture auth failed"})
set_fetch_stub(fixture)
sys.argv = ["doctor.py", "--json"]
try: doctor.main()
finally: print(json.dumps(observed), file=sys.stderr)
`);
  const clients = [{ name: "node", command: process.execPath, suffix: "mjs", prefix: [] }];
  if (python) clients.push({ name: "python", command: python, suffix: "py", prefix: ["-B"] });
  for (const client of clients) {
    for (const fast of [false, true]) {
      const cache = join(root, client.name + (fast ? "-fast" : ""));
      const env = { ...process.env,
        NODE_OPTIONS: `--require "${preload.split(String.fromCharCode(92)).join("/")}"`,
        PYTHONPATH: [root, scripts].join(delimiter), PYTHONDONTWRITEBYTECODE: "1",
        XDG_CACHE_HOME: cache, XDG_CONFIG_HOME: root,
        ZHIHU_API_KEY: [...badKeys, goodKey].join(","), EASY_WEB_SEARCH_ZHIHU_KEYS: "" };
      const args = [...client.prefix, join(scripts, `search.${client.suffix}`), "offline fourth key",
        "--engine", "zhihu", "--direct", "--json", ...(fast ? ["--fast"] : [])];
      received = [];
      const first = await invoke(client.command, args, env);
      const payload = JSON.parse(first.stdout);
      assert.equal(first.code, client.name === "node" ? 1 : 0);
      assert.deepEqual(received, client.name === "node" ? badKeys : [...badKeys, goodKey]);
      assert.equal(payload.engines[0].attempts, client.name === "node" ? 3 : 4);
      const ledger = join(cache, "easy-websearch", "cooldowns.json");
      const state = JSON.parse(readFileSync(ledger, "utf8"));
      assert.equal(state.zhihu?.until ?? 0, 0, "partial key pool failure benched whole engine");
      assert.equal(Object.values(state.__keys).filter((entry) => entry.kind === "auth").length, 3);
      state.zhihu = { kind: "auth", until: Date.now() + 6 * 3600_000 };
      writeFileSync(ledger, JSON.stringify(state));
      received = [];
      const next = await invoke(client.command, args, env);
      assert.equal(next.code, 0, next.stderr);
      assert.deepEqual(received, [goodKey]);
    }
    for (const named of [false, true]) {
      const env = { ...process.env, XDG_CACHE_HOME: join(root, "doctor"), XDG_CONFIG_HOME: root,
        PYTHONDONTWRITEBYTECODE: "1", BRAVE_API_KEY: named ? "" : "fixture-doctor-invalid,fixture-doctor-valid",
        EASY_WEB_SEARCH_BRAVE_KEYS: named ? "fixture-doctor-invalid,fixture-doctor-valid" : "",
        EASY_WEB_SEARCH_GITEE_KEYS: "fixture-gitee-valid", GITEE_TOKEN: "" };
      const result = await invoke(client.command, [...client.prefix, client.name === "node" ? nodeDoctor : pythonDoctor], env);
      assert.equal(result.code, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).engines[0].status, "OK");
      assert.deepEqual(JSON.parse(result.stderr), ["fixture-doctor-invalid", "fixture-doctor-valid"]);
    }
    // A benched engine's doctor row carries the failure class and the remaining
    // minutes, with the same wording in both runtimes.
    mkdirSync(join(root, "doctor", "easy-websearch"), { recursive: true });
    writeFileSync(join(root, "doctor", "easy-websearch", "cooldowns.json"), JSON.stringify({
      brave: { until: Date.now() + 60 * 60_000 - 10_000, kind: "blocked", reason: "captcha fixture" },
    }));
    const doctorEnv = { ...process.env, XDG_CACHE_HOME: join(root, "doctor"), XDG_CONFIG_HOME: root,
      PYTHONDONTWRITEBYTECODE: "1", BRAVE_API_KEY: "fixture-doctor-invalid,fixture-doctor-valid",
      EASY_WEB_SEARCH_BRAVE_KEYS: "", EASY_WEB_SEARCH_GITEE_KEYS: "fixture-gitee-valid", GITEE_TOKEN: "" };
    const noted = await invoke(client.command, [...client.prefix, client.name === "node" ? nodeDoctor : pythonDoctor], doctorEnv);
    assert.equal(noted.code, 0, noted.stderr);
    const note = JSON.parse(noted.stdout).engines[0].note;
    assert.ok(note.endsWith("[cooldown 60m: anti-bot block; captcha fixture]"), `${client.name} doctor note: ${note}`);
  }
  // routeAuto called without an env argument must read the process environment
  // on both clients; an explicit empty env still means "no env".
  const routeEnv = { ...process.env, GITEE_TOKEN: "fixture-gitee-route-key", PYTHONDONTWRITEBYTECODE: "1" };
  delete routeEnv.EASY_WEB_SEARCH_GITEE_KEYS;
  const nodeRoute = `import { routeAuto } from ${JSON.stringify(pathToFileURL(join(scripts, "query.mjs")).href)};`
    + ` console.log(JSON.stringify(routeAuto("github test repo").engines))`;
  const pythonRoute = (call) => `import json, sys; sys.path.insert(0, ${JSON.stringify(scripts)});`
    + ` from query import route_auto; print(json.dumps(route_auto(${call})["engines"]))`;
  for (const client of clients) {
    const args = client.name === "node"
      ? [...client.prefix, "--input-type=module", "-e", nodeRoute]
      : [...client.prefix, "-c", pythonRoute(`"github test repo"`)];
    const withToken = await invoke(client.command, args, routeEnv);
    assert.equal(withToken.code, 0, withToken.stderr);
    const engines = JSON.parse(withToken.stdout);
    assert.ok(engines.includes("github") && engines.includes("gitee"),
      `${client.name} routeAuto without env ignored GITEE_TOKEN: ${engines}`);
    const withoutToken = client.name === "node"
      ? await invoke(client.command, args, { ...routeEnv, GITEE_TOKEN: "" })
      : await invoke(client.command, [...client.prefix, "-c", pythonRoute(`"github test repo", {}`)], routeEnv);
    assert.equal(withoutToken.code, 0, withoutToken.stderr);
    assert.deepEqual(JSON.parse(withoutToken.stdout), ["github"]);
  }
  console.log("Credential routing, doctor rotation, and partial-pool cooldown cases passed");
} finally {
  fixture.close();
  fixture.closeAllConnections?.();
  const target = realpathSync(root);
  assert.equal(dirname(target), temporary);
  rmSync(target, { recursive: true, force: true });
}
