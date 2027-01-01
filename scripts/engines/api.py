"""API and MCP engines — everything that answers with JSON, not a SERP page.

Mirrors engines/api.mjs. Key-gated providers whose request shape is simple
enough live here; the long tail of key-only providers is in extra_engines.py.
"""
import base64
import contextlib
import datetime
import json
import os
import re
import urllib.error
import urllib.parse

import safe_text
import time_range as tr
from http_io import (
    DESCRIPTIVE_UA,
    _http_body_error,
    http_text,
    parse_json,
    retry_http_text,
    strip_tags,
)
from identifiers import identify_query


def _api_results(body, provider):
    parsed = parse_json(body)
    error = parsed.get("error") if isinstance(parsed, dict) else None
    if (not isinstance(parsed, dict) or not isinstance(parsed.get("results"), list)
            or (error is not None and error is not False)):
        detail = ""
        if isinstance(parsed, dict):
            raw = parsed.get("error") or parsed.get("message")
            if isinstance(raw, dict):
                raw = raw.get("message") or raw.get("detail")
            if isinstance(raw, str):
                detail = ": " + safe_text.truncate_text(safe_text.one_line(raw, 200), 200)
        raise RuntimeError(f"invalid {provider} response (expected results array){detail}")
    return parsed["results"]


def engine_brave(ctx):
    params = {"q": ctx["query"], "count": str(min(ctx["n"], 20))}
    if ctx["lang"] == "zh":
        params.update({"country": "cn", "search_lang": "zh-hans"})
    # Brave is the only provider that takes an absolute span, so a --since date
    # is honoured exactly here instead of being rounded to a bucket.
    freshness = tr.brave_freshness(ctx.get("time"))
    if freshness:
        params["freshness"] = freshness
    status, body = http_text(
        "https://api.search.brave.com/res/v1/web/search?" + urllib.parse.urlencode(params),
        headers={"accept": "application/json", "x-subscription-token": ctx["env"]["BRAVE_API_KEY"]},
        timeout=ctx["timeout"])
    if status != 200:
        raise _http_body_error(status, body)
    items = parse_json(body).get("web", {}).get("results", [])
    return [{"title": r.get("title", r["url"]), "url": r["url"], "snippet": r.get("description", "")} for r in items]


def engine_tavily(ctx):
    payload = {"api_key": ctx["env"]["TAVILY_API_KEY"], "query": ctx["query"],
               "max_results": min(ctx["n"], 20)}
    # Tavily only understands the four fixed buckets.
    if tr.days_of(ctx.get("time")) > 0:
        payload["time_range"] = tr.approximate_time_range(tr.days_of(ctx.get("time")))
    payload = json.dumps(payload).encode()
    status, body = http_text("https://api.tavily.com/search", method="POST", data=payload,
                             headers={"content-type": "application/json"}, timeout=ctx["timeout"])
    if status != 200:
        raise _http_body_error(status, body)
    items = parse_json(body).get("results", [])
    return [{"title": r.get("title", r["url"]), "url": r["url"], "snippet": (r.get("content") or "")[:400]} for r in items]


def engine_serper(ctx):
    payload = {"q": ctx["query"], "num": min(ctx["n"], 20)}
    if ctx["lang"] == "zh":
        payload.update({"gl": "cn", "hl": "zh-cn"})
    tbs = tr.serp_google_tbs(ctx.get("time"))
    if tbs:
        payload["tbs"] = tbs
    status, body = http_text("https://google.serper.dev/search", method="POST",
                             data=json.dumps(payload).encode(),
                             headers={"content-type": "application/json", "x-api-key": ctx["env"]["SERPER_API_KEY"]},
                             timeout=ctx["timeout"])
    if status != 200:
        raise _http_body_error(status, body)
    items = parse_json(body).get("organic", [])
    return [{"title": r.get("title", ""), "url": r.get("link", ""), "snippet": r.get("snippet", "")} for r in items]


# Exa's free MCP endpoint — no API key, same backend the built-in web_search
# uses. Returns real page highlights instead of a bare SERP. Rate-limited (429)
# on the shared free tier, so it fails soft like everything else.
EXA_MCP_URL = "https://mcp.exa.ai/mcp?tools=web_search_exa"


def _parse_exa_mcp_text(ctx, text: str) -> list:
    out = []
    # Blocks are separated by a line starting with "Title: ".
    for block in re.split(r"(?=^Title: )", text, flags=re.MULTILINE):
        title = re.search(r"^Title: (.*)$", block, flags=re.MULTILINE)
        url = re.search(r"^URL: (\S+)$", block, flags=re.MULTILINE)
        if not title or not url:
            continue
        hl = re.split(r"^Highlights:\s*$", block, maxsplit=1, flags=re.MULTILINE)
        snippet = re.sub(r"\s+", " ", hl[1] if len(hl) > 1 else "").strip()[:400]
        out.append({"title": title.group(1).strip(), "url": url.group(1).strip(),
                    "snippet": snippet})
        if len(out) >= ctx["n"]:
            break
    if not out:
        raise RuntimeError("no results parsed")
    return out


# Parallel's free MCP endpoint — no API key, returns real page excerpts (same
# class as examcp). Two gotchas: the default urllib User-Agent is rate-limited
# by their free tier, and the payload nests a JSON string inside content[0].text.
PARALLEL_MCP_URL = "https://search.parallel.ai/mcp"


def engine_parallel_mcp(ctx):
    payload = {"jsonrpc": "2.0", "id": 1, "method": "tools/call",
               "params": {"name": "web_search",
                          "arguments": {"objective": ctx["query"],
                                        "search_queries": [ctx["query"]]}}}
    status, body = http_text(PARALLEL_MCP_URL, method="POST",
                             data=json.dumps(payload).encode(),
                             headers={"content-type": "application/json",
                                      "accept": "application/json, text/event-stream",
                                      # Their free tier 429s the default urllib agent.
                                      "user-agent": "easy-websearch"},
                             timeout=max(ctx["timeout"], 20))
    if status == 429:
        raise _http_body_error(status, body,
                               "Parallel MCP rate limit (free tier) — retry later or set PARALLEL_API_KEY")
    if status != 200:
        raise _http_body_error(status, body)
    try:
        outer = json.loads(body)
        text = outer["result"]["content"][0]["text"]
        inner = json.loads(text)
    except (ValueError, KeyError, IndexError, TypeError):
        raise RuntimeError("no results parsed") from None
    raw_results = inner.get("results") if isinstance(inner, dict) else None
    if not isinstance(raw_results, list):
        raise RuntimeError("no results parsed")
    out = []
    for r in raw_results:
        if not r.get("url") or not r.get("title"):
            continue
        excerpt = " ".join(r.get("excerpts") or [])
        out.append({"title": r["title"], "url": r["url"],
                    "snippet": re.sub(r"\s+", " ", excerpt).strip()[:400]})
        if len(out) >= ctx["n"]:
            break
    # Valid empty MCP result list is "no hits", not a failure — do not arm a cooldown.
    return out


# degoog public instance — keyless Google results (optional DEGOOG_API_KEY for
# instances that protect their search route).
def engine_degoog(ctx):
    base = (os.environ.get("DEGOOG_URL") or "https://degoog.org").rstrip("/")
    headers = {"content-type": "application/json", "accept": "application/json"}
    key = os.environ.get("DEGOOG_API_KEY")
    if key:
        headers["authorization"] = f"Bearer {key}"
    status, body = http_text(f"{base}/api/search", method="POST",
                             data=json.dumps({"query": ctx["query"], "type": "web", "page": 1}).encode(),
                             headers=headers, timeout=max(ctx["timeout"], 15))
    if status == 401:
        raise _http_body_error(status, body,
                               "degoog instance protects /api/search — set DEGOOG_API_KEY or DEGOOG_URL")
    if status == 429:
        raise _http_body_error(status, body,
                               "degoog rate limit (public instance) — retry later or set DEGOOG_API_KEY")
    if status != 200:
        raise _http_body_error(status, body)
    items = _api_results(body, "DeGoog")
    out = [{"title": r["title"], "url": r["url"], "snippet": str(r.get("snippet") or "")[:400]}
           for r in items if isinstance(r, dict) and r.get("url") and r.get("title")]
    if items and not out:
        raise RuntimeError("no results parsed")
    return out[: ctx["n"]]


# ── Keyless MCP verticals ────────────────────────────────────────────────
# deepwiki (GitHub repo Q&A) and context7 (library docs) answer over the same
# JSON-RPC shape as exa/parallel; both are free and need no key.
DEEPWIKI_MCP = "https://mcp.deepwiki.com/mcp"
CONTEXT7_MCP = "https://mcp.context7.com/mcp"


def _mcp_call(url, tool_name, arguments, timeout=25):
    payload = {"jsonrpc": "2.0", "id": 1, "method": "tools/call",
               "params": {"name": tool_name, "arguments": arguments}}
    status, body = http_text(url, method="POST", data=json.dumps(payload).encode(),
                             headers={"content-type": "application/json",
                                      "accept": "application/json, text/event-stream",
                                      "user-agent": "easy-websearch"},
                             timeout=timeout)
    if status == 429:
        raise _http_body_error(status, body, "MCP rate limit (429) — retry later")
    if status != 200:
        raise _http_body_error(status, body)
    # Servers answer with plain JSON or with SSE frames — and a streaming server
    # may emit several frames per call, so parse each frame and keep the last one
    # that is actually JSON (joining frames would produce invalid JSON).
    parsed = None
    if "data:" in body:
        for line in body.split("\n"):
            if not line.startswith("data:"):
                continue
            try:
                frame = json.loads(line[5:].strip())
            except ValueError:
                continue  # keepalive/partial SSE frame — the next one carries the result
            if isinstance(frame, dict) and (frame.get("result") or frame.get("error")):
                parsed = frame
    if parsed is None:
        try:
            parsed = json.loads(body)
        except ValueError:
            raise RuntimeError("invalid JSON from MCP") from None
    if parsed.get("error"):
        raise RuntimeError(parsed["error"].get("message") or "MCP error")
    content = (parsed.get("result") or {}).get("content") or []
    return content[0].get("text", "") if content else ""


