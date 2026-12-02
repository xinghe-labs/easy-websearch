#!/usr/bin/env python3
"""Unit tests for pure functions in search.py — python twin of tests/unit.mjs.

Keep the assertion matrix in lockstep with the node file: the same 55 checks
must pass in both runtimes (see tests/parity.sh). Network-free.
Run: python3 tests/unit_test.py
"""
import json
import os
import re
import sys

# `search` is resolved at runtime via the sys.path.insert below — it lives in
# scripts/ (sibling of tests/), which static import resolution cannot see.
# pyright: reportMissingImports=false, reportMissingModuleSource=false
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "scripts"))

from cooldown import classify_failure, parse_key_list, parse_reset_delay  # noqa: E402
from extra_engines import (  # noqa: E402
    claude_to_results,
    deepseek_row,
    parse_yandex_xml,
    yandex_period,
    yandex_search_type,
    zhihu_filter,
    zhihu_to_results,
)
from fuse import (  # noqa: E402
    assess_evidence_quality,
    dedupe_near_duplicates,
    diversify_by_domain,
    domain_of,
)
from identifiers import arxiv_identifier, doi_identifier, identify_query  # noqa: E402
from netio import decode_body, is_public_address, parse_charset  # noqa: E402
from page import extract_page_date  # noqa: E402
from safe_text import estimate_tokens, redact_secrets, truncate_text  # noqa: E402
from search import (  # noqa: E402
    ENGINES,
    _arxiv_query_params,
    _extract_intl_query,
    _force_direct,
    _http_body_error,
    _looks_like_junk,
    _searxng_base_and_auth,
    build_key_pools,
    normalize_url,
    route_auto,
)
from serp_fallback import generic_serp_hits  # noqa: E402
from time_range import (  # noqa: E402
    TIME_AWARE_ENGINES,
    approximate_time_range,
    baidu_gpc,
    bocha_freshness,
    brave_freshness,
    days_of,
    ddg_df,
    google_date_restrict,
    iso_days_ago,
    keenable_published_after,
    parse_time_range,
    searxng_time_range,
    serp_google_tbs,
    so360_adv_time,
    sogou_time_params,
    start_date_of,
)

passed = 0
failed = 0


def eq(name, got, want):
    global passed, failed
    if got == want:
        passed += 1
    else:
        failed += 1
        print(f"FAIL: {name}\n  got:  {got!r}\n  want: {want!r}")


def throws(name, fn):
    global passed, failed
    try:
        fn()
    except Exception:
        passed += 1
        return
    failed += 1
    print(f"FAIL:{ name} (no throw)")


def ok(name, cond):
    global passed, failed
    if cond:
        passed += 1
    else:
        failed += 1
        print(f"FAIL: {name}")


# ── route_auto ──
# 教程 is a tech signal: the CN tutorial sites join github on purpose (v1.7 contract).
eq("routeAuto: github + 教程", route_auto("github 教程")["engines"], ["github", "juejin", "csdn"])
eq("routeAuto: github 无教程信号", route_auto("github trending")["engines"], ["github"])
eq("routeAuto: 学术五件套", route_auto("论文 写作")["engines"], ["arxiv", "openalex", "crossref", "pubmed", "semanticscholar"])
eq("routeAuto: 什么是→wikipedia", route_auto("什么是 webgpu")["engines"], ["wikipedia"])
eq("routeAuto: 掘金+csdn", route_auto("掘金 教程")["engines"], ["juejin", "csdn"])
eq("routeAuto: huggingface", route_auto("数据集 下载")["engines"], ["huggingface"])
eq("routeAuto: 新闻→bingnews", route_auto("AI 最新新闻")["engines"], ["bingnews"])
eq("routeAuto: gitee 无 token 不路由", route_auto("开源仓库 推荐", {})["engines"], ["github"])
eq("routeAuto: 无匹配→空", route_auto("今天天气")["engines"], [])
eq("routeAuto: 空查询→空", route_auto("")["engines"], [])

