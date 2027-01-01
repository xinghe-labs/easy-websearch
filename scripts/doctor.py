#!/usr/bin/env python3
"""easy-websearch doctor — diagnose engine availability and configuration.

Zero dependencies (stdlib only). Python >= 3.9. Honors HTTP(S)_PROXY env
vars automatically via urllib.

Usage:
  python3 doctor.py [--timeout 8] [--json] [--strict] [--direct]
                    [--health-dir docs] [--clear-cooldown]

Runs one tiny real search per available engine (concurrently) and reports
per-engine status, latency, and configuration gaps.

--health-dir writes a machine-readable snapshot (engine-health.json) plus a
rendered status page (engine-health.md) into that directory. In this mode
probes run one at a time so each engine's requests can be attributed to
direct vs proxy egress; nothing else about the probe changes.

Status: OK | SKIP (key not set) | WARN (transient: anti-bot, rate limit,
timeout, unparsable response) | FAIL (real problem, e.g. bad config).
By default transient failures are reported as WARN and do NOT change the
exit code — public engines block datacenter exits all the time and that is
not a broken install. `--strict` treats every failure as FAIL.

Exit code: 0 all tested engines OK or WARN, 1 any FAIL, 2 nothing testable.
"""
from __future__ import annotations

import argparse
import concurrent.futures
import json
import os
import re
import sys
import time
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import cooldown as cd  # noqa: E402
import health as health_mod  # noqa: E402
import http_io  # noqa: E402
import safe_text  # noqa: E402
from engines.registry import engine_tier  # noqa: E402
from search import (  # noqa: E402
    ENGINE_EXTRA_KEYS,
    ENGINES,
    apply_key_aliases,
    available_engines,
    engine_keys,
    set_force_direct,
)
from state import _clear_cooldowns, _cooldown_path, _load_cooldowns, engine_cooldown_applies  # noqa: E402

# Failures that say "the network/engine is having a bad day", not "your
# install is broken". Demoted to WARN unless --strict is passed.
TRANSIENT = re.compile(
    r"anti-bot|security verification|captcha|challenge|anomaly|blocked"
    r"|rate limit|too many requests|\b429\b|\btimeout\b|no results parsed"
    r"|HTTP 202|HTTP 403|HTTP 5\d\d",
    re.IGNORECASE,
)


# A self-hosted engine's env var is an endpoint, not a credential: say where to
# point it instead of where to sign up.
_INSTANCE_HINTS = {
    "SEARXNG_BASE_URL": "point it at your SearXNG instance (README: SearXNG)",
    "NINEROUTER_BASE_URL": "point it at your router base URL, e.g. https://your-router/v1",
}


# Engines whose request shape came from the provider docs and whose parser has
# unit tests, but whose live endpoint never answered (no key at the time).
# Reported apart so a green doctor is not read as "this endpoint is good".
UNVERIFIED = {"zhihu", "zhihusite", "yandex", "claude", "deepseek"}


def _missing_key_note(keys: list, flags: frozenset, key_urls: dict) -> str:
    """Explain why an engine is skipped, in words the user can act on.

    "get it: <signup>" is wrong advice for a prerequisite that is not a
    credential — a self-hosted instance or a local CLI is configured, not
    applied for.
    """
    key = keys[0]
    if "setup_instance" in flags:
        hint = _INSTANCE_HINTS.get(key, "point it at your own instance (see README)")
        return f"{key} not set — {hint}"
    if "setup_cli" in flags:
        return f"{key} not set — install the local CLI (README)"
    urls = [key_urls[k] for k in keys if k in key_urls]
    where = f" — get it: {' ; '.join(urls)}" if urls else ""
    return f"{' + '.join(keys)} not set{where}"


