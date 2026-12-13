#!/usr/bin/env python3
"""easy-websearch — multi-engine web search with RRF fusion and graceful degradation.

Zero dependencies (stdlib only). Python >= 3.9.
Honors HTTP(S)_PROXY env vars automatically via urllib.

Usage:
  python3 search.py "query" [-n 10] [--days 7] [--since 7d|2026-01-01]
       [--site example.com] [--exclude-site foo.com] [--lang zh]
       [--engine ddg,bing] [--timeout 8] [--json]

Engines: run --help — the list and its tiers come from engines/catalog.json.

Reliability-first: each engine runs independently with its own timeout;
failures never abort the run. Output reports per-engine status.

Layout, mirroring the Node twin (scripts/*.mjs):
  cli.py        argument parsing, help text, engine suggestions, key aliases
  query.py      query construction, intent routing, rotation deadline
  http_io.py    proxies, cookies, retries, charset decoding, text cleanup
  rank.py       RRF fusion, junk and off-topic filters
  state.py      multi-key pools and the cooldown ledger
  engines/      scrape.py (SERP parsers), api.py (JSON APIs), registry.py
  search.py     this file: parse -> route -> run -> render
"""
# The re-export block below is grouped by source module, not alphabetically.
# isort: skip_file
import concurrent.futures
import json
import os
import sys
import time
import urllib.parse

import cli
import cooldown as cd
import fuse as fusion
import safe_text
import time_range as tr

# ── Re-exports ────────────────────────────────────────────────────────────────
# doctor.py, research.py and the test suites import these names from `search`,
# so splitting the file must not change a single one of them. Grouped by source
# module, in the same order as the layout above — hence isort: skip_file.
#
# `set_force_direct` is re-exported as a *function* on purpose: `_FORCE_DIRECT`
# is module state in http_io, and `from http_io import _FORCE_DIRECT` would
# snapshot a boolean that never updates again.
from cli import (  # noqa: F401
    ENGINE_ALIASES, KEY_ALIASES, apply_config, apply_key_aliases, build_parser, load_config,
    resolve_engine_list, resolve_engine_name, suggest_engine, usage_epilog,
)
from engines.api import (  # noqa: F401
    CONTEXT7_MCP, DEEPWIKI_MCP, EXA_MCP_URL, PARALLEL_MCP_URL, _arxiv_query_params, _mcp_call,
    _parse_exa_mcp_text, _searxng_base_and_auth, _work_venue, engine_anysearch, engine_archive,
    engine_arxiv, engine_bocha, engine_brave, engine_context7, engine_crates, engine_crossref,
    engine_csdn, engine_deepwiki, engine_degoog, engine_devto, engine_dockerhub, engine_doaj,
    engine_exa, engine_examcp, engine_firecrawl, engine_gitee, engine_github,
    engine_google_cse, engine_hn, engine_huggingface, engine_juejin, engine_keenable,
    engine_linkup, engine_mdn, engine_metaso, engine_mwmbl, engine_npm, engine_ollama,
    engine_openalex, engine_osv, engine_parallel_mcp, engine_pubmed, engine_searxng,
    engine_semantic_scholar, engine_serper, engine_stack_exchange, engine_tavily,
    engine_wikipedia, engine_zenodo,
)
from engines.registry import (  # noqa: F401
    BACKUP_ENGINES_ENV, CATALOG, ENGINES, ENGINE_EXTRA_KEYS, _CATALOG_PATH, _ENGINE_FNS,
    _EXTRA, _ORPHANS, _assert_extra_matches, _engine_usable, _flags_for, available_engines,
    engine_groups, engine_tier,
)
from engines.scrape import (  # noqa: F401
    _BING_HOSTS, _DD_ENDPOINTS, _SO360_VARIANTS, _baidu_variants, _ddg_params,
    _ddg_push_result, _decode_bing_target, _parse_baidu_results, _parse_bing_news_rss,
    _parse_bing_results, _parse_bing_rss, _parse_ddg_html, _parse_ddg_lite,
    _parse_so360_desktop, _parse_so360_mobile, _resolve_redirect, _resolve_so360_links,
    _resolve_sogou_links, _snippet_after, engine_baidu, engine_bing, engine_bing_news,
    engine_ddg, engine_google_news, engine_so360, engine_sogou_web, engine_sogou_weixin,
)
from http_io import (  # noqa: F401
    COOKIE_JAR, DESCRIPTIVE_UA, UA, _DIRECT_HOSTS, _HeaderInjector, _RETRYABLE_HTTP,
    _force_direct, _http_body_error, _http_text_real, http_text, http_text_final, parse_json,
    retry_http_text, set_fetch_stub, set_force_direct, strip_tags,
)
from query import (  # noqa: F401
    ROTATION_BUDGET, _extract_intl_query, _rotation_expired, _route_keywords, build_query,
    route_auto, route_identifier,
)
from rank import (  # noqa: F401
    CJK_STOP_BIGRAMS, RRF_K, SCRAPED_SERP, _cjk_bigrams, _is_off_topic_scraped_hit,
    _looks_like_junk, _sanitize_results, fuse, normalize_url,
)
from state import (  # noqa: F401
    COOLDOWN_MS_FIRST, COOLDOWN_MS_MAX, _cooldown_path, _load_cooldowns, _save_cooldowns,
    build_key_pools, engine_benched,
)

