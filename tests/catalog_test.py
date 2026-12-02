"""Mirror of tests/catalog.test.mjs: the JSON catalog and the code must agree."""
import json
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

# `search` is resolved at runtime via the sys.path.insert below — it lives in
# scripts/ (sibling of tests/), which static import resolution cannot see.
# pyright: reportMissingImports=false, reportMissingModuleSource=false
sys.path.insert(0, os.path.join(ROOT, "scripts"))

import search  # noqa: E402

with open(os.path.join(ROOT, "scripts", "engines", "catalog.json"), encoding="utf-8") as fh:
    CATALOG = json.load(fh)

passed = 0
fails = []


def ok(name, cond, detail=""):
    global passed
    if cond:
        passed += 1
        return
    fails.append(name + (" — " + detail if detail else ""))


rows = list(CATALOG.items())

ok("catalog: non-empty", len(rows) >= 70, str(len(rows)) + " rows")
ok(
    "catalog: every row is bound in the registry",
    all(name in search.ENGINES for name, _ in rows),
    ", ".join(name for name, _ in rows if name not in search.ENGINES),
)
ok(
    "catalog: no extra registry entry outside the catalog",
    all(name in CATALOG for name in search.ENGINES),
    ", ".join(name for name in search.ENGINES if name not in CATALOG),
)

keys = [name for name, _ in rows]
ok("catalog: keys sorted", all(keys[i - 1] < keys[i] for i in range(1, len(keys))))

ALLOWED = {"key", "extraKeys", "optionalKey", "keyedDefault", "auto", "backup", "setup"}
unknown = [name + "." + field for name, meta in rows for field in meta if field not in ALLOWED]
ok("catalog: only known fields", not unknown, ", ".join(unknown))

ok(
    "catalog: setup is 'instance' or 'cli'",
    all(meta.get("setup") in (None, "instance", "cli") for _, meta in rows),
    ", ".join(name for name, meta in rows if meta.get("setup") not in (None, "instance", "cli")),
)

bad_flags = [name for name, meta in rows if (meta.get("keyedDefault") or meta.get("optionalKey")) and not meta.get("key")]
ok("catalog: keyed flags imply a key", not bad_flags, ", ".join(bad_flags))

import re  # noqa: E402

bad_keys = [
    name + "=" + meta["key"]
    for name, meta in rows
    if meta.get("key") and not re.match(r"^[A-Z][A-Z0-9_]*$", meta["key"])
]
ok("catalog: key names are env vars", not bad_keys, ", ".join(bad_keys))

TIER_FLAGS = {
    "always": frozenset(),
    "on intent": frozenset({"auto"}),
    "need a key": frozenset(),
    "opt-in": frozenset({"backup"}),
    "self-hosted": frozenset({"setup_instance"}),
    "local cli": frozenset({"setup_cli"}),
}

tiers = {}
for name, _meta in rows:
    tier = search.engine_tier(name)
    tiers[tier] = tiers.get(tier, 0) + 1
ok("tiers: every engine has one", sum(tiers.values()) == len(rows))
ok("tiers: no unknown tier", all(t in TIER_FLAGS for t in tiers), ", ".join(tiers))

ok(
    "tiers: self-hosted is not 'need a key'",
    all(search.engine_tier(name) == "self-hosted" for name, meta in rows if meta.get("setup") == "instance"),
)

print(("FAIL" if fails else "PASS") + " — catalog (" + str(len(rows)) + " engines, " + str(passed) + " checks)")
for f in fails:
    print("  FAIL: " + f, file=sys.stderr)
sys.exit(1 if fails else 0)
