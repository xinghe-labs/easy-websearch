"""fuse — URL normalisation, RRF fusion, near-duplicate collapse, domain
diversity and confidence scoring.

Zero dependencies, Python >= 3.9. Mirrors scripts/fuse.mjs.

Extracted from search.py so the CLI, the MCP server and the research collector
rank results the same way. Every consumer had its own copy of "merge by URL,
sort by score" before.
"""
import re
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

from identifiers import arxiv_identifier, doi_identifier, without_arxiv_version

# Tracking parameters that never change the document. Dropping them is what
# lets two URLs for the same article fuse into one hit. Matching is by exact
# name (plus explicit prefixes) because the old prefix regex swallowed real
# parameters: "reference" matched "ref", "scenario" matched "scene".
TRACKING_EXACT = frozenset({
    "ref", "ref_src", "referrer", "fbclid", "gclid", "gclsrc", "dclid", "msclkid",
    "yclid", "mc_cid", "mc_eid", "igshid", "igsh", "mkt_tok", "_hsenc", "_hsmi",
    "hsctatracking", "trk", "trkcampaign", "sc_cid", "sr_share", "spm", "scm",
    "scene", "isappinstalled", "clicktime", "enterid", "share_token",
    "share_source", "from_source", "ops_request_misc", "request_id", "biz_id",
    "utm", "wt_mc", "vero_id", "vero_conv", "wickedid", "oly_enc_id", "oly_anon_id",
    "cmpid", "campaign", "campaign_id", "adgroupid", "ad_id", "sourceid",
    "wt.zn", "trk_contact", "trk_msg", "trk_module", "trk_sid",
})
TRACKING_PREFIX = re.compile(r"^(utm_|trk_|hsa_|pk_|mtm_|matomo_|piwik_|ga_|_ga$|__hs|ns_)", re.I)


def is_tracking_param(name):
    """True when a query parameter only carries campaign/share noise."""
    k = str(name).lower()
    return k in TRACKING_EXACT or bool(TRACKING_PREFIX.match(k))


def canonical_identifier_url(u):
    """Collapse the many spellings of one scholarly identifier onto its
    canonical landing page, or return None when the URL is not a resolver.

    arXiv links arrive as /abs, /pdf, /html and /format, with or without a
    version suffix; a paper cited by two engines would otherwise count as two
    sources.
    """
    try:
        parts = urlsplit(u)
    except ValueError:
        return None
    if parts.username or parts.password:
        return None
    doi = doi_identifier(u)
    if doi:
        return f"https://doi.org/{doi}"
    arxiv = arxiv_identifier(u)
    if arxiv:
        return f"https://arxiv.org/abs/{without_arxiv_version(arxiv)}"
    return None


def normalize_url(u):
    """Canonical dedupe key: no tracking params, no fragment, no trailing slash.

    Query order is preserved on purpose: the result is also the URL a user
    clicks, and reordering parameters rewrites citations for no dedupe gain.
    """
    canonical = canonical_identifier_url(u)
    if canonical:
        return canonical
    try:
        parts = urlsplit(u)
        query = [(k, v) for k, v in parse_qsl(parts.query, keep_blank_values=True)
                 if not is_tracking_param(k)]
        netloc = parts.netloc.lower()
        return urlunsplit((parts.scheme, netloc, parts.path, urlencode(query), "")).rstrip("/")
    except ValueError:
        return u


# Common two-part public suffixes (co.uk / com.cn / co.jp …). Not the full
# public suffix list — just the ones public search actually trips over; an
# unknown suffix degrades to "last two labels".
_MULTI_PART_SUFFIXES = frozenset((
    "com.cn", "net.cn", "org.cn", "gov.cn", "edu.cn", "ac.cn",
    "com.hk", "org.hk", "net.hk", "edu.hk", "gov.hk",
    "com.tw", "org.tw", "net.tw", "edu.tw", "gov.tw",
    "co.jp", "or.jp", "ne.jp", "ac.jp", "go.jp",
    "co.kr", "or.kr", "ne.kr", "go.kr", "re.kr",
    "co.uk", "org.uk", "ac.uk", "gov.uk", "me.uk", "net.uk", "sch.uk",
    "com.au", "net.au", "org.au", "edu.au", "gov.au",
    "co.nz", "net.nz", "org.nz", "govt.nz", "ac.nz",
    "co.za", "org.za", "net.za", "gov.za",
    "co.in", "net.in", "org.in", "gov.in", "ac.in",
    "com.sg", "com.my", "com.ph", "com.pk", "com.vn", "co.th", "co.id",
    "com.br", "com.mx", "com.ar", "com.tr", "com.ua", "com.pl", "com.ru",
    "co.il", "com.sa", "com.eg", "com.ng", "co.ke",
))

