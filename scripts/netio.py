"""netio — HTTP body decoding + SSRF protection.

Zero dependencies, Python >= 3.9. Mirrors scripts/netio.mjs.

Two independent failure classes this module closes:

1) Charset. `body.decode("utf-8", "ignore")` silently mangles GBK/GB18030
   pages — which is most of the Chinese web (Baidu, Sogou, 163, old gov sites).
   Mojibake then poisons snippets, dedup hashes and the agent's citations. We
   honour the Content-Type charset, then <meta charset>, then fall back to
   UTF-8 and finally GB18030 (a superset of GBK/GB2312, and the only remaining
   explanation for a body that is not valid UTF-8).

2) SSRF. `fetch`/`read_page` take a URL straight from a model or a page.
   Without a guard, http://127.0.0.1:6379/, http://169.254.169.254/ (cloud
   metadata) or a hostname that resolves to one of those turns the tool into an
   internal port scanner. The guard is on by default for user-supplied URLs and
   can be relaxed with EASY_WEB_SEARCH_ALLOW_PRIVATE=1 on trusted networks.
"""
import ipaddress
import os
import re
import socket
from urllib.parse import urlsplit

# --------------------------------------------------------------- charset ----

CHARSET_ALIASES = {
    "gb2312": "gb18030", "x-gbk": "gbk", "gb_2312": "gb18030",
    "gb2312-80": "gb18030", "gbk": "gb18030", "gb18030": "gb18030",
    "utf8": "utf-8", "unicode-1-1-utf-8": "utf-8",
    "iso-8859-1": "cp1252", "latin1": "cp1252", "us-ascii": "cp1252",
    "ascii": "cp1252", "windows-1252": "cp1252",
    "shift_jis": "shift_jis", "sjis": "shift_jis", "x-sjis": "shift_jis",
    "big5": "big5", "big5-hkscs": "big5",
    "euc-kr": "euc-kr", "ks_c_5601": "euc-kr",
}

_CHARSET_PARAM = re.compile(r"charset\s*=\s*[\"']?([\w-]+)", re.I)
_META_CHARSET = re.compile(rb"<meta[^>]+charset\s*=\s*[\"']?([\w-]+)", re.I)
_META_CONTENT_CHARSET = re.compile(
    rb"<meta[^>]+content\s*=\s*[\"'][^\"']*charset\s*=\s*([\w-]+)", re.I)


def parse_charset(content_type):
    """Extract the charset token from a Content-Type header."""
    m = _CHARSET_PARAM.search(content_type or "")
    return m.group(1).lower() if m else ""


def sniff_html_charset(data):
    """Sniff <meta charset> / http-equiv from the first 4 KB of a document."""
    head = bytes(data or b"")[:4096]
    m = _META_CHARSET.search(head)
    if m:
        return m.group(1).decode("ascii", "ignore").lower()
    m = _META_CONTENT_CHARSET.search(head)
    if m:
        return m.group(1).decode("ascii", "ignore").lower()
    return ""


def decode_body(data, content_type=""):
    """Decode an HTTP body using header charset, <meta> charset, then UTF-8.

    Unknown labels fall back instead of raising: a wrong decoding is bad, a
    crash is worse. `errors="replace"` keeps one bad byte from truncating a
    page at that point.
    """
    if not data:
        return ""
    body = bytes(data)
    if body[:3] == b"\xef\xbb\xbf":
        body = body[3:]
    label = (parse_charset(content_type) or sniff_html_charset(body) or "utf-8").lower()
    label = CHARSET_ALIASES.get(label, label)
    try:
        return body.decode(label, "replace")
    except (LookupError, ValueError):
        pass
    try:
        return body.decode("utf-8", "replace")
    except (LookupError, ValueError):  # pragma: no cover - utf-8 always exists
        return body.decode("latin-1", "replace")


# ------------------------------------------------------------------ SSRF ----

BLOCKED_HOSTNAMES = {
    "localhost", "localhost.localdomain", "metadata", "metadata.google.internal",
    "instance-data", "instance-data.ec2.internal", "metadata.azure.internal",
}
BLOCKED_SUFFIXES = (
    ".localhost", ".local", ".internal", ".home.arpa", ".in-addr.arpa", ".ip6.arpa",
)

# Hosts that must be reached directly, never through the configured proxy.
# CN search endpoints get a captcha from datacenter proxy exits while the same
# request succeeds direct (observed 2026-11), and a localhost target obviously
# must not be tunnelled. CSDN's search API answers direct where a datacenter
# proxy exit gets an empty page.
DIRECT_HOSTS = ("baidu.com", "weixin.sogou.com", "sogou.com", "so.com", "360.cn",
                "csdn.net", "localhost", "127.0.0.1")


