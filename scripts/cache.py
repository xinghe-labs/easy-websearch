"""cache — tiny on-disk cache for fetched page text.

Zero dependencies, Python >= 3.9. Mirrors scripts/cache.mjs.

Research runs fetch the same URLs over and over: a follow-up question on the
same topic re-downloads every page, which is slow, rate-limit bait, and
pointless when the page has not changed in the last hour. Entries are
one-JSON-file-per-key with a TTL and a cheap size cap; a corrupt or missing
entry is a miss, never an error.
"""
import hashlib
import json
import os
import tempfile
import time

DEFAULT_TTL_MS = 6 * 60 * 60 * 1000  # 6h: fresh enough, cheap enough
MAX_ENTRIES = 300


def cache_dir():
    base = os.environ.get("XDG_CACHE_HOME")
    if not base:
        home = os.path.expanduser("~")
        base = os.path.join(home, ".cache") if home and home != "~" else os.path.join(tempfile.gettempdir(), "easy-websearch-cache")
    return os.path.join(base, "easy-websearch", "pages")


def read_only():
    """Read-only mode disables every persistent cache write and read."""
    return os.environ.get("EASY_WEB_SEARCH_READ_ONLY") == "1"


def cache_enabled():
    """Cache is off in read-only mode or when EASY_WEB_SEARCH_NO_CACHE=1."""
    return not read_only() and os.environ.get("EASY_WEB_SEARCH_NO_CACHE") != "1"


def _key_path(key):
    # sha256 (not sha1) so the same URL hashes identically in both runtimes and
    # the two implementations can share one cache directory.
    digest = hashlib.sha256(str(key).encode("utf-8", "replace")).hexdigest()[:20]
    return os.path.join(cache_dir(), f"{digest}.json")


def cache_get(key, now_ms=None):
    """Return the cached value for `key`, or None on miss/expiry/corruption."""
    if not cache_enabled():
        return None
    now_ms = now_ms if now_ms is not None else int(time.time() * 1000)
    try:
        with open(_key_path(key), encoding="utf-8") as f:
            raw = json.load(f)
    except (OSError, ValueError):
        return None
    if not isinstance(raw, dict) or raw.get("key") != str(key):
        return None
    expires = raw.get("expires")
    if not isinstance(expires, (int, float)) or expires <= now_ms:
        return None
    return raw.get("value")


def cache_set(key, value, ttl_ms=DEFAULT_TTL_MS, now_ms=None):
    """Store `value` under `key`. IO failures are silent: cache is a hint."""
    if not cache_enabled():
        return False
    now_ms = now_ms if now_ms is not None else int(time.time() * 1000)
    directory = cache_dir()
    try:
        os.makedirs(directory, exist_ok=True)
        entry = {"key": str(key), "expires": now_ms + ttl_ms, "value": value}
        # Write-then-rename: a reader must never see a half-written entry.
        fd, tmp = tempfile.mkstemp(dir=directory, suffix=".tmp")
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                json.dump(entry, f, ensure_ascii=False)
            os.replace(tmp, _key_path(key))
        except OSError:
            try:
                os.unlink(tmp)
            except OSError:
                return False
            return False
        _prune(directory, now_ms)
        return True
    except OSError:
        return False


def _prune(directory, now_ms):
    """Drop expired entries and, if still over MAX_ENTRIES, the oldest ones."""
    try:
        names = [n for n in os.listdir(directory) if n.endswith(".json")]
    except OSError:
        return
    if len(names) <= MAX_ENTRIES:
        return
    stamped = []
    for name in names:
        full = os.path.join(directory, name)
        try:
            with open(full, encoding="utf-8") as f:
                raw = json.load(f)
            expires = raw.get("expires") if isinstance(raw, dict) else None
            if isinstance(expires, (int, float)) and expires <= now_ms:
                os.unlink(full)
                continue
            stamped.append((os.path.getmtime(full), full))
        except (OSError, ValueError):
            try:
                os.unlink(full)
            except OSError:
                continue
    if len(stamped) <= MAX_ENTRIES:
        return
    stamped.sort()
    for _, full in stamped[:len(stamped) - MAX_ENTRIES]:
        try:
            os.unlink(full)
        except OSError:
            continue