def engine_deepwiki(ctx):
    m = re.search(r"\b([\w.-]+/[\w.-]+)\b", ctx["query"])
    if not m:
        raise RuntimeError("no owner/repo in query")
    repo = m.group(1)
    text = _mcp_call(DEEPWIKI_MCP, "ask_wiki_question", {"repoName": repo, "question": ctx["query"]})
    if not text:
        raise RuntimeError("no results parsed")
    link = re.search(r"https://deepwiki\.com/\S+", text)
    return [{"title": f"DeepWiki · {repo}",
             "url": link.group(0) if link else f"https://deepwiki.com/{repo}",
             "snippet": re.sub(r"\s+", " ", text).strip()[:400]}]


def engine_context7(ctx):
    resolved = _mcp_call(CONTEXT7_MCP, "resolve-library-id",
                         {"libraryName": ctx["query"], "query": ctx["query"]})
    m = re.search(r"library ID:\s*(/[\w./-]+)", resolved, re.IGNORECASE) or re.search(r"(/[\w.-]+/[\w.-]+)", resolved)
    if not m:
        raise RuntimeError("no results parsed")
    lib_id = m.group(1)
    docs = _mcp_call(CONTEXT7_MCP, "query-docs", {"libraryId": lib_id, "query": ctx["query"]})
    out = []
    for block in re.split(r"(?=^### )", docs, flags=re.MULTILINE):
        src = re.search(r"Source:\s*(https?://\S+)", block, re.IGNORECASE)
        if not src:
            continue
        heading = re.search(r"^###\s+(.+)$", block, re.MULTILINE)
        body = re.sub(r"Source:\s*\S+", "", block, flags=re.IGNORECASE)
        body = re.sub(r"^###.*$", "", body, flags=re.MULTILINE)
        out.append({"title": f"{(heading.group(1) if heading else src.group(1)).strip()} — {lib_id}",
                    "url": src.group(1),
                    "snippet": re.sub(r"\s+", " ", body).strip()[:400]})
        if len(out) >= ctx["n"]:
            break
    if not out:
        out.append({"title": f"Context7 · {lib_id}", "url": f"https://context7.com{lib_id}",
                    "snippet": re.sub(r"\s+", " ", docs).strip()[:400]})
    return out


def engine_examcp(ctx):
    payload = {"jsonrpc": "2.0", "id": 1, "method": "tools/call",
               "params": {"name": "web_search_exa",
                          "arguments": {"query": ctx["query"], "numResults": min(ctx["n"], 10)}}}
    status, body = http_text(EXA_MCP_URL, method="POST",
                             data=json.dumps(payload).encode(),
                             headers={"content-type": "application/json",
                                      "accept": "application/json, text/event-stream",
                                      "x-exa-source": "easy-websearch"},
                             timeout=max(ctx["timeout"], 15))
    if status == 429:
        raise _http_body_error(status, body,
                               "Exa MCP rate limit (free tier) — retry later or set EXA_API_KEY")
    if status != 200:
        raise _http_body_error(status, body)
    # Server-sent events: keep the last frame that actually carries a result.
    text = ""
    for line in body.split("\n"):
        if not line.startswith("data:"):
            continue
        try:
            frame = json.loads(line[5:].strip())
        except ValueError:
            continue  # keepalive/partial SSE frame — the next one carries the result
        if isinstance(frame, dict) and frame.get("result"):
            content = frame["result"].get("content") or []
            if content and isinstance(content[0], dict) and content[0].get("text"):
                text = content[0]["text"]
    if not text:
        raise RuntimeError("no results parsed")
    return _parse_exa_mcp_text(ctx, text)


def engine_exa(ctx):
    payload = {"query": ctx["query"], "numResults": min(ctx["n"], 20)}
    start_date = tr.start_date_of(ctx.get("time"))
    if start_date:
        payload["startPublishedDate"] = start_date
    status, body = http_text("https://api.exa.ai/search", method="POST",
                             data=json.dumps(payload).encode(),
                             headers={"content-type": "application/json", "x-api-key": ctx["env"]["EXA_API_KEY"]},
                              timeout=ctx["timeout"])
    if status != 200:
        raise _http_body_error(status, body)
    items = parse_json(body).get("results", [])
    return [{"title": r.get("title", r["url"]), "url": r["url"],
             "snippet": (r.get("text") or r.get("summary") or "")[:400]} for r in items]


def engine_anysearch(ctx):
    payload = {"query": ctx["query"], "max_results": min(ctx["n"], 20)}
    headers = {"content-type": "application/json"}
    # Key optional — anonymous access works with lower rate limits.
    if ctx["env"].get("ANYSEARCH_API_KEY"):
        headers["authorization"] = f"Bearer {ctx['env']['ANYSEARCH_API_KEY']}"
    status, body = http_text("https://api.anysearch.com/v1/search", method="POST",
                             data=json.dumps(payload).encode(), headers=headers,
                             timeout=ctx["timeout"])
    if status != 200:
        raise _http_body_error(status, body)
    res = parse_json(body)
    if res.get("code") != 0:
        raise RuntimeError(res.get("message") or f"code {res.get('code')}")
    items = (res.get("data") or {}).get("results", [])
    return [{"title": r.get("title") or r.get("url", ""), "url": r["url"],
             "snippet": (r.get("snippet") or "")[:400]} for r in items if r.get("url")]


def engine_keenable(ctx):
    keyed = bool(ctx["env"].get("KEENABLE_API_KEY"))
    path = "/v1/search" if keyed else "/v1/search/public"
    payload = {"query": ctx["query"], "max_results": min(max(ctx["n"], 1), 50),
               "snippet_max_length": 400}
    published_after = tr.keenable_published_after(ctx.get("time"))
    if published_after:
        payload["published_after"] = published_after
    headers = {"content-type": "application/json"}
    if keyed:
        headers["x-api-key"] = ctx["env"]["KEENABLE_API_KEY"]
    else:
        headers["x-keenable-title"] = "easy-websearch"  # required for keyless
    status, body = http_text(f"https://api.keenable.ai{path}", method="POST",
                             data=json.dumps(payload).encode(), headers=headers,
                             timeout=ctx["timeout"])
    if status != 200:
        raise _http_body_error(status, body)
    items = parse_json(body).get("results", [])
    # cards.keenable.ai URLs are ephemeral (valid one day) — drop them
    return [{"title": r.get("title", ""), "url": r["url"],
             "snippet": (r.get("snippet") or "")[:400]}
            for r in items
            if r.get("url") and not r["url"].startswith("https://cards.keenable.ai/")]


def engine_firecrawl(ctx):
    # v2 is the current search API (v1 is retired). No scrapeOptions: we only
    # show title/url/description, and scraping every hit multiplies latency and
    # credit spend for text nobody reads.
    payload = {"query": ctx["query"], "limit": min(ctx["n"], 20), "sources": ["web"]}
    headers = {"content-type": "application/json"}
    key = ctx["env"].get("FIRECRAWL_API_KEY")
    # Keyless is allowed at a low rate limit — the key only raises it.
    if key:
        headers["authorization"] = f"Bearer {key}"
    status, body = http_text("https://api.firecrawl.dev/v2/search", method="POST",
                             data=json.dumps(payload).encode(),
                             headers=headers, timeout=ctx["timeout"])
    if status != 200:
        raise _http_body_error(status, body)
    res = parse_json(body)
    if res.get("success") is False:
        raise RuntimeError(res.get("error") or "firecrawl error")
    items = res.get("data") if isinstance(res.get("data"), list) else (res.get("data") or {}).get("web", [])
    return [{"title": r.get("title") or r["url"], "url": r["url"],
             "snippet": safe_text.truncate_text(r.get("description") or r.get("markdown") or "", 400)}
            for r in items if r.get("url")]


def engine_bocha(ctx):
    # freshness: noLimit | oneDay | oneWeek | oneMonth | oneYear
    payload = {"query": ctx["query"], "freshness": tr.bocha_freshness(ctx.get("time")),
               "summary": False, "count": min(max(ctx["n"], 1), 50)}
    status, body = http_text("https://api.bochaai.com/v1/web-search", method="POST",
                             data=json.dumps(payload).encode(),
                             headers={"content-type": "application/json",
                                      "authorization": f"Bearer {ctx['env']['BOCHA_API_KEY']}"},
                             timeout=ctx["timeout"])
    if status != 200:
        raise _http_body_error(status, body)
    items = ((parse_json(body).get("data") or {}).get("webPages") or {}).get("value", [])
    return [{"title": r.get("name") or r["url"], "url": r["url"],
             "snippet": (r.get("snippet") or "")[:400]} for r in items if r.get("url")]