_IPV4 = re.compile(r"^\d{1,3}(\.\d{1,3}){3}$")


def domain_of(u):
    """Registrable domain (eTLD+1) for every "same site" judgement.

    Grouping by hostname would count blog.example.com and download.example.com as
    two independent sources — the opposite of what a diversity check wants. IPs,
    localhost and single-label hosts come back as-is.
    """
    try:
        host = (urlsplit(str(u or "")).hostname or "").lower()
    except ValueError:
        return ""
    host = host.rstrip(".")
    if host.startswith("www."):
        host = host[4:]
    if not host or "." not in host or ":" in host or _IPV4.match(host):
        return host
    parts = host.split(".")
    if len(parts) <= 2:
        return host
    last2 = ".".join(parts[-2:])
    return ".".join(parts[-3:]) if last2 in _MULTI_PART_SUFFIXES else last2


def fuse_results(engine_results, rrf_k=60):
    """Reciprocal Rank Fusion over per-engine lists.

    score sums 1/(k + rank) so a hit confirmed by two engines outranks a
    single-engine hit that only one engine ranked first.
    """
    by_url = {}
    for name, results in engine_results:
        for idx, r in enumerate(results or []):
            if not r or not r.get("url"):
                continue
            key = normalize_url(r["url"])
            item = by_url.get(key)
            if item is None:
                item = by_url[key] = {
                    "title": r.get("title") or "",
                    "url": r["url"],
                    "snippet": r.get("snippet") or "",
                    "score": 0.0,
                    "engines": [],
                    "ranks": [],
                }
            # Prefer the already-clean URL for display/citation when one arrives.
            if item["url"] != key and r["url"] == key:
                item["url"] = r["url"]
            item["score"] += 1 / (rrf_k + idx + 1)
            if name not in item["engines"]:
                item["engines"].append(name)
                item["engines"].sort()
            item["ranks"].append(idx + 1)
            if len(item["snippet"]) < len(r.get("snippet") or ""):
                item["snippet"] = r["snippet"]
            if len(item["title"]) < len(r.get("title") or ""):
                item["title"] = r["title"]
    return sorted(by_url.values(), key=lambda x: -x["score"])


# ------------------------------------- near-duplicate collapse ----
# RRF only merges identical URLs. The same article republished on a mirror, a
# syndication partner and a content farm stays three separate hits and eats
# three slots. MinHash over title+snippet shingles catches those without a
# quadratic string comparison.

_SEEDS = (0x9E3779B1, 0x85EBCA6B, 0xC2B2AE35, 0x27D4EB2F, 0x165667B1, 0xD3A2646C,
          0xFD7046C5, 0xB55A4F09, 0x9E3779B9, 0x7F4A7C15, 0x94D049BB, 0x2545F491,
          0x369DEA0F, 0x1B873593, 0xCC9E2D51, 0x0B5A1B3F)
_MASK = 0xFFFFFFFF
_TOKEN_SPLIT = re.compile(r"[\x00-\x2f\x3a-\x40\x5b-\x60\x7b-\x7f]+")
_CJK = re.compile(r"[\u3400-\u9fff]")


def _fnv1a32(text, seed=0):
    h = (0x811C9DC5 ^ seed) & _MASK
    for ch in text:
        h ^= ord(ch) & 0xFFFF
        h = (h * 0x01000193) & _MASK
    return h & _MASK


def _tokens(text):
    out = []
    for word in _TOKEN_SPLIT.sub(" ", str(text or "").lower()).split():
        if len(word) <= 1:
            continue
        if not _CJK.search(word) or len(word) <= 2:
            out.append(word)
            continue
        # CJK has no spaces: split runs into bigrams so two Chinese headlines
        # that share most characters are actually comparable.
        out.extend(word[i:i + 2] for i in range(len(word) - 1))
    return out


