"""Generic SERP fallback: harvest plausible result anchors when an engine's
structural parser finds nothing.

Every scraped engine (bing, baidu, so360, sogou, ddg…) parses one layout. When
that layout changes, the parser returns 0 and the engine reports "no results
parsed" — indistinguishable from a real outage, and it earns the engine a
10-minute cooldown. A generic pass over the same HTML usually still recovers the
links, because the anchors themselves are the last thing to change.

The cost is precision: a generic harvest also picks up navigation and the
engine's own chrome. Both are filtered here (host list + pure-nav titles), and
the caller's junk gate still runs on the result.

Mirrors scripts/serp-fallback.mjs.
"""
import html as _html
import re
import urllib.parse

# Browser-chrome / ad links that show up on nearly every SERP.
CHROME_HOSTS = (
    "microsoft.com",
    "msn.com",
    "msn.cn",
    "google.com",
    "gstatic.com",
    "googleusercontent.com",
    "mozilla.org",
    "apple.com",
    "adobe.com",
)

# Pure navigation labels: "下载 Edge" is not a search result.
NAV_TITLES = re.compile(
    r"^(登录|注册|首页|主页|更多|下载|试试|帮助|反馈|设置|关于我们|Edge|Chrome|Firefox|Safari|MSN)$",
    re.I)

ASSET_RE = re.compile(r"\.(png|jpe?g|gif|svg|ico|css|js|woff2?|webp|mp4|pdf)(\?|$)", re.I)
_ANCHOR_RE = re.compile(r'<a\b[^>]*href\s*=\s*"([^"]+)"[^>]*>([\s\S]*?)</a>', re.I)
_SCRIPT_RE = re.compile(r"<script[\s\S]*?</script>", re.I)
_STYLE_RE = re.compile(r"<style[\s\S]*?</style>", re.I)
_TAG_RE = re.compile(r"<[^>]*>")
_WS_RE = re.compile(r"\s+")


def host_of(url):
    try:
        return (urllib.parse.urlsplit(url).hostname or "").lower()
    except ValueError:
        return ""


def _text_of(fragment):
    text = _html.unescape(_TAG_RE.sub(" ", str(fragment or "")))
    return _WS_RE.sub(" ", text).strip()


def _host_ignored(host, ignored):
    return any(host == entry or host.endswith("." + entry) for entry in ignored)


def generic_serp_hits(page, ignore_hosts=(), max_results=20, base=""):
    """Harvest result anchors from a SERP page.

    `base` absolutises relative hrefs (`/link?…` redirect wrappers, which some
    engines serve for every result). Returns a list of {"title", "url",
    "snippet"} dicts, or [] when nothing plausible is left.
    """
    ignored = tuple(ignore_hosts) + CHROME_HOSTS
    # Script/style bodies carry template anchors that are not on the page.
    body = _STYLE_RE.sub(" ", _SCRIPT_RE.sub(" ", str(page or "")))
    results = []
    seen = set()
    for match in _ANCHOR_RE.finditer(body):
        href = _html.unescape(match.group(1)).strip()
        if href.startswith("//"):
            href = "https:" + href
        if href.startswith("/") and base:
            href = base.rstrip("/") + href
        if not re.match(r"^https?://", href, re.I):
            continue
        if ASSET_RE.search(href):
            continue
        host = host_of(href)
        if not host or _host_ignored(host, ignored):
            continue
        title = _text_of(match.group(2))
        if len(title) < 2 or NAV_TITLES.match(title):
            continue
        if href in seen:
            continue
        seen.add(href)
        results.append({"title": title, "url": href, "snippet": ""})
        if len(results) >= max_results:
            break
    return results
