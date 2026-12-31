import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { KeyPool, keyId, FAILURE_KIND } from "../scripts/cooldown.mjs";

const nodeWorker = `
import fs from "node:fs";
import { loadCooldowns, updateCooldowns } from "./scripts/state.mjs";
const [mode, name] = process.argv.slice(1);
const initial = loadCooldowns().shared.failures;
function signalAndWait(message) {
  console.log(message);
  fs.readSync(0, Buffer.alloc(1), 0, 1);
}
if (mode === "wait") {
  const rename = fs.renameSync;
  let reported = false;
  fs.renameSync = (source, destination) => {
    try { rename(source, destination); } catch (error) {
      if (!reported && destination.endsWith(".lock")) {
        console.log("contending");
        reported = true;
      }
      throw error;
    }
  };
}
if (mode === "race") signalAndWait("ready");
const started = performance.now();
const written = updateCooldowns((state) => {
  state.shared.failures++;
  state[name] = { until: 1 };
  state.__keys[name] = { until: 2 };
  if (mode === "hold") signalAndWait("locked");
  return true;
}, { fast: mode === "fast" });
console.log(JSON.stringify({ initial, written, ms: performance.now() - started }));
`;

const pythonWorker = `
import json
import os
import sys
import time

sys.path.insert(0, "scripts")
from state import _load_cooldowns, _update_cooldowns

mode, name = sys.argv[1:]
initial = _load_cooldowns()["shared"]["failures"]

def signal_and_wait(message):
    print(message, flush=True)
    sys.stdin.buffer.read(1)

def update(state):
    state["shared"]["failures"] += 1
    state[name] = {"until": 1}
    state["__keys"][name] = {"until": 2}
    if mode == "hold":
        signal_and_wait("locked")
    return True

if mode == "wait":
    rename = os.rename
    reported = False

    def watch_rename(source, destination):
        global reported
        try:
            rename(source, destination)
        except OSError:
            if not reported and destination.endswith(".lock"):
                print("contending", flush=True)
                reported = True
            raise

    os.rename = watch_rename
if mode == "race":
    signal_and_wait("ready")
started = time.monotonic()
written = _update_cooldowns(update, fast=mode == "fast")
print(json.dumps({"initial": initial, "written": written, "ms": (time.monotonic() - started) * 1000}))
`;

const repo = fileURLToPath(new URL("../", import.meta.url));
const node = { command: process.execPath, args: ["--input-type=module", "-e", nodeWorker] };
const python = process.argv[2] && { command: process.argv[2], args: ["-B", "-c", pythonWorker] };
const tempRoot = realpathSync(tmpdir());
const root = mkdtempSync(join(tempRoot, "ews-cooldown-state-"));
const running = new Map();

function launch(client, cache, mode, name) {
  const child = spawn(client.command, [...client.args, mode, name], {
    cwd: repo,
    env: { ...process.env, XDG_CACHE_HOME: cache },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  let markReady;
  const ready = new Promise((resolve) => { markReady = resolve; });
  const marker = { hold: "locked", race: "ready", wait: "contending" }[mode];
  const watchdog = setTimeout(() => child.kill(), 5_000);
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    stdout += chunk;
    if (stdout.split(/\r?\n/).includes(marker)) markReady(true);
  });
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  child.stdin.on("error", () => {});
  child.on("error", (error) => { stderr += error.message; });

  const finished = new Promise((resolve) => child.on("close", (code) => {
    clearTimeout(watchdog);
    markReady(false);
    resolve({ code, stdout, stderr });
  }));
  running.set(child, finished);
  finished.then(() => running.delete(child));
  if (mode !== "hold" && mode !== "race") child.stdin.end();
  return { child, ready, finished };
}

async function outcome(worker) {
  const { code, stdout, stderr } = await worker.finished;
  assert.equal(code, 0, stderr || stdout);
  return JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
}

const legacyState = { legacy: { until: 3 }, shared: { failures: 0 }, __keys: { legacy: { until: 4 } } };

function seedCache(name) {
  const cache = join(root, name);
  const directory = join(cache, "easy-websearch");
  mkdirSync(directory, { recursive: true });
  const file = join(directory, "cooldowns.json");
  writeFileSync(file, "\ufeff" + JSON.stringify(legacyState));
  return { cache, file };
}

async function checkConcurrentWrites() {
  const { cache, file } = seedCache("overlap");
  const first = launch(node, cache, "race", "first");
  const second = launch(python || node, cache, "race", "second");
  assert.deepEqual(await Promise.all([first.ready, second.ready]), [true, true]);
  first.child.stdin.end("1");
  second.child.stdin.end("1");
  for (const { initial, written } of await Promise.all([outcome(first), outcome(second)])) {
    assert.deepEqual({ initial, written }, { initial: 0, written: true });
  }
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), {
    legacy: { until: 3 },
    shared: { failures: 2 },
    __keys: { legacy: { until: 4 }, first: { until: 2 }, second: { until: 2 } },
    first: { until: 1 },
    second: { until: 1 },
  });
  assert.deepEqual(readdirSync(dirname(file)), ["cooldowns.json"]);
}

