"""Scraped SERP engines and their HTML/RSS parsers.

Mirrors engines/scrape.mjs. These engines read a search-result page rather than
an API, so every parser is defensive: a layout change falls back to a generic
anchor harvest before it declares failure.
"""
import base64
import html
import json
import re
import time
import urllib.error
import urllib.parse

import serp_fallback
import time_range as tr
from http_io import http_text, http_text_final, retry_http_text, strip_tags
from query import ROTATION_BUDGET, _rotation_expired
from rank import _looks_like_junk


def _ddg_params(ctx):
    params = {"q": ctx["query"], "nost": "1"}
    if ctx["lang"] == "zh":
        params["kl"] = "cn-zh"
    elif ctx["lang"] == "en":
        params["kl"] = "us-en"
    df = tr.ddg_df(ctx.get("time"))
    if df:
        params["df"] = df
    return params


def _ddg_push_result(results, href, raw_title):
    """Shared target extraction: html/lite UIs wrap results in /l/?uddg=<enc>."""
    ud = re.search(r"[?&]uddg=([^&]+)", href)
    if ud:
        href = urllib.parse.unquote(ud.group(1))
    title = strip_tags(raw_title)
    if not title or not href.startswith("http"):
        return  # anomaly/challenge page guard
    results.append({"title": title, "url": href, "snippet": ""})


def _parse_ddg_html(ctx, body):
    results = []
    for m in re.finditer(r'<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)</a>', body):
        if len(results) >= ctx["n"] * 2:
            break
        _ddg_push_result(results, html.unescape(m.group(1)), m.group(2))
    snippets = [strip_tags(s.group(1)) for s in
                re.finditer(r'<a[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)</a>', body)]
    for i, sn in enumerate(snippets[:len(results)]):
        results[i]["snippet"] = sn
    if not results:
        if re.search(r"anomaly|challenge|captcha", body, re.IGNORECASE):
            raise RuntimeError("blocked (anomaly page)")
        if not results:
            # Layout changed: try a generic anchor harvest before
            # declaring failure — it also earns the engine a cooldown.
            results = serp_fallback.generic_serp_hits(
                body, ignore_hosts=("duckduckgo.com", "duck.co",), base="https://duckduckgo.com")
        raise RuntimeError("no results parsed")
    return results


def _parse_ddg_lite(ctx, body):
    """lite UI is table-based; attributes use single quotes and href
    precedes the class: <a href="..." class='result-link'>Title</a> with
    <td class='result-snippet'> cells after each anchor."""
    results = []
    for m in re.finditer(r'<a\b([^>]*result-link[^>]*)>([\s\S]*?)</a>', body):
        if len(results) >= ctx["n"] * 2:
            break
        href_m = re.search(r'href="([^"]+)"', m.group(1)) or re.search(r"href='([^']+)'", m.group(1))
        _ddg_push_result(results, html.unescape(href_m.group(1) if href_m else ""), m.group(2))
    snippets = [strip_tags(s.group(1)) for s in
                re.finditer(r'<td\b[^>]*result-snippet[^>]*>([\s\S]*?)</td>', body)]
    for i, sn in enumerate(snippets[:len(results)]):
        results[i]["snippet"] = sn
    if not results:
        if re.search(r"anomaly|challenge|captcha", body, re.IGNORECASE):
            raise RuntimeError("blocked (anomaly page)")
        if not results:
            # Layout changed: try a generic anchor harvest before
            # declaring failure — it also earns the engine a cooldown.
            results = serp_fallback.generic_serp_hits(
                body, ignore_hosts=("duckduckgo.com", "duck.co",), base="https://duckduckgo.com")
        raise RuntimeError("no results parsed")
    return results


# Blocks are per-host: html.duckduckgo.com → duckduckgo.com/html → lite
# (a separate table UI). Rotate before failing (and arming a cooldown).
_DD_ENDPOINTS = (
    ("https://html.duckduckgo.com/html/", _parse_ddg_html, "POST"),
    ("https://duckduckgo.com/html/", _parse_ddg_html, "POST"),
    ("https://lite.duckduckgo.com/lite/?", _parse_ddg_lite, "GET"),
)