def should_bypass_proxy(host):
    """True when `host` (a hostname) should bypass HTTP(S)_PROXY.

    Mirrors netio.shouldBypassProxy in scripts/netio.mjs: a LAN target is
    unreachable through a proxy — private literals, `.local` names and bare
    hostnames (`searxng`, no dot) are resolved locally only, so tunnelling them
    through a proxy fails with a name-resolution error that looks like the
    self-hosted instance is down.
    """
    h = re.sub(r"\]$", "", re.sub(r"^\[", "", str(host or "").lower()))
    h = re.sub(r"\.$", "", h)
    if not h:
        return False
    if h == "::1":
        return True
    if any(h == d or h.endswith("." + d) for d in DIRECT_HOSTS):
        return True
    if "." not in h and ":" not in h:
        return True
    if h.endswith(".local"):
        return True
    try:
        ipaddress.ip_address(h)
    except ValueError:
        return False
    return not is_public_address(h)


def private_network_allowed():
    return os.environ.get("EASY_WEB_SEARCH_ALLOW_PRIVATE") == "1"


def is_public_address(addr):
    """Public, routable unicast? Loopback/private/link-local/CGNAT/multicast/doc
    ranges and IPv4-mapped forms of them are rejected."""
    if not addr:
        return False
    text = str(addr).strip("[]")
    # Strip an IPv6 zone id ("fe80::1%eth0").
    if "%" in text:
        text = text.split("%", 1)[0]
    try:
        ip = ipaddress.ip_address(text)
    except ValueError:
        return False
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        return is_public_address(str(ip.ipv4_mapped))
    if isinstance(ip, ipaddress.IPv6Address) and ip.sixtofour is not None:
        return is_public_address(str(ip.sixtofour))
    if isinstance(ip, ipaddress.IPv6Address) and ip.teredo is not None:
        return False  # 2001::/32 tunnels hide the real destination
    return bool(ip.is_global and not ip.is_multicast)


def is_private_host(hostname):
    """Is this hostname (or literal IP) unsafe to connect to?"""
    host = str(hostname or "").lower().rstrip(".")
    if not host:
        return True
    if host in BLOCKED_HOSTNAMES:
        return True
    if host.endswith(BLOCKED_SUFFIXES):
        return True
    try:
        ipaddress.ip_address(host)
    except ValueError:
        return False  # a plain DNS name: resolution is checked separately
    return not is_public_address(host)


def page_request_url(url):
    """Normalize the HTTP authority while preserving urllib's request path and query."""
    parts = urlsplit(url)
    host = parts.hostname
    if parts.scheme not in ("http", "https") or not host:
        raise ValueError("invalid HTTP URL")
    if ":" in host:
        host = f"[{host}]"
    port = parts.port
    if port is not None and port != (443 if parts.scheme == "https" else 80):
        host += f":{port}"
    userinfo, separator, _ = parts.netloc.rpartition("@")
    path = parts.path or "/"
    base = f"{parts.scheme}://{userinfo}{separator}{host}{path}"
    if parts.query or url.partition("#")[0].endswith("?"):
        return f"{base}?{parts.query}"
    return base


def assert_public_url(url, allow_private=None):
    """Raise RuntimeError when `url` must not be fetched (scheme + literal host)."""
    if allow_private is None:
        allow_private = private_network_allowed()
    try:
        parts = urlsplit(url)
    except ValueError as e:
        raise RuntimeError(f"invalid URL: {url[:120]}") from e
    if parts.scheme.lower() not in ("http", "https"):
        raise RuntimeError(f"disallowed URL scheme (want http/https): {parts.scheme or 'none'}")
    if allow_private:
        return
    host = (parts.hostname or "").strip("[]")
    if is_private_host(host):
        raise RuntimeError(
            f"blocked private/internal address: {host} "
            "(SSRF guard; set EASY_WEB_SEARCH_ALLOW_PRIVATE=1 to allow)")


def assert_public_resolution(url, allow_private=None):
    """Resolve `url`'s host and reject when any answer is a private address.

    Catches the case a literal-host check cannot see: `evil.example` whose A
    record points at 127.0.0.1 or 169.254.169.254.
    """
    if allow_private is None:
        allow_private = private_network_allowed()
    if allow_private:
        return
    host = (urlsplit(url).hostname or "").strip("[]")
    if not host or is_private_host(host):
        return  # already rejected by assert_public_url, or an IP literal
    try:
        infos = socket.getaddrinfo(host, None, proto=socket.IPPROTO_TCP)
    except OSError:
        return  # unresolvable: the request will fail on its own
    for info in infos:
        addr = info[4][0]
        if not is_public_address(addr):
            raise RuntimeError(
                f"blocked DNS answer {addr} for {host} "
                "(SSRF guard; set EASY_WEB_SEARCH_ALLOW_PRIVATE=1 to allow)")


def check_url(url):
    """Full pre-flight check: scheme, literal host, then DNS answers."""
    assert_public_url(url)
    assert_public_resolution(url)
