"""page — URL -> readable text, with fallbacks.

Zero dependencies, Python >= 3.9. Mirrors scripts/page.mjs.

Why this module exists: fetch.py had the fallback chain hard-wired into its CLI,
so research.py — which needs the same extraction for every page in an evidence
pack — used a bare direct fetch instead. In practice an evidence pack routinely
came back with "0 pages fetched" because the one site that mattered blocks
datacenter IPs. Extraction lives here now; both entry points share it.

Chain: direct fetch + local HTML→Markdown, then keyless MCP readers (exa,
parallel), then firecrawl (when keyed), then the r.jina.ai reader.
"""
import json
import os
import re
import urllib.error
import urllib.parse
import urllib.request
from http.cookiejar import CookieJar
from urllib.request import (HTTPCookieProcessor, HTTPRedirectHandler, ProxyHandler,
                            build_opener)

from netio import check_url, decode_body, private_network_allowed, should_bypass_proxy

UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/124.0 Safari/537.36")
DEFAULT_TIMEOUT = 15

_FORCE_DIRECT = os.environ.get("EASY_WEB_SEARCH_DIRECT") == "1"
_COOKIE_JAR = CookieJar()


def set_force_direct(on=True):
    global _FORCE_DIRECT
    _FORCE_DIRECT = bool(on)