# ── _looks_like_junk ──
junk = [
    {"title": "Google", "url": "https://www.google.com/"},
    {"title": "Google", "url": "https://www.google.com.hk/"},
    {"title": "Google", "url": "https://google.cn/"},
]
good = [
    {"title": "WebGPU API - MDN", "url": "https://developer.mozilla.org/en-US/docs/Web/API/WebGPU_API", "snippet": "WebGPU API reference"},
    {"title": "Learn WebGPU", "url": "https://webgpufundamentals.org/", "snippet": "WebGPU tutorial"},
]
ok("junk: 单域 SERP", _looks_like_junk(junk, "webgpu") is True)
ok("junk: 零词重叠", _looks_like_junk([
    {"title": "灌注", "url": "https://baike.baidu.com/item/1"},
    {"title": "首页", "url": "https://example.com/"},
], "webgpu") is True)
ok("junk: 正常结果不误伤", _looks_like_junk(good, "webgpu") is False)
ok("junk: 少于2条不判", _looks_like_junk(good[:1], "webgpu") is False)

# ── normalize_url ──
eq("normalize: 去 utm", normalize_url("https://example.com/page?utm_source=x&id=1"), "https://example.com/page?id=1")
eq("normalize: 去 fbclid", normalize_url("https://example.com/?fbclid=abc"), "https://example.com")
eq("normalize: 去 hash", normalize_url("https://example.com/a#section"), "https://example.com/a")
eq("normalize: 去尾斜杠", normalize_url("https://example.com/"), "https://example.com")
eq("normalize: 保留合法参数", normalize_url("https://example.com/search?q=test&page=2"), "https://example.com/search?q=test&page=2")

# ── _extract_intl_query ──
eq("intl: 英文优先", _extract_intl_query("webgpu 是什么"), "webgpu")
eq("intl: 长词优先", _extract_intl_query("use webgpu for game development"), "use webgpu for game development")
eq("intl: 纯中文回退原文", _extract_intl_query("机器学习 入门"), "机器学习 入门")

# ── _searxng_base_and_auth ──
base, authorization = _searxng_base_and_auth("https://user:pass@searx.example.com")
eq("searxng auth: base", base, "https://searx.example.com")
eq("searxng auth: header", authorization, "Basic dXNlcjpwYXNz")
base2, authorization2 = _searxng_base_and_auth("http://1.2.3.4:8080")
eq("searxng noauth: base", base2, "http://1.2.3.4:8080")
eq("searxng noauth: header空", authorization2, "")

# ── fuse: URL 规范化与追踪参数 ──
eq("fuse: 去追踪参数保留业务参数", normalize_url("https://example.com/p?utm_source=x&q=1&fbclid=y"),
   "https://example.com/p?q=1")
eq("fuse: 去片段", normalize_url("https://example.com/a#s"), "https://example.com/a")

# ── identifiers ──
eq("doi: 裸 DOI 小写化", doi_identifier("10.1145/3368089.3409742"), "10.1145/3368089.3409742")
eq("doi: doi: 前缀", doi_identifier("doi:10.1000/XYZ123"), "10.1000/xyz123")
eq("doi: resolver URL 去参数", doi_identifier("https://doi.org/10.1038/s41586-020-2649-2?utm_source=x"),
   "10.1038/s41586-020-2649-2")
eq("doi: 句中 DOI 不算", doi_identifier("see 10.1000/xyz for details"), None)
eq("doi: 坏百分号编码不抛", doi_identifier("https://doi.org/10.1000%ZZ"), None)
eq("arxiv: 裸 id", arxiv_identifier("2401.12345"), "2401.12345")
eq("arxiv: 带版本", arxiv_identifier("arXiv:2401.12345v3"), "2401.12345v3")
eq("arxiv: pdf URL", arxiv_identifier("https://arxiv.org/pdf/2401.12345v2.pdf"), "2401.12345v2")
eq("arxiv: 旧式归档 id", arxiv_identifier("https://arxiv.org/abs/hep-th/9901001"), "hep-th/9901001")
eq("arxiv: 10.48550 DOI 形式", arxiv_identifier("10.48550/arXiv.2401.12345"), "2401.12345")
eq("identify: DOI", identify_query("10.1038/s41586-020-2649-2")["canonical_url"],
   "https://doi.org/10.1038/s41586-020-2649-2")
