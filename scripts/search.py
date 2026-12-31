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
import queue
import subprocess
import sys
import threading
import time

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
    engine_groups, engine_keys, engine_tier,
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
    retry_http_text, set_fetch_stub, set_force_direct, strip_tags, with_timeout_limit,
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
    COOLDOWN_MS_FIRST, COOLDOWN_MS_MAX, _cooldown_path, _load_cooldowns, _update_cooldowns,
    build_key_pools, engine_benched, engine_cooldown_applies,
)

# ───────────────────────────────────────────────────────────── stage 1: parse ──
# Keys handed to engines through ctx["env"]. Only what is actually set is
# copied, so `"KEY" in ctx["env"]` is the "is this engine configured" test.
ENV_KEYS = {key for _, key, _ in ENGINES.values() if key} | {
    cd.pool_env_name(name) for name, (_, key, flags) in ENGINES.items()
    if key and "setup_instance" not in flags
} | {key for keys in ENGINE_EXTRA_KEYS.values() for key in keys} | {"GOOGLE_CX"}


def parse_args(argv=None):
    """Parse argv, fold in the config file, and validate --engine names."""
    parser = cli.build_parser()
    args = parser.parse_args(argv)
    cli.apply_config(args)
    if args.read_only:
        os.environ["EASY_WEB_SEARCH_READ_ONLY"] = "1"
        os.environ["EASY_WEB_SEARCH_NO_CACHE"] = "1"
        # Read-only gates ledger writes in state.py; the existing ledger is still read.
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
            "lang": args.lang.lower(), "timeout": args.timeout,
            "timeout_limit": args.timeout_limit, "env": env}