def minhash_signature(text, shingle_size=3):
    """MinHash signature (16 hashes) of 3-shingles over title + snippet."""
    toks = _tokens(text)
    if not toks:
        return [0] * len(_SEEDS)
    if len(toks) < shingle_size:
        shingles = toks
    else:
        shingles = [" ".join(toks[i:i + shingle_size])
                    for i in range(len(toks) - shingle_size + 1)]
    sig = [0xFFFFFFFF] * len(_SEEDS)
    for sh in shingles:
        for i, seed in enumerate(_SEEDS):
            h = _fnv1a32(sh, seed)
            if h < sig[i]:
                sig[i] = h
    return sig


def signature_similarity(a, b):
    """Estimated Jaccard similarity from two MinHash signatures (0..1)."""
    if not a or not b or len(a) != len(b):
        return 0.0
    # Indexed loop rather than zip(strict=...): strict= is 3.10+, and this
    # package still supports 3.9 (see removeprefix usage in search.py).
    same = sum(1 for i in range(len(a)) if a[i] == b[i])
    return same / len(a)


def dedupe_near_duplicates(items, threshold=0.8, max_compare=200):
    """Drop near-duplicate hits, keeping the higher-ranked one.

    Input must be sorted by score. Hits on the same domain are left alone (a
    site's own section pages are usually genuinely different); syndicated
    copies on different domains are the interesting case.
    """
    kept = []
    for idx, item in enumerate(items):
        sig = minhash_signature(f"{item.get('title') or ''} {item.get('snippet') or ''}")
        domain = domain_of(item.get("url"))
        dup_of = None
        for k in kept:
            if k["_domain"] != domain and signature_similarity(sig, k["_sig"]) >= threshold:
                dup_of = k
                break
        if dup_of is not None:
            dup_of.setdefault("duplicates", []).append(item.get("url"))
            continue
        kept.append({**item, "_sig": sig, "_domain": domain})
        if len(kept) >= max_compare:
            # Beyond the compare budget keep everything else as-is (score order
            # is already meaningful; a false merge is worse than a missed one).
            kept.extend(items[idx + 1:])
            break
    return [{k: v for k, v in item.items() if k not in ("_sig", "_domain")} for item in kept]


def diversify_by_domain(items, max_per_domain=3):
    """Keep the ranking honest when one site wins on volume.

    Group in first-seen order, then emit round-robin: the best hit of every
    domain keeps the position fusion gave it, while the 2nd/3rd hits from one
    site stop forming a block. Nothing is dropped — anything past the cap moves
    to the end, so `-n 10` still returns ten hits when ten exist.
    """
    if not max_per_domain or max_per_domain <= 0:
        return items
    groups = {}
    for it in items:
        groups.setdefault(domain_of(it.get("url")), []).append(it)
    # An empty candidate set (every engine failed, or a filter removed all hits)
    # is a normal outcome, not an error — max() over zero groups would raise.
    if not groups:
        return []
    head, overflow = [], []
    deepest = max(len(g) for g in groups.values())
    for round_no in range(deepest):
        for group in groups.values():
            if round_no >= len(group):
                continue
            (head if round_no < max_per_domain else overflow).append(group[round_no])
    return head + overflow


# Content farms and UGC aggregators: worth a second look, not a blocker.
_AGGREGATOR_DOMAIN = re.compile(
    r"(^|\.)(zhihu|sohu|sina|163|qq|toutiao|baijiahao|csdn|jianshu|medium|substack"
    r"|reddit|quora|stackexchange)\.",
    re.I,
)


def _domain_spread(results):
    """Domain concentration + aggregator share, in one pass over the hits."""
    domains = {}
    for r in results:
        d = domain_of(r.get("url"))
        domains[d] = domains.get(d, 0) + 1
    top_domain, top_count = max(domains.items(), key=lambda kv: kv[1])
    aggregator = any(_AGGREGATOR_DOMAIN.search(d) for d in domains)
    return top_domain, top_count / len(results), aggregator