class _GuardedRedirects(HTTPRedirectHandler):
    """Validate every redirect hop: a 302 to 169.254.169.254 must not slip by."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # noqa: D102
        if not private_network_allowed():
            check_url(newurl)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def _opener(direct):
    handlers = [ProxyHandler({})] if direct else []
    handlers.append(_GuardedRedirects())
    handlers.append(HTTPCookieProcessor(_COOKIE_JAR))
    return build_opener(*handlers)


def fetch_text(url, method="GET", headers=None, body=None, timeout=DEFAULT_TIMEOUT):
    """Fetch an http(s) URL, return (status, decoded_body, final_url)."""
    # Explicit scheme allowlist before anything touches the network. netio does
    # the same check; keeping it local makes the urllib call site auditable.
    if urllib.parse.urlsplit(url).scheme.lower() not in ("http", "https"):
        raise RuntimeError(f"disallowed URL scheme (want http/https): {url[:80]}")
    check_url(url)
    direct = _FORCE_DIRECT or should_bypass_proxy(
        urllib.parse.urlsplit(url).hostname or "")
    merged = {
        "User-agent": UA,
        "Accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
        "Accept": "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
        **(headers or {}),
    }
    data = body.encode("utf-8") if isinstance(body, str) else body
    # url passed the explicit http/https allowlist above; no file:/custom scheme
    # can reach urllib here.
    req = urllib.request.Request(  # noqa: S310 - scheme allowlisted above
        url, data=data if method.upper() != "GET" else None,
        headers=merged, method=method.upper())
    try:
        with _opener(direct).open(req, timeout=timeout) as r:  # noqa: S310
            raw = r.read()
            charset = ""
            try:
                charset = r.headers.get_content_charset() or ""
            except AttributeError:
                charset = ""
            return r.status, decode_body(raw, f"charset={charset}" if charset else ""), r.geturl()
    except urllib.error.HTTPError as e:
        raw = e.read()
        charset = ""
        try:
            charset = e.headers.get_content_charset() or ""
        except AttributeError:
            charset = ""
        return e.code, decode_body(raw, f"charset={charset}" if charset else ""), url


# ------------------------------------------------- html -> markdown ----
_ENTITIES = {
    "amp": "&", "lt": "<", "gt": ">", "quot": '"', "apos": "'", "nbsp": " ",
    "mdash": "—", "ldquo": "“", "rdquo": "”", "lsquo": "‘", "rsquo": "’",
    "hellip": "…", "copy": "©",
}


def _decode_entities(s):
    def repl(m):
        e = m.group(1)
        if e in _ENTITIES:
            return _ENTITIES[e]
        if e.startswith("#"):
            try:
                num = int(e[2:], 16) if e[1:2] in ("x", "X") else int(e[1:])
                return chr(num)
            except (ValueError, OverflowError):
                return m.group(0)
        return m.group(0)

    return re.sub(r"&(#x?[0-9a-fA-F]+|[a-zA-Z]+);", repl, s)


def _inline(s):
    stripped = re.sub(r"<(script|style|noscript|svg)[^>]*>[\s\S]*?</\1>", "", s, flags=re.I)
    stripped = re.sub(r"<[^>]*>", "", stripped)
    return re.sub(r"[ \t]+", " ", _decode_entities(stripped)).strip()


def html_to_markdown(html):
    """Extraction tuned for article pages, not a general HTML parser."""
    h = html
    for pat in (r"<script[\s\S]*?</script>", r"<style[\s\S]*?</style>",
                r"<noscript[\s\S]*?</noscript>",
                r"<(nav|header|footer|aside|form)[^>]*>[\s\S]*?</\1>",
                # Footer/boilerplate blocks identified by id/class (ICP 备案, copyright…)
                r"<div[^>]*(?:id|class)=[\"'][^\"']*(?:footer|copyright|icp|beian)[^\"']*[\"'][^>]*>[\s\S]*?</div>",
                r"<!--[\s\S]*?-->"):
        h = re.sub(pat, "", h, flags=re.I)
    title_match = re.search(r"<title[^>]*>([\s\S]*?)</title>", h, re.I)
    title = title_match.group(1) if title_match else ""
    desc_match = re.search(r"<meta[^>]+name=[\"']description[\"'][^>]+content=[\"']([^\"']+)[\"']", h, re.I)
    if desc_match is None:
        desc_match = re.search(r"<meta[^>]+content=[\"']([^\"']+)[\"'][^>]+name=[\"']description[\"']", h, re.I)
    desc = desc_match.group(1) if desc_match else ""

    h = re.sub(r"<h([1-6])[^>]*>([\s\S]*?)</h\1>",
               lambda m: f"\n\n{'#' * int(m.group(1))} {_inline(m.group(2))}\n\n", h, flags=re.I)
    h = re.sub(r"<li[^>]*>([\s\S]*?)</li>", lambda m: f"\n- {_inline(m.group(1))}", h, flags=re.I)
    h = re.sub(r"</(p|div|section|article|tr|blockquote|pre)>", "\n\n", h, flags=re.I)
    h = re.sub(r"<br\s*/?>", "\n", h, flags=re.I)
    h = re.sub(r"<hr\s*/?>", "\n\n---\n\n", h, flags=re.I)
    h = re.sub(r"<[^>]*>", " ", h)
    text = re.sub(r"\n\s*\n\s*\n+", "\n\n", re.sub(r"[ \t]+", " ", _decode_entities(h))).strip()
    meta = []
    if title and title.strip():
        meta.append(f"# {_inline(title)}")
    if desc:
        meta.append(f"> {_inline(desc)}")
    if meta:
        text = "\n\n".join(meta) + "\n\n" + text
    return text


# ------------------------------------------- keyless MCP readers ----
def _mcp_fetch_text(url, tool_name, args, timeout):
    payload = {"jsonrpc": "2.0", "id": 1, "method": "tools/call",
               "params": {"name": tool_name, "arguments": args}}
    status, body, _ = fetch_text(url, method="POST", body=json.dumps(payload),
                                 headers={"content-type": "application/json",
                                          "accept": "application/json, text/event-stream"},
                                 timeout=max(timeout, 20))
    if status != 200:
        return None
    parsed = None
    if "data:" in body:
        for line in body.split("\n"):
            if not line.startswith("data:"):
                continue
            try:
                frame = json.loads(line[5:].strip())
            except ValueError:
                continue
            if isinstance(frame, dict) and frame.get("result"):
                parsed = frame
    if parsed is None:
        try:
            parsed = json.loads(body)
        except ValueError:
            return None
    try:
        return parsed["result"]["content"][0]["text"]
    except (KeyError, IndexError, TypeError):
        return None


def _exa_fetch(url, max_chars, timeout):
    text = _mcp_fetch_text("https://mcp.exa.ai/mcp?tools=web_fetch_exa", "web_fetch_exa",
                           {"urls": [url], "maxCharacters": max_chars}, timeout)
    if not text or len(text) < 100:
        return None
    return {"via": "exa-mcp", "content": text}


def _parallel_fetch(url, max_chars, timeout):
    text = _mcp_fetch_text("https://search.parallel.ai/mcp", "web_fetch",
                           {"urls": [url], "objective": "extract the readable content of this page"},
                           timeout)
    if not text:
        return None
    try:
        inner = json.loads(text)
    except ValueError:
        return None
    hit = (inner.get("results") or [{}])[0]
    content = "\n\n".join(hit.get("excerpts") or []).strip()
    if len(content) < 100:
        return None
    head = f"# {hit['title']}\n\n" if hit.get("title") else ""
    return {"via": "parallel-mcp", "content": head + content}


def fetch_readable(url, timeout=DEFAULT_TIMEOUT, max_chars=20000, direct=False):
    """URL -> {ok, via, chars, content} or {ok: False, error}."""
    from safe_text import truncate_text

    if direct:
        set_force_direct(True)
    # Refuse to be a proxy into the caller's own network: `fetch
    # http://127.0.0.1:6379/` used to be a working Redis probe.
    try:
        check_url(url)
    except RuntimeError as e:
        return {"ok": False, "url": url, "error": str(e)}

    # 1) Direct fetch + local extraction.
    direct_error = ""
    try:
        status, body, _ = fetch_text(url, timeout=timeout)
        if status == 200 and body and "<" in body and ">" in body:
            md = html_to_markdown(body)
            if len(md) > 200:
                return {"ok": True, "via": "direct", "url": url,
                        "chars": len(md), "content": truncate_text(md, max_chars)}
    except (RuntimeError, OSError, urllib.error.URLError) as e:
        direct_error = f"{type(e).__name__}: {e}"  # blocked/timeout → reader fallback

    # 1b) Keyless MCP readers — cleaner than the jina reader, no key required.
    for reader in (_exa_fetch, _parallel_fetch):
        try:
            got = reader(url, max_chars, timeout)
        except (RuntimeError, OSError, urllib.error.URLError, ValueError):
            continue
        if got:
            return {"ok": True, "via": got["via"], "url": url,
                    "chars": len(got["content"]), "content": truncate_text(got["content"], max_chars)}

    # 2) Firecrawl scrape (when keyed) — higher quality extraction than the
    #    reader fallback, uses the key's quota.
    firecrawl_error = ""
    key = os.environ.get("FIRECRAWL_API_KEY")
    if key:
        try:
            status, body, _ = fetch_text(
                "https://api.firecrawl.dev/v1/scrape", method="POST",
                headers={"content-type": "application/json", "authorization": f"Bearer {key}"},
                body=json.dumps({"url": url, "formats": ["markdown"]}), timeout=timeout)
            res = json.loads(body)
            md = (res.get("data") or {}).get("markdown") or ""
            if status == 200 and res.get("success") is not False and len(md) > 100:
                return {"ok": True, "via": "firecrawl", "url": url,
                        "chars": len(md), "content": truncate_text(md, max_chars)}
        except (RuntimeError, OSError, urllib.error.URLError, ValueError) as e:
            firecrawl_error = f"{type(e).__name__}: {e}"  # unavailable → reader fallback

    # 3) r.jina.ai reader fallback (free, no key; rate-limited).
    try:
        status, body, _ = fetch_text(f"https://r.jina.ai/{url}",
                                     headers={"accept": "text/plain"}, timeout=timeout)
        if status == 200 and body and len(body.strip()) > 100:
            return {"ok": True, "via": "r.jina.ai", "url": url,
                    "chars": len(body), "content": truncate_text(body, max_chars)}
        return {"ok": False, "url": url,
                "error": (f"direct + firecrawl extraction failed "
                          f"({direct_error or 'empty/short content'}; "
                          f"{firecrawl_error or 'not configured/empty'}); "
                          f"reader fallback HTTP {status} — "
                          "the target site may have rejected the reader too "
                          "(note: fetch targets HTML pages — read JSON/text endpoints directly)")}
    except (RuntimeError, OSError, urllib.error.URLError) as e:
        return {"ok": False, "url": url,
                "error": (f"direct extraction failed; reader fallback: {e} "
                          "(note: fetch targets HTML pages — read JSON/text endpoints directly)")}


__all__ = ["fetch_readable", "fetch_text", "html_to_markdown", "set_force_direct",
           "DEFAULT_TIMEOUT", "UA"]
