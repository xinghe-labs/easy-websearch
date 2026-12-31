/**
 * Query shaping and intent routing. Pure functions over a query string plus the
 * engine names they should wake up — no network, no registry, so this stays
 * testable without a fixture.
 */
import { readFileSync } from "node:fs";
import { identifyQuery } from "./identifiers.mjs";
import { resolveKeys } from "./cooldown.mjs";

const ROUTING_URL = new URL("./routing.json", import.meta.url);
let ROUTING;
try {
  ROUTING = JSON.parse(readFileSync(ROUTING_URL, "utf8"));
} catch (err) {
  throw new Error(
    "routing table unreadable at " + ROUTING_URL.pathname + " (" + err.message + "). " +
    "Reinstall the package, or restore scripts/routing.json from git.",
  );
}

const BARE_REPO_RE = new RegExp(ROUTING.bareRepoPattern);
const BARE_REPO_STOPWORDS = new Set(ROUTING.bareRepoStopwords);
const VERTICAL_DOMAINS = ROUTING.verticalDomains;
const COMPILED_RULES = ROUTING.rules.map((rule) => ({
  ...rule,
  patterns: rule.all.map((p) => new RegExp(p)),
}));

function buildQuery(args) {
  let q = args.query;
  const sites = (args.site || []).filter(Boolean);
  if (sites.length === 1) q += ` site:${sites[0]}`;
  else if (sites.length > 1) q += ` (${sites.map((s) => `site:${s}`).join(" OR ")})`;
  for (const s of args.excludeSite || []) q += ` -site:${s}`;
  return q.trim();
}
function extractIntlQuery(query) {
  const runs = query.match(/[A-Za-z][A-Za-z0-9+#.\\/_ -]{2,}/g) || [];
  const cleaned = runs.map((r) => r.trim()).filter((r) => r.length >= 3);
  if (!cleaned.length) return query;
  return cleaned.sort((a, b) => b.length - a.length)[0];
}
const ROTATION_BUDGET = 2;
function rotationDeadline(ctx) {
  return Date.now() + ctx.timeout * ROTATION_BUDGET;
}
function rotationExpired(deadline) {
  return Date.now() >= deadline;
}
function routeIdentifier(ident) {
  return [...(ROUTING.identifierRoutes[ident.kind] || ROUTING.identifierRoutes.default)];
}

function normDomain(d) {
  return String(d || "").toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, "");
}

function domainOverlaps(a, b) {
  return a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`);
}

function filterRoutedBySite(engines, query) {
  const sites = [];
  const excluded = [];
  for (const m of String(query || "").matchAll(/(?:^|[\s(])(-?)site:([^\s)]+)/gi)) {
    const d = normDomain(m[2]);
    if (!d) continue;
    (m[1] ? excluded : sites).push(d);
  }
  if (!sites.length && !excluded.length) return engines;
  return engines.filter((name) => {
    const domains = VERTICAL_DOMAINS[name];
    if (!domains) return true;
    if (sites.length && !domains.some((vd) => sites.some((s) => domainOverlaps(vd, s)))) return false;
    if (excluded.length && domains.every((vd) => excluded.some((ex) => vd === ex || vd.endsWith(`.${ex}`)))) return false;
    return true;
  });
}

function routeAuto(query) {
  const add = [];
  // A query that IS an identifier is a resolver lookup: route to the engines
  // that can answer it exactly and skip keyword routing, which would otherwise
  // fire on words inside the id or on the topic of the paper.
  const ident = identifyQuery(query);
  // Keep the full identifier intact: `extractIntlQuery` starts on an ASCII
  // letter and would strip `10.1038/` off a DOI before Crossref/OpenAlex see it.
  if (ident) return { engines: filterRoutedBySite(routeIdentifier(ident), query), intlQuery: query.trim() };
  const q = query.toLowerCase();
  const qTrim = q.trim();
  const bareRepo = BARE_REPO_RE.test(qTrim) && !BARE_REPO_STOPWORDS.has(qTrim);
  for (const rule of COMPILED_RULES) {
    const matched = (rule.bareRepo && bareRepo) || rule.patterns.every((re) => re.test(q));
    if (!matched) continue;
    add.push(...rule.engines);
    if (rule.envEngines) {
      for (const [envVar, extra] of Object.entries(rule.envEngines)) {
        for (const name of extra) {
          if (resolveKeys(name, envVar).length) add.push(name);
        }
      }
    }
  }
  return { engines: filterRoutedBySite(add, query), intlQuery: extractIntlQuery(query) };
}
export {
  ROUTING, buildQuery, extractIntlQuery, rotationDeadline, rotationExpired,
  routeIdentifier, routeAuto,
};