def assess_confidence(statuses=None, results=None):
    """How much should the caller trust this result set?

    Cheap, explainable rules — the agent decides what to do with it, the search
    tool never hides results.
    """
    statuses = statuses or []
    results = results or []
    ok_engines = [s for s in statuses if s.get("ok")]
    failed = [s for s in statuses if not s.get("ok")]
    notes = []
    if not results:
        notes.append("no hits from any answering engine" if ok_engines else "no engine answered")
        return {"level": "low", "score": 0.0, "notes": notes}

    top_domain, top_share, aggregator = _domain_spread(results)
    confirmed = sum(1 for r in results if len(r.get("engines") or []) >= 2)
    confirmed_ratio = confirmed / len(results)

    score = 0.0
    score += min(len(ok_engines), 4) / 4 * 0.4
    score += min(len(results), 8) / 8 * 0.2
    score += confirmed_ratio * 0.25
    score += (1 - min(top_share, 1)) * 0.15
    if len(ok_engines) <= 1:
        score *= 0.5
        notes.append(f"only {len(ok_engines)} engine answered — no cross-engine confirmation")
    if top_share >= 0.6:
        notes.append(f"{round(top_share * 100)}% of hits come from {top_domain}")
    if aggregator:
        notes.append("includes aggregator/UGC content — worth a second look")
        score *= 0.9
    if len(failed) >= 2:
        kinds = ", ".join(sorted({f.get("kind") or "error" for f in failed}))
        notes.append(f"{len(failed)} engines failed ({kinds})")
    if len(results) < 3:
        notes.append("fewer than 3 hits — treat as a lead, not a conclusion")
    if confirmed_ratio >= 0.5:
        notes.append(f"{confirmed}/{len(results)} hits confirmed by 2+ engines")

    level = "high" if score >= 0.6 else ("low" if score < 0.35 else "fair")
    return {"level": level, "score": round(score, 2), "notes": notes}


def assess_evidence_quality(evidence=None, cross_hits=None, fetch_stats=None):
    """Evidence quality gate for the research collector.

    Answers "is this pack strong enough to write a cited answer from?" before
    the agent burns tokens reading excerpts.
    """
    evidence = evidence or []
    cross_hits = cross_hits or []
    fetch_stats = fetch_stats or {}
    urls, domains = set(), set()
    fetched_urls, dated_urls = set(), set()
    hits = 0
    for group in evidence:
        for r in group.get("results") or []:
            if not r or not r.get("url"):
                continue
            hits += 1
            norm = normalize_url(r["url"])
            urls.add(norm)
            d = domain_of(r["url"])
            if d:
                domains.add(d)
            if r.get("fetched"):
                fetched_urls.add(norm)
            if r.get("date"):
                dated_urls.add(norm)
    sources, domain_count = len(urls), len(domains)
    fetched, dated = len(fetched_urls), len(dated_urls)
    fetch_failures = fetch_stats.get("failures") or 0
    notes = []

    if sources < 3:
        level = "insufficient"
    elif fetched == 0 or domain_count < 2:
        level = "weak"
    elif sources >= 6 and domain_count >= 3 and fetched >= 3:
        level = "strong"
    else:
        level = "fair"

    if sources < 3:
        notes.append(f"only {sources} distinct sources")
    if domain_count < 2:
        notes.append(f"all hits from {domain_count} domain(s) — no independent confirmation")
    if fetched == 0:
        notes.append("no page content fetched — titles and snippets only")
    if fetch_failures:
        notes.append(f"{fetch_failures} page fetches failed")
    if cross_hits:
        notes.append(f"{len(cross_hits)} URLs confirmed by 2+ engines")
    else:
        notes.append("no cross-engine agreement on any URL")
    # Freshness is a separate axis from coverage: a pack can be strong on sources
    # and still say nothing about how old they are.
    if fetched > 0 and dated == 0:
        notes.append("no fetched page carries a publish date — freshness unverified")
    elif dated > 0:
        notes.append(f"{dated} of {fetched or dated} fetched pages carry a date")

    score = min(1.0, (min(sources, 8) / 8) * 0.4 + (min(domain_count, 4) / 4) * 0.3
                + (min(fetched, 4) / 4) * 0.3)
    return {
        "level": level,
        "score": round(score, 2),
        "sources": sources,
        "domains": domain_count,
        "hits": hits,
        "fetched": fetched,
        "dated": dated,
        "fetch_failures": fetch_failures,
        "notes": notes,
    }
