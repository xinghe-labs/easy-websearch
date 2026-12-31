"""Query construction, intent routing and the rotation deadline.

Mirrors scripts/query.mjs.
"""
from __future__ import annotations

import json
import os
import re
import time

from identifiers import identify_query
from cooldown import resolve_keys

_ROUTING_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "routing.json")
try:
    with open(_ROUTING_PATH, encoding="utf-8") as _fh:
        ROUTING = json.load(_fh)
except (OSError, json.JSONDecodeError) as _err:
    raise RuntimeError(
        f"routing table unreadable at {_ROUTING_PATH} ({_err}). "
        "Reinstall the package, or restore scripts/routing.json from git."
    ) from _err

_BARE_REPO_RE = re.compile(ROUTING["bareRepoPattern"])
_BARE_REPO_STOPWORDS = frozenset(ROUTING["bareRepoStopwords"])
_VERTICAL_DOMAINS = {k: tuple(v) for k, v in ROUTING["verticalDomains"].items()}
# JavaScript treats \b as an ASCII word boundary. Scope the flag to boundaries
# so shared patterns can still match Unicode whitespace with \s.
_COMPILED_RULES = [
    {
        "bareRepo": bool(rule.get("bareRepo")),
        "patterns": [re.compile(p.replace(r"\b", r"(?a:\b)")) for p in rule["all"]],
        "engines": list(rule["engines"]),
        "envEngines": rule.get("envEngines") or {},
    }
    for rule in ROUTING["rules"]
]


def build_query(args):
    q = " ".join(args.query) if isinstance(args.query, list) else args.query
    sites = [s for s in (args.site or []) if s]
    if len(sites) == 1:
        q += f" site:{sites[0]}"
    elif len(sites) > 1:
        q += " (" + " OR ".join(f"site:{s}" for s in sites) + ")"
    for s in args.exclude_site or []:
        q += f" -site:{s}"
    return q.strip()


def _extract_intl_query(query: str) -> str:
    """Extract the longest ASCII keyword run."""
    runs = re.findall(r'[A-Za-z][A-Za-z0-9+#./\/_ -]{2,}', query)
    cleaned = [r.strip() for r in runs if len(r.strip()) >= 3]
    return max(cleaned, key=len) if cleaned else query


def route_identifier(ident: dict) -> list[str]:
    """Engines that can answer a whole-query identifier lookup exactly."""
    routes = ROUTING["identifierRoutes"]
    return list(routes.get(ident["kind"], routes["default"]))


def _norm_domain(d: str) -> str:
    s = str(d or "").lower()
    s = re.sub(r"^https?://", "", s)
    s = re.sub(r"^www\.", "", s)
    return s.split("/", 1)[0]


def _domain_overlaps(a: str, b: str) -> bool:
    return a == b or a.endswith("." + b) or b.endswith("." + a)


def _filter_routed_by_site(engines: list[str], query: str) -> list[str]:
    sites, excluded = [], []
    for m in re.finditer(r"(?:^|[\s(])(-?)site:([^\s)]+)", str(query or ""), re.I):
        d = _norm_domain(m.group(2))
        if not d:
            continue
        (excluded if m.group(1) else sites).append(d)
    if not sites and not excluded:
        return engines
    out = []
    for name in engines:
        domains = _VERTICAL_DOMAINS.get(name)
        if not domains:
            out.append(name)
            continue
        if sites and not any(_domain_overlaps(vd, s) for vd in domains for s in sites):
            continue
        if excluded and all(any(vd == ex or vd.endswith("." + ex) for ex in excluded) for vd in domains):
            continue
        out.append(name)
    return out


def route_auto(query: str, env: dict | None = None) -> dict:
    """Query-intent routing: auto tier engines join on strong signals only."""
    # A query that IS an identifier is a resolver lookup: route to the engines
    # that can answer it exactly and skip keyword routing, which would otherwise
    # fire on words inside the id or on the topic of the paper.
    ident = identify_query(query)
    # Keep the full identifier intact: `_extract_intl_query` starts on an ASCII
    # letter and would strip `10.1038/` off a DOI before Crossref/OpenAlex see it.
    if ident:
        return {"engines": _filter_routed_by_site(route_identifier(ident), query),
                "intl_query": query.strip()}
    routed = _route_keywords(query, env)
    routed["engines"] = _filter_routed_by_site(routed["engines"], query)
    return routed


def _route_keywords(query: str, env: dict | None = None) -> dict:
    """Keyword/topic routing — evaluated from the shared scripts/routing.json."""
    add = []
    q = query.lower()
    q_stripped = q.strip()
    bare_repo = bool(_BARE_REPO_RE.fullmatch(q_stripped)) and q_stripped not in _BARE_REPO_STOPWORDS
    for rule in _COMPILED_RULES:
        matched = (rule["bareRepo"] and bare_repo) or all(p.search(q) for p in rule["patterns"])
        if not matched:
            continue
        add.extend(rule["engines"])
        for env_var, extra in rule["envEngines"].items():
            for name in extra:
                if resolve_keys(name, env_var, os.environ if env is None else env):
                    add.append(name)
    return {"engines": add, "intl_query": _extract_intl_query(query)}


# Endpoint rotation gives an engine retries at its own timeout each; without a
# shared budget a dead first endpoint costs the full chain (observed: ddg 3
# endpoints x retry x 8s = 16s wall). The budget caps total wall time per
# engine at timeout x ROTATION_BUDGET, checked before each new attempt.
ROTATION_BUDGET = 2


def _rotation_expired(deadline: float) -> bool:
    return time.time() >= deadline