def engine_ddg(ctx):
    qs = urllib.parse.urlencode(_ddg_params(ctx))
    last_err = None
    deadline = time.time() + ctx["timeout"] * ROTATION_BUDGET
    for url, parse, method in _DD_ENDPOINTS:
        if last_err is not None and _rotation_expired(deadline):
            break
        try:
            if method == "POST":
                status, body = http_text(url, method="POST", data=qs.encode(),
                                         headers={"content-type": "application/x-www-form-urlencoded"},
                                         timeout=ctx["timeout"])
            else:
                # lite serves a GET form; the html UIs take a POST form.
                status, body = http_text(url + qs, timeout=ctx["timeout"])
            if status == 202:
                raise RuntimeError("ddg anti-bot challenge (HTTP 202) — retry later")
            if status != 200:
                raise RuntimeError(f"HTTP {status}")
            return parse(ctx, body)
        except (RuntimeError, urllib.error.URLError, OSError) as e:
            last_err = e
    if last_err is None:  # unreachable — the loop always runs ≥ 1 endpoint
        raise RuntimeError("no ddg endpoint attempted")
    raise last_err


def _decode_bing_target(url):
    """Decode Bing's base64 target from a /ck/a redirect URL; None if absent."""
    u = re.search(r"[?&]u=a1?([A-Za-z0-9+/=]+)", url)
    if not u:
        return None
    try:
        decoded = base64.b64decode(u.group(1) + "===", validate=False).decode("utf-8", "ignore")
        return decoded if decoded.startswith("http") else None
    except (ValueError, UnicodeDecodeError):
        return None  # not decodable — keep the redirect URL


# Bing serves the same b_algo SERP markup from regional hosts. Blocks and
# bot-junk pages are per-host, so rotate before failing (and arming a
# cooldown): www → cn (CN-tuned, looser for CN queries) → global.
_BING_HOSTS = ("https://www.bing.com", "https://cn.bing.com", "https://global.bing.com")


def _parse_bing_results(ctx, body):
    results = []
    for m in re.finditer(r'<li class="b_algo"[\s\S]*?<h2>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)</a>\s*</h2>([\s\S]*?)</li>', body):
        url = html.unescape(m.group(1))
        url = _decode_bing_target(url) or url
        title = strip_tags(m.group(2))
        snip = strip_tags(m.group(3))[:400]
        if not url.startswith("http") or not title:
            continue
        results.append({"title": title, "url": url, "snippet": snip})
    if not results:
        # Layout changed: try a generic anchor harvest before
        # declaring failure — it also earns the engine a cooldown.
        results = serp_fallback.generic_serp_hits(
            body, ignore_hosts=("bing.com", "microsoft.com", "msn.com", "live.com",), base="https://www.bing.com")
    if not results:
        raise RuntimeError("no results parsed")
    return results


def _parse_bing_rss(ctx, body):
    """RSS fallback: format=rss serves structured XML from a different content
    pipeline — HTML bot-junk pages don't affect it, and it tolerates bots best.
    <link> carries the direct target (no /ck/a wrapper)."""
    results = []
    for m in re.finditer(r"<item>([\s\S]*?)</item>", body):
        if len(results) >= ctx["n"] * 2:
            break
        item = re.sub(r"<!\[CDATA\[([\s\S]*?)\]\]>", r"\1", m.group(1))
        tm = re.search(r"<title>([\s\S]*?)</title>", item)
        lm = re.search(r"<link>([\s\S]*?)</link>", item)
        dm = re.search(r"<description>([\s\S]*?)</description>", item)
        title = strip_tags(tm.group(1) if tm else "")
        link = html.unescape(lm.group(1)) if lm else ""
        desc = html.unescape(dm.group(1)) if dm else ""
        if not link.startswith("http") or not title:
            continue
        results.append({"title": title, "url": link, "snippet": strip_tags(desc)[:400]})
    if not results:
        raise RuntimeError("no results parsed")
    return results


