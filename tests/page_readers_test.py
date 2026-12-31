"""Offline reader, credential-pool, article identity, and capped-cache regressions."""
import contextlib
import io
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile
import time
from urllib.parse import urlsplit

REPO = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO / "scripts"))

import cooldown as cd
from http_io import HttpResponseBody
import page
import research

WORK = REPO / "work"
WORK.mkdir(exist_ok=True)
scratch = Path(tempfile.mkdtemp(prefix="page-readers-python-", dir=WORK)).resolve()
original_env = dict(os.environ)
original_fetch = page.fetch_text
original_engine = research.ENGINES["degoog"]
page_url = "https://article.fixture/article"
first_key = "offline-fixture-first-key"
second_key = "offline-fixture-second-key"
markdown = "Firecrawl successfully extracted the readable article. " * 20
full_text = ("Background material unrelated to objective.\n\n" * 600)[:24000] + \
    "\n\nOMEGA cap schedule: evidence beyond twenty thousand characters.\n\n" + "Appendix. " * 1000
mode = "failed-readers"
calls = []
failures = {}


def configure(lane, key=None, named=None, reader_mode="failed-readers", key_failures=None, cooling=None):
    global mode, calls, failures
    os.environ["XDG_CACHE_HOME"] = str(scratch / lane)
    os.environ.pop("FIRECRAWL_API_KEY", None)
    os.environ.pop("EASY_WEB_SEARCH_FIRECRAWL_KEYS", None)
    if key:
        os.environ["FIRECRAWL_API_KEY"] = key
    if named:
        os.environ["EASY_WEB_SEARCH_FIRECRAWL_KEYS"] = named
    mode, calls, failures = reader_mode, [], key_failures or {}
    if cooling:
        directory = scratch / lane / "easy-websearch"
        directory.mkdir(parents=True)
        (directory / "cooldowns.json").write_text(json.dumps({"__keys": {
            cd._key_id(key): {"until": int(time.time() * 1000) + 60000, "kind": "rate_limit"}
            for key in cooling}}), encoding="utf-8")


def fake_fetch(url, method="GET", headers=None, body=None, timeout=None, **kwargs):
    headers = headers or {}
    host = urlsplit(url).hostname
    calls.append({"host": host, "authorization": headers.get("authorization"), "body": body, "timeout": timeout})
    status, text = 500, ""
    final_url = url
    if host == "article.fixture":
        if mode in ("direct-date", "direct-redirect"):
            if mode == "direct-redirect":
                final_url = "https://article.fixture/final"
            status, text = 200, f'''<article><p>{markdown}</p></article>
              <script type="application/ld+json">{{"@graph":[
              {{"@type":"Article","mainEntityOfPage":"https://other.fixture/related","datePublished":"2026-12-01"}},
              {{"@type":"Article","@id":"{final_url}#article","datePublished":"2020-01-01"}}]}}</script>'''
        else:
            status, text = 403, "Blocked by origin"
    elif host == "mcp.exa.ai":
        if mode in ("provider-prefix", "provider-exact", "early-reader"):
            cap = json.loads(body)["params"]["arguments"]["maxCharacters"]
            # The upstream formatter adds the title and URL after capping article text.
            prefix = "" if mode == "provider-exact" else f"# Reader title\nURL: {page_url}\n\n"
            status, text = 200, json.dumps({"result": {"content": [{"type": "text", "text": prefix + full_text[:cap]}]}})
        else:
            status, text = 200, json.dumps({"result": {"isError": True}})
    elif host == "search.parallel.ai":
        if mode == "parallel-invalid":
            status, text = 200, json.dumps({"result": {"content": [{"type": "text", "text": "[]"}]}})
        else:
            status, text = ((200, json.dumps({"result": {"content": [{"type": "text", "text": json.dumps({
            "results": [{"title": "Parallel reader", "excerpts": [markdown]}]})}]}}))
                        if mode == "parallel-success" else (503, "{}"))
    elif host == "api.firecrawl.dev":
        key = headers["authorization"][7:]
        failure = failures.get(key)
        if isinstance(failure, Exception):
            raise failure
        if isinstance(failure, dict):
            status, text = failure["status"], failure["body"]
            if failure.get("headers"):
                text = HttpResponseBody(text, failure["headers"])
        elif failure:
            status = failure
            text = json.dumps({"success": False, "error": key + (": invalid key" if status == 401 else ": quota exceeded")})
        else:
            status, text = 200, json.dumps({"success": True, "data": {"markdown": markdown}})
    elif host == "r.jina.ai":
        if mode in ("jina-403", "jina-429", "jina-long-429"):
            source = f"URL Source: https://article.fixture/{'a' * 700}\n" if mode == "jina-long-429" else ""
            status, text = 200, (f"Title: Fixture\n{source}Warning: Target URL returned error {mode[-3:]}\n\n"
                                 f"Markdown Content:\n{markdown}")
        elif mode == "jina-warning-in-article":
            status, text = 200, f"Title: Fixture\n\nMarkdown Content:\nWarning: Target URL returned error 429\n{markdown}"
        else:
            status, text = (503, "Unavailable") if mode == "jina-failure" else (200, "Jina fallback article content. " * 20)
    else:
        raise AssertionError("Unexpected fixture host " + str(host))
    return status, text, final_url


