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
import urllib.error
import urllib.parse
import urllib.request
from http.cookiejar import CookieJar
from urllib.request import (
    BaseHandler,
    HTTPCookieProcessor,
    HTTPRedirectHandler,
    ProxyHandler,
    build_opener,
)

from netio import (
    assert_public_resolution,
    assert_public_url,
    decode_body,
    private_network_allowed,
    should_bypass_proxy,
)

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


def _declared_length(value):
    try:
        return int(str(value).strip())
    except (TypeError, ValueError):
        return -1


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
        if not private_network_allowed():
            _guard_url(newurl, self._direct)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def _opener(direct):
    # Explicit list type: pyright otherwise infers list[ProxyHandler] from the
    # first element and rejects appending the redirect/cookie handlers.
    handlers: list[BaseHandler] = [ProxyHandler({})] if direct else []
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
    # Explicit scheme allowlist before anything touches the network. netio does
    # the same check; keeping it local makes the urllib call site auditable.
    if urllib.parse.urlsplit(url).scheme.lower() not in ("http", "https"):
        raise RuntimeError(f"disallowed URL scheme (want http/https): {url[:80]}")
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
        with _opener(direct).open(req, timeout=timeout) as r:  # noqa: S310
            content_type = r.headers.get("content-type", "") or ""
            # Refuse a binary body before spending a byte of the budget on it.
            kind = binary_kind(content_type)
            if kind:
                raise BinaryBodyError(content_type, kind)
            if _declared_length(r.headers.get("content-length")) > max_bytes:
                raise BodyTooLargeError(max_bytes)
            raw = _read_capped(r, max_bytes)
            charset = ""
            try:
                charset = r.headers.get_content_charset() or ""
            except AttributeError:
                charset = ""
            return r.status, decode_body(raw, f"charset={charset}" if charset else ""), r.geturl()
    except urllib.error.HTTPError as e:
        _content_type, raw = _read_error_body(e, max_bytes)
        charset = ""
        try:
            charset = e.headers.get_content_charset() or ""
        except AttributeError:
            charset = ""
        return e.code, decode_body(raw, f"charset={charset}" if charset else ""), url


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


def _drop_boilerplate(html):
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
        if not by_attr and name not in _DROP_TAGS:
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
    if isinstance(parsed, dict) and (parsed.get("error") or (parsed.get("result") or {}).get("isError")):
        return None
    try:
        return parsed["result"]["content"][0]["text"]
    except (KeyError, IndexError, TypeError):
        return None


_EXA_FETCH_ERROR_RE = re.compile(
    r"^(?:error fetching url|no content found)|\bCRAWL_(?:NOT_FOUND|TIMEOUT|LIVECRAWL_TIMEOUT|FAILED)\b",
    re.I,
)


def _extract_reader_date(text):
    head = str(text or "")[:600]
    m = re.search(r"(?:^|\n|\s)Published(?:\s+Time)?:\s*([^\n]+)", head, re.I)
    day = _to_day(m.group(1)) if m else None
    return {"date": day, "date_kind": "published"} if day else {"date": None, "date_kind": None}


def _exa_fetch(url, max_chars, timeout):
    text = _mcp_fetch_text("https://mcp.exa.ai/mcp?tools=web_fetch_exa", "web_fetch_exa",
                           {"urls": [url], "maxCharacters": max_chars}, timeout)
    if not text or len(text) < 100 or _EXA_FETCH_ERROR_RE.search(text.strip()):
        return None
    return {"via": "exa-mcp", "content": text, **_extract_reader_date(text)}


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


# ---------------------------------------------------------------- dates ----
_PUBLISHED_META = (
    "article:published_time", "citation_publication_date", "citation_date",
    "citation_online_date", "weibo:article:create_at", "og:release_date",
    "datePublished", "datepublished", "pubdate",
    "publishdate", "parsely-pub-date", "sailthru.date", "dc.date",
    "dc.date.issued", "article:published", "date",
)
_MODIFIED_META = (
    "article:modified_time", "dateModified", "datemodified", "og:updated_time",
    "last-modified", "lastmod",
)
_TIME_DATETIME_RE = re.compile(r"<(?:time|relative-time|date-time)[^>]*\sdatetime\s*=\s*[\"']([^\"']+)[\"']", re.I)