# ───────────────────────────────────────────────────────────── stage 1: parse ──
# Keys handed to engines through ctx["env"]. Only what is actually set is
# copied, so `"KEY" in ctx["env"]` is the "is this engine configured" test.
ENV_KEYS = ("BRAVE_API_KEY", "TAVILY_API_KEY", "SERPER_API_KEY", "EXA_API_KEY",
            "FIRECRAWL_API_KEY", "BOCHA_API_KEY", "METASO_API_KEY", "LINKUP_API_KEY",
            "OLLAMA_API_KEY", "ANYSEARCH_API_KEY", "KEENABLE_API_KEY",
            "SEARXNG_BASE_URL", "GOOGLE_API_KEY", "GOOGLE_CX", "S2_API_KEY",
            "GITEE_TOKEN")


def parse_args(argv=None):
    """Parse argv, fold in the config file, and validate --engine names.

    Returns the parser too: --fast compares --timeout against the *default* to
    tell "user asked for 8s" from "user said nothing".
    """
    parser = cli.build_parser()
    args = parser.parse_args(argv)
    cli.apply_config(args)
    # --direct is process-wide in the Node twin (setForceDirect in main()), so it
    # is set before any engine runs; every request then bypasses the proxy.
    if args.direct:
        set_force_direct(True)
    if args.engine:
        resolved, unknown = resolve_engine_list(args.engine)
        if unknown:
            for raw in unknown:
                guess = suggest_engine(raw)
                print(f"Unknown engine: {raw}" + (f' — did you mean "{guess}"?' if guess else ""),
                      file=sys.stderr)
            print("Run with --help for the full engine list, or --engine to pick from it.",
                  file=sys.stderr)
            sys.exit(2)
        args.engine = ",".join(resolved)
    return parser, args


def build_context(args):
    """The single dict every engine reads: query, size, time window, env."""
    env = {k: os.environ[k] for k in ENV_KEYS if os.environ.get(k)}
    return {"query": build_query(args), "n": args.num, "days": args.days,
            "time": tr.parse_time_range(args.since) or ({"days": args.days} if args.days > 0 else None),
            "lang": args.lang.lower(), "timeout": args.timeout, "env": env}


