"""Extra search providers — the key-gated half of the catalogue.

Mirrors scripts/extra-engines.mjs. Every engine here needs an API key; without
one it reports SKIP in doctor and never runs.

Contracts were taken from the provider implementations in pi-web-access (the
built-in web_search tool) so the request bodies match what actually works.
None of these can be exercised without the matching key, so they are implemented
but unverified against the live API. Each one fails with a clear "key not set" /
"auth rejected" message rather than crashing.
"""
import base64
import calendar
import json
import os
import re
import time
import urllib.parse

import time_range as tr
from safe_text import truncate_text

MIN_TIMEOUT = 12


def _trim(value, limit=400):
    text = re.sub(r"\s+", " ", str(value if value is not None else "")).strip()
    return truncate_text(text, limit, marker="")


def _normalize(item):
    if not isinstance(item, dict):
        return None
    url = item.get("url") or item.get("link") or item.get("href") or item.get("source_url")
    if not isinstance(url, str) or not re.match(r"^https?://", url):
        return None
    title = item.get("title") or item.get("name") or item.get("heading") or url
    snippet = (item.get("snippet") or item.get("description") or item.get("content")
               or item.get("summary") or item.get("excerpt") or "")
    return {"title": _trim(title, 200), "url": url, "snippet": _trim(snippet)}


def _walk(node, out, limit, depth=0):
    if len(out) >= limit or depth > 6 or node is None:
        return out
    if isinstance(node, list):
        for value in node:
            _walk(value, out, limit, depth + 1)
        return out
    if not isinstance(node, dict):
        return out
    item = _normalize(node)
    if item:
        out.append(item)
        return out
    for value in node.values():
        _walk(value, out, limit, depth + 1)
    return out


ZHIHU_MCP_URL = "https://developer.zhihu.com/api/mcp/v1"
YANDEX_URL = "https://searchapi.api.cloud.yandex.net/v2/web/search"

# Yandex splits its index by market; --lang picks one. "com" is the
# international index and the only sane default for a query with no lang.
YANDEX_SEARCH_TYPES = {
    "ru": "SEARCH_TYPE_RU", "tr": "SEARCH_TYPE_TR", "kk": "SEARCH_TYPE_KK",
    "be": "SEARCH_TYPE_BE", "uz": "SEARCH_TYPE_UZ",
}

# Yandex only accepts these three buckets, so a 5-day window becomes 2 weeks.
YANDEX_PERIODS = ((1, "PERIOD_DAY"), (14, "PERIOD_2_WEEKS"), (31, "PERIOD_MONTH"))


def mcp_content_text(data):
    """First text block of an MCP tools/call response (None when absent)."""
    if not isinstance(data, dict):
        return None
    content = (data.get("result") or {}).get("content")
    if not isinstance(content, list):
        return None
    for block in content:
        if isinstance(block, dict) and isinstance(block.get("text"), str):
            return block["text"]
    return None


def zhihu_row(item):
    """One Zhihu item → one row, or None when it has no usable URL."""
    if not isinstance(item, dict):
        return None
    url = item.get("url")
    if not isinstance(url, str) or not re.match(r"^https?://", url):
        return None
    edit = item.get("edit_time")
    date = ""
    if isinstance(edit, (int, float)) and not isinstance(edit, bool) and edit > 0:
        date = time.strftime("%Y-%m-%d", time.gmtime(edit))
    author = item.get("author_name")
    author = author.strip() if isinstance(author, str) else ""
    meta = " · ".join(x for x in (date, author) if x)
    body = truncate_text(re.sub(r"\s+", " ", str(item.get("summary") or "")).strip(), 400, marker="")
    snippet = f"{meta} · {body}" if (meta and body) else (meta or body)
    title = re.sub(r"\s+", " ", str(item.get("title") or url)).strip()
    return {"title": truncate_text(title, 200, marker=""), "url": url, "snippet": snippet}