# ───────────────────────────────────────────────────────────── stage 2: route ──
def route_engines(args, ctx):
    """Choose the engine set, apply intent routing, drop cooled-down engines.

    Returns (engines, state, now_ms, cooldown_skipped). The cooldown ledger is
    loaded here because the routing decision depends on it.
    """
    env = ctx["env"]
    if args.fast and not args.engine:
        engines = [(n, ENGINES[n][0]) for n in ("ddg", "bing", "examcp", "parallelmcp")
                   if n in ENGINES]
    else:
        engines = available_engines(args.engine, env)
    if not engines:
        print("No search engines available (baseline ddg/bing need network; "
              "keyed engines need their env vars).\n"
              f"Valid engines: {', '.join(ENGINES)}", file=sys.stderr)
        sys.exit(2)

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

    # Check cooldowns after intent routing has added its engines. Always
    # honor an explicit engine selection and keep a fallback if all are benched.
    state = {} if args.no_cooldown else _load_cooldowns()
    now_ms = int(time.time() * 1000)
    in_cooldown = {}
    cooldown_skipped = []
    for name, _ in engines:
        entry = state.get(name)
        if (isinstance(entry, dict) and cd.as_int(entry.get("until")) > now_ms
                and engine_cooldown_applies(name, entry)):
            in_cooldown[name] = entry
    if not args.engine and in_cooldown and len(in_cooldown) < len(engines):
        for n, entry in in_cooldown.items():
            kind = entry.get("kind") or cd.UNKNOWN
            mins = max(0, (cd.as_int(entry.get("until")) - now_ms) // 60000)
            cooldown_skipped.append({
                "name": n, "ok": False, "count": 0, "ms": 0, "kind": kind, "skipped": True,
                "error": (f"skipped (cooldown {mins}m, {cd.describe_kind(kind)}: "
                          f"{entry.get('reason', 'recent failure')})"),
            })
        engines = [(n, fn) for n, fn in engines if n not in in_cooldown]
    return engines, state, cooldown_skipped


# ─────────────────────────────────────────────────────────────── stage 3: run ──
FAST_SEARCH_SECONDS = 4.0
FAST_WORKER_FLAG = "--fast-worker"
DEADLINE_EXCEEDED = "deadline_exceeded"


class FastSearchWorkerError(RuntimeError):
    """The fast runner failed before it could report engine outcomes."""


def _redact_engine_error(error, keys):
    message = str(error)
    for key in sorted(keys, key=len, reverse=True):
        message = message.replace(key, "[REDACTED]")
    return safe_text.redact_secrets(message)


def _run_engine(fn, ctx, key_env, keys, pool, report_key):
    timeout_limit = ctx.get("timeout_limit")
    if not keys:
        return with_timeout_limit(timeout_limit, fn, ctx), 1
    # Threads share ctx; each attempt needs its own env view.
    engine_ctx = {**ctx, "env": {**ctx["env"]}}
    attempt_started = 0

    def attempt(key, _idx):
        nonlocal attempt_started
        attempt_started = int(time.time() * 1000)
        engine_ctx["env"][key_env] = key
        return with_timeout_limit(timeout_limit, fn, engine_ctx)

    def on_failure(error, kind, index):
        if kind in (cd.AUTH, cd.RATE_LIMIT):
            report_key({"id": cd._key_id(keys[index]), "at": int(time.time() * 1000),
                        "kind": kind, "reset_ms": getattr(error, "reset_ms", None),
                        "reason": _redact_engine_error(error, keys)})

    res = cd.with_key_retry(keys, attempt, pool=pool, on_failure=on_failure)
    # Do not count keys the pool skipped without using.
    attempts = sum(1 for t in res["tried"] if "skipped" not in t) + (1 if res["ok"] else 0)
    if res["ok"]:
        report_key({"id": cd._key_id(keys[res["key_index"]]), "at": attempt_started})
        return res["value"], attempts
    if not attempts:
        return [], 0
    err = res["error"]
    raise cd.EngineFailure(str(err), cause=err, attempts=attempts) from err


def _engine_results(engines, ctx, key_state, report_keys=None):
    """Yield sanitized engine statuses and the outcomes of attempted credentials."""

    def run(name, fn):
        started = time.monotonic()
        _, key_env, flags = ENGINES[name]
        keys = engine_keys(name, ctx["env"])
        if key_env and "setup_instance" not in flags and "optional_key" not in flags and not keys:
            return {"name": name, "ok": False, "count": 0, "ms": 0, "results": [], "skipped": True,
                    "kind": cd.CONFIG, "error": f"missing key: set {key_env} or EASY_WEB_SEARCH_{name.upper()}_KEYS"}, []
        pool = cd.KeyPool(state=key_state.copy()) if keys else None
        outcomes = []

        try:
            # A fast worker reports known outcomes while later attempts are still running.
            raw, attempts = _run_engine(fn, ctx, key_env, keys, pool, report_keys or outcomes.append)
            results = _sanitize_results(raw)
            status = {"name": name, "ok": bool(attempts), "count": len(results), "results": results, "error": ""}
            if not attempts:
                status.update(skipped=True, error="skipped (all configured keys are in cooldown)")
            if attempts > 1:
                status["attempts"] = attempts
        except Exception as e:  # noqa: BLE001 - one engine must not kill the run
            status = {"name": name, "ok": False, "count": 0, "results": [],
                      "error": _redact_engine_error(e, keys),
                      "kind": cd.classify_failure(e, keyless=not key_env)}
            reset_ms = getattr(e, "reset_ms", None)
            if reset_ms is not None:
                status["reset_ms"] = reset_ms
            if isinstance(e, cd.EngineFailure):
                if e.attempts > 1:
                    status["attempts"] = e.attempts
        status["ms"] = int((time.monotonic() - started) * 1000)
        status["completed_at"] = int(time.time() * 1000)
        return status, outcomes

    with concurrent.futures.ThreadPoolExecutor(max_workers=len(engines)) as executor:
        futures = [executor.submit(run, name, fn) for name, fn in engines]
        for future in concurrent.futures.as_completed(futures):
            yield future.result()


def _serve_fast_worker():
    request = json.loads(sys.stdin.readline())

    def exit_when_parent_disconnects():
        # Block on the raw descriptor so interpreter shutdown never waits on a
        # buffered stdin lock held by this daemon thread.
        while os.read(sys.stdin.fileno(), 1):
            pass
        os._exit(1)

    threading.Thread(target=exit_when_parent_disconnects, daemon=True).start()
    set_force_direct(request["direct"])
    engines = [(name, ENGINES[name][0]) for name in request["engines"]]
    output_lock = threading.Lock()

    def send(result):
        with output_lock:
            print(json.dumps(result), flush=True)

    def send_key_outcome(outcome):
        send((None, [outcome]))

    for result in _engine_results(engines, request["ctx"], request["key_state"], send_key_outcome):
        send(result)


def _fast_results(engines, ctx, key_state, direct):
    """Bound urllib and its DNS/redirect work by terminating the isolated worker."""
    names = [name for name, _ in engines]
    request = json.dumps({"engines": names, "ctx": ctx, "key_state": key_state, "direct": direct})
    started = time.monotonic()
    deadline = started + FAST_SEARCH_SECONDS
    responses = queue.Queue()

    try:
        worker = subprocess.Popen(
            [sys.executable, os.path.abspath(__file__), FAST_WORKER_FLAG],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, encoding="utf-8",
        )
    except OSError as error:
        raise FastSearchWorkerError("could not start the search worker") from error

    def send_request():
        try:
            worker.stdin.write(request + "\n")
            worker.stdin.flush()
        except OSError:
            pass  # The worker may exit while the request is still being written.

    def read_responses():
        try:
            with worker.stdout:
                for line in worker.stdout:
                    result = json.loads(line)
                    responses.put((time.monotonic(), result))
        except (OSError, ValueError):
            pass
        finally:
            responses.put((time.monotonic(), None))

    writer = threading.Thread(target=send_request, daemon=True)
    reader = threading.Thread(target=read_responses, daemon=True)
    writer.start()
    reader.start()
    outcomes = []
    completed = set()
    try:
        while len(completed) < len(names):
            try:
                received_at, result = responses.get(timeout=max(0, deadline - time.monotonic()))
            except queue.Empty:
                break
            if received_at > deadline:
                break
            if result is None:
                raise FastSearchWorkerError("the search worker exited before reporting all results")
            outcomes.append(result)
            status, _ = result
            if status is not None:
                completed.add(status["name"])
    finally:
        if worker.poll() is None:
            try:
                worker.kill()
            except ProcessLookupError:
                pass
        try:
            worker.wait(timeout=0.25)
        except subprocess.TimeoutExpired:
            # A delayed OS exit still needs reaping without holding this call.
            threading.Thread(target=worker.wait, daemon=True).start()
        reader.join(timeout=0.05)
        writer.join(timeout=0.05)
        if not writer.is_alive():
            try:
                worker.stdin.close()
            except OSError:
                pass

    elapsed = int((time.monotonic() - started) * 1000)
    missing = [{"name": name, "ok": False, "count": 0, "results": [], "ms": elapsed,
                "kind": DEADLINE_EXCEEDED, "error": "fast search deadline reached"}
               for name in names if name not in completed]
    return outcomes, missing


def run_engines(engines, ctx, state, args):
    """Run every engine concurrently and record completed outcomes."""
    key_state = state.get("__keys")
    if not isinstance(key_state, dict):
        key_state = {}
    if args.fast:
        completed, missing = _fast_results(engines, ctx, key_state, args.direct)
    else:
        completed, missing = _engine_results(engines, ctx, key_state), []

    statuses = []
    key_outcomes = []
    for status, outcomes in completed:
        if status is not None:
            statuses.append(status)
        key_outcomes.extend(outcomes)

    def update(latest):
        wrote_keys = _record_key_outcomes(latest, key_outcomes)
        return _record_cooldowns(statuses, latest) or wrote_keys

    if not args.no_cooldown and (key_outcomes or any(not status.get("skipped") for status in statuses)):
        _update_cooldowns(update, fast=args.fast)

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
    order = {name: index for index, (name, _) in enumerate(engines)}
    return sorted(statuses + missing, key=lambda status: order[status["name"]])


def _record_key_outcomes(state, outcomes):
    key_pool = cd.KeyPool(state=state.get("__keys"))
    for outcome in sorted(outcomes, key=lambda entry: entry["at"]):
        key_pool.apply_outcome(outcome)
    if key_pool.dirty:
        if key_pool.state:
            state["__keys"] = key_pool.state
        else:
            state.pop("__keys", None)
    return key_pool.dirty


def _record_cooldowns(statuses, state):
    """Update cooldown bookkeeping: successes clear, failures arm a cooldown, and
    an engine that keeps answering with zero hits is benched too — a dead
    upstream (searxng whose own backends are rate-limited) should stop taking a
    slot on every run instead of costing seconds for nothing."""
    EMPTY_STREAK_LIMIT = 2
    dirty = False
    for s in statuses:
        if s.get("skipped"):
            continue
        name = s["name"]
        completed_at = s["completed_at"]
        previous = state.get(name)
        previous = previous if isinstance(previous, dict) else {}
        updated_at = cd.as_int(previous.get("updated_at"))
        has_hits = s["ok"] and s["count"] > 0
        recovered = previous.get("until") == 0 and not previous.get("zeros") and not previous.get("kind")
        # A hit wins a tie at the clock's millisecond precision.
        if ((updated_at > completed_at and (s["ok"] or recovered))
                or (updated_at == completed_at and recovered and not has_hits)):
            continue
        prev = previous if engine_cooldown_applies(name, previous) else {}
        if has_hits:
            state[name] = {"until": 0, "updated_at": completed_at}
        elif s["ok"]:
            zeros = cd.as_int(prev.get("zeros")) + 1
            if zeros >= EMPTY_STREAK_LIMIT:
                state[name] = {"until": completed_at + cd.cooldown_ms_for(cd.EMPTY),
                               "reason": f"no results in {zeros} consecutive queries",
                               "zeros": zeros, "kind": cd.EMPTY, "updated_at": completed_at}
            else:
                state[name] = {**prev, "zeros": zeros, "updated_at": completed_at}
        else:
            kind = s.get("kind") or cd.classify_failure(s.get("error") or "")
            if not engine_cooldown_applies(name, {"kind": kind}):
                if previous and not prev:
                    state[name] = {"until": 0, "updated_at": completed_at}
                    dirty = True
                continue
            # Only an applicable prior cooldown can contribute its duration or failures.
            failures = cd.as_int(prev.get("failures")) + 1
            ms = cd.cooldown_ms_for(kind, failures, s.get("reset_ms"))
            until = completed_at + ms
            record = prev if cd.as_int(prev.get("until")) > until else {
                "until": until,
                "reason": safe_text.one_line(s.get("error") or "", 120),
                "kind": kind,
            }
            state[name] = {**record, "failures": failures, "updated_at": max(updated_at, completed_at)}
        dirty = True
    return dirty


# ────────────────────────────────────────────────────────────── stage 4: rank ──
def rank_results(statuses, ctx, args):
    """Apply site filters before fusing the per-engine ranks."""
    ok_results = [(s["name"], s["results"]) for s in statuses if s["ok"]]
    ranked = fusion.fuse_results(ok_results, sites=args.site, exclude_sites=args.exclude_site)
    # Collapse syndicated copies with distinct URLs before the final slice.
    if not args.no_dedupe:
        ranked = fusion.dedupe_near_duplicates(ranked)
    filtered = [r for r in ranked if not _is_off_topic_scraped_hit(r, ctx["query"])]
    # One site winning on volume is not the same as one site being right; the
    # overflow moves to the end instead of being dropped.
    fused = fusion.diversify_by_domain(filtered, max_per_domain=args.max_per_domain)[: args.num]
    confidence = fusion.assess_confidence(
        statuses=[{"ok": st["ok"], "kind": st.get("kind")} for st in statuses
                  if st.get("kind") != DEADLINE_EXCEEDED and not st.get("skipped")],
        results=fused,
    )
    return fused, confidence


# ──────────────────────────────────────────────────────────── stage 4: render ──
def render(fused, statuses, all_engines, confidence, ctx, args):
    """Print the ranked list (or JSON) and set the exit code."""
    answered = [st for st in statuses if st["ok"]]
    cancelled_engines = [st["name"] for st in statuses if st.get("kind") == DEADLINE_EXCEEDED]
    failed_engines = [st["name"] for st in statuses
                      if not st["ok"] and st.get("kind") != DEADLINE_EXCEEDED and not st.get("skipped")]
    skipped_engines = [st["name"] for st in all_engines if st.get("skipped")]
    all_failed = bool(failed_engines) and not answered and not cancelled_engines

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
            **({"partial": True, "engines_cancelled": cancelled_engines} if cancelled_engines else {}),
            "engines": [{k: s[k] for k in ("name", "ok", "count", "ms", "error", "note", "kind", "skipped") if k in s}
                        | ({"reset_ms": s["reset_ms"]} if "reset_ms" in s else {})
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
        if not answered:
            sys.exit(1)  # mirror the JS twin: scripts can branch on this
    else:
        engine_lines = []
        for status in all_engines:
            elapsed = f"in {status['ms']}ms"
            if status["ok"]:
                description = f"{status['count']} results {elapsed}"
                if status.get("note"):
                    description += f" [{status['note']}]"
            elif status.get("kind") == DEADLINE_EXCEEDED:
                description = f"cancelled ({status['error']}) {elapsed}"
            elif status["error"].startswith("skipped"):
                description = status["error"]
            else:
                description = f"FAILED ({status['error']}) {elapsed}"
                if status.get("kind"):
                    description += f" [{cd.describe_kind(status['kind'])}]"
            engine_lines.append(f"{status['name']}: {description}")
        lines = "\n  ".join(engine_lines)
        print(f"engines:\n  {lines}\n")
        conf_notes = f" — {'; '.join(confidence['notes'])}" if confidence.get("notes") else ""
        print(f"confidence: {confidence['level']}{conf_notes}\n")
        if not fused:
            message = "No results before the fast search deadline." if cancelled_engines else "No results from any engine."
            print(message, file=sys.stderr)
            sys.exit(1)
        for i, r in enumerate(fused, 1):
            print(f"{i}. {r['title']}")
            print(f"   {r['url']}")
            if r["snippet"]:
                print(f"   {safe_text.truncate_text(r['snippet'], 200)}")
            print(f"   [{', '.join(r['engines'])}]")


def main(argv=None):
    safe_text.ensure_utf8_stdio()
    _, args = parse_args(argv)
    ctx = build_context(args)
    engines, state, cooldown_skipped = route_engines(args, ctx)
    try:
        statuses = run_engines(engines, ctx, state, args)
    except FastSearchWorkerError as error:
        print(f"Error: fast search failed: {error}", file=sys.stderr)
        sys.exit(1)
    fused, confidence = rank_results(statuses, ctx, args)
    render(fused, statuses, cooldown_skipped + statuses, confidence, ctx, args)


if __name__ == "__main__":
    if sys.argv[1:] == [FAST_WORKER_FLAG]:
        _serve_fast_worker()
    else:
        main()
