"""The engine registry: what exists, what it needs, and which pool it belongs to.

Mirrors engines/registry.mjs. `--help`, `doctor`, `research` and the search
pipeline all read their view of "what engines are there" from here, so the answer
cannot differ per surface.

Metadata (key name, pool flags) lives in `catalog.json`, not here: the Python
twin reads the same file, so an engine cannot be "keyless" on one runtime and
"needs EXA_API_KEY" on the other. This module only binds names to functions.
"""
import json
import os

from cooldown import resolve_keys
from extra_engines import build_extra_engines
from http_io import http_text, parse_json

from .api import (
    engine_anysearch,
    engine_archive,
    engine_artifacthub,
    engine_arxiv,
    engine_bilibili,
    engine_bocha,
    engine_brave,
    engine_cdnjs,
    engine_context7,
    engine_contextdev,
    engine_crates,
    engine_crossref,
    engine_csdn,
    engine_deepwiki,
    engine_degoog,
    engine_devto,
    engine_dockerhub,
    engine_doaj,
    engine_europepmc,
    engine_exa,
    engine_examcp,
    engine_firecrawl,
    engine_gitee,
    engine_github,
    engine_gitlab,
    engine_google_cse,
    engine_gopkg,
    engine_hn,
    engine_huggingface,
    engine_juejin,
    engine_keenable,
    engine_linkup,
    engine_maven,
    engine_mdn,
    engine_metaso,
    engine_mwmbl,
    engine_npm,
    engine_nuget,
    engine_ollama,
    engine_openalex,
    engine_openlibrary,
    engine_osv,
    engine_packagist,
    engine_parallel_mcp,
    engine_pubmed,
    engine_rubygems,
    engine_scaff,
    engine_searxng,
    engine_semantic_scholar,
    engine_serper,
    engine_stack_exchange,
    engine_tavily,
    engine_wikipedia,
    engine_zenodo,
)
from .scrape import (
    engine_baidu,
    engine_bing,
    engine_bing_news,
    engine_ddg,
    engine_google_news,
    engine_shenma,
    engine_so360,
    engine_sogou_web,
    engine_sogou_weixin,
    engine_toutiao,
)

BACKUP_ENGINES_ENV = "EASY_WEB_SEARCH_ENGINES"

# (name, engine_fn, env_key, flags): baseline engines run by default; keyed
# engines join when their key exists; backup engines also need an explicit
# opt-in (--engine or EASY_WEB_SEARCH_ENGINES) because anonymous quotas are low.
# Implementations only. Metadata (key name, pool flags, prerequisites) lives in
# engines/catalog.json, shared with the Node twin, so an engine cannot be
# "keyless" here and "needs EXA_API_KEY" there.
_ENGINE_FNS = {
    "ddg": engine_ddg,
    "bing": engine_bing,
    "brave": engine_brave,
    "tavily": engine_tavily,
    "serper": engine_serper,
    "exa": engine_exa,
    "examcp": engine_examcp,
    "parallelmcp": engine_parallel_mcp,
    "deepwiki": engine_deepwiki,
    "context7": engine_context7,
    "degoog": engine_degoog,
    "firecrawl": engine_firecrawl,
    "bocha": engine_bocha,
    "metaso": engine_metaso,
    "linkup": engine_linkup,
    "ollama": engine_ollama,
    "searxng": engine_searxng,
    "wikipedia": engine_wikipedia,
    "stackexchange": engine_stack_exchange,
    "github": engine_github,
    "bingnews": engine_bing_news,
    "googlenews": engine_google_news,
    "semanticscholar": engine_semantic_scholar,
    "gitee": engine_gitee,
    "hn": engine_hn,
    "juejin": engine_juejin,
    "arxiv": engine_arxiv,
    "mwmbl": engine_mwmbl,
    "csdn": engine_csdn,
    "openalex": engine_openalex,
    "crossref": engine_crossref,
    "pubmed": engine_pubmed,
    "googlecse": engine_google_cse,
    "huggingface": engine_huggingface,
    "baidu": engine_baidu,
    "sogouweb": engine_sogou_web,
    "so360": engine_so360,
    "sogouweixin": engine_sogou_weixin,
    "anysearch": engine_anysearch,
    "keenable": engine_keenable,
    # Keyless vertical APIs (official JSON endpoints, auto tier).
    "mdn": engine_mdn,
    "osv": engine_osv,
    "npm": engine_npm,
    "crates": engine_crates,
    "dockerhub": engine_dockerhub,
    "devto": engine_devto,
    "zenodo": engine_zenodo,
    "doaj": engine_doaj,
    "archive": engine_archive,
    # Keyless vertical APIs, 2026-12 batch (auto tier).
    "bilibili": engine_bilibili,
    "gitlab": engine_gitlab,
    "gopkg": engine_gopkg,
    "maven": engine_maven,
    "nuget": engine_nuget,
    "rubygems": engine_rubygems,
    "packagist": engine_packagist,
    "cdnjs": engine_cdnjs,
    "artifacthub": engine_artifacthub,
    "europepmc": engine_europepmc,
    "openlibrary": engine_openlibrary,
    # Keyless general-search backups (opt-in tier).
    "scaff": engine_scaff,
    "contextdev": engine_contextdev,
    "shenma": engine_shenma,
    "toutiao": engine_toutiao,
}
# Key-gated providers live in their own module to keep this file navigable.
_EXTRA = build_extra_engines(http_text, parse_json)
_ENGINE_FNS.update({_name: _entry["fn"] for _name, _entry in _EXTRA.items()})