def engine_bing(ctx):
    params = {"q": ctx["query"]}
    if ctx["lang"] == "zh":
        params.update({"mkt": "zh-CN", "setlang": "zh"})
    elif ctx["lang"] == "en":
        params.update({"mkt": "en-US", "setlang": "en"})
    filters = tr.bing_filters(ctx.get("time"))
    if filters:
        params["filters"] = filters
    qs = urllib.parse.urlencode(params)
    last_err = None
    deadline = time.time() + ctx["timeout"] * ROTATION_BUDGET
    for host in _BING_HOSTS:
        if last_err is not None and _rotation_expired(deadline):
            break
        try:
            status, body = retry_http_text(f"{host}/search?{qs}",
                                     timeout=ctx["timeout"],
                                     headers={"referer": f"{host}/",
                                              "upgrade-insecure-requests": "1"})
            if status != 200:
                raise RuntimeError(f"HTTP {status}")
            results = _parse_bing_results(ctx, body)
            if _looks_like_junk(results, ctx["query"]):
                raise RuntimeError("bot junk detected (results unrelated to query)")
            return results
        except (RuntimeError, urllib.error.URLError, OSError) as e:
            last_err = e
    # All HTML hosts failed — try the RSS pipeline as the last variant.
    try:
        status, body = retry_http_text(f"https://www.bing.com/search?{qs}&format=rss",
                                  timeout=ctx["timeout"],
                                  headers={"referer": "https://www.bing.com/",
                                           "upgrade-insecure-requests": "1"})
        if status != 200:
            raise RuntimeError(f"HTTP {status}")
        rss_results = _parse_bing_rss(ctx, body)
        if _looks_like_junk(rss_results, ctx["query"]):
            raise RuntimeError("bot junk detected (results unrelated to query)")
        return rss_results
    except (RuntimeError, urllib.error.URLError, OSError) as e:
        last_err = e
    if last_err is None:  # unreachable — the loop always runs ≥ 1 host
        raise RuntimeError("no bing host attempted")
    raise last_err


def _resolve_redirect(url: str, timeout: float) -> str:
    """Follow a redirect chain (baidu /link etc.); return the final URL.

    Baidu's /link endpoint is flaky (observed: 403 on first hit, 200 on
    immediate retry) — require a 200 and retry once.
    """
    for _ in range(2):
        try:
            status, _, final = http_text_final(url, timeout=min(timeout, 5))
            if status == 200 and final.startswith("http") and "baidu.com/link" not in final:
                return final
        except (RuntimeError, urllib.error.URLError, OSError):
            pass  # redirect resolution is best-effort — the wrapper URL still works
    return url


# Baidu WAF state is per-host. Desktop www first; the mobile SERP
# (m.baidu.com, `word` param) sits behind a looser WAF and serves as the
# fallback. The <h3><a> markup is shared by both UIs.
def _baidu_variants(query: str, rn: str, gpc: str = ""):
    tail = f"&gpc={urllib.parse.quote(gpc, safe='')}" if gpc else ""
    return [
        (f"https://www.baidu.com/s?wd={urllib.parse.quote(query)}&rn={rn}{tail}",
         "https://www.baidu.com/"),
        (f"https://m.baidu.com/s?word={urllib.parse.quote(query)}&rn={rn}{tail}",
         "https://www.baidu.com/"),
    ]


def _parse_baidu_results(ctx, body):
    results = []
    for m in re.finditer(r'<h3[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)</a>', body):
        title = strip_tags(m.group(2))
        if not title or not m.group(1).startswith("http"):
            continue
        results.append({"title": title, "url": html.unescape(m.group(1)), "snippet": ""})
    if not results:
        # Layout changed: try a generic anchor harvest before
        # declaring failure — it also earns the engine a cooldown.
        results = serp_fallback.generic_serp_hits(
            body, ignore_hosts=("baidu.com", "bdstatic.com",), base="https://www.baidu.com")
        raise RuntimeError("no results parsed")
    return results