eq("identify: arXiv 去版本", identify_query("arXiv:2401.12345v3")["canonical_url"],
   "https://arxiv.org/abs/2401.12345")
eq("identify: 普通查询", identify_query("hello world"), None)
eq("normalize: arXiv 版本归一并 pdf→abs", normalize_url("https://arxiv.org/pdf/2401.12345v2.pdf"),
   "https://arxiv.org/abs/2401.12345")
eq("normalize: DOI resolver 小写化", normalize_url("https://doi.org/10.1038/S41586-020-2649-2"),
   "https://doi.org/10.1038/s41586-020-2649-2")
eq("route: DOI 走文献引擎", ",".join(route_auto("10.1038/s41586-020-2649-2")["engines"]),
   "crossref,openalex,semanticscholar")
eq("route: arXiv id 走 arxiv", "arxiv" in route_auto("2401.12345")["engines"], True)
# 代理绕过：CN 引擎 + 局域网/自建目标必须直连，否则自建 SearXNG 在代理下必挂。
eq("bypass: csdn 直连", _force_direct("https://so.csdn.net/api/v3/search"), True)
eq("bypass: 私网 IP 直连", _force_direct("http://192.168.1.10:8080/search"), True)
eq("bypass: 裸主机名直连", _force_direct("http://searxng:8080/"), True)
eq("bypass: ::1 直连", _force_direct("http://[::1]:8080/"), True)
eq("bypass: 公网站点走代理", _force_direct("https://example.com/"), False)
# 页面日期：新鲜度声称的唯一证据源。
eq("date: article:published_time",
   extract_page_date('<meta property="article:published_time" content="2026-02-28T10:00:00Z">')["date"],
   "2026-02-28")
eq("date: modified 优先于 published",
   extract_page_date('<meta property="article:published_time" content="2020-01-01">'
                     '<meta property="article:modified_time" content="2026-03-01">')["date_kind"],
   "modified")
eq("date: 中文年月日", extract_page_date('<meta name="date" content="2026年3月1日">')["date"], "2026-03-01")
eq("date: epoch 秒", extract_page_date('<meta name="pubdate" content="1772000000">')["date"],
   "2026-02-25")
eq("date: <time datetime>", extract_page_date('<time datetime="2026-01-15">')["date"], "2026-01-15")
eq("date: 无日期返回 None", extract_page_date("<html><body>hi</body></html>")["date"], None)
eq("date: epoch 0 当无效", extract_page_date('<meta name="date" content="0">')["date"], None)
eq("classify: 403 有 key 算 auth", classify_failure("HTTP 403", 403), "auth")
eq("classify: 403 无 key 降为 blocked", classify_failure("HTTP 403", 403, keyless=True), "blocked")
# arXiv 的导出 API 对机房 IP 整体 403，真实请求验不了，所以把参数构造单独抽出来断言。
_id_q = _arxiv_query_params({"query": "2401.12345", "n": 10})
eq("arxiv: id 走 id_list", f"{_id_q.get('id_list')}|{_id_q['max_results']}|{_id_q.get('search_query', '-')}",
   "2401.12345|1|-")
_kw_q = _arxiv_query_params({"query": "diffusion model", "n": 10})
eq("arxiv: 关键词走 search_query", f"{_kw_q['search_query']}|{_kw_q['max_results']}|{_kw_q.get('id_list', '-')}",
   "all:diffusion model|10|-")