_CATALOG_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "catalog.json")
# Import-time load: a missing or malformed catalog means the install is
# broken, so say which file and how to fix it instead of a bare traceback.
try:
    with open(_CATALOG_PATH, encoding="utf-8") as _fh:
        _CATALOG = json.load(_fh)
except (OSError, ValueError) as _exc:
    raise RuntimeError(
        "engine catalog unreadable at " + _CATALOG_PATH + " (" + str(_exc) + "). "
        "Reinstall the package, or restore scripts/engines/catalog.json from git."
    ) from _exc

# Public name for the raw catalog rows (engine name -> metadata), so callers do
# not reach into the private alias.
CATALOG = _CATALOG


def _flags_for(meta):
    """Translate one catalog row into the flag names this runtime uses."""
    flags = set()
    if meta.get("optionalKey"):
        flags.add("optional_key")
    if meta.get("keyedDefault"):
        flags.add("keyed_default")
    if meta.get("auto"):
        flags.add("auto")
    if meta.get("backup"):
        flags.add("backup")
    setup = meta.get("setup")
    if setup == "instance":
        flags.add("setup_instance")
    elif setup == "cli":
        flags.add("setup_cli")
    return frozenset(flags)


# (name, engine_fn, env_key, flags): baseline engines run by default; keyed
# engines join when their key exists; backup engines also need an explicit
# opt-in (--engine or EASY_WEB_SEARCH_ENGINES) because anonymous quotas are low.
ENGINES = {}
# Some engines need more than their key (yandex wants the billing folder too);
# those prerequisites are kept beside the registry so doctor and the default
# pool agree on what "configured" means.
ENGINE_EXTRA_KEYS = {}
for _name, _meta in _CATALOG.items():
    _fn = _ENGINE_FNS.get(_name)
    if _fn is None:
        raise RuntimeError("catalog lists engine " + repr(_name) + " but no function is registered")
    ENGINES[_name] = (_fn, _meta.get("key"), _flags_for(_meta))
    if _meta.get("extraKeys"):
        ENGINE_EXTRA_KEYS[_name] = tuple(_meta["extraKeys"])

_ORPHANS = sorted(set(_ENGINE_FNS) - set(_CATALOG))
if _ORPHANS:
    raise RuntimeError("engine(s) implemented but missing from catalog.json: " + ", ".join(_ORPHANS))


