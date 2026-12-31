#!/usr/bin/env python3
"""easy-websearch fetch — extract readable content from a URL as Markdown.

Zero dependencies (stdlib only). Python >= 3.9. Mirrors scripts/fetch.mjs.

Usage:
  python3 fetch.py <url> [--json] [--timeout 15] [--max-chars 20000] [--read-only] [--direct] [--allow-private]

Strategy (reliability-first), implemented in page.py so research.py shares
exactly the same chain:
  1. Direct fetch + built-in HTML-to-Markdown extraction.
  2. If blocked (403/429/5xx) or extraction is empty → keyless MCP readers
     (exa, parallel) → firecrawl (when keyed) → r.jina.ai reader.

Always exits 0 with --json and reports {"ok": false} instead of crashing.
"""
import argparse
import json
import os
import sys

import page
from cli import add_timeout_argument, parse_unsigned_integer
from safe_text import ensure_utf8_stdio, fence_untrusted


def build_parser() -> argparse.ArgumentParser:
    """Import-safe parser: importing this module must never parse a foreign argv."""
    p = argparse.ArgumentParser(description="easy-websearch fetch: URL → Markdown")
    p.add_argument("url")
    p.add_argument("--json", action="store_true")
    add_timeout_argument(p, default=15)
    p.add_argument("--max-chars", type=parse_unsigned_integer, default=20000)
    p.add_argument("--read-only", action="store_true",
                   help="disable page caching and cooldown/state writes")
    p.add_argument("--direct", action="store_true",
                   help="ignore HTTP(S)_PROXY for this request")
    p.add_argument("--allow-private", action="store_true",
                   help="allow localhost/private addresses (SSRF guard off for this request)")
    return p


def main() -> None:
    ensure_utf8_stdio()
    args = build_parser().parse_args()
    # The SSRF guard reads this env var at call time; setting it here keeps the
    # flag scoped to this process.
    if args.allow_private:
        os.environ["EASY_WEB_SEARCH_ALLOW_PRIVATE"] = "1"
    if args.read_only:
        os.environ["EASY_WEB_SEARCH_READ_ONLY"] = "1"
        os.environ["EASY_WEB_SEARCH_NO_CACHE"] = "1"

    out = page.fetch_readable(args.url, timeout=args.timeout_limit,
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
