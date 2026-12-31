import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const temporary = realpathSync(tmpdir());
const root = mkdtempSync(join(temporary, "ews-search-order-"));
const script = (name) => fileURLToPath(new URL(`../scripts/${name}`, import.meta.url));
const first = { title: "Alpha compiler documentation", url: "https://alpha.example.test/compiler", snippet: "Compiler flags reference." };
const second = { title: "Beta renderer manual", url: "https://beta.example.test/renderer", snippet: "Renderer manual." };
let degoogDelay;
let searxngDelay;
let unequal;
const timers = new Set();
const timeRanges = new Map();
const fixture = createServer((request, response) => {
  request.resume();
  const isDegoog = request.url.startsWith("/degoog/");
  if (!isDegoog) {
    const { searchParams } = new URL(request.url, "http://127.0.0.1");
    timeRanges.set(searchParams.get("q"), searchParams.get("time_range"));
  }
  const results = isDegoog ? (unequal ? [first, second] : [first]) : [second];
  const timer = setTimeout(() => {
    timers.delete(timer);
    response.writeHead(200, { "content-type": "application/json", connection: "close" });
    response.end(JSON.stringify({ results }));
  }, isDegoog ? degoogDelay : searxngDelay);
  timers.add(timer);
});

try {
  fixture.listen(0, "127.0.0.1");
  await once(fixture, "listening");
  const base = `http://127.0.0.1:${fixture.address().port}`;
  const clients = [{ name: "node", command: process.execPath, prefix: [script("search.mjs")] }];
  if (process.argv[2]) clients.push({ name: "python", command: process.argv[2], prefix: ["-B", script("search.py")] });
  const env = { ...process.env, XDG_CACHE_HOME: root, XDG_CONFIG_HOME: root,
    DEGOOG_URL: `${base}/degoog`, DEGOOG_API_KEY: "", SEARXNG_BASE_URL: `${base}/searxng`,
    PYTHONDONTWRITEBYTECODE: "1" };
  for (const client of clients) {
    for (const fast of [false, true]) {
      for (const flipped of [false, true]) {
        unequal = false;
        degoogDelay = flipped ? 25 : 400;
        searxngDelay = flipped ? 400 : 25;
        const flags = ["offline stable tie fixture", "--engine", "degoog,searxng", "--json", "--direct",
          "--no-cooldown", "--no-dedupe", "-n", "1", ...(fast ? ["--fast"] : [])];
        const equal = JSON.parse((await run(client.command, [...client.prefix, ...flags], { env, timeout: 9_000 })).stdout);
        assert.deepEqual(equal.engines.map((entry) => entry.name), ["degoog", "searxng"]);
        assert.equal(equal.results[0].url, first.url, `${client.name} tie changed with response latency (fast=${fast})`);
        unequal = true;
        const scored = JSON.parse((await run(client.command, [...client.prefix, ...flags, "-n", "2"], { env, timeout: 9_000 })).stdout);
        assert.equal(scored.results[0].url, second.url, "engine ordering must not override fusion scores");
      }
    }
  }
  const config = join(root, "easy-websearch");
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, "config.json"), JSON.stringify({ timeout: 0.35, direct: true, noDedupe: true }));
  searxngDelay = 750;
  for (const client of clients) {
    const search = (query, ...flags) => run(client.command,
      [...client.prefix, query, "--engine", "searxng", "--json", "--no-cooldown", ...flags],
      { env, timeout: 9_000 });
    const configured = `${client.name} configured timeout`;
    const explicit = `${client.name} explicit timeout`;
    await assert.rejects(search(configured, "--since", "0.001h"), (error) => {
      assert.equal(error.code, 1);
      assert.equal(JSON.parse(error.stdout).engines[0].kind, "timeout");
      return true;
    });
    assert.equal(timeRanges.get(configured), "day");
    const { stdout } = await search(explicit, "--since", "2.00001d", "--timeout", "2");
    assert.equal(JSON.parse(stdout).results.length, 1);
    assert.equal(timeRanges.get(explicit), "week");
  }
  console.log("Search tie ordering, configured timeouts, and fractional time windows verified.");
} finally {
  for (const timer of timers) clearTimeout(timer);
  fixture.close();
  fixture.closeAllConnections?.();
  const target = realpathSync(root);
  assert.equal(dirname(target), temporary);
  rmSync(target, { recursive: true, force: true });
}