def engine_metaso(ctx):
    payload = {"mode": "search", "q": ctx["query"], "scope": "webpage",
               "size": str(min(max(ctx["n"], 1), 20)),
               "includeSummary": False, "conciseSnippet": True}
    status, body = http_text("https://metaso.cn/api/v1/search", method="POST",
                             data=json.dumps(payload).encode(),
                             headers={"content-type": "application/json",
                                      "authorization": f"Bearer {ctx['env']['METASO_API_KEY']}"},
                             timeout=ctx["timeout"])
    if status != 200:
        raise _http_body_error(status, body)
    res = parse_json(body)
    # Error shapes seen in the wild: {"errCode":2005,"errMsg":"API密钥无效"}
    # (curl) and {"code":5000,"message":"系统内部错误"} (urllib) — both
    # wrapped in HTTP 200. Treat any non-success code as an engine error.
    code = res.get("errCode") or res.get("code") or res.get("error")
    if code not in (None, 0, "0", 200, "200", "success"):
        raise RuntimeError(str(res.get("errMsg") or res.get("message") or res.get("error") or code))
    # Response envelope is not formally documented; walk the JSON for the
    # first array of URL-bearing objects (survives shape changes).
    items = []

    def visit(v):
        if not isinstance(v, dict):
            if isinstance(v, list):
                for x in v:
                    visit(x)
            return
        if isinstance(v.get("url"), str) and v["url"].startswith("http"):
            if len(items) < 60:
                items.append(v)
            return
        for x in v.values():
            visit(x)

    visit(res)
    return [{"title": r.get("title") or r.get("name") or r["url"], "url": r["url"],
             "snippet": (r.get("snippet") or r.get("summary") or r.get("content") or "")[:400]}
            for r in items]


def engine_linkup(ctx):
    payload = {"q": ctx["query"], "depth": "standard", "outputType": "searchResults"}
    status, body = http_text("https://api.linkup.so/v1/search", method="POST",
                             data=json.dumps(payload).encode(),
                             headers={"content-type": "application/json",
                                      "authorization": f"Bearer {ctx['env']['LINKUP_API_KEY']}"},
                             timeout=ctx["timeout"])
    if status != 200:
        raise _http_body_error(status, body)
    items = parse_json(body).get("results", [])
    return [{"title": r.get("name") or r["url"], "url": r["url"],
             "snippet": (r.get("content") or "")[:400]} for r in items if r.get("url")]


def engine_ollama(ctx):
    payload = {"query": ctx["query"]}
    status, body = http_text("https://ollama.com/api/web_search", method="POST",
                             data=json.dumps(payload).encode(),
                             headers={"content-type": "application/json",
                                      "authorization": f"Bearer {ctx['env']['OLLAMA_API_KEY']}"},
                             timeout=ctx["timeout"])
    if status != 200:
        raise _http_body_error(status, body)
    items = parse_json(body).get("results", [])[: ctx["n"]]
    return [{"title": r.get("title") or r["url"], "url": r["url"],
             "snippet": (r.get("content") or "")[:400]} for r in items if r.get("url")]


def _searxng_base_and_auth(raw):
    """Split SEARXNG_BASE_URL into (clean base, optional basic-auth header).

    Supports https://user:pass@host:port forms (needed when the instance sits
    behind a reverse proxy with basic auth). urllib cannot handle userinfo
    URLs itself (observed: 'pass@host' parsed as port) — extract and send the
    Authorization header explicitly instead.
    """
    base = (raw or "").rstrip("/")
    m = re.match(r"^(https?://)([^@/]*)@(.*)$", base)
    if not m:
        return base, ""
    authorization = "Basic " + base64.b64encode(
        urllib.parse.unquote(m.group(2)).encode()
    ).decode()
    return m.group(1) + m.group(3), authorization


# ── Vertical engines (official keyless APIs) — auto-activated by query intent ──


def engine_wikipedia(ctx):
    query = ctx.get("intl_query") or ctx["query"]
    cjk = bool(re.search(r"[\u4e00-\u9fa5]", query))
    lang = ctx["lang"] if ctx["lang"] in ("zh", "en") else ("zh" if cjk else "en")
    params = {"action": "query", "list": "search", "srsearch": query,
              "format": "json", "srlimit": str(min(ctx["n"], 10))}
    # Wikipedia via slow proxies sits right at the generic timeout — give it 1.5×.
    status, body = retry_http_text(f"https://{lang}.wikipedia.org/w/api.php?{urllib.parse.urlencode(params)}",
                             timeout=max(ctx["timeout"] * 1.5, 12),
                             headers={"accept": "application/json",
                                      "user-agent": DESCRIPTIVE_UA})
    if status != 200:
        raise _http_body_error(status, body)
    items = parse_json(body).get("query", {}).get("search", [])
    return [{"title": r["title"],
             "url": f"https://{lang}.wikipedia.org/wiki/{urllib.parse.quote(str(r['title']).replace(' ', '_'))}",
             "snippet": strip_tags(r.get("snippet", ""))} for r in items]


def engine_stack_exchange(ctx):
    query = ctx.get("intl_query") or ctx["query"]
    params = {"intitle": query, "site": "stackoverflow",
              "pagesize": str(min(ctx["n"], 10))}
    status, body = retry_http_text("https://api.stackexchange.com/2.3/search/excerpts?" + urllib.parse.urlencode(params),
                             timeout=ctx["timeout"], headers={"accept": "application/json"})
    if status != 200:
        raise _http_body_error(status, body)
    items = parse_json(body).get("items", [])
    return [{"title": strip_tags(r["title"]),
             "url": f"https://stackoverflow.com/q/{r['question_id']}",
             "snippet": strip_tags(r.get("excerpt", ""))[:300]}
            for r in items if r.get("question_id") and r.get("title")]


def engine_hn(ctx):
    query = ctx.get("intl_query") or ctx["query"]
    params = {"query": query, "hitsPerPage": str(min(ctx["n"], 10))}
    status, body = retry_http_text("https://hn.algolia.com/api/v1/search?" + urllib.parse.urlencode(params),
                             timeout=ctx["timeout"], headers={"accept": "application/json"})
    if status != 200:
        raise _http_body_error(status, body)
    hits = parse_json(body).get("hits", [])
    out = []
    for r in hits:
        if not r.get("title"):
            continue
        out.append({"title": r["title"],
                    "url": r.get("url") or f"https://news.ycombinator.com/item?id={r['objectID']}",
                    "snippet": strip_tags(r.get("story_text") or r.get("comment_text") or "")[:300]})
    return out


def engine_github(ctx):
    query = ctx.get("intl_query") or ctx["query"]
    params = {"q": query, "per_page": str(min(ctx["n"], 10))}
    status, body = retry_http_text("https://api.github.com/search/repositories?" + urllib.parse.urlencode(params),
                             timeout=ctx["timeout"],
                             headers={"accept": "application/vnd.github+json"})
    if status == 403:
        raise _http_body_error(status, body, "GitHub rate limit (10 searches/min unauthenticated) — cooldown covers")
    if status != 200:
        raise _http_body_error(status, body)
    items = parse_json(body).get("items", [])
    return [{"title": f"{r['full_name']} ⭐{r.get('stargazers_count', 0)}",
             "url": r["html_url"],
             "snippet": (r.get("description") or "")[:300]} for r in items]


def engine_juejin(ctx):
    query = ctx.get("intl_query") or ctx["query"]
    params = {"query": query, "id_type": "0", "cursor": "0",
              "limit": str(min(ctx["n"], 10))}
    status, body = http_text("https://api.juejin.cn/search_api/v1/search?" + urllib.parse.urlencode(params),
                             timeout=ctx["timeout"], headers={"accept": "application/json"})
    if status != 200:
        raise _http_body_error(status, body)
    d = parse_json(body)
    if d.get("err_no") != 0:
        raise RuntimeError(d.get("err_msg") or f"err_no {d.get('err_no')}")
    out = []
    for item in d.get("data") or []:
        info = (item.get("result_model") or {}).get("article_info") or {}
        if not info.get("title"):
            continue
        out.append({"title": info["title"],
                    "url": f"https://juejin.cn/post/{item['result_model']['article_id']}",
                    "snippet": (info.get("brief_content") or "")[:300]})
        if len(out) >= ctx["n"]:
            break
    return out


def _arxiv_query_params(ctx):
    """arXiv query params. An arXiv id is a lookup, not a topic:
    `all:2401.12345` matches nothing, so the id goes through id_list."""
    ident = identify_query(ctx["query"])
    if ident and ident["kind"] == "arxiv":
        return {"id_list": ident["value"], "max_results": "1"}
    query = ctx.get("intl_query") or ctx["query"]
    return {"search_query": f"all:{query}", "max_results": str(min(ctx["n"], 10))}


def engine_arxiv(ctx):
    params = _arxiv_query_params(ctx)
    status, body = http_text("https://export.arxiv.org/api/query?" + urllib.parse.urlencode(params),
                             timeout=ctx["timeout"])
    if status != 200:
        raise _http_body_error(status, body)
    out = []
    for m in re.finditer(r"<entry>([\s\S]*?)</entry>", body):
        entry = m.group(1)
        tm = re.search(r"<title>([\s\S]*?)</title>", entry)
        im = re.search(r"<id>([\s\S]*?)</id>", entry)
        sm = re.search(r"<summary>([\s\S]*?)</summary>", entry)
        title = strip_tags(tm.group(1)) if tm else ""
        ident = (im.group(1) if im else "").strip()
        if not title or not ident.startswith("http"):
            continue
        out.append({"title": title, "url": ident.replace("http://", "https://"),
                    "snippet": (strip_tags(sm.group(1)) if sm else "")[:300]})
    return out


