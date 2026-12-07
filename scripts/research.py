#!/usr/bin/env python3
"""easy-websearch research — multi-round evidence collector.

Zero dependencies (stdlib only). Python >= 3.9. Mirrors scripts/research.mjs.

Collects structured evidence (NOT a summary — the agent writes the answer):
  1. Decomposes the question into sub-queries (agent-provided or rule-based)
  2. Runs parallel searches across the engine pool (intent-routed, like search)
  3. Fetches top pages per sub-query through the same extraction chain as
     `fetch` (direct → keyless readers → firecrawl → jina), with a page cache
  4. Compiles a cross-hit annotated evidence pack with a quality verdict

Usage:
  python3 scripts/research.py "question" [options]
"""
import argparse
import concurrent.futures
import json
import os
import re
import sys
import urllib.parse

# Resolved relative to this file: the script's own directory is sys.path[0] when
# run as `python3 scripts/research.py`, and tests prepend scripts/ themselves.
import cache as page_cache
import cli as search_cli
import cooldown as cd
import fuse
import page
import safe_text
import time_range as tr
from cooldown import classify_failure
from search import (ENGINES, _is_off_topic_scraped_hit, _load_cooldowns,
                    apply_key_aliases, available_engines, build_key_pools,
                    build_query, engine_benched, resolve_engine_name, route_auto,
                    set_force_direct)


# ─────────────────────────────── pure helpers (import-safe) ──
def site_host_of(url: str) -> str:
    """Domain of a result URL the way `search` measures it: lowercase host, no
    `www.`, "" for anything unparseable."""
    try:
        return (urllib.parse.urlsplit(url).hostname or "").removeprefix("www.").lower()
    except ValueError:
        return ""


def site_norm(domain: str) -> str:
    """A `--site` argument reduced to a bare domain: no scheme, no www., no path."""
    d = str(domain or "").lower()
    d = d.removeprefix("http://").removeprefix("https://").removeprefix("www.")
    return d.split("/")[0]


def filter_by_site(results, sites, exclude_sites):
    """Enforce --site / --exclude-site on already-fused results.

    Same semantics as `search.py`: a site matches itself and every sub-domain
    (``h == d or h.endswith("." + d)``), because handing ``site:`` to the engines
    is advisory — vertical engines ignore it and bing does not always honour it.
    """
    wanted = [d for d in (site_norm(s) for s in (sites or [])) if d]
    excluded = [d for d in (site_norm(s) for s in (exclude_sites or [])) if d]
    if not wanted and not excluded:
        return list(results or [])

    def _in(host, d):
        return host == d or host.endswith("." + d)

    out = []
    for r in results or []:
        h = site_host_of(r.get("url") or "")
        if wanted and not any(_in(h, d) for d in wanted):
            continue
        if any(_in(h, d) for d in excluded):
            continue
        out.append(r)
    return out


def attach_fetch_results(search_results, fetch_results):
    """Attach fetch results to search results by normalised URL.

    A clean URL and its tracking-parameter variant resolve to the same fetched
    page. Mutates the result rows in place and returns the estimated token cost
    of the excerpts it attached (the caller adds it to its budget).
    """
    fetch_by_url = {fuse.normalize_url(f["url"]): f for f in (fetch_results or []) if f}
    tokens = 0
    for sr in search_results or []:
        for r in (sr or {}).get("results", []) or []:
            f = fetch_by_url.get(fuse.normalize_url(r["url"]))
            if f and f.get("ok"):
                r["fetched"] = True
                # Fence page text: it is attacker-controlled data, and a reader
                # must be able to tell where the tool's words end and the page's
                # begin. The body was pre-cleaned before truncation, so skip the
                # second pass: it would erase smart_truncate's real count.
                r["content_excerpt"] = safe_text.fence_untrusted(
                    f["excerpt"], source=r["url"], sanitize=False)
                if f.get("via"):
                    r["fetch_via"] = f["via"]
                if f.get("cached"):
                    r["from_cache"] = True
                if f.get("date"):
                    r["date"] = f["date"]
                    r["date_kind"] = f.get("date_kind")
                tokens += safe_text.estimate_tokens(r["content_excerpt"])
            # A failed page fetch must be visible: the agent is told to read
            # content_excerpt, and its absence would otherwise look like "this
            # page had nothing".
            elif f:
                r["fetch_error"] = f.get("reason") or "fetch failed"
    return tokens