# ───────────────────────────────────────────────────────────── stage 2: route ──
def route_engines(parser, args, ctx):
    """Choose the engine set, apply intent routing, drop cooled-down engines.

    Returns (engines, state, now_ms, cooldown_skipped). The cooldown ledger is
    loaded here because the routing decision depends on it.
    """
    env = ctx["env"]
    if args.fast and not args.engine:
        # --fast default timeout: 4s (the scrapers rotate endpoints on failure;
        # the default 8s turned a dead ddg into a 16s wall). Explicit --timeout
        # still wins.
        if args.timeout == parser.get_default("timeout"):
            args.timeout = 4
        engines = [(n, ENGINES[n][0]) for n in ("ddg", "bing", "examcp", "parallelmcp")
                   if n in ENGINES]
    else:
        engines = available_engines(args.engine, env)
    if not engines:
        print("No search engines available (baseline ddg/bing need network; "
              "keyed engines need their env vars).\n"
              f"Valid engines: {', '.join(ENGINES)}", file=sys.stderr)
        sys.exit(2)

    # Skip engines in active cooldown (default selection only; explicit
    # --engine always wins). Never skip down to zero engines.
    state = {} if args.no_cooldown else _load_cooldowns()
    now_ms = int(time.time() * 1000)
    in_cooldown = [n for n, _ in engines
                   if cd.as_int((state.get(n) or {}).get("until")) > now_ms]
    cooldown_skipped = []
    if not args.engine:
        routed = route_auto(ctx["query"], env)
        for n in routed["engines"]:
            if n not in [e[0] for e in engines] and n in ENGINES:
                engines.append((n, ENGINES[n][0]))
        if routed["engines"]:
            # Only vertical engines opt into the extracted ASCII run; rewriting
            # ctx["query"] would drop the Chinese half of a mixed query for
            # every general-web engine.
            ctx["intl_query"] = routed["intl_query"]
    if not args.engine and in_cooldown and len(in_cooldown) < len(engines):
        for n in in_cooldown:
            entry = state.get(n) or {}
            kind = entry.get("kind") or cd.UNKNOWN
            mins = max(0, (cd.as_int(entry.get("until")) - now_ms) // 60000)
            cooldown_skipped.append({
                "name": n, "ok": False, "count": 0, "ms": 0, "kind": kind, "skipped": True,
                "error": (f"skipped (cooldown {mins}m, {cd.describe_kind(kind)}: "
                          f"{entry.get('reason', 'recent failure')})"),
            })
        engines = [(n, fn) for n, fn in engines if n not in in_cooldown]
    return engines, state, now_ms, cooldown_skipped


# ─────────────────────────────────────────────────────────────── stage 3: run ──
def run_engines(engines, ctx, state, args, now_ms):
    """Run every engine concurrently and record per-engine status."""
    key_pools = build_key_pools(ctx["env"])

    def _persist_key_state(next_state):
        state["__keys"] = next_state
        if not args.no_cooldown:
            _save_cooldowns(state)

    def run_engine(name, fn):
        """One engine, one timeout, one classification. A keyed engine with a
        pool retries on the next key when (and only when) the failure is about
        the key."""
        key_env = (ENGINES.get(name) or (None, None, None))[1]
        keys = key_pools.get(key_env) if key_env else None
        if not keys:
            return fn(ctx), 1
        # Threads share ctx; each attempt needs its own env view.
        engine_ctx = {**ctx, "env": {**ctx["env"]}}
        pool = cd.KeyPool(state=state.get("__keys") or {}, persist=_persist_key_state)

        def attempt(key, _idx):
            engine_ctx["env"][key_env] = key
            return fn(engine_ctx)

        res = cd.with_key_retry(keys, attempt, pool=pool)
        # How many keys were actually tried — surfaced in JSON so a caller can
        # tell "one attempt" from "we already burned the backup key".
        attempts = sum(1 for t in res["tried"] if "skipped" not in t) + (1 if res["ok"] else 0)
        if res["ok"]:
            return res["value"], attempts
        err = res["error"] if res["error"] is not None else RuntimeError(
            "all configured keys are in cooldown")
        # Metadata rides on a wrapper type: the original error stays reachable as
        # .cause, so classification still sees its status and message.
        raise cd.EngineFailure(str(err), cause=err, attempts=attempts) from err

    statuses = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=len(engines)) as ex:
        futures = {}
        for name, fn in engines:
            # Record t0 at submit time — fut.result() only returns after the
            # work is done, so timing around it always reports ~0ms.
            futures[ex.submit(run_engine, name, fn)] = (name, time.time())
        for fut in concurrent.futures.as_completed(futures):
            name, t0 = futures[fut]
            try:
                raw, attempts = fut.result()
                results = _sanitize_results(raw)
                statuses.append({"name": name, "ok": True, "count": len(results),
                                 "ms": int((time.time() - t0) * 1000), "results": results,
                                 "error": "",
                                 **({"attempts": attempts} if attempts > 1 else {})})
            except Exception as e:  # noqa: BLE001 - one engine must not kill the run
                key_env = (ENGINES.get(name) or (None, None, None))[1]
                statuses.append({"name": name, "ok": False, "count": 0,
                                 "ms": int((time.time() - t0) * 1000), "results": [],
                                 # Error strings end up in JSON, logs and bug
                                 # reports — mask credentials.
                                 "error": safe_text.redact_secrets(str(e)),
                                 "kind": cd.classify_failure(e, keyless=not key_env),
                                 **(({"reset_ms": e.reset_ms} if e.reset_ms else {})
                                    if isinstance(e, cd.EngineFailure) else {}),
                                 **(({"attempts": e.attempts} if e.attempts > 1 else {})
                                    if isinstance(e, cd.EngineFailure) else {})})

    _record_cooldowns(statuses, state, now_ms, args)

    # "ok but zero hits" is not a failure. Label it so a caller never
    # mistakes an idle engine for a broken one.
    for s in statuses:
        if s["ok"] and s["count"] == 0:
            s["note"] = "reachable, no hits for this query"

    # A time window is only honoured by engines that have a provider parameter
    # for it (see time_range.TIME_AWARE_ENGINES). Say so per engine instead of
    # letting a filtered search look unfiltered.
    if ctx.get("time"):
        for s in statuses:
            if s["ok"] and s["name"] not in tr.TIME_AWARE_ENGINES:
                s["note"] = "time window not applied by this engine"
    return statuses