def engine_mwmbl(ctx):
    status, body = retry_http_text("https://api.mwmbl.org/api/v1/search/?s=" + urllib.parse.quote(ctx["query"]),
                             timeout=ctx["timeout"], headers={"accept": "application/json"})
    if status != 200:
        raise _http_body_error(status, body)
    items = parse_json(body) or []
    out = []
    for r in items[: ctx["n"]]:
        if not r.get("url"):
            continue
        title = "".join(f.get("value", "") for f in (r.get("title") or []))
        extract = "".join(f.get("value", "") for f in (r.get("extract") or []))
        out.append({"title": title or r["url"], "url": r["url"], "snippet": extract[:300]})
    return out


# ── Owner-requested expansion (v1.9, probe evidence in engine-notes) ──

# Google Custom Search JSON API — free 100 queries/day, official Google
# results. Needs BOTH GOOGLE_API_KEY and a Programmable Search Engine cx.
def engine_google_cse(ctx):
    cx = ctx["env"].get("GOOGLE_CX")
    if not cx:
        raise RuntimeError("GOOGLE_CX not set — create a search engine at "
                           "programmablesearchengine.google.com and put its id in GOOGLE_CX")
    params = {"key": ctx["env"].get("GOOGLE_API_KEY"), "cx": cx, "q": ctx["query"],
              "num": str(min(max(ctx["n"], 1), 10))}
    if ctx["lang"] == "zh":
        params["hl"] = "zh-CN"
    elif ctx["lang"] == "en":
        params["hl"] = "en"
    date_restrict = tr.google_date_restrict(ctx.get("time"))
    if date_restrict:
        params["dateRestrict"] = date_restrict
    status, body = http_text("https://www.googleapis.com/customsearch/v1?" + urllib.parse.urlencode(params),
                             timeout=ctx["timeout"], headers={"accept": "application/json"})
    if status != 200:
        msg = ""
        # error.message survives shape changes; suppress non-dict JSON (AttributeError)
        # and parse failures alike.
        with contextlib.suppress(RuntimeError, ValueError, AttributeError):
            msg = ": " + str(parse_json(body).get("error", {}).get("message", ""))[:100]
        raise _http_body_error(status, body, f"HTTP {status}{msg}")
    items = parse_json(body).get("items", [])
    return [{"title": r["title"], "url": r["link"], "snippet": (r.get("snippet") or "")[:400]}
            for r in items if r.get("link") and r.get("title")]


# Semantic Scholar Graph API — free, keyless (shared per-IP anonymous pool,
# often 429 from proxy/datacenter exits); a free S2_API_KEY lifts the limit.
def engine_semantic_scholar(ctx):
    params = {"query": ctx["query"], "limit": str(min(ctx["n"], 10)),
              "fields": "title,url,year,venue,citationCount"}
    headers = {"accept": "application/json"}
    if ctx["env"].get("S2_API_KEY"):
        headers["x-api-key"] = ctx["env"]["S2_API_KEY"]
    status, body = http_text("https://api.semanticscholar.org/graph/v1/paper/search?" + urllib.parse.urlencode(params),
                             timeout=ctx["timeout"], headers=headers)
    if status == 429:
        raise _http_body_error(status, body,
                               "Semantic Scholar rate limit (shared anonymous pool) — "
                               "retry later or set S2_API_KEY (free)")
    if status != 200:
        raise _http_body_error(status, body)
    items = parse_json(body).get("data", [])
    out = []
    for r in items:
        if not (r.get("url") and r.get("title")):
            continue
        meta = " · ".join(filter(None, [str(r.get("year", "")), r.get("venue", ""),
            f"{r['citationCount']} citations" if r.get("citationCount") is not None else ""]))
        out.append({"title": r["title"], "url": r["url"], "snippet": meta})
    return out


# Bing News RSS — keyless, CN-reachable. Item links are apiclick.aspx
# wrappers carrying the real target in the url= param (observed 2026-11-09);
# News:Source carries the publisher.


def engine_gitee(ctx):
    params = {"q": ctx["query"], "per_page": str(min(ctx["n"], 10)),
              "access_token": ctx["env"].get("GITEE_TOKEN")}
    status, body = http_text("https://gitee.com/api/v5/search/repositories?" + urllib.parse.urlencode(params),
                             timeout=ctx["timeout"], headers={"accept": "application/json"})
    if status != 200:
        raise _http_body_error(status, body)
    items = parse_json(body) or []
    out = []
    for r in items:
        if not (r.get("html_url") and (r.get("full_name") or r.get("human_name"))):
            continue
        name = r.get("human_name") or r.get("full_name")
        out.append({"title": f"{name} ⭐{r.get('stargazers_count', 0)}",
                    "url": r["html_url"],
                    "snippet": (r.get("description") or "")[:300]})
    return out


def engine_searxng(ctx):
    raw = os.environ.get("SEARXNG_BASE_URL")
    if not raw:
        raise RuntimeError("SEARXNG_BASE_URL not set — see README SearXNG section")
    base, authorization = _searxng_base_and_auth(raw)
    params = {"q": ctx["query"], "format": "json"}
    if ctx["lang"] == "zh":
        params["language"] = "zh-CN"
    elif ctx["lang"] == "en":
        params["language"] = "en"
    time_range = tr.searxng_time_range(ctx.get("time"))
    if time_range:
        params["time_range"] = time_range
    extra = {"accept": "application/json"}
    if authorization:
        extra["authorization"] = authorization
    status, body = http_text(f"{base}/search?{urllib.parse.urlencode(params)}",
                             timeout=ctx["timeout"], direct=True,
                             headers=extra)
    if status == 403:
        raise _http_body_error(status, body,
                               "SearXNG rejected JSON — add 'json' to search.formats in settings.yml")
    if status != 200:
        raise _http_body_error(status, body)
    items = _api_results(body, "SearXNG")[: ctx["n"]]
    out = [{"title": r.get("title") or r["url"], "url": r["url"],
            "snippet": (r.get("content") or "")[:400]}
           for r in items if isinstance(r, dict) and r.get("url")]
    if items and not out:
        raise RuntimeError("no results parsed")
    return out


def engine_csdn(ctx):
    query = ctx.get("intl_query") or ctx["query"]
    params = {"q": query, "t": "blog", "p": "1"}
    status, body = http_text("https://so.csdn.net/api/v3/search?" + urllib.parse.urlencode(params),
                             timeout=ctx["timeout"], direct=True,
                             headers={"accept": "application/json", "referer": "https://www.csdn.net/"})
    if status != 200:
        raise _http_body_error(status, body)
    items = parse_json(body).get("result_vos", [])
    return [{"title": strip_tags(r["title"]), "url": r["url"],
             "snippet": strip_tags(r.get("description", ""))[:300]}
            for r in items[: ctx["n"]] if r.get("url") and r.get("title")]


def _work_venue(work):
    """Journal/venue name, or "" — OpenAlex sends `source: null` for works with
    no host venue, and a plain .get("source", {}) returns that None."""
    source = ((work.get("primary_location") or {}).get("source")) or {}
    return source.get("display_name") or ""


def engine_openalex(ctx):
    query = ctx.get("intl_query") or ctx["query"]
    params = {"search": query, "per-page": str(min(ctx["n"], 10))}
    status, body = retry_http_text("https://api.openalex.org/works?" + urllib.parse.urlencode(params),
                             timeout=ctx["timeout"], headers={"accept": "application/json"})
    if status != 200:
        raise _http_body_error(status, body)
    items = parse_json(body).get("results", [])
    out = []
    for r in items:
        doi_link = (f"https://doi.org/{re.sub(chr(94) + r'https?://doi[.]org/', '', r['doi'])}"
                    if r.get("doi") else r.get("id", ""))
        venue = _work_venue(r)
        out.append({"title": r.get("display_name") or doi_link, "url": doi_link,
                    "snippet": " · ".join(filter(None, [str(r.get("publication_year", "")), venue]))})
    return [r for r in out if r["url"].startswith("http")]


def engine_crossref(ctx):
    query = ctx.get("intl_query") or ctx["query"]
    ident = identify_query(query)
    items = []
    if ident and ident.get("kind") == "doi":
        doi_url = f"https://api.crossref.org/works/{urllib.parse.quote(ident['value'], safe='')}"
        status, body = retry_http_text(doi_url, timeout=ctx["timeout"],
                                       headers={"accept": "application/json"})
        if status not in (200, 404):
            raise _http_body_error(status, body)
        if status == 200:
            msg = parse_json(body).get("message")
            if isinstance(msg, dict):
                items = [msg]
    if not items:
        params = {"query": query, "rows": str(min(ctx["n"], 10))}
        status, body = retry_http_text("https://api.crossref.org/works?" + urllib.parse.urlencode(params),
                                       timeout=ctx["timeout"], headers={"accept": "application/json"})
        if status != 200:
            raise _http_body_error(status, body)
        items = parse_json(body).get("message", {}).get("items", [])
    out = []
    for r in items:
        title = (r.get("title") or [""])[0]
        doi = r.get("DOI", "")
        url = r.get("URL") or (f"https://doi.org/{doi}" if doi else "")
        venue = (r.get("container-title") or [""])[0] or r.get("publisher", "")
        year = ((r.get("issued") or {}).get("date-parts") or [[None]])[0][0] or ""
        out.append({"title": title, "url": url, "snippet": " · ".join(filter(None, [str(year), venue]))})
    return [r for r in out if r["url"] and r["title"]]


