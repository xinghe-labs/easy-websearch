"""Per-process state: multi-key pools and the cooldown ledger.

Mirrors scripts/state.mjs. Cooldown IO is an optimization: every failure here
degrades silently to "no cooldown" instead of failing a search.
"""
from __future__ import annotations

from contextlib import contextmanager
import errno
import hashlib
import json
import os
import re
import socket
import sys
import tempfile
import time
import uuid

import cooldown as cd
from engines.registry import ENGINES, engine_keys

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
        keys = engine_keys(name, env)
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


def _read_only() -> bool:
    return os.environ.get("EASY_WEB_SEARCH_READ_ONLY") == "1"


def _cooldown_path() -> str:
    base = os.environ.get("XDG_CACHE_HOME")
    if not base:
        home = os.path.expanduser("~")
        base = os.path.join(home, ".cache") if home and home != "~" else os.path.join(tempfile.gettempdir(), "easy-websearch-cache")
    return os.path.join(base, "easy-websearch", "cooldowns.json")


def _load_cooldowns(path=None) -> dict:
    try:
        with open(path or _cooldown_path(), encoding="utf-8-sig") as f:
            state = json.load(f)
            return state if isinstance(state, dict) else {}
    except (OSError, ValueError):
        return {}


_BENCH_CACHE = None


def engine_cooldown_applies(name, entry):
    """Credential failures cool individual keys, leaving other keys usable."""
    return not (entry.get("kind") in (cd.AUTH, cd.RATE_LIMIT)
                and name in ENGINES and engine_keys(name, os.environ))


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
    return (cd.as_int(entry.get("until")) > time.time() * 1000
            and engine_cooldown_applies(name, entry))


_LOCK_WAIT = 1.0
_FAST_LOCK_WAIT = 0.125
_LOCK_POLL = 0.01
_LOCK_HOST = hashlib.sha256(f"{sys.platform}:{socket.gethostname().lower()}".encode()).hexdigest()[:16]
_LOCK_OWNER = re.compile(rf"{_LOCK_HOST}-([1-9][0-9]{{0,9}})-[0-9a-f-]{{36}}\.owner")
_SHARING_VIOLATION = {errno.EACCES, errno.EPERM, errno.EBUSY}
_LOCK_COLLISION = {errno.EEXIST, errno.ENOTEMPTY} | _SHARING_VIOLATION


def _wait_for_lock(deadline):
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        return False
    time.sleep(min(remaining, _LOCK_POLL))
    return True


def _discard_lock(directory, owner=None):
    if owner:
        for name in (f"{owner}.tmp", owner):
            try:
                os.unlink(os.path.join(directory, name))
            except OSError:
                pass
    try:
        os.rmdir(directory)
    except OSError:
        pass  # A new owner may hold it now.


def _process_exited(pid):
    if os.name == "nt":
        # Python's os.kill(pid, 0) terminates the process on Windows.
        import ctypes
        from ctypes import wintypes

        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        open_process = kernel32.OpenProcess
        open_process.argtypes = (wintypes.DWORD, wintypes.BOOL, wintypes.DWORD)
        open_process.restype = wintypes.HANDLE
        wait = kernel32.WaitForSingleObject
        wait.argtypes = (wintypes.HANDLE, wintypes.DWORD)
        wait.restype = wintypes.DWORD
        close = kernel32.CloseHandle
        close.argtypes = (wintypes.HANDLE,)
        handle = open_process(0x100000, False, pid)  # SYNCHRONIZE
        if not handle:
            return ctypes.get_last_error() == 87  # ERROR_INVALID_PARAMETER (no such PID)
        try:
            return wait(handle, 0) == 0  # WAIT_OBJECT_0 (exited)
        finally:
            close(handle)
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return True
    except OSError:
        pass  # Lack of permission is never proof that the holder died.
    return False


def _discard_dead_lock(directory):
    try:
        entries = os.listdir(directory)
    except FileNotFoundError:
        return
    if not entries:
        _discard_lock(directory)
        return
    for owner in entries:
        match = _LOCK_OWNER.fullmatch(owner)
        if match:
            pid = int(match[1])
            if pid <= 0x7fffffff and _process_exited(pid):
                _discard_lock(directory, owner)
            return


@contextmanager
def _cooldown_lock(path, wait_seconds=_LOCK_WAIT):
    lock = f"{path}.lock"
    owner = f"{_LOCK_HOST}-{os.getpid()}-{uuid.uuid4()}.owner"
    parent = os.path.dirname(path)
    candidate = os.path.join(parent, f".{owner}")
    os.makedirs(parent, exist_ok=True)
    os.mkdir(candidate)
    directory = candidate
    try:
        # Publish a nonempty directory so contenders cannot replace it. A unique
        # owner marker lets a reaper remove only the files of a dead holder.
        with open(os.path.join(candidate, owner), "x", encoding="utf-8"):
            pass
        deadline = time.monotonic() + wait_seconds
        while True:
            try:
                os.rename(candidate, lock)
                directory = lock
                break
            except OSError as e:
                if e.errno not in _LOCK_COLLISION:
                    raise
                _discard_dead_lock(lock)
                if not _wait_for_lock(deadline):
                    raise TimeoutError("cooldown state is busy") from e
        yield os.path.join(lock, f"{owner}.tmp"), deadline
    finally:
        _discard_lock(directory, owner)


def _replace_cooldowns(temp, path, deadline):
    while True:
        try:
            os.replace(temp, path)
            return
        except OSError as e:
            if os.name != "nt" or e.errno not in _SHARING_VIOLATION or not _wait_for_lock(deadline):
                raise


def _update_cooldowns(update, *, fast=False):
    """Apply a synchronous mutation to the latest ledger. Return true to persist it."""
    global _BENCH_CACHE
    if _read_only():
        return False
    path = _cooldown_path()
    try:
        with _cooldown_lock(path, _FAST_LOCK_WAIT if fast else _LOCK_WAIT) as (temp, deadline):
            state = _load_cooldowns(path)
            if not update(state):
                return False
            descriptor = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(descriptor, "w", encoding="utf-8") as output:
                json.dump(state, output, allow_nan=False)
            _replace_cooldowns(temp, path, deadline)
            _BENCH_CACHE = None
            return True
    except Exception:  # noqa: BLE001
        return False  # Cooldown bookkeeping is best-effort.


def _clear_cooldowns():
    global _BENCH_CACHE
    if _read_only():
        return False
    path = _cooldown_path()
    with _cooldown_lock(path):
        try:
            os.unlink(path)
        except FileNotFoundError:
            return False
        _BENCH_CACHE = None
        return True
