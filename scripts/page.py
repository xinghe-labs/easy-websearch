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
from __future__ import annotations

import datetime
import email.utils
import json
import os
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import deque
from http.client import IncompleteRead
from http.cookiejar import CookieJar
from urllib.request import (
    HTTPCookieProcessor,
    HTTPRedirectHandler,
    ProxyHandler,
    build_opener,
)

from netio import (
    assert_public_resolution,
    assert_public_url,
    decode_body,
    page_request_url,
    private_network_allowed,
    should_bypass_proxy,
)
from time_range import is_calendar_date
import cooldown as cd
from http_io import HttpResponseBody, deadline_handlers
from state import _load_cooldowns, _update_cooldowns

UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/124.0 Safari/537.36")
DEFAULT_TIMEOUT = 15
# A page larger than this is not an article: reading it into one bytes object is
# how a fetch turns into an OOM. Streamed, so a lying Content-Length cannot help.
MAX_BODY_BYTES = 5 * 1024 * 1024

# Content types that can never decode to text. `application/pdf` is kept apart:
# the direct fetch skips it (the bytes are not HTML), but a reader fallback may
# still extract its text, so it must not hard-fail the whole chain.
_BINARY_PREFIXES = ("image/", "audio/", "video/", "font/")
_BINARY_EXACT = frozenset({
    "application/zip", "application/gzip", "application/x-gzip", "application/x-tar",
    "application/octet-stream", "application/x-7z-compressed", "application/x-rar-compressed",
    "application/x-bzip2", "application/wasm",
})
_PDF_TYPES = frozenset({"application/pdf"})


class BodyTooLargeError(RuntimeError):
    """The response body exceeded the byte budget."""

    def __init__(self, max_bytes):
        super().__init__(f"response body too large (>{_limit_label(max_bytes)})")
        self.limit = max_bytes


class BinaryBodyError(RuntimeError):
    """The response is not text. `binary_kind` is `"hard"` or `"pdf"`."""

    def __init__(self, content_type, binary_kind="hard"):
        ct = str(content_type or "").split(";")[0].strip()
        super().__init__(f"binary content-type not readable: {ct}")
        self.content_type = content_type
        self.binary_kind = binary_kind


def _limit_label(max_bytes):
    if max_bytes % (1024 * 1024) == 0:
        return f"{max_bytes // (1024 * 1024)}MB"
    return f"{max_bytes} bytes"


def binary_kind(content_type):
    """Classify a Content-Type.

    `"hard"` = never readable, `"pdf"` = skip the direct fetch but keep the
    reader fallbacks, `""` = text (including JSON and SSE). Mirrors
    `binaryKind()` in scripts/page.mjs.
    """
    ct = str(content_type or "").split(";")[0].strip().lower()
    if not ct:
        return ""
    if ct in _PDF_TYPES:
        return "pdf"
    if ct.startswith(_BINARY_PREFIXES):
        return "hard"
    if ct in _BINARY_EXACT:
        return "hard"
    return ""


def _read_capped(fp, max_bytes):
    """Read `fp` in chunks, refusing to hold more than `max_bytes` in memory.

    Raising here is what aborts the transfer: the caller's `with`/`finally`
    closes the response, so the socket is torn down instead of drained.
    """
    parts, total = [], 0
    while True:
        chunk = fp.read(64 * 1024)
        if not chunk:
            break
        total += len(chunk)
        if total > max_bytes:
            raise BodyTooLargeError(max_bytes)
        parts.append(chunk)
    return b"".join(parts)

_FORCE_DIRECT = os.environ.get("EASY_WEB_SEARCH_DIRECT") == "1"
_COOKIE_JAR = CookieJar()


def set_force_direct(on=True):
    global _FORCE_DIRECT
    _FORCE_DIRECT = bool(on)


def _uses_proxy(url, direct=False):
    """True when `url` will be tunnelled through HTTP(S)_PROXY rather than direct."""
    if direct or _FORCE_DIRECT:
        return False
    host = urllib.parse.urlsplit(url).hostname or ""
    if should_bypass_proxy(host):
        return False
    return bool(
        os.environ.get("HTTPS_PROXY") or os.environ.get("https_proxy")
        or os.environ.get("HTTP_PROXY") or os.environ.get("http_proxy")
    )


def _guard_url(url, direct=False):
    """Always check scheme + literal host; only resolve local DNS when direct.

    Mirrors scripts/page.mjs: behind Clash fake-IP, V2Ray, or a corporate HTTP
    proxy, local DNS often returns 127.0.0.1/198.18.x.x even though the proxy
    resolves the public host remotely.
    """
    assert_public_url(url)
    if not _uses_proxy(url, direct):
        assert_public_resolution(url)


class _GuardedRedirects(HTTPRedirectHandler):
    """Validate every redirect hop: a 302 to 169.254.169.254 must not slip by."""

    def __init__(self, direct=False):
        super().__init__()
        self._direct = direct

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # noqa: D102
        newurl = page_request_url(newurl)
        if not private_network_allowed():
            _guard_url(newurl, self._direct)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def _opener(direct, deadline):
    handlers = deadline_handlers(deadline)
    if direct:
        handlers.append(ProxyHandler({}))
    handlers.append(_GuardedRedirects(direct))
    handlers.append(HTTPCookieProcessor(_COOKIE_JAR))
    return build_opener(*handlers)


def _read_error_body(err, max_bytes):
    """Body of an HTTPError, under the same binary/size rules as a 2xx body."""
    headers = err.headers
    content_type = (headers.get("content-type", "") if headers else "") or ""
    kind = binary_kind(content_type)
    try:
        # An error page that is actually a PNG is still binary: decoding it
        # yields noise instead of a message.
        if kind:
            raise BinaryBodyError(content_type, kind)
        return content_type, _read_capped(err, max_bytes)
    finally:
        err.close()


def fetch_text(url, method="GET", headers=None, body=None, timeout=DEFAULT_TIMEOUT,
               max_bytes=MAX_BODY_BYTES):
    """Fetch an http(s) URL, return (status, decoded_body, final_url)."""
    deadline = time.monotonic() + timeout
    # Explicit scheme allowlist before anything touches the network. netio does
    # the same check; keeping it local makes the urllib call site auditable.
    if urllib.parse.urlsplit(url).scheme.lower() not in ("http", "https"):
        raise RuntimeError(f"disallowed URL scheme (want http/https): {url[:80]}")
    url = page_request_url(url)
    direct = _FORCE_DIRECT or should_bypass_proxy(
        urllib.parse.urlsplit(url).hostname or "")
    _guard_url(url, direct)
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
        with _opener(direct, deadline).open(req, timeout=timeout) as r:  # noqa: S310
            content_type = r.headers.get("content-type", "") or ""
            # Refuse a binary body before spending a byte of the budget on it.
            kind = binary_kind(content_type)
            if kind:
                raise BinaryBodyError(content_type, kind)
            # HTTPResponse uses None for unbounded framing and zero for no-body responses.
            expected_length = r.length
            if expected_length is not None and expected_length > max_bytes:
                raise BodyTooLargeError(max_bytes)
            try:
                raw = _read_capped(r, max_bytes)
            except IncompleteRead as error:
                raise RuntimeError("incomplete HTTP response body") from error
            if expected_length is not None and len(raw) != expected_length:
                raise RuntimeError("incomplete HTTP response body")
            charset = ""
            try:
                charset = r.headers.get_content_charset() or ""
            except AttributeError:
                charset = ""
            text = decode_body(raw, f"charset={charset}" if charset else "")
            return r.status, text, r.geturl()
    except urllib.error.HTTPError as e:
        _content_type, raw = _read_error_body(e, max_bytes)
        charset = ""
        try:
            charset = e.headers.get_content_charset() or ""
        except AttributeError:
            charset = ""
        text = decode_body(raw, f"charset={charset}" if charset else "")
        return e.code, HttpResponseBody(text, e.headers), e.geturl() or url