def engine_baidu(ctx):
    rn = str(min(max(ctx["n"], 1), 20))
    gpc = tr.baidu_gpc(ctx.get("time"))
    last_err = None
    deadline = time.time() + ctx["timeout"] * ROTATION_BUDGET
    for url, referer in _baidu_variants(ctx["query"], rn, gpc):
        if last_err is not None and _rotation_expired(deadline):
            break
        try:
            status, body = retry_http_text(url, timeout=ctx["timeout"], direct=True,
                                           headers={"referer": referer})
            if status != 200:
                raise RuntimeError(f"HTTP {status}")
            if "百度安全验证" in body or "wappass" in body:
                raise RuntimeError("baidu anti-bot page (security verification)")
            results = _parse_baidu_results(ctx, body)
            if _looks_like_junk(results, ctx["query"]):
                raise RuntimeError("bot junk detected (results unrelated to query)")
            # Resolve baidu /link wrappers to real targets (fusion dedup needs
            # canonical URLs).
            tops = results[: ctx["n"]]
            for r in tops:
                r["url"] = _resolve_redirect(r["url"], ctx["timeout"])
            return tops
        except (RuntimeError, urllib.error.URLError, OSError) as e:
            last_err = e
    if last_err is None:  # unreachable — the loop always runs ≥ 1 variant
        raise RuntimeError("no baidu variant attempted")
    raise last_err


def _resolve_sogou_links(urls, timeout, base="https://weixin.sogou.com"):
    """Sogou /link pages return a JS stub; the real target is embedded in it."""
    resolved = []
    for u in urls:
        if not u.startswith("/link"):
            resolved.append(u)
            continue
        try:
            full = urllib.parse.urljoin(base, u)
            _, body = http_text(full, timeout=min(timeout, 4), direct=True)
            # Stub:  url += 'https://mp.';  url += 'weixin.qq.c';  …
            target = "".join(m.group(1) for m in
                             re.finditer(r"url\s*\+=\s*'([^']*)'", body))
            target = re.sub(r"@.*$", "", target)
            if target.startswith("http"):
                resolved.append(target)
                continue
            alt = re.search(r'window\.location\.replace\("([^"]+)"\)', body)
            if alt and alt.group(1).startswith("http"):
                resolved.append(alt.group(1))
                continue
        except (RuntimeError, urllib.error.URLError, OSError):
            pass  # keep the /link URL — it redirects client-side too
        resolved.append(u)
    return resolved


def _snippet_after(body: str, from_idx: int, length: int = 200) -> str:
    # The window can cut a tag in half, and sogou embeds thumbnail <img>
    # markup in result blurbs. Drop image markup and any dangling partial tag
    # BEFORE stripping, or raw "<img src=..." leaks through.
    def window_text(n: int) -> str:
        s = body[from_idx:from_idx + n]
        nxt = re.search(r"<h3\b", s, re.IGNORECASE)  # never bleed into next result
        if nxt and nxt.start() > 0:
            s = s[:nxt.start()]
        s = re.sub(r"<img\b[^>]*>", " ", s, flags=re.IGNORECASE)
        s = re.sub(r"<[^>]*$", " ", s)
        return strip_tags(s)

    text = window_text(700)
    # A blurb that is mostly thumbnail leaves nothing behind — look wider.
    if len(text) < 20:
        text = window_text(1600)
    return text[:length]


def _resolve_so360_links(urls, timeout):
    """so.com/link?m= pages redirect via window.location.replace("target")."""
    resolved = []
    for u in urls:
        if not re.search(r"so\.com/link", u):
            resolved.append(u)
            continue
        try:
            _, body = http_text(u, timeout=min(timeout, 4), direct=True)
            m = (re.search(r'window\.location\.replace\("([^"]+)"\)', body) or
                 re.search(r'window\.location\.href\s*=\s*"([^"]+)"', body) or
                 re.search(r"URL='([^']+)'", body))
            if m and m.group(1).startswith("http"):
                resolved.append(m.group(1))
                continue
        except (RuntimeError, urllib.error.URLError, OSError):
            pass  # keep the wrapper URL — search engines resolve it on click
        resolved.append(u)
    return resolved


