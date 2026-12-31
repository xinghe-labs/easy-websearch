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
node tests/engines.test.mjs >/dev/null 2>&1;   check "node: engine snapshots (keyless providers)" $?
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

node tests/fast-search.test.mjs "$PY";      check "fast search: local Node, MCP, and optional Python" $?
node tests/research-site.test.mjs "$PY";   check "search and research: site constraints" $?
node tests/research-pipeline.test.mjs "$PY"; check "research: cache, engine statuses, and budgets" $?
node tests/cooldown-state.test.mjs "$PY";  check "cooldown: concurrent state updates" $?
node tests/cooldown-runner.test.mjs "$PY"; check "cooldown: shared credential rotation" $?
node tests/mcp-protocol.test.mjs;         check "MCP: EOF output and opaque query arguments" $?
node tests/setup-safety.test.mjs "$PY";   check "setup: config preservation and copy rollback" $?
node tests/http-contract.test.mjs "$PY";  check "HTTP: streaming deadlines, reset hints, and provider responses" $?
node tests/page-readers.test.mjs "$PY";   check "pages: reader credentials, article dates, and capped cache" $?
if [ -n "$PY" ]; then
  "$PY" -B tests/page-transport-date.test.py; check "pages: transport completeness, redirects, and cache recovery" $?
fi
node tests/credential-routing.test.mjs "$PY"; check "credentials: diagnostics, routing, and partial pools" $?
node tests/search-order.test.mjs "$PY";   check "search: deterministic ties across runtimes" $?
node tests/read-only.test.mjs "$PY";      check "read-only: CLI, environment, MCP, and state writes" $?
node tests/bench/run.mjs --validate;      check "bench: query set matches intent routing (offline)" $?

echo "----"
echo "$PASS suites passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