# Extra engines carry their own metadata inline; the catalog is still the
# authority, so a disagreement is a programming error and fails loudly at import
# instead of silently making the two runtimes disagree.
def _assert_extra_matches(name, impl, meta):
    """Fail loudly when a module-local engine contradicts the catalog.

    extra_engines.py spells the prerequisite list `extra_keys`; the catalog
    spells it `extraKeys`. Compare the two, and compare the key too, so a
    renamed credential cannot make doctor and --help disagree with the runtime.
    """
    if impl.get("key") != meta.get("key") \
            or tuple(impl.get("extra_keys") or ()) != tuple(meta.get("extraKeys") or ()):
        raise RuntimeError(
            "engine " + repr(name) + " disagrees with catalog.json: implementation has key="
            + repr(impl.get("key")) + " extra_keys=" + repr(impl.get("extra_keys"))
            + ", catalog has key=" + repr(meta.get("key"))
            + " extraKeys=" + repr(meta.get("extraKeys")))


for _name, _impl in _EXTRA.items():
    if _name in _CATALOG:
        _assert_extra_matches(_name, _impl, _CATALOG[_name])


def engine_tier(name: str) -> str:
    """Which tier an engine belongs to, from its registry entry alone.

    Drives both --help grouping and the default pool, so the help text cannot
    drift from what actually runs.
    """
    _, key, flags = ENGINES[name]
    if "backup" in flags:
        return "opt-in"
    # A self-hosted instance or a local CLI is a *prerequisite*, not a
    # credential: "apply for a key" is advice you cannot follow for a base URL.
    # Keep them out of the keyed tier in every surface that shows a tier.
    if "setup_instance" in flags:
        return "self-hosted"
    if "setup_cli" in flags:
        return "local cli"
    if key and ("optional_key" not in flags or "keyed_default" in flags):
        return "need a key"
    if "auto" in flags:
        return "on intent"
    return "always"


def engine_groups() -> dict:
    """Grouped engine names for --help, derived from the registry."""
    groups = {"always": [], "on intent": [], "opt-in": [],
              "self-hosted": [], "local cli": [], "need a key": []}
    for name in ENGINES:
        groups[engine_tier(name)].append(name)
    return groups


def engine_keys(name, env):
    """Return this engine's credentials, preferring its named key pool."""
    _, key, flags = ENGINES[name]
    if not key or "setup_instance" in flags:
        return []
    return resolve_keys(name, key, env)


def _engine_usable(name, env) -> bool:
    """Can this engine actually run right now? (key present, or keyless/optional)"""
    _, key, flags = ENGINES[name]
    # A prerequisite that is not the key (yandex's billing folder) counts the
    # same as a missing key: the engine cannot answer without it.
    for extra in ENGINE_EXTRA_KEYS.get(name, ()):
        if not env.get(extra):
            return False
    if key is None:
        return True
    if "setup_instance" in flags:
        return bool(env.get(key))
    if engine_keys(name, env):
        return True
    # A keyed engine needs its key. Keyed-default engines additionally stay out
    # of the default pool while only their tiny anonymous tier is available.
    return "optional_key" in flags and "keyed_default" not in flags


def available_engines(filter_str, env):
    if filter_str:
        names = [s.strip() for s in filter_str.split(",") if s.strip()]
        return [(n, ENGINES[n][0]) for n in names if n in ENGINES]

    engines = [name for name in ENGINES
               if engine_tier(name) not in ("on intent", "opt-in") and _engine_usable(name, env)]
    # Opt-in backups via env (comma-separated), e.g. EASY_WEB_SEARCH_ENGINES=anysearch,keenable
    opt_in = [s.strip() for s in os.environ.get(BACKUP_ENGINES_ENV, "").split(",")
              if s.strip() in ENGINES and "backup" in ENGINES[s.strip()][2]]
    for name in opt_in:
        if name not in engines:
            engines.append(name)
    return [(name, ENGINES[name][0]) for name in engines if _engine_usable(name, env)]
