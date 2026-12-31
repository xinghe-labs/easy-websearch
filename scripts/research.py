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

# Resolved relative to this file: the script's own directory is sys.path[0] when
# run as `python3 scripts/research.py`, and tests prepend scripts/ themselves.
import cache as page_cache
import cli as search_cli
import fuse
import page
import safe_text
import time_range as tr
from engines.registry import _engine_usable
from state import _update_cooldowns
from fuse import filter_by_site, site_host_of, site_norm  # noqa: F401 - keep these imports available
from search import (ENGINES, _engine_results, _is_off_topic_scraped_hit, _load_cooldowns, _record_key_outcomes,
                    apply_key_aliases, available_engines,
                    build_query, engine_benched, resolve_engine_name, route_auto,
                    set_force_direct)


# ─────────────────────────────── pure helpers (import-safe) ──
def attach_fetch_results(search_results, fetch_results):
    """Attach fetch results by page URL without merging hosts or versions.

    A clean URL and its tracking-parameter variant resolve to the same fetched
    page. Mutates the result rows in place and returns the estimated token cost
    of the excerpts it attached (the caller adds it to its budget).
    """
    fetch_by_url = {fuse.page_url_key(f["url"]): f for f in (fetch_results or []) if f}
    tokens = 0
    for sr in search_results or []:
        for r in (sr or {}).get("results", []) or []:
            f = fetch_by_url.get(fuse.page_url_key(r["url"]))
            if f and f.get("ok"):
                r["fetched"] = True
                # Fence page text: it is attacker-controlled data, and a reader
                # must be able to tell where the tool's words end and the page's
                # begin. The body was pre-cleaned before truncation, so skip the
                # second pass: it would erase smart_truncate's real count.
                final_url = f.get("final_url")
                r["content_excerpt"] = safe_text.fence_untrusted(
                    f["excerpt"], source=final_url or r["url"], sanitize=False)
                if final_url and final_url != r["url"]:
                    r["final_url"] = final_url
                if f.get("via"):
                    r["fetch_via"] = f["via"]
                if f.get("cached"):
                    r["from_cache"] = True
                r.update(page.page_date_fields(f))
                tokens += safe_text.estimate_tokens(r["content_excerpt"])
            # A failed page fetch must be visible: the agent is told to read
            # content_excerpt, and its absence would otherwise look like "this
            # page had nothing".
            elif f:
                r["fetch_error"] = f.get("reason") or "fetch failed"
    return tokens


def evidence_hits(evidence):
    hits = {}
    for sr in evidence or []:
        seen = set()
        for r in (sr or {}).get("results", []) or []:
            url = r["url"]
            source = fuse.evidence_source_url(r)
            key = fuse.page_url_key(source)
            hit = hits.setdefault(key, {"url": url, "source": source, "engines": set(), "seen": 0})
            if url == key:
                hit["url"] = key
                hit["source"] = source
            if key not in seen:
                hit["seen"] += 1
            seen.add(key)
            hit["engines"].update(r.get("engines") or ())
    return [{**hit, "key": key, "engines": sorted(hit["engines"])} for key, hit in hits.items()]


def compute_cross_hits(evidence, hits=None):
    """Count each engine once per URL, then rank by agreement and appearances."""
    if hits is None:
        hits = evidence_hits(evidence)
    rows = [
        {**hit, "count": len(hit["engines"])} for hit in hits if len(hit["engines"]) >= 2
    ]
    rows.sort(key=lambda x: (-x["count"], -x["seen"], x["key"].encode("utf-16-be")))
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
    """Count each engine once, using a successful response if any query got one."""
    by_name = {}
    for sr in evidence or []:
        for status in (sr or {}).get("engine_statuses", []):
            if status.get("skipped"):
                continue
            name = status["name"]
            previous = by_name.get(name)
            if previous is None or (status["ok"] and not previous["ok"]):
                by_name[name] = status
    return list(by_name.values())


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
    p.add_argument("--queries", help="explicit sub-queries (comma-separated)")
    p.add_argument("--depth", type=search_cli.parse_unsigned_integer, default=2, help="pages to fetch per sub-query")
    p.add_argument("--lang", default="", help="language boost")
    p.add_argument("--since", type=search_cli.parse_since_flag,
                   help="time window for the searches: day|week|month|year, 12h|3d|2mo|1y, or 2026-01-01")
    p.add_argument("--engine", default="",
                   help="comma-separated engine list (overrides the default pool)")
    p.add_argument("--site", action=search_cli._CommaAppendAction, default=[],
                   help="restrict to a domain (comma-separated or repeatable)")
    p.add_argument("--exclude-site", dest="exclude_site", action=search_cli._CommaAppendAction,
                   default=[], help="drop a domain (comma-separated or repeatable)")
    p.add_argument("--max-searches", type=search_cli.parse_unsigned_integer, default=8)
    p.add_argument("--max-fetches", type=search_cli.parse_unsigned_integer, default=12)
    search_cli.add_timeout_argument(p)
    p.add_argument("--excerpt-chars", type=search_cli.parse_unsigned_integer, default=2000)
    p.add_argument("--no-cache", action="store_true", help="ignore the page cache")
    p.add_argument("--read-only", action="store_true",
                   help="disable page caching and cooldown/state writes")
    p.add_argument("--json", action="store_true")
    p.add_argument("--direct", action="store_true", help="bypass proxy for all requests")
    return p