# 4xx 的 JSON body 才是可行动的原因（firecrawl 的匿名 403 就是这种）。
eq("http: body error 带上原因", str(_http_body_error(403, json.dumps({"error": "insufficient_quota"}))),
   "HTTP 403: insufficient_quota")
eq("http: 嵌套 error.message",
   str(_http_body_error(401, json.dumps({"error": {"message": "bad key"}}))), "HTTP 401: bad key")
eq("http: 非 JSON body 不报错", str(_http_body_error(500, "<html>")), "HTTP 500")
_long = str(_http_body_error(429, json.dumps({"message": "x" * 500})))
eq("http: 原因截断到 200", len(_long) <= 210 and _long.endswith("…"), True)
eq("fuse: domain 去 www", domain_of("https://www.example.com/a"), "example.com")
eq("fuse: domain 坏 URL→空", domain_of("nope"), "")

# ── fuse: 近重复合并 ──
near_dup = dedupe_near_duplicates([
    {"title": "Rust 所有权", "url": "https://a.com/1", "snippet": "Rust 的借用检查器在编译期验证内存安全"},
    {"title": "Rust 所有权", "url": "https://b.com/2", "snippet": "Rust 的借用检查器在编译期验证内存安全！"},
])
eq("fuse: 近重复合并为 1 条", len(near_dup), 1)
eq("fuse: 近重复记下被合并 URL", near_dup[0]["duplicates"], ["https://b.com/2"])

# ── fuse: 域名多样化 ──
mixed = diversify_by_domain(
    [{"url": f"https://a.com/{i}"} for i in range(1, 6)] + [{"url": "https://b.com/x"}],
    max_per_domain=2,
)
# Interleaved, not blocked: a.com's best hit keeps rank 1, b.com moves up to 2.
eq("fuse: 单域封顶后与其他域轮转交错", ",".join(domain_of(r["url"]) for r in mixed),
   "a.com,b.com,a.com,a.com,a.com,a.com")
eq("fuse: 多样化不丢结果", len(mixed), 6)

# eTLD+1: subdomains of one site count as one source, multi-part suffixes too.
eq("fuse: 子域归为同域", domain_of("https://blog.example.com/x"), "example.com")
eq("fuse: 多段后缀取 eTLD+1", domain_of("https://news.sina.com.cn/a"), "sina.com.cn")
eq("fuse: IP 原样返回", domain_of("http://127.0.0.1:8080/x"), "127.0.0.1")

# ── fuse: 证据质量闸门 ──
eq("fuse: 空证据=insufficient",
   assess_evidence_quality(evidence=[], cross_hits=[], fetch_stats={})["level"], "insufficient")

# ── safe-text: 代理对安全截断 ──
cut = truncate_text("aaaaa😀bbbbb", 6)
eq("safe: 截断不产生孤立代理", bool(re.search(r"[\ud800-\udbff](?![\udc00-\udfff])|(?:[^\ud800-\udbff]|^)[\udc00-\udfff]", cut)), False)
eq("safe: 截断加省略号", cut.endswith("…"), True)
eq("safe: 估算 token", estimate_tokens("hello world"), 3)
eq("safe: 估算中文 token", estimate_tokens("中文"), 2)
eq("safe: 打码 sk- 前缀", redact_secrets("key=sk-abcdefghijklmnopqrstuvwxyz").startswith("key=sk-a"), True)
eq("safe: 打码 Bearer", "abcdefghijklmnopqrstu" in redact_secrets("Authorization: Bearer abcdefghijklmnopqrstu"), False)

