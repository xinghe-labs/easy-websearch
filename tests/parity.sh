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
# Windows Git Bash can resolve python3 to the Microsoft Store stub, which is not
# a usable interpreter — probe it first, then fall back to `python`.
PY=""
if python3 -c 'import sys' >/dev/null 2>&1; then PY=python3
elif python -c 'import sys' >/dev/null 2>&1; then PY=python
fi
if [ -n "$PY" ]; then
  "$PY" tests/unit_test.py >/dev/null 2>&1;     check "python: unit (parity mirror)" $?
  "$PY" tests/parsers_test.py >/dev/null 2>&1;  check "python: parser snapshots (parity)" $?
  "$PY" tests/corpus_test.py --parity >/dev/null 2>&1; check "python: extraction corpus (parity)" $?
  "$PY" tests/engines_test.py >/dev/null 2>&1;  check "python: engine snapshots (parity)" $?
  "$PY" tests/catalog_test.py >/dev/null 2>&1;  check "python: engine catalog (same JSON, same tiers)" $?
else
  echo "SKIP: python suites (no working python3/python found)"
fi

echo "----"
echo "$PASS suites passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