def engine_sogou_web(ctx):
    params = {"query": ctx["query"]}
    # Sogou's own time filter: s_from picks the bucket, tsn=1 switches it on.
    timed = tr.sogou_time_params(ctx.get("time"))
    if timed:
        params.update(timed)
    status, body = retry_http_text("https://www.sogou.com/web?" + urllib.parse.urlencode(params),
                             timeout=ctx["timeout"], direct=True,
                             headers={"referer": "https://www.sogou.com/"})
    if status != 200:
        raise RuntimeError(f"HTTP {status}")
    if re.search(r"antispider|验证码|seccode", body, re.IGNORECASE):
        raise RuntimeError("sogou anti-bot page (captcha) — retry later")
    results = []
    for m in re.finditer(r'<h3[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)</a>', body):
        title = strip_tags(m.group(2))
        if not title:
            continue
        results.append({"title": title, "url": html.unescape(m.group(1)),
                        "snippet": _snippet_after(body, m.end())})
    if not results:
        # Layout changed: try a generic anchor harvest before
        # declaring failure — it also earns the engine a cooldown.
        results = serp_fallback.generic_serp_hits(
            body, ignore_hosts=("sogou.com", "sogoucdn.com",), base="https://www.sogou.com")
        raise RuntimeError("no results parsed")
    tops = results[: ctx["n"]]
    urls = _resolve_sogou_links([r["url"] for r in tops], ctx["timeout"],
                                base="https://www.sogou.com")
    for r, u in zip(tops, urls):
        r["url"] = u
    return tops


# WAF state is per-host: desktop www first, then the mobile SERP behind a
# looser mobile gate (same res-title titles, but links are jump?u=<enc>
# wrappers on anchors preceding each title, not /link redirects).
def _parse_so360_desktop(ctx, body):
    results = []
    for m in re.finditer(r'<h3[^>]*class="res-title[^"]*"[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)</a>', body):
        title = strip_tags(m.group(2))
        if not title:
            continue
        desc = re.search(r'<p class="res-desc[^"]*"[^>]*>([\s\S]*?)</p>',
                         body[m.start():m.start() + 900])
        results.append({"title": title, "url": html.unescape(m.group(1)),
                        "snippet": strip_tags(desc.group(1))[:300] if desc else ""})
    if not results:
        # Layout changed: try a generic anchor harvest before
        # declaring failure — it also earns the engine a cooldown.
        results = serp_fallback.generic_serp_hits(
            body, ignore_hosts=("so.com", "360.cn", "qhimg.com",), base="https://www.so.com")
        raise RuntimeError("no results parsed")
    return results


def _parse_so360_mobile(ctx, body):
    results = []
    for m in re.finditer(r'<h3 class="res-title">([\s\S]*?)</h3>', body):
        if len(results) >= ctx["n"] * 2:
            break
        title = strip_tags(m.group(1))
        if not title:
            continue
        # Result URL: the closest jump?u=<enc> wrapper before the title (layout
        # varies by card type; the anchor always precedes the <h3>).
        before = body[max(0, m.start() - 800):m.start()]
        links = re.findall(r'jump\?u=([^"\'&\s]+)', before)
        if not links:
            continue
        url = urllib.parse.unquote(links[-1])
        if not url.startswith("http"):
            continue
        after = body[m.end():m.end() + 600]
        sm = re.search(r'<p class="g-main summary">([\s\S]*?)</p>', after)
        results.append({"title": title, "url": url,
                        "snippet": strip_tags(sm.group(1))[:300] if sm else ""})
    if not results:
        # Layout changed: try a generic anchor harvest before
        # declaring failure — it also earns the engine a cooldown.
        results = serp_fallback.generic_serp_hits(
            body, ignore_hosts=("so.com", "360.cn", "qhimg.com",), base="https://www.so.com")
        raise RuntimeError("no results parsed")
    return results


