#!/usr/bin/env python3
"""Extraction corpus — regression bench for html_to_markdown().

Mirror of tests/corpus.mjs: same manifest, same assertions, and with --parity
it compares its output against the Node run so the two implementations cannot
drift apart.

Usage: python3 tests/corpus_test.py [--parity]
"""
# pyright: reportMissingImports=false, reportMissingModuleSource=false
import json
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))

# `page` is resolved at runtime via the sys.path.insert above — it lives in
# scripts/ (sibling of tests/), which static import resolution cannot see.
from page import extract_page_date, html_to_markdown  # noqa: E402

HERE = Path(__file__).resolve().parent
DIR = HERE / "corpus"
OUT = DIR / ".out"
WANT_PARITY = "--parity" in sys.argv


def squash(s):
    return re.sub(r"\s+", " ", str(s)).strip()


def main():
    manifest = json.loads((DIR / "manifest.json").read_text(encoding="utf-8"))
    rows, texts = [], {}
    contain_total = contain_hit = leak_total = leak_hit = 0

    for case in manifest["cases"]:
        html = (DIR / case["file"]).read_text(encoding="utf-8")
        flat = squash(html_to_markdown(html))
        texts[case["file"]] = flat
        must_contain = case.get("must_contain") or []
        must_not = case.get("must_not_contain") or []
        missing = [p for p in must_contain if squash(p) not in flat]
        leaked = [p for p in must_not if squash(p) in flat]
        problems = []
        if missing:
            problems.append("missing: " + ", ".join(json.dumps(m) for m in missing))
        if leaked:
            problems.append("leaked: " + ", ".join(json.dumps(m) for m in leaked))
        if case.get("min_chars") and len(flat) < case["min_chars"]:
            problems.append(f"too short: {len(flat)} < {case['min_chars']}")
        if case.get("max_chars") and len(flat) > case["max_chars"]:
            problems.append(f"too long: {len(flat)} > {case['max_chars']}")
        if "expect_date" in case:
            got = extract_page_date(html).get("date")
            if got != case["expect_date"]:
                problems.append(f"date: {json.dumps(got)} != {json.dumps(case['expect_date'])}")
        contain_total += len(must_contain)
        contain_hit += len(must_contain) - len(missing)
        leak_total += len(must_not)
        leak_hit += len(leaked)
        status = "ok" if not problems else ("gap" if case.get("known_gap") else "FAIL")
        rows.append({"file": case["file"], "status": status, "chars": len(flat),
                     "problems": problems, "gap": case.get("known_gap") if problems else None})

    parity = None
    if WANT_PARITY:
        other = OUT / "node.json"
        if not other.exists():
            parity = {"ok": False, "diffs": ["node.json missing — run tests/corpus.mjs first"]}
        else:
            node = json.loads(other.read_text(encoding="utf-8"))
            diffs = []
            for name, mine in texts.items():
                theirs = node.get(name)
                if not isinstance(theirs, str):
                    diffs.append(f"{name}: no node output")
                    continue
                if mine == theirs:
                    continue
                i = 0
                while i < len(mine) and i < len(theirs) and mine[i] == theirs[i]:
                    i += 1
                diffs.append(f"{name}: diverges at {i} — node {json.dumps(theirs[i:i + 60])} "
                             f"/ python {json.dumps(mine[i:i + 60])}")
            parity = {"ok": not diffs, "diffs": diffs}

    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / "python.json").write_text(json.dumps(texts), encoding="utf-8")

    failed = sum(1 for r in rows if r["status"] == "FAIL")
    gaps = sum(1 for r in rows if r["status"] == "gap")

    def pct(n, d):
        return f"{round(n / d * 100)}%" if d else "n/a"

    print(f"corpus: {len(rows)} fixtures, recall {pct(contain_hit, contain_total)} "
          f"({contain_hit}/{contain_total}), precision {pct(leak_total - leak_hit, leak_total)} "
          f"({leak_total - leak_hit}/{leak_total})")
    for r in rows:
        tag = {"ok": " ok ", "gap": "GAP "}.get(r["status"], "FAIL")
        detail = (f" — {'; '.join(r['problems'])}" + (f" [known gap: {r['gap']}]" if r["gap"] else "")
                  if r["problems"] else f" — {r['chars']} chars")
        print(f"  {tag} {r['file']}{detail}")
    if parity:
        print("parity: node == python" if parity["ok"]
              else f"parity: {len(parity['diffs'])} divergent")
        for d in parity["diffs"]:
            print(f"  DIFF {d}")

    ok = failed == 0 and (parity is None or parity["ok"])
    print(f"PASS: corpus ({len(rows)} fixtures, {gaps} known gap)" if ok else "FAIL: corpus")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
