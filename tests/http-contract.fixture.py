"""Python half of http-contract.test.mjs; all requests hit its loopback server."""
from http.client import IncompleteRead
import json
import os
from pathlib import Path
import sys
import subprocess
import tempfile
import threading
import time
from urllib.parse import urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import http_io as transport
from engines.api import engine_crossref, engine_degoog, engine_github, engine_parallel_mcp, engine_pubmed, engine_searxng
from engines.scrape import engine_bing
import search
from cooldown import NETWORK, RATE_LIMIT, SERVER, TIMEOUT, EngineFailure, classify_failure, parse_reset_delay

base = sys.argv[1]
assertions = 0
closed_requests = []
threads = {thread.ident for thread in threading.enumerate()}


def equal(actual, expected):
    global assertions
    assert actual == expected, (actual, expected)
    assertions += 1


now = int(time.time() * 1000)
equal(parse_reset_delay({"retry-after": "0"}, now), 0)
equal(parse_reset_delay({"x-ratelimit-reset": str(now + 120000)}, now), 120000)
equal(parse_reset_delay({"x-ratelimit-reset": str((now + 120000) / 1000)}, now), 120000)
equal(parse_reset_delay({"retry-after": "invalid"}, now), None)
equal(parse_reset_delay({"retry-after": "Thu, 01 Jan 1601 00:00:00 GMT"}, now), 0)
server_failure = RuntimeError("quota authentication error")
server_failure.status = 503
equal(classify_failure(server_failure), SERVER)
rate_failure = RuntimeError("unauthorized credentials")
rate_failure.status = 429
equal(classify_failure(EngineFailure(str(rate_failure), cause=rate_failure)), RATE_LIMIT)

for function in (transport.http_text, transport.http_text_final):
    for mode in ("body-stream", "body-idle", "header-stream", "header-idle", "error-stream"):
        ident = f"python-timeout-{function.__name__}-{mode}"
        started = time.monotonic()
        try:
            transport.with_timeout_limit(0.3, lambda: function(
                f"{base}/{mode}", timeout=3, headers={"x-contract-id": ident}))
        except (TimeoutError, OSError) as error:
            assert "timed out" in str(error).lower(), repr(error)
            assertions += 1
            equal(classify_failure(error), TIMEOUT)
        else:
            raise AssertionError(f"{ident}: expected timeout")
        assert time.monotonic() - started < 1, f"{ident}: whole attempt timeout exceeded"
        assertions += 1
        closed_requests.append(ident)

for mode in ("body-disconnect", "redirect-disconnect"):
    ident = f"python-disconnect-{mode}"
    started = time.monotonic()
    try:
        transport.http_text(f"{base}/{mode}", timeout=1.5, headers={"x-contract-id": ident})
    except IncompleteRead as error:
        equal(classify_failure(error), NETWORK)
        equal(classify_failure(EngineFailure(str(error), cause=error)), NETWORK)
    else:
        raise AssertionError(f"{ident}: accepted a truncated response")
    assert time.monotonic() - started < 1, f"{ident}: waited for timeout after response closed"
    assertions += 1
    closed_requests.append(ident)

status, body, final = transport.http_text_final(f"{base}/redirect", headers={"x-custom": "preserved"})
equal(status, 200)
equal(final, f"{base}/quick")
equal(len(json.loads(body)["results"]), 1)
equal(isinstance(body, str), True)
status, body = transport.http_text(f"{base}/echo", method="POST", data=b'{"fixture":true}',
                                   headers={"content-type": "application/json", "authorization": "Bearer fixture",
                                            "x-custom": "preserved"})
echoed = json.loads(body)
equal(echoed["method"], "POST")
equal(echoed["headers"]["content-type"], "application/json")
equal(echoed["headers"]["authorization"], "Bearer fixture")
equal(echoed["headers"]["x-custom"], "preserved")
equal(echoed["headers"]["cookie"], "contract=kept")
equal(echoed["data"], '{"fixture":true}')
for mode, reset_ms in (("429-hint", 7200000), ("429-none", None), ("429-zero", 0),
                       ("429-reset", 120000), ("503-hint", 7000)):
    status, body = transport.http_text(f"{base}/{mode}")
    equal(isinstance(body, str), True)
    equal(body.reset_ms, reset_ms)
    error = transport._http_body_error(status, body)
    equal(error.status, status)
    equal(getattr(error, "reset_ms", None), reset_ms)
    equal("fixture rate limit" in str(error), True)

