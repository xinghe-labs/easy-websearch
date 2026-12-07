"""HTTP transport: proxies, cookies, retries, decoding, text cleanup.

Mirrors scripts/http.mjs. Deliberately NOT named `http.py`: scripts/ is
sys.path[0], so a module called `http` would shadow the stdlib package and
break `http.cookiejar` / `http.server` for every importer.

`_FORCE_DIRECT` lives here and only here: `set_force_direct()` mutates this
module's global, so callers must import the *function*, never the boolean —
`from http_io import _FORCE_DIRECT` would snapshot a value that never updates.
"""
from __future__ import annotations

import html
import ipaddress
import json
import os
import re
import time as _time
import urllib.error
import urllib.parse
from http.cookiejar import CookieJar
from urllib.request import BaseHandler, HTTPCookieProcessor, ProxyHandler, build_opener

import safe_text

UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/124.0 Safari/537.36")
# Wikimedia enforces its User-Agent policy: a browser-mimicking UA from a
# non-browser stack is answered with 429 ("Wikimedia Error"), while the same
# request with an honest client name is served. Verified against
# zh.wikipedia.org/w/api.php — same headers, only the UA differs, 429 vs 200.
DESCRIPTIVE_UA = "easy-websearch/1.10 (+https://github.com/xinghe-labs/easy-websearch)"


_DIRECT_HOSTS = ("baidu.com", "weixin.sogou.com", "sogou.com",
                 # so360 succeeds direct where the proxy exit gets a captcha
                 # (observed 2026-11); its /link redirects stay same-host.
                 "so.com", "360.cn",
                 # CSDN's search API answers direct where a datacenter proxy exit
                 # gets an empty page.
                 "csdn.net",
                 "localhost", "127.0.0.1", "::1")


def _force_direct(url: str) -> bool:
    """CN engines and self-hosted/LAN targets must bypass user proxies.

    A LAN target is unreachable through a proxy: private literals, `.local`
    names and bare hostnames (`searxng`, no dot) are resolved locally only, so
    tunnelling them fails with a name-resolution error that looks like the
    self-hosted instance is down. Mirrors netio.shouldBypassProxy in node.
    """
    host = (urllib.parse.urlsplit(url).hostname or "").lower().rstrip(".")
    if not host:
        return False
    if host == "::1":
        return True
    if any(host == h or host.endswith("." + h) for h in _DIRECT_HOSTS):
        return True
    if "." not in host and ":" not in host:
        return True
    if host.endswith(".local"):
        return True
    try:
        return not ipaddress.ip_address(host).is_global
    except ValueError:
        return False


class _HeaderInjector(BaseHandler):
    """Apply per-request headers after urllib's built-in defaults.

    AbstractHTTPHandler.do_request_ adds `Content-Type:
    application/x-www-form-urlencoded` to every data-bearing request;
    opener.addheaders entries are applied earlier and lose to it. Handlers
    registered later run later, so overwriting here wins.
    """

    def __init__(self, headers: dict):
        self._headers = headers

    def http_request(self, req):
        for key, value in self._headers.items():
            req.add_unredirected_header(key.capitalize(), value)
        return req

    https_request = http_request


def parse_json(body):
    """json.loads with a per-engine-safe error (callers isolate engines)."""
    try:
        return json.loads(body)
    except ValueError as e:
        raise RuntimeError(f"invalid JSON response: {e}") from e


def _http_body_error(status, body):
    """A 4xx from a JSON API usually carries the real reason in the body
    ("insufficient_quota", "your IP looks like a VPN", "model not found").
    `HTTP 403` tells the user nothing they can act on, so prefer the body text
    when it is short enough to read."""
    detail = None
    parsed = None
    try:
        parsed = json.loads(body) if isinstance(body, (str, bytes, bytearray)) else body
    except (ValueError, TypeError):
        parsed = None
    if isinstance(parsed, dict):
        raw = (parsed.get("error") or parsed.get("message")
               or parsed.get("detail") or parsed.get("msg"))
        if isinstance(raw, dict):
            raw = raw.get("message") or raw.get("detail") or raw.get("msg")
        if isinstance(raw, str):
            detail = raw
    if detail:
        return RuntimeError(f"HTTP {status}: "
                            f"{safe_text.truncate_text(safe_text.one_line(detail, 200), 200)}")
    return RuntimeError(f"HTTP {status}")


# Shared cookie jar: search responses often set cookies that later requests
# need (e.g. Sogou /link redirects require SNUID), and keeping them looks


COOKIE_JAR = CookieJar()

_FORCE_DIRECT = False


def set_force_direct(v: bool = True) -> None:
    global _FORCE_DIRECT
    _FORCE_DIRECT = v


