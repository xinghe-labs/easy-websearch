/**
 * The engine registry: what exists, what it needs, and which pool it belongs to.
 * `--help`, `doctor`, the MCP server and the search pipeline all read their view
 * of "what engines are there" from here, so the answer cannot differ per
 * surface.
 */
import{  buildExtraEngines } from "../extra-engines.mjs";
import{  fetchText, parseJson } from "../http.mjs";
import {
  engineDDG, engineBing, engineBaidu, engineSogouWeb, engineSo360, engineSogouWeixin,
  engineBingNews,
} from "./scrape.mjs";
import {
  engineBrave, engineTavily, engineSerper, engineParallelMcp, engineDegoog,
  engineDeepwiki, engineContext7, engineExaMcp, engineExa, engineAnysearch,
  engineKeenable, engineFirecrawl, engineBocha, engineMetaso, engineLinkup,
  engineOllama, engineSearxng, engineWikipedia, engineStackExchange, engineHn,
  engineGithub, engineJuejin, engineArxiv, engineMwmbl, engineCSDN, engineOpenAlex,
  engineCrossref, enginePubMed, engineHuggingFace, engineGoogleCse,
  engineSemanticScholar, engineGitee,
} from "./api.mjs";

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
const ENGINES = {
  ddg: engineDDG,
  bing: engineBing,
  baidu: engineBaidu,
  sogouweb: engineSogouWeb,
  so360: engineSo360,
  brave: { fn: engineBrave, key: "BRAVE_API_KEY" },
  tavily: { fn: engineTavily, key: "TAVILY_API_KEY" },
  serper: { fn: engineSerper, key: "SERPER_API_KEY" },
  exa: { fn: engineExa, key: "EXA_API_KEY" },
  // Keyless Exa MCP (free tier) — the backend the built-in web_search uses.
  examcp: { fn: engineExaMcp, key: null },
  // Keyless Parallel MCP (free tier) — page excerpts, like examcp.
  parallelmcp: { fn: engineParallelMcp, key: null },
  // Keyless MCP verticals: repo Q&A and library docs (auto tier).
  deepwiki: { fn: engineDeepwiki, key: null, auto: true },
  context7: { fn: engineContext7, key: null, auto: true },
  // Keyless degoog public instance — Google results.
  degoog: { fn: engineDegoog, key: null },
  firecrawl: { fn: engineFirecrawl, key: "FIRECRAWL_API_KEY", optionalKey: true, keyedDefault: true },
  bocha: { fn: engineBocha, key: "BOCHA_API_KEY" },
  metaso: { fn: engineMetaso, key: "METASO_API_KEY" },
  linkup: { fn: engineLinkup, key: "LINKUP_API_KEY" },
  ollama: { fn: engineOllama, key: "OLLAMA_API_KEY" },
  searxng: { fn: engineSearxng, key: "SEARXNG_BASE_URL", setup: "instance" },
  // ── Vertical engines (official keyless APIs) — auto tier ──
  wikipedia: { fn: engineWikipedia, key: null, auto: true },
  stackexchange: { fn: engineStackExchange, key: null, auto: true },
  github: { fn: engineGithub, key: null, auto: true },
  bingnews: { fn: engineBingNews, key: null, auto: true },
  semanticscholar: { fn: engineSemanticScholar, key: "S2_API_KEY", optionalKey: true, auto: true },
  gitee: { fn: engineGitee, key: "GITEE_TOKEN", auto: true },
  hn: { fn: engineHn, key: null, auto: true },
  juejin: { fn: engineJuejin, key: null, auto: true },
  arxiv: { fn: engineArxiv, key: null, auto: true },
  mwmbl: { fn: engineMwmbl, key: null },
  // ── Academic / registry (official keyless APIs) — auto tier ──
  csdn: { fn: engineCSDN, key: null, auto: true },
  openalex: { fn: engineOpenAlex, key: null, auto: true },
  crossref: { fn: engineCrossref, key: null, auto: true },
  pubmed: { fn: enginePubMed, key: null, auto: true },
  googlecse: { fn: engineGoogleCse, key: "GOOGLE_API_KEY" },
  huggingface: { fn: engineHuggingFace, key: null, auto: true },
  // Keyless backup engines: anonymous quotas are low, so they stay OFF by
  // default. Opt in via --engine or the EASY_WEB_SEARCH_ENGINES env var.
  anysearch: { fn: engineAnysearch, key: "ANYSEARCH_API_KEY", optionalKey: true, backup: true },
  keenable: { fn: engineKeenable, key: "KEENABLE_API_KEY", optionalKey: true, backup: true },
  // Keyless vertical engine (WeChat articles only) — opt-in like backups.
  sogouweixin: { fn: engineSogouWeixin, key: null, backup: true },
};
const BACKUP_ENGINES_ENV = "EASY_WEB_SEARCH_ENGINES";
function isEngineAvailable(name) {
  const e = ENGINES[name];
  if (!e) return false;
  if (typeof e === "function") return true; // baseline
  // A keyed engine needs its key. Keyed-default engines additionally stay out
  // of the default pool while only their tiny anonymous tier is available.
  if (!e.key || process.env[e.key]) return true;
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

// Key-gated providers live in their own module to keep this file navigable.
Object.assign(ENGINES, buildExtraEngines({ fetchText, parseJson }));

export{  ENGINES, BACKUP_ENGINES_ENV, engineTier, isEngineAvailable, isDefaultPoolEngine, availableEngines };