def _record_cooldowns(statuses, state, now_ms, args):
    """Persist cooldown bookkeeping: successes clear, failures arm a cooldown, and
    an engine that keeps answering with zero hits is benched too — a dead
    upstream (searxng whose own backends are rate-limited) should stop taking a
    slot on every run instead of costing seconds for nothing."""
    EMPTY_STREAK_LIMIT = 2
    dirty = False
    for s in statuses:
        raw_prev = state.get(s["name"])
        prev = raw_prev if isinstance(raw_prev, dict) else {}
        if s["ok"] and s["count"] > 0:
            if s["name"] in state:
                del state[s["name"]]
                dirty = True
        elif s["ok"]:
            zeros = cd.as_int(prev.get("zeros")) + 1
            if zeros >= EMPTY_STREAK_LIMIT:
                state[s["name"]] = {"until": now_ms + cd.cooldown_ms_for(cd.EMPTY),
                                    "reason": f"no results in {zeros} consecutive queries",
                                    "zeros": zeros, "kind": cd.EMPTY}
                dirty = True
            elif prev.get("zeros") != zeros:
                state[s["name"]] = {**prev, "zeros": zeros}
                dirty = True
        else:
            # Bench by failure kind: a dead key is hours, a 429 follows
            # Retry-After, a captcha is minutes. Never shorten a longer bench
            # already in place (a fresh timeout must not revive a 6h auth ban).
            kind = s.get("kind") or cd.classify_failure(s.get("error") or "")
            failures = cd.as_int(prev.get("failures")) + 1
            ms = cd.cooldown_ms_for(kind, failures, s.get("reset_ms"))
            state[s["name"]] = {
                "until": max(cd.as_int(prev.get("until")), now_ms + ms),
                "reason": safe_text.one_line(s.get("error") or "", 120),
                "failures": failures,
                "kind": kind,
            }
            dirty = True
    if dirty and not args.no_cooldown:
        _save_cooldowns(state)


# ────────────────────────────────────────────────────────────── stage 4: rank ──
def rank_results(statuses, ctx, args):
    """Fuse the per-engine lists into one ranked list, then enforce the filters
    engines only honour on a best-effort basis."""
    ok_results = [(s["name"], s["results"]) for s in statuses if s["ok"]]
    ranked = fuse(ok_results)
    # --site / --exclude-site are enforced HERE, not only by handing the site:
    # operator to engines: vertical engines ignore it outright and bing does not
    # always honour it, so "restrict to domain" was advisory.
    if args.site or args.exclude_site:
        def _host(u):
            try:
                return (urllib.parse.urlsplit(u).hostname or "").removeprefix("www.").lower()
            except ValueError:
                return ""

        def _norm(d):
            d = d.lower().removeprefix("http://").removeprefix("https://").removeprefix("www.")
            return d.split("/")[0]

        sites = [d for d in (_norm(s) for s in args.site) if d]
        excluded = [d for d in (_norm(s) for s in args.exclude_site) if d]

        def _in(h, d):
            return h == d or h.endswith("." + d)

        ranked = [r for r in ranked
                  if (not sites or any(_in(_host(r["url"]), d) for d in sites))
                  and not any(_in(_host(r["url"]), d) for d in excluded)]
    # RRF only merges identical URLs. The same article on a mirror, a
    # syndication partner and a content farm is still three hits eating three
    # slots, so collapse near-duplicates before the final slice.
    if not args.no_dedupe:
        ranked = fusion.dedupe_near_duplicates(ranked)
    filtered = [r for r in ranked if not _is_off_topic_scraped_hit(r, ctx["query"])]
    # One site winning on volume is not the same as one site being right; the
    # overflow moves to the end instead of being dropped.
    fused = fusion.diversify_by_domain(filtered, max_per_domain=args.max_per_domain)[: args.num]
    confidence = fusion.assess_confidence(
        statuses=[{"ok": st["ok"], "kind": st.get("kind")} for st in statuses],
        results=fused,
    )
    return fused, confidence