# ------------------------------------------------- html -> markdown ----
_ENTITIES = {
    "amp": "&", "lt": "<", "gt": ">", "quot": '"', "apos": "'",
    "nbsp": " ", "ensp": " ", "emsp": " ", "thinsp": " ",
    "mdash": "—", "ndash": "–", "middot": "·", "bull": "•", "para": "¶", "sect": "§",
    "ldquo": "“", "rdquo": "”", "lsquo": "‘", "rsquo": "’", "laquo": "«", "raquo": "»",
    "hellip": "…", "copy": "©", "reg": "®", "trade": "™",
    "times": "×", "divide": "÷", "plusmn": "±", "deg": "°",
    "le": "≤", "ge": "≥", "ne": "≠", "approx": "≈",
    "rarr": "→", "larr": "←", "uarr": "↑", "darr": "↓",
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


_TAG_STRIP_RE = re.compile(r"<(?:[^>\"']|\"[^\"]*\"|'[^']*')*>")


def _inline(s):
    stripped = re.sub(r"<(script|style|noscript|svg)[^>]*>[\s\S]*?</\1>", "", s, flags=re.I)
    stripped = _TAG_STRIP_RE.sub("", stripped)
    return re.sub(r"[ \t]+", " ", _decode_entities(stripped)).strip()


# ------------------------------------------------- boilerplate removal ----
# Chrome is removed *before* conversion, by block, with a depth counter. A
# plain `<div class="footer">[\s\S]*?</div>` stops at the first nested close
# and leaves the footer's own children behind; counting the same tag name
# keeps the whole block. Nothing here is a DOM: it is one left-to-right scan.
_VOID_TAGS = frozenset({
    "area", "base", "br", "col", "embed", "hr", "img", "input",
    "link", "meta", "param", "source", "track", "wbr",
})
_BLOCK_TAGS = frozenset({
    "div", "section", "aside", "nav", "footer", "header", "form",
    "ul", "ol", "table", "figure", "p", "span", "a", "h1", "h2", "h3", "h4", "h5", "h6",
})
# Dropped by tag name alone: these never hold article text.
_DROP_TAGS = frozenset({"nav", "footer", "aside", "form"})
# Whole-token matches on class/id.
_BOILERPLATE_EXACT = frozenset({
    "ad", "ads", "adslot", "ad-slot", "adverts", "advertisement", "advertisements",
    "adsbygoogle", "sponsor", "sponsored", "promo", "promoted", "promotion",
    "share", "shares", "sharing", "share-buttons", "share-bar", "social", "socials",
    "related", "related-posts", "related-articles", "recommend", "recommended",
    "read-next", "readmore", "newsletter", "subscribe", "signup", "sign-up", "subscription",
    "sidebar", "widget", "widgets", "widget-area", "comment", "comments", "comment-list",
    "comment-form", "comment-area", "disqus", "disqus_thread", "reply", "replies", "responses",
    "breadcrumb", "breadcrumbs", "toc", "table-of-contents", "on-this-page",
    "cookie", "cookies", "cookie-banner", "consent", "gdpr", "banner", "popup", "modal",
    "overlay", "footer", "site-footer", "page-footer", "nav", "navigation", "navbar", "menu",
    "topnav", "top-bar", "site-nav", "main-nav", "post-nav", "post-navigation",
    "pagination", "pager", "paging", "prev-next", "next-prev", "tags", "tag-list",
    "skip-link", "skip-to-content", "jump-link", "mw-jump-link", "sr-only",
    "visually-hidden", "screen-reader-text", "catlinks", "p-lang-btn",
    "interlanguage-link", "vector-header", "vector-main-menu",
    "vector-page-toolbar", "vector-column-start", "vector-column-end",
    "masthead", "icp", "beian",
})
# First segment of a compound token (`related-articles` -> `related`).
_BOILERPLATE_HEADS = frozenset({
    "ad", "ads", "adslot", "advert", "advertisement", "adsbygoogle", "sponsor", "sponsored",
    "promo", "promoted", "share", "shares", "sharing", "social", "related", "recommend",
    "recommended", "read-next", "newsletter", "subscribe", "signup", "sidebar", "widget",
    "comment", "comments", "disqus", "reply", "responses", "breadcrumb", "breadcrumbs", "toc",
    "cookie", "cookies", "consent", "popup", "overlay", "masthead", "icp", "beian",
    "nav", "menu", "footer", "banner", "pagination", "pager",
})
# Last segment (`gallery-nav`, `inline-promo` -> nav, promo).
_BOILERPLATE_TAILS = frozenset({
    "nav", "menu", "footer", "sidebar", "widget", "comments",
    "share", "promo", "ad", "ads", "banner", "popup", "toc",
})

_TAG_RE = re.compile(r"<(/?)([a-zA-Z][\w-]*)((?:\"[^\"]*\"|'[^']*'|[^>\"'])*)>")
_ATTR_RE = re.compile(r"(?:class|id)\s*=\s*[\"']([^\"']*)[\"']", re.I)
_SELF_CLOSING_RE = re.compile(r"/\s*$")
_BLOCK_END_RES = {}

# Inline hiding: no CSS engine, but the two styles and the boolean attribute
# that keyword-stuffers actually ship are visible in the tag text itself.
_HIDDEN_STYLE_RE = re.compile(r"style\s*=\s*([\"'])([\s\S]*?)\1", re.I)
_HIDDEN_STYLE_VALUE_RE = re.compile(r"(?:display\s*:\s*none|visibility\s*:\s*hidden)", re.I)
_QUOTED_ATTR_VALUE_RE = re.compile(r"=\s*(?:\"[^\"]*\"|'[^']*')")
_HIDDEN_ATTR_RE = re.compile(r"\shidden(?=[\s/>=]|$)", re.I)


_BOILERPLATE_ROLE_RE = re.compile(
    r"\brole\s*=\s*[\"']\s*(?:navigation|banner|complementary|contentinfo|search)\s*[\"']", re.I)


def _is_boilerplate_attr(tag_text):
    if _BOILERPLATE_ROLE_RE.search(tag_text):
        return True
    m = _ATTR_RE.search(tag_text)
    if not m:
        return False
    for raw in m.group(1).lower().split():
        if not raw:
            continue
        if raw in _BOILERPLATE_EXACT:
            return True
        parts = re.split(r"[-_]", raw)
        if len(parts) > 1 and (parts[0] in _BOILERPLATE_HEADS or parts[-1] in _BOILERPLATE_TAILS):
            return True
    return False


def _is_hidden_attr(tag_text):
    """True for inline `display:none` / `visibility:hidden` / boolean `hidden`."""
    style = _HIDDEN_STYLE_RE.search(tag_text)
    if style and _HIDDEN_STYLE_VALUE_RE.search(style.group(2)):
        return True
    # Strip quoted values first, or `title="... hidden ..."` reads as the
    # boolean attribute. `\\shidden` also keeps `data-hidden`/`aria-hidden` out.
    bare = _QUOTED_ATTR_VALUE_RE.sub("=", tag_text)
    return _HIDDEN_ATTR_RE.search(bare) is not None


def _block_end(html, start, name):
    """End offset (exclusive) of the block opened at `start`, or None if unclosed."""
    rx = _BLOCK_END_RES.get(name)
    if rx is None:
        rx = re.compile(r"<(/?)" + name + r"\b((?:\"[^\"]*\"|'[^']*'|[^>\"'])*)>", re.I)
        _BLOCK_END_RES[name] = rx
    depth, pos = 1, start
    while True:
        m = rx.search(html, pos)
        if not m:
            return None
        if m.group(1):
            depth -= 1
            if depth == 0:
                return m.end()
        elif not _SELF_CLOSING_RE.search(m.group(2)) and name not in _VOID_TAGS:
            depth += 1
        pos = m.end()


def _drop_boilerplate(html, drop_tags=_DROP_TAGS):
    """Remove chrome blocks.

    An article's own <header> (h1 + byline, no nav) is kept: dropping every
    <header> loses the byline on most CMS themes.
    """
    out, last, pos = [], 0, 0
    while True:
        m = _TAG_RE.search(html, pos)
        if not m:
            break
        pos = m.end()
        if m.group(1):
            continue
        name = m.group(2).lower()
        hidden = _is_hidden_attr(m.group(0))
        # A hidden block is never article text, whatever tag carries it. A void
        # element carries no text at all, so it is not worth a block scan.
        if name in _VOID_TAGS:
            continue
        if not hidden and name not in _BLOCK_TAGS:
            continue
        by_attr = hidden or _is_boilerplate_attr(m.group(0))
        if not by_attr and name not in drop_tags:
            continue
        end = _block_end(html, m.end(), name)
        # An unclosed block is more likely a truncated page than chrome: leaving
        # it in costs a few words, eating it would cost the article.
        if end is None:
            continue
        if name == "header" and not by_attr:
            inner = html[m.end():end]
            if re.search(r"<h1\b", inner, re.I) and not re.search(r"<nav\b", inner, re.I):
                continue
        out.append(html[last:m.start()])
        last = end
        pos = end
    out.append(html[last:])
    return "".join(out)


# ------------------------------------------------- code blocks ----
# <pre> is extracted into a placeholder before tag stripping, so its
# indentation and internal blank lines never pass through the whitespace
# collapser. The fence itself is restored after normalization for the same
# reason. Inline <code> is rendered as `code` while it is still a tag.
_PRE_BLOCK_RE = re.compile(
    r"<pre\b((?:\"[^\"]*\"|'[^']*'|[^>\"'])*)>([\s\S]*?)</pre>", re.I)
_INLINE_CODE_RE = re.compile(
    r"<code\b((?:\"[^\"]*\"|'[^']*'|[^>\"'])*)>([\s\S]*?)</code>", re.I)
_PRE_INNER_CODE_RE = re.compile(
    r"<code\b((?:\"[^\"]*\"|'[^']*'|[^>\"'])*)>([\s\S]*?)</code>", re.I)
_CLASS_ATTR_RE = re.compile(r"class\s*=\s*[\"']([^\"']*)[\"']", re.I)
_LANG_HINT_RE = re.compile(r"\b(?:language|lang)-([a-z0-9_+#.-]+)", re.I)
_LANG_SANITIZE_RE = re.compile(r"[^a-z0-9_+#.-]")
_LEADING_BLANK_LINES_RE = re.compile(r"^(?:[ \t]*\n)+")
_TRAILING_BLANK_LINES_RE = re.compile(r"(?:\n[ \t]*)+$")
_BR_RE = re.compile(r"<br\s*/?>", re.I)


def _language_hint(attrs):
    cls = _CLASS_ATTR_RE.search(attrs or "")
    if not cls:
        return ""
    hint = _LANG_HINT_RE.search(cls.group(1))
    if not hint:
        return ""
    return _LANG_SANITIZE_RE.sub("", hint.group(1).lower())


def _render_pre_block(attrs, body):
    inner = _PRE_INNER_CODE_RE.search(body)
    lang = _language_hint(attrs) or (_language_hint(inner.group(1)) if inner else "")
    code = _BR_RE.sub("\n", body)
    code = _TAG_STRIP_RE.sub("", code)
    code = _decode_entities(code).replace("\r\n", "\n")
    # Blank lines at the edges only: internal newlines and indentation are the
    # code, and the whole point of the placeholder is to keep them verbatim.
    code = _LEADING_BLANK_LINES_RE.sub("", code)
    code = _TRAILING_BLANK_LINES_RE.sub("", code)
    if not code.strip():
        return ""
    fence = "````" if "```" in code else "```"
    return f"\n\n{fence}{lang}\n{code}\n{fence}\n\n"


def _render_inline_code(body):
    text = re.sub(r"[ \t]+", " ", _TAG_STRIP_RE.sub("", body)).strip()
    # A multi-line <code> is a mislabelled block, not an inline span: leave the
    # tag to the normal stripper instead of inventing a broken backtick run.
    if not text or "\n" in text:
        return None
    return f"`` {text} ``" if "`" in text else f"`{text}`"


def _restore_code_blocks(text, blocks):
    for i, block in enumerate(blocks):
        token = f"\u0000CODEBLOCK{i}\u0000"
        if not block:
            text = text.replace(token, "")
            continue
        # Function replacer: a code block may legitimately contain `\1`.
        text = re.sub(r"\n*" + re.escape(token) + r"\n*", lambda _m, b=block: b, text)
    return text.strip()


def html_to_markdown(html):
    """Extraction tuned for article pages, not a general HTML parser."""
    # <head> holds no article text, but its <title>/<meta> text would land in
    # the body as a stray line right above the real headline.
    h = re.sub(r"<head\b[^>]*>[\s\S]*?</head>", "", html, flags=re.I)
    for pat in (r"<script[\s\S]*?</script>", r"<style[\s\S]*?</style>",
                r"<noscript[\s\S]*?</noscript>", r"<!--[\s\S]*?-->"):
        h = re.sub(pat, "", h, flags=re.I)
    h = _drop_boilerplate(h)
    # Code first: a placeholder survives every later whitespace pass untouched.
    code_blocks = []

    def _pre_repl(m):
        token = f"\u0000CODEBLOCK{len(code_blocks)}\u0000"
        code_blocks.append(_render_pre_block(m.group(1), m.group(2)))
        return f"\n\n{token}\n\n"

    h = _PRE_BLOCK_RE.sub(_pre_repl, h)

    def _inline_repl(m):
        rendered = _render_inline_code(m.group(2))
        return rendered if rendered is not None else m.group(0)

    h = _INLINE_CODE_RE.sub(_inline_repl, h)
    title_match = re.search(r"<title[^>]*>([\s\S]*?)</title>", h, re.I)
    title = title_match.group(1) if title_match else ""
    desc_match = re.search(r"<meta[^>]+name=[\"']description[\"'][^>]+content=[\"']([^\"']+)[\"']", h, re.I)
    if desc_match is None:
        desc_match = re.search(r"<meta[^>]+content=[\"']([^\"']+)[\"'][^>]+name=[\"']description[\"']", h, re.I)
    desc = desc_match.group(1) if desc_match else ""

    h = re.sub(r"<h([1-6])[^>]*>([\s\S]*?)</h\1>",
               lambda m: f"\n\n{'#' * int(m.group(1))} {_inline(m.group(2))}\n\n", h, flags=re.I)
    h = re.sub(r"<li[^>]*>([\s\S]*?)</li>", lambda m: f"\n- {_inline(m.group(1))}", h, flags=re.I)
    # Cells become `a | b | c` per row — process each <tr> as a unit so
    # pretty-printed newlines between <td> tags (or <p> inside <td>) do not
    # shatter one table row into vertical lines and get their `|` stripped.
    def _table_row(m):
        cells = [_inline(cm.group(2)) for cm in re.finditer(
            r"<t([dh])\b(?:[^>\"']|\"[^\"]*\"|'[^']*')*>([\s\S]*?)</t\1>",
            m.group(1), flags=re.I)]
        return f"\n{' | '.join(cells)}\n" if cells else "\n"

    h = re.sub(r"<tr\b(?:[^>\"']|\"[^\"]*\"|'[^']*')*>([\s\S]*?)</tr>", _table_row, h, flags=re.I)
    h = re.sub(r"<t([dh])\b(?:[^>\"']|\"[^\"]*\"|'[^']*')*>([\s\S]*?)</t\1>",
               lambda m: f"{_inline(m.group(2))} | ", h, flags=re.I)
    h = re.sub(r"</(p|div|section|article|blockquote|pre)>", "\n\n", h, flags=re.I)
    h = re.sub(r"<br\s*/?>", "\n", h, flags=re.I)
    h = re.sub(r"<hr\s*/?>", "\n\n---\n\n", h, flags=re.I)
    h = _TAG_STRIP_RE.sub(" ", h)
    text = _decode_entities(h)
    text = re.sub(r"[ \t]+", " ", text)
    text = re.sub(r" *\n *", "\n", text)
    text = re.sub(r"\n\s*\n\s*\n+", "\n\n", text)
    # Drop the separator we just added at the end of a row.
    text = re.sub(r"[ \t]*(?:\|[ \t]*)+$", "", text, flags=re.M)
    text = text.strip()
    # Restore last: the row cleanup above would eat a code line ending in `|`.
    text = _restore_code_blocks(text, code_blocks)
    # A CMS emits the same headline twice: <title> and the article's own <h1>.
    title_line = f"# {_inline(title)}" if title and title.strip() else ""
    if title_line and text.startswith(title_line + "\n"):
        text = text[len(title_line):].lstrip()
    meta = []
    if title_line:
        meta.append(title_line)
    if desc:
        meta.append(f"> {_inline(desc)}")
    if meta:
        text = "\n\n".join(meta) + "\n\n" + text
    return text


_NOT_FOUND_LABEL = re.compile(
    r"(?:page not found|not found|(?:该|此)?(?:页面|网页)不存在|(?:找不到|未找到)(?:该)?页面)[.!。！]?", re.I,
)
_NOT_FOUND_NOTICES = (
    re.compile(
        r"(?:the (?:requested )?|this |that )(?:page|document|resource|file|url)"
        r"(?:(?: you (?:are|were)| you['’]re) looking for)? "
        r"(?:could not be found|was not found|does not exist|is no longer available|has been removed)\b", re.I,
    ),
    re.compile(
        r"we (?:cannot|could not|can['’]t|couldn['’]t) find "
        r"(?:the (?:requested )?|this |that )?(?:page|document|resource|file|url)\b", re.I,
    ),
    re.compile(r"(?:您(?:所)?(?:请求|访问|查找)的|该|此)?(?:页面|网页)(?:不存在|已删除)"),
)


def _is_not_found_label(value):
    title = re.sub(r"^(?:error\s+)?404(?:\s*[-:：–—]\s*|\s+|$)", "", value, flags=re.I)
    label = re.split(r"\s+[-–—]\s+|[|｜]", title, maxsplit=1)[0].strip()
    return (not label and value != title) or _NOT_FOUND_LABEL.fullmatch(label) is not None


def _is_soft_404(html, markdown):
    # A missing-page notice in the lead distinguishes templates from articles
    # that explain the HTTP status, even when they have the same title.
    lead = re.search(r"^(?![#>])\S[^\r\n]*", markdown, re.M)
    notice = re.sub(r"^(?:sorry|抱歉)[,.!，。！\s]+", "", lead[0], flags=re.I) if lead else ""
    if notice and not (any(pattern.match(notice) for pattern in _NOT_FOUND_NOTICES)
                       or _is_not_found_label(notice)):
        return False
    heading = re.search(r"^# +([^\r\n]+)", markdown, re.M)
    if heading and _is_not_found_label(heading[1]):
        return True
    title = re.search(r"<title\b[^>]*>([\s\S]*?)</title>", html, re.I)
    return bool(title and _is_not_found_label(_inline(title[1])))


# ------------------------------------------- keyless MCP readers ----
def _mcp_fetch_text(url, tool_name, args, timeout):
    payload = {"jsonrpc": "2.0", "id": 1, "method": "tools/call",
               "params": {"name": tool_name, "arguments": args}}
    status, body, _ = fetch_text(url, method="POST", body=json.dumps(payload),
                                 headers={"content-type": "application/json",
                                          "accept": "application/json, text/event-stream"},
                                 timeout=timeout)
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
    if not isinstance(parsed, dict) or parsed.get("error"):
        return None
    result = parsed.get("result")
    if not isinstance(result, dict) or result.get("isError"):
        return None
    content = result.get("content")
    if not isinstance(content, list) or not content or not isinstance(content[0], dict):
        return None
    text = content[0].get("text")
    return text if isinstance(text, str) else None


_EXA_FETCH_ERROR_RE = re.compile(
    r"^(?:error fetching url|no content found)|\bCRAWL_(?:NOT_FOUND|TIMEOUT|LIVECRAWL_TIMEOUT|FAILED)\b",
    re.I,
)


def jina_upstream_error(body):
    boundary = re.search(r"^Markdown Content:[ \t]*\r?$", body, re.I | re.M)
    header = body[:boundary.start()] if boundary else body[:600]
    warn = re.search(r"^Warning:\s*(Target URL returned error\s+[45]\d\d\b[^\r\n]*)",
                     header, re.I | re.M)
    return warn[1] if warn else ""


def _extract_reader_date(text):
    head = str(text or "")[:600]
    m = re.search(r"(?:^|\n|\s)Published(?:\s+Time)?:\s*([^\n]+)", head, re.I)
    day = _to_day(m.group(1)) if m else None
    return ({"date": day, "date_kind": "published", "published_date": day}
            if day else {"date": None, "date_kind": None})


def _exa_fetch(url, max_chars, timeout):
    # Read enough to recognize a usable response before applying the output cap.
    read_limit = max(max_chars, 100)
    text = _mcp_fetch_text("https://mcp.exa.ai/mcp?tools=web_fetch_exa", "web_fetch_exa",
                           {"urls": [url], "maxCharacters": read_limit}, timeout)
    if not text or len(text) < 100 or _EXA_FETCH_ERROR_RE.search(text.strip()):
        return None
    # A response at the requested ceiling may already have been cut upstream.
    return {"via": "exa-mcp", "content": text, "truncated": len(text) >= max_chars,
            **_extract_reader_date(text)}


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
    results = inner.get("results") if isinstance(inner, dict) else None
    if not isinstance(results, list) or not results or not isinstance(results[0], dict):
        return None
    hit = results[0]
    excerpts = hit.get("excerpts")
    if not isinstance(excerpts, list) or not all(isinstance(item, str) for item in excerpts):
        return None
    content = "\n\n".join(excerpts).strip()
    if len(content) < 100:
        return None
    title = hit.get("title")
    head = f"# {title}\n\n" if isinstance(title, str) and title else ""
    return {"via": "parallel-mcp", "content": head + content}


# ---------------------------------------------------------------- dates ----
_PUBLISHED_META = (
    "article:published_time", "citation_publication_date", "citation_date",
    "citation_online_date", "weibo:article:create_at", "og:release_date",
    "datePublished", "datepublished", "pubdate",
    "publishdate", "parsely-pub-date", "sailthru.date", "dc.date",
    "dc.date.issued", "article:published", "date",
)
# Unqualified dates still participate in the legacy field's precedence.
_EXPLICIT_PUBLISHED_META = tuple(name for name in _PUBLISHED_META if name not in ("date", "dc.date"))
_MODIFIED_META = (
    "article:modified_time", "dateModified", "datemodified", "og:updated_time",
    "last-modified", "lastmod",
)
_DATE_META_NAMES = frozenset(name.lower() for name in _PUBLISHED_META + _MODIFIED_META)
_JSONLD_KEYS = {
    "legacy_published": ("datePublished", "dateCreated", "uploadDate", "datePosted"),
    "published": ("datePublished", "uploadDate", "datePosted"),
    "modified": ("dateModified", "lastReviewed"),
}
_JSONLD_RE = re.compile(
    r"<script[^>]+type\s*=\s*[\"']application/ld\+json[\"'][^>]*>([\s\S]*?)</script>", re.I)
_ARTICLE_TYPE = re.compile(r"(?:^|[/:#])(?:[a-z]*article|[a-z]*posting|apiReference)$", re.I)
_RELATED_TYPE = re.compile(r"(?:^|[/:#])(?:[a-z]*review|[a-z]*comment|answer)$", re.I)
_RELATED_PROPERTIES = frozenset((
    "comment", "comments", "review", "reviews", "isrelatedto", "relatedarticle", "itemreviewed", "mentions",
))


def _date_page_context(html, context=None):
    context = {"url": context} if isinstance(context, str) else context or {}
    requested_urls = [context.get(key) for key in ("url", "requestedUrl", "requested_url")
                      if isinstance(context.get(key), str) and context[key]]
    current_urls = [context.get(key) for key in ("finalUrl", "final_url", "canonicalUrl", "canonical_url")
                    if isinstance(context.get(key), str) and context[key]]
    base = (context.get("finalUrl") or context.get("final_url") or context.get("url")
            or context.get("requestedUrl") or context.get("requested_url") or next(iter(current_urls), None))
    for match in re.finditer(r"<link\b[^>]*>", html, re.I):
        rel = re.search(r"\srel\s*=\s*[\"']([^\"']+)[\"']", match.group(), re.I)
        href = re.search(r"\shref\s*=\s*[\"']([^\"']+)[\"']", match.group(), re.I)
        if rel and href and "canonical" in rel.group(1).lower().split():
            current_urls.append(_decode_entities(href.group(1)))
    base = base or next(iter(current_urls), None)

    def normalize(value, keep_fragment=False):
        if not isinstance(value, str) or not value:
            return None
        try:
            parsed = urllib.parse.urlsplit(urllib.parse.urljoin(base or "", value))
            if parsed.scheme.lower() not in ("http", "https") or not parsed.hostname:
                return None
            host = parsed.hostname.lower()
            if ":" in host:
                host = f"[{host}]"
            port = parsed.port
            if port and (parsed.scheme.lower(), port) not in (("http", 80), ("https", 443)):
                host += f":{port}"
            path = parsed.path or "/"
            if not keep_fragment:
                path = path.rstrip("/") or "/"
            return urllib.parse.urlunsplit((parsed.scheme.lower(), host, path, parsed.query,
                                            parsed.fragment if keep_fragment else ""))
        except ValueError:
            return None

    priorities = {}
    for priority, urls in ((1, requested_urls), (2, current_urls)):
        for url in map(normalize, urls):
            if url:
                priorities[url] = priority
    return normalize, priorities


def _jsonld_page_nodes(html, context=None):
    nodes = []
    main_ids = {}
    normalize, page_urls = _date_page_context(html, context)

    def node_id(value):
        if not isinstance(value, str) or not value:
            return None
        # Fragments identify separate nodes within the same page.
        return normalize(value, keep_fragment=True) or value

    def identity_urls(value):
        urls = []
        for entry in value if isinstance(value, list) else [value]:
            if isinstance(entry, str):
                urls.append(entry)
            elif isinstance(entry, dict):
                urls.extend(identity_urls(entry.get("@id") or entry.get("url")))
        return urls

    def identity(node):
        for key in ("mainEntityOfPage", "url", "@id"):
            urls = [url for url in map(normalize, identity_urls(node.get(key))) if url]
            if urls:
                return urls
        return []

    def belongs(node):
        urls = identity(node)
        return not page_urls or not urls or any(url in page_urls for url in urls)

    def match_rank(node):
        return max(((priority, 3 - index)
                    for index, key in enumerate(("mainEntityOfPage", "url", "@id"))
                    for url in identity_urls(node.get(key))
                    if (priority := page_urls.get(normalize(url), 0))), default=(0, 0))

    for match in _JSONLD_RE.finditer(html):
        try:
            data = json.loads(match.group(1))
        except (ValueError, TypeError):
            continue
        queue = deque((node, "page", 0) for node in (data if isinstance(data, list) else [data]))
        for _ in range(500):
            if not queue:
                break
            node, scope, parent_priority = queue.popleft()
            if not isinstance(node, dict):
                continue
            node_types = node.get("@type")
            types = node_types if isinstance(node_types, list) else [node_types]
            types = [kind for kind in types if isinstance(kind, str)]
            if scope == "nested" and any(_RELATED_TYPE.search(kind) for kind in types):
                continue
            nodes.append((node, scope, parent_priority, any(_ARTICLE_TYPE.search(kind) for kind in types)))
            for key, value in node.items():
                if key.lower() in _RELATED_PROPERTIES:
                    continue
                if key == "@graph":
                    child_scope = scope
                elif key == "mainEntity" and scope != "nested":
                    child_scope = "main"
                else:
                    child_scope = "nested"
                relevant_main = key == "mainEntity" and child_scope == "main" and belongs(node)
                child_priority = (match_rank(node)[0] or parent_priority) if relevant_main else 0
                for child in value if isinstance(value, list) else [value]:
                    if relevant_main:
                        reference = child.get("@id") if isinstance(child, dict) else child
                        reference_id = node_id(reference)
                        if reference_id:
                            main_ids[reference_id] = max(main_ids.get(reference_id, 0), child_priority)
                    if not isinstance(child, dict):
                        continue
                    queue.append((child, "main" if relevant_main else "nested" if child_scope == "main" else child_scope,
                                  child_priority))
    articles = [(node, scope) for node, scope, _, article in nodes if article]
    page_articles = [node for node, scope in articles if scope == "page"]
    main_entity = matching = None
    main_priority, matching_rank = 0, (0, 0)
    for node, scope, parent_priority, article in nodes:
        if not belongs(node):
            continue
        rank = match_rank(node)
        if article and rank > matching_rank:
            matching, matching_rank = node, rank
        referenced_priority = main_ids.get(node_id(node.get("@id")))
        if not node.get("@type") or (scope != "main" and referenced_priority is None):
            continue
        # An entity without a URL inherits its WebPage's rank. When both have URLs, use the weaker match.
        priority = rank[0]
        source_priority = max(parent_priority, referenced_priority or 0)
        entity_priority = min(source_priority, priority) if source_priority and priority else source_priority or priority
        if main_entity is None or entity_priority > main_priority:
            main_entity, main_priority = node, entity_priority
    primary = ((main_entity if main_priority and main_priority >= matching_rank[0] else matching)
               or main_entity
               or next((node for node in page_articles if belongs(node) and node.get("mainEntityOfPage")), None)
               or next((node for node in page_articles if belongs(node)), None)
               or next((node for node, _ in articles if belongs(node)), None))
    if primary is None:
        return [] if articles else [node for node, scope, _, _ in nodes if scope != "nested" and belongs(node)]
    article_id = node_id(primary.get("@id"))
    # Multiple blocks can describe the same article. Both dates must come from that article.
    if article_id:
        return [node for node, _, _, _ in nodes if node_id(node.get("@id")) == article_id]
    return [primary]


def _jsonld_dates(html, context=None):
    dates = {}
    for node in _jsonld_page_nodes(html, context):
        for field, keys in _JSONLD_KEYS.items():
            if field in dates:
                continue
            for key in keys:
                value = node.get(key)
                day = _to_day(value) if isinstance(value, str) else None
                if not day:
                    continue
                dates[field] = day
                break
    return dates


def _meta_dates(html):
    dates = {}
    for match in re.finditer(r"<meta\b[^>]*>", html, re.I):
        tag = match.group()
        attrs = re.finditer(r"\s(?:property|name|itemprop)\s*=\s*[\"']([^\"']+)[\"']", tag, re.I)
        names = (attr.group(1).lower() for attr in attrs)
        keys = [name for name in names if name in _DATE_META_NAMES and name not in dates]
        if not keys:
            continue
        content = re.search(r"\scontent\s*=\s*[\"']([^\"']+)[\"']", tag, re.I)
        day = _to_day(content.group(1)) if content else None
        if not day:
            continue
        for key in keys:
            dates[key] = day
    return dates


def page_date_fields(page):
    date = page.get("date")
    fields = {"date": date, "date_kind": page.get("date_kind")} if date else {}
    for key in ("published_date", "modified_date"):
        if page.get(key):
            fields[key] = page[key]
    return fields


_DATE_CHROME_TAGS = frozenset({"aside", "nav"})


def _date_html_scope(html):
    body = _drop_boilerplate(html, _DATE_CHROME_TAGS)
    tags = re.compile(r"<(/?)([a-zA-Z][\w-]*)((?:\"[^\"]*\"|'[^']*'|[^>\"'])*)>")
    out = []
    last = cursor = 0
    while True:
        match = tags.search(body, cursor)
        if not match:
            break
        cursor = match.end()
        name = match.group(2).lower()
        if match.group(1) or name in _VOID_TAGS:
            continue
        itemtype = re.search(r"\sitemtype\s*=\s*[\"']([^\"']+)[\"']", match.group(), re.I)
        itemprop = re.search(r"\sitemprop\s*=\s*[\"']([^\"']+)[\"']", match.group(), re.I)
        if not (itemtype and re.search(r"(?:^|[/:#])(?:[a-z]*comment|answer)(?:\s|$)", itemtype.group(1), re.I)
                or itemprop and any(prop in _RELATED_PROPERTIES for prop in itemprop.group(1).lower().split())):
            continue
        end = _block_end(body, cursor, name)
        if end is None:
            continue
        out.append(body[last:match.start()])
        last = cursor = end
    return "".join(out) + body[last:]


def extract_page_date(html, context=None):
    """Publish/update date of a page as `YYYY-MM-DD`.

    A search hit's snippet never says when the page was written, so freshness
    claims are unverifiable without the page's own date. Reads the shapes that
    actually ship: the OpenGraph/article meta family, JSON-LD
    datePublished/dateModified, and <time datetime>. Cheap regex pass over the
    head of the document — no DOM, no dependency.
    """
    head = (html or "")[:300000]
    if not head:
        return {"date": None, "date_kind": None}

    body = _date_html_scope(head)
    meta = _meta_dates(body)

    def first_meta(keys):
        for key in keys:
            value = meta.get(key.lower())
            if value:
                return value
        return None

    ld = _jsonld_dates(body, context)
    times = _time_dates(body)
    meta_modified = first_meta(_MODIFIED_META)
    published = first_meta(_EXPLICIT_PUBLISHED_META) or ld.get("published") or times.get("published_date")
    modified = meta_modified or ld.get("modified") or times.get("modified_date")
    visible = {} if published and modified else _visible_page_dates(body)

    # Keep the original single-date precedence for existing callers.
    legacy_published = first_meta(_PUBLISHED_META) or ld.get("legacy_published")
    date = meta_modified or legacy_published or times.get("first") or ld.get("modified") or visible.get("date")
    if meta_modified:
        date_kind = "modified"
    elif legacy_published:
        date_kind = "published"
    elif times.get("first"):
        date_kind = times["first_kind"]
    elif ld.get("modified"):
        date_kind = "modified"
    else:
        date_kind = visible.get("date_kind")
    return {"date": date, "date_kind": date_kind, **page_date_fields({
        "published_date": published or visible.get("published_date"),
        "modified_date": modified or visible.get("modified_date"),
    })}


def _time_dates(html):
    fields = {}
    for tag in re.finditer(r"<(?:time|relative-time|date-time)\b[^>]*>", html, re.I):
        raw = re.search(r"\sdatetime\s*=\s*[\"']([^\"']+)[\"']", tag.group(0), re.I)
        date = _to_day(raw.group(1)) if raw else None
        if not date:
            continue
        prop = re.search(r"\sitemprop\s*=\s*[\"'](datePublished|dateModified)[\"']", tag.group(0), re.I)
        kind = "modified" if prop and prop.group(1).lower() == "datemodified" else "published"
        fields.setdefault("first", date)
        fields.setdefault("first_kind", kind)
        if not prop:
            continue
        fields.setdefault(f"{kind}_date", date)
        if "published_date" in fields and "modified_date" in fields:
            break
    return fields


# Explicit publish/update labels only: a bare date in body text is usually a
# link target, a release number, or a copyright year, not this page's date.
_VISIBLE_DATE_RE = re.compile(
    r"(?:发布时间|发表于|更新时间|Published(?:\s+on)?|Updated(?:\s+on)?)\s*[:：]?\s*"
    r"(\d{4}\s*[-/年]\s*\d{1,2}\s*[-/月]\s*\d{1,2}日?)", re.I)


def _visible_page_dates(html):
    scope = str(html or "")[:25000]
    scope = re.sub(r"<head\b[^>]*>[\s\S]*?</head>", " ", scope, flags=re.I)
    scope = re.sub(r"<script[\s\S]*?</script>", " ", scope, flags=re.I)
    scope = re.sub(r"<style[\s\S]*?</style>", " ", scope, flags=re.I)
    fields = {}
    for match in _VISIBLE_DATE_RE.finditer(_TAG_STRIP_RE.sub(" ", scope)):
        date = _to_day(match.group(1))
        if not date:
            continue
        kind = "modified" if re.search(r"更新|updated", match.group(0), re.I) else "published"
        fields.setdefault("date", date)
        fields.setdefault("date_kind", kind)
        fields.setdefault(f"{kind}_date", date)
        if "published_date" in fields and "modified_date" in fields:
            break
    return fields


_MONTH_NAMES = ("jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec")
_MONTH_TOKEN = "(?a:(?:" + "|".join(_MONTH_NAMES) + r")[a-z]*)"
_NAMED_MONTH = re.compile(r"(?<![a-z])" + _MONTH_TOKEN, re.I)
_NAMED_MONTH_GROUP = "(?P<month>" + _MONTH_TOKEN + ")"
_NAMED_DATE_SEPARATOR = r"[\s.,/-]"
_NAMED_DATES = (
    re.compile(r"\b(?P<year>\d{4})" + _NAMED_DATE_SEPARATOR + "*" + _NAMED_MONTH_GROUP
               + _NAMED_DATE_SEPARATOR + r"*(?P<day>\d{1,2})\b", re.I),
    re.compile(r"\b(?P<day>\d{1,2})" + _NAMED_DATE_SEPARATOR + "*" + _NAMED_MONTH_GROUP
               + _NAMED_DATE_SEPARATOR + r"*(?P<year>\d{4}|\d{2})\b(?!:)", re.I),
    re.compile(r"\b" + _NAMED_MONTH_GROUP + _NAMED_DATE_SEPARATOR + r"*(?P<day>\d{1,2})"
               + _NAMED_DATE_SEPARATOR + r"+(?:(?P<time>\d{1,2}:\d{2}(?::\d{2})?)\s+)?(?P<year>\d{4}|\d{2})\b(?!:)", re.I),
)
_NAMED_DATE_PREFIX = re.compile(r"(?:(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*[,.\s]*)?", re.I)


def _to_day(raw):
    """Normalize the date shapes that appear in the wild to `YYYY-MM-DD`."""
    if not raw:
        return None
    text = str(raw).strip()
    # arXiv and Chinese CMSes write `2023/05/17`; a single-digit month/day
    # (`2026-3-5`) is common too and email.utils is not portable about it.
    direct = (re.search(r"(?P<year>[0-9]{4})\s*年\s*(?P<month>[0-9]{1,2})\s*月\s*(?P<day>[0-9]{1,2})(?![0-9])", text)
              or re.match(r"(?P<year>[0-9]{4})\s*(?P<sep>[-/])\s*(?P<month>[0-9]{1,2})"
                          r"\s*(?P=sep)\s*(?P<day>[0-9]{1,2})(?![0-9])", text))
    parts = (direct
             or re.match(r"(?P<year>[0-9]{4})[\s.,/-]+(?P<month>[0-9]{1,2})[\s.,/-]+(?P<day>[0-9]{1,2})(?![0-9])", text)
             or re.match(r"(?P<month>[0-9]{1,2})[\s.,/-]+(?P<day>[0-9]{1,2})[\s.,/-]+(?P<year>[0-9]{4})(?![0-9])", text))
    if parts:
        year, month, day = parts.group("year", "month", "day")
        date = f"{year}-{month.zfill(2)}-{day.zfill(2)}"
        if not is_calendar_date(date):
            return None
        if direct or parts.end() == len(text):
            return date
    if re.fullmatch(r"\d{10}", text):
        return _iso_day(int(text))
    if re.fullmatch(r"\d{13}", text):
        return _iso_day(int(text) // 1000)
    # A real date string carries a four-digit year or a month name; anything else
    # is a stray number ("0" would otherwise parse as a date).
    if not re.search(r"\d{4}|[A-Za-z]{3}", text):
        return None
    named_date = next((match for pattern in _NAMED_DATES if (match := pattern.search(text))), None)
    if named_date:
        if not _NAMED_DATE_PREFIX.fullmatch(text[:named_date.start()].strip()):
            return None
        year = named_date["year"]
        full_year = int(year)
        if len(year) == 2:
            full_year += 2000 if full_year < 50 else 1900
        month = named_date["month"][:3].lower()
        day = int(named_date["day"])
        date = f"{full_year:04d}-{_MONTH_NAMES.index(month) + 1:02d}-{day:02d}"
        if not is_calendar_date(date):
            return None
        suffix = text[named_date.end():].strip()
        clock = " ".join(part for part in (named_date.groupdict().get("time"), suffix) if part)
        if not clock:
            return date
        # email.utils treats years below 100 as abbreviations.
        if full_year < 100:
            return None
        text = f"{day} {month} {full_year} {clock}"
    elif _NAMED_MONTH.search(text):
        return None
    try:
        dt = email.utils.parsedate_to_datetime(text)
        if dt.tzinfo is not None:
            dt = dt.astimezone(datetime.timezone.utc)
    except (TypeError, ValueError, OverflowError):
        return None
    return _recent_day(dt)


def _iso_day(epoch_seconds):
    return _recent_day(datetime.datetime.fromtimestamp(epoch_seconds, datetime.timezone.utc))


def _recent_day(dt):
    # Outside 1990..2100 is a parse artifact (epoch 0, a stray counter).
    return dt.date().isoformat() if 1990 <= dt.year <= 2100 else None


def _record_reader_key_outcome(outcome):
    def update(state):
        pool = cd.KeyPool(state=state.get("__keys"))
        pool.apply_outcome(outcome)
        if not pool.dirty:
            return False
        if pool.state:
            state["__keys"] = pool.state
        else:
            state.pop("__keys", None)
        return True

    _update_cooldowns(update)


def _firecrawl_fetch(url, timeout, max_chars):
    from safe_text import one_line, redact_secrets, truncate_text

    keys = cd.resolve_keys("firecrawl", "FIRECRAWL_API_KEY")
    if not keys:
        return None, ""
    pool = cd.KeyPool(state=_load_cooldowns().get("__keys"))
    last_error = ""
    for key in keys:
        if pool.is_cooling(key):
            continue
        key_id = cd._key_id(key)
        started = int(time.time() * 1000)
        reset_ms = None
        try:
            status, body, _ = fetch_text(
                "https://api.firecrawl.dev/v1/scrape", method="POST",
                headers={"content-type": "application/json", "authorization": f"Bearer {key}"},
                body=json.dumps({"url": url, "formats": ["markdown"]}), timeout=timeout)
            try:
                res = json.loads(body)
            except ValueError:
                res = {}  # Classify HTTP errors even when their body is not JSON.
            res = res if isinstance(res, dict) else {}
            data = res.get("data")
            content = data.get("markdown") if isinstance(data, dict) else None
            if status == 200 and res.get("success") is not False and isinstance(content, str) and len(content) > 100:
                _record_reader_key_outcome({"id": key_id, "at": started})
                return {"ok": True, "via": "firecrawl", "url": url,
                        "chars": len(content), "truncated": len(content) > max_chars,
                        "content": truncate_text(content, max_chars)}, ""
            message = f"HTTP {status}: {res.get('error') or body or 'empty extraction'}"
            kind = cd.classify_failure(message, status)
            reset_ms = getattr(body, "reset_ms", None)
        except (RuntimeError, OSError, urllib.error.URLError, ValueError) as error:
            message = str(error)
            kind = cd.classify_failure(error)
        # Providers sometimes echo the supplied token. Never put it into the ledger.
        for secret in sorted(keys, key=len, reverse=True):
            message = message.replace(secret, "[REDACTED]")
        last_error = one_line(redact_secrets(message))
        if kind not in (cd.AUTH, cd.RATE_LIMIT):
            break
        _record_reader_key_outcome({"id": key_id, "at": int(time.time() * 1000), "kind": kind,
                                    "reset_ms": reset_ms, "reason": last_error})
    return None, last_error


def fetch_readable(url, timeout=None, max_chars=20000, direct=False, *, allow_final_url=None,
                   default_timeout=DEFAULT_TIMEOUT):
    """URL -> {ok, via, chars, content} or {ok: False, error}."""
    from safe_text import truncate_text

    reader_timeout = max(default_timeout, 20) if timeout is None else timeout
    if timeout is None:
        timeout = default_timeout

    if direct:
        set_force_direct(True)
    # Refuse to be a proxy into the caller's own network: `fetch
    # http://127.0.0.1:6379/` used to be a working Redis probe. Literal-host
    # check runs unconditionally here (matching page.mjs); local DNS check runs
    # inside fetch_text only when going direct so proxy fake-IP/poisoned DNS
    # never blocks reader fallbacks.
    try:
        assert_public_url(url)
    except RuntimeError as e:
        return {"ok": False, "url": url, "error": str(e)}

    # 1) Direct fetch + local extraction.
    direct_error = ""
    try:
        status, body, final_url = fetch_text(url, timeout=timeout)
        if allow_final_url is not None and not allow_final_url(final_url):
            return {"ok": False, "url": url, "error": "page destination is outside the requested site filters"}
        if status == 200 and body and "<" in body and ">" in body:
            md = html_to_markdown(body)
            if _is_soft_404(body, md):
                return {"ok": False, "url": url, "error": "page not found (soft 404, HTTP 200)"}
            if len(md) > 200:
                return {"ok": True, "via": "direct", "url": url, "final_url": final_url,
                        "chars": len(md), "truncated": len(md) > max_chars,
                        "content": truncate_text(md, max_chars),
                        **extract_page_date(body, {"url": url, "final_url": final_url})}
    except BinaryBodyError as e:
        # A definitively binary body will not become readable by trying another
        # reader: fail the fetch now instead of burning the fallback chain.
        if e.binary_kind == "hard":
            return {"ok": False, "url": url, "error": str(e)}
        direct_error = f"{type(e).__name__}: {e}"
    except (RuntimeError, OSError, urllib.error.URLError) as e:
        direct_error = f"{type(e).__name__}: {e}"  # blocked/timeout → reader fallback
    except ValueError:
        return {"ok": False, "url": url, "error": "invalid URL in page request or redirect"}

    if allow_final_url is not None:
        # Readers do not establish which page their server ultimately read.
        return {"ok": False, "url": url, "error":
                "direct page read failed; fallback reader destination cannot be verified for the requested site filters"}

    # 1b) Keyless MCP readers — cleaner than the jina reader, no key required.
    for reader in (_exa_fetch, _parallel_fetch):
        try:
            got = reader(url, max_chars, reader_timeout)
        except (RuntimeError, OSError, urllib.error.URLError, ValueError):
            continue
        if got:
            return {"ok": True, "via": got["via"], "url": url,
                    "chars": len(got["content"]), "truncated": got.get("truncated", len(got["content"]) > max_chars),
                    "content": truncate_text(got["content"], max_chars), **page_date_fields(got)}

    # 2) Firecrawl scrape (when keyed) — higher quality extraction than the
    #    reader fallback, uses the key's quota.
    firecrawl, firecrawl_error = _firecrawl_fetch(url, timeout, max_chars)
    if firecrawl:
        return firecrawl

    # 3) r.jina.ai reader fallback (free, no key; rate-limited).
    try:
        status, body, _ = fetch_text(f"https://r.jina.ai/{url}",
                                     headers={"accept": "text/plain"}, timeout=timeout)
        if status == 200 and body:
            # Jina can report an upstream HTTP error in an otherwise successful response.
            error = jina_upstream_error(body)
            if error:
                return {"ok": False, "url": url, "error": error}
            if len(body.strip()) > 100:
                return {"ok": True, "via": "r.jina.ai", "url": url,
                        "chars": len(body), "truncated": len(body) > max_chars,
                        "content": truncate_text(body, max_chars),
                        **page_date_fields(_extract_reader_date(body))}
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
           "DEFAULT_TIMEOUT", "MAX_BODY_BYTES", "BinaryBodyError", "BodyTooLargeError",
           "binary_kind", "UA"]