_SO360_VARIANTS = (
    (lambda q, adv: f"https://www.so.com/s?q={urllib.parse.quote(q)}"
     + (f"&adv_t={adv}" if adv else ""), "https://www.so.com/", _parse_so360_desktop),
    (lambda q, adv: f"https://m.so.com/s?q={urllib.parse.quote(q)}"
     + (f"&adv_t={adv}" if adv else ""), "https://m.so.com/", _parse_so360_mobile),
)


def engine_so360(ctx):
    adv = tr.so360_adv_time(ctx.get("time"))
    last_err = None
    deadline = time.time() + ctx["timeout"] * ROTATION_BUDGET
    for url_fn, referer, parse in _SO360_VARIANTS:
        if last_err is not None and _rotation_expired(deadline):
            break
        try:
            status, body = retry_http_text(url_fn(ctx["query"], adv), timeout=ctx["timeout"],
                                           direct=True, headers={"referer": referer})
            if status != 200:
                raise RuntimeError(f"HTTP {status}")
            if re.search(r"验证码|wappass", body, re.IGNORECASE):
                raise RuntimeError("so360 anti-bot page (captcha) — retry later")
            results = parse(ctx, body)
            tops = results[: ctx["n"]]
            urls = _resolve_so360_links([r["url"] for r in tops], ctx["timeout"])
            for r, u in zip(tops, urls):
                r["url"] = u
            # Drop 360's own AI/search redirect pages (`ai.so.com/search/...`)
            # that are SERP chrome rather than external web pages.
            return [r for r in tops if not re.match(r"https?://(?:ai|www|m)\.so\.com/(?:search|s)\b", r["url"], re.I)]
        except (RuntimeError, urllib.error.URLError, OSError) as e:
            last_err = e
    if last_err is None:  # unreachable — the loop always runs ≥ 1 variant
        raise RuntimeError("no so360 variant attempted")
    raise last_err


def engine_sogou_weixin(ctx):
    params = {"type": "2", "query": ctx["query"]}
    status, body = http_text("https://weixin.sogou.com/weixin?" + urllib.parse.urlencode(params),
                             timeout=ctx["timeout"], direct=True,
                             headers={"referer": "https://weixin.sogou.com/"})
    if status != 200:
        raise RuntimeError(f"HTTP {status}")
    if not body.strip():
        # 200 with a 0-byte body: the endpoint answers but serves nothing without
        # a session cookie. "no results parsed" would blame our parser for it.
        raise RuntimeError("empty response (0 bytes) — weixin.sogou.com needs a session cookie")
    if re.search(r"antispider|验证码|seccode", body, re.IGNORECASE):
        raise RuntimeError("sogou anti-bot page (captcha) — retry later")
    results = []
    for m in re.finditer(r'<h3>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)</a>', body):
        title = strip_tags(m.group(2))
        if not title:
            continue
        results.append({"title": title, "url": html.unescape(m.group(1)), "snippet": ""})
    if not results:
        # Layout changed: try a generic anchor harvest before
        # declaring failure — it also earns the engine a cooldown.
        results = serp_fallback.generic_serp_hits(
            body, ignore_hosts=("sogou.com", "sogoucdn.com",), base="https://weixin.sogou.com")
        raise RuntimeError("no results parsed")
    urls = _resolve_sogou_links([r["url"] for r in results[: ctx["n"]]], ctx["timeout"],
                                base="https://weixin.sogou.com")
    for r, u in zip(results[: ctx["n"]], urls):
        r["url"] = u
    return results[: ctx["n"]]


