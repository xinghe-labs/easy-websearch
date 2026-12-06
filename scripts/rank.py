"""Ranking and result hygiene: RRF fusion, junk and off-topic filters.

Mirrors scripts/rank.mjs.
"""
import re
import urllib.parse

import fuse as fusion
import safe_text

RRF_K = 60


def normalize_url(u):
    """Canonical dedupe key — see fuse.normalize_url (tracking params, fragment).

    The old prefix regex swallowed real parameters ("reference" matched "ref",
    "scenario" matched "scene"), so two genuinely different pages could collide.
    """
    return fusion.normalize_url(u)


def _sanitize_results(results):
    """One place where every engine's output is made safe to print.

    Engines truncate with `text[:400]`, which can split a surrogate pair (or
    leave a lone surrogate from a JSON escape) and hand the caller a string it
    cannot encode. Sanitising centrally covers all ~70 engines at once.
    """
    out = []
    for r in results or []:
        url = (r or {}).get("url") or ""
        if not url:
            continue
        out.append({
            "title": safe_text.truncate_text((r.get("title") or url), 300),
            "url": url,
            "snippet": safe_text.truncate_text(r.get("snippet") or "", 400),
        })
    return out


# Interrogatives carry no topical signal — a SERP that only matches "如何" is
# still answering a different question.
CJK_STOP_BIGRAMS = frozenset({
    "如何", "什么", "怎么", "怎样", "哪些", "哪个", "可以", "是否", "为什", "么样",
    "我们", "你们", "他们", "这个", "那个", "一个", "有没", "没有", "需要",
})


def _cjk_bigrams(s):
    out = set()
    for seg in re.sub(r"[^\u4e00-\u9fa5]+", " ", s or "").split(" "):
        for i in range(len(seg) - 1):
            out.add(seg[i:i + 2])
    return out


# Scraped SERP engines are where bot junk comes from: under load bing answers a
# Chinese query with Korean forum spam, adult listings or a bare site name. The
# content engines (examcp/parallelmcp/degoog) are semantically matched and are
# never touched by this rule.
SCRAPED_SERP = frozenset({"ddg", "bing", "baidu", "sogouweb", "so360"})


def _is_off_topic_scraped_hit(r, query):
    """Validated on a hand-checked corpus (5 queries / 50 results): 8 junk
    dropped, 0 legitimate hits lost."""
    if not all(e in SCRAPED_SERP for e in r["engines"]):
        return False
    title = r.get("title") or ""
    snippet = r.get("snippet") or ""
    url = str(r.get("url") or "").lower()
    text = f"{title} {snippet}"
    # Script mismatch applies to BOTH English and Chinese queries: e.g. Bing
    # answering "Tokio async runtime" with Japanese boyband ja.wikipedia.org/wiki/TOKIO
    # even though "tokio" appears verbatim in the title.
    if not re.search(r"[\u3040-\u30ff]", query) and (
            re.search(r"[\u3040-\u30ff]", text) or re.match(r"^https?://ja\.wikipedia\.org/", url)):
        return True
    if not re.search(r"[\uac00-\ud7af]", query) and (
            re.search(r"[\uac00-\ud7af]", text) or re.match(r"^https?://ko\.wikipedia\.org/", url)):
        return True
    lower = title.lower()
    latin = re.findall(r"[a-z][a-z0-9+#.-]{2,}", query.lower())
    if latin and any(w in lower for w in latin):
        return False
    if not re.search(r"[\u4e00-\u9fa5]", query):
        return False
    # Latin-only title with no query term ("Web of Science").
    if not re.search(r"[\u4e00-\u9fa5]", title):
        return True
    # Chinese title that shares no 2-char run with the query.
    qb = [b for b in _cjk_bigrams(query) if b not in CJK_STOP_BIGRAMS]
    return bool(qb) and not any(b in _cjk_bigrams(title) for b in qb)


def _looks_like_junk(results, query):
    """Bing bot-junk guard: under automation pressure Bing serves HTTP 200
    pages of unrelated results (observed: "webgpu" → Google homepage / Baidu
    baike) instead of a clean failure. Detect the classic junk shapes and
    fail soft — the cooldown + other engines take over."""
    if len(results) < 2:
        return False

    def host_of(r):
        try:
            host = urllib.parse.urlsplit(r["url"]).hostname or r["url"]
            return host.removeprefix("www.")
        except ValueError:
            return r["url"]

    def path_of(r):
        try:
            return urllib.parse.urlsplit(r["url"]).path
        except ValueError:
            return None

    # 1) every result on the same domain is a bot page, not an SERP
    if len(results) >= 3 and len({host_of(r) for r in results}) == 1:
        return True
    # 2) real SERPs deep-link; a page of bare homepages is a bot page
    root_count = sum(1 for r in results if path_of(r) in ("", "/"))
    if len(results) >= 2 and root_count >= -(-len(results) * 4 // 5):
        return True
    # 3) latin-script queries: no query word appears in any title/url
    words = re.findall(r"[a-z][a-z0-9+#.-]{2,}", query.lower())
    if words:
        any_hit = any(
            any(w in f"{r['title']} {r['url']} {r.get('snippet', '')}".lower() for w in words)
            for r in results
        )
        if not any_hit:
            return True
    # 4) CJK queries: under the same pressure bing degrades a multi-word query
    # to its first character and serves a plausible SERP for that
    # ("大模型 论文 综述" -> ten dictionary entries for 大). If no title shares
    # a 2-char run with the query and no latin query word appears, the whole
    # SERP answers something else.
    if re.search(r"[\u4e00-\u9fa5]", query):
        qb = [b for b in _cjk_bigrams(query) if b not in CJK_STOP_BIGRAMS]
        if qb:
            latin = re.findall(r"[a-z][a-z0-9+#.-]{2,}", query.lower())

            def title_matches(r):
                t = r.get("title") or ""
                if any(w in t.lower() for w in latin):
                    return True
                tb = _cjk_bigrams(t)
                return any(b in tb for b in qb)

            if not any(title_matches(r) for r in results):
                return True
    return False


# ---------------------------------------------------------------- fusion ----
def fuse(engine_results):
    """Reciprocal Rank Fusion — see fuse.fuse_results (shared with research)."""
    return fusion.fuse_results(engine_results, rrf_k=RRF_K)
