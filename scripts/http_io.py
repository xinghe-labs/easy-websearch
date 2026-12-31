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
import http.client
import io
import ipaddress
import json
import os
import re
import socket
import time as _time
import urllib.error
import urllib.parse
from contextvars import ContextVar
from http.cookiejar import CookieJar
from urllib.request import (
    BaseHandler, HTTPHandler, HTTPSHandler, HTTPCookieProcessor, ProxyHandler,
    build_opener,
)

import safe_text
from cooldown import parse_reset_delay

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
                 # Bilibili's search API answers 200 direct while the same request
                 # through a proxy exit is answered -412 (observed 2026-12-31).
                 "bilibili.com",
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


def _http_body_error(status, body, message=None):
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
    if message is None:
        message = (f"HTTP {status}: "
                   f"{safe_text.truncate_text(safe_text.one_line(detail, 200), 200)}"
                   if detail else f"HTTP {status}")
    error = RuntimeError(message)
    error.status = status
    reset_ms = getattr(body, "reset_ms", None)
    if reset_ms is not None:
        error.reset_ms = reset_ms
    return error


class HttpResponseBody(str):
    """Keep response hints while preserving every (status, body) caller/stub."""

    def __new__(cls, value, headers):
        body = super().__new__(cls, value)
        body.headers = {key.lower(): value for key, value in headers.items()} if headers else {}
        body.reset_ms = parse_reset_delay(body.headers)
        return body


def _remaining(deadline):
    remaining = deadline - _time.monotonic()
    if remaining <= 0:
        raise TimeoutError("timed out")
    return remaining


class _DeadlineReader(io.RawIOBase):
    """Bound each raw read by the *remaining* attempt budget.

    BufferedReader's read/readline may perform many recv calls. Updating the
    timeout below that buffer covers dribbling status lines, headers, chunk
    framing and bodies without a background request or timer thread.
    """

    def __init__(self, sock, deadline):
        self._sock = sock
        self._deadline = deadline
        self._raw = sock.makefile("rb", buffering=0)

    def readable(self):
        return True

    def readinto(self, buffer):
        self._sock.settimeout(_remaining(self._deadline))
        count = self._raw.readinto(buffer)
        _remaining(self._deadline)
        return count

    def close(self):
        try:
            self._raw.close()
        finally:
            super().close()


class _DeadlineSocket:
    def __init__(self, sock, deadline):
        self._sock = sock
        self._deadline = deadline

    def makefile(self, mode):
        return io.BufferedReader(_DeadlineReader(self._sock, self._deadline))


def _connect_before_deadline(address, deadline, source_address):
    # Like socket.create_connection, but unsuccessful IPs consume the same
    # budget instead of granting each resolved address a fresh full timeout.
    error = None
    for family, kind, protocol, _, target in socket.getaddrinfo(
            address[0], address[1], 0, socket.SOCK_STREAM):
        remaining = _remaining(deadline)
        sock = socket.socket(family, kind, protocol)
        try:
            sock.settimeout(remaining)
            if source_address:
                sock.bind(source_address)
            sock.connect(target)
            sock.settimeout(_remaining(deadline))
            return sock
        except OSError as exc:
            error = exc
            sock.close()
    if error is not None:
        raise error
    raise OSError("getaddrinfo returns an empty list")


class _DeadlineConnection:
    """Retain http.client's TLS/proxy behavior, with one shared deadline."""

    def __init__(self, *args, deadline, **kwargs):
        super().__init__(*args, **kwargs)
        self._deadline = deadline

        def connect(address, timeout=None, source_address=None):
            return _connect_before_deadline(address, deadline, source_address)

        self._create_connection = connect
        self.response_class = lambda sock, **kw: http.client.HTTPResponse(
            _DeadlineSocket(sock, deadline), **kw)

    def connect(self):
        super().connect()
        self.sock.settimeout(_remaining(self._deadline))

    def _tunnel(self):
        super()._tunnel()
        # HTTPS starts its TLS handshake after CONNECT completes.
        self.sock.settimeout(_remaining(self._deadline))

    def send(self, data):
        if self.sock is not None:
            self.sock.settimeout(_remaining(self._deadline))
        return super().send(data)


