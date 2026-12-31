"""The CLI surface: flags, help text, engine suggestions, key aliases.

Mirrors scripts/cli.mjs. Every engine name and tier shown in `--help` comes from
the registry, so the help text cannot drift from what actually runs.
"""
from __future__ import annotations

import argparse
import json
import math
import os
import re

from engines.registry import ENGINES, engine_groups
from time_range import parse_time_range

# Env aliases: the same key is often exported under a different name than the
# one we read (KIMI_API_KEY vs MOONSHOT_API_KEY, GOOGLE_CSE_API_KEY vs
# GOOGLE_API_KEY). Copying the alias onto the canonical name when the canonical
# one is unset keeps availability checks, doctor and the engine itself in
# agreement — otherwise doctor says "no key" while the user's key sits in the
# shell under the other name.
KEY_ALIASES = {
    "MOONSHOT_API_KEY": ("KIMI_API_KEY",),
    "GOOGLE_API_KEY": ("GOOGLE_CSE_API_KEY",),
    "S2_API_KEY": ("SEMANTIC_SCHOLAR_API_KEY",),
}


def apply_key_aliases(env=None):
    env = os.environ if env is None else env
    for canonical, aliases in KEY_ALIASES.items():
        if env.get(canonical):
            continue
        found = next((alias for alias in aliases if env.get(alias)), None)
        if found:
            env[canonical] = env[found]


apply_key_aliases()

# Academic indexes only pay off for academic questions. For everything else they
# answer a multi-word query with one keyword and inject unrelated papers
# (measured: "webgpu 浏览器支持情况" returned a Selenium VS-Code paper and a
# campus-tour paper). Their contribution is halved unless the query looks
# academic — coverage kept, dominance removed.


ENGINE_ALIASES = {
    "duckduckgo": "ddg", "ddg_html": "ddg", "ddg_lite": "ddg",
    "google": "serper", "googlesearch": "serper",
    "sogou": "sogouweb", "sogou_web": "sogouweb", "360": "so360", "so": "so360",
    "baidu_search": "baidu", "bing_cn": "bing", "bingcn": "bing",
    "gh": "github", "wiki": "wikipedia",
    "hf": "huggingface", "s2": "semanticscholar", "semantischolar": "semanticscholar",
    "exa_mcp": "examcp", "parallel_mcp": "parallelmcp", "para": "parallel",
    "context7_docs": "context7", "deepwiki_mcp": "deepwiki",
    "brave_search": "brave", "tavily_search": "tavily", "firecrawl_search": "firecrawl",
}

# Shared with cli.mjs: 2,147,483,000 ms stays inside a 32-bit millisecond timer
# (Node's setTimeout overflows to 1 ms above 2^31-1) and inside settimeout().
MAX_TIMEOUT_SECONDS = 2_147_483


def resolve_engine_name(raw: str) -> str | None:
    n = (raw or "").strip().lower()
    if n in ENGINES:
        return n
    alias = ENGINE_ALIASES.get(n)
    return alias if alias in ENGINES else None


