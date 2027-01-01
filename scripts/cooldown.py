"""cooldown — failure classification + per-key cooldown pool.

Zero dependencies, Python >= 3.9. Mirrors scripts/cooldown.mjs.

The v1 cooldown treated every failure the same: 2 minutes for the first, 10 for
repeats. That is right for a network blip and wrong for everything else:

  - a 401/403 "invalid key" never recovers; retrying burns budget every run
  - a 429 usually tells you exactly when to come back (Retry-After)
  - an anti-bot block clears in minutes, not seconds
  - a DNS failure is a local network problem, not an engine problem

This module keeps one classification table and one policy, shared by both
runtimes, and adds a multi-key pool so one exhausted key does not disable an
engine when the user configured three.
"""
from __future__ import annotations

import hashlib
import math
import os
import re
from http.client import IncompleteRead

RATE_LIMIT = "rate_limit"
AUTH = "auth"
BLOCKED = "blocked"
TIMEOUT = "timeout"
NETWORK = "network"
SERVER = "server"
CONFIG = "config"
EMPTY = "empty"
UNKNOWN = "unknown"

ALL_KINDS = (RATE_LIMIT, AUTH, BLOCKED, CONFIG, TIMEOUT, NETWORK, SERVER, EMPTY, UNKNOWN)

_PATTERNS = {
    AUTH: re.compile(
        r"\b401\b|\b403\b|invalid (?:api )?key|(?:api )?key (?:is )?(?:invalid|expired|missing)"
        r"|unauthori[sz]ed|forbidden|authentication"
        r"|bad credentials|token (?:is )?(?:invalid|expired)"
        r"|密钥(?:无效|错误|不正确)|无效的?(?:api ?)?(?:key|密钥|令牌)|认证失败|未授权|无权限"
        r"|令牌(?:无效|过期)|签名(?:错误|不正确)", re.I),
    RATE_LIMIT: re.compile(
        r"\b429\b|rate[ _-]?limit|too many requests|quota|throttl|usage limit"
        r"|credits? (?:exhausted|exceeded)|频率(?:超限|过高)|请求(?:过于)?频繁"
        r"|超过(?:了)?(?:配额|限额|调用次数|频率)|(?:余额|额度|配额|次数)(?:不足|已用尽|用尽|超限)", re.I),
    BLOCKED: re.compile(
        r"anti-?bot|captcha|challenge|security verification|anomaly|blocked"
        r"|access denied|forbidden by|waf|cloudflare", re.I),
    CONFIG: re.compile(
        r"not set|missing (?:env|key)|invalid (?:base )?url|unknown engine"
        r"|configuration|malformed|no owner/repo", re.I),
    TIMEOUT: re.compile(
        r"\btimeout\b|timed out|ETIMEDOUT|proxy connect timeout|aborted"
        r"|abortsignal|socket\.timeout", re.I),
    NETWORK: re.compile(
        r"ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH"
        r"|EPIPE|socket hang up|getaddrinfo|fetch failed|network|no such host|dns"
        r"|WinError 1006\d|WinError 11001", re.I),
    SERVER: re.compile(
        r"HTTP 5\d\d|\b50[0-4]\b|internal server error|bad gateway|service unavailable", re.I),
}


class EngineFailure(RuntimeError):
    """Engine error carrying the metadata the cooldown table needs.

    Engines raise whatever their transport raised; the search loop wraps it so
    `attempts` and `reset_ms` are declared attributes instead of ad-hoc ones, and
    the original error stays reachable as `cause` for classification.
    """

    attempts: int
    reset_ms: int | None
    status: int | None
    cause: BaseException | None

    def __init__(self, message, *, cause=None, attempts=1, reset_ms=None, status=None):
        super().__init__(message)
        self.cause = cause
        self.attempts = attempts
        self.reset_ms = reset_ms if reset_ms is not None else getattr(cause, "reset_ms", None)
        self.status = status if status is not None else getattr(cause, "status", None)


def classify_failure(err_or_message, status=None, keyless=False):
    """Classify a failure from an exception, a message string, or a status.

    `keyless` downgrades auth to blocked: a keyless engine cannot have a
    credential problem, so a 401/403 there is a bot-wall or a geo-block, and
    benching it for the 6h auth window would take a working engine out for the
    rest of the day over one bad minute.
    """
    kind = _classify_kind(err_or_message, status)
    return BLOCKED if keyless and kind == AUTH else kind


def _classify_kind(err_or_message, status=None):
    """Ordering matters: "403 rate limit" is a rate limit, not an auth problem,
    and "429" wins over a generic "blocked" because it carries a reset hint."""
    msg = err_or_message if isinstance(err_or_message, str) else str(err_or_message or "")
    if status is None:
        status = getattr(err_or_message, "status", None)
    if isinstance(status, int):
        if status == 429:
            return RATE_LIMIT
        if status in (401, 403):
            return RATE_LIMIT if re.search(r"rate|quota|limit", msg, re.I) else AUTH
        if status >= 500:
            return SERVER
        if status == 404:
            return CONFIG
    cause = err_or_message.cause if isinstance(err_or_message, EngineFailure) else err_or_message
    if isinstance(cause, IncompleteRead):
        return NETWORK
    # Specific kinds before the generic ones.
    for kind in (RATE_LIMIT, AUTH, TIMEOUT, NETWORK):
        if _PATTERNS[kind].search(msg):
            return kind
    for kind in (BLOCKED, CONFIG, SERVER):
        if _PATTERNS[kind].search(msg):
            return kind
    return UNKNOWN


