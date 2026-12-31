/**
 * The engine registry: what exists, what it needs, and which pool it belongs to.
 * `--help`, `doctor`, the MCP server and the search pipeline all read their view
 * of "what engines are there" from here, so the answer cannot differ per
 * surface.
 *
 * Metadata (key name, pool flags) lives in `catalog.json`, not here: the Python
 * twin reads the same file, so an engine cannot be "keyless" on one runtime and
 * "needs EXA_API_KEY" on the other. This module only binds names to functions.
 */
import{  readFileSync } from "node:fs";
import{  buildExtraEngines } from "../extra-engines.mjs";
import{  fetchText, parseJson } from "../http.mjs";
import { resolveKeys } from "../cooldown.mjs";
import {
  engineDDG, engineBing, engineBaidu, engineSogouWeb, engineSo360, engineSogouWeixin,
  engineBingNews, engineGoogleNews, engineShenma, engineToutiao,
} from "./scrape.mjs";
import {
  engineBrave, engineTavily, engineSerper, engineParallelMcp, engineDegoog,
  engineDeepwiki, engineContext7, engineExaMcp, engineExa, engineAnysearch,
  engineKeenable, engineFirecrawl, engineBocha, engineMetaso, engineLinkup,
  engineOllama, engineSearxng, engineWikipedia, engineStackExchange, engineHn,
  engineGithub, engineJuejin, engineArxiv, engineMwmbl, engineCSDN, engineOpenAlex,
  engineCrossref, enginePubMed, engineHuggingFace, engineGoogleCse,
  engineSemanticScholar, engineGitee,
  engineMdn, engineOsv, engineNpm, engineCrates, engineDockerhub, engineDevto,
  engineZenodo, engineDoaj, engineArchive,
  engineBilibili, engineGitlab, engineGopkg, engineMaven, engineNuget,
  engineRubygems, enginePackagist, engineCdnjs, engineArtifacthub,
  engineEuropepmc, engineOpenlibrary, engineScaff, engineContextdev,
} from "./api.mjs";

/** Baseline engines: no credential, no pool flag, always on. */
const BASE_FNS = {
  ddg: engineDDG,
  bing: engineBing,
  baidu: engineBaidu,
  sogouweb: engineSogouWeb,
  so360: engineSo360,
  degoog: engineDegoog,
  examcp: engineExaMcp,
  parallelmcp: engineParallelMcp,
  mwmbl: engineMwmbl,
  // Keyed engines whose request shape is simple enough to live in api.mjs.
  brave: engineBrave,
  tavily: engineTavily,
  serper: engineSerper,
  exa: engineExa,
  firecrawl: engineFirecrawl,
  bocha: engineBocha,
  metaso: engineMetaso,
  linkup: engineLinkup,
  ollama: engineOllama,
  searxng: engineSearxng,
  // Verticals (official keyless APIs, auto tier).
  deepwiki: engineDeepwiki,
  context7: engineContext7,
  wikipedia: engineWikipedia,
  stackexchange: engineStackExchange,
  github: engineGithub,
  bingnews: engineBingNews,
  googlenews: engineGoogleNews,
  semanticscholar: engineSemanticScholar,
  gitee: engineGitee,
  hn: engineHn,
  juejin: engineJuejin,
  arxiv: engineArxiv,
  csdn: engineCSDN,
  openalex: engineOpenAlex,
  crossref: engineCrossref,
  pubmed: enginePubMed,
  googlecse: engineGoogleCse,
  huggingface: engineHuggingFace,
  anysearch: engineAnysearch,
  keenable: engineKeenable,
  sogouweixin: engineSogouWeixin,
  // Keyless vertical APIs (official JSON endpoints, auto tier).
  mdn: engineMdn,
  osv: engineOsv,
  npm: engineNpm,
  crates: engineCrates,
  dockerhub: engineDockerhub,
  devto: engineDevto,
  zenodo: engineZenodo,
  doaj: engineDoaj,
  archive: engineArchive,
  // Keyless vertical APIs, 2026-12 batch (auto tier).
  bilibili: engineBilibili,
  gitlab: engineGitlab,
  gopkg: engineGopkg,
  maven: engineMaven,
  nuget: engineNuget,
  rubygems: engineRubygems,
  packagist: enginePackagist,
  cdnjs: engineCdnjs,
  artifacthub: engineArtifacthub,
  europepmc: engineEuropepmc,
  openlibrary: engineOpenlibrary,
  // Keyless general-search backups (opt-in tier).
  scaff: engineScaff,
  contextdev: engineContextdev,
  shenma: engineShenma,
  toutiao: engineToutiao,
};