def engine_pubmed(ctx):
    query = ctx.get("intl_query") or ctx["query"]
    base = "https://eutils.ncbi.nlm.nih.gov/entrez/eutils"
    params = {"db": "pubmed", "term": query, "retmode": "json", "retmax": str(min(ctx["n"], 10))}
    status, body = retry_http_text(f"{base}/esearch.fcgi?{urllib.parse.urlencode(params)}",
                             timeout=ctx["timeout"], headers={"accept": "application/json"})
    if status != 200:
        raise _http_body_error(status, body, f"esearch HTTP {status}")
    ids = parse_json(body).get("esearchresult", {}).get("idlist", [])
    if not ids:
        return []
    params2 = {"db": "pubmed", "id": ",".join(ids), "retmode": "json"}
    status, body = retry_http_text(f"{base}/esummary.fcgi?{urllib.parse.urlencode(params2)}",
                             timeout=ctx["timeout"], headers={"accept": "application/json"})
    if status != 200:
        raise _http_body_error(status, body, f"esummary HTTP {status}")
    res = parse_json(body).get("result", {})
    out = []
    for uid in res.get("uids", []):
        doc = res[uid]
        out.append({"title": strip_tags(doc.get("title", "")),
                    "url": f"https://pubmed.ncbi.nlm.nih.gov/{uid}/",
                    "snippet": " · ".join(filter(None, [doc.get("pubdate", ""), doc.get("source", "")]))})
    return out


def engine_huggingface(ctx):
    query = ctx.get("intl_query") or ctx["query"]
    params = {"search": query, "limit": str(min(ctx["n"], 10))}
    status, body = retry_http_text("https://huggingface.co/api/models?" + urllib.parse.urlencode(params),
                             timeout=ctx["timeout"], headers={"accept": "application/json"})
    if status != 200:
        raise _http_body_error(status, body)
    items = parse_json(body) or []
    out = []
    for r in items[: ctx["n"]]:
        out.append({"title": r.get("id") or r.get("modelId"),
                    "url": f"https://huggingface.co/{r['id']}",
                    "snippet": " · ".join(filter(None, [r.get("pipeline_tag"),
                        f"{r.get('downloads', 0)} downloads", f"{r.get('likes', 0)} likes"]))})
    return out


# ── Keyless vertical APIs (auto tier) ────────────────────────────────────────
# Every engine here reads an official JSON API, so a shape change raises
# instead of silently returning nothing. All of them agree on the failure
# contract: zero parsed hits means "no results parsed" (the caller benches the
# engine on it), never an empty list that looks like a healthy answer.

_CJK_RE = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]")


def _prefers_zh(ctx):
    return ctx["lang"] == "zh" or bool(_CJK_RE.search(str(ctx.get("query") or "")))


def _rfc3986(s):
    """RFC 3986 path-segment encoder — matches JS encodeURIComponent."""
    return urllib.parse.quote(str(s or ""), safe="-_.~")


def _first_string(v):
    if isinstance(v, list):
        return str(v[0]) if v else ""
    return "" if v is None else str(v)


def _joined_string(v):
    if isinstance(v, list):
        return ", ".join(str(x) for x in v if x is not None and str(x))
    return "" if v is None else str(v)


def engine_mdn(ctx):
    query = ctx.get("intl_query") or ctx["query"]
    locale = "zh-CN" if _prefers_zh(ctx) else "en-US"
    params = {"q": query, "locale": locale, "size": str(ctx["n"])}
    status, body = http_text(
        "https://developer.mozilla.org/api/v1/search?" + urllib.parse.urlencode(params),
        timeout=ctx["timeout"], headers={"accept": "application/json"})
    if status != 200:
        raise _http_body_error(status, body)
    items = parse_json(body).get("documents", [])
    out = []
    for r in items:
        if not (r and r.get("mdn_url") and r.get("title")):
            continue
        url = str(r["mdn_url"])
        if not re.match(r"https?://", url):
            url = "https://developer.mozilla.org" + url
        out.append({"title": str(r["title"]), "url": url,
                    "snippet": safe_text.truncate_text(str(r.get("summary") or ""), 400)})
    if not out:
        raise RuntimeError("no results parsed")
    return out[: ctx["n"]]


_OSV_ID_RE = re.compile(
    r"\b(?:CVE-\d{4}-\d{4,}|GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}|[A-Z]+-\d{4}-\d+)\b",
    re.IGNORECASE)
_OSV_ECOSYSTEMS = {
    "npm": "npm", "pypi": "PyPI", "crates": "crates.io", "crates.io": "crates.io",
    "cargo": "crates.io", "go": "Go", "golang": "Go", "maven": "Maven",
}
_OSV_STOPWORDS = frozenset([
    "package", "packages", "vulnerability", "vulnerabilities", "advisory", "cve", "osv",
])
# OSV's /v1/query rejects a package query with no ecosystem (HTTP 400 "invalid
# query"), so a query that names none is asked against these and merged.
_OSV_DEFAULT_ECOSYSTEMS = ["npm", "PyPI", "crates.io", "Go", "Maven"]


def _osv_package_query(query):
    # ASCII-only tokenisation keeps the two runtimes identical (Python's \w is
    # Unicode-aware, JS's is not) and drops CJK prose like "漏洞".
    ascii_only = re.sub(r"[^\x00-\x7f]", " ", str(query or ""))
    tokens = [re.sub(r"^[^a-z0-9@./-]+|[^a-z0-9@./-]+$", "", t)
              for t in ascii_only.lower().split()]
    tokens = [t for t in tokens if t]
    ecosystem = ""
    kept = []
    for t in tokens:
        eco = _OSV_ECOSYSTEMS.get(t)
        if eco:
            if not ecosystem:
                ecosystem = eco
            continue
        if t in _OSV_STOPWORDS:
            continue
        kept.append(t)
    name = next((t for t in kept if re.search(r"[a-z]", t) and len(t) >= 2), "")
    return name, ecosystem


def _osv_vuln_hit(v):
    vuln_id = str(v.get("id")) if isinstance(v, dict) and v.get("id") else ""
    if not vuln_id:
        return None
    aliases = ", ".join(str(a) for a in (v.get("aliases") or []) if a)
    severity = ", ".join(str(s.get("score")) for s in (v.get("severity") or [])
                         if isinstance(s, dict) and s.get("score"))
    summary = str(v.get("summary") or "")
    sev = severity or ((v.get("database_specific") or {}).get("severity") or "")
    return {
        "title": f"{vuln_id}: {summary}" if summary else vuln_id,
        "url": f"https://osv.dev/vulnerability/{vuln_id}",
        "snippet": safe_text.truncate_text(" · ".join(filter(None, [aliases, sev, summary])), 400),
    }


def engine_osv(ctx):
    raw = str(ctx.get("query") or "")
    ident = _OSV_ID_RE.search(raw)
    if ident:
        vuln_id = ident.group(0)
        status, body = http_text(
            "https://api.osv.dev/v1/vulns/" + urllib.parse.quote(vuln_id, safe=""),
            timeout=ctx["timeout"], headers={"accept": "application/json"})
        if status != 200:
            raise _http_body_error(status, body)
        hit = _osv_vuln_hit(parse_json(body))
        if not hit:
            raise RuntimeError("no results parsed")
        return [hit]
    name, ecosystem = _osv_package_query(ctx.get("intl_query") or ctx["query"])
    if not name:
        raise RuntimeError("no package name in query")
    ecosystems = [ecosystem] if ecosystem else _OSV_DEFAULT_ECOSYSTEMS
    out = []
    seen = set()
    for eco in ecosystems:
        status, body = http_text(
            "https://api.osv.dev/v1/query", method="POST",
            headers={"content-type": "application/json", "accept": "application/json"},
            data=json.dumps({"package": {"name": name, "ecosystem": eco}}, separators=(",", ":")).encode(),
            timeout=ctx["timeout"])
        if status != 200:
            raise _http_body_error(status, body)
        for v in parse_json(body).get("vulns") or []:
            hit = _osv_vuln_hit(v)
            if hit and hit["url"] not in seen:
                seen.add(hit["url"])
                out.append(hit)
    if not out:
        raise RuntimeError("no results parsed")
    return out[: ctx["n"]]


def engine_npm(ctx):
    query = ctx.get("intl_query") or ctx["query"]
    params = {"text": query, "size": str(ctx["n"])}
    status, body = http_text("https://registry.npmjs.org/-/v1/search?" + urllib.parse.urlencode(params),
                             timeout=ctx["timeout"], headers={"accept": "application/json"})
    if status != 200:
        raise _http_body_error(status, body)
    items = parse_json(body).get("objects", [])
    out = []
    for obj in items:
        pkg = (obj or {}).get("package") or {}
        if not pkg.get("name"):
            continue
        name = str(pkg["name"])
        version = pkg.get("version")
        links = pkg.get("links") or {}
        out.append({
            "title": f"{name}@{version}" if version else name,
            "url": links.get("npm") or f"https://www.npmjs.com/package/{name}",
            "snippet": safe_text.truncate_text(str(pkg.get("description") or ""), 400),
        })
    if not out:
        raise RuntimeError("no results parsed")
    return out[: ctx["n"]]


def engine_crates(ctx):
    query = ctx.get("intl_query") or ctx["query"]
    params = {"q": query, "per_page": str(ctx["n"])}
    # crates.io 403s requests that do not identify a real client (their crawler
    # policy) — the descriptive UA is a hard requirement, not a nicety.
    status, body = http_text("https://crates.io/api/v1/crates?" + urllib.parse.urlencode(params),
                             timeout=ctx["timeout"],
                             headers={"accept": "application/json", "user-agent": DESCRIPTIVE_UA})
    if status != 200:
        raise _http_body_error(status, body)
    items = parse_json(body).get("crates", [])
    out = []
    for c in items:
        if not (c and c.get("name")):
            continue
        name = str(c["name"])
        version = c.get("max_version")
        out.append({
            "title": f"{name} v{version}" if version else name,
            "url": f"https://crates.io/crates/{name}",
            "snippet": safe_text.truncate_text(
                " · ".join(filter(None, [f"{c.get('downloads') or 0} downloads",
                                         str(c.get("description") or "")])), 400),
        })
    if not out:
        raise RuntimeError("no results parsed")
    return out[: ctx["n"]]


