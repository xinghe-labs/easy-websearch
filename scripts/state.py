"""Per-process state: multi-key pools and the cooldown ledger.

Mirrors scripts/state.mjs. Cooldown IO is an optimization: every failure here
degrades silently to "no cooldown" instead of failing a search.
"""
from __future__ import annotations

import json
import os
import tempfile
import time

import cooldown as cd
from engines.registry import ENGINES

# ---------------------------------------------------- multi-key pools ----
# A keyed engine reads its credential from ctx["env"], so a pool is installed
# there: EASY_WEB_SEARCH_<ENGINE>_KEYS="k1,k2,k3" (or the key's own variable
# holding several values) becomes a rotation list. One exhausted key then no
# longer disables the engine for everyone.
KEY_POOLS = {}  # env var name -> [key, ...]


def build_key_pools(env):
    """Resolve multi-key pools once per run (see cooldown.parse_key_list)."""
    pools = {}
    for name, (_fn, key_env, _flags) in ENGINES.items():
        if not key_env:
            continue
        raw = env.get(cd.pool_env_name(name)) or env.get(key_env) or ""
        keys = cd.parse_key_list(raw)
        if len(keys) > 1:
            pools[key_env] = keys
    return pools


# ------------------------------------------------------- cooldown ----
# Engines that just failed get a cooldown: default runs skip them (they
# would likely fail again and burn the request budget). Explicit --engine
# and --no-cooldown bypass the skip. State persists across invocations in
# the user's cache dir; IO failures degrade silently to no cooldown.
COOLDOWN_MS_FIRST = 2 * 60 * 1000  # transient network blips recover fast
COOLDOWN_MS_MAX = 10 * 60 * 1000   # repeat offenders stay longer


def _cooldown_path() -> str:
    base = os.environ.get("XDG_CACHE_HOME")
    if not base:
        home = os.path.expanduser("~")
        base = os.path.join(home, ".cache") if home and home != "~" else os.path.join(tempfile.gettempdir(), "easy-websearch-cache")
    return os.path.join(base, "easy-websearch", "cooldowns.json")


def _load_cooldowns() -> dict:
    try:
        # _cooldown_path() derives from XDG_CACHE_HOME, never user input —
        # nothing for the traversal heuristic to bite on.
        with open(_cooldown_path(), encoding="utf-8-sig") as f:
            state = json.load(f)
            return state if isinstance(state, dict) else {}
    except (OSError, ValueError):
        return {}


_BENCH_CACHE = None


def engine_benched(name: str) -> bool:
    """Is this engine currently benched? Read-only, cached per process.

    `search` honours cooldowns inside its own run; `research` needs the same
    answer before it picks an engine pool, or a deep run keeps spending seconds
    on engines the last failure already proved dead.
    """
    global _BENCH_CACHE
    if _BENCH_CACHE is None:
        _BENCH_CACHE = _load_cooldowns()
    entry = _BENCH_CACHE.get(name) or {}
    return cd.as_int(entry.get("until")) > time.time() * 1000


def _save_cooldowns(state: dict) -> None:
    try:
        os.makedirs(os.path.dirname(_cooldown_path()), exist_ok=True)
        # Same fixed, non-user path as the reader above.
        with open(_cooldown_path(), "w", encoding="utf-8") as f:
            json.dump(state, f)
    except OSError:
        pass  # best effort — cooldown is an optimization, not a guarantee