def read(**options):
    return page.fetch_readable(page_url, direct=True, **options)


def firecrawl_headers():
    return [call["authorization"] for call in calls if call["host"] == "api.firecrawl.dev"]


def run_research(chars, extra=()):
    output = io.StringIO()
    with contextlib.redirect_stdout(output):
        research.main(["OMEGA cap schedule", "--queries", "annual report", "--engine", "degoog",
                       "--depth", "1", "--max-fetches", "1", "--excerpt-chars", str(chars), "--json", "--direct", *extra])
    return json.loads(output.getvalue())


try:
    for key in ("HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"):
        os.environ.pop(key, None)
    os.environ.update(EASY_WEB_SEARCH_DIRECT="1", EASY_WEB_SEARCH_ALLOW_PRIVATE="1",
                      EASY_WEB_SEARCH_NO_CACHE="0", XDG_CONFIG_HOME=str(scratch))
    page.fetch_text = fake_fetch
    for case in json.loads((REPO / "tests" / "page-date-cases.json").read_text(encoding="utf-8")):
        assert page.extract_page_date("".join(case["html"])) == case["expected"], case["name"]
    for lane, credentials in (
        ("single", {"key": first_key}),
        ("pooled", {"key": f"{first_key},{second_key}"}),
        ("named-one", {"named": first_key}),
        ("named-many", {"named": f"{first_key}; {second_key}"}),
        ("named-overrides", {"key": second_key, "named": first_key}),
    ):
        configure(lane, **credentials)
        before = os.environ.get("FIRECRAWL_API_KEY")
        assert read()["via"] == "firecrawl", lane
        assert firecrawl_headers() == [f"Bearer {first_key}"], lane
        assert os.environ.get("FIRECRAWL_API_KEY") == before, lane
    for status in (401, 429, 200):
        configure(f"rotate-{status}", named=f"{first_key},{second_key},{first_key}", key_failures={first_key: status})
        assert read()["via"] == "firecrawl"
        assert firecrawl_headers() == [f"Bearer {first_key}", f"Bearer {second_key}"]
        saved = (Path(os.environ["XDG_CACHE_HOME"]) / "easy-websearch" / "cooldowns.json").read_text(encoding="utf-8")
        assert json.loads(saved)["__keys"][cd._key_id(first_key)]["kind"] == ("auth" if status == 401 else "rate_limit")
        assert first_key not in saved and second_key not in saved
        calls = []
        assert read()["via"] == "firecrawl"
        assert firecrawl_headers() == [f"Bearer {second_key}"]
    configure("cooling", named=f"{first_key},{second_key}", cooling=[first_key])
    assert read()["via"] == "firecrawl"
    assert firecrawl_headers() == [f"Bearer {second_key}"]
    configure("all-cooling", named=f"{first_key},{second_key}", cooling=[first_key, second_key])
    assert read()["via"] == "r.jina.ai"
    assert not firecrawl_headers()
    configure("reset-hint", named=f"{first_key},{second_key}", key_failures={first_key: {
        "status": 429, "body": '{"error":"quota exceeded"}', "headers": {"retry-after": "7200"},
    }})
    assert read()["via"] == "firecrawl"
    reset_state = json.loads((Path(os.environ["XDG_CACHE_HOME"]) / "easy-websearch" / "cooldowns.json").read_text())
    assert reset_state["__keys"][cd._key_id(first_key)]["until"] - int(time.time() * 1000) > 7190000
    for lane, failure in (
        ("timeout", RuntimeError("timeout")),
        ("server", {"status": 503, "body": "temporary provider outage"}),
        ("bad-request", {"status": 400, "body": "malformed request"}),
        ("empty", {"status": 200, "body": json.dumps({"success": True, "data": {"markdown": ""}})}),
    ):
        configure(lane, named=f"{first_key},{second_key}", key_failures={first_key: failure})
        assert read()["via"] == "r.jina.ai", lane
        assert len(firecrawl_headers()) == 1, lane
        ledger = Path(os.environ["XDG_CACHE_HOME"]) / "easy-websearch" / "cooldowns.json"
        assert not ledger.exists(), f"{lane} cooled a credential for a provider failure"
    configure("early", named=f"{first_key},{second_key}", reader_mode="early-reader")
    assert read()["via"] == "exa-mcp"
    assert not firecrawl_headers()
    configure("parallel", named=first_key, reader_mode="parallel-success")
    assert read()["via"] == "parallel-mcp"
    assert not firecrawl_headers()
    for reader_mode, via, fallback_count in (("provider-exact", "exa-mcp", 1),
                                             ("parallel-success", "parallel-mcp", 2)):
        configure(f"timeout-{via}", reader_mode=reader_mode)
        assert read()["via"] == via
        assert [call["timeout"] for call in calls] == [15] + [20] * fallback_count
        for max_chars in (0, 120):
            calls.clear()
            result = read(timeout=1, max_chars=max_chars)
            assert result["via"] == via
            assert result["truncated"] and len(result["content"]) == max_chars
            assert [call["timeout"] for call in calls] == [1] * (1 + fallback_count)
            if via == "exa-mcp":
                assert json.loads(calls[1]["body"])["params"]["arguments"]["maxCharacters"] == max(100, max_chars)
    configure("parallel-invalid", reader_mode="parallel-invalid")
    assert read()["via"] == "r.jina.ai"
    for status in (403, 429):
        configure(f"jina-{status}", reader_mode=f"jina-{status}")
        assert f"Target URL returned error {status}" in read()["error"]
    configure("jina-warning-in-article", reader_mode="jina-warning-in-article")
    assert read()["via"] == "r.jina.ai"
    configure("failed", named=first_key, reader_mode="jina-failure", key_failures={first_key: 401})
    failed = read()
    assert failed["ok"] is False and first_key not in failed["error"]
    for direct_mode in ("direct-date", "direct-redirect"):
        configure(direct_mode, reader_mode=direct_mode)
        direct = read()
        assert direct["via"] == "direct"
        assert direct["published_date"] == "2020-01-01"
    context_html = '''<script type="application/ld+json">{"@graph":[
      {"@type":"Article","mainEntityOfPage":"https://other.fixture/related","datePublished":"2026-12-01"},
      {"@type":"Article","url":"https://article.fixture/final","datePublished":"2020-01-01"}]}</script>'''
    assert page.extract_page_date(context_html, {"url": page_url, "final_url": "https://article.fixture/final"})["published_date"] == "2020-01-01"

    fn, key_env, flags = research.ENGINES["degoog"]
    research.ENGINES["degoog"] = (lambda ctx: [{"title": "OMEGA operating report", "url": page_url,
                                              "snippet": "Annual operating report."}], key_env, flags)
    for reader_mode in ("provider-prefix", "provider-exact"):
        configure(f"cap-{reader_mode}", reader_mode=reader_mode)
        first = run_research(2000)
        assert first["budget_used"]["fetches"] == 1
        assert [call["timeout"] for call in calls] == [12, 20]
        cache_path = next((Path(os.environ["XDG_CACHE_HOME"]) / "easy-websearch" / "pages").glob("*.json"))
        saved = json.loads(cache_path.read_text(encoding="utf-8"))["value"]
        assert saved["truncated"] is True and saved["read_limit"] == 20000
        warm = run_research(2000)
        assert warm["budget_used"]["fetches"] == 0 and warm["budget_used"]["cache_hits"] == 1
        calls = []
        deeper = run_research(6000)
        assert deeper["budget_used"]["fetches"] == 1 and deeper["budget_used"]["cache_hits"] == 0
        assert [json.loads(call["body"])["params"]["arguments"]["maxCharacters"]
                for call in calls if call["host"] == "mcp.exa.ai"] == [30000]
        assert "evidence beyond twenty thousand characters" in deeper["evidence"][0]["results"][0]["content_excerpt"]
    configure("scoped-reader", reader_mode="early-reader")
    ordinary = run_research(2000)
    assert ordinary["quality"]["fetched"] == 1
    calls = []
    limited = run_research(2000, ("--site", "article.fixture"))
    assert limited["quality"]["fetched"] == 0 and limited["budget_used"]["cache_hits"] == 0
    assert "reader destination cannot be verified" in limited["evidence"][0]["results"][0]["fetch_error"]
    assert [call["host"] for call in calls] == ["article.fixture"]
    for reader_mode in ("jina-403", "jina-429", "jina-long-429"):
        configure(f"research-{reader_mode}", reader_mode=reader_mode)
        pack = run_research(2000)
        assert pack["quality"]["fetched"] == 0 and pack["budget_used"]["fetch_failures"] == 1
        assert f"Target URL returned error {reader_mode[-3:]}" in pack["evidence"][0]["results"][0]["fetch_error"]
    print("Python page reader credentials, deadlines, body limits, article identity, and capped cache regressions passed.")
finally:
    page.fetch_text = original_fetch
    research.ENGINES["degoog"] = original_engine
    os.environ.clear()
    os.environ.update(original_env)
    assert scratch.parent == WORK.resolve()
    shutil.rmtree(scratch)