def engine_dockerhub(ctx):
    query = ctx.get("intl_query") or ctx["query"]
    params = {"query": query, "page_size": str(ctx["n"])}
    status, body = http_text("https://hub.docker.com/v2/search/repositories/?"
                             + urllib.parse.urlencode(params),
                             timeout=ctx["timeout"], headers={"accept": "application/json"})
    if status != 200:
        raise _http_body_error(status, body)
    items = parse_json(body).get("results", [])
    out = []
    for r in items:
        if not (r and r.get("repo_name")):
            continue
        name = str(r["repo_name"])
        # A bare name is a Docker Official Image; namespaced repos are /r/.
        url = (f"https://hub.docker.com/r/{name}" if "/" in name
               else f"https://hub.docker.com/_/{name}")
        out.append({
            "title": name,
            "url": url,
            "snippet": safe_text.truncate_text(
                " · ".join(filter(None, [f"{r.get('star_count') or 0} stars",
                                         f"{r.get('pull_count') or 0} pulls",
                                         str(r.get("short_description") or "")])), 400),
        })
    if not out:
        raise RuntimeError("no results parsed")
    return out[: ctx["n"]]


def _devto_tag(query):
    # dev.to tags are lowercase alphanumerics; a Chinese or prose query would
    # 404 the tag lookup, so fall back to the untagged front page instead.
    ascii_only = re.sub(r"[^\x00-\x7f]", " ", str(query or ""))
    for t in re.split(r"[^a-z0-9]+", ascii_only.lower()):
        if len(t) >= 2 and re.search(r"[a-z]", t):
            return t
    return ""


def engine_devto(ctx):
    tag = _devto_tag(ctx.get("intl_query") or ctx["query"])
    params = {"tag": tag, "per_page": str(ctx["n"])} if tag else {"per_page": str(ctx["n"])}
    status, body = http_text("https://dev.to/api/articles?" + urllib.parse.urlencode(params),
                             timeout=ctx["timeout"], headers={"accept": "application/json"})
    if status != 200:
        raise _http_body_error(status, body)
    items = parse_json(body)
    out = []
    for a in items if isinstance(items, list) else []:
        if not (a and a.get("title") and a.get("url")):
            continue
        tags = ", ".join(str(t) for t in (a.get("tag_list") or []))
        out.append({
            "title": str(a["title"]),
            "url": str(a["url"]),
            "snippet": safe_text.truncate_text(
                " · ".join(filter(None, [str(a.get("description") or ""), tags,
                                         f"{a.get('positive_reactions_count') or 0} reactions"])), 400),
        })
    if not out:
        raise RuntimeError("no results parsed")
    return out[: ctx["n"]]


def engine_zenodo(ctx):
    query = ctx.get("intl_query") or ctx["query"]
    params = {"q": query, "size": str(ctx["n"])}
    status, body = http_text("https://zenodo.org/api/records?" + urllib.parse.urlencode(params),
                             timeout=ctx["timeout"], headers={"accept": "application/json"})
    if status != 200:
        raise _http_body_error(status, body)
    items = (parse_json(body).get("hits") or {}).get("hits", [])
    out = []
    for r in items:
        md = (r or {}).get("metadata") or {}
        creators = ", ".join(str(c.get("name")) for c in (md.get("creators") or [])
                             if isinstance(c, dict) and c.get("name"))
        record_id = "" if (r or {}).get("id") is None else str(r["id"])
        link = ((r or {}).get("links") or {}).get("self_html") \
            or f"https://zenodo.org/records/{record_id}"
        hit = {
            "title": str(md.get("title") or ""),
            "url": str(link),
            "snippet": safe_text.truncate_text(
                " · ".join(filter(None, [creators, str(md.get("doi") or ""),
                                         strip_tags(str(md.get("description") or ""))])), 400),
        }
        if hit["title"] and re.match(r"https?://", hit["url"]):
            out.append(hit)
    if not out:
        raise RuntimeError("no results parsed")
    return out[: ctx["n"]]


def engine_doaj(ctx):
    query = ctx.get("intl_query") or ctx["query"]
    params = {"pageSize": str(ctx["n"])}
    status, body = http_text(
        f"https://doaj.org/api/search/articles/{_rfc3986(query)}?"
        + urllib.parse.urlencode(params),
        timeout=ctx["timeout"], headers={"accept": "application/json"})
    if status != 200:
        raise _http_body_error(status, body)
    items = parse_json(body).get("results", [])
    out = []
    for r in items:
        bib = (r or {}).get("bibjson") or {}
        links = bib.get("link") if isinstance(bib.get("link"), list) else []
        link = (links[0].get("url") if links and isinstance(links[0], dict) else None) \
            or f"https://doaj.org/article/{(r or {}).get('id') or ''}"
        journal = ((bib.get("journal") or {}).get("title")) or ""
        authors = ", ".join(str(a.get("name")) for a in (bib.get("author") or [])
                            if isinstance(a, dict) and a.get("name"))
        hit = {
            "title": str(bib.get("title") or ""),
            "url": str(link),
            "snippet": safe_text.truncate_text(
                " · ".join(filter(None, [str(bib.get("year") or ""), journal, authors,
                                         strip_tags(str(bib.get("abstract") or ""))])), 400),
        }
        if hit["title"] and re.match(r"https?://", hit["url"]):
            out.append(hit)
    if not out:
        raise RuntimeError("no results parsed")
    return out[: ctx["n"]]


def engine_archive(ctx):
    query = ctx.get("intl_query") or ctx["query"]
    params = {"q": query, "output": "json", "rows": str(ctx["n"])}
    status, body = http_text("https://archive.org/advancedsearch.php?" + urllib.parse.urlencode(params),
                             timeout=ctx["timeout"], headers={"accept": "application/json"})
    if status != 200:
        raise _http_body_error(status, body)
    docs = (parse_json(body).get("response") or {}).get("docs", [])
    out = []
    for d in docs:
        if not (d and d.get("identifier")):
            continue
        ident = str(d["identifier"])
        out.append({
            "title": _first_string(d.get("title")) or ident,
            "url": f"https://archive.org/details/{ident}",
            "snippet": safe_text.truncate_text(
                " · ".join(filter(None, [str(d.get("year") or ""),
                                         _joined_string(d.get("creator")),
                                         strip_tags(_joined_string(d.get("description")))])), 400),
        })
    if not out:
        raise RuntimeError("no results parsed")
    return out[: ctx["n"]]


# ── Keyless vertical APIs, 2026-12 batch (auto tier) ──────────────────────────
# Mirrors engines/api.mjs. The maintainer pinned four behaviours here: bilibili
# is direct-only, single-shot and benches >= 15 min on -412; maven reranks exact
# artifact names and stamps the index date in the snippet; cdnjs reranks exact
# library names; scaff is English-only with an adult-host filter and stays
# backup.

_BILIBILI_BLOCK_MS = 15 * 60 * 1000


def engine_bilibili(ctx):
    query = ctx.get("intl_query") or ctx["query"]
    params = {"search_type": "video", "keyword": query}
    status, body = http_text(
        "https://api.bilibili.com/x/web-interface/search/type?" + urllib.parse.urlencode(params),
        timeout=ctx["timeout"],
        headers={"accept": "application/json", "referer": "https://www.bilibili.com/"})
    parsed = None
    if isinstance(body, str) and body.lstrip().startswith("{"):
        try:
            parsed = json.loads(body)
        except ValueError:
            parsed = None
    if status == 412 or (isinstance(parsed, dict) and parsed.get("code") == -412):
        err = RuntimeError("blocked by bilibili anti-bot (HTTP 412)")
        err.status = 412
        err.reset_ms = _BILIBILI_BLOCK_MS
        raise err
    if status != 200:
        raise _http_body_error(status, body)
    if not isinstance(parsed, dict):
        parsed = parse_json(body)
    if parsed.get("code") != 0:
        raise RuntimeError(f"bilibili error {parsed.get('code')}: {parsed.get('message') or ''}")
    data = parsed.get("data") if isinstance(parsed.get("data"), dict) else {}
    items = data.get("result") if isinstance(data.get("result"), list) else []
    out = []
    for r in items:
        if not isinstance(r, dict):
            continue
        raw = str(r.get("arcurl") or "")
        if raw:
            url = re.sub(r"^http://", "https://", raw)
        else:
            url = f"https://www.bilibili.com/video/{r['bvid']}" if r.get("bvid") else ""
        try:
            play = int(r.get("play") or 0)
        except (TypeError, ValueError):
            play = 0
        hit = {
            "title": strip_tags(str(r.get("title") or "")),
            "url": url,
            "snippet": safe_text.truncate_text(" · ".join(filter(None, [
                str(r.get("author") or ""),
                str(r.get("typename") or ""),
                f"{play} 播放" if play > 0 else "",
                str(r.get("duration") or ""),
                strip_tags(str(r.get("description") or "")),
            ])), 400),
        }
        if hit["title"] and re.match(r"https?://", hit["url"]):
            out.append(hit)
    if not out:
        raise RuntimeError("no results parsed")
    return out[: ctx["n"]]