def _parse_bing_news_rss(ctx, body):
    results = []
    for m in re.finditer(r"<item>([\s\S]*?)</item>", body):
        if len(results) >= ctx["n"] * 2:
            break
        item = re.sub(r"<!\[CDATA\[([\s\S]*?)\]\]>", r"\1", m.group(1))
        tm = re.search(r"<title>([\s\S]*?)</title>", item)
        lm = re.search(r"<link>([\s\S]*?)</link>", item)
        sm = re.search(r"<News:Source>([\s\S]*?)</News:Source>", item)
        dm = re.search(r"<pubDate>([\s\S]*?)</pubDate>", item)
        title = strip_tags(tm.group(1) if tm else "")
        link = html.unescape(lm.group(1)) if lm else ""
        # url= is the last param and carries the raw target — take the rest greedily.
        up = re.search(r"[?&]url=(.+)$", link)
        url = urllib.parse.unquote(up.group(1)) if up else link
        source = strip_tags(sm.group(1)) if sm else ""
        date = strip_tags(dm.group(1)) if dm else ""
        if not url.startswith("http") or not title:
            continue
        results.append({"title": title, "url": url,
                        "snippet": " · ".join(filter(None, [source, date]))})
    if not results:
        raise RuntimeError("no results parsed")
    return results


def engine_bing_news(ctx):
    params = {"q": ctx["query"], "format": "rss"}
    if ctx["lang"] == "zh":
        params["setmkt"] = "zh-CN"
    elif ctx["lang"] == "en":
        params["setmkt"] = "en-US"
    status, body = http_text("https://www.bing.com/news/search?" + urllib.parse.urlencode(params),
                             timeout=ctx["timeout"],
                             headers={"referer": "https://www.bing.com/",
                                      "upgrade-insecure-requests": "1"})
    if status != 200:
        raise RuntimeError(f"HTTP {status}")
    return _parse_bing_news_rss(ctx, body)


_CJK_RE = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]")


def _parse_google_news_rss(ctx, body):
    results = []
    for m in re.finditer(r"<item>([\s\S]*?)</item>", body):
        if len(results) >= ctx["n"]:
            break
        item = re.sub(r"<!\[CDATA\[([\s\S]*?)\]\]>", r"\1", m.group(1))
        tm = re.search(r"<title>([\s\S]*?)</title>", item)
        lm = re.search(r"<link>([\s\S]*?)</link>", item)
        sm = re.search(r"<source[^>]*>([\s\S]*?)</source>", item)
        dm = re.search(r"<pubDate>([\s\S]*?)</pubDate>", item)
        cm = re.search(r"<description>([\s\S]*?)</description>", item)
        title = strip_tags(tm.group(1) if tm else "")
        link = html.unescape(lm.group(1) if lm else "").strip()
        source = strip_tags(sm.group(1) if sm else "")
        date = strip_tags(dm.group(1) if dm else "")
        desc = strip_tags(cm.group(1) if cm else "")
        if not re.match(r"https?://", link) or not title:
            continue
        results.append({"title": title, "url": link,
                        "snippet": " · ".join(filter(None, [source, date, desc]))[:400]})
    if not results:
        raise RuntimeError("no results parsed")
    return results


def engine_google_news(ctx):
    # Google News RSS: the locale triple must agree, otherwise the feed answers
    # in the wrong language (hl/gl pick UI+edition, ceid picks the edition id).
    zh = ctx["lang"] == "zh" or bool(_CJK_RE.search(str(ctx.get("query") or "")))
    params = {"q": ctx["query"]}
    if zh:
        params.update({"hl": "zh-CN", "gl": "CN", "ceid": "CN:zh-Hans"})
    else:
        params.update({"hl": "en-US", "gl": "US", "ceid": "US:en"})
    status, body = http_text("https://news.google.com/rss/search?" + urllib.parse.urlencode(params),
                             timeout=ctx["timeout"],
                             headers={"accept": "application/rss+xml,application/xml;q=0.9,*/*;q=0.8"})
    if status != 200:
        raise RuntimeError(f"HTTP {status}")
    return _parse_google_news_rss(ctx, body)


# Gitee API v5 — anonymous search returns EMPTY arrays (observed 2026-11-09),
# so this engine is gated on a free GITEE_TOKEN. Routed only when the token
# exists (see route_auto) to keep token-less runs noise-free.