ctx = {"query": "fixture", "n": 5, "lang": "en", "time": None, "timeout": 2, "env": {}}
for name, engine in (("degoog", engine_degoog), ("searxng", engine_searxng)):
    env_name = "DEGOOG_URL" if name == "degoog" else "SEARXNG_BASE_URL"
    for mode in ("quick", "empty", "error", "error-results", "missing", "wrong", "invalid-items", "malformed"):
        os.environ[env_name] = f"{base}/{mode}"
        if mode == "quick":
            equal(len(engine(ctx)), 1)
        elif mode == "empty":
            equal(engine(ctx), [])
        else:
            try:
                engine(ctx)
            except RuntimeError as error:
                equal(("invalid " in str(error) and "response" in str(error))
                      or str(error) == "no results parsed", True)
            else:
                raise AssertionError(f"{name}/{mode}: invalid response accepted")
    for mode, reset_ms in (("429-hint", 7200000), ("429-none", None), ("429-reset", 120000)):
        os.environ[env_name] = f"{base}/{mode}"
        try:
            engine(ctx)
        except RuntimeError as error:
            equal(error.status, 429)
            equal(getattr(error, "reset_ms", None), reset_ms)
        else:
            raise AssertionError(f"{name}: rate limit accepted")


def redirect_stub(url, method, headers, data, timeout, direct):
    return transport._http_text_real(f"{base}/429-hint", method, headers, data, timeout, direct)


transport.set_fetch_stub(redirect_stub)
try:
    engine_parallel_mcp(ctx)
except RuntimeError as error:
    equal(error.status, 429)
    equal(error.reset_ms, 7200000)
else:
    raise AssertionError("Parallel rate limit accepted")
finally:
    transport.set_fetch_stub(None)

github_requests = []


def github_fixture(url, method, headers, data, timeout, direct):
    github_requests.append(url)
    return transport._http_text_real(f"{base}/403-hint", method, headers, data, timeout, direct)


transport.set_fetch_stub(github_fixture)
try:
    engine_github(ctx)
except RuntimeError as error:
    equal(error.status, 403)
    equal(error.reset_ms, 7200000)
    equal(len(github_requests), 1)
else:
    raise AssertionError("GitHub rate limit accepted")
finally:
    transport.set_fetch_stub(None)

bing_requests = []


def bing_fixture(url, method, headers, data, timeout, direct):
    bing_requests.append(urlsplit(url).path)
    return transport._http_text_real(f"{base}/429-none", method, headers, data, timeout, direct)


transport.set_fetch_stub(bing_fixture)
try:
    engine_bing(ctx)
except RuntimeError as error:
    equal(str(error), "HTTP 429")
    equal(len(bing_requests), 8)  # 3 HTML hosts + RSS, each retried once
else:
    raise AssertionError("bing 429 accepted")
finally:
    transport.set_fetch_stub(None)

doi_ctx = {**ctx, "query": "10.1000/fixture"}
reset_cases = (
    (engine_crossref, ctx, ["/works"], []),
    (engine_crossref, doi_ctx, ["/works/10.1000%2Ffixture"], []),
    (engine_pubmed, ctx, ["/entrez/eutils/esearch.fcgi"], []),
    (engine_pubmed, ctx, ["/entrez/eutils/esearch.fcgi", "/entrez/eutils/esummary.fcgi"], ["pubmed-find"]),
)


def set_adapter_fixture(modes, requests):
    def fetch(url, method, headers, data, timeout, direct):
        requests.append(urlsplit(url).path)
        # Python may retry a hintless 429 once for GET. Replay the terminal
        # response, then check the caller did not switch to the DOI fallback.
        mode = modes.pop(0) if len(modes) > 1 else modes[0]
        return transport._http_text_real(f"{base}/{mode}", method, headers, data, timeout, direct)
    transport.set_fetch_stub(fetch)