const CATALOG_URL = new URL("./catalog.json", import.meta.url);
let CATALOG;
try {
  CATALOG = JSON.parse(readFileSync(CATALOG_URL, "utf8"));
} catch (err) {
  // Import-time load: a missing or malformed catalog means the install is
  // broken, so name the file and the fix instead of a bare parse error.
  throw new Error(
    "engine catalog unreadable at " + CATALOG_URL.pathname + " (" + err.message + "). " +
    "Reinstall the package, or restore scripts/engines/catalog.json from git.",
  );
}
export{  CATALOG };

/**
 * Bind one catalog row to its implementation. A row with no metadata at all
 * stays a bare function — `engineTier` reads that as "always available", and
 * keeping the shape means every existing caller keeps working.
 */
function bind(name, meta, fn) {
  if (!fn) throw new Error("catalog lists engine '" + name + "' but no function is registered");
  const fields = Object.keys(meta);
  if (!fields.length) return fn;
  return{  fn, ...meta };
}

function buildEngines() {
  // Key-gated providers live in their own module to keep this file navigable.
  // They carry their own metadata inline; the catalog is still the authority,
  // so a disagreement is a programming error and fails loudly at import
  // instead of silently making the two runtimes disagree.
  const extra = buildExtraEngines({ fetchText, parseJson });
  const engines = {};
  for (const [name, meta] of Object.entries(CATALOG)) {
    const fn = BASE_FNS[name] ?? extra[name]?.fn;
    if (!fn) throw new Error("catalog lists engine '" + name + "' but no function is registered");
    if (extra[name]) assertExtraMatches(name, extra[name], meta);
    engines[name] = bind(name, meta, fn);
  }
  const orphans = [...Object.keys(BASE_FNS), ...Object.keys(extra)]
    .filter((name) => !CATALOG[name]);
  if (orphans.length) {
    throw new Error("engine(s) implemented but missing from catalog.json: " + orphans.join(", "));
  }
  return engines;
}

function assertExtraMatches(name, impl, meta) {
  const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  if (!same(impl.key, meta.key) || !same(impl.extraKeys, meta.extraKeys)) {
    throw new Error(
      "engine '" + name + "' disagrees with catalog.json: implementation has key=" +
      String(impl.key) + " extraKeys=" + JSON.stringify(impl.extraKeys ?? null) +
      ", catalog has key=" + String(meta.key) + " extraKeys=" + JSON.stringify(meta.extraKeys ?? null),
    );
  }
}

const ENGINES = buildEngines();

function engineTier(name) {
  if (typeof ENGINES[name] === "function") return "always";
  const e = ENGINES[name];
  if (e.backup) return "opt-in";
  // A self-hosted instance or a local CLI is a *prerequisite*, not a
  // credential: telling someone to "apply for a key" for SEARXNG_BASE_URL is
  // advice they cannot follow. Keep the two apart in every surface that shows
  // a tier (--help grouping, engine_status, doctor).
  if (e.setup === "instance") return "self-hosted";
  if (e.setup === "cli") return "local cli";
  if (e.key && (!e.optionalKey || e.keyedDefault)) return "need a key";
  if (e.auto) return "on intent";
  return "always";
}
const BACKUP_ENGINES_ENV = "EASY_WEB_SEARCH_ENGINES";
function isEngineAvailable(name) {
  const e = ENGINES[name];
  if (!e) return false;
  if (typeof e === "function") return true; // baseline
  if (e.setup === "instance") return Boolean(process.env[e.key]);
  // A keyed engine needs its key. Keyed-default engines additionally stay out
  // of the default pool while only their tiny anonymous tier is available.
  if (!e.key || resolveKeys(name, e.key).length > 0) return true;
  return Boolean(e.optionalKey) && !e.keyedDefault;
}
function isDefaultPoolEngine(name) {
  if (engineTier(name) === "on intent" || engineTier(name) === "opt-in") return false;
  return isEngineAvailable(name);
}
function availableEngines(filter) {
  if (filter) {
    return filter.split(",").map((s) => s.trim()).filter((name) => !!ENGINES[name]);
  }
  const engines = Object.keys(ENGINES).filter(isDefaultPoolEngine);
  // Opt-in backups via env (comma-separated), e.g. EASY_WEB_SEARCH_ENGINES=anysearch,keenable
  const optIn = (process.env[BACKUP_ENGINES_ENV] || "")
    .split(",").map((s) => s.trim()).filter((name) => ENGINES[name] && ENGINES[name].backup);
  for (const name of optIn) if (!engines.includes(name)) engines.push(name);
  return engines.filter(isEngineAvailable);
}

export{  ENGINES, BACKUP_ENGINES_ENV, engineTier, isEngineAvailable, isDefaultPoolEngine, availableEngines };
