/**
 * Query shaping and intent routing. Pure functions over a query string plus the
 * engine names they should wake up — no network, no registry, so this stays
 * testable without a fixture.
 */
import{  identifyQuery } from "./identifiers.mjs";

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
  return ident.kind === "arxiv"
    ? ["arxiv", "semanticscholar", "openalex"]
    : ["crossref", "openalex", "semanticscholar"];
}
const VERTICAL_DOMAINS = {
  github: ["github.com"],
  gitee: ["gitee.com"],
  stackexchange: ["stackoverflow.com", "stackexchange.com", "superuser.com", "serverfault.com"],
  arxiv: ["arxiv.org"],
  pubmed: ["pubmed.ncbi.nlm.nih.gov", "ncbi.nlm.nih.gov"],
  wikipedia: ["wikipedia.org"],
  hn: ["news.ycombinator.com"],
  juejin: ["juejin.cn"],
  csdn: ["csdn.net"],
  huggingface: ["huggingface.co"],
  deepwiki: ["deepwiki.com"],
  context7: ["context7.com"],
  // Keyless vertical APIs — mapped so `site:` filtering can drop a vertical
  // whose index cannot be on the requested domain (e.g. site:crates.io).
  mdn: ["developer.mozilla.org"],
  npm: ["npmjs.com", "npmjs.org"],
  crates: ["crates.io"],
  dockerhub: ["hub.docker.com", "docker.com"],
  devto: ["dev.to"],
  zenodo: ["zenodo.org"],
  doaj: ["doaj.org"],
  osv: ["osv.dev"],
  archive: ["archive.org"],
  googlenews: ["news.google.com"],
};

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
  // An unambiguous bare `owner/repo` query (e.g. `anthropics/claude-code`,
  // `tokio-rs/tokio`, `vercel/next.js`) — never slashes inside prose or dates.
  const bareRepo = /^[a-z][a-z0-9-]{1,38}\/[a-z0-9_.-]{2,99}$/.test(q.trim())
    && !/^(?:http|https|and\/or|yes\/no|true\/false|read\/write|input\/output|client\/server|async\/await|mac\/linux|win\/linux|node\/python)$/.test(q.trim());
  const repoQuery = bareRepo || /(github|gitee|开源仓库|源码|repo\b|open[- ]?source)/.test(q);
  if (repoQuery) {
    add.push("github");
    // Gitee anonymous search is empty (engine-notes v1.9) — only route when tokened.
    if (process.env.GITEE_TOKEN) add.push("gitee");
  }
  if (/(stackoverflow|stack\s?exchange|报错|exception|traceback|怎么解决|how to (fix|debug))/.test(q)) add.push("stackexchange");
  if (/(论文|文献|arxiv|学术|research paper|preprint)/.test(q)) add.push("arxiv", "openalex", "crossref", "pubmed", "semanticscholar", "doaj", "zenodo");
  if (/(新闻|快讯|资讯|breaking news|latest news)/.test(q)) add.push("bingnews", "googlenews");
  if (/(什么是|是什么|啥是|是啥|什么意思|百科|维基百科|wikipedia|是谁|who is|history of)/.test(q)) add.push("wikipedia");
  if (/(hacker\s?news|show\s?hn|tech news|科技新闻)/.test(q)) add.push("hn");
  // Tech-vertical engines: only useful for technical questions, and actively
  // harmful elsewhere (a medical query returned "React 面试题" and "鸿蒙 Next"
  // from juejin). Broad but concrete — must fire for "python 虚拟环境", not for
  // "喝柠檬水能防癌".
  if (/(编程|代码|程序员|开发者|教程|报错|调试|\bbug\b|算法|面试|框架|源码|数据库|\bsql\b|docker|k8s|kubernetes|linux|\bgit\b|\bapi\b|\bsdk\b|javascript|typescript|python|\bjava\b|golang|\brust\b|\breact\b|\bvue\b|node\.?js|webpack|vite|\bcss\b|\bhtml\b|掘金|juejin|csdn|机器学习|深度学习|大模型|\bllm\b|模型部署|神经网络)/.test(q)) add.push("juejin", "csdn");
  if (/(huggingface|数据集|dataset|模型权重|safetensors)/.test(q)) add.push("huggingface", "zenodo");
  // Repo Q&A: when the query names an owner/repo (bare slug or with repo intent).
  if (bareRepo || (/(github|仓库|源码|实现|架构|internals|architecture|codebase)/.test(q)
      && /\b[\w.-]+\/[\w.-]+\b/.test(q))) add.push("deepwiki");
  // Library docs: a docs-ish ask about a library/API.
  if (/(文档|用法|怎么用|\bapi\b|\bdocs?\b|usage|教程)/.test(q)
      && /(python|javascript|typescript|rust|\bgo\b|\bjava\b|react|vue|node|tokio|npm|pip|docker|sql|redis|kafka|fastapi|django|flask|express|next\.?js)/.test(q)) add.push("context7");
  // Vulnerability / CVE lookups: OSV is the canonical advisory database.
  // The explicit id forms (`CVE-2024-1234`, `GHSA-xxxx-...`) are the strongest
  // signal; the words alone still mean "vuln", not "web search".
  if (/\bcve-\d{4}-\d{4,}\b|\bghsa-[a-z0-9-]+\b|漏洞|vulnerability|advisory/.test(q)) add.push("osv");
  // MDN / Web-platform docs: only when the query also asks for documentation
  // or names MDN outright, so "css 布局" alone does not wake a docs index.
  if (/\bmdn\b|web\s?api|fetch\s?api|css\s|html\s|dom\s/.test(q)
      && /\bmdn\b|文档|用法|属性|docs?|usage|reference/.test(q)) add.push("mdn");
  // Package/registry intents. Each names its registry explicitly — a bare
  // "docker" or "rust" is a tech topic, not a package-manager lookup.
  if (/\bnpm\b|npmjs|npm\s*包/.test(q)) add.push("npm");
  if (/crates\.io|\bcargo\b|rust\s*crate|rust\s*包/.test(q)) add.push("crates");
  if (/docker\s?hub|docker\s?image|docker\s*镜像|容器镜像/.test(q)) add.push("dockerhub");
  if (/dev\.to|devto/.test(q)) add.push("devto");
  if (/archive\.org|internet\s?archive|历史档案|public\s?domain/.test(q)) add.push("archive");
  return { engines: filterRoutedBySite(add, query), intlQuery: extractIntlQuery(query) };
}
export {
  buildQuery, extractIntlQuery, rotationDeadline, rotationExpired,
  routeIdentifier, routeAuto,
};
