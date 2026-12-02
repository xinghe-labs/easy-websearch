#!/usr/bin/env bash
# Parity test runner: the same assertion matrix must pass in BOTH runtimes
# (node + python twins). Network-free — safe for CI and for WAF-hot days.
#   bash tests/parity.sh
set -u
cd "$(dirname "$0")/.."
PASS=0; FAIL=0
check() { if [ "$2" -eq 0 ]; then PASS=$((PASS+1)); echo "PASS: $1"; else FAIL=$((FAIL+1)); echo "FAIL: $1"; fi; }

# node suites (pure functions + parser snapshots + extraction corpus)
node tests/unit.mjs >/dev/null 2>&1;          check "node: unit (pure-fn matrix)" $?
node tests/parsers.test.mjs >/dev/null 2>&1;  check "node: parser snapshots" $?
node tests/corpus.mjs >/dev/null 2>&1;        check "node: extraction corpus" $?
node tests/engines.test.mjs >/dev/null 2>&1;   check "node: engine snapshots (22 real responses)" $?
node tests/catalog.test.mjs >/dev/null 2>&1;   check "node: engine catalog (single source of metadata)" $?

# python twin suites — the same matrices, byte-for-byte assertions.
# corpus_test.py runs last and with --parity, so it compares its own extraction
# output against the node run above: a divergence fails the suite.
if command -v python3 >/dev/null 2>&1; then
  python3 tests/unit_test.py >/dev/null 2>&1;     check "python: unit (parity mirror)" $?
  python3 tests/parsers_test.py >/dev/null 2>&1;  check "python: parser snapshots (parity)" $?
  python3 tests/corpus_test.py --parity >/dev/null 2>&1; check "python: extraction corpus (parity)" $?
  python3 tests/engines_test.py >/dev/null 2>&1;  check "python: engine snapshots (parity)" $?
  python3 tests/catalog_test.py >/dev/null 2>&1;  check "python: engine catalog (same JSON, same tiers)" $?
else
  echo "SKIP: python suites (python3 not found)"
fi

echo "----"
echo "$PASS suites passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