# ── cooldown: 失败分类与 reset 解析 ──
eq("cooldown: 429→rate_limit", classify_failure("429 Too Many Requests"), "rate_limit")
eq("cooldown: 401→auth", classify_failure("HTTP 401 Unauthorized"), "auth")
eq("cooldown: captcha→blocked", classify_failure("captcha challenge"), "blocked")
eq("cooldown: 超时→timeout", classify_failure("connect ETIMEDOUT"), "timeout")
eq("cooldown: 未知→unknown", classify_failure("weird"), "unknown")
# Chinese provider errors are the norm for bocha/metaso/baizhi — an invalid key
# there must bench as auth, not as a 10-minute "unknown" retry loop.
eq("cooldown: 密钥无效→auth", classify_failure("API密钥无效"), "auth")
eq("cooldown: 请求过于频繁→rate_limit", classify_failure("请求过于频繁"), "rate_limit")
eq("cooldown: 额度已用尽→rate_limit", classify_failure("额度已用尽"), "rate_limit")
eq("cooldown: retry-after 秒", parse_reset_delay({"retry-after": "30"}), 30000)
eq("cooldown: reset 时长串", parse_reset_delay({"x-ratelimit-reset-requests": "2m"}), 120000)
eq("cooldown: 无 reset 头", parse_reset_delay({}), None)
eq("cooldown: key 列表去重", parse_key_list("a, b\nc;;a"), ["a", "b", "c"])

# ── netio: charset 解码与 SSRF 判定 ──
eq("netio: 解析 charset", parse_charset("text/html; charset=GBK"), "gbk")
eq("netio: GBK 解码", decode_body(bytes([0xd6, 0xd0, 0xce, 0xc4]), "text/html; charset=gbk"), "中文")
eq("netio: 回环地址不放行", is_public_address("127.0.0.1"), False)
eq("netio: 内网地址不放行", is_public_address("10.0.0.1"), False)
eq("netio: 公网地址放行", is_public_address("8.8.8.8"), True)
eq("netio: IPv6 回环不放行", is_public_address("::1"), False)

# ── serp-fallback: 解析器改版后的泛化兑底 ──
SERP_HTML = """
<a href="https://example.com/a">Real result one</a>
<a href="https://www.microsoft.com/edge">下载 Edge</a>
<a href="https://example.com/a">Real result one</a>
<a href="https://cdn.example.com/x.png">image</a>
<a href="/link?url=abc">Redirect wrapped result</a>
<a href="javascript:void(0)">登录</a>
<a href="https://blog.example.com/b">  Real   result two  </a>"""
hits = generic_serp_hits(SERP_HTML, base="https://www.sogou.com")
eq("serp: 去重+剔 chrome+剔导航+剔资源", " ".join(h["url"] for h in hits),
   "https://example.com/a https://www.sogou.com/link?url=abc https://blog.example.com/b")
eq("serp: 标题归一空白", hits[2]["title"], "Real result two")
eq("serp: 空页返回空数组", len(generic_serp_hits("<div>nothing</div>")), 0)

# ── 多 key 池：有池才有轮换 ──
# Guards the regression where the pool builder existed but the run path never
# consulted it, so a keyed engine silently ran on one (possibly dead) key.
_POOLS = build_key_pools({"EASY_WEB_SEARCH_BRAVE_KEYS": "k1,k2",
                          "BRAVE_API_KEY": "k1,k2"})
eq("keypool: 多 key 拆成轮换列表", _POOLS.get("BRAVE_API_KEY"), ["k1", "k2"])
eq("keypool: 单 key 不建池", build_key_pools({"BRAVE_API_KEY": "only"}), {})