def engine_gitlab(ctx):
    query = ctx.get("intl_query") or ctx["query"]
    params = {"search": query, "order_by": "star_count", "sort": "desc",
              "per_page": str(ctx["n"])}
    status, body = http_text("https://gitlab.com/api/v4/projects?" + urllib.parse.urlencode(params),
                             timeout=ctx["timeout"], headers={"accept": "application/json"})
    if status != 200:
        raise _http_body_error(status, body)
    data = parse_json(body)
    items = data if isinstance(data, list) else []
    out = []
    for r in items:
        if not (isinstance(r, dict) and r.get("web_url")
                and (r.get("path_with_namespace") or r.get("name"))):
            continue
        out.append({
            "title": str(r.get("path_with_namespace") or r.get("name")),
            "url": str(r["web_url"]),
            "snippet": safe_text.truncate_text(" · ".join(filter(None, [
                f"{int(r.get('star_count') or 0)} stars",
                f"{int(r.get('forks_count') or 0)} forks",
                safe_text.one_line(str(r.get("description") or "")),
            ])), 400),
        })
    if not out:
        raise RuntimeError("no results parsed")
    return out[: ctx["n"]]


def engine_gopkg(ctx):
    query = ctx.get("intl_query") or ctx["query"]
    params = {"q": query, "limit": str(ctx["n"])}
    status, body = http_text("https://pkg.go.dev/v1/search?" + urllib.parse.urlencode(params),
                             timeout=ctx["timeout"], headers={"accept": "application/json"})
    if status != 200:
        raise _http_body_error(status, body)
    data = parse_json(body)
    items = data.get("items") if isinstance(data, dict) else None
    out = []
    for r in items or []:
        if not (isinstance(r, dict) and r.get("packagePath")):
            continue
        counts = r.get("importedByCounts") if isinstance(r.get("importedByCounts"), dict) else {}
        imported = f"{counts['packages']} importers" if counts.get("packages") is not None else ""
        hit = {
            "title": str(r["packagePath"]),
            "url": f"https://pkg.go.dev/{r['packagePath']}",
            "snippet": safe_text.truncate_text(" · ".join(filter(None, [
                str(r.get("synopsis") or ""), str(r.get("version") or ""), imported])), 400),
        }
        if hit["title"] and re.match(r"https?://", hit["url"]):
            out.append(hit)
    if not out:
        raise RuntimeError("no results parsed")
    return out[: ctx["n"]]


def _maven_rank(d, q):
    g = str(d.get("g") or "").lower()
    a = str(d.get("a") or "").lower()
    ident = str(d.get("id") or "").lower()
    if ident and ident == q:
        return 0
    if a == q and g == q:
        return 1
    if a == q:
        return 2
    if g == q:
        return 3
    return 4


def maven_order_docs(docs, query):
    """Stable reorder: exact artifact (or group / group:artifact) matches first."""
    q = str(query or "").strip().lower()
    return [x[1] for x in sorted(enumerate(docs), key=lambda p: (_maven_rank(p[1], q), p[0]))]


def _exact_name_first(items, query, field):
    """Stable reorder: items whose `field` equals the query (case-insensitive) first."""
    q = str(query or "").strip().lower()
    if not q:
        return list(items)
    exact, rest = [], []
    for it in items:
        v = str((it.get(field) if isinstance(it, dict) else None) or "").strip().lower()
        (exact if v == q else rest).append(it)
    return exact + rest


def engine_maven(ctx):
    query = ctx.get("intl_query") or ctx["query"]
    params = {"q": query, "rows": str(max(ctx["n"] * 3, 30)), "wt": "json"}
    status, body = http_text("https://search.maven.org/solrsearch/select?" + urllib.parse.urlencode(params),
                             timeout=ctx["timeout"], headers={"accept": "application/json"})
    if status != 200:
        raise _http_body_error(status, body)
    data = parse_json(body)
    resp = data.get("response") if isinstance(data, dict) else None
    docs = [d for d in ((resp or {}).get("docs") or [])
            if isinstance(d, dict) and (d.get("id") or d.get("a"))]
    out = []
    for d in maven_order_docs(docs, query):
        g = str(d.get("g") or "")
        a = str(d.get("a") or "")
        ident = str(d.get("id") or (f"{g}:{a}" if g and a else a))
        ts = d.get("timestamp")
        day = ""
        if isinstance(ts, (int, float)) and ts > 0:
            day = datetime.datetime.fromtimestamp(
                ts / 1000, tz=datetime.timezone.utc).strftime("%Y-%m-%d")
        hit = {
            "title": ident,
            "url": f"https://search.maven.org/artifact/{g}/{a}" if g and a else "",
            "snippet": safe_text.truncate_text(" · ".join(filter(None, [
                f"latest {d.get('latestVersion')}" if d.get("latestVersion") else "",
                f"{d.get('versionCount')} versions" if d.get("versionCount") is not None else "",
                f"index {day}" if day else "",
            ])), 400),
        }
        if hit["title"] and re.match(r"https?://", hit["url"]):
            out.append(hit)
    if not out:
        raise RuntimeError("no results parsed")
    return out[: ctx["n"]]


def _nuget_search_endpoint(ctx):
    status, body = http_text("https://api.nuget.org/v3/index.json",
                             timeout=ctx["timeout"], headers={"accept": "application/json"})
    if status != 200:
        raise _http_body_error(status, body)
    data = parse_json(body)
    resources = [r for r in ((data.get("resources") if isinstance(data, dict) else None) or [])
                 if isinstance(r, dict) and r.get("@id")]
    svc = next((r for r in resources if r.get("@type") == "SearchQueryService"), None)
    if svc is None:
        svc = next((r for r in resources
                    if str(r.get("@type") or "").startswith("SearchQueryService")), None)
    if svc is None:
        raise RuntimeError("nuget service index has no SearchQueryService")
    return str(svc["@id"])


def engine_nuget(ctx):
    endpoint = _nuget_search_endpoint(ctx)
    params = {"q": ctx.get("intl_query") or ctx["query"], "take": str(ctx["n"])}
    sep = "&" if "?" in endpoint else "?"
    status, body = http_text(f"{endpoint}{sep}{urllib.parse.urlencode(params)}",
                             timeout=ctx["timeout"], headers={"accept": "application/json"})
    if status != 200:
        raise _http_body_error(status, body)
    data = parse_json(body)
    items = data.get("data") if isinstance(data, dict) else None
    out = []
    for r in items or []:
        if not (isinstance(r, dict) and r.get("id")):
            continue
        title = (f"{r['title']} ({r['id']})"
                 if r.get("title") and r.get("title") != r["id"] else str(r["id"]))
        out.append({
            "title": title,
            "url": f"https://www.nuget.org/packages/{r['id']}",
            "snippet": safe_text.truncate_text(" · ".join(filter(None, [
                f"v{r['version']}" if r.get("version") else "",
                f"{r['totalDownloads']} downloads" if r.get("totalDownloads") is not None else "",
                safe_text.one_line(str(r.get("description") or "")),
            ])), 400),
        })
    if not out:
        raise RuntimeError("no results parsed")
    return out[: ctx["n"]]


def engine_rubygems(ctx):
    query = ctx.get("intl_query") or ctx["query"]
    params = {"query": query}
    status, body = http_text("https://rubygems.org/api/v1/search.json?" + urllib.parse.urlencode(params),
                             timeout=ctx["timeout"], headers={"accept": "application/json"})
    if status != 200:
        raise _http_body_error(status, body)
    data = parse_json(body)
    items = data if isinstance(data, list) else []
    out = []
    for r in items:
        if not (isinstance(r, dict) and r.get("name")):
            continue
        hit = {
            "title": str(r["name"]),
            "url": str(r.get("project_uri") or f"https://rubygems.org/gems/{r['name']}"),
            "snippet": safe_text.truncate_text(" · ".join(filter(None, [
                f"v{r['version']}" if r.get("version") else "",
                f"{r['downloads']} downloads" if r.get("downloads") is not None else "",
                safe_text.one_line(str(r.get("info") or "")),
            ])), 400),
        }
        if hit["title"] and re.match(r"https?://", hit["url"]):
            out.append(hit)
    if not out:
        raise RuntimeError("no results parsed")
    return out[: ctx["n"]]


def engine_packagist(ctx):
    query = ctx.get("intl_query") or ctx["query"]
    params = {"q": query}
    status, body = http_text("https://packagist.org/search.json?" + urllib.parse.urlencode(params),
                             timeout=ctx["timeout"], headers={"accept": "application/json"})
    if status != 200:
        raise _http_body_error(status, body)
    data = parse_json(body)
    items = data.get("results") if isinstance(data, dict) else None
    out = []
    for r in items or []:
        if not (isinstance(r, dict) and r.get("name")):
            continue
        hit = {
            "title": str(r["name"]),
            "url": str(r.get("url") or f"https://packagist.org/packages/{r['name']}"),
            "snippet": safe_text.truncate_text(" · ".join(filter(None, [
                f"{r['downloads']} downloads" if r.get("downloads") is not None else "",
                f"{r['favers']} favers" if r.get("favers") is not None else "",
                safe_text.one_line(str(r.get("description") or "")),
            ])), 400),
        }
        if hit["title"] and re.match(r"https?://", hit["url"]):
            out.append(hit)
    if not out:
        raise RuntimeError("no results parsed")
    return out[: ctx["n"]]