function checkCredentialOutcomeOrdering() {
  const credential = "offline-outcome-credential";
  const id = keyId(credential);
  const state = {};
  const failure = { id, at: 1000, kind: FAILURE_KIND.AUTH };
  const success = { id, at: 2000 };
  new KeyPool({ state }).applyOutcome(success);
  new KeyPool({ state }).applyOutcome(failure);
  assert.equal(new KeyPool({ state, now: () => 2500 }).isCooling(credential), false);
  assert.deepEqual(state[id], { until: 0, updated_at: 2000 });
  new KeyPool({ state }).applyOutcome({ ...failure, at: 3000 });
  new KeyPool({ state }).applyOutcome(success);
  assert.equal(new KeyPool({ state, now: () => 3500 }).isCooling(credential), true);
  assert.equal(state[id].updated_at, 3000);
  if (python) {
    const result = spawnSync(python.command, ["-B", "-c", `
import sys
sys.path.insert(0, "scripts")
from cooldown import KeyPool, _key_id, AUTH
key = "offline-outcome-credential"
state = {}
failure = {"id": _key_id(key), "at": 1000, "kind": AUTH}
success = {"id": _key_id(key), "at": 2000}
KeyPool(state=state).apply_outcome(success)
KeyPool(state=state).apply_outcome(failure)
assert not KeyPool(state=state, now=lambda: 2500).is_cooling(key)
assert state[_key_id(key)] == {"until": 0, "updated_at": 2000}
KeyPool(state=state).apply_outcome({**failure, "at": 3000})
KeyPool(state=state).apply_outcome(success)
assert KeyPool(state=state, now=lambda: 3500).is_cooling(key)
assert state[_key_id(key)]["updated_at"] == 3000
`], { cwd: repo, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  }
}

async function checkKilledHolder(name, holderClient, writerClient) {
  const { cache, file } = seedCache(name);
  const holder = launch(holderClient, cache, "hold", "lost");
  assert.equal(await holder.ready, true);
  const blocked = await outcome(launch(writerClient, cache, "fast", "blocked"));
  assert.equal(blocked.written, false);
  assert.ok(blocked.ms < 700, `fast lock wait took ${blocked.ms} ms`);
  assert.equal(holder.child.exitCode, null);
  assert.equal(holder.child.signalCode, null);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8").slice(1)), legacyState);

  assert.equal(holder.child.kill(), true);
  await holder.finished;
  const recovered = await outcome(launch(writerClient, cache, "write", "recovered"));
  assert.equal(recovered.written, true);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), {
    legacy: { until: 3 },
    shared: { failures: 1 },
    __keys: { legacy: { until: 4 }, recovered: { until: 2 } },
    recovered: { until: 1 },
  });
  assert.deepEqual(readdirSync(dirname(file)), ["cooldowns.json"]);
}

async function checkNormalWait(name, holderClient, writerClient) {
  const { cache, file } = seedCache(name);
  const holder = launch(holderClient, cache, "hold", "holder");
  assert.equal(await holder.ready, true);
  const writer = launch(writerClient, cache, "wait", "writer");
  assert.equal(await writer.ready, true);
  // Release after the competing writer has exceeded the fast budget.
  await delay(250);
  holder.child.stdin.end("1");
  for (const result of await Promise.all([outcome(holder), outcome(writer)])) {
    assert.equal(result.written, true);
  }
  assert.equal(JSON.parse(readFileSync(file, "utf8")).shared.failures, 2);
}

function clearThroughMcp(cache) {
  const request = { jsonrpc: "2.0", id: 1, method: "tools/call", params: {
    name: "engine_status", arguments: { clear_cooldown: true },
  } };
  const run = spawnSync(process.execPath, ["server.mjs"], {
    cwd: repo,
    env: { ...process.env, XDG_CACHE_HOME: cache },
    input: JSON.stringify(request) + "\n",
    encoding: "utf8",
    timeout: 5_000,
  });
  assert.equal(run.status, 0, run.error?.message || run.stderr);
  return JSON.parse(run.stdout).result;
}

async function checkClearUsesLock() {
  const { cache, file } = seedCache("clear");
  const holder = launch(node, cache, "hold", "lost");
  assert.equal(await holder.ready, true);
  const blocked = clearThroughMcp(cache);
  assert.equal(blocked.isError, true);
  assert.match(blocked.content[0].text, /cooldown state is busy/);
  assert.equal(holder.child.kill(), true);
  await holder.finished;
  const cleared = clearThroughMcp(cache);
  assert.equal(cleared.isError, undefined);
  assert.equal(JSON.parse(cleared.content[0].text).cleared, true);
  assert.deepEqual(readdirSync(dirname(file)), []);
}

try {
  checkCredentialOutcomeOrdering();
  await checkConcurrentWrites();
  await checkKilledHolder("node-holder", node, python || node);
  if (python) await checkKilledHolder("python-holder", python, node);
  await checkNormalWait("node-waiter", python || node, node);
  if (python) await checkNormalWait("python-waiter", node, python);
  await checkClearUsesLock();
  console.log(`Cooldown transactions verified for ${python ? "Node and Python" : "Node"}.`);
} finally {
  const workers = [...running];
  for (const [child] of workers) child.kill();
  await Promise.all(workers.map(([, finished]) => finished));
  const target = realpathSync(root);
  assert.equal(dirname(target), tempRoot);
  rmSync(target, { recursive: true, force: true });
}