# ── 时间窗口：一份输入，十一种 provider 方言 ──
eq("time: week 是相对窗口", parse_time_range("week")["days"], 7)
eq("time: 12h 折成半天", parse_time_range("12h")["days"], 0.5)
eq("time: 2mo 折成 60 天", parse_time_range("2mo")["days"], 60)
eq("time: 1y 折成 365 天", parse_time_range("1y")["days"], 365)
eq("time: 绝对日期进 after", parse_time_range("2026-01-01")["after"], "2026-01-01")
eq("time: 认不出就不过滤", parse_time_range("sometime"), None)
eq("time: 空串当没给", parse_time_range(""), None)
# 序列化必须与 node 双胞胎逐字节一致：整数值的天数不能变 7.0
eq("time: JSON 形状与 node 一致", json.dumps(parse_time_range("week"), sort_keys=True), '{"days": 7}')
eq("time: 半天序列化为 0.5", json.dumps(parse_time_range("12h"), sort_keys=True), '{"days": 0.5}')
eq("time: 窗口天数可反推", days_of({"after": iso_days_ago(3)}), 3)
eq("time: 起点优先用绝对日期", start_date_of({"after": "2026-01-01"}), "2026-01-01")
eq("time: 相对窗口转成起点日期", start_date_of({"days": 2}), iso_days_ago(2))
eq("time: 四档归并 day", approximate_time_range(2), "day")
eq("time: 四档归并 week", approximate_time_range(14), "week")
eq("time: 四档归并 month", approximate_time_range(90), "month")
eq("time: 四档归并 year", approximate_time_range(91), "year")
eq("time: brave 3 天→pw", brave_freshness({"days": 3}), "pw")
eq("time: brave 绝对区间带今天", brave_freshness({"after": "2026-01-01"}),
   f"2026-01-01to{iso_days_ago(0)}")
eq("time: serper 3 天→qdr:w", serp_google_tbs({"days": 3}), "qdr:w")
eq("time: serper 绝对日期→cdr", serp_google_tbs({"after": "2026-03-01"}), "cdr:1,cd_min:3/1/2026")
eq("time: searxng 10 天→week", searxng_time_range({"days": 10}), "week")
eq("time: keenable 7 天→7d", keenable_published_after({"days": 7}), "7d")
eq("time: keenable 绝对日期原样", keenable_published_after({"after": "2026-01-01"}), "2026-01-01")
eq("time: googlecse 7 天→d7", google_date_restrict({"days": 7}), "d7")
eq("time: googlecse 90 天→m3", google_date_restrict({"days": 90}), "m3")
eq("time: ddg 20 天→m", ddg_df({"days": 20}), "m")
eq("time: bocha 100 天→oneYear", bocha_freshness({"days": 100}), "oneYear")
eq("time: so360 3 天→w", so360_adv_time({"days": 3}), "w")
eq("time: so360 无窗口→空", so360_adv_time(None), "")
eq("time: sogou 3 天→inttime_week", sogou_time_params({"days": 3}),
   {"s_from": "inttime_week", "tsn": "1"})
eq("time: sogou 无窗口→None", sogou_time_params(None), None)
# baidu wants unix seconds; the span is exactly `days` long.
_gpc = baidu_gpc({"days": 2})
_m = re.match(r"^stf=(\d+),(\d+)\|stftype=1$", _gpc)
ok("time: baidu gpc 形状", bool(_m))
if _m:
    eq("time: baidu 跨度=2 天", int(_m.group(2)) - int(_m.group(1)), 2 * 86400)
# A typo in the registry name would silently disable both the filter and the
# honest note — assert the set is a subset of the real engines.
for _name in sorted(TIME_AWARE_ENGINES):
    ok(f"time: {_name} 是已注册引擎", _name in ENGINES)