# Fixture seam (mirrors scripts/http.mjs setFetchStub). tests/engines_test.py
# replays a recorded response through the real engine instead of reimplementing
# its parsing. None in production, so the hot path is one identity check.
_fetch_stub = None


def set_fetch_stub(fn):
    global _fetch_stub
    _fetch_stub = fn


def http_text(url: str, method: str = "GET", headers: dict | None = None,
              data: bytes | None = None, timeout: float = 8,
              direct: bool = False) -> tuple[int, str]:
    if _fetch_stub is not None:
        return _fetch_stub(url, method, headers, data, timeout, direct)
    return _http_text_real(url, method, headers, data, timeout, direct)


def _http_text_real(url: str, method: str = "GET", headers: dict | None = None,
                    data: bytes | None = None, timeout: float = 8,
                    direct: bool = False) -> tuple[int, str]:
    """Fetch an http(s) URL, return (status, body).

    Honors proxy env vars unless `direct` — Chinese engines (baidu/sogou) and
    self-hosted instances must bypass user proxies: proxy exit IPs are
    datacenter-rated and get blocked by CN anti-bot layers (observed)."""
    # Explicit scheme allowlist: only plain http(s) URLs may reach the opener.
    if not url.lower().startswith(("http://", "https://")):
        raise RuntimeError(f"disallowed URL scheme (want http/https): {url[:80]}")
    direct = direct or _FORCE_DIRECT or os.environ.get("EASY_WEB_SEARCH_DIRECT") == "1"
    method = method.upper()
    if method not in ("GET", "POST"):
        raise RuntimeError(f"unsupported method: {method}")
    # Only the validated http(s) URL reaches the opener below.
    safe_url: str = urllib.parse.urlunsplit(urllib.parse.urlsplit(url))
    merged = {
        "User-agent": UA,
        "Accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
        "Accept": "text/html,application/json;q=0.9,*/*;q=0.8",
        **(headers or {}),
    }
    # Headers are injected via a late-running handler: urllib's default
    # `Content-Type: application/x-www-form-urlencoded` for data-bearing
    # requests runs first and addheaders lose to it (observed: Bocha 415).
    # A handler registered after the defaults overwrites that header.
    use_direct = direct or _force_direct(url)
    opener = build_opener(ProxyHandler({})) if use_direct else build_opener()
    opener.add_handler(_HeaderInjector(merged))
    opener.add_handler(HTTPCookieProcessor(COOKIE_JAR))
    try:
        with opener.open(safe_url, data=data if method == "POST" else None,
                         timeout=timeout) as r:
            return r.status, r.read().decode("utf-8", "ignore")
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8", "ignore")


_RETRYABLE_HTTP = {403, 429, 500, 502, 503, 504}


def retry_http_text(url, method="GET", headers=None, data=None, timeout=8,
                    direct=False, retries=1):
    """http_text with one retry for transient failures (GET only)."""
    for attempt in range(retries + 1):
        try:
            status, body = http_text(url, method=method, headers=headers,
                                     data=data, timeout=timeout, direct=direct)
            if status == 200 or status not in _RETRYABLE_HTTP or attempt >= retries:
                return status, body
        except (RuntimeError, urllib.error.URLError, OSError):
            if attempt >= retries:
                raise
        _time.sleep(0.5 * (attempt + 1))
    raise RuntimeError("unreachable")


def http_text_final(url: str, headers: dict | None = None,
                    timeout: float = 8, direct: bool = False) -> tuple[int, str, str]:
    """GET an http(s) URL and return (status, body, final_url) after redirects."""
    if not url.lower().startswith(("http://", "https://")):
        raise RuntimeError(f"disallowed URL scheme (want http/https): {url[:80]}")
    direct = direct or _FORCE_DIRECT or os.environ.get("EASY_WEB_SEARCH_DIRECT") == "1"
    safe_url: str = urllib.parse.urlunsplit(urllib.parse.urlsplit(url))
    merged = {
        "User-agent": UA,
        "Accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
        "Accept": "text/html,application/json;q=0.9,*/*;q=0.8",
        **(headers or {}),
    }
    use_direct = direct or _force_direct(url)
    opener = build_opener(ProxyHandler({})) if use_direct else build_opener()
    opener.add_handler(_HeaderInjector(merged))
    opener.add_handler(HTTPCookieProcessor(COOKIE_JAR))
    try:
        with opener.open(safe_url, timeout=timeout) as r:
            return r.status, r.read().decode("utf-8", "ignore"), r.geturl()
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8", "ignore"), url


def strip_tags(s):
    text = re.sub(r"<!--[\s\S]*?-->", "", s or "")
    text = re.sub(r"<[^>]*>", "", text)
    text = re.sub(r"<!--[\s\S]*?-->", "", html.unescape(text))
    return re.sub(r"\s+", " ", text).strip()