def zhihu_to_results(data, n=10):
    """Zhihu wraps the payload in JSON *inside* the MCP text block and reports
    failures as `{ "code": 40001 }` with HTTP 200 — an empty list would hide an
    auth or quota problem."""
    text = mcp_content_text(data)
    if not text:
        raise RuntimeError("zhihu: empty MCP content")
    try:
        inner = json.loads(text)
    except ValueError:
        raise RuntimeError(f"zhihu: content is not JSON ({truncate_text(text, 120, marker='')})") from None
    if isinstance(inner, dict) and isinstance(inner.get("code"), int) and inner["code"] != 0:
        raise RuntimeError(
            f"zhihu API error {inner['code']}: {truncate_text(str(inner.get('message') or ''), 160, marker='')}")
    items = ((inner.get("data") or {}).get("items")) if isinstance(inner, dict) else None
    if not isinstance(items, list):
        raise RuntimeError("zhihu: response has no data.items")
    out = [r for r in (zhihu_row(i) for i in items) if r][:n]
    if not out:
        raise RuntimeError("no results parsed")
    return out


def zhihu_filter(window):
    """Zhihu's native time filter: `publish_time>=<unix seconds>`."""
    if not window:
        return ""
    start = tr.start_date_of(window)
    if not start:
        return ""
    try:
        stamp = calendar.timegm(time.strptime(start, "%Y-%m-%d"))
    except ValueError:
        return ""
    return f"publish_time>={int(stamp)}"


def yandex_search_type(lang=""):
    primary = str(lang or "").strip().lower().replace("_", "-").split("-")[0]
    return YANDEX_SEARCH_TYPES.get(primary, "SEARCH_TYPE_COM")


def yandex_period(window):
    days = tr.days_of(window)
    if not isinstance(days, (int, float)) or isinstance(days, bool) or days <= 0:
        return ""
    for max_days, period in YANDEX_PERIODS:
        if days <= max_days:
            return period
    return ""


def _xml_text(raw):
    text = str(raw if raw is not None else "")
    text = re.sub(r"<!\[CDATA\[([\s\S]*?)\]\]>", r"\1", text)
    text = re.sub(r"<[^>]*>", " ", text)
    for entity, char in (("&lt;", "<"), ("&gt;", ">"), ("&quot;", '"'),
                         ("&apos;", "'"), ("&amp;", "&")):
        text = text.replace(entity, char)
    # Titles arrive with their markup entity-escaped, so stripping <...> before
    # unescaping leaves a literal "<b>" in the text. Strip again afterwards, but
    # only real tag shapes — "a < b > c" must survive.
    text = re.sub(r"</?[a-zA-Z][^>]*>", " ", text)
    return re.sub(r"\s+", " ", text).strip()


def _yandex_date(raw):
    """`20250101` or `20250101T120000` → `2025-01-01`."""
    m = re.match(r"^(\d{4})(\d{2})(\d{2})", str(raw if raw is not None else "").strip())
    return f"{m.group(1)}-{m.group(2)}-{m.group(3)}" if m else ""


def parse_yandex_xml(xml, n=10):
    """The REST API answers with Base64 XML (`rawData`), not JSON rows: one
    <doc> per hit, <passage> children for the snippet, <modtime> for the date."""
    out = []
    blocks = re.findall(r"<doc(?:\s[^>]*)?>([\s\S]*?)</doc>", str(xml if xml is not None else ""))
    for block in blocks:
        def pick(tag, block=block):
            m = re.search(rf"<{tag}>([\s\S]*?)</{tag}>", block)
            return _xml_text(m.group(1)) if m else ""
        url = pick("url")
        if not re.match(r"^https?://", url):
            continue
        title = pick("title")
        passages = [p for p in (_xml_text(x) for x in re.findall(r"<passage>([\s\S]*?)</passage>", block)) if p]
        date = _yandex_date(pick("modtime"))
        body = truncate_text(" ".join(passages[:3]), 400, marker="")
        snippet = f"{date} · {body}" if (date and body) else (date or body)
        out.append({"title": truncate_text(title or url, 200, marker=""), "url": url, "snippet": snippet})
        if len(out) >= n:
            break
    if not out:
        raise RuntimeError("yandex: no <doc> entries in the XML")
    return out