def compute_cross_hits(evidence):
    """Cross-hit analysis over a finished evidence pack.

    Agreement is counted per *engine*, not per sub-query: one engine returning a
    URL in three sub-queries is still one confirmation. Ties break on sub-query
    appearances, then URL. UTF-16-BE byte order matches JS string comparison.
    """
    hits = {}
    for sr in evidence or []:
        for r in (sr or {}).get("results", []) or []:
            hit = hits.setdefault(fuse.normalize_url(r["url"]),
                                  {"engines": set(), "count": 0})
            hit["count"] += 1
            hit["engines"].update(r.get("engines") or ())
    rows = [
        {"url": u, "engines": sorted(h["engines"]), "count": len(h["engines"]),
         "seen": h["count"]}
        for u, h in hits.items() if len(h["engines"]) >= 2
    ]
    rows.sort(key=lambda x: (-x["count"], -x["seen"], x["url"].encode("utf-16-be")))
    return [{"url": r["url"], "engines": r["engines"], "count": r["count"]}
            for r in rows[:15]]


def compute_coverage(evidence):
    """Per-engine hit contributions across the collected evidence (not calls)."""
    coverage = {}
    for sr in evidence or []:
        for r in (sr or {}).get("results", []) or []:
            for e in r.get("engines") or ():
                coverage[e] = coverage.get(e, 0) + 1
    return coverage


def engine_statuses_from_evidence(evidence):
    """Per-engine statuses for `assess_confidence`, aggregated across sub-queries.

    Passing one entry per sub-query made `max_searches=1` claim "only 1 engine
    answered" even when four engines corroborated the hits.
    """
    seen = []
    seen_set = set()
    for sr in evidence or []:
        for name in (sr or {}).get("engines") or ():
            if name not in seen_set:
                seen_set.add(name)
                seen.append(name)
        for r in (sr or {}).get("results", []) or []:
            for name in r.get("engines") or ():
                if name not in seen_set:
                    seen_set.add(name)
                    seen.append(name)
    return [{"name": name, "ok": True} for name in seen]


# ─────────────────────────────── sub-query generation ──
def _default_sub_queries(q):
    subs = [q]
    cjk = bool(re.search(r"[\u4e00-\u9fa5]", q))
    ascii_runs = re.findall(r"[A-Za-z][A-Za-z0-9+#./ _-]{2,}", q)
    if ascii_runs and not re.match(r"^[a-zA-Z0-9\s]+$", q.strip()):
        en = " ".join(s.strip() for s in ascii_runs if len(s.strip()) >= 3)
        if en:
            subs.append(en)
    if cjk:
        if not re.search(r"什么|如何|怎么|为什么", q):
            subs.append(q + " 是什么")
        if not re.search(r"教程|入门|使用", q):
            subs.append(q + " 教程")
    else:
        if not re.search(r"tutorial|how to|guide", q.lower()):
            subs.append(q + " tutorial")
        if not re.search(r"best|comparison|review", q.lower()):
            subs.append(q + " best practices")
    return subs[:6]


def _apply_key_aliases():
    """Copy key aliases onto their canonical names before anything reads a key."""
    apply_key_aliases()


def _engine_env():
    """Env view handed to engines (they read ``ctx["env"]``, never os.environ)."""
    return dict(os.environ)


def _install_key_pools(env):
    """Resolve multi-key pools and leave their first usable key in the env.

    An engine sends the variable verbatim as a header, so a comma list
    ("k1,k2") would go upstream as one bogus token. A key that is already
    cooling down is skipped for the next configured one.
    """
    pools = build_key_pools(env)
    pool = cd.KeyPool(state=_load_cooldowns().get("__keys") or {})
    for key_env, keys in pools.items():
        fresh = next((k for k in keys if not pool.is_cooling(k)), None)
        if fresh:
            env[key_env] = fresh
    return pools


def _resolve_engine_list(raw):
    """--engine names resolved through the same alias table `search` uses."""
    resolved, unknown = [], []
    for name in [s.strip() for s in str(raw or "").split(",") if s.strip()]:
        hit = resolve_engine_name(name)
        if hit:
            if hit not in resolved:
                resolved.append(hit)
        else:
            unknown.append(name)
    return resolved, unknown