# ──────────────────────────────────────────────────────────── stage 4: render ──
def render(fused, statuses, all_engines, confidence, ctx, args):
    """Print the ranked list (or JSON) and set the exit code."""
    answered = [st for st in statuses if st["ok"]]
    failed_engines = [st["name"] for st in statuses if not st["ok"]]
    skipped_engines = [st["name"] for st in all_engines if st.get("skipped")]
    all_failed = not answered

    if args.json:
        print(json.dumps({
            "query": ctx["query"],
            # Top-level status so a script can tell "nothing found" from
            # "everything broke" without walking the engines array.
            "ok": bool(fused),
            "all_failed": all_failed,
            # How much corroboration this hit list has. The tool never hides
            # results; the caller decides what a "low" is worth.
            "engines_ok": [st["name"] for st in answered],
            "engines_failed": failed_engines,
            **({"engines_skipped": skipped_engines} if skipped_engines else {}),
            "engines": [{k: s[k] for k in ("name", "ok", "count", "ms", "error", "note", "kind") if k in s}
                        | ({"reset_ms": s["reset_ms"]} if s.get("reset_ms") else {})
                        | ({"attempts": s["attempts"]} if s.get("attempts", 0) > 1 else {})
                        for s in all_engines],
            # Same field order as the node twin so a diff of the two outputs
            # reads clean.
            "confidence": confidence,
            "results": [{"rank": i + 1, "title": r["title"], "url": r["url"],
                         "snippet": r["snippet"], "score": round(r["score"], 4),
                         "engines": r["engines"],
                         **({"duplicates": r["duplicates"]} if r.get("duplicates") else {})}
                        for i, r in enumerate(fused)],
        }, ensure_ascii=False, indent=2))
        if all_failed:
            sys.exit(1)  # mirror the JS twin: scripts can branch on this
    else:
        lines = "\n  ".join(
            f"{s['name']}: {s['count']} results in {s['ms']}ms" + (f" [{s['note']}]" if s.get('note') else "") if s["ok"]
            else f"{s['name']}: {s['error']}" if s["error"].startswith("skipped")
            else (f"{s['name']}: FAILED ({s['error']}) in {s['ms']}ms"
                  + (f" [{cd.describe_kind(s['kind'])}]" if s.get("kind") else ""))
            for s in all_engines)
        print(f"engines:\n  {lines}\n")
        conf_notes = f" — {'; '.join(confidence['notes'])}" if confidence.get("notes") else ""
        print(f"confidence: {confidence['level']}{conf_notes}\n")
        if not fused:
            print("No results from any engine.", file=sys.stderr)
            sys.exit(1)
        for i, r in enumerate(fused, 1):
            print(f"{i}. {r['title']}")
            print(f"   {r['url']}")
            if r["snippet"]:
                print(f"   {safe_text.truncate_text(r['snippet'], 200)}")
            print(f"   [{', '.join(r['engines'])}]")


def main(argv=None):
    safe_text.ensure_utf8_stdio()
    parser, args = parse_args(argv)
    ctx = build_context(args)
    engines, state, now_ms, cooldown_skipped = route_engines(parser, args, ctx)
    statuses = run_engines(engines, ctx, state, args, now_ms)
    fused, confidence = rank_results(statuses, ctx, args)
    render(fused, statuses, cooldown_skipped + statuses, confidence, ctx, args)


if __name__ == "__main__":
    main()
