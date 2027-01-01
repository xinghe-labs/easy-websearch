/**
 * cooldown — failure classification + per-key cooldown pool.
 * Zero npm deps, Node >= 18.
 *
 * The v1 cooldown treated every failure the same: 2 minutes for the first,
 * 10 for repeats. That is right for a network blip and wrong for everything
 * else:
 *
 *   - a 401/403 "invalid key" never recovers; retrying burns budget every run
 *   - a 429 usually tells you exactly when to come back (Retry-After)
 *   - an anti-bot block clears in minutes, not seconds
 *   - a DNS failure is a local network problem, not an engine problem
 *
 * This module keeps one classification table and one policy, shared by both
 * runtimes, and adds a multi-key pool so one exhausted key does not disable
 * an engine when the user configured three.
 */
import crypto from "node:crypto";

export const FAILURE_KIND = {
  RATE_LIMIT: "rate_limit",
  AUTH: "auth",
  BLOCKED: "blocked",
  TIMEOUT: "timeout",
  NETWORK: "network",
  SERVER: "server",
  CONFIG: "config",
  EMPTY: "empty",
  UNKNOWN: "unknown",
};

const PATTERNS = [
  [FAILURE_KIND.AUTH, /\b401\b|\b403\b|invalid (?:api )?key|(?:api )?key (?:is )?(?:invalid|expired|missing)|unauthori[sz]ed|forbidden|authentication|bad credentials|token (?:is )?(?:invalid|expired)|密钥(?:无效|错误|不正确)|无效的?(?:api ?)?(?:key|密钥|令牌)|认证失败|未授权|无权限|令牌(?:无效|过期)|签名(?:错误|不正确)/i],
  [FAILURE_KIND.RATE_LIMIT, /\b429\b|rate[ _-]?limit|too many requests|quota|throttl|usage limit|credits? (?:exhausted|exceeded)|频率(?:超限|过高)|请求(?:过于)?频繁|超过(?:了)?(?:配额|限额|调用次数|频率)|(?:余额|额度|配额|次数)(?:不足|已用尽|用尽|超限)/i],
  [FAILURE_KIND.BLOCKED, /anti-?bot|captcha|challenge|security verification|anomaly|blocked|access denied|forbidden by|waf|cloudflare/i],
  [FAILURE_KIND.CONFIG, /not set|missing (?:env|key)|invalid (?:base )?url|unknown engine|configuration|malformed|no owner\/repo/i],
  // "aborted"/"operation was aborted" is Node's AbortSignal timeout message —
  // it is a local deadline, not an engine problem.
  [FAILURE_KIND.TIMEOUT, /\btimeout\b|timed out|ETIMEDOUT|proxy connect timeout|aborted|abortsignal/i],
  [FAILURE_KIND.NETWORK, /ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|EPIPE|socket hang up|getaddrinfo|fetch failed|network|no such host|dns|WinError 1006\d|WinError 11001/i],
  [FAILURE_KIND.SERVER, /HTTP 5\d\d|\b50[0-4]\b|internal server error|bad gateway|service unavailable/i],
];

/**
 * Number() that tolerates whatever a hand-edited cache file contains — the
 * cooldown store is JSON in the user's cache dir, and a stray string there must
 * not turn every later search into a NaN comparison.
 */
