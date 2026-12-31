/**
 * Persistent per-engine state: cooldowns and multi-key pools. Kept apart from
 * the pipeline so `doctor`, `research` and the MCP server can ask "is this
 * engine benched?" without importing the search flow.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { parseKeyList, resolveKeys, FAILURE_KIND } from "./cooldown.mjs";
import{  ENGINES } from "./engines/registry.mjs";

function cacheBase() {
  if (process.env.XDG_CACHE_HOME) return process.env.XDG_CACHE_HOME;
  try {
    const home = os.homedir();
    if (home) return path.join(home, ".cache");
  } catch { /* minimal container with no HOME */ }
  return path.join(os.tmpdir(), "easy-websearch-cache");
}
function cooldownPath() {
  return path.join(cacheBase(), "easy-websearch", "cooldowns.json");
}
function readOnly() {
  return process.env.EASY_WEB_SEARCH_READ_ONLY === "1";
}
function loadCooldowns(file = cooldownPath()) {
  try {
    const state = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
    return state && typeof state === "object" && !Array.isArray(state) ? state : {};
  } catch { return {}; }
}
let _benchCache = null;
function engineCooldownApplies(name, entry) {
  const e = ENGINES[name];
  const credentialFailure = entry?.kind === FAILURE_KIND.AUTH || entry?.kind === FAILURE_KIND.RATE_LIMIT;
  // Credential failures are tracked per key. A saved engine-wide bench must
  // not hide untried credentials or keys added since that failure.
  return !(credentialFailure && e?.key && e.setup !== "instance" && resolveKeys(name, e.key).length);
}
function engineBenched(name) {
  if (!_benchCache) _benchCache = loadCooldowns();
  const cd = _benchCache[name];
  return Boolean(cd && cd.until && cd.until > Date.now() && engineCooldownApplies(name, cd));
}
const KEY_POOLS = new Map();
function installKeyPools() {
  if (KEY_POOLS.size) return;
  for (const [name, e] of Object.entries(ENGINES)) {
    if (typeof e !== "object" || !e.key) continue;
    const explicit = process.env[`EASY_WEB_SEARCH_${name.toUpperCase()}_KEYS`];
    const keys = parseKeyList(explicit || process.env[e.key] || "");
    if (keys.length > 1) {
      KEY_POOLS.set(e.key, { keys });
      // Leave a single usable value behind: engines pass process.env[e.key]
      // verbatim as a header, so "k1,k2" would be sent as one bogus token.
      // Also covers the case where only the _KEYS var was set.
      process.env[e.key] = keys[0];
    }
  }
}
const LOCK_WAIT_MS = 1_000;
const FAST_LOCK_WAIT_MS = 125;
const LOCK_POLL_MS = 10;
const LOCK_SLEEP = new Int32Array(new SharedArrayBuffer(4));
const LOCK_HOST = createHash("sha256")
  .update(`${process.platform}:${os.hostname().toLowerCase()}`).digest("hex").slice(0, 16);
const LOCK_OWNER = new RegExp(`^${LOCK_HOST}-([1-9][0-9]{0,9})-[0-9a-f-]{36}\\.owner$`);
const LOCK_COLLISION = new Set(["EEXIST", "ENOTEMPTY", "EACCES", "EPERM", "EBUSY"]);
const SHARING_VIOLATION = new Set(["EACCES", "EPERM", "EBUSY"]);

function waitForLock(deadline) {
  const remaining = deadline - performance.now();
  if (remaining <= 0) return false;
  Atomics.wait(LOCK_SLEEP, 0, 0, Math.min(remaining, LOCK_POLL_MS));
  return true;
}

function discardLock(directory, owner) {
  if (owner) {
    for (const name of [`${owner}.tmp`, owner]) {
      try { fs.unlinkSync(path.join(directory, name)); } catch { /* already gone */ }
    }
  }
  try { fs.rmdirSync(directory); } catch { /* a new owner may hold it now */ }
}

function discardDeadLock(directory) {
  let entries;
  try { entries = fs.readdirSync(directory); } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  if (entries.length === 0) {
    discardLock(directory);
    return;
  }
  for (const owner of entries) {
    const pid = LOCK_OWNER.exec(owner)?.[1];
    if (!pid) continue;
    try { process.kill(Number(pid), 0); } catch (error) {
      if (error.code === "ESRCH") discardLock(directory, owner);
    }
    return;
  }
}

function withCooldownLock(file, operation, waitMs = LOCK_WAIT_MS) {
  const lock = `${file}.lock`;
  const owner = `${LOCK_HOST}-${process.pid}-${randomUUID()}.owner`;
  const candidate = path.join(path.dirname(file), `.${owner}`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.mkdirSync(candidate);
  let directory = candidate;
  try {
    // Publish a nonempty directory so contenders cannot replace it. A unique
    // owner marker lets a reaper remove only the files of a dead holder.
    fs.writeFileSync(path.join(candidate, owner), "", { flag: "wx" });
    const deadline = performance.now() + waitMs;
    while (true) {
      try {
        fs.renameSync(candidate, lock);
        directory = lock;
        break;
      } catch (error) {
        if (!LOCK_COLLISION.has(error.code)) throw error;
        discardDeadLock(lock);
        if (!waitForLock(deadline)) throw new Error("cooldown state is busy");
      }
    }
    return operation(path.join(lock, `${owner}.tmp`), deadline);
  } finally {
    discardLock(directory, owner);
  }
}

function replaceCooldowns(temp, file, deadline) {
  while (true) {
    try {
      fs.renameSync(temp, file);
      return;
    } catch (error) {
      if (process.platform !== "win32" || !SHARING_VIOLATION.has(error.code) || !waitForLock(deadline)) throw error;
    }
  }
}

/** Apply a synchronous mutation to the latest ledger. Return true to persist it. */
function updateCooldowns(update, { fast = false } = {}) {
  if (readOnly()) return false;
  const file = cooldownPath();
  try {
    return withCooldownLock(file, (temp, deadline) => {
      const state = loadCooldowns(file);
      if (!update(state)) return false;
      fs.writeFileSync(temp, JSON.stringify(state), { flag: "wx", mode: 0o600 });
      replaceCooldowns(temp, file, deadline);
      _benchCache = null;
      return true;
    }, fast ? FAST_LOCK_WAIT_MS : LOCK_WAIT_MS);
  } catch {
    return false; // Cooldown bookkeeping is best-effort.
  }
}

function clearCooldowns() {
  if (readOnly()) return false;
  const file = cooldownPath();
  return withCooldownLock(file, () => {
    try { fs.unlinkSync(file); } catch (error) {
      if (error.code === "ENOENT") return false;
      throw error;
    }
    _benchCache = null;
    return true;
  });
}
export {
  cooldownPath, loadCooldowns, engineBenched, engineCooldownApplies, installKeyPools, KEY_POOLS, updateCooldowns, clearCooldowns,
};