def main() -> None:
    safe_text.ensure_utf8_stdio()
    p = argparse.ArgumentParser(description="easy-websearch doctor")
    p.add_argument("--timeout", type=int, default=8)
    p.add_argument("--json", action="store_true")
    p.add_argument("--strict", action="store_true",
                   help="treat transient failures (anti-bot / rate limit / timeout) as failures")
    p.add_argument("--clear-cooldown", action="store_true",
                   help="reset the failure-cooldown state and exit")
    p.add_argument("--direct", action="store_true",
                   help="bypass proxy for all requests (tests direct egress)")
    p.add_argument("--health-dir", default="",
                   help="write engine-health.json + engine-health.md into this directory")
    args = p.parse_args()

    # `--direct` on doctor answers "would this work without my proxy?" — the
    # question people actually have when every scrape engine fails.
    force_direct = args.direct or os.environ.get("EASY_WEB_SEARCH_DIRECT") == "1"
    if force_direct:
        set_force_direct(True)

    if args.clear_cooldown:
        path = _cooldown_path()
        try:
            if _clear_cooldowns():
                print(f"cooldown state cleared: {path}")
            else:
                print(f"no cooldown state to clear ({path})")
        except OSError as e:
            print(f"failed to clear cooldown state ({path}): {e}", file=sys.stderr)
            sys.exit(1)
        sys.exit(0)

    apply_key_aliases()
    env = dict(os.environ)
    default_set = {name for name, _ in available_engines("", env)}
    opt_in = [s.strip() for s in os.environ.get("EASY_WEB_SEARCH_ENGINES", "").split(",")
              if s.strip() in ENGINES]
    ctx = {"query": "hello world", "n": 1, "days": 0, "lang": "",
           "timeout": args.timeout, "env": env}
    # Probes for vertical engines the shared phrase cannot exercise: OSV's
    # package lookup requires an ecosystem and "hello world" names none.
    probe_queries = {"osv": "lodash npm"}

    proxy = (os.environ.get("HTTPS_PROXY") or os.environ.get("https_proxy")
             or os.environ.get("HTTP_PROXY") or os.environ.get("http_proxy") or "")
    # --health-dir: record whether each engine's outgoing requests go direct or
    # through the proxy, so the published snapshot can show the route per
    # engine. The recorder delegates to the real transport and is only
    # installed in this mode; probes run sequentially so one capture slot is
    # enough (Node twin: scripts/doctor.mjs).
    health_capture = None
    if args.health_dir:
        def _health_stub(url, method="GET", headers=None, data=None, timeout=8, direct=False):
            cap = health_capture
            if cap is not None:
                cap["requests"] += 1
                if proxy and not force_direct and not (
                        direct or http_io._FORCE_DIRECT or http_io._force_direct(url)):
                    cap["proxy"] += 1
            return http_io._http_text_real(url, method, headers, data, timeout, direct)
        http_io.set_fetch_stub(_health_stub)

    rows: list[dict] = []

    cooldown_state = _load_cooldowns()
    now_ms = int(time.time() * 1000)

    def cooldown_note(name: str) -> str:
        entry = cooldown_state.get(name) or {}
        if (not isinstance(entry, dict) or cd.as_int(entry.get("until")) <= now_ms
                or not engine_cooldown_applies(name, entry)):
            return ""
        # Same note as Node: failure class and remaining minutes, because a 6h
        # auth bench and a 2m captcha bench are very different news.
        mins = (cd.as_int(entry.get("until")) - now_ms + 59_999) // 60_000
        kind = entry.get("kind")
        prefix = f"{cd.describe_kind(kind)}; " if kind else ""
        return f" [cooldown {mins}m: {prefix}{entry.get('reason') or 'recent failure'}]"

    KEY_URLS = {
        "BRAVE_API_KEY": "brave.com/search/api",
        "TAVILY_API_KEY": "app.tavily.com",
        "SERPER_API_KEY": "serper.dev",
        "EXA_API_KEY": "dashboard.exa.ai",
        "FIRECRAWL_API_KEY": "firecrawl.dev",
        "BOCHA_API_KEY": "open.bochaai.com",
        "METASO_API_KEY": "metaso.cn/search-api/api-keys",
        "LINKUP_API_KEY": "linkup.so",
        "OLLAMA_API_KEY": "ollama.com → Account → API keys",
        "SEARXNG_BASE_URL": "self-hosted — see README SearXNG section",
        "ANYSEARCH_API_KEY": "anysearch.com",
        "KEENABLE_API_KEY": "keenable.ai",
        "GOOGLE_API_KEY": "console.cloud.google.com → APIs → Custom Search API",
        "GOOGLE_CX": "programmablesearchengine.google.com → search engine id",
        "GITEE_TOKEN": "gitee.com/profile/personal_access_tokens",
        "S2_API_KEY": "semanticscholar.org/product/api (free, lifts 429s)",
        "SERPAPI_API_KEY": "serpapi.com/manage-api-key",
        "SERPBASE_API_KEY": "serpbase.dev",
        "SEARCHAPI_API_KEY": "www.searchapi.io",
        "SERPLY_API_KEY": "serply.io",
        "XCRAWL_API_KEY": "xcrawl.com",
        "KAGI_API_KEY": "kagi.com/settings?p=api",
        "SERPDIVE_API_KEY": "serpdive.com/dashboard/keys",
        "VALYU_API_KEY": "platform.valyu.ai",
        "YOU_API_KEY": "you.com/platform/api-keys",
        "JINA_API_KEY": "jina.ai/api-dashboard",
        "SEARCH1API_API_KEY": "dashboard.search1api.com",
        "SEARCHINFINITY_API_KEY": "console.byteplus.com/search-infinity/api-key",
        "QUERIT_API_KEY": "querit.ai/en/dashboard/api-keys",
        "SOFYA_API_KEY": "sofya.co/dashboard",
        "OUTCRAWL_API_KEY": "outcrawl.ai",
        "CERAMIC_API_KEY": "platform.ceramic.ai/keys",
        "TINYFISH_API_KEY": "agent.tinyfish.ai/api-keys",
        "TABSTACK_API_KEY": "console.tabstack.ai",
        "PARALLEL_API_KEY": "platform.parallel.ai",
        "DEEPSEEK_API_KEY": "platform.deepseek.com/api_keys",
        "KIMI_API_KEY": "platform.moonshot.cn",
        "PERPLEXITY_API_KEY": "perplexity.ai/settings/api",
        "OPENAI_API_KEY": "platform.openai.com/api-keys",
        "XAI_API_KEY": "console.x.ai",
        "GEMINI_API_KEY": "aistudio.google.com/apikey",
        "MISTRAL_API_KEY": "console.mistral.ai/api-keys",
        "BAIZHI_API_KEY": "agent-toolkit.app.baizhi.cloud",
        "ZAI_API_KEY": "open.bigmodel.cn",
        "ZHIHU_API_KEY": "developer.zhihu.com",
        "YANDEX_API_KEY": "Yandex Cloud → Search API v2 (Api-Key)",
        "YANDEX_FOLDER_ID": "console.cloud.yandex.com → folder id that owns the key",
        "ANTHROPIC_API_KEY": "console.anthropic.com → API keys",
        "NINEROUTER_BASE_URL": "self-hosted — set the router base URL (…/v1)",
        "CLOUDFLARE_API_TOKEN": "dash.cloudflare.com → API Tokens (+ CLOUDFLARE_ACCOUNT_ID)",
        "BRIGHTDATA_API_KEY": "brightdata.com (+ BRIGHTDATA_ZONE)",
    }

    def probe(name: str) -> dict:
        fn, key, flags = ENGINES[name]
        optional_key = "optional_key" in flags
        backup = "backup" in flags
        keys = engine_keys(name, env)
        configured = env.get(key) if "setup_instance" in flags else keys
        if key and not configured and not optional_key:
            missing = [key]
        else:
            missing = []
        # An engine can need more than its key (yandex: the billing folder).
        missing.extend(k for k in ENGINE_EXTRA_KEYS.get(name, ()) if not env.get(k))
        if missing:
            note = _missing_key_note(missing, flags, KEY_URLS)
            return {"engine": name, "status": "SKIP", "ms": 0, "note": note}
        t0 = time.time()
        probe_ctx = {**ctx, "query": probe_queries[name]} if name in probe_queries else ctx
        try:
            if keys:
                saved_keys = cooldown_state.get("__keys")
                pool = cd.KeyPool(state=saved_keys.copy() if isinstance(saved_keys, dict) else None)

                def attempt(credential, _index):
                    return fn({**probe_ctx, "env": {**env, key: credential}})

                outcome = cd.with_key_retry(keys, attempt, pool=pool)
                if not outcome["ok"]:
                    if all("skipped" in attempt for attempt in outcome["tried"]):
                        return {"engine": name, "status": "SKIP", "ms": int((time.time() - t0) * 1000),
                                "note": "all configured keys are in cooldown"}
                    raise outcome["error"]
                results = outcome["value"]
            else:
                results = fn(probe_ctx)
            note = f"{len(results)} result{'s' if len(results) != 1 else ''}"
            if backup:
                note += " [backup]"
            if name not in default_set and name not in opt_in:
                note += " [not in default set]"
            note += cooldown_note(name)
            return {"engine": name, "status": "OK", "ms": int((time.time() - t0) * 1000), "note": note}
        except Exception as e:  # noqa: BLE001 - every engine error is a report row
            kind = cd.classify_failure(e)
            # Error text carries keys and query strings; never print them raw.
            message = str(e)
            for credential in sorted(keys, key=len, reverse=True):
                message = message.replace(credential, "[REDACTED]")
            msg = safe_text.redact_secrets(message)
            return {"engine": name, "status": "FAIL", "ms": int((time.time() - t0) * 1000),
                    "kind": kind, "backup": backup,
                    "note": f"{msg} [{cd.describe_kind(kind)}]"
                    + (" [backup]" if backup else "") + cooldown_note(name)}

    if args.health_dir:
        for name in ENGINES:
            health_capture = {"requests": 0, "proxy": 0}
            row = probe(name)
            row["requests"] = health_capture["requests"]
            row["route"] = (None if health_capture["requests"] == 0
                            else "proxy" if health_capture["proxy"] else "direct")
            rows.append(row)
        health_capture = None
    else:
        with concurrent.futures.ThreadPoolExecutor(max_workers=len(ENGINES)) as ex:
            futures = [ex.submit(probe, name) for name in ENGINES]
            for fut in concurrent.futures.as_completed(futures):
                rows.append(fut.result())
    rows.sort(key=lambda r: list(ENGINES).index(r["engine"]))
    for r in rows:
        if r["status"] == "SKIP" and r["engine"] in UNVERIFIED:
            r["unverified"] = True

    # A vertical engine that needs a specific query shape (deepwiki wants an
    # owner/repo) has not failed — the probe query simply does not apply.
    for r in rows:
        if r["status"] == "FAIL" and re.search(r"no owner/repo in query", r["note"], re.I):
            r["status"] = "SKIP"
            r["note"] = "needs an owner/repo in the query — not a failure"
    tested = [r for r in rows if r["status"] != "SKIP"]
    if not args.strict:
        for r in rows:
            if r["status"] != "FAIL":
                continue
            # Classification first (it knows 429-with-reset from a hard 401),
            # regex as the fallback for engines that report an odd message.
            kind = r.get("kind", "")
            unenabled_backup = bool(r.get("backup")) and r["engine"] not in opt_in
            if kind in (cd.BLOCKED, cd.RATE_LIMIT, cd.TIMEOUT, cd.SERVER, cd.NETWORK, cd.EMPTY) \
                    or TRANSIENT.search(r["note"]) or unenabled_backup:
                r["status"] = "WARN"
    failed = [r for r in rows if r["status"] == "FAIL"]
    warned = [r for r in rows if r["status"] == "WARN"]
    scrape_failed = [r for r in failed if r["engine"] in ("ddg", "bing", "baidu", "sogouweb", "so360")]
    proxy_hint = []
    if proxy and len(scrape_failed) >= 2:
        proxy_hint = [
            f"hint: {len(scrape_failed)} scrape engines failed while a proxy is active —",
            "      anti-bot layers block datacenter proxy exits. Bypass with:",
            "      no_proxy=<domain>  |  EASY_WEB_SEARCH_DIRECT=1  |  doctor --direct",
        ]

    if args.health_dir:
        snapshot = health_mod.build_health_snapshot(
            rows=[{**r, "tier": engine_tier(r["engine"])} for r in rows],
            generated_at=time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            probe={
                "runner": "github-actions" if os.environ.get("GITHUB_ACTIONS") == "true" else "local",
                "runtime": f"python {sys.version.split()[0]}",
                "os": sys.platform,
                "query": ctx["query"],
                "timeout_s": args.timeout,
                "proxy_env": bool(proxy),
                "direct_flag": force_direct,
            },
        )
        out_dir = Path(args.health_dir)
        out_dir.mkdir(parents=True, exist_ok=True)
        (out_dir / "engine-health.json").write_text(
            json.dumps(snapshot, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        (out_dir / "engine-health.md").write_text(
            health_mod.render_health_markdown(snapshot), encoding="utf-8")
        print(f"health snapshot written: {out_dir / 'engine-health.json'}, engine-health.md",
              file=sys.stderr)

    if args.json:
        print(json.dumps({
            "python": sys.version.split()[0],
            "direct": force_direct,
            "proxy": proxy or None,
            "cooldown_state_file": _cooldown_path(),
            "hints": proxy_hint,
            "engines": rows,
            "strict": args.strict,
            "summary": {"tested": len(tested), "failed": len(failed),
                        "warned": len(warned),
                        "skipped": len([r for r in rows if r["status"] == "SKIP"
                                                  and not r.get("unverified")]),
                        "unverified": len([r for r in rows if r.get("unverified")])},
        }, ensure_ascii=False, indent=2))
    else:
        print(f"easy-websearch doctor — python {sys.version.split()[0]}"
              f"{' | proxy: ' + proxy if proxy else ' | no proxy env'}"
              f"{' | strict' if args.strict else ''}")
        w = max(len(r["engine"]) for r in rows) + 2
        marks = {"OK": "✓", "FAIL": "✗", "WARN": "⚠", "SKIP": "–"}
        unverified = [r for r in rows if r.get("unverified")]

        def print_row(r: dict) -> None:
            mark = marks.get(r["status"], "–")
            print(f"  {mark} {r['engine']:<{w}} {r['status']:<5} {r['ms']:>5}ms  {r['note']}")

        for r in rows:
            if not r.get("unverified"):
                print_row(r)
        if unverified:
            print("")
            print("unverified over the wire (" + str(len(unverified))
                  + ") — request shape written from the docs,")
            print("parser unit-tested, live endpoint never run. Treat these as unproven.")
            for r in unverified:
                print_row(r)
        skipped = len([r for r in rows if r["status"] == "SKIP" and not r.get("unverified")])
        print("\n" + str(len(tested)) + " tested, " + str(skipped) + " skipped, "
              + str(len(unverified)) + " unverified, " + str(len(failed)) + " failed, "
              + str(len(warned)) + " warned")
        if skipped > 0:
            print(f"– = optional engines with no key configured ({skipped}). Nothing is broken —")
            print("  set a key to enable one; each SKIP line above names the variable and signup URL.")
        if warned and not args.strict:
            print("⚠ = transient (anti-bot / rate limit / timeout) — expected on public engines, not an install problem")
            print("  run with --strict to treat these as failures")
        for line in proxy_hint:
            print(line)

    sys.exit(1 if failed else 0 if tested else 2)


if __name__ == "__main__":
    main()