# ── new engines: yandex / zhihu / claude / deepseek ──
# Yandex answers with Base64 XML, so the parser is the only testable seam.
YANDEX_XML = """<yandexsearch><response><results><grouping><group>
<doc><url>https://example.ru/a?x=1&amp;y=2</url>
<title>Пример &lt;b&gt;заголовка&lt;/b&gt;</title>
<modtime>20250101T120000</modtime>
<passages><passage>Первый фрагмент.</passage><passage>Второй.</passage></passages></doc>
<doc><url>not-a-url</url><title>x</title></doc>
</group></grouping></results></response></yandexsearch>"""
_y = parse_yandex_xml(YANDEX_XML)
eq("yandex: 只保留合法 URL", len(_y), 1)
eq("yandex: 实体解码", _y[0]["url"], "https://example.ru/a?x=1&y=2")
eq("yandex: 标题去标签", _y[0]["title"], "Пример заголовка")
eq("yandex: 日期 + 片段", _y[0]["snippet"], "2025-01-01 · Первый фрагмент. Второй.")
throws("yandex: 无 doc 抛错", lambda: parse_yandex_xml("<empty/>"))
eq("yandex: ru 市场", yandex_search_type("ru"), "SEARCH_TYPE_RU")
eq("yandex: tr 市场", yandex_search_type("tr"), "SEARCH_TYPE_TR")
eq("yandex: 无 lang 走国际", yandex_search_type(""), "SEARCH_TYPE_COM")
eq("yandex: 未知 lang 走国际", yandex_search_type("zh"), "SEARCH_TYPE_COM")
_w1 = {"days": 1}
_w5 = {"days": 5}
_w20 = {"days": 20}
_w40 = {"days": 40}
eq("yandex: 1 天", yandex_period(_w1), "PERIOD_DAY")
eq("yandex: 5 天进位到两周", yandex_period(_w5), "PERIOD_2_WEEKS")
eq("yandex: 20 天", yandex_period(_w20), "PERIOD_MONTH")
eq("yandex: 40 天无桶", yandex_period(_w40), "")


def mcp_wrap(obj):
    """Zhihu answers with JSON inside the MCP text block."""
    return {"result": {"content": [{"type": "text", "text": json.dumps(obj)}]}}


_zhihu_item = {"title": "如何学 Rust", "url": "https://www.zhihu.com/question/1",
               "summary": "先读官方书", "author_name": "张三", "edit_time": 1735689600}
_zhihu_ok = {"code": 0, "data": {"items": [_zhihu_item]}}
_z = zhihu_to_results(mcp_wrap(_zhihu_ok))
eq("zhihu: 一行", len(_z), 1)
eq("zhihu: 日期 + 作者 + 摘要", _z[0]["snippet"], "2025-01-01 · 张三 · 先读官方书")
_zhihu_bad = {"code": 40001, "message": "bad key"}
throws("zhihu: code!=0 抛错", lambda: zhihu_to_results(mcp_wrap(_zhihu_bad)))
_zhihu_raw = {"result": {"content": [{"text": "oops"}]}}
throws("zhihu: 非 JSON 抛错", lambda: zhihu_to_results(_zhihu_raw))
_w_after = {"after": "2025-01-01"}
eq("zhihu: 原生时间过滤", zhihu_filter(_w_after), "publish_time>=1735689600")
eq("zhihu: 无窗口不过滤", zhihu_filter(None), "")

# Anthropic returns hits twice: as search-result blocks and as citations.
_claude_blocks = {"content": [
    {"type": "web_search_tool_result", "content": [
        {"type": "web_search_result", "url": "https://a.test/1", "title": "A", "page_age": "2 days"}]},
    {"type": "text", "citations": [
        {"type": "web_search_result_location", "url": "https://a.test/1", "title": "A"},
        {"type": "web_search_result_location", "url": "https://b.test/2", "title": "B"}]},
]}
_c = claude_to_results(_claude_blocks)
eq("claude: 合并两类块并去重", len(_c), 2)
eq("claude: page_age 进片段", _c[0]["snippet"], "2 days")
_claude_empty = {"content": []}
throws("claude: 无结果抛错", lambda: claude_to_results(_claude_empty))
_claude_err = {"error": {"message": "invalid x-api-key"}}
throws("claude: error 字段抛错", lambda: claude_to_results(_claude_err))

_ds = {"url": "https://x.test", "title": "T", "summary": "S1", "snippet": "S2",
       "date": "2025-02-03", "site_name": "X"}
eq("deepseek: summary 与 snippet 都保留", deepseek_row(_ds)["snippet"], "2025-02-03 · X · S1 · S2")
_no_url = {"title": "T"}
eq("deepseek: 无 url 丢弃", deepseek_row(_no_url), None)


# ── summary ──
print(f"\n{passed} passed, {failed} failed")
sys.exit(1 if failed else 0)