# ── Keyless SERP backups, 2026-12 probe (opt-in tier) ────────────────────────
# shenma and toutiao answer with deeply nested HTML; the parsers split on the
# card wrapper and harvest title/link/paragraph by regex (no DOM dependency).

_SHENMA_MOBILE_UA = ("Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 "
                     "(KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36")


def _parse_shenma(ctx, body):
    out = []
    chunks = str(body).split('class="qk-card')[1:]
    for ch in chunks:
        # Quark-doc promo cards and "others also searched" are not organic hits.
        # Match the visible source label only: the trailing page scripts of the
        # last card contain "夸克文档" inside JSON and would poison a good hit.
        if ">夸克文档<" in ch:
            continue
        if "其他人还搜了" in ch[:2000]:
            continue
        hm = re.search(r'href="([^"]+)"', ch)
        href = html.unescape(hm.group(1)) if hm else ""
        if not href or href.startswith("javascript") or "m.sm.cn/s?" in href:
            continue
        if not re.match(r"https?://", href):
            continue
        tm = re.search(r"qk-title-text[^>]*>([\s\S]*?)</div>", ch)
        title = strip_tags(tm.group(1) if tm else ch[:400])
        if not title:
            continue
        pm = re.search(r"qk-paragraph-text[^>]*>([\s\S]*?)</div>", ch)
        snippet = strip_tags(pm.group(1) if pm else "")
        if any(h["url"] == href for h in out):
            continue
        out.append({"title": title, "url": href, "snippet": snippet[:400]})
        if len(out) >= ctx["n"]:
            break
    if not out:
        raise RuntimeError("no results parsed")
    return out[: ctx["n"]]


def engine_shenma(ctx):
    query = ctx.get("intl_query") or ctx["query"]
    status, body = http_text(
        "https://m.sm.cn/s?q=" + urllib.parse.quote(query, safe="-_.~"),
        timeout=ctx["timeout"],
        headers={"user-agent": _SHENMA_MOBILE_UA, "accept": "text/html"})
    if status != 200:
        raise RuntimeError(f"HTTP {status}")
    return _parse_shenma(ctx, body)


def _parse_toutiao(ctx, body):
    out = []
    seen = set()
    chunks = str(body).split('<div class="result-content')[1:]
    for ch in chunks:
        title = ""
        cm = re.search(r'cr-params="([^"]*)"', ch)
        if cm:
            try:
                meta = json.loads(html.unescape(cm.group(1)))
                title = strip_tags(str((meta or {}).get("title") or ""))
            except ValueError:
                title = ""
        am = re.search(r'<a[^>]+href="([^"]+)"', ch)
        href = html.unescape(am.group(1)) if am else ""
        if "search/jump" not in href:
            continue
        qs = urllib.parse.parse_qs(urllib.parse.urlsplit(href).query)
        inner = (qs.get("url") or [""])[0]
        if not inner:
            continue
        qi = urllib.parse.parse_qs(urllib.parse.urlsplit(inner).query)
        real = urllib.parse.unquote((qi.get("h5_url") or [""])[0] or inner)
        if not re.match(r"https?://", real):
            continue
        key = real.split("?")[0]
        if key in seen:
            continue
        seen.add(key)
        if not title:
            title = strip_tags(ch[:600])
        if not title:
            continue
        out.append({"title": title, "url": real, "snippet": ""})
        if len(out) >= ctx["n"]:
            break
    if not out:
        raise RuntimeError("no results parsed")
    return out[: ctx["n"]]


def engine_toutiao(ctx):
    query = ctx.get("intl_query") or ctx["query"]
    status, body = http_text(
        "https://so.toutiao.com/search?keyword=" + urllib.parse.quote(query, safe="-_.~"),
        timeout=ctx["timeout"], headers={"accept": "text/html"})
    if status != 200:
        raise RuntimeError(f"HTTP {status}")
    return _parse_toutiao(ctx, body)