def build_parser():
    p = argparse.ArgumentParser(description="easy-websearch research: multi-round evidence collector")
    p.add_argument("question", nargs="+")
    p.add_argument("--queries", default="", help="explicit sub-queries (comma-separated)")
    p.add_argument("--depth", type=int, default=2, help="pages to fetch per sub-query")
    p.add_argument("--lang", default="", help="language boost")
    p.add_argument("--since", default="",
                   help="time window for the searches: day|week|month|year, 12h|3d|2mo|1y, or 2026-01-01")
    p.add_argument("--engine", default="",
                   help="comma-separated engine list (overrides the default pool)")
    p.add_argument("--site", action=search_cli._CommaAppendAction, default=[],
                   help="restrict to a domain (comma-separated or repeatable)")
    p.add_argument("--exclude-site", dest="exclude_site", action=search_cli._CommaAppendAction,
                   default=[], help="drop a domain (comma-separated or repeatable)")
    p.add_argument("--max-searches", type=int, default=8)
    p.add_argument("--max-fetches", type=int, default=12)
    p.add_argument("--timeout", type=int, default=8)
    p.add_argument("--excerpt-chars", type=int, default=2000)
    p.add_argument("--no-cache", action="store_true", help="ignore the page cache")
    p.add_argument("--json", action="store_true")
    p.add_argument("--direct", action="store_true", help="bypass proxy for all requests")
    return p


