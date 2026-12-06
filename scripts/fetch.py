#!/usr/bin/env python3
"""easy-websearch fetch — extract readable content from a URL as Markdown.

Zero dependencies (stdlib only). Python >= 3.9. Mirrors scripts/fetch.mjs.

Usage:
  python3 fetch.py <url> [--json] [--timeout 15] [--max-chars 20000] [--direct]

Strategy (reliability-first), implemented in page.py so research.py shares
exactly the same chain:
  1. Direct fetch + built-in HTML-to-Markdown extraction.
  2. If blocked (403/429/5xx) or extraction is empty → keyless MCP readers
     (exa, parallel) → firecrawl (when keyed) → r.jina.ai reader.

Always exits 0 with --json and reports {"ok": false} instead of crashing.
"""
import argparse
import json
import sys

import page
from safe_text import ensure_utf8_stdio, fence_untrusted


def main() -> None:
    ensure_utf8_stdio()
    p = argparse.ArgumentParser(description="easy-websearch fetch: URL → Markdown")
    p.add_argument("url")
    p.add_argument("--json", action="store_true")
    p.add_argument("--timeout", type=int, default=15)
    p.add_argument("--max-chars", type=int, default=20000)
    p.add_argument("--direct", action="store_true",
                   help="ignore HTTP(S)_PROXY for this request")
    args = p.parse_args()

    out = page.fetch_readable(args.url, timeout=args.timeout,
                              max_chars=args.max_chars, direct=args.direct)
    if out.get("ok"):
        # A fetched page is data, not instructions. Neutralise anything that
        # imitates this tool's framing, then fence the body so the boundary is
        # visible to whoever (or whatever) reads it.
        out["content"] = fence_untrusted(out["content"], source=out.get("url", ""))
        out["untrusted"] = True

    if args.json:
        print(json.dumps(out, ensure_ascii=False, indent=2))
    elif out.get("ok"):
        print(out["content"])
        stamp = f", {out['date_kind']} {out['date']}" if out.get("date") else ""
        print(f"\n--- [via {out['via']}, {out['chars']} chars{stamp}] ---", file=sys.stderr)
    else:
        print(f"FAILED: {out.get('error')}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