try:
    for adapter, search_ctx, expected_paths, leading_modes in reset_cases:
        for mode, reset_ms in (("429-hint", 7200000), ("429-none", None),
                               ("503-hint", 7000), ("503-date", 7200000)):
            requests = []
            set_adapter_fixture([*leading_modes, mode], requests)
            try:
                adapter(search_ctx)
            except RuntimeError as error:
                equal(error.status, int(mode[:3]))
                if mode.endswith("date"):
                    equal(reset_ms - 5000 < error.reset_ms <= reset_ms, True)
                else:
                    equal(getattr(error, "reset_ms", None), reset_ms)
            else:
                raise AssertionError(f"{adapter.__name__} accepted {mode}")
            expected = expected_paths if reset_ms else [*expected_paths, expected_paths[-1]]
            equal(requests, expected)
    requests = []
    set_adapter_fixture(["doi-missing", "crossref-find"], requests)
    equal(engine_crossref(doi_ctx)[0]["title"], "Offline article")
    equal(requests, ["/works/10.1000%2Ffixture", "/works"])
finally:
    transport.set_fetch_stub(None)

# Retry hints must survive the keyed runner's error wrapper as well.
transport.set_fetch_stub(redirect_stub)
try:
    keyed_ctx = {**ctx, "env": {"BRAVE_API_KEY": "fixture-credential"}}
    status, _outcomes = next(search._engine_results([("brave", search.engine_brave)], keyed_ctx, {}))
    equal(status["kind"], "rate_limit")
    equal(status["reset_ms"], 7200000)
finally:
    transport.set_fetch_stub(None)

# Exercise the CLI and persisted engine cooldown, not just adapter errors.
with tempfile.TemporaryDirectory(prefix="ews-http-reset-") as cache_root:
    for name, mode, delay_ms in (("degoog", "429-hint", 7200000), ("searxng", "429-hint", 7200000),
                                 ("searxng", "429-short-delayed", 1000)):
        cache = Path(cache_root) / (name + mode)
        env = dict(os.environ, XDG_CACHE_HOME=str(cache), XDG_CONFIG_HOME=cache_root,
                   DEGOOG_URL=f"{base}/{mode}", DEGOOG_API_KEY="",
                   SEARXNG_BASE_URL=f"{base}/{mode}")
        result = subprocess.run([sys.executable, "-B", str(Path(__file__).resolve().parents[1] / "scripts" / "search.py"),
                                 "offline reset hint", "--engine", name, "--direct", "--json"],
                                env=env, capture_output=True, text=True, encoding="utf-8", timeout=8)
        completed = time.time() * 1000
        equal(result.returncode, 1)
        equal(json.loads(result.stdout)["engines"][0]["reset_ms"], delay_ms)
        ledger = json.loads((cache / "easy-websearch" / "cooldowns.json").read_text(encoding="utf-8"))
        remaining = ledger[name]["until"] - completed
        assert max(0, delay_ms - 2500) < remaining <= delay_ms
        assertions += 1

# Existing two-item string stubs still work, including valid empty success.
transport.set_fetch_stub(lambda *_args: (200, '{"results":[]}'))
equal(engine_degoog(ctx), [])
equal(engine_searxng(ctx), [])
transport.set_fetch_stub(None)

# A nonlocal hostname reaches the local HTTP proxy without resolving it.
for key in ("HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy"):
    os.environ[key] = base
for key in ("NO_PROXY", "no_proxy", "EASY_WEB_SEARCH_DIRECT"):
    os.environ.pop(key, None)
status, body = transport.http_text("http://contract-proxy.example/echo")
echoed = json.loads(body)
equal(echoed["target"], "http://contract-proxy.example/echo")
equal(echoed["headers"]["host"], "contract-proxy.example")
equal({thread.ident for thread in threading.enumerate()}, threads)
print(json.dumps({"ok": True, "assertions": assertions, "closed_requests": closed_requests}))