def main(argv=None):
    safe_text.ensure_utf8_stdio()
    p = build_parser()
    args = p.parse_args(argv)

    # Same startup contract as `search`: env aliases first, then key pools, so
    # availability checks and the engines agree about what is configured.
    _apply_key_aliases()
    env = _engine_env()
    _install_key_pools(env)

    explicit_engines = None
    if args.engine:
        resolved, unknown = _resolve_engine_list(args.engine)
        if unknown:
            for raw in unknown:
                print(f"Unknown engine: {raw}", file=sys.stderr)
            print("Run with --help for the full engine list, or --engine to pick from it.",
                  file=sys.stderr)
            sys.exit(2)
        explicit_engines = resolved

    # One window object for every sub-search: research is where "latest" matters
    # most, and the quality gate can only vouch for freshness if the searches
    # were actually filtered.
    time_window = tr.parse_time_range(args.since)

    question = " ".join(args.question).strip().strip("\"'")
    if not question:
        p.print_help()
        sys.exit(2)

    if args.no_cache:
        os.environ["EASY_WEB_SEARCH_NO_CACHE"] = "1"
    if args.direct or os.environ.get("EASY_WEB_SEARCH_DIRECT") == "1":
        set_force_direct(True)

    sub_queries = (
        [s.strip() for s in args.queries.split(",") if s.strip()][:6]
        if args.queries
        else _default_sub_queries(question)
    )
    # --site / --exclude-site ride into every sub-query with build_query's rules;
    # the fused list is filtered again below because engine-side `site:` is only
    # advisory.
    if args.site or args.exclude_site:
        shape = argparse.Namespace(query="", site=args.site, exclude_site=args.exclude_site)
        sub_queries = [
            build_query(argparse.Namespace(query=q, site=shape.site,
                                           exclude_site=shape.exclude_site))
            for q in sub_queries
        ]

    budget = {"searches": 0, "fetches": 0, "fetch_failures": 0, "cache_hits": 0, "tokens": 0}
    evidence = []

    # ─────────────────────────────────────────── searching ──
    def run_search(sub_query):
        if budget["searches"] >= args.max_searches:
            return None
        budget["searches"] += 1
        engine_ctx = {
            "query": sub_query, "n": 5, "days": tr.days_of(time_window),
            "time": time_window, "lang": args.lang,
            "timeout": args.timeout, "engines": "", "json": True,
            "site": list(args.site), "exclude_site": list(args.exclude_site),
            "env": env,
        }
        # Explicit --engine overrides the whole pool, like `search --engine`.
        if explicit_engines is not None:
            pool = [(n, ENGINES[n][0]) for n in explicit_engines if n in ENGINES]
        else:
            pool = available_engines("", env)
            routed = route_auto(sub_query, env)
            names = [n for n, _ in pool]
            for n in routed["engines"]:
                if n not in ENGINES or n in names:
                    continue
                _, key_env, _flags = ENGINES[n]
                if key_env and not env.get(key_env):
                    continue
                # A deep run is expensive; skip engines already benched.
                if engine_benched(n):
                    continue
                pool.append((n, ENGINES[n][0]))
                names.append(n)
            if routed["engines"]:
                # Only vertical engines opt into the extracted ASCII run;
                # rewriting ctx["query"] would drop the Chinese half.
                engine_ctx["intl_query"] = routed["intl_query"]
            pool = [(n, fn) for n, fn in pool if not engine_benched(n)]
        usable = pool
        if not usable:
            return {"subQuery": sub_query, "results": [], "engines_used": []}

        statuses = []
        with concurrent.futures.ThreadPoolExecutor(max_workers=len(usable)) as ex:
            future_to_name = {ex.submit(fn, engine_ctx): name for name, fn in usable}
            for fut in concurrent.futures.as_completed(future_to_name):
                name = future_to_name[fut]
                try:
                    statuses.append({"name": name, "ok": True, "results": fut.result()})
                except Exception as e:  # noqa: BLE001 - one engine must not kill the run
                    statuses.append({"name": name, "ok": False, "results": [],
                                     "error": safe_text.redact_secrets(str(e)),
                                     "kind": classify_failure(e)})

        # RRF fusion — shared with the CLI so a research hit and a search hit
        # rank the same way. Then collapse near-duplicates, stop one site from
        # owning every slot, and drop off-topic scraped junk before the 8-hit
        # cut, exactly like the search main path.
        fused = fuse.fuse_results([(s["name"], s["results"]) for s in statuses if s["ok"]])
        fused = filter_by_site(fused, args.site, args.exclude_site)
        fused = fuse.diversify_by_domain(fuse.dedupe_near_duplicates(fused), max_per_domain=3)
        fused = [r for r in fused if not _is_off_topic_scraped_hit(r, sub_query)][:8]
        fused = [{k: r[k] for k in ("title", "url", "snippet", "score", "engines")} for r in fused]
        return {"subQuery": sub_query, "results": fused,
                "engines_used": [s["name"] for s in statuses]}

    # ─────────────────────────────────────────── fetching ──
    def fetch_page(url):
        if budget["fetches"] >= args.max_fetches:
            return None
        # Cache first: a follow-up question on the same topic re-fetches the same
        # pages, and re-downloading them is slow and rate-limit bait. The key is
        # the normalised URL so a tracking-parameter variant hits the same entry.
        cache_key = f"page:{fuse.normalize_url(url)}"
        cached = page_cache.cache_get(cache_key)
        if cached:
            budget["cache_hits"] += 1
            return {**cached, "cached": True}
        budget["fetches"] += 1
        try:
            # Same chain as `fetch` (direct → keyless readers → firecrawl → jina).
            # A bare direct fetch here meant an evidence pack routinely reported
            # "0 pages fetched" for sites that block datacenter IPs.
            # Fetch a wider slice than excerpt_chars so smart_truncate actually
            # sees the full article and can pick query-relevant middle blocks.
            fetch_cap = max(args.excerpt_chars * 5, 20000)
            got = page.fetch_readable(url, timeout=max(args.timeout * 1.5, 12),
                                      max_chars=fetch_cap, direct=args.direct)
            if not got.get("ok"):
                return {"url": url, "ok": False,
                        "reason": safe_text.redact_secrets(got.get("error") or "fetch failed")}
            # Keep the head plus the blocks that mention the question, not just
            # the first N chars of a page whose answer is in the middle.
            # Clean the page's own forged framing before truncation:
            # smart_truncate's real marker is ours and must survive the fence.
            excerpt = safe_text.smart_truncate(
                safe_text.strip_forged_markers(got["content"]), args.excerpt_chars, query=question)
            value = {"url": url, "ok": True, "chars": got.get("chars", 0),
                     "via": got.get("via", ""), "excerpt": excerpt}
            # The page's own date is the only freshness evidence in the pack.
            if got.get("date"):
                value["date"] = got["date"]
                value["date_kind"] = got.get("date_kind")
            page_cache.cache_set(cache_key, value)
            return value
        except (RuntimeError, OSError, ValueError) as e:
            # Page fetch errors carry URLs (and sometimes credentials in them).
            return {"url": url, "ok": False, "reason": safe_text.redact_secrets(str(e))}

    # ─────────────────────────────────────────── main loop ──
    with concurrent.futures.ThreadPoolExecutor(max_workers=len(sub_queries)) as ex:
        search_results = [s for s in ex.map(run_search, sub_queries) if s]

    fetch_targets = []
    seen = set()
    for sr in search_results:
        for r in sr.get("results", [])[: args.depth]:
            key = fuse.normalize_url(r["url"])
            if key not in seen:
                seen.add(key)
                fetch_targets.append(r["url"])

    fetch_results = []
    if fetch_targets:
        with concurrent.futures.ThreadPoolExecutor(max_workers=min(len(fetch_targets), 6)) as ex:
            fetch_results = list(ex.map(fetch_page, fetch_targets[: args.max_fetches]))

    # Count failures per fetch attempt (not per attachment: one URL can appear
    # under several sub-queries).
    for f in fetch_results:
        if f and not f.get("ok"):
            budget["fetch_failures"] += 1

    # Attach by normalised URL (a clean URL and its utm variant share a fetch).
    budget["tokens"] += attach_fetch_results(search_results, fetch_results)
    evidence = search_results

    # Cross-hit analysis and per-engine coverage.
    cross_hits = compute_cross_hits(evidence)

    quality = fuse.assess_evidence_quality(evidence=evidence, cross_hits=cross_hits,
                                           fetch_stats={"failures": budget["fetch_failures"]})
    confidence = fuse.assess_confidence(
        statuses=engine_statuses_from_evidence(evidence),
        results=[r for e in evidence for r in e.get("results", [])],
    )

    evidence_pack = {
        "question": question,
        "sub_queries": sub_queries,
        "evidence": evidence,
        "cross_hits": cross_hits,
        "budget_used": budget,
        # "Is this pack strong enough to write a cited answer from?" — answered
        # before the agent spends tokens reading excerpts.
        "quality": quality,
        "confidence": confidence,
        "cache_enabled": page_cache.cache_enabled(),
        "coverage": compute_coverage(evidence),
    }
    # Only present when a window was asked for, so the shape stays stable for
    # callers that never use --since.
    if time_window:
        evidence_pack["time_window"] = time_window

    if args.json:
        print(json.dumps(evidence_pack, ensure_ascii=False, indent=2))
    else:
        notes = f" — {'；'.join(quality['notes'])}" if quality["notes"] else ""
        sub_label = (f"{len(evidence)}/{len(sub_queries)}"
                     if len(evidence) < len(sub_queries) else str(len(evidence)))
        print(f"═══ research: {question} ═══")
        print(f"子查询 {sub_label} 个 · 搜索 {budget['searches']} 次 · 抓取 {budget['fetches']} 页 · "
              f"缓存命中 {budget['cache_hits']} · 交叉命中 {len(cross_hits)} 个 URL")
        print(f"证据质量: {quality['level']}（{quality['sources']} 个来源 / {quality['domains']} 个域名 / "
              f"{quality['fetched']} 页正文）{notes}\n")
        for sr in evidence:
            print(f"── {sr['subQuery']} ──")
            all_res = sr.get("results", [])
            shown = all_res[:5]
            for r in shown:
                fetched = " 📄已抓取" if r.get("fetched") else (" ⚠抓取失败" if r.get("fetch_error") else "")
                print(f"  {r['title']}")
                print(f"    {r['url']}  [{', '.join(r.get('engines', []))}]{fetched}")
                if r.get("snippet"):
                    print(f"    {safe_text.truncate_text(r['snippet'], 120)}")
            if len(all_res) > len(shown):
                print(f"  …（其余 {len(all_res) - len(shown)} 条略，加 --json 查看全部）")
        if cross_hits:
            print("\n── 交叉命中（多引擎共同认可）──")
            for c in cross_hits[:5]:
                print(f"  {c['count']}× {c['url']}")
        print(f"\n预算: 搜索 {budget['searches']}/{args.max_searches} · 抓取 {budget['fetches']}/{args.max_fetches}"
              + (f"（失败 {budget['fetch_failures']}）" if budget["fetch_failures"] else "")
              + f" · 正文约 {budget['tokens']} tokens")
        print("下一步: 将本证据包交给 agent 总结（结论需带 URL，冲突来源并列呈现）")


if __name__ == "__main__":
    main()