class _DeadlineHTTPConnection(_DeadlineConnection, http.client.HTTPConnection):
    pass


class _DeadlineHTTPSConnection(_DeadlineConnection, http.client.HTTPSConnection):
    pass


class _DeadlineHandler:
    def __init__(self, deadline):
        super().__init__()
        self._deadline = deadline

    def do_open(self, connection, req, **kwargs):
        connection = (_DeadlineHTTPSConnection
                      if issubclass(connection, http.client.HTTPSConnection)
                      else _DeadlineHTTPConnection)
        return super().do_open(connection, req, deadline=self._deadline, **kwargs)


class _DeadlineHTTPHandler(_DeadlineHandler, HTTPHandler):
    pass


class _DeadlineHTTPSHandler(_DeadlineHandler, HTTPSHandler):
    pass


def deadline_handlers(deadline) -> list[BaseHandler]:
    """Use one attempt deadline for connections, redirects, and streamed reads."""
    return [_DeadlineHTTPHandler(deadline), _DeadlineHTTPSHandler(deadline)]


# Shared cookie jar: search responses often set cookies that later requests
# need (e.g. Sogou /link redirects require SNUID), and keeping them looks


COOKIE_JAR = CookieJar()

_FORCE_DIRECT = False
_request_timeout_limit = ContextVar("request_timeout_limit", default=None)


def with_timeout_limit(limit, fn, *args):
    """Carry an explicit per-attempt cap through one engine's HTTP work."""
    if limit is None:
        return fn(*args)
    token = _request_timeout_limit.set(limit)
    try:
        return fn(*args)
    finally:
        _request_timeout_limit.reset(token)


def _cap_timeout(timeout):
    limit = _request_timeout_limit.get()
    return timeout if limit is None else min(timeout, limit)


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
    timeout = _cap_timeout(timeout)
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
    status, body, _ = _http_request(url, method, headers, data, timeout, direct)
    return status, body


def _http_request(url, method, headers, data, timeout, direct):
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
    timeout = _cap_timeout(timeout)
    deadline = _time.monotonic() + timeout
    handlers = deadline_handlers(deadline)
    if use_direct:
        handlers.append(ProxyHandler({}))
    opener = build_opener(*handlers)
    opener.add_handler(_HeaderInjector(merged))
    opener.add_handler(HTTPCookieProcessor(COOKIE_JAR))
    try:
        with opener.open(safe_url, data=data if method == "POST" else None,
                         timeout=timeout) as r:
            body = r.read().decode("utf-8", "ignore")
            _remaining(deadline)
            return r.status, HttpResponseBody(body, r.headers), r.geturl()
    except urllib.error.HTTPError as e:
        with e:
            body = e.read().decode("utf-8", "ignore")
            _remaining(deadline)
            return e.code, HttpResponseBody(body, e.headers), e.geturl()


_RETRYABLE_HTTP = {403, 429, 500, 502, 503, 504}


def retry_http_text(url, method="GET", headers=None, data=None, timeout=8,
                    direct=False, retries=1):
    """http_text with one retry for transient failures (GET only)."""
    for attempt in range(retries + 1):
        try:
            status, body = http_text(url, method=method, headers=headers,
                                     data=data, timeout=timeout, direct=direct)
            if (status not in _RETRYABLE_HTTP or attempt >= retries
                    or (getattr(body, "reset_ms", None) or 0) > 0):
                return status, body
        except (RuntimeError, urllib.error.URLError, OSError):
            if attempt >= retries:
                raise
        _time.sleep(0.5 * (attempt + 1))
    raise RuntimeError("unreachable")


def http_text_final(url: str, headers: dict | None = None,
                    timeout: float = 8, direct: bool = False) -> tuple[int, str, str]:
    """GET an http(s) URL and return (status, body, final_url) after redirects."""
    return _http_request(url, "GET", headers, None, timeout, direct)


def strip_tags(s):
    text = re.sub(r"<!--[\s\S]*?-->", "", s or "")
    text = re.sub(r"<[^>]*>", "", text)
    text = re.sub(r"<!--[\s\S]*?-->", "", html.unescape(text))
    return re.sub(r"\s+", " ", text).strip()