def engine_cdnjs(ctx):
    query = ctx.get("intl_query") or ctx["query"]
    params = {"search": query, "fields": "name,description,version",
              "limit": str(max(ctx["n"], 20))}
    status, body = http_text("https://api.cdnjs.com/libraries?" + urllib.parse.urlencode(params),
                             timeout=ctx["timeout"], headers={"accept": "application/json"})
    if status != 200:
        raise _http_body_error(status, body)
    data = parse_json(body)
    items = [r for r in ((data.get("results") if isinstance(data, dict) else None) or [])
             if isinstance(r, dict) and r.get("name")]
    out = []
    for r in _exact_name_first(items, query, "name"):
        out.append({
            "title": str(r["name"]),
            "url": f"https://cdnjs.com/libraries/{r['name']}",
            "snippet": safe_text.truncate_text(" · ".join(filter(None, [
                str(r.get("version") or ""),
                safe_text.one_line(str(r.get("description") or "")),
            ])), 400),
        })
    if not out:
        raise RuntimeError("no results parsed")
    return out[: ctx["n"]]


# ArtifactHub repository kind enum (artifacthub/pkg/hub/repo.go GetKindName).
_AH_KINDS = {
    0: "helm", 1: "falco", 2: "opa", 3: "olm", 4: "tbaction", 5: "krew",
    6: "helm-plugin", 7: "tekton-task", 8: "keda-scaler", 9: "coredns", 10: "keptn",
    11: "tekton-pipeline", 12: "container", 13: "kubewarden", 14: "gatekeeper", 15: "kyverno",
    16: "knative-client-plugin", 17: "backstage", 18: "argo-template", 19: "kubearmor", 20: "kcl",
    21: "headlamp", 22: "inspektor-gadget", 23: "tekton-stepaction", 24: "meshery", 25: "opencost",
    26: "radius", 27: "bootc", 28: "kagent",
}


def engine_artifacthub(ctx):
    query = ctx.get("intl_query") or ctx["query"]
    params = {"ts_query_web": query, "limit": str(ctx["n"])}
    status, body = http_text(
        "https://artifacthub.io/api/v1/packages/search?" + urllib.parse.urlencode(params),
        timeout=ctx["timeout"], headers={"accept": "application/json"})
    if status != 200:
        raise _http_body_error(status, body)
    data = parse_json(body)
    items = data.get("packages") if isinstance(data, dict) else None
    out = []
    for r in items or []:
        if not (isinstance(r, dict) and r.get("name")):
            continue
        repo = r.get("repository") if isinstance(r.get("repository"), dict) else {}
        repo_name = str(repo.get("name") or "")
        kind = repo.get("kind")
        kind_name = _AH_KINDS.get(kind) if isinstance(kind, int) else None
        if not (kind_name and repo_name):
            continue
        out.append({
            "title": str(r["name"]),
            "url": f"https://artifacthub.io/packages/{kind_name}/{repo_name}/{r['name']}",
            "snippet": safe_text.truncate_text(" · ".join(filter(None, [
                repo_name,
                f"v{r['version']}" if r.get("version") else "",
                f"app {r['app_version']}" if r.get("app_version") else "",
                f"{r['stars']} stars" if r.get("stars") is not None else "",
                safe_text.one_line(str(r.get("description") or "")),
            ])), 400),
        })
    if not out:
        raise RuntimeError("no results parsed")
    return out[: ctx["n"]]


def engine_europepmc(ctx):
    query = ctx.get("intl_query") or ctx["query"]
    params = {"query": query, "format": "json", "pageSize": str(ctx["n"]),
              "resultType": "lite"}
    status, body = http_text(
        "https://www.ebi.ac.uk/europepmc/webservices/rest/search?" + urllib.parse.urlencode(params),
        timeout=ctx["timeout"], headers={"accept": "application/json"})
    if status != 200:
        raise _http_body_error(status, body)
    data = parse_json(body)
    result_list = data.get("resultList") if isinstance(data, dict) else None
    items = (result_list or {}).get("result") if isinstance(result_list, dict) else None
    out = []
    for r in items or []:
        if not (isinstance(r, dict) and r.get("title")
                and (r.get("id") or r.get("pmid") or r.get("doi"))):
            continue
        ident = str(r.get("id") or r.get("pmid") or "")
        url = (f"https://doi.org/{r['doi']}" if r.get("doi")
               else f"https://europepmc.org/article/{r.get('source') or 'MED'}/{ident}")
        out.append({
            "title": strip_tags(str(r["title"])),
            "url": url,
            "snippet": safe_text.truncate_text(" · ".join(filter(None, [
                str(r.get("authorString") or ""),
                str(r.get("journalTitle") or ""),
                str(r.get("pubYear") or ""),
                f"doi:{r['doi']}" if r.get("doi") else "",
            ])), 400),
        })
    if not out:
        raise RuntimeError("no results parsed")
    return out[: ctx["n"]]


def engine_openlibrary(ctx):
    query = ctx.get("intl_query") or ctx["query"]
    params = {"q": query, "limit": str(ctx["n"])}
    status, body = http_text("https://openlibrary.org/search.json?" + urllib.parse.urlencode(params),
                             timeout=ctx["timeout"], headers={"accept": "application/json"})
    if status != 200:
        raise _http_body_error(status, body)
    data = parse_json(body)
    docs = data.get("docs") if isinstance(data, dict) else None
    out = []
    for r in docs or []:
        if not (isinstance(r, dict) and r.get("title") and r.get("key")):
            continue
        key = str(r["key"])
        url = key if re.match(r"https?://", key) else f"https://openlibrary.org{key}"
        out.append({
            "title": str(r["title"]),
            "url": url,
            "snippet": safe_text.truncate_text(" · ".join(filter(None, [
                _joined_string(r.get("author_name")),
                str(r["first_publish_year"]) if r.get("first_publish_year") else "",
                f"{r['edition_count']} editions" if r.get("edition_count") is not None else "",
            ])), 400),
        })
    if not out:
        raise RuntimeError("no results parsed")
    return out[: ctx["n"]]


# ── Keyless backups, 2026-12 batch (opt-in tier) ──────────────────────────────

_SCAFF_BAD_HOST_RE = re.compile(
    r"porn|xxx|hentai|onlyfans|xvideos|xnxx|redtube|youporn|chaturbate|spankbang|eporner"
    r"|(?:^|\.)(?:sex|adult|nsfw)\.", re.I)


def scaff_url_allowed(url):
    """Adult/spam host filter for scaff (Chinese queries leaked pornpics.com in the probe)."""
    try:
        host = (urllib.parse.urlsplit(str(url)).hostname or "").lower()
    except ValueError:
        return False
    if not host:
        return False
    return not _SCAFF_BAD_HOST_RE.search(host)


def engine_scaff(ctx):
    if _prefers_zh(ctx):
        raise RuntimeError("scaff only serves English queries")
    query = ctx.get("intl_query") or ctx["query"]
    params = {"q": query, "num": str(ctx["n"])}
    status, body = http_text("https://search.scaff.dev/api/search?" + urllib.parse.urlencode(params),
                             timeout=ctx["timeout"], headers={"accept": "application/json"})
    if status != 200:
        raise _http_body_error(status, body)
    data = parse_json(body)
    items = data.get("results") if isinstance(data, dict) else None
    out = []
    for r in items or []:
        if not (isinstance(r, dict) and r.get("title")
                and re.match(r"https?://", str(r.get("url") or ""))
                and scaff_url_allowed(r.get("url"))):
            continue
        out.append({
            "title": strip_tags(str(r["title"])),
            "url": str(r["url"]),
            "snippet": safe_text.truncate_text(safe_text.one_line(str(r.get("snippet") or "")), 400),
        })
    if not out:
        raise RuntimeError("no results parsed")
    return out[: ctx["n"]]


def parse_contextdev(ctx, body):
    """Parse context.dev's plain-text answer: "[N] Title: … / URL Source: … / Description: …"."""
    out = []
    cur = None
    lines = str(body).replace("\r\n", "\n").replace("\r", "\n").split("\n")
    for line in lines:
        m = re.match(r"^\[(\d+)\] Title:\s*(.*)$", line)
        if m:
            cur = {"title": m.group(2).strip(), "url": "", "snippet": "", "desc": False}
            out.append(cur)
            continue
        if cur is None:
            continue
        m = re.match(r"^\[(\d+)\] URL Source:\s*(\S+)", line)
        if m:
            cur["url"] = m.group(2)
            continue
        m = re.match(r"^\[(\d+)\] Description:\s*(.*)$", line)
        if m:
            cur["snippet"] = m.group(2).strip()
            cur["desc"] = True
            continue
        if cur["desc"] and len(cur["snippet"]) < 400:
            t = line.strip()
            if t and not re.match(r"^\[\d+\]", t):
                cur["snippet"] += " " + t
    hits = []
    for h in out:
        if not (h["title"] and re.match(r"https?://", h["url"])):
            continue
        hits.append({
            "title": strip_tags(h["title"]),
            "url": h["url"],
            "snippet": safe_text.truncate_text(safe_text.one_line(strip_tags(h["snippet"])), 400),
        })
    if not hits:
        raise RuntimeError("no results parsed")
    return hits[: ctx["n"]]


def engine_contextdev(ctx):
    query = ctx.get("intl_query") or ctx["query"]
    path = urllib.parse.quote_plus(query)
    status, body = http_text(f"https://s.context.dev/{path}",
                             timeout=ctx["timeout"], headers={"accept": "text/plain"})
    if status != 200:
        raise _http_body_error(status, body)
    return parse_contextdev(ctx, body)
