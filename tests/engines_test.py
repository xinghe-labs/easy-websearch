#!/usr/bin/env python3
"""Engine snapshots — the Python twin of tests/engines.test.mjs.

Replays the same recorded responses (tests/snapshots/engines/*.json) through the
Python engine functions and asserts the same hit counts. A divergence between
the twins on real provider markup is exactly the bug this catches; the Node run
alone cannot.

Network-free. Run: python3 tests/engines_test.py
"""
# pyright: reportMissingImports=false, reportMissingModuleSource=false
import json
import sys
from pathlib import Path
from collections.abc import Callable
from typing import cast
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
# `search` is resolved at runtime via the sys.path.insert below — it lives in
# scripts/ (sibling of tests/), which static import resolution cannot see.
sys.path.insert(0, str(HERE.parent / "scripts"))

import search  # noqa: E402
from engines import scrape  # noqa: E402

SNAP = HERE / "snapshots" / "engines"

passed = 0
failed = 0


def ok(name, cond, detail=None):
    global passed, failed
    if cond:
        passed += 1
    else:
        failed += 1
        print("FAIL: " + name + ((" — " + str(detail)) if detail else ""))


def check_scrape_result_links():
    target = "https://resolved.example.com/page"
    direct_url = "https://direct.example.com/page"
    redirect = f'<script>window.location.replace("{target}")</script>'
    so360_html = (SNAP.parent / "so360-desktop.html").read_text(encoding="utf-8")
    sogou_html = (
        '<h3><a href="/link?url=wrapped">Wrapped result</a></h3>'
        f'<h3><a href="{direct_url}">Direct result</a></h3>'
    )
    cases = (
        (scrape.engine_so360, "https://www.so.com/s?q=test", so360_html,
         "https://www.so.com/link?m=abc123"),
        (scrape.engine_sogou_web, "https://www.sogou.com/web?query=test", sogou_html,
         "https://www.sogou.com/link?url=wrapped"),
        (scrape.engine_sogou_weixin, "https://weixin.sogou.com/weixin?type=2&query=test", sogou_html,
         "https://weixin.sogou.com/link?url=wrapped"),
    )

    # Python 3.9 zip rejects keyword arguments. Exercise that contract on newer
    # interpreters too so the regression cannot hide in a green local test run.
    def zip_without_keywords(*iterables):
        return zip(*iterables)

    for engine, search_url, html, redirect_url in cases:
        responses = {search_url: html, redirect_url: redirect}

        def stub(url, *_options, _responses=responses):
            return 200, _responses[url]

        name = engine.__name__ + ": resolves results with Python 3.9 zip"
        search.set_fetch_stub(stub)
        try:
            with patch.object(scrape, "zip", zip_without_keywords, create=True):
                hits = engine({"query": "test", "n": 2, "time": None, "timeout": 1})
            urls = [hit["url"] for hit in hits]
            ok(name, urls == [target, direct_url], urls)
        except Exception as exc:  # noqa: BLE001 — the failure is the assertion
            ok(name, False, exc)
        finally:
            search.set_fetch_stub(None)


def main():
    files = sorted(SNAP.glob("*.json"))
    if len(files) < 20:
        print(f"FAIL: expected at least 20 engine fixtures, found{ len(files)}")
        return 1
    print(f"engine fixtures:{ len(files)}\n")

    engines = search.ENGINES
    for path in files:
        fx = json.loads(path.read_text(encoding="utf-8"))
        name = fx.get("engine") or path.stem
        entry = engines.get(name)
        if entry is None:
            ok(name + ": registered", False, "engine is not in the registry")
            continue
        # Python registry shape: (fn, key_env, extra_flags)
        raw_fn = entry if callable(entry) else entry[0]
        fn = cast(Callable[[dict], list[dict]], raw_fn)
        ctx = {
            "query": fx["query"], "n": 10, "lang": "en", "time": None,
            "timeout": 15, "intlQuery": fx["query"],
        }

        exchanges = fx.get("exchanges") or []
        calls = [0]

        def stub(url, method="GET", headers=None, data=None, timeout=8, direct=False,
                 _ex=exchanges, _c=calls):
            ex = _ex[_c[0]] if _c[0] < len(_ex) else None
            _c[0] += 1
            if ex is None:
                raise RuntimeError(
                    f"engine made{ _c[0]} requests; fixture holds{ len(_ex)}")
            return ex["status"], ex["body"]

        search.set_fetch_stub(stub)
        hits: list[dict] | None = None
        err = None
        try:
            hits = fn(ctx)
        except Exception as exc:  # noqa: BLE001 — the failure is the assertion
            err = exc
        finally:
            search.set_fetch_stub(None)
        found: list[dict] = hits if isinstance(hits, list) else []

        if fx.get("expected_error"):
            ok(name + ": rejects recorded failure", err is not None,
               None if err is not None else
               f"returned{ len(found)} hits instead of raising")
            if err is not None:
                ok(name + ": failure message kept", bool(str(err)))
            continue

        ok(name + ": parses without raising", err is None, err)
        if err is not None:
            continue
        recorded = fx.get("hits")
        if recorded == 0:
            ok(name + ": empty recording replays empty", found == [],
               f"recorded 0, replayed{ len(found)}")
            continue
        ok(name + ": returns hits", bool(found), f"got{ len(found)}")
        if not found:
            continue
        if isinstance(recorded, int):
            ok(name + ": hit count matches the recording", len(found) == recorded,
               f"recorded{ recorded}, replayed{ len(found)}")
        ok(name + ": every hit has a title",
           all(isinstance(h.get("title"), str) and h["title"].strip() for h in found))
        ok(name + ": every hit has an http url",
           all(str(h.get("url", "")).startswith(("http://", "https://")) for h in found))

    check_scrape_result_links()
    print(f"\n{passed} passed,{ failed} failed")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