_DURATION = re.compile(r"^(\d+(?:\.\d+)?)(ms|s|m|h)?$")
_UNIT_MS = {"ms": 1, "s": 1000, "m": 60000, "h": 3600000}


def _header_get(headers, name):
    if not headers:
        return None
    if hasattr(headers, "get"):
        value = headers.get(name)
        if value is None:  # email.message.Message is case-insensitive already
            value = headers.get(name.title())
        return value
    for key, value in headers.items():
        if key.lower() == name:
            return value
    return None


def parse_reset_delay(headers, now_ms=None):
    """Parse a server-provided "come back at" hint, in ms from now.

    Understands Retry-After (seconds or HTTP-date), x-ratelimit-reset-* in
    epoch seconds / millis, and duration strings ("120s", "2m"). Returns None
    when the server said nothing usable.
    """
    import time
    from datetime import timezone
    from email.utils import parsedate_to_datetime
    now_ms = now_ms if now_ms is not None else int(time.time() * 1000)

    def clamp(ms):
        if ms is None:
            return None
        try:
            ms = float(ms)
        except (TypeError, ValueError):
            return None
        if not math.isfinite(ms):
            return None
        # Whole ms: the node twin rounds too, and JSON output must match.
        return int(max(0, min(ms, 24 * 3600 * 1000)) + 0.5)

    raw = _header_get(headers, "retry-after")
    if raw is not None:
        s = str(raw).strip()
        if re.fullmatch(r"\d+(\.\d+)?", s):
            return clamp(float(s) * 1000)
        try:
            at = parsedate_to_datetime(s)
            if at is not None:
                if at.tzinfo is None:
                    at = at.replace(tzinfo=timezone.utc)
                return clamp(at.timestamp() * 1000 - now_ms)
        except (TypeError, ValueError, OverflowError, OSError):
            pass

    for name in ("x-ratelimit-reset-requests", "x-ratelimit-reset-tokens", "x-ratelimit-reset"):
        raw = _header_get(headers, name)
        if raw is None:
            continue
        s = str(raw).strip().lower()
        m = _DURATION.match(s)
        if not m:
            continue
        n = float(m.group(1))
        unit = m.group(2)
        if not unit and n >= 1e12:
            return clamp(n - now_ms)
        # Shorter epoch timestamps are conventionally in seconds.
        if not unit and n > 1e9:
            return clamp(n * 1000 - now_ms)
        return clamp(n * _UNIT_MS.get(unit or "s", 1000))
    return None


# Policy: how long to bench an engine after `kind` failure number `failures`.
# A server hint always wins (clamped to a sane maximum). AUTH/CONFIG bench for
# six hours: retrying a bad key cannot succeed, and hammering it trips provider
# abuse detection.
COOLDOWN_POLICY = {
    RATE_LIMIT: (60 * 1000, 30 * 60 * 1000),
    AUTH: (6 * 3600 * 1000, 6 * 3600 * 1000),
    BLOCKED: (5 * 60 * 1000, 30 * 60 * 1000),
    TIMEOUT: (2 * 60 * 1000, 10 * 60 * 1000),
    NETWORK: (60 * 1000, 5 * 60 * 1000),
    SERVER: (2 * 60 * 1000, 15 * 60 * 1000),
    CONFIG: (6 * 3600 * 1000, 6 * 3600 * 1000),
    EMPTY: (5 * 60 * 1000, 5 * 60 * 1000),
    UNKNOWN: (2 * 60 * 1000, 10 * 60 * 1000),
}


def cooldown_ms_for(kind, failures=1, reset_ms=None):
    first, cap = COOLDOWN_POLICY.get(kind, COOLDOWN_POLICY[UNKNOWN])
    if reset_ms is not None:
        return min(max(reset_ms, 1000), max(cap, reset_ms))
    return first if failures <= 1 else cap


_PLACEHOLDER = re.compile(r"^(none|null|undefined|changeme|your[_-]?key)$", re.I)


def as_int(value, default=0):
    """int() that tolerates whatever a hand-edited cache file contains.

    The cooldown store is a JSON file in the user's cache directory: a stray
    string there must not turn every later search into a TypeError.
    """
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def parse_key_list(raw):
    """Split a multi-key env var into a list (commas/semicolons/newlines/pipes)."""
    if not raw:
        return []
    out = []
    for part in re.split(r"[,;\s|]+", str(raw)):
        key = part.strip()
        if not key or _PLACEHOLDER.match(key):
            continue
        if key not in out:
            out.append(key)
    return out


def pool_env_name(name):
    """EASY_WEB_SEARCH_<ENGINE>_KEYS — the plural form that holds a pool."""
    upper = re.sub(r"[^A-Z0-9]+", "_", str(name).upper())
    return f"EASY_WEB_SEARCH_{upper}_KEYS"


