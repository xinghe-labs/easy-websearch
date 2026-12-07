"""API and MCP engines — everything that answers with JSON, not a SERP page.

Mirrors engines/api.mjs. Key-gated providers whose request shape is simple
enough live here; the long tail of key-only providers is in extra_engines.py.
"""
import base64
import contextlib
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
        raise RuntimeError(f"HTTP {status}")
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
        raise RuntimeError(f"HTTP {status}")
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
        raise RuntimeError(f"HTTP {status}")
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
        raise RuntimeError("Parallel MCP rate limit (free tier) — retry later or set PARALLEL_API_KEY")
    if status != 200:
        raise RuntimeError(f"HTTP {status}")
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
        raise RuntimeError("degoog instance protects /api/search — set DEGOOG_API_KEY or DEGOOG_URL")
    if status == 429:
        raise RuntimeError("degoog rate limit (public instance) — retry later or set DEGOOG_API_KEY")
    if status != 200:
        raise RuntimeError(f"HTTP {status}")
    items = parse_json(body).get("results", []) or []
    out = [{"title": r["title"], "url": r["url"], "snippet": str(r.get("snippet") or "")[:400]}
           for r in items if r.get("url") and r.get("title")]
    if not out:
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
        raise RuntimeError("MCP rate limit (429) — retry later")
    if status != 200:
        raise RuntimeError(f"HTTP {status}")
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
        raise RuntimeError("Exa MCP rate limit (free tier) — retry later or set EXA_API_KEY")
    if status != 200:
        raise RuntimeError(f"HTTP {status}")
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
        raise RuntimeError(f"HTTP {status}")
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
        raise RuntimeError(f"HTTP {status}")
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
        raise RuntimeError(f"HTTP {status}")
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
        raise RuntimeError(f"HTTP {status}")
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
        raise RuntimeError(f"HTTP {status}")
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
        raise RuntimeError(f"HTTP {status}")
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
        raise RuntimeError(f"HTTP {status}")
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
        raise RuntimeError(f"HTTP {status}")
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
        raise RuntimeError(f"HTTP {status}")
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
        raise RuntimeError(f"HTTP {status}")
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
        raise RuntimeError("GitHub rate limit (10 searches/min unauthenticated) — cooldown covers")
    if status != 200:
        raise RuntimeError(f"HTTP {status}")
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
        raise RuntimeError(f"HTTP {status}")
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
        raise RuntimeError(f"HTTP {status}")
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
        raise RuntimeError(f"HTTP {status}")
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
        raise RuntimeError(f"HTTP {status}{msg}")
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
        raise RuntimeError("Semantic Scholar rate limit (shared anonymous pool) — "
                           "retry later or set S2_API_KEY (free)")
    if status != 200:
        raise RuntimeError(f"HTTP {status}")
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
        raise RuntimeError(f"HTTP {status}")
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
        raise RuntimeError("SearXNG rejected JSON — add 'json' to search.formats in settings.yml")
    if status != 200:
        raise RuntimeError(f"HTTP {status}")
    items = parse_json(body).get("results", [])[: ctx["n"]]
    return [{"title": r.get("title") or r["url"], "url": r["url"],
             "snippet": (r.get("content") or "")[:400]} for r in items if r.get("url")]


def engine_csdn(ctx):
    query = ctx.get("intl_query") or ctx["query"]
    params = {"q": query, "t": "blog", "p": "1"}
    status, body = http_text("https://so.csdn.net/api/v3/search?" + urllib.parse.urlencode(params),
                             timeout=ctx["timeout"], direct=True,
                             headers={"accept": "application/json", "referer": "https://www.csdn.net/"})
    if status != 200:
        raise RuntimeError(f"HTTP {status}")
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
        raise RuntimeError(f"HTTP {status}")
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
        if status == 200:
            msg = parse_json(body).get("message")
            if isinstance(msg, dict):
                items = [msg]
    if not items:
        params = {"query": query, "rows": str(min(ctx["n"], 10))}
        status, body = retry_http_text("https://api.crossref.org/works?" + urllib.parse.urlencode(params),
                                       timeout=ctx["timeout"], headers={"accept": "application/json"})
        if status != 200:
            raise RuntimeError(f"HTTP {status}")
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
        raise RuntimeError(f"esearch HTTP {status}")
    ids = parse_json(body).get("esearchresult", {}).get("idlist", [])
    if not ids:
        return []
    params2 = {"db": "pubmed", "id": ",".join(ids), "retmode": "json"}
    status, body = retry_http_text(f"{base}/esummary.fcgi?{urllib.parse.urlencode(params2)}",
                             timeout=ctx["timeout"], headers={"accept": "application/json"})
    if status != 200:
        raise RuntimeError(f"esummary HTTP {status}")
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
        raise RuntimeError(f"HTTP {status}")
    items = parse_json(body) or []
    out = []
    for r in items[: ctx["n"]]:
        out.append({"title": r.get("id") or r.get("modelId"),
                    "url": f"https://huggingface.co/{r['id']}",
                    "snippet": " · ".join(filter(None, [r.get("pipeline_tag"),
                        f"{r.get('downloads', 0)} downloads", f"{r.get('likes', 0)} likes"]))})
    return out