def main(argv=None):
    safe_text.ensure_utf8_stdio()
    p = build_parser()
    args = p.parse_args(argv)

    apply_key_aliases()
    env = dict(os.environ)
    key_state = _load_cooldowns().get("__keys")
    key_state = key_state if isinstance(key_state, dict) else {}
    key_outcomes = []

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

    time_window = tr.parse_time_range(args.since)

    question = " ".join(args.question).strip().strip("\"'")
    if not question:
        p.print_help()
        sys.exit(2)

    if args.read_only:
        os.environ["EASY_WEB_SEARCH_READ_ONLY"] = "1"
        os.environ["EASY_WEB_SEARCH_NO_CACHE"] = "1"
    elif args.no_cache:
        os.environ["EASY_WEB_SEARCH_NO_CACHE"] = "1"
    if args.direct or os.environ.get("EASY_WEB_SEARCH_DIRECT") == "1":
        set_force_direct(True)

    planned_queries = (
        _default_sub_queries(question) if args.queries is None
        else [s.strip() for s in args.queries.split(",") if s.strip()]
    )
    if not planned_queries:
        p.error("--queries requires at least one nonempty query.")
    sub_queries = planned_queries[:max(0, args.max_searches)]
    # --site / --exclude-site ride into every sub-query with build_query's rules;
    # the returned URLs are filtered locally because engine-side `site:` is only
    # advisory.
    if args.site or args.exclude_site:
        shape = argparse.Namespace(query="", site=args.site, exclude_site=args.exclude_site)
        sub_queries = [
            build_query(argparse.Namespace(query=q, site=shape.site,
                                           exclude_site=shape.exclude_site))
            for q in sub_queries
        ]

    budget = {"searches": len(sub_queries), "fetches": 0, "fetch_failures": 0, "cache_hits": 0, "tokens": 0}

    # ─────────────────────────────────────────── searching ──
    def run_search(sub_query):
        engine_ctx = {
            "query": sub_query, "n": 5, "days": tr.days_of(time_window),
            "time": time_window, "lang": args.lang,
            "timeout": args.timeout, "timeout_limit": args.timeout_limit, "engines": "", "json": True,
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
                if n not in ENGINES or n in names or not _engine_usable(n, env):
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
        statuses = []
        if pool:
            by_name = {}
            for status, outcomes in _engine_results(pool, engine_ctx, key_state):
                by_name[status["name"]] = status
                key_outcomes.extend(outcomes)
            statuses = [by_name[name] for name, _ in pool]

        fused = fuse.fuse_results(
            [(s["name"], s["results"]) for s in statuses if s["ok"]],
            sites=args.site, exclude_sites=args.exclude_site, url_key=fuse.research_result_url_key,
        )
        fused = fuse.diversify_by_domain(fuse.dedupe_near_duplicates(fused), max_per_domain=3)
        fused = [r for r in fused if not _is_off_topic_scraped_hit(r, sub_query)][:8]
        fused = [{k: r[k] for k in ("title", "url", "snippet", "score", "engines")} for r in fused]
        return {"subQuery": sub_query, "results": fused,
                "engines_used": [s["name"] for s in statuses if not s.get("skipped")],
                "engine_statuses": [{**{k: v for k, v in s.items() if k not in ("results", "completed_at")},
                                     "count": len(s["results"])} for s in statuses]}

    # ─────────────────────────────────────────── fetching ──
    fetch_cap = max(args.excerpt_chars * 5, 20000)
    read_limit_unit = "unicode-code-points"

    def matches_site(url):
        return bool(url and filter_by_site([{"url": url}], args.site, args.exclude_site))

    allow_final_url = matches_site if args.site or args.exclude_site else None

    def can_reuse(value):
        return (isinstance(value, dict) and isinstance(value.get("content"), str)
                and (value.get("via") != "r.jina.ai" or not page.jina_upstream_error(value["content"]))
                and (allow_final_url is None
                     or (value.get("via") == "direct" and allow_final_url(value.get("final_url")))))

    def read_cached_page(key):
        complete = page_cache.cache_get(f"{key}:complete")
        if can_reuse(complete) and complete.get("truncated") is False:
            return complete
        capped = page_cache.cache_get(f"{key}:{read_limit_unit}")
        if (can_reuse(capped) and capped.get("truncated") is True
                and isinstance(capped.get("read_limit"), int) and capped["read_limit"] >= fetch_cap):
            return capped
        return None

    def fetch_page(target):
        url, cache_key = target
        try:
            got = page.fetch_readable(url, timeout=args.timeout_limit, default_timeout=12,
                                      max_chars=fetch_cap, direct=args.direct, allow_final_url=allow_final_url)
            if not got.get("ok"):
                return {"url": url, "ok": False,
                        "reason": safe_text.redact_secrets(got.get("error") or "fetch failed")}
            value = {"content": safe_text.strip_forged_markers(got["content"]),
                     "via": got.get("via", ""), "truncated": got.get("truncated"),
                     "read_limit": fetch_cap, **page.page_date_fields(got)}
            if got.get("final_url"):
                value["final_url"] = got["final_url"]
            scope = read_limit_unit if value["truncated"] else "complete"
            page_cache.cache_set(f"{cache_key}:{scope}", value)
            return {**value, "url": url, "ok": True}
        except (RuntimeError, OSError, ValueError) as e:
            # Page fetch errors carry URLs (and sometimes credentials in them).
            return {"url": url, "ok": False, "reason": safe_text.redact_secrets(str(e))}

    # ─────────────────────────────────────────── main loop ──
    evidence = []
    if sub_queries:
        with concurrent.futures.ThreadPoolExecutor(max_workers=len(sub_queries)) as ex:
            evidence = list(ex.map(run_search, sub_queries))

    if key_outcomes:
        _update_cooldowns(lambda state: _record_key_outcomes(state, key_outcomes))

    fetch_targets = []
    seen = set()
    fetch_depth = args.depth if args.max_fetches > 0 else 0
    for sr in evidence:
        for r in sr["results"][:fetch_depth]:
            key = fuse.page_url_key(r["url"])
            if key not in seen:
                seen.add(key)
                fetch_targets.append(r["url"])

    fetch_results = []
    to_fetch = []
    for url in fetch_targets:
        # Earlier keys could reuse a page read through a proxy with a different request path.
        # Share complete pages. Keep reads capped in different units in separate entries.
        key = f"page:v7:{fuse.page_url_key(url)}"
        cached = read_cached_page(key)
        if cached is not None:
            budget["cache_hits"] += 1
            fetch_results.append({**cached, "url": url, "ok": True, "cached": True})
        elif len(to_fetch) < args.max_fetches:
            to_fetch.append((url, key))

    budget["fetches"] = len(to_fetch)
    if to_fetch:
        with concurrent.futures.ThreadPoolExecutor(max_workers=min(len(to_fetch), 6)) as ex:
            fetch_results.extend(ex.map(fetch_page, to_fetch))

    # Count failures per fetch attempt (not per attachment: one URL can appear
    # under several sub-queries).
    for f in fetch_results:
        if f["ok"]:
            f["excerpt"] = safe_text.smart_truncate(f["content"], args.excerpt_chars, query=question)
        else:
            budget["fetch_failures"] += 1

    # Attach by normalised URL (a clean URL and its utm variant share a fetch).
    budget["tokens"] += attach_fetch_results(evidence, fetch_results)

    # Cross-hit analysis and per-engine coverage.
    hits = evidence_hits(evidence)
    cross_hits = compute_cross_hits(evidence, hits)

    quality = fuse.assess_evidence_quality(evidence=evidence, cross_hits=cross_hits,
                                           fetch_stats={"failures": budget["fetch_failures"]})
    confidence = fuse.assess_confidence(
        statuses=engine_statuses_from_evidence(evidence),
        results=[{"url": hit["source"], "engines": hit["engines"]} for hit in hits],
    )

    evidence_pack = {
        "question": question,
        "sub_queries": sub_queries,
        "evidence": evidence,
        "cross_hits": cross_hits,
        "budget_used": budget,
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
        print(f"═══ research: {question} ═══")
        print(f"子查询 {len(sub_queries)} 个 · 搜索 {budget['searches']} 次 · 抓取 {budget['fetches']} 页 · "
              f"缓存命中 {budget['cache_hits']} · 交叉命中 {len(cross_hits)} 个 URL")
        print(f"检索覆盖: {quality['level']}（{quality['sources']} 个链接 / {quality['domains']} 个域名 / "
              f"{quality['fetched']} 页正文）{notes}\n")
        for sr in evidence:
            print(f"── {sr['subQuery']} ──")
            all_res = sr.get("results", [])
            if not all_res:
                answered = sum(s["ok"] for s in sr["engine_statuses"])
                print(f"  {answered} 个引擎已响应，未保留结果" if answered else "  无引擎成功响应")
            for status in sr["engine_statuses"]:
                if not status["ok"]:
                    print(f"  {status['name']}: {status['error']}")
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
            print("\n── 交叉命中（多个引擎返回同一链接）──")
            for c in cross_hits[:5]:
                print(f"  {c['count']}× {c['url']}")
        print(f"\n预算: 搜索 {budget['searches']}/{args.max_searches} · 抓取 {budget['fetches']}/{args.max_fetches}"
              + (f"（失败 {budget['fetch_failures']}）" if budget["fetch_failures"] else "")
              + f" · 正文约 {budget['tokens']} tokens")
        print("下一步: 将本证据包交给 agent 总结（结论需带 URL，冲突来源并列呈现）")


if __name__ == "__main__":
    main()
