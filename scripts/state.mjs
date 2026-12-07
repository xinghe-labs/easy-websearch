/**
 * Persistent per-engine state: cooldowns and multi-key pools. Kept apart from
 * the pipeline so `doctor`, `research` and the MCP server can ask "is this
 * engine benched?" without importing the search flow.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import{  parseKeyList } from "./cooldown.mjs";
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
function loadCooldowns() {
  try {
    const state = JSON.parse(fs.readFileSync(cooldownPath(), "utf8").replace(/^\uFEFF/, ""));
    return state && typeof state === "object" ? state : {};
  } catch { return {}; }
}
let _benchCache = null;
function engineBenched(name) {
  if (!_benchCache) _benchCache = loadCooldowns();
  const cd = _benchCache[name];
  return Boolean(cd && cd.until && cd.until > Date.now());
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
function saveCooldowns(state) {
  try {
    fs.mkdirSync(path.dirname(cooldownPath()), { recursive: true });
    fs.writeFileSync(cooldownPath(), JSON.stringify(state));
  } catch { /* cooldown is an optimization — never fail the search over its bookkeeping */ }
}
export {
  cooldownPath, loadCooldowns, engineBenched, installKeyPools, KEY_POOLS, saveCooldowns,
};