def deepseek_row(item):
    """DeepSeek's native rows: `summary` is the long text, `snippet` the short one."""
    if not isinstance(item, dict):
        return None
    url = item.get("url")
    if not isinstance(url, str) or not url:
        return None
    summary = str(item.get("summary") or "").strip()
    snip = str(item.get("snippet") or "").strip()
    parts = []
    date = str(item.get("date") or "")[:10]
    site = str(item.get("site_name") or item.get("site") or "").strip()
    if date:
        parts.append(date)
    if site:
        parts.append(site)
    if summary:
        parts.append(summary)
    if snip and snip != summary:
        parts.append(snip)
    body = re.sub(r"\s+", " ", " · ".join(parts)).strip()
    title = re.sub(r"\s+", " ", str(item.get("title") or url)).strip()
    return {"title": truncate_text(title, 200, marker=""),
            "url": url, "snippet": truncate_text(body, 400, marker="")}


def claude_row(url, title, date):
    if not isinstance(url, str) or not re.match(r"^https?://", url):
        return None
    return {"title": truncate_text(str(title or url), 200, marker=""),
            "url": url, "snippet": date if isinstance(date, str) else ""}


def claude_to_results(data, n=10):
    """Search-result blocks first, then citation blocks — both carry URLs."""
    if isinstance(data, dict) and data.get("error"):
        message = (data.get("error") or {}).get("message") or ""
        raise RuntimeError(f"claude API error: {truncate_text(str(message), 200, marker='')}")
    rows = []
    seen = set()

    def add(url, title, date):
        row = claude_row(url, title, date)
        if row is None or row["url"] in seen:
            return
        seen.add(row["url"])
        rows.append(row)

    for block in (data or {}).get("content") or []:
        if not isinstance(block, dict):
            continue
        if block.get("type") == "web_search_tool_result" and isinstance(block.get("content"), list):
            for hit in block["content"]:
                if isinstance(hit, dict) and hit.get("type") == "web_search_result":
                    add(hit.get("url"), hit.get("title"), hit.get("page_age"))
        if block.get("type") == "text" and isinstance(block.get("citations"), list):
            for cite in block["citations"]:
                if isinstance(cite, dict) and cite.get("type") == "web_search_result_location":
                    add(cite.get("url"), cite.get("title"), "")
    if not rows:
        raise RuntimeError("claude: no web_search results in the response")
    return rows[:n]