def suggest_engine(raw: str) -> str | None:
    """Cheap edit distance — only used for a \"did you mean …\" hint."""
    n = (raw or "").strip().lower()

    def dist(a: str, b: str) -> int:
        prev = list(range(len(b) + 1))
        for i, ca in enumerate(a, 1):
            cur = [i]
            for j, cb in enumerate(b, 1):
                cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (ca != cb)))
            prev = cur
        return prev[-1]

    best, best_d = None, 10 ** 9
    for name in ENGINES:
        d = dist(n, name)
        if d < best_d:
            best, best_d = name, d
    return best if best_d <= max(2, len(n) // 3) else None


def usage_epilog() -> str:
    """Engine grouping for --help, derived from the registry."""
    groups = engine_groups()
    hints = {
        "opt-in": "   (--engine or EASY_WEB_SEARCH_ENGINES)",
        "self-hosted": "   (point the URL at your own instance)",
    }
    labels = {"always": "always on"}
    epilog = "\n".join(f"  {labels.get(label, label):<11} {', '.join(names)}{hints.get(label, '')}"
                       for label, names in groups.items() if names)
    return (f"Engines ({len(ENGINES)} total):\n{epilog}\n\n"
            "Run scripts/doctor.py to check engine health.")


class _CommaAppendAction(argparse.Action):
    """--site a.com,b.com and repeated --site both append to one flat list."""

    def __call__(self, parser, namespace, values, option_string=None):
        current = list(getattr(namespace, self.dest, None) or [])
        current.extend(s.strip() for s in str(values).split(",") if s.strip())
        setattr(namespace, self.dest, current)


class _TimeoutAction(argparse.Action):
    def __call__(self, parser, namespace, values, option_string=None):
        values = min(values, MAX_TIMEOUT_SECONDS)
        setattr(namespace, self.dest, values)
        namespace.timeout_limit = values


def parse_unsigned_integer(value):
    if not re.fullmatch(r"\+?[0-9]+", value.strip()):
        raise argparse.ArgumentTypeError("expected a nonnegative whole number")
    number = int(value)
    if number > (1 << 53) - 1:
        raise argparse.ArgumentTypeError("integer is too large")
    return number


def parse_positive_integer(value):
    number = parse_unsigned_integer(value)
    if number == 0:
        raise argparse.ArgumentTypeError("expected a positive whole number")
    return number


def add_timeout_argument(parser, default=8):
    parser.set_defaults(timeout_limit=None)
    parser.add_argument("--timeout", type=parse_positive_integer, action=_TimeoutAction, default=default,
                        help=f"per-attempt timeout in seconds (default {default})")


def parse_since_flag(value):
    if parse_time_range(value) is None:
        raise argparse.ArgumentTypeError(
            "use a time window such as 7d, week, or a calendar date in YYYY-MM-DD format")
    return value


def parse_days_flag(value: str):
    if not re.fullmatch(r"\+?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?", value.strip()):
        raise argparse.ArgumentTypeError("use a nonnegative number of days, or --since for values like 3d")
    days = float(value)
    if not math.isfinite(days):
        raise argparse.ArgumentTypeError("use a finite number of days")
    return int(days) if days.is_integer() else days


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="easy-websearch: multi-engine web search")
    p.add_argument("query", nargs="+")
    p.add_argument("-n", "--num", type=parse_positive_integer, default=None,
                   help="maximum results, a positive integer (default 10)")
    p.add_argument("--days", type=parse_days_flag, default=None,
                   help="time window in days (fractions allowed)")
    p.add_argument("--since", type=parse_since_flag)
    p.add_argument("--site", action=_CommaAppendAction, default=[])
    p.add_argument("--exclude-site", dest="exclude_site", action=_CommaAppendAction, default=[])
    p.add_argument("--lang", default="")
    p.add_argument("--engine", default="")
    add_timeout_argument(p)
    p.add_argument("--no-cooldown", action="store_true")
    p.add_argument("--read-only", action="store_true",
                   help="disable page caching and cooldown/state writes")
    p.add_argument("--fast", action="store_true",
                   help="return completed results after at most 4s of engine work")
    p.add_argument("--direct", action="store_true",
                   help="bypass any proxy for all engines")
    p.add_argument("--no-dedupe", dest="no_dedupe", action="store_true",
                   help="keep near-duplicate hits (syndicated copies)")
    p.add_argument("--max-per-domain", dest="max_per_domain", type=parse_unsigned_integer, default=None,
                   help="cap hits per site in the head of the list (default 3, 0 = off)")
    p.add_argument("--json", action="store_true")
    p.epilog = usage_epilog()
    return p


def load_config() -> dict:
    """~/.config/easy-websearch/config.json (CLI flags override)."""
    path = os.path.join(
        os.environ.get("XDG_CONFIG_HOME") or os.path.expanduser("~/.config"),
        "easy-websearch", "config.json")
    try:
        # path is derived from XDG_CONFIG_HOME, never user input.
        with open(path, encoding="utf-8-sig") as f:
            cfg = json.load(f)
        return cfg if isinstance(cfg, dict) else {}
    except (OSError, ValueError):
        return {}


def apply_config(args, cfg: dict | None = None):
    """Fold config-file defaults under the flags the user actually passed."""
    cfg = load_config() if cfg is None else cfg
    if not args.lang and cfg.get("lang"):
        args.lang = cfg["lang"]
    if args.num is None:
        args.num = cfg.get("n", 10)
    if args.days is None:
        args.days = cfg.get("days", 0)
    if cfg.get("direct") is True:
        args.direct = True
    if args.timeout_limit is None:
        timeout = cfg.get("timeout")
        if isinstance(timeout, (int, float, str)):
            try:
                seconds = float(parse_days_flag(str(timeout)))
            except (argparse.ArgumentTypeError, ValueError, OverflowError):
                pass
            else:
                if seconds > 0 and math.isfinite(seconds * 1000):
                    args.timeout = min(seconds, MAX_TIMEOUT_SECONDS)
    if not args.engine and cfg.get("engines"):
        args.engine = cfg["engines"]
    # Default 3, config-overridable, flag wins — same precedence as the node twin.
    if args.max_per_domain is None:
        args.max_per_domain = cfg.get("maxPerDomain", 3)
    if cfg.get("noDedupe") is True:
        args.no_dedupe = True
    return args


def resolve_engine_list(raw: str) -> tuple[list[str], list[str]]:
    """Split --engine into (resolved, unknown) using catalog names + aliases."""
    resolved: list[str] = []
    unknown: list[str] = []
    for item in [s.strip() for s in (raw or "").split(",") if s.strip()]:
        name = resolve_engine_name(item)
        if name:
            if name not in resolved:
                resolved.append(name)
        else:
            unknown.append(item)
    return resolved, unknown