# JSON-LD is the shape CMSes emit when the og: tags are missing, and the only
# one that carries a machine-readable date on most news sites. @graph and
# nested objects are common, so walk the tree instead of reading top level.
_JSONLD_KEYS = {
    "published": ("datePublished", "dateCreated", "uploadDate", "datePosted"),
    "modified": ("dateModified", "lastReviewed"),
}
_JSONLD_RE = re.compile(
    r"<script[^>]+type\s*=\s*[\"']application/ld\+json[\"'][^>]*>([\s\S]*?)</script>", re.I)


def _jsonld_date(html, which):
    keys = _JSONLD_KEYS[which]
    for m in _JSONLD_RE.finditer(html):
        try:
            data = json.loads(m.group(1).strip())
        except (ValueError, TypeError):
            continue
        queue = list(data) if isinstance(data, list) else [data]
        budget = 500
        while queue and budget > 0:
            budget -= 1
            node = queue.pop(0)
            if not isinstance(node, dict):
                continue
            for key in keys:
                value = node.get(key)
                if isinstance(value, str):
                    return value
            for value in node.values():
                if isinstance(value, dict):
                    queue.append(value)
                elif isinstance(value, list):
                    queue.extend(value)
    return None


def extract_page_date(html):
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

    def meta_content(name):
        tag = re.search(
            r"<meta[^>]+(?:property|name|itemprop)\s*=\s*[\"']" + re.escape(name) + r"[\"'][^>]*>",
            head, re.I)
        if not tag:
            return None
        content = re.search(r"content\s*=\s*[\"']([^\"']+)[\"']", tag.group(0), re.I)
        return content.group(1) if content else None

    def first_meta(keys):
        for key in keys:
            value = meta_content(key)
            if value:
                return value
        return None

    modified = _to_day(first_meta(_MODIFIED_META))
    if modified:
        return {"date": modified, "date_kind": "modified"}
    time_tag = _TIME_DATETIME_RE.search(head)
    published = (_to_day(first_meta(_PUBLISHED_META)) or _to_day(_jsonld_date(head, "published"))
                 or _to_day(time_tag.group(1) if time_tag else None))
    if published:
        return {"date": published, "date_kind": "published"}
    ld_modified = _to_day(_jsonld_date(head, "modified"))
    if ld_modified:
        return {"date": ld_modified, "date_kind": "modified"}
    # Last resort: a visible dateline. Academic pages and Chinese CMSes often
    # publish the date only as article text ("发布时间：2026-12-02 13:59").
    visible = _visible_page_date(head)
    if visible:
        return visible
    return {"date": None, "date_kind": None}


# Explicit publish/update labels only: a bare date in body text is usually a
# link target, a release number, or a copyright year, not this page's date.
_VISIBLE_DATE_RE = re.compile(
    r"(?:发布时间|发表于|更新时间|Published(?:\s+on)?|Updated(?:\s+on)?)\s*[:：]?\s*"
    r"(\d{4}\s*[-/年]\s*\d{1,2}\s*[-/月]\s*\d{1,2}日?)", re.I)


def _visible_page_date(html):
    scope = str(html or "")[:25000]
    scope = re.sub(r"<head\b[^>]*>[\s\S]*?</head>", " ", scope, flags=re.I)
    scope = re.sub(r"<script[\s\S]*?</script>", " ", scope, flags=re.I)
    scope = re.sub(r"<style[\s\S]*?</style>", " ", scope, flags=re.I)
    m = _VISIBLE_DATE_RE.search(_TAG_STRIP_RE.sub(" ", scope))
    if not m:
        return None
    day = _to_day(m.group(1))
    if not day:
        return None
    kind = "modified" if re.search(r"更新|updated", m.group(0), re.I) else "published"
    return {"date": day, "date_kind": kind}