export function numOr(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Classify a failure from an Error, a message string, or an HTTP status.
 * Ordering matters: "403 rate limit" is a rate limit, not an auth problem,
 * and "429" wins over a generic "blocked" because it carries a reset hint.
 */
export function classifyFailure(errOrMessage, status, { keyless = false } = {}) {
  const kind = classifyKind(errOrMessage, status);
  // A keyless engine cannot have a credential problem: a 401/403 there is a
  // bot-wall or a geo-block. Benching it for the 6h auth window would take a
  // working engine out for the rest of the day over one bad minute.
  return keyless && kind === FAILURE_KIND.AUTH ? FAILURE_KIND.BLOCKED : kind;
}

function classifyKind(errOrMessage, status) {
  const msg = typeof errOrMessage === "string"
    ? errOrMessage
    : (errOrMessage && (errOrMessage.message || errOrMessage.error)) || "";
  status ??= errOrMessage?.status;
  if (status) {
    if (status === 429) return FAILURE_KIND.RATE_LIMIT;
    if (status === 401 || status === 403) {
      return /rate|quota|limit/i.test(msg) ? FAILURE_KIND.RATE_LIMIT : FAILURE_KIND.AUTH;
    }
    if (status >= 500) return FAILURE_KIND.SERVER;
    if (status === 404) return FAILURE_KIND.CONFIG;
  }
  // Test the specific kinds before the generic ones.
  for (const kind of [FAILURE_KIND.RATE_LIMIT, FAILURE_KIND.AUTH, FAILURE_KIND.TIMEOUT, FAILURE_KIND.NETWORK]) {
    const p = PATTERNS.find(([k]) => k === kind);
    if (p && p[1].test(msg)) return kind;
  }
  for (const [kind, re] of PATTERNS) if (re.test(msg)) return kind;
  return FAILURE_KIND.UNKNOWN;
}

/**
 * Parse a server-provided "come back at" hint, in milliseconds from now.
 * Understands Retry-After (seconds or HTTP-date), x-ratelimit-reset-* in
 * epoch seconds, epoch millis, and duration strings ("120s", "2m").
 * Returns null when the server said nothing usable.
 */
export function parseResetDelay(headers, now = Date.now()) {
  if (!headers) return null;
  const get = (name) => {
    if (typeof headers.get === "function") return headers.get(name);
    const key = Object.keys(headers).find((k) => k.toLowerCase() === name);
    return key ? headers[key] : null;
  };
  // Rounded to whole ms: the python twin returns ints, and JSON output must match.
  const clamp = (ms) => Number.isFinite(ms) ? Math.round(Math.max(0, Math.min(ms, 24 * 3600 * 1000))) : null;

  const retryAfter = get("retry-after");
  if (retryAfter != null) {
    const s = String(retryAfter).trim();
    if (/^\d+(\.\d+)?$/.test(s)) return clamp(parseFloat(s) * 1000);
    const at = Date.parse(s);
    if (Number.isFinite(at)) return clamp(at - now);
  }

  for (const name of ["x-ratelimit-reset-requests", "x-ratelimit-reset-tokens", "x-ratelimit-reset"]) {
    const raw = get(name);
    if (raw == null) continue;
    const s = String(raw).trim().toLowerCase();
    const dur = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(s);
    if (dur) {
      const n = parseFloat(dur[1]);
      if (!dur[2] && n >= 1e12) return clamp(n - now);
      // Shorter epoch timestamps are conventionally in seconds.
      if (!dur[2] && n > 1e9) return clamp(n * 1000 - now);
      const UNIT_MS = { ms: 1, s: 1000, m: 60000, h: 3600000 };
      return clamp(n * (UNIT_MS[dur[2]] || 1000));
    }
  }
  return null;
}

/**
 * Policy: how long to bench an engine after `kind` failure number `failures`.
 * A server hint always wins (clamped to a sane maximum). AUTH/CONFIG bench for
 * the rest of the day: retrying a bad key cannot succeed, and hammering it
 * trips provider abuse detection.
 */
export const COOLDOWN_POLICY = {
  [FAILURE_KIND.RATE_LIMIT]: { first: 60 * 1000, max: 30 * 60 * 1000 },
  [FAILURE_KIND.AUTH]: { first: 6 * 3600 * 1000, max: 6 * 3600 * 1000 },
  [FAILURE_KIND.BLOCKED]: { first: 5 * 60 * 1000, max: 30 * 60 * 1000 },
  [FAILURE_KIND.TIMEOUT]: { first: 2 * 60 * 1000, max: 10 * 60 * 1000 },
  [FAILURE_KIND.NETWORK]: { first: 60 * 1000, max: 5 * 60 * 1000 },
  [FAILURE_KIND.SERVER]: { first: 2 * 60 * 1000, max: 15 * 60 * 1000 },
  [FAILURE_KIND.CONFIG]: { first: 6 * 3600 * 1000, max: 6 * 3600 * 1000 },
  [FAILURE_KIND.EMPTY]: { first: 5 * 60 * 1000, max: 5 * 60 * 1000 },
  [FAILURE_KIND.UNKNOWN]: { first: 2 * 60 * 1000, max: 10 * 60 * 1000 },
};

export function cooldownMsFor(kind, failures = 1, resetMs = null) {
  const p = COOLDOWN_POLICY[kind] || COOLDOWN_POLICY[FAILURE_KIND.UNKNOWN];
  if (resetMs != null) return Math.min(Math.max(resetMs, 1000), Math.max(p.max, resetMs));
  return failures <= 1 ? p.first : p.max;
}

/**
 * Split a multi-key env var into a list. Accepts commas, semicolons,
 * newlines and " | " separators, trims, dedupes, drops placeholders.
 */
export function parseKeyList(raw) {
  if (!raw) return [];
  const out = [];
  for (const part of String(raw).split(/[,;\s|]+/)) {
    const k = part.trim();
    if (!k || /^(none|null|undefined|changeme|your[_-]?key)$/i.test(k)) continue;
    if (!out.includes(k)) out.push(k);
  }
  return out;
}

/**
 * Resolve the keys for one engine: EASY_WEB_SEARCH_<NAME>_KEYS (plural) first,
 * then the engine's own env var with pool syntax, then single-key form.
 * Returns [] when none are configured.
 */
export function resolveKeys(name, keyEnv, env = process.env) {
  const upper = String(name).toUpperCase().replace(/[^A-Z0-9]+/g, "_");
  const poolVar = `EASY_WEB_SEARCH_${upper}_KEYS`;
  const named = parseKeyList(env[poolVar]);
  return named.length ? named : parseKeyList(env[keyEnv]);
}

export const keyId = (key) => crypto.createHash("sha256").update(String(key)).digest("hex").slice(0, 12);

export function engineCredential(ctx, name) {
  return ctx.env?.[name] ?? process.env[name];
}

/**
 * Per-key cooldown store. Keys are hashed before persisting — a cooldown file
 * that sits in ~/.cache must never contain live credentials.
 */
export class KeyPool {
  /**
   * @param {{state?: object, now?: () => number, persist?: (state:object)=>void}} [opts]
   */
  constructor({ state = {}, now = () => Date.now(), persist = null } = {}) {
    this.state = state && typeof state === "object" && !Array.isArray(state) ? state : {};
    this.now = now;
    this.persist = persist;
    this.dirty = false;
  }

  entry(key) { return this.state[keyId(key)] || null; }

  isCooling(key) {
    const e = this.entry(key);
    return !!e && numOr(e.until) > this.now();
  }

  remainingMs(key) {
    const e = this.entry(key);
    return e ? Math.max(0, numOr(e.until) - this.now()) : 0;
  }

  /** Record a failure for one key and return the bench duration used. */
  fail(key, kind, options = {}) {
    return this.recordFailure(keyId(key), kind, options);
  }

  recordFailure(id, kind, { resetMs = null, reason = "", at = this.now() } = {}) {
    const previous = this.state[id];
    if (previous?.until === 0 && numOr(previous.updated_at) >= at) return 0;
    const failures = numOr(previous?.failures) + 1;
    const ms = cooldownMsFor(kind, failures, resetMs);
    const until = at + ms;
    const record = numOr(previous?.until) > until
      ? previous
      : { until, kind, reason: String(reason).slice(0, 160) };
    this.state[id] = { ...record, failures, updated_at: Math.max(at, numOr(previous?.updated_at)) };
    this.dirty = true;
    return ms;
  }

  succeed(key) {
    this.clearFailure(keyId(key));
  }

  clearFailure(id, at = this.now()) {
    const entry = this.state[id];
    if (!entry || numOr(entry.updated_at) <= at) {
      // Retain the success timestamp so a delayed older failure cannot
      // recreate a cooldown after another process has cleared it.
      this.state[id] = { until: 0, updated_at: at };
      this.dirty = true;
    }
  }

  applyOutcome({ id, kind, at, reason, resetMs }) {
    if (kind) this.recordFailure(id, kind, { at, reason, resetMs });
    else this.clearFailure(id, at);
  }

  /** First key not in cooldown, or the one that recovers soonest. */
  pick(keys) {
    const available = keys.filter((k) => !this.isCooling(k));
    if (available.length) return available[0];
    if (!keys.length) return null;
    return [...keys].sort((a, b) => this.remainingMs(a) - this.remainingMs(b))[0];
  }

  /** Persist only when something changed; persistence errors never fail a run. */
  flush() {
    if (!this.dirty || !this.persist) return;
    try { this.persist(this.state); this.dirty = false; } catch { /* best effort */ }
  }
}

/**
 * Call `fn(key)` trying each pool key at most once. Non-retryable failures
 * (auth/config) stop immediately: another key may still work, but the same
 * key never will. Returns `{ok, value, keyIndex, error, kind, tried}` so the
 * caller can report exactly what happened.
 */
export async function withKeyRetry(keys, fn, { pool = null, onFailure = null } = {}) {
  const tried = [];
  let lastError = null;
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (pool && pool.isCooling(key)) { tried.push({ keyIndex: i, skipped: "cooldown" }); continue; }
    try {
      const value = await fn(key, i);
      if (pool) { pool.succeed(key); pool.flush(); }
      return { ok: true, value, keyIndex: i, tried };
    } catch (err) {
      const kind = classifyFailure(err);
      const resetMs = err && err.resetMs != null ? err.resetMs : null;
      lastError = err;
      tried.push({ keyIndex: i, kind, error: err && err.message });
      if (pool) pool.fail(key, kind, { resetMs, reason: err && err.message });
      if (onFailure) onFailure(err, kind, i);
      // Another key only helps when the failure is about the key itself
      // (dead credential, exhausted quota). A timeout, an anti-bot block or a
      // 5xx would fail identically with the next key, so stop there.
      const keyRelated = kind === FAILURE_KIND.AUTH || kind === FAILURE_KIND.RATE_LIMIT;
      if (!keyRelated) break;
    }
  }
  if (pool) pool.flush();
  return { ok: false, value: null, keyIndex: -1, error: lastError, kind: lastError ? classifyFailure(lastError) : FAILURE_KIND.UNKNOWN, tried };
}

/** Human-readable one-liner for status rows. */
export function describeKind(kind) {
  return {
    [FAILURE_KIND.RATE_LIMIT]: "rate limited",
    [FAILURE_KIND.AUTH]: "bad or missing credentials",
    [FAILURE_KIND.BLOCKED]: "anti-bot block",
    [FAILURE_KIND.TIMEOUT]: "timeout",
    [FAILURE_KIND.NETWORK]: "network unreachable",
    [FAILURE_KIND.SERVER]: "server error",
    [FAILURE_KIND.CONFIG]: "configuration problem",
    [FAILURE_KIND.EMPTY]: "no results",
    [FAILURE_KIND.UNKNOWN]: "unknown failure",
  }[kind] || "unknown failure";
}
