/**
 * API engines: JSON (or MCP) in, hits out. These are keyed or keyless public
 * APIs — no HTML parsing, so a shape change shows up as a thrown error rather
 * than as silently empty results.
 */
import{  normalizeUrl } from "../fuse.mjs";
import{  truncateText, oneLine } from "../safe-text.mjs";
import{  numOr } from "../cooldown.mjs";
import {
  braveFreshness, serpGoogleTbs, searxngTimeRange, keenablePublishedAfter,
  googleDateRestrict, bochaFreshness, daysOf, approximateTimeRange, startDateOf,
} from "../time-range.mjs";
import{  identifyQuery } from "../identifiers.mjs";
import {
  fetchText, retryFetch, httpStatusError, httpBodyError, parseJson, stripTags,
  DESCRIPTIVE_UA,
} from "../http.mjs";

async function engineBrave(ctx) {
  const p = new URLSearchParams({ q: ctx.query, count: String(Math.min(ctx.n, 20)) });
  if (ctx.lang === "zh") { p.set("country", "cn"); p.set("search_lang", "zh-hans"); }
  // Brave is the only provider that takes an absolute span, so a --since date
  // is honoured exactly here instead of being rounded to a bucket.
  const freshness = braveFreshness(ctx.time);
  if (freshness) p.set("freshness", freshness);
  const { status, body, retryAfterMs } = await fetchText(`https://api.search.brave.com/res/v1/web/search?${p}`, {
    headers: { accept: "application/json", "x-subscription-token": process.env.BRAVE_API_KEY },
    timeout: ctx.timeout,
  });
  if (status !== 200) throw httpBodyError(status, body, retryAfterMs);
  const items = parseJson(body)?.web?.results || [];
  return items.map((r) => ({ title: r.title, url: r.url, snippet: r.description || "" }));
}
async function engineTavily(ctx) {
  const payload = { api_key: process.env.TAVILY_API_KEY, query: ctx.query, max_results: Math.min(ctx.n, 20) };
  // Tavily only understands the four fixed buckets.
  if (daysOf(ctx.time) > 0) payload.time_range = approximateTimeRange(daysOf(ctx.time));
  const { status, body, retryAfterMs } = await fetchText("https://api.tavily.com/search", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
    timeout: ctx.timeout,
  });
  if (status !== 200) throw httpBodyError(status, body, retryAfterMs);
  const items = parseJson(body)?.results || [];
  return items.map((r) => ({ title: r.title || r.url, url: r.url, snippet: truncateText((r.content || ""), 400) }));
}
async function engineSerper(ctx) {
  const payload = { q: ctx.query, num: Math.min(ctx.n, 20) };
  if (ctx.lang === "zh") { payload.gl = "cn"; payload.hl = "zh-cn"; }
  const tbs = serpGoogleTbs(ctx.time);
  if (tbs) payload.tbs = tbs;
  const { status, body, retryAfterMs } = await fetchText("https://google.serper.dev/search", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": process.env.SERPER_API_KEY },
    body: JSON.stringify(payload),
    timeout: ctx.timeout,
  });
  if (status !== 200) throw httpBodyError(status, body, retryAfterMs);
  const items = parseJson(body)?.organic || [];
  return items.map((r) => ({ title: r.title, url: r.link, snippet: r.snippet || "" }));
}
const PARALLEL_MCP_URL = "https://search.parallel.ai/mcp";
async function engineParallelMcp(ctx) {
  const payload = {
    jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "web_search", arguments: { objective: ctx.query, search_queries: [ctx.query] } },
  };
  const { status, body, retryAfterMs } = await fetchText(PARALLEL_MCP_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      // Their free tier 429s the default undici agent.
      "user-agent": "easy-websearch",
    },
    body: JSON.stringify(payload),
    timeout: Math.max(ctx.timeout, 20000),
  });
  if (status === 429) throw new Error("Parallel MCP rate limit (free tier) — retry later or set PARALLEL_API_KEY");
  if (status !== 200) throw httpBodyError(status, body, retryAfterMs);
  const outer = parseJson(body);
  const text = outer?.result?.content?.[0]?.text;
  if (!text) throw new Error("no results parsed");
  let inner;
  try { inner = JSON.parse(text); } catch { throw new Error("no results parsed"); }
  if (!inner || !Array.isArray(inner.results)) throw new Error("no results parsed");
  const out = inner.results
    .filter((r) => r.url && r.title)
    .map((r) => ({
      title: r.title,
      url: r.url,
      snippet: truncateText((Array.isArray(r.excerpts) ? r.excerpts.join(" ") : "").replace(/\s+/g, " ").trim(), 400),
    }));
  // Valid empty MCP result list is "no hits", not a failure — do not arm a cooldown.
  return out.slice(0, ctx.n);
}
const DEGOOG_BASE = () => (process.env.DEGOOG_URL || "https://degoog.org").replace(/\/+$/, "");
async function engineDegoog(ctx) {
  const headers = { "content-type": "application/json", accept: "application/json" };
  if (process.env.DEGOOG_API_KEY) headers.authorization = `Bearer ${process.env.DEGOOG_API_KEY}`;
  const { status, body, retryAfterMs } = await fetchText(`${DEGOOG_BASE()}/api/search`, {
    method: "POST",
    headers,
    body: JSON.stringify({ query: ctx.query, type: "web", page: 1 }),
    timeout: Math.max(ctx.timeout, 15000),
  });
  if (status === 401) throw new Error("degoog instance protects /api/search — set DEGOOG_API_KEY or DEGOOG_URL");
  if (status === 429) throw new Error("degoog rate limit (public instance) — retry later or set DEGOOG_API_KEY");
  if (status !== 200) throw httpBodyError(status, body, retryAfterMs);
  const items = parseJson(body)?.results || [];
  const out = items
    .filter((r) => r.url && r.title)
    .map((r) => ({ title: r.title, url: r.url, snippet: truncateText(String(r.snippet || ""), 400) }));
  if (out.length === 0) throw new Error("no results parsed");
  return out.slice(0, ctx.n);
}
const DEEPWIKI_MCP = "https://mcp.deepwiki.com/mcp";
const CONTEXT7_MCP = "https://mcp.context7.com/mcp";
async function mcpCall(url, toolName, args, timeout = 25000) {
  const payload = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: toolName, arguments: args } };
  const { status, body, retryAfterMs } = await fetchText(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "user-agent": "easy-websearch",
    },
    body: JSON.stringify(payload),
    timeout,
  });
  if (status === 429) throw new Error("MCP rate limit (429) — retry later");
  if (status !== 200) throw httpBodyError(status, body, retryAfterMs);
  // Servers answer with plain JSON or with SSE frames — and a streaming server
  // may emit several frames per call, so parse each frame and keep the last one
  // that is actually JSON (joining frames would produce invalid JSON).
  let parsed = null;
  if (body.includes("data:")) {
    for (const line of body.split("\n")) {
      if (!line.startsWith("data:")) continue;
      try { const f = JSON.parse(line.slice(5).trim()); if (f && (f.result || f.error)) parsed = f; } catch { /* partial/keepalive SSE frame — the next frame carries the result */ }
    }
  }
  if (!parsed) {
    try { parsed = JSON.parse(body); } catch { throw new Error("invalid JSON from MCP"); }
  }
  if (parsed.error) throw new Error(parsed.error.message || "MCP error");
  return parsed?.result?.content?.[0]?.text || "";
}
async function engineDeepwiki(ctx) {
  const repo = (ctx.query.match(/\b([\w.-]+\/[\w.-]+)\b/) || [])[1];
  if (!repo) throw new Error("no owner/repo in query");
  const text = await mcpCall(DEEPWIKI_MCP, "ask_wiki_question", { repoName: repo, question: ctx.query });
  if (!text) throw new Error("no results parsed");
  const link = (text.match(/https:\/\/deepwiki\.com\/\S+/) || [])[0] || `https://deepwiki.com/${repo}`;
  return [{ title: `DeepWiki · ${repo}`, url: link, snippet: truncateText(text.replace(/\s+/g, " ").trim(), 400) }];
}
async function engineContext7(ctx) {
  const resolved = await mcpCall(CONTEXT7_MCP, "resolve-library-id", { libraryName: ctx.query, query: ctx.query });
  // The resolver returns prose: "Context7-compatible library ID: /websites/rs_tokio"
  const id = (resolved.match(/library ID:\s*(\/[\w./-]+)/i) || resolved.match(/(\/[\w.-]+\/[\w.-]+)/) || [])[1];
  if (!id) throw new Error("no results parsed");
  const docs = await mcpCall(CONTEXT7_MCP, "query-docs", { libraryId: id, query: ctx.query });
  const out = [];
  // Each section carries "Source: <url>"; use it as the citation for that chunk.
  for (const block of docs.split(/(?=^### )/m)) {
    const src = (block.match(/Source:\s*(https?:\/\/\S+)/i) || [])[1];
    if (!src) continue;
    const heading = (block.match(/^###\s+(.+)$/m) || [])[1] || src;
    const body = block.replace(/Source:\s*\S+/i, "").replace(/^###.*$/m, "").replace(/\s+/g, " ").trim();
    out.push({ title: `${heading} — ${id}`, url: src, snippet: truncateText(body, 400) });
    if (out.length >= ctx.n) break;
  }
  if (out.length === 0) {
    out.push({ title: `Context7 · ${id}`, url: `https://context7.com${id}`, snippet: truncateText(docs.replace(/\s+/g, " ").trim(), 400) });
  }
  return out;
}
const EXA_MCP_URL = "https://mcp.exa.ai/mcp?tools=web_search_exa";
function parseExaMcpText(ctx, text) {
  const out = [];
  // Blocks are separated by a line starting with "Title: ".
  for (const block of text.split(/(?=^Title: )/m)) {
    const title = (block.match(/^Title: (.*)$/m) || [])[1];
    const url = (block.match(/^URL: (\S+)$/m) || [])[1];
    if (!title || !url) continue;
    const highlights = block.split(/^Highlights:\s*$/m)[1] || "";
    out.push({
      title: title.trim(),
      url: url.trim(),
      snippet: truncateText(highlights.replace(/\s+/g, " ").trim(), 400),
    });
    if (out.length >= ctx.n) break;
  }
  if (out.length === 0) throw new Error("no results parsed");
  return out;
}
async function engineExaMcp(ctx) {
  const payload = {
    jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "web_search_exa", arguments: { query: ctx.query, numResults: Math.min(ctx.n, 10) } },
  };
  const { status, body, retryAfterMs } = await fetchText(EXA_MCP_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "x-exa-source": "easy-websearch",
    },
    body: JSON.stringify(payload),
    timeout: Math.max(ctx.timeout, 15000),
  });
  if (status === 429) throw new Error("Exa MCP rate limit (free tier) — retry later or set EXA_API_KEY");
  if (status !== 200) throw httpBodyError(status, body, retryAfterMs);
  // Server-sent events: keep the last frame that actually carries a result.
  let text = "";
  for (const line of body.split("\n")) {
    if (!line.startsWith("data:")) continue;
    try {
      const frame = JSON.parse(line.slice(5).trim());
      if (frame?.result) text = frame.result.content?.[0]?.text || text;
    } catch { /* partial/keepalive SSE frame — the next frame carries the result */ }
  }
  if (!text) throw new Error("no results parsed");
  return parseExaMcpText(ctx, text);
}
async function engineExa(ctx) {
  const payload = { query: ctx.query, numResults: Math.min(ctx.n, 20) };
  const startDate = startDateOf(ctx.time);
  if (startDate) payload.startPublishedDate = startDate;
  const { status, body, retryAfterMs } = await fetchText("https://api.exa.ai/search", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": process.env.EXA_API_KEY },
    body: JSON.stringify(payload),
    timeout: ctx.timeout,
  });
  if (status !== 200) throw httpBodyError(status, body, retryAfterMs);
  const items = parseJson(body)?.results || [];
  return items.map((r) => ({ title: r.title || r.url, url: r.url, snippet: truncateText((r.text || r.summary || ""), 400) }));
}
async function engineAnysearch(ctx) {
  const payload = { query: ctx.query, max_results: Math.min(ctx.n, 20) };
  const headers = { "content-type": "application/json" };
  // Key optional — anonymous access works with lower rate limits.
  if (process.env.ANYSEARCH_API_KEY) headers["authorization"] = `Bearer ${process.env.ANYSEARCH_API_KEY}`;
  const { status, body, retryAfterMs } = await fetchText("https://api.anysearch.com/v1/search", {
    method: "POST", headers, body: JSON.stringify(payload), timeout: ctx.timeout,
  });
  if (status !== 200) throw httpBodyError(status, body, retryAfterMs);
  const res = parseJson(body);
  if (res.code !== 0) throw new Error(res.message || `code ${res.code}`);
  const items = res.data?.results || [];
  return items.map((r) => ({ title: r.title || r.url, url: r.url, snippet: truncateText((r.snippet || ""), 400) }));
}
async function engineKeenable(ctx) {
  const keyed = !!process.env.KEENABLE_API_KEY;
  const path = keyed ? "/v1/search" : "/v1/search/public";
  const payload = {
    query: ctx.query,
    max_results: Math.min(Math.max(ctx.n, 1), 50),
    snippet_max_length: 400,
  };
  const publishedAfter = keenablePublishedAfter(ctx.time);
  if (publishedAfter) payload.published_after = publishedAfter;
  const headers = { "content-type": "application/json" };
  if (keyed) headers["x-api-key"] = process.env.KEENABLE_API_KEY;
  else headers["x-keenable-title"] = "easy-websearch"; // required for keyless
  const { status, body, retryAfterMs } = await fetchText(`https://api.keenable.ai${path}`, {
    method: "POST", headers, body: JSON.stringify(payload), timeout: ctx.timeout,
  });
  if (status !== 200) throw httpBodyError(status, body, retryAfterMs);
  const items = parseJson(body)?.results || [];
  return items
    .filter((r) => r.url && !r.url.startsWith("https://cards.keenable.ai/")) // ephemeral cards
    .map((r) => ({ title: r.title, url: r.url, snippet: truncateText((r.snippet || ""), 400) }));
}
async function engineFirecrawl(ctx) {
  // v2 is the current search API (v1 is retired). No scrapeOptions: we only
  // show title/url/description, and scraping every hit multiplies latency and
  // credit spend for text nobody reads.
  const payload = { query: ctx.query, limit: Math.min(ctx.n, 20), sources: ["web"] };
  const key = process.env.FIRECRAWL_API_KEY;
  const { status, body, retryAfterMs } = await fetchText("https://api.firecrawl.dev/v2/search", {
    method: "POST",
    // Keyless is allowed at a low rate limit — the key only raises it.
    headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
    body: JSON.stringify(payload), timeout: ctx.timeout,
  });
  if (status !== 200) throw httpBodyError(status, body, retryAfterMs);
  const res = parseJson(body);
  if (res.success === false) throw new Error(res.error || "firecrawl error");
  const items = Array.isArray(res.data) ? res.data : res.data?.web || [];
  return items
    .filter((r) => r.url)
    .map((r) => ({ title: r.title || r.url, url: r.url, snippet: truncateText((r.description || r.markdown || ""), 400) }));
}
async function engineBocha(ctx) {
  // freshness: noLimit | oneDay | oneWeek | oneMonth | oneYear
  const freshness = bochaFreshness(ctx.time);
  const payload = { query: ctx.query, freshness, summary: false, count: Math.min(Math.max(ctx.n, 1), 50) };
  const { status, body, retryAfterMs } = await fetchText("https://api.bochaai.com/v1/web-search", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${process.env.BOCHA_API_KEY}` },
    body: JSON.stringify(payload), timeout: ctx.timeout,
  });
  if (status !== 200) throw httpBodyError(status, body, retryAfterMs);
  const items = parseJson(body)?.data?.webPages?.value || [];
  return items
    .filter((r) => r.url)
    .map((r) => ({ title: r.name || r.url, url: r.url, snippet: truncateText((r.snippet || ""), 400) }));
}
async function engineMetaso(ctx) {
  const payload = {
    mode: "search",
    q: ctx.query,
    scope: "webpage",
    size: String(Math.min(Math.max(ctx.n, 1), 20)),
    includeSummary: false,
    conciseSnippet: true,
  };
  const { status, body, retryAfterMs } = await fetchText("https://metaso.cn/api/v1/search", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${process.env.METASO_API_KEY}` },
    body: JSON.stringify(payload), timeout: ctx.timeout,
  });
  if (status !== 200) throw httpBodyError(status, body, retryAfterMs);
  const res = parseJson(body);
  // Metaso wraps errors in HTTP 200 (e.g. {"errCode":2005,"errMsg":"API密钥无效"}).
  if (res.errCode || res.error) throw new Error(res.errMsg || res.error || `errCode ${res.errCode}`);
  // Response envelope is not formally documented; walk the JSON for the
  // first array of URL-bearing objects (survives shape changes).
  const items = [];
  const visit = (v) => {
    if (!v || typeof v !== "object" || items.length >= 60) return;
    if (Array.isArray(v)) { v.forEach(visit); return; }
    if (typeof v.url === "string" && /^https?:\/\//.test(v.url)) { items.push(v); return; }
    Object.values(v).forEach(visit);
  };
  visit(res);
  return items
    .map((r) => ({ title: r.title || r.name || r.url, url: r.url, snippet: truncateText((r.snippet || r.summary || r.content || ""), 400) }));
}
async function engineLinkup(ctx) {
  const payload = { q: ctx.query, depth: "standard", outputType: "searchResults" };
  const { status, body, retryAfterMs } = await fetchText("https://api.linkup.so/v1/search", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${process.env.LINKUP_API_KEY}` },
    body: JSON.stringify(payload), timeout: ctx.timeout,
  });
  if (status !== 200) throw httpBodyError(status, body, retryAfterMs);
  const items = parseJson(body)?.results || [];
  return items
    .filter((r) => r.url)
    .map((r) => ({ title: r.name || r.url, url: r.url, snippet: truncateText((r.content || ""), 400) }));
}
async function engineOllama(ctx) {
  const payload = { query: ctx.query };
  const { status, body, retryAfterMs } = await fetchText("https://ollama.com/api/web_search", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${process.env.OLLAMA_API_KEY}` },
    body: JSON.stringify(payload), timeout: ctx.timeout,
  });
  if (status !== 200) throw httpBodyError(status, body, retryAfterMs);
  const items = parseJson(body)?.results || [];
  return items.slice(0, ctx.n)
    .filter((r) => r.url)
    .map((r) => ({ title: r.title || r.url, url: r.url, snippet: truncateText((r.content || ""), 400) }));
}
function searxngBaseAndAuth(raw) {
  const base = (raw || "").replace(/\/$/, "");
  const ui = base.match(/^(https?:\/\/)([^@\/]*)@(.*)$/);
  if (!ui) return { base, authorization: "" };
  const authorization = "Basic " + Buffer.from(decodeURIComponent(ui[2])).toString("base64");
  return { base: ui[1] + ui[3], authorization };
}
async function engineWikipedia(ctx) {
  // Vertical engines index English — prefer the extracted ASCII run when
  // routing supplied one, but never rewrite the general-web query.
  const q = ctx.intlQuery || ctx.query;
  const cjk = /[\u4e00-\u9fa5]/.test(q);
  const lang = ["zh", "en"].includes(ctx.lang) ? ctx.lang : cjk ? "zh" : "en";
  const params = new URLSearchParams({
    action: "query", list: "search", srsearch: q,
    format: "json", srlimit: String(Math.min(ctx.n, 10)),
  });
  // Wikipedia via slow proxies sits right at the generic timeout — give it 1.5×.
  const wikiTimeout = Math.max(ctx.timeout * 1.5, 12000);
  const { status, body, retryAfterMs } = await retryFetch(`https://${lang}.wikipedia.org/w/api.php?${params}`, {
    timeout: wikiTimeout,
    headers: { accept: "application/json", "user-agent": DESCRIPTIVE_UA },
  });
  if (status !== 200) throw httpBodyError(status, body, retryAfterMs);
  const items = parseJson(body)?.query?.search || [];
  return items.map((r) => ({
    title: r.title,
    url: `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(String(r.title).replace(/ /g, "_"))}`,
    snippet: stripTags(r.snippet || ""),
  }));
}
async function engineStackExchange(ctx) {
  // Vertical engines index English — prefer the extracted ASCII run when
  // routing supplied one, but never rewrite the general-web query.
  const q = ctx.intlQuery || ctx.query;
  const params = new URLSearchParams({
    intitle: q, site: "stackoverflow",
    pagesize: String(Math.min(ctx.n, 10)),
  });
  const { status, body, retryAfterMs } = await retryFetch(`https://api.stackexchange.com/2.3/search/excerpts?${params}`, {
    timeout: ctx.timeout, headers: { accept: "application/json" },
  });
  if (status !== 200) throw httpBodyError(status, body, retryAfterMs);
  const items = parseJson(body)?.items || [];
  return items
    .filter((r) => r.question_id && r.title)
    .map((r) => ({
      title: stripTags(r.title),
      url: `https://stackoverflow.com/q/${r.question_id}`,
      snippet: truncateText(stripTags(r.excerpt || ""), 300),
    }));
}
async function engineHn(ctx) {
  // Vertical engines index English — prefer the extracted ASCII run when
  // routing supplied one, but never rewrite the general-web query.
  const q = ctx.intlQuery || ctx.query;
  const params = new URLSearchParams({ query: q, hitsPerPage: String(Math.min(ctx.n, 10)) });
  const { status, body, retryAfterMs } = await retryFetch(`https://hn.algolia.com/api/v1/search?${params}`, {
    timeout: ctx.timeout, headers: { accept: "application/json" },
  });
  if (status !== 200) throw httpBodyError(status, body, retryAfterMs);
  const hits = parseJson(body)?.hits || [];
  return hits
    .filter((r) => r.title)
    .map((r) => ({
      title: r.title,
      url: r.url || `https://news.ycombinator.com/item?id=${r.objectID}`,
      snippet: truncateText(stripTags(r.story_text || r.comment_text || ""), 300),
    }));
}
async function engineGithub(ctx) {
  // Vertical engines index English — prefer the extracted ASCII run when
  // routing supplied one, but never rewrite the general-web query.
  const q = ctx.intlQuery || ctx.query;
  const params = new URLSearchParams({ q: q, per_page: String(Math.min(ctx.n, 10)) });
  const { status, body, retryAfterMs } = await retryFetch(`https://api.github.com/search/repositories?${params}`, {
    timeout: ctx.timeout,
    headers: { accept: "application/vnd.github+json" },
  });
  if (status === 403) throw new Error("GitHub rate limit (10 searches/min unauthenticated) — cooldown covers");
  if (status !== 200) throw httpBodyError(status, body, retryAfterMs);
  const items = parseJson(body)?.items || [];
  return items.map((r) => ({
    title: `${r.full_name} ⭐${r.stargazers_count ?? 0}`,
    url: r.html_url,
    snippet: truncateText((r.description || ""), 300),
  }));
}
async function engineJuejin(ctx) {
  // Vertical engines index English — prefer the extracted ASCII run when
  // routing supplied one, but never rewrite the general-web query.
  const q = ctx.intlQuery || ctx.query;
  const params = new URLSearchParams({ query: q, id_type: "0", cursor: "0", limit: String(Math.min(ctx.n, 10)) });
  const { status, body, retryAfterMs } = await fetchText(`https://api.juejin.cn/search_api/v1/search?${params}`, {
    timeout: ctx.timeout, headers: { accept: "application/json" },
  });
  if (status !== 200) throw httpBodyError(status, body, retryAfterMs);
  const d = parseJson(body);
  if (d.err_no !== 0) throw new Error(d.err_msg || `err_no ${d.err_no}`);
  const out = [];
  for (const item of d.data || []) {
    const info = item.result_model?.article_info;
    if (!info?.title) continue;
    out.push({
      title: info.title,
      url: `https://juejin.cn/post/${item.result_model.article_id}`,
      snippet: truncateText((info.brief_content || ""), 300),
    });
    if (out.length >= ctx.n) break;
  }
  return out;
}
function arxivQueryParams(ctx) {
  const ident = identifyQuery(ctx.query);
  if (ident && ident.kind === "arxiv") return { id_list: ident.value, max_results: "1" };
  // Vertical engines index English — prefer the extracted ASCII run when routing
  // supplied one, but never rewrite the general-web query.
  return { search_query: `all:${ctx.intlQuery || ctx.query}`, max_results: String(Math.min(ctx.n, 10)) };
}
async function engineArxiv(ctx) {
  const params = new URLSearchParams(arxivQueryParams(ctx));
  // https directly: arXiv answers the plain-http endpoint with a 301, and every
  // hop costs a round trip on an 8s budget.
  const { status, body, retryAfterMs } = await fetchText(`https://export.arxiv.org/api/query?${params}`, {
    timeout: ctx.timeout,
  });
  if (status !== 200) throw httpBodyError(status, body, retryAfterMs);
  const out = [];
  for (const m of body.matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
    const entry = m[1];
    const title = stripTags((entry.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || "");
    const id = (entry.match(/<id>([\s\S]*?)<\/id>/) || [])[1] || "";
    const summary = stripTags((entry.match(/<summary>([\s\S]*?)<\/summary>/) || [])[1] || "");
    if (!title || !id.startsWith("http")) continue;
    out.push({ title, url: id.replace("http://", "https://"), snippet: truncateText(summary, 300) });
  }
  return out;
}
async function engineMwmbl(ctx) {
  const { status, body, retryAfterMs } = await retryFetch(`https://api.mwmbl.org/api/v1/search/?s=${encodeURIComponent(ctx.query)}`, {
    timeout: ctx.timeout, headers: { accept: "application/json" },
  });
  if (status !== 200) throw httpBodyError(status, body, retryAfterMs);
  const items = parseJson(body) || [];
  return items.slice(0, ctx.n)
    .filter((r) => r.url)
    .map((r) => ({
      title: (r.title || []).map((f) => f.value).join("") || r.url,
      url: r.url,
      snippet: truncateText((r.extract || []).map((f) => f.value).join(""), 300),
    }));
}
async function engineCSDN(ctx) {
  // Vertical engines index English — prefer the extracted ASCII run when
  // routing supplied one, but never rewrite the general-web query.
  const q = ctx.intlQuery || ctx.query;
  const params = new URLSearchParams({ q: q, t: "blog", p: "1" });
  const { status, body, retryAfterMs } = await fetchText(`https://so.csdn.net/api/v3/search?${params}`, {
    timeout: ctx.timeout,
    headers: { accept: "application/json", referer: "https://www.csdn.net/" },
  });
  if (status !== 200) throw httpBodyError(status, body, retryAfterMs);
  const items = parseJson(body)?.result_vos || [];
  return items.slice(0, ctx.n)
    .filter((r) => r.url && r.title)
    .map((r) => ({
      title: stripTags(r.title),
      url: r.url,
      snippet: truncateText(stripTags(r.description || ""), 300),
    }));
}
async function engineOpenAlex(ctx) {
  // Vertical engines index English — prefer the extracted ASCII run when
  // routing supplied one, but never rewrite the general-web query.
  const q = ctx.intlQuery || ctx.query;
  const params = new URLSearchParams({ search: q, "per-page": String(Math.min(ctx.n, 10)) });
  const { status, body, retryAfterMs } = await retryFetch(`https://api.openalex.org/works?${params}`, {
    timeout: ctx.timeout, headers: { accept: "application/json" },
  });
  if (status !== 200) throw httpBodyError(status, body, retryAfterMs);
  const items = parseJson(body)?.results || [];
  return items.map((r) => {
    const doiLink = r.doi ? `https://doi.org/${String(r.doi).replace(/^https?:\/\/doi\.org\//, "")}` : String(r.id || "");
    const venue = r.primary_location?.source?.display_name || "";
    return {
      title: r.display_name || doiLink,
      url: doiLink,
      snippet: [r.publication_year, venue].filter(Boolean).join(" · "),
    };
  }).filter((r) => r.url.startsWith("http"));
}
async function engineCrossref(ctx) {
  // Vertical engines index English — prefer the extracted ASCII run when
  // routing supplied one, but never rewrite the general-web query.
  const q = ctx.intlQuery || ctx.query;
  const ident = identifyQuery(q);
  let items = [];
  if (ident && ident.kind === "doi") {
    const { status, body } = await retryFetch(`https://api.crossref.org/works/${encodeURIComponent(ident.value)}`, {
      timeout: ctx.timeout, headers: { accept: "application/json" },
    });
    if (status === 200) {
      const msg = parseJson(body)?.message;
      if (msg && typeof msg === "object") items = [msg];
    }
  }
  if (items.length === 0) {
    const params = new URLSearchParams({ query: q, rows: String(Math.min(ctx.n, 10)) });
    const { status, body, retryAfterMs } = await retryFetch(`https://api.crossref.org/works?${params}`, {
      timeout: ctx.timeout, headers: { accept: "application/json" },
    });
    if (status !== 200) throw httpBodyError(status, body, retryAfterMs);
    items = parseJson(body)?.message?.items || [];
  }
  return items.map((r) => {
    const title = (r.title || [])[0] || "";
    const url = r.URL || (r.DOI ? `https://doi.org/${r.DOI}` : "");
    const venue = (r["container-title"] || [])[0] || r.publisher || "";
    const year = ((r.issued || {})["date-parts"] || [[]])[0][0] || "";
    return { title, url, snippet: [year, venue].filter(Boolean).join(" · ") };
  }).filter((r) => r.url && r.title);
}
async function enginePubMed(ctx) {
  // Vertical engines index English — prefer the extracted ASCII run when
  // routing supplied one, but never rewrite the general-web query.
  const q = ctx.intlQuery || ctx.query;
  const base = "https://eutils.ncbi.nlm.nih.gov/entrez/eutils";
  const headers = { accept: "application/json" };
  const sparams = new URLSearchParams({ db: "pubmed", term: q, retmode: "json", retmax: String(Math.min(ctx.n, 10)) });
  const s1 = await fetchText(`${base}/esearch.fcgi?${sparams}`, { timeout: ctx.timeout, headers });
  if (s1.status !== 200) throw new Error(`esearch HTTP ${s1.status}`);
  const ids = parseJson(s1.body)?.esearchresult?.idlist || [];
  if (ids.length === 0) return [];
  const sparams2 = new URLSearchParams({ db: "pubmed", id: ids.join(","), retmode: "json" });
  const s2 = await fetchText(`${base}/esummary.fcgi?${sparams2}`, { timeout: ctx.timeout, headers });
  if (s2.status !== 200) throw new Error(`esummary HTTP ${s2.status}`);
  const res = parseJson(s2.body)?.result || {};
  return (res.uids || []).map((uid) => {
    const doc = res[uid] || {};
    return {
      title: stripTags(doc.title || ""),
      url: `https://pubmed.ncbi.nlm.nih.gov/${uid}/`,
      snippet: [doc.pubdate, doc.source].filter(Boolean).join(" · "),
    };
  });
}
async function engineHuggingFace(ctx) {
  // Vertical engines index English — prefer the extracted ASCII run when
  // routing supplied one, but never rewrite the general-web query.
  const q = ctx.intlQuery || ctx.query;
  const params = new URLSearchParams({ search: q, limit: String(Math.min(ctx.n, 10)) });
  const { status, body, retryAfterMs } = await retryFetch(`https://huggingface.co/api/models?${params}`, {
    timeout: ctx.timeout, headers: { accept: "application/json" },
  });
  if (status !== 200) throw httpBodyError(status, body, retryAfterMs);
  const items = parseJson(body) || [];
  return items.slice(0, ctx.n).map((r) => ({
    title: r.id || r.modelId,
    url: `https://huggingface.co/${r.id}`,
    snippet: [r.pipeline_tag, `${r.downloads ?? 0} downloads`, `${r.likes ?? 0} likes`].filter(Boolean).join(" · "),
  }));
}
async function engineGoogleCse(ctx) {
  const cx = process.env.GOOGLE_CX;
  if (!cx) throw new Error("GOOGLE_CX not set — create a search engine at programmablesearchengine.google.com and put its id in GOOGLE_CX");
  const p = new URLSearchParams({ key: process.env.GOOGLE_API_KEY, cx, q: ctx.query, num: String(Math.min(Math.max(ctx.n, 1), 10)) });
  if (ctx.lang === "zh") p.set("hl", "zh-CN");
  else if (ctx.lang === "en") p.set("hl", "en");
  const dateRestrict = googleDateRestrict(ctx.time);
  if (dateRestrict) p.set("dateRestrict", dateRestrict);
  const { status, body, retryAfterMs } = await fetchText(`https://www.googleapis.com/customsearch/v1?${p}`, {
    timeout: ctx.timeout, headers: { accept: "application/json" },
  });
  if (status !== 200) {
    let msg = "";
    try { msg = ": " + truncateText(String(parseJson(body)?.error?.message || ""), 100); } catch { /* partial/keepalive SSE frame — the next frame carries the result */ }
    const err = new Error(`HTTP ${status}${msg}`);
    // Keep the server's "come back at" hint: a quota 429 should bench for as
    // long as Google says, not for our default.
    if (retryAfterMs != null) err.resetMs = retryAfterMs;
    throw err;
  }
  const items = parseJson(body)?.items || [];
  return items
    .filter((r) => r.link && r.title)
    .map((r) => ({ title: r.title, url: r.link, snippet: truncateText((r.snippet || ""), 400) }));
}
async function engineSemanticScholar(ctx) {
  // Vertical engines index English — prefer the extracted ASCII run when
  // routing supplied one, but never rewrite the general-web query.
  const q = ctx.intlQuery || ctx.query;
  const p = new URLSearchParams({
    query: q, limit: String(Math.min(ctx.n, 10)),
    fields: "title,url,year,venue,citationCount",
  });
  const headers = { accept: "application/json", ...(process.env.S2_API_KEY && { "x-api-key": process.env.S2_API_KEY }) };
  const { status, body, retryAfterMs } = await fetchText(`https://api.semanticscholar.org/graph/v1/paper/search?${p}`, {
    timeout: ctx.timeout, headers,
  });
  if (status === 429) throw new Error("Semantic Scholar rate limit (shared anonymous pool) — retry later or set S2_API_KEY (free)");
  if (status !== 200) throw httpBodyError(status, body, retryAfterMs);
  const items = parseJson(body)?.data || [];
  return items
    .filter((r) => r.url && r.title)
    .map((r) => ({
      title: r.title,
      url: r.url,
      snippet: [r.year, r.venue, r.citationCount != null ? `${r.citationCount} citations` : ""].filter(Boolean).join(" · "),
    }));
}
async function engineGitee(ctx) {
  // Vertical engines index English — prefer the extracted ASCII run when
  // routing supplied one, but never rewrite the general-web query.
  const q = ctx.intlQuery || ctx.query;
  const p = new URLSearchParams({ q: q, per_page: String(Math.min(ctx.n, 10)) });
  p.set("access_token", process.env.GITEE_TOKEN);
  const { status, body, retryAfterMs } = await fetchText(`https://gitee.com/api/v5/search/repositories?${p}`, {
    timeout: ctx.timeout, headers: { accept: "application/json" },
  });
  if (status !== 200) throw httpBodyError(status, body, retryAfterMs);
  const items = parseJson(body) || [];
  return items
    .filter((r) => r.html_url && (r.full_name || r.human_name))
    .map((r) => ({
      title: `${r.human_name || r.full_name} ⭐${r.stargazers_count ?? 0}`,
      url: r.html_url,
      snippet: truncateText((r.description || ""), 300),
    }));
}
async function engineSearxng(ctx) {
  if (!process.env.SEARXNG_BASE_URL) {
    throw new Error("SEARXNG_BASE_URL not set — see README SearXNG section");
  }
  const { base, authorization } = searxngBaseAndAuth(process.env.SEARXNG_BASE_URL);
  const params = new URLSearchParams({ q: ctx.query, format: "json" });
  if (ctx.lang === "zh") params.set("language", "zh-CN");
  else if (ctx.lang === "en") params.set("language", "en");
  const timeRange = searxngTimeRange(ctx.time);
  if (timeRange) params.set("time_range", timeRange);
  const { status, body, retryAfterMs } = await fetchText(`${base}/search?${params.toString()}`, {
    timeout: ctx.timeout,
    headers: { accept: "application/json", ...(authorization && { authorization }) },
  });
  if (status === 403) {
    throw new Error("SearXNG rejected JSON — add 'json' to search.formats in settings.yml");
  }
  if (status !== 200) throw httpBodyError(status, body, retryAfterMs);
  const items = parseJson(body)?.results || [];
  return items.slice(0, ctx.n)
    .filter((r) => r.url)
    .map((r) => ({ title: r.title || r.url, url: r.url, snippet: truncateText((r.content || ""), 400) }));
}
export {
  engineBrave, engineTavily, engineSerper, engineParallelMcp, engineDegoog,
  engineDeepwiki, engineContext7, engineExaMcp, engineExa, engineAnysearch,
  engineKeenable, engineFirecrawl, engineBocha, engineMetaso, engineLinkup,
  engineOllama, engineSearxng, engineWikipedia, engineStackExchange, engineHn,
  engineGithub, engineJuejin, engineArxiv, engineMwmbl, engineCSDN, engineOpenAlex,
  engineCrossref, enginePubMed, engineHuggingFace, engineGoogleCse,
  engineSemanticScholar, engineGitee,
  arxivQueryParams, parseExaMcpText, searxngBaseAndAuth,
};