def build_extra_engines(http_text, parse_json):
    def request(url, method="POST", headers=None, body=None, timeout=MIN_TIMEOUT):
        merged = {"accept": "application/json"}
        if body is not None:
            merged["content-type"] = "application/json"
        merged.update(headers or {})
        status, text = http_text(url, method=method, headers=merged,
                                 data=json.dumps(body).encode() if body is not None else None,
                                 timeout=max(timeout, MIN_TIMEOUT))
        if status in (401, 403):
            raise RuntimeError(f"auth rejected (HTTP {status}) — check the API key")
        if status == 429:
            raise RuntimeError("rate limit (HTTP 429) — retry later or raise the plan")
        if status != 200:
            raise RuntimeError(f"HTTP {status}: {text[:120]}")
        return parse_json(text)

    def collect(items, ctx, mapper=_normalize):
        out = []
        for raw in items or []:
            mapped = mapper(raw)
            if mapped:
                out.append(mapped)
            if len(out) >= ctx["n"]:
                break
        if not out:
            raise RuntimeError("no results parsed")
        return out

    def organic_of(data):
        if not isinstance(data, dict):
            return []
        return (data.get("organic_results") or data.get("organic")
                or data.get("results") or [])

    def env(ctx, name):
        return (ctx.get("env") or {}).get(name, os.environ.get(name)) or ""

    # Time windows arrive as one normalised object; each provider wants its own
    # spelling, so these build only the keys that provider understands.
    def _tbs(ctx):
        """Google's own tbs syntax, forwarded verbatim by SerpApi."""
        tbs = tr.serp_google_tbs(ctx.get("time"))
        return {"tbs": tbs} if tbs else {}

    def _after(ctx):
        """You.com takes an absolute lower bound rather than a bucket."""
        after = tr.start_date_of(ctx.get("time"))
        return {"after_date": after} if after else {}

    def bearer(ctx, name):
        return {"authorization": f"Bearer {env(ctx, name)}"}

    def zhihu_call(ctx, tool, with_filter):
        args = {"query": truncate_text(ctx["query"], 100, marker=""),
                "count": min(max(ctx["n"], 1), 20)}
        if with_filter:
            args["search_db"] = "all"
            flt = zhihu_filter(ctx.get("time"))
            if flt:
                args["filter"] = flt
        return zhihu_to_results(request(
            ZHIHU_MCP_URL,
            headers=bearer(ctx, "ZHIHU_API_KEY"),
            body={"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                  "params": {"name": tool, "arguments": args}},
            timeout=20), ctx["n"])

    def yandex_search(ctx):
        # The only engine that indexes ru/tr/kk/be/uz at all. searchType picks
        # the market from --lang; YANDEX_FOLDER_ID is the billing folder the key
        # belongs to.
        folder = env(ctx, "YANDEX_FOLDER_ID")
        if not folder:
            raise RuntimeError("YANDEX_FOLDER_ID not set — the folder the Search API key belongs to")
        body = {
            "query": {"searchType": yandex_search_type(ctx.get("lang")), "queryText": ctx["query"]},
            "groupSpec": {"groupMode": "GROUP_MODE_FLAT",
                          "groupsOnPage": str(min(max(ctx["n"], 1), 50)), "docsInGroup": "1"},
            "maxPassages": "3",
            "folderId": folder,
            "responseFormat": "FORMAT_XML",
        }
        period = yandex_period(ctx.get("time"))
        if period:
            body["period"] = period
        data = request(YANDEX_URL, headers={"authorization": "Api-Key " + env(ctx, "YANDEX_API_KEY")},
                       body=body, timeout=30)
        raw = data.get("rawData") if isinstance(data, dict) else None
        if not isinstance(raw, str) or not raw:
            raise RuntimeError("yandex: response has no rawData")
        return parse_yandex_xml(base64.b64decode(raw).decode("utf-8"), ctx["n"])

    def deepseek_search(ctx):
        # The native endpoint has no date field — the window goes into the query
        # as `after:YYYY-MM-DD`, the only filter the API understands.
        after = tr.start_date_of(ctx.get("time"))
        query = (ctx["query"] + " after:" + after) if after else ctx["query"]
        # Billed per request, not per row, so over-fetch and let dedupe trim.
        count = min(50, max(ctx["n"], (ctx["n"] * 3 + 1) // 2))
        data = request("https://api.deepseek.com/v1/tools/search",
                       headers=bearer(ctx, "DEEPSEEK_API_KEY"),
                       body={"query": query, "count": count})
        rows = data.get("results") if isinstance(data, dict) else None
        return collect(rows if isinstance(rows, list) else [], ctx, deepseek_row)

    def claude_search(ctx):
        # Anthropic's server-side web_search tool. ANTHROPIC_BASE_URL also points
        # this at DeepSeek's Anthropic-compatible endpoint (/anthropic), which
        # speaks the same block format — one engine, two providers.
        base = (env(ctx, "ANTHROPIC_BASE_URL") or "https://api.anthropic.com/v1").rstrip("/")
        url = base if base.endswith("/messages") else base + "/messages"
        data = request(url, headers={"x-api-key": env(ctx, "ANTHROPIC_API_KEY"),
                                     "anthropic-version": "2023-06-01"},
                       body={"model": env(ctx, "ANTHROPIC_SEARCH_MODEL") or "claude-sonnet-4-5",
                             "max_tokens": 1024,
                             "messages": [{"role": "user", "content": ctx["query"]}],
                             "tools": [{"type": "web_search_20250305", "name": "web_search",
                                        "max_uses": 5}]},
                       timeout=45)
        return claude_to_results(data, ctx["n"])

    def kimi_search(ctx):
        # Moonshot's web-search tool API. Keys are regional: api.moonshot.cn for
        # China accounts, api.moonshot.ai for international ones — override with
        # KIMI_BASE_URL when the key belongs to the other region.
        base = (env(ctx, "KIMI_BASE_URL") or "https://api.moonshot.cn").rstrip("/")
        data = request(f"{base}/v1/tools/search",
                       headers=bearer(ctx, "MOONSHOT_API_KEY"),
                       body={"text_query": ctx["query"], "limit": min(ctx["n"], 20)})

        def chunk_text(item):
            chunks = item.get("chunks")
            if not isinstance(chunks, list):
                return ""
            parts = [c if isinstance(c, str) else (c or {}).get("text") or "" for c in chunks]
            return " ".join(p for p in parts if p)

        # `chunks` is the page text Moonshot returns next to the snippet; it is
        # [{ text }], not an array of strings.
        rows = data.get("search_results") if isinstance(data, dict) else []
        items = [{"url": r.get("url"),
                  "title": r.get("title") or r.get("url"),
                  "snippet": chunk_text(r) or r.get("snippet") or ""}
                 for r in (rows or []) if isinstance(r, dict) and r.get("url")]
        return collect(items, ctx)

    engines = {
        # ── Google-shaped SERP resellers ────────────────────────────────
        "serpapi": {
            "key": "SERPAPI_API_KEY",
            "fn": lambda ctx: collect(organic_of(request(
                "https://serpapi.com/search.json?" + urllib.parse.urlencode({
                    "engine": "google", "q": ctx["query"], "num": min(ctx["n"], 10),
                    "api_key": env(ctx, "SERPAPI_API_KEY"), **_tbs(ctx)}), method="GET")), ctx),
        },
        "serpbase": {
            "key": "SERPBASE_API_KEY",
            "fn": lambda ctx: collect(organic_of(request(
                "https://api.serpbase.dev/google/search?" + urllib.parse.urlencode({
                    "q": ctx["query"], "api_key": env(ctx, "SERPBASE_API_KEY")}), method="GET")), ctx),
        },
        "searchapi": {
            "key": "SEARCHAPI_API_KEY",
            "fn": lambda ctx: collect(organic_of(request(
                "https://www.searchapi.io/api/v1/search?" + urllib.parse.urlencode({
                    "engine": "google", "q": ctx["query"], "num": min(ctx["n"], 10),
                    "api_key": env(ctx, "SEARCHAPI_API_KEY")}), method="GET")), ctx),
        },
        "serply": {
            "key": "SERPLY_API_KEY",
            "fn": lambda ctx: collect(organic_of(request(
                "https://api.serply.io/v1/search?" + urllib.parse.urlencode({
                    "q": ctx["query"], "num": min(ctx["n"], 10)}),
                method="GET", headers={"x-api-key": env(ctx, "SERPLY_API_KEY")})), ctx),
        },
        "xcrawl": {
            "key": "XCRAWL_API_KEY",
            "fn": lambda ctx: collect(organic_of(request(
                "https://run.xcrawl.com/v1/serp",
                headers=bearer(ctx, "XCRAWL_API_KEY"),
                body={"query": ctx["query"], "num_results": min(ctx["n"], 10)})), ctx),
        },
        # ── Modern results[] APIs ───────────────────────────────────────
        "kagi": {
            "key": "KAGI_API_KEY",
            "fn": lambda ctx: collect(_walk(request(
                "https://kagi.com/api/v1/search",
                headers=bearer(ctx, "KAGI_API_KEY"),
                body={"query": ctx["query"], "limit": min(ctx["n"], 10)}), [], ctx["n"]), ctx,
                mapper=lambda x: x),
        },
        "serpdive": {
            "key": "SERPDIVE_API_KEY",
            "fn": lambda ctx: collect((request(
                "https://api.serpdive.com/v1/search",
                headers=bearer(ctx, "SERPDIVE_API_KEY"),
                body={"query": ctx["query"], "max_results": min(ctx["n"], 10)}) or {}).get("results"), ctx),
        },
        "valyu": {
            "key": "VALYU_API_KEY",
            "fn": lambda ctx: collect((lambda d: d.get("results") or d.get("data") or [])(request(
                "https://api.valyu.ai/v1/search",
                headers=bearer(ctx, "VALYU_API_KEY"),
                body={"query": ctx["query"], "max_num_results": min(ctx["n"], 10)})), ctx),
        },
        "you": {
            "key": "YOU_API_KEY",
            "fn": lambda ctx: collect(_walk(request(
                "https://ydc-index.io/v1/search",
                headers={"x-api-key": env(ctx, "YOU_API_KEY")},
                body={"query": ctx["query"], "count": min(ctx["n"], 10), **_after(ctx)}),
                [], ctx["n"]), ctx,
                mapper=lambda x: x),
        },
        "jina": {
            "key": "JINA_API_KEY",
            "fn": lambda ctx: collect((request(
                "https://s.jina.ai/?" + urllib.parse.urlencode({
                    "q": ctx["query"], "count": min(ctx["n"], 10)}),
                method="GET", headers=bearer(ctx, "JINA_API_KEY")) or {}).get("data"), ctx),
        },
        "search1api": {
            "key": "SEARCH1API_API_KEY",
            "fn": lambda ctx: collect((request(
                "https://api.search1api.com/search",
                headers=bearer(ctx, "SEARCH1API_API_KEY"),
                body={"query": ctx["query"], "max_results": min(ctx["n"], 10)}) or {}).get("results"), ctx),
        },
        "searchinfinity": {
            "key": "SEARCHINFINITY_API_KEY",
            "fn": lambda ctx: collect(_walk(request(
                "https://torchlight.byteintlapi.com/search_api/web_search",
                headers=bearer(ctx, "SEARCHINFINITY_API_KEY"),
                body={"query": ctx["query"], "count": min(ctx["n"], 10)}), [], ctx["n"]), ctx,
                mapper=lambda x: x),
        },
        "querit": {
            "key": "QUERIT_API_KEY",
            "fn": lambda ctx: collect((lambda d: d.get("results") or d.get("data") or [])(request(
                "https://api.querit.ai/v1/search",
                headers=bearer(ctx, "QUERIT_API_KEY"),
                body={"query": ctx["query"], "max_results": min(ctx["n"], 10)})), ctx),
        },
        "sofya": {
            "key": "SOFYA_API_KEY",
            "fn": lambda ctx: collect((request(
                "https://sofya.co/v1/search",
                headers=bearer(ctx, "SOFYA_API_KEY"),
                body={"query": ctx["query"], "max_results": min(ctx["n"], 10)}) or {}).get("results"), ctx),
        },
        "outcrawl": {
            "key": "OUTCRAWL_API_KEY",
            "fn": lambda ctx: collect((lambda d: d.get("results") or d.get("data") or [])(request(
                "https://api.outcrawl.ai/v1/search",
                headers=bearer(ctx, "OUTCRAWL_API_KEY"),
                body={"query": ctx["query"], "max_results": min(ctx["n"], 10)})), ctx),
        },
        "ceramic": {
            "key": "CERAMIC_API_KEY",
            "fn": lambda ctx: collect((lambda d: d.get("results") or (d.get("result") or {}).get("results") or [])(request(
                "https://api.ceramic.ai/search",
                headers=bearer(ctx, "CERAMIC_API_KEY"),
                body={"query": ctx["query"], "max_results": min(ctx["n"], 10)})), ctx),
        },
        "tinyfish": {
            "key": "TINYFISH_API_KEY",
            "fn": lambda ctx: collect((request(
                "https://api.search.tinyfish.ai?" + urllib.parse.urlencode({
                    "query": ctx["query"], "num_results": min(ctx["n"], 10)}),
                method="GET", headers={"x-api-key": env(ctx, "TINYFISH_API_KEY")}) or {}).get("results"), ctx),
        },
        "tabstack": {
            "key": "TABSTACK_API_KEY",
            "fn": lambda ctx: collect(_walk(request(
                "https://api.tabstack.ai/v1/research",
                headers=bearer(ctx, "TABSTACK_API_KEY"),
                body={"query": ctx["query"], "max_results": min(ctx["n"], 10)}), [], ctx["n"]), ctx,
                mapper=lambda x: x),
        },
        "parallel": {
            "key": "PARALLEL_API_KEY",
            "fn": lambda ctx: collect((request(
                "https://api.parallel.ai/v1/search",
                headers=bearer(ctx, "PARALLEL_API_KEY"),
                body={"objective": ctx["query"], "search_queries": [ctx["query"]],
                      "max_results": min(ctx["n"], 10)}) or {}).get("results"), ctx,
                mapper=lambda r: {
                    "title": _trim(r.get("title") or r.get("url"), 200),
                    "url": r.get("url"),
                    "snippet": _trim(" ".join(r["excerpts"]) if isinstance(r.get("excerpts"), list)
                                     else (r.get("excerpt") or r.get("content"))),
                }),
        },
        "deepseek": {
            "key": "DEEPSEEK_API_KEY",
            "fn": deepseek_search,
        },
        "kimi": {
            "key": "MOONSHOT_API_KEY",
            "fn": kimi_search,
        },
        "perplexity": {
            "key": "PERPLEXITY_API_KEY",
            "fn": lambda ctx: collect((lambda d: d.get("results") or d.get("data") or [])(request(
                "https://api.perplexity.ai/search",
                headers=bearer(ctx, "PERPLEXITY_API_KEY"),
                body={"query": ctx["query"], "max_results": min(ctx["n"], 10)})), ctx),
        },
        # ── LLM-native search ──────────────────────────────────────────
        "openai": {
            "key": "OPENAI_API_KEY",
            "fn": lambda ctx: collect(_walk(request(
                "https://api.openai.com/v1/responses",
                headers=bearer(ctx, "OPENAI_API_KEY"),
                body={"model": env(ctx, "OPENAI_SEARCH_MODEL") or "gpt-4o-mini",
                      "tools": [{"type": "web_search_preview"}], "input": ctx["query"]},
                timeout=45), [], ctx["n"]), ctx, mapper=lambda x: x),
        },
        "xai": {
            "key": "XAI_API_KEY",
            "fn": lambda ctx: collect(_walk(request(
                "https://api.x.ai/v1/responses",
                headers=bearer(ctx, "XAI_API_KEY"),
                body={"model": env(ctx, "XAI_SEARCH_MODEL") or "grok-4",
                      "tools": [{"type": "web_search"}], "input": ctx["query"]},
                timeout=45), [], ctx["n"]), ctx, mapper=lambda x: x),
        },
        "gemini": {
            "key": "GEMINI_API_KEY",
            "fn": lambda ctx: collect(_walk(request(
                "https://generativelanguage.googleapis.com/v1beta/models/"
                + (env(ctx, "GEMINI_SEARCH_MODEL") or "gemini-2.0-flash")
                + ":generateContent?key=" + env(ctx, "GEMINI_API_KEY"),
                body={"contents": [{"parts": [{"text": ctx["query"]}]}],
                      "tools": [{"google_search": {}}]},
                timeout=45), [], ctx["n"]), ctx, mapper=lambda x: x),
        },
        "mistral": {
            "key": "MISTRAL_API_KEY",
            "fn": lambda ctx: collect(_walk(request(
                "https://api.mistral.ai/v1/conversations",
                headers=bearer(ctx, "MISTRAL_API_KEY"),
                body={"model": env(ctx, "MISTRAL_SEARCH_MODEL") or "mistral-medium-latest",
                      "inputs": [{"role": "user", "content": ctx["query"]}],
                      "tools": [{"type": "web_search"}]},
                timeout=45), [], ctx["n"]), ctx, mapper=lambda x: x),
        },
        "claude": {
            "key": "ANTHROPIC_API_KEY",
            "fn": claude_search,
        },
        # ── Non-English indexes ────────────────────────────────────────
        "yandex": {
            "key": "YANDEX_API_KEY",
            "extra_keys": ("YANDEX_FOLDER_ID",),
            "fn": yandex_search,
        },
        # ── MCP-shaped ─────────────────────────────────────────────────
        # Zhihu: the Chinese Q&A corpus. `zhihu` searches the open web through
        # Zhihu's index, `zhihusite` restricts to zhihu.com itself.
        "zhihu": {
            "key": "ZHIHU_API_KEY",
            "fn": lambda ctx: zhihu_call(ctx, "global_search", True),
        },
        "zhihusite": {
            "key": "ZHIHU_API_KEY",
            "fn": lambda ctx: zhihu_call(ctx, "zhihu_search", False),
        },
        # ── MCP-shaped ─────────────────────────────────────────────────
        "baizhi": {
            "key": "BAIZHI_API_KEY",
            "fn": lambda ctx: collect(_walk(request(
                "https://agent-toolkit.app.baizhi.cloud/mcp",
                headers=bearer(ctx, "BAIZHI_API_KEY"),
                body={"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                      "params": {"name": "web_search",
                                 "arguments": {"query": ctx["query"], "count": min(ctx["n"], 10)}}}),
                [], ctx["n"]), ctx, mapper=lambda x: x),
        },
        "zai": {
            "key": "ZAI_API_KEY",
            "fn": lambda ctx: collect(_walk(request(
                env(ctx, "ZAI_BASE_URL") or "https://api.z.ai/api/mcp/web_search_prime/mcp",
                headers=bearer(ctx, "ZAI_API_KEY"),
                body={"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                      "params": {"name": "web_search_prime",
                                 "arguments": {"search_query": ctx["query"]}}}),
                [], ctx["n"]), ctx, mapper=lambda x: x),
        },
        # ── Self-hosted / account-scoped ───────────────────────────────
        "ninerouter": {
            "key": "NINEROUTER_BASE_URL",
            "flags": frozenset({"setup_instance"}),
            "fn": lambda ctx: collect((lambda d: d.get("results") or d.get("data") or [])(request(
                env(ctx, "NINEROUTER_BASE_URL").rstrip("/") + "/search",
                headers=({"authorization": f"Bearer {env(ctx, 'NINEROUTER_API_KEY')}"}
                         if env(ctx, "NINEROUTER_API_KEY") else {}),
                body={"query": ctx["query"], "limit": min(ctx["n"], 10)})), ctx),
        },
        "cloudflare": {
            "key": "CLOUDFLARE_API_TOKEN",
            "fn": lambda ctx: collect(_cf(request, ctx, env), ctx),
        },
        "brightdata": {
            "key": "BRIGHTDATA_API_KEY",
            "fn": lambda ctx: collect(organic_of(request(
                "https://api.brightdata.com/request?" + urllib.parse.urlencode({
                    "q": ctx["query"], "zone": env(ctx, "BRIGHTDATA_ZONE"), "format": "json"}),
                headers=bearer(ctx, "BRIGHTDATA_API_KEY"))), ctx),
        },
    }

    def _guarded(entry):
        key = entry.get("key")
        inner = entry["fn"]

        def run(ctx):
            if key and not env(ctx, key):
                raise RuntimeError(f"{key} not set — this engine needs an API key "
                                   "(see README for the signup link)")
            return inner(ctx)
        # flags ride along so the tier logic (self-hosted vs keyed) still sees
        # them after the guard wrap — dropping them silently re-labels the
        # engine as "need a key" in --help and doctor. extra_keys rides along
        # too: an engine can need more than its key (yandex wants a folder).
        return {"key": key, "fn": run, "flags": entry.get("flags", ()),
                "extra_keys": entry.get("extra_keys", ())}

    return {name: _guarded(entry) for name, entry in engines.items()}


def _cf(request, ctx, env):
    """Cloudflare AI Search needs an account id on top of the token."""
    account = env(ctx, "CLOUDFLARE_ACCOUNT_ID")
    if not account:
        raise RuntimeError("CLOUDFLARE_ACCOUNT_ID not set")
    data = request(f"https://api.cloudflare.com/client/v4/accounts/{account}/ai/search",
                   headers={"authorization": f"Bearer {env(ctx, 'CLOUDFLARE_API_TOKEN')}"},
                   body={"query": ctx["query"], "max_results": min(ctx["n"], 10)})
    if isinstance(data, dict):
        return data.get("result") or data.get("results") or []
    return []