def _to_day(raw):
    """Normalize the date shapes that appear in the wild to `YYYY-MM-DD`."""
    if not raw:
        return None
    text = str(raw).strip()
    cjk = re.search(r"(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日", text)
    if cjk:
        return f"{cjk.group(1)}-{int(cjk.group(2)):02d}-{int(cjk.group(3)):02d}"
    if re.fullmatch(r"\d{10}", text):
        return _iso_day(int(text))
    if re.fullmatch(r"\d{13}", text):
        return _iso_day(int(text) // 1000)
    # arXiv and Chinese CMSes write `2023/05/17`; a single-digit month/day
    # (`2026-3-5`) is common too and email.utils is not portable about it.
    slash = re.match(r"(\d{4})/(\d{1,2})/(\d{1,2})(?!\d)", text)
    if slash:
        return f"{slash.group(1)}-{int(slash.group(2)):02d}-{int(slash.group(3)):02d}"
    ymd = re.match(r"(\d{4})-(\d{1,2})-(\d{1,2})(?!\d)", text)
    if ymd:
        return f"{ymd.group(1)}-{int(ymd.group(2)):02d}-{int(ymd.group(3)):02d}"
    # A real date string carries a four-digit year or a month name; anything else
    # is a stray number ("0" would otherwise parse as a date).
    if not re.search(r"\d{4}|[A-Za-z]{3}", text):
        return None
    try:
        dt = email.utils.parsedate_to_datetime(text)
    except (TypeError, ValueError):
        return None
    if dt is None:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=datetime.timezone.utc)
    return _iso_day(int(dt.timestamp()))


def _iso_day(epoch_seconds):
    dt = datetime.datetime.fromtimestamp(epoch_seconds, datetime.timezone.utc)
    # Outside 1990..2100 is a parse artifact (epoch 0, a stray counter).
    if not 1990 <= dt.year <= 2100:
        return None
    return dt.strftime("%Y-%m-%d")


def fetch_readable(url, timeout=DEFAULT_TIMEOUT, max_chars=20000, direct=False):
    """URL -> {ok, via, chars, content} or {ok: False, error}."""
    from safe_text import truncate_text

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
        status, body, _ = fetch_text(url, timeout=timeout)
        if status == 200 and body and "<" in body and ">" in body:
            md = html_to_markdown(body)
            if len(md) > 200:
                page_date = extract_page_date(body)
                return {"ok": True, "via": "direct", "url": url,
                        "chars": len(md), "truncated": len(md) > max_chars,
                        "content": truncate_text(md, max_chars),
                        "date": page_date["date"], "date_kind": page_date["date_kind"]}
    except BinaryBodyError as e:
        # A definitively binary body will not become readable by trying another
        # reader: fail the fetch now instead of burning the fallback chain.
        if e.binary_kind == "hard":
            return {"ok": False, "url": url, "error": str(e)}
        direct_error = f"{type(e).__name__}: {e}"
    except (RuntimeError, OSError, urllib.error.URLError) as e:
        direct_error = f"{type(e).__name__}: {e}"  # blocked/timeout → reader fallback

    # 1b) Keyless MCP readers — cleaner than the jina reader, no key required.
    for reader in (_exa_fetch, _parallel_fetch):
        try:
            got = reader(url, max_chars, timeout)
        except (RuntimeError, OSError, urllib.error.URLError, ValueError):
            continue
        if got:
            out = {"ok": True, "via": got["via"], "url": url,
                   "chars": len(got["content"]), "truncated": len(got["content"]) > max_chars,
                   "content": truncate_text(got["content"], max_chars)}
            if got.get("date"):
                out["date"] = got["date"]
                out["date_kind"] = got["date_kind"]
            return out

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
                        "chars": len(md), "truncated": len(md) > max_chars,
                        "content": truncate_text(md, max_chars)}
        except (RuntimeError, OSError, urllib.error.URLError, ValueError) as e:
            firecrawl_error = f"{type(e).__name__}: {e}"  # unavailable → reader fallback

    # 3) r.jina.ai reader fallback (free, no key; rate-limited).
    try:
        status, body, _ = fetch_text(f"https://r.jina.ai/{url}",
                                     headers={"accept": "text/plain"}, timeout=timeout)
        if status == 200 and body and len(body.strip()) > 100:
            # Jina returns HTTP 200 even when the origin returned 404/410/5xx,
            # prefixing `Warning: Target URL returned error 404: Not Found`.
            warn = re.search(
                r"^Warning:\s*Target URL returned error\s+(404|410|451|5\d\d)\b[^\r\n]*",
                body[:600], re.I | re.M,
            )
            if warn:
                return {"ok": False, "url": url,
                        "error": re.sub(r"^Warning:\s*", "", warn.group(0), flags=re.I)}
            rd = _extract_reader_date(body)
            out = {"ok": True, "via": "r.jina.ai", "url": url,
                   "chars": len(body), "truncated": len(body) > max_chars,
                   "content": truncate_text(body, max_chars)}
            if rd.get("date"):
                out["date"] = rd["date"]
                out["date_kind"] = rd["date_kind"]
            return out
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
