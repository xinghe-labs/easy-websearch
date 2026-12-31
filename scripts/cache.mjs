/**
 * cache — tiny on-disk cache for fetched page text.
 * Zero npm dependencies. Node >= 18.
 *
 * Research runs fetch the same URLs over and over: a follow-up question on the
 * same topic re-downloads every page, which is slow, rate-limit bait, and
 * pointless when the page has not changed in the last hour. Entries are
 * one-JSON-file-per-key with a TTL and a cheap size cap; a corrupt or missing
 * entry is a miss, never an error.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

const DEFAULT_TTL_MS = 6 * 60 * 60 * 1000; // 6h: fresh enough, cheap enough
const MAX_ENTRIES = 300;

export function cacheDir() {
  let base = process.env.XDG_CACHE_HOME;
  if (!base) {
    try {
      const home = os.homedir();
      base = home ? path.join(home, ".cache") : path.join(os.tmpdir(), "easy-websearch-cache");
    } catch {
      base = path.join(os.tmpdir(), "easy-websearch-cache");
    }
  }
  return path.join(base, "easy-websearch", "pages");
}

/** Read-only mode disables every persistent cache write and read. */
export function readOnly() {
  return process.env.EASY_WEB_SEARCH_READ_ONLY === "1";
}

/** Cache is off in read-only mode or when EASY_WEB_SEARCH_NO_CACHE=1. */
export function cacheEnabled() {
  return !readOnly() && process.env.EASY_WEB_SEARCH_NO_CACHE !== "1";
}

function keyPath(key) {
  // sha256 keeps the filename identical to the Python twin's, so both
  // runtimes can share one cache directory.
  const hash = crypto.createHash("sha256").update(String(key)).digest("hex").slice(0, 20);
  return path.join(cacheDir(), `${hash}.json`);
}

/** Return the cached value for `key`, or null on miss/expiry/corruption. */
export function cacheGet(key, now = Date.now()) {
  if (!cacheEnabled()) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(keyPath(key), "utf8"));
    if (!raw || raw.key !== String(key)) return null;
    if (typeof raw.expires !== "number" || raw.expires <= now) return null;
    return raw.value ?? null;
  } catch {
    return null;
  }
}

/** Store `value` under `key`. IO failures are silent: cache is an optimization. */
export function cacheSet(key, value, ttlMs = DEFAULT_TTL_MS, now = Date.now()) {
  if (!cacheEnabled()) return false;
  try {
    const dir = cacheDir();
    fs.mkdirSync(dir, { recursive: true });
    const entry = { key: String(key), expires: now + ttlMs, value };
    fs.writeFileSync(keyPath(key), JSON.stringify(entry));
    prune(dir, now);
    return true;
  } catch {
    return false;
  }
}

/**
 * Drop expired entries and, if still over MAX_ENTRIES, the oldest ones.
 * Runs on every write but stats only the directory listing — cheap enough for
 * a few hundred files, and it keeps the cache from growing without bound.
 */
function prune(dir, now) {
  let names;
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith(".json")); } catch { return; }
  if (names.length <= MAX_ENTRIES) return;
  const stamped = [];
  for (const n of names) {
    const full = path.join(dir, n);
    try {
      const st = fs.statSync(full);
      const raw = JSON.parse(fs.readFileSync(full, "utf8"));
      if (typeof raw.expires === "number" && raw.expires <= now) { fs.unlinkSync(full); continue; }
      stamped.push({ full, mtime: st.mtimeMs });
    } catch {
      try { fs.unlinkSync(full); } catch { /* ignore */ }
    }
  }
  if (stamped.length <= MAX_ENTRIES) return;
  stamped.sort((a, b) => a.mtime - b.mtime);
  for (const s of stamped.slice(0, stamped.length - MAX_ENTRIES)) {
    try { fs.unlinkSync(s.full); } catch { /* ignore */ }
  }
}