def resolve_keys(name, key_env, env=None):
    """Resolve a named credential pool, then the provider's own variable."""
    if env is None:
        env = os.environ
    return parse_key_list(env.get(pool_env_name(name))) or parse_key_list(env.get(key_env))


def _key_id(key):
    return hashlib.sha256(str(key).encode("utf-8", "replace")).hexdigest()[:12]


class KeyPool:
    """Per-key cooldown store. Keys are hashed before persisting — a cooldown
    file that sits in ~/.cache must never contain live credentials."""

    def __init__(self, state=None, now=None, persist=None):
        import time
        self.state = state if isinstance(state, dict) else {}
        self._now = now or (lambda: int(time.time() * 1000))
        self._persist = persist
        self.dirty = False

    def entry(self, key):
        return self.state.get(_key_id(key))

    def is_cooling(self, key):
        entry = self.entry(key) or {}
        return as_int(entry.get("until")) > self._now()

    def remaining_ms(self, key):
        entry = self.entry(key) or {}
        return max(0, as_int(entry.get("until")) - self._now())

    def fail(self, key, kind, reset_ms=None, reason=""):
        return self.record_failure(_key_id(key), kind, reset_ms, reason)

    def record_failure(self, kid, kind, reset_ms=None, reason="", at=None):
        at = self._now() if at is None else at
        previous = self.state.get(kid) or {}
        if previous.get("until") == 0 and as_int(previous.get("updated_at")) >= at:
            return 0
        failures = as_int(previous.get("failures")) + 1
        ms = cooldown_ms_for(kind, failures, reset_ms)
        until = at + ms
        record = previous if as_int(previous.get("until")) > until else {
            "until": until, "kind": kind, "reason": str(reason)[:160],
        }
        self.state[kid] = {**record, "failures": failures, "updated_at": max(at, as_int(previous.get("updated_at")))}
        self.dirty = True
        return ms

    def succeed(self, key):
        self.clear_failure(_key_id(key))

    def clear_failure(self, kid, at=None):
        at = self._now() if at is None else at
        entry = self.state.get(kid)
        if not entry or as_int(entry.get("updated_at")) <= at:
            # Persist the success timestamp so delayed older writes cannot
            # recreate a cooldown cleared by another process.
            self.state[kid] = {"until": 0, "updated_at": at}
            self.dirty = True

    def apply_outcome(self, outcome):
        if outcome.get("kind"):
            self.record_failure(outcome["id"], outcome["kind"], outcome.get("reset_ms"),
                                outcome.get("reason", ""), outcome["at"])
        else:
            self.clear_failure(outcome["id"], outcome["at"])

    def pick(self, keys):
        """First key not in cooldown, else the one that recovers soonest."""
        available = [k for k in keys if not self.is_cooling(k)]
        if available:
            return available[0]
        if not keys:
            return None
        return sorted(keys, key=self.remaining_ms)[0]

    def flush(self):
        """Persist only when something changed; errors never fail a run."""
        if not self.dirty or not self._persist:
            return
        try:
            self._persist(self.state)
        except Exception:  # noqa: BLE001 - cooldown persistence is an optimization
            return
        self.dirty = False


def with_key_retry(keys, fn, pool=None, on_failure=None):
    """Call fn(key) trying each pool key at most once.

    Another key only helps when the failure is about the key itself (dead
    credential, exhausted quota). A timeout, an anti-bot block or a 5xx would
    fail identically with the next key, so stop there.
    """
    tried = []
    last_error = None
    for i, key in enumerate(keys):
        if pool is not None and pool.is_cooling(key):
            tried.append({"key_index": i, "skipped": "cooldown"})
            continue
        try:
            value = fn(key, i)
            if pool is not None:
                pool.succeed(key)
                pool.flush()
            return {"ok": True, "value": value, "key_index": i, "error": None, "tried": tried}
        except Exception as e:  # noqa: BLE001 - engine errors are arbitrary
            kind = classify_failure(e)
            reset_ms = getattr(e, "reset_ms", None)
            last_error = e
            tried.append({"key_index": i, "kind": kind, "error": str(e)})
            if pool is not None:
                pool.fail(key, kind, reset_ms, str(e))
            if on_failure:
                on_failure(e, kind, i)
            if kind not in (AUTH, RATE_LIMIT):
                break
    if pool is not None:
        pool.flush()
    return {
        "ok": False, "value": None, "key_index": -1, "error": last_error,
        "kind": classify_failure(last_error) if last_error else UNKNOWN, "tried": tried,
    }


_DESCRIPTIONS = {
    RATE_LIMIT: "rate limited",
    AUTH: "bad or missing credentials",
    BLOCKED: "anti-bot block",
    TIMEOUT: "timeout",
    NETWORK: "network unreachable",
    SERVER: "server error",
    CONFIG: "configuration problem",
    EMPTY: "no results",
    UNKNOWN: "unknown failure",
}


def describe_kind(kind):
    return _DESCRIPTIONS.get(kind, "unknown failure")
