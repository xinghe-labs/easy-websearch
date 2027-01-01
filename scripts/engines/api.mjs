/**
 * API engines: JSON (or MCP) in, hits out. These are keyed or keyless public
 * APIs — no HTML parsing, so a shape change shows up as a thrown error rather
 * than as silently empty results.
 */
import{  normalizeUrl } from "../fuse.mjs";
import{  truncateText, oneLine } from "../safe-text.mjs";
import { engineCredential, numOr } from "../cooldown.mjs";
import {
  braveFreshness, serpGoogleTbs, searxngTimeRange, keenablePublishedAfter,
  googleDateRestrict, bochaFreshness, daysOf, approximateTimeRange, startDateOf,
} from "../time-range.mjs";
import{  identifyQuery } from "../identifiers.mjs";
import {
  fetchText, retryFetch, httpStatusError, httpBodyError, parseJson, stripTags,
  DESCRIPTIVE_UA,
} from "../http.mjs";

function apiResults(body, provider) {
  const parsed = parseJson(body);
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.results)
      || (parsed.error != null && parsed.error !== false)) {
    const raw = parsed && (parsed.error || parsed.message);
    const detail = typeof raw === "string" ? raw : raw && (raw.message || raw.detail);
    throw new Error(`invalid ${provider} response (expected results array)${detail ? `: ${truncateText(oneLine(String(detail), 200), 200)}` : ""}`);
  }
  return parsed.results;
}

function providerHttpError(status, body, retryAfterMs, message) {
  const error = httpBodyError(status, body, retryAfterMs);
  error.message = message;
  return error;
}

async function engineBrave(ctx) {
  const p = new URLSearchParams({ q: ctx.query, count: String(Math.min(ctx.n, 20)) });
  if (ctx.lang === "zh") { p.set("country", "cn"); p.set("search_lang", "zh-hans"); }
  // Brave is the only provider that takes an absolute span, so a --since date
  // is honoured exactly here instead of being rounded to a bucket.
  const freshness = braveFreshness(ctx.time);
  if (freshness) p.set("freshness", freshness);
  const { status, body, retryAfterMs } = await fetchText(`https://api.search.brave.com/res/v1/web/search?${p}`, {
    headers: { accept: "application/json", "x-subscription-token": engineCredential(ctx, "BRAVE_API_KEY") },
    timeout: ctx.timeout,
  });
  if (status !== 200) throw httpBodyError(status, body, retryAfterMs);
  const items = parseJson(body)?.web?.results || [];
  return items.map((r) => ({ title: r.title, url: r.url, snippet: r.description || "" }));
}
async function engineTavily(ctx) {
  const payload = { api_key: engineCredential(ctx, "TAVILY_API_KEY"), query: ctx.query, max_results: Math.min(ctx.n, 20) };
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
    headers: { "content-type": "application/json", "x-api-key": engineCredential(ctx, "SERPER_API_KEY") },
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
  if (status === 429) throw providerHttpError(status, body, retryAfterMs, "Parallel MCP rate limit (free tier) — retry later or set PARALLEL_API_KEY");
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
  if (status === 401) throw providerHttpError(status, body, retryAfterMs, "degoog instance protects /api/search — set DEGOOG_API_KEY or DEGOOG_URL");
  if (status === 429) throw providerHttpError(status, body, retryAfterMs, "degoog rate limit (public instance) — retry later or set DEGOOG_API_KEY");
  if (status !== 200) throw httpBodyError(status, body, retryAfterMs);
  const items = apiResults(body, "DeGoog");
  const out = items
    .filter((r) => r && r.url && r.title)
    .map((r) => ({ title: r.title, url: r.url, snippet: truncateText(String(r.snippet || ""), 400) }));
  if (items.length && out.length === 0) throw new Error("no results parsed");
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
  if (status === 429) throw providerHttpError(status, body, retryAfterMs, "MCP rate limit (429) — retry later");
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
  if (status === 429) throw providerHttpError(status, body, retryAfterMs, "Exa MCP rate limit (free tier) — retry later or set EXA_API_KEY");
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
    headers: { "content-type": "application/json", "x-api-key": engineCredential(ctx, "EXA_API_KEY") },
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
  if (engineCredential(ctx, "ANYSEARCH_API_KEY")) headers["authorization"] = `Bearer ${engineCredential(ctx, "ANYSEARCH_API_KEY")}`;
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
  const keyed = !!engineCredential(ctx, "KEENABLE_API_KEY");
  const path = keyed ? "/v1/search" : "/v1/search/public";
  const payload = {
    query: ctx.query,
    max_results: Math.min(Math.max(ctx.n, 1), 50),
    snippet_max_length: 400,
  };
  const publishedAfter = keenablePublishedAfter(ctx.time);
  if (publishedAfter) payload.published_after = publishedAfter;
  const headers = { "content-type": "application/json" };
  if (keyed) headers["x-api-key"] = engineCredential(ctx, "KEENABLE_API_KEY");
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
  const key = engineCredential(ctx, "FIRECRAWL_API_KEY");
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
    headers: { "content-type": "application/json", authorization: `Bearer ${engineCredential(ctx, "BOCHA_API_KEY")}` },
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
    headers: { "content-type": "application/json", authorization: `Bearer ${engineCredential(ctx, "METASO_API_KEY")}` },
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
    headers: { "content-type": "application/json", authorization: `Bearer ${engineCredential(ctx, "LINKUP_API_KEY")}` },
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
    headers: { "content-type": "application/json", authorization: `Bearer ${engineCredential(ctx, "OLLAMA_API_KEY")}` },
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
  if (status === 403) throw providerHttpError(status, body, retryAfterMs, "GitHub rate limit (10 searches/min unauthenticated) — cooldown covers");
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
    const { status, body, retryAfterMs } = await retryFetch(`https://api.crossref.org/works/${encodeURIComponent(ident.value)}`, {
      timeout: ctx.timeout, headers: { accept: "application/json" },
    });
    if (status !== 200 && status !== 404) throw httpBodyError(status, body, retryAfterMs);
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
  const s1 = await retryFetch(`${base}/esearch.fcgi?${sparams}`, { timeout: ctx.timeout, headers });
  if (s1.status !== 200) throw providerHttpError(s1.status, s1.body, s1.retryAfterMs, `esearch HTTP ${s1.status}`);
  const ids = parseJson(s1.body)?.esearchresult?.idlist || [];
  if (ids.length === 0) return [];
  const sparams2 = new URLSearchParams({ db: "pubmed", id: ids.join(","), retmode: "json" });
  const s2 = await retryFetch(`${base}/esummary.fcgi?${sparams2}`, { timeout: ctx.timeout, headers });
  if (s2.status !== 200) throw providerHttpError(s2.status, s2.body, s2.retryAfterMs, `esummary HTTP ${s2.status}`);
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
  const p = new URLSearchParams({ key: engineCredential(ctx, "GOOGLE_API_KEY"), cx, q: ctx.query, num: String(Math.min(Math.max(ctx.n, 1), 10)) });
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
    const err = httpStatusError(status, retryAfterMs);
    err.message = `HTTP ${status}${msg}`;
    // Keep the server's "come back at" hint: a quota 429 should bench for as
    // long as Google says, not for our default.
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
  const headers = { accept: "application/json", ...(engineCredential(ctx, "S2_API_KEY") && { "x-api-key": engineCredential(ctx, "S2_API_KEY") }) };
  const { status, body, retryAfterMs } = await fetchText(`https://api.semanticscholar.org/graph/v1/paper/search?${p}`, {
    timeout: ctx.timeout, headers,
  });
  if (status === 429) throw providerHttpError(status, body, retryAfterMs, "Semantic Scholar rate limit (shared anonymous pool) — retry later or set S2_API_KEY (free)");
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
  p.set("access_token", engineCredential(ctx, "GITEE_TOKEN"));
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
    throw providerHttpError(status, body, retryAfterMs, "SearXNG rejected JSON — add 'json' to search.formats in settings.yml");
  }
  if (status !== 200) throw httpBodyError(status, body, retryAfterMs);
  const items = apiResults(body, "SearXNG");
  const out = items.slice(0, ctx.n)
    .filter((r) => r && r.url)
    .map((r) => ({ title: r.title || r.url, url: r.url, snippet: truncateText((r.content || ""), 400) }));
  if (items.length && out.length === 0) throw new Error("no results parsed");
  return out;
}
// ── Keyless vertical APIs (auto tier) ────────────────────────────────────────
// Every engine here reads an official JSON API, so a shape change throws
// instead of silently returning nothing. All of them agree on the failure
// contract: zero parsed hits means "no results parsed" (the caller benches the
// engine on it), never an empty array that looks like a healthy answer.

const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
function prefersZh(ctx) {
  return ctx.lang === "zh" || CJK_RE.test(String(ctx.query || ""));
}
/** RFC 3986 path-segment encoder — matches Python's quote(safe="-_.~"). */
function rfc3986(s) {
  return encodeURIComponent(String(s ?? ""))
    .replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
}
function firstString(v) {
  if (Array.isArray(v)) return v.length ? String(v[0] ?? "") : "";
  return v == null ? "" : String(v);
}
function joinedString(v) {
  if (Array.isArray(v)) return v.map((x) => String(x ?? "")).filter(Boolean).join(", ");
  return v == null ? "" : String(v);
}

async function engineMdn(ctx) {
  const q = ctx.intlQuery || ctx.query;
  const locale = prefersZh(ctx) ? "zh-CN" : "en-US";
  const params = new URLSearchParams({ q, locale, size: String(ctx.n) });
  const { status, body, retryAfterMs } = await fetchText(`https://developer.mozilla.org/api/v1/search?${params}`, {
    timeout: ctx.timeout, headers: { accept: "application/json" },
  });
  if (status !== 200) throw httpBodyError(status, body, retryAfterMs);
  const items = parseJson(body)?.documents || [];
  const out = items
    .filter((r) => r && r.mdn_url && r.title)
    .map((r) => ({
      title: String(r.title),
      url: /^https?:\/\//.test(r.mdn_url) ? String(r.mdn_url) : `https://developer.mozilla.org${r.mdn_url}`,
      snippet: truncateText(String(r.summary || ""), 400),
    }));
  if (out.length === 0) throw new Error("no results parsed");
  return out.slice(0, ctx.n);
}

const OSV_ID_RE = /\b(?:CVE-\d{4}-\d{4,}|GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}|[A-Z]+-\d{4}-\d+)\b/i;
const OSV_ECOSYSTEMS = {
  npm: "npm", pypi: "PyPI", crates: "crates.io", "crates.io": "crates.io",
  cargo: "crates.io", go: "Go", golang: "Go", maven: "Maven",
};
const OSV_STOPWORDS = new Set([
  "package", "packages", "vulnerability", "vulnerabilities", "advisory", "cve", "osv",
]);
// OSV's /v1/query rejects a package query with no ecosystem (HTTP 400 "invalid
// query"), so a query that names none is asked against these and merged.
const OSV_DEFAULT_ECOSYSTEMS = ["npm", "PyPI", "crates.io", "Go", "Maven"];
function osvPackageQuery(query) {
  // ASCII-only tokenisation keeps the two runtimes identical (Python's \w is
  // Unicode-aware, JS's is not) and drops CJK prose like "漏洞".
  const ascii = String(query || "").replace(/[^\x00-\x7f]/g, " ");
  const tokens = ascii.toLowerCase().split(/\s+/)
    .map((t) => t.replace(/^[^a-z0-9@./-]+|[^a-z0-9@./-]+$/g, ""))
    .filter(Boolean);
  let ecosystem = "";
  const kept = [];
  for (const t of tokens) {
    const eco = OSV_ECOSYSTEMS[t];
    if (eco) { if (!ecosystem) ecosystem = eco; continue; }
    if (OSV_STOPWORDS.has(t)) continue;
    kept.push(t);
  }
  const name = kept.find((t) => /[a-z]/i.test(t) && t.length >= 2) || "";
  return { name, ecosystem };
}
function osvVulnHit(v) {
  const id = v && v.id ? String(v.id) : "";
  if (!id) return null;
  const aliases = (Array.isArray(v.aliases) ? v.aliases : []).map(String).filter(Boolean).join(", ");
  const severity = (Array.isArray(v.severity) ? v.severity : [])
    .map((s) => (s && s.score ? String(s.score) : "")).filter(Boolean).join(", ");
  const summary = String(v.summary || "");
  const sev = severity || (v.database_specific && v.database_specific.severity) || "";
  return {
    title: summary ? `${id}: ${summary}` : id,
    url: `https://osv.dev/vulnerability/${id}`,
    snippet: truncateText([aliases, sev, summary].filter(Boolean).join(" · "), 400),
  };
}
async function engineOsv(ctx) {
  const raw = String(ctx.query || "");
  const ident = raw.match(OSV_ID_RE);
  if (ident) {
    const id = ident[0];
    const { status, body, retryAfterMs } = await fetchText(`https://api.osv.dev/v1/vulns/${encodeURIComponent(id)}`, {
      timeout: ctx.timeout, headers: { accept: "application/json" },
    });
    if (status !== 200) throw httpBodyError(status, body, retryAfterMs);
    const hit = osvVulnHit(parseJson(body));
    if (!hit) throw new Error("no results parsed");
    return [hit];
  }
  const { name, ecosystem } = osvPackageQuery(ctx.intlQuery || ctx.query);
  if (!name) throw new Error("no package name in query");
  const ecosystems = ecosystem ? [ecosystem] : OSV_DEFAULT_ECOSYSTEMS;
  const out = [];
  const seen = new Set();
  for (const eco of ecosystems) {
    const { status, body, retryAfterMs } = await fetchText("https://api.osv.dev/v1/query", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ package: { name, ecosystem: eco } }),
      timeout: ctx.timeout,
    });
    if (status !== 200) throw httpBodyError(status, body, retryAfterMs);
    for (const v of parseJson(body)?.vulns || []) {
      const hit = osvVulnHit(v);
      if (hit && !seen.has(hit.url)) { seen.add(hit.url); out.push(hit); }
    }
  }
  if (out.length === 0) throw new Error("no results parsed");
  return out.slice(0, ctx.n);
}

async function engineNpm(ctx) {
  const q = ctx.intlQuery || ctx.query;
  const params = new URLSearchParams({ text: q, size: String(ctx.n) });
  const { status, body, retryAfterMs } = await fetchText(`https://registry.npmjs.org/-/v1/search?${params}`, {
    timeout: ctx.timeout, headers: { accept: "application/json" },
  });
  if (status !== 200) throw httpBodyError(status, body, retryAfterMs);
  const items = parseJson(body)?.objects || [];
  const out = items
    .map((o) => (o ? o.package : null))
    .filter((p) => p && p.name)
    .map((p) => ({
      title: p.version ? `${p.name}@${p.version}` : String(p.name),
      url: (p.links && p.links.npm) || `https://www.npmjs.com/package/${p.name}`,
      snippet: truncateText(String(p.description || ""), 400),
    }));
  if (out.length === 0) throw new Error("no results parsed");
  return out.slice(0, ctx.n);
}

async function engineCrates(ctx) {
  const q = ctx.intlQuery || ctx.query;
  const params = new URLSearchParams({ q, per_page: String(ctx.n) });
  // crates.io 403s requests that do not identify a real client (their crawler
  // policy) — the descriptive UA is a hard requirement, not a nicety.
  const { status, body, retryAfterMs } = await fetchText(`https://crates.io/api/v1/crates?${params}`, {
    timeout: ctx.timeout,
    headers: { accept: "application/json", "user-agent": DESCRIPTIVE_UA },
  });
  if (status !== 200) throw httpBodyError(status, body, retryAfterMs);
  const items = parseJson(body)?.crates || [];
  const out = items.filter((c) => c && c.name).map((c) => ({
    title: c.max_version ? `${c.name} v${c.max_version}` : String(c.name),
    url: `https://crates.io/crates/${c.name}`,
    snippet: truncateText([`${c.downloads ?? 0} downloads`, String(c.description || "")]
      .filter(Boolean).join(" · "), 400),
  }));
  if (out.length === 0) throw new Error("no results parsed");
  return out.slice(0, ctx.n);
}

async function engineDockerhub(ctx) {
  const q = ctx.intlQuery || ctx.query;
  const params = new URLSearchParams({ query: q, page_size: String(ctx.n) });
  const { status, body, retryAfterMs } = await fetchText(`https://hub.docker.com/v2/search/repositories/?${params}`, {
    timeout: ctx.timeout, headers: { accept: "application/json" },
  });
  if (status !== 200) throw httpBodyError(status, body, retryAfterMs);
  const items = parseJson(body)?.results || [];
  const out = items.filter((r) => r && r.repo_name).map((r) => {
    const name = String(r.repo_name);
    return {
      title: name,
      // A bare name is a Docker Official Image; namespaced repos are /r/.
      url: name.includes("/") ? `https://hub.docker.com/r/${name}` : `https://hub.docker.com/_/${name}`,
      snippet: truncateText([`${r.star_count ?? 0} stars`, `${r.pull_count ?? 0} pulls`,
        String(r.short_description || "")].filter(Boolean).join(" · "), 400),
    };
  });
  if (out.length === 0) throw new Error("no results parsed");
  return out.slice(0, ctx.n);
}

function devtoTag(query) {
  // dev.to tags are lowercase alphanumerics; a Chinese or prose query would
  // 404 the tag lookup, so fall back to the untagged front page instead.
  const ascii = String(query || "").replace(/[^\x00-\x7f]/g, " ");
  for (const t of ascii.toLowerCase().split(/[^a-z0-9]+/)) {
    if (t.length >= 2 && /[a-z]/.test(t)) return t;
  }
  return "";
}
async function engineDevto(ctx) {
  const tag = devtoTag(ctx.intlQuery || ctx.query);
  const params = tag
    ? new URLSearchParams({ tag, per_page: String(ctx.n) })
    : new URLSearchParams({ per_page: String(ctx.n) });
  const { status, body, retryAfterMs } = await fetchText(`https://dev.to/api/articles?${params}`, {
    timeout: ctx.timeout, headers: { accept: "application/json" },
  });
  if (status !== 200) throw httpBodyError(status, body, retryAfterMs);
  const items = parseJson(body);
  const out = (Array.isArray(items) ? items : [])
    .filter((a) => a && a.title && a.url)
    .map((a) => ({
      title: String(a.title),
      url: String(a.url),
      snippet: truncateText([String(a.description || ""),
        (Array.isArray(a.tag_list) ? a.tag_list : []).map(String).join(", "),
        `${a.positive_reactions_count ?? 0} reactions`].filter(Boolean).join(" · "), 400),
    }));
  if (out.length === 0) throw new Error("no results parsed");
  return out.slice(0, ctx.n);
}

async function engineZenodo(ctx) {
  const q = ctx.intlQuery || ctx.query;
  const params = new URLSearchParams({ q, size: String(ctx.n) });
  const { status, body, retryAfterMs } = await fetchText(`https://zenodo.org/api/records?${params}`, {
    timeout: ctx.timeout, headers: { accept: "application/json" },
  });
  if (status !== 200) throw httpBodyError(status, body, retryAfterMs);
  const items = parseJson(body)?.hits?.hits || [];
  const out = items.map((r) => {
    const md = (r && r.metadata) || {};
    const creators = (Array.isArray(md.creators) ? md.creators : [])
      .map((c) => (c && c.name ? String(c.name) : "")).filter(Boolean).join(", ");
    const recordId = r && r.id != null ? String(r.id) : "";
    const link = (r && r.links && r.links.self_html) || `https://zenodo.org/records/${recordId}`;
    return {
      title: String(md.title || ""),
      url: String(link),
      snippet: truncateText([creators, String(md.doi || ""), stripTags(String(md.description || ""))]
        .filter(Boolean).join(" · "), 400),
    };
  }).filter((h) => h.title && /^https?:\/\//.test(h.url));
  if (out.length === 0) throw new Error("no results parsed");
  return out.slice(0, ctx.n);
}

async function engineDoaj(ctx) {
  const q = ctx.intlQuery || ctx.query;
  const params = new URLSearchParams({ pageSize: String(ctx.n) });
  const { status, body, retryAfterMs } = await fetchText(`https://doaj.org/api/search/articles/${rfc3986(q)}?${params}`, {
    timeout: ctx.timeout, headers: { accept: "application/json" },
  });
  if (status !== 200) throw httpBodyError(status, body, retryAfterMs);
  const items = parseJson(body)?.results || [];
  const out = items.map((r) => {
    const bib = (r && r.bibjson) || {};
    const links = Array.isArray(bib.link) ? bib.link : [];
    const link = (links[0] && links[0].url) || `https://doaj.org/article/${r && r.id ? r.id : ""}`;
    const journal = bib.journal && bib.journal.title ? String(bib.journal.title) : "";
    const authors = (Array.isArray(bib.author) ? bib.author : [])
      .map((a) => (a && a.name ? String(a.name) : "")).filter(Boolean).join(", ");
    return {
      title: String(bib.title || ""),
      url: String(link),
      snippet: truncateText([String(bib.year || ""), journal, authors,
        stripTags(String(bib.abstract || ""))].filter(Boolean).join(" · "), 400),
    };
  }).filter((h) => h.title && /^https?:\/\//.test(h.url));
  if (out.length === 0) throw new Error("no results parsed");
  return out.slice(0, ctx.n);
}

async function engineArchive(ctx) {
  const q = ctx.intlQuery || ctx.query;
  const params = new URLSearchParams({ q, output: "json", rows: String(ctx.n) });
  const { status, body, retryAfterMs } = await fetchText(`https://archive.org/advancedsearch.php?${params}`, {
    timeout: ctx.timeout, headers: { accept: "application/json" },
  });
  if (status !== 200) throw httpBodyError(status, body, retryAfterMs);
  const docs = parseJson(body)?.response?.docs || [];
  const out = docs.filter((d) => d && d.identifier).map((d) => {
    const ident = String(d.identifier);
    const title = firstString(d.title) || ident;
    return {
      title,
      url: `https://archive.org/details/${ident}`,
      snippet: truncateText([String(d.year || ""), joinedString(d.creator),
        stripTags(joinedString(d.description))].filter(Boolean).join(" · "), 400),
    };
  });
  if (out.length === 0) throw new Error("no results parsed");
  return out.slice(0, ctx.n);
}

// ── Keyless vertical APIs, 2026-12 batch (auto tier) ──────────────────────────
// Probed against live endpoints on 2026-12-31. The maintainer
// pinned four behaviours here: bilibili is direct-only, single-shot and benches
// >= 15 min on -412; maven reranks exact artifact names and stamps the index
// date in the snippet; cdnjs reranks exact library names; scaff is English-only
// with an adult-host filter and stays backup.

const BILIBILI_BLOCK_MS = 15 * 60 * 1000;

async function engineBilibili(ctx) {
  const q = ctx.intlQuery || ctx.query;
  const params = new URLSearchParams({ search_type: "video", keyword: q });
  const { status, body, retryAfterMs } = await fetchText(
    `https://api.bilibili.com/x/web-interface/search/type?${params}`, {
      timeout: ctx.timeout,
      headers: { accept: "application/json", referer: "https://www.bilibili.com/" },
    });
  let parsed = null;
  if (typeof body === "string" && body.trim().startsWith("{")) {
    try { parsed = JSON.parse(body); } catch { parsed = null; }
  }
  if (status === 412 || (parsed && parsed.code === -412)) {
    const err = new Error("blocked by bilibili anti-bot (HTTP 412)");
    err.status = 412;
    err.resetMs = BILIBILI_BLOCK_MS;
    throw err;
  }
  if (status !== 200) throw httpBodyError(status, body, retryAfterMs);
  if (!parsed) parsed = parseJson(body);
  if (parsed.code !== 0) throw new Error(`bilibili error ${parsed.code}: ${parsed.message || ""}`);
  const items = parsed.data && Array.isArray(parsed.data.result) ? parsed.data.result : [];
  const out = items.map((r) => {
    const raw = String(r.arcurl || "");
    const url = raw ? raw.replace(/^http:\/\//, "https://")
      : (r.bvid ? `https://www.bilibili.com/video/${r.bvid}` : "");
    const play = Number(r.play);
    return {
      title: stripTags(String(r.title || "")),
      url,
      snippet: truncateText([
        String(r.author || ""),
        String(r.typename || ""),
        Number.isFinite(play) && play > 0 ? `${play} 播放` : "",
        String(r.duration || ""),
        stripTags(String(r.description || "")),
      ].filter(Boolean).join(" · "), 400),
    };
  }).filter((h) => h.title && /^https?:\/\//.test(h.url));
  if (out.length === 0) throw new Error("no results parsed");
  return out.slice(0, ctx.n);
}

async function engineGitlab(ctx) {
  const q = ctx.intlQuery || ctx.query;
  const params = new URLSearchParams({
    search: q, order_by: "star_count", sort: "desc", per_page: String(ctx.n),
  });
  const { status, body, retryAfterMs } = await fetchText(`https://gitlab.com/api/v4/projects?${params}`, {
    timeout: ctx.timeout, headers: { accept: "application/json" },
  });
  if (status !== 200) throw httpBodyError(status, body, retryAfterMs);
  const parsed = parseJson(body);
  const items = Array.isArray(parsed) ? parsed : [];
  const out = items
    .filter((r) => r && r.web_url && (r.path_with_namespace || r.name))
    .map((r) => ({
      title: String(r.path_with_namespace || r.name),
      url: String(r.web_url),
      snippet: truncateText([
        `${numOr(r.star_count)} stars`,
        `${numOr(r.forks_count)} forks`,
        oneLine(String(r.description || "")),
      ].filter(Boolean).join(" · "), 400),
    }));
  if (out.length === 0) throw new Error("no results parsed");
  return out.slice(0, ctx.n);
}

async function engineGopkg(ctx) {
  const q = ctx.intlQuery || ctx.query;
  const params = new URLSearchParams({ q, limit: String(ctx.n) });
  const { status, body, retryAfterMs } = await fetchText(`https://pkg.go.dev/v1/search?${params}`, {
    timeout: ctx.timeout, headers: { accept: "application/json" },
  });
  if (status !== 200) throw httpBodyError(status, body, retryAfterMs);
  const items = parseJson(body)?.items || [];
  const out = items.filter((r) => r && r.packagePath).map((r) => {
    const imported = r.importedByCounts && r.importedByCounts.packages != null
      ? `${r.importedByCounts.packages} importers` : "";
    return {
      title: String(r.packagePath),
      url: `https://pkg.go.dev/${String(r.packagePath)}`,
      snippet: truncateText([String(r.synopsis || ""), String(r.version || ""), imported]
        .filter(Boolean).join(" · "), 400),
    };
  }).filter((h) => h.title && /^https?:\/\//.test(h.url));
  if (out.length === 0) throw new Error("no results parsed");
  return out.slice(0, ctx.n);
}

const MAVEN_SOLR = "https://search.maven.org/solrsearch/select";

function mavenRank(d, q) {
  const g = String(d.g || "").toLowerCase();
  const a = String(d.a || "").toLowerCase();
  const id = String(d.id || "").toLowerCase();
  if (id && id === q) return 0;
  if (a === q && g === q) return 1;
  if (a === q) return 2;
  if (g === q) return 3;
  return 4;
}
/** Stable reorder: exact artifact (or group / group:artifact) matches first. */
export function mavenOrderDocs(docs, query) {
  const q = String(query || "").trim().toLowerCase();
  return docs
    .map((d, i) => ({ d, i, rank: mavenRank(d, q) }))
    .sort((x, y) => x.rank - y.rank || x.i - y.i)
    .map((x) => x.d);
}
/** Stable reorder: items whose `field` equals the query (case-insensitive) first. */
export function exactNameFirst(items, query, field) {
  const q = String(query || "").trim().toLowerCase();
  if (!q) return items;
  const exact = [], rest = [];
  for (const it of items) {
    const v = String((it && it[field]) || "").trim().toLowerCase();
    (v === q ? exact : rest).push(it);
  }
  return exact.concat(rest);
}

async function engineMaven(ctx) {
  const q = ctx.intlQuery || ctx.query;
  const params = new URLSearchParams({ q, rows: String(Math.max(ctx.n * 3, 30)), wt: "json" });
  const { status, body, retryAfterMs } = await fetchText(`${MAVEN_SOLR}?${params}`, {
    timeout: ctx.timeout, headers: { accept: "application/json" },
  });
  if (status !== 200) throw httpBodyError(status, body, retryAfterMs);
  const docs = (parseJson(body)?.response?.docs || []).filter((d) => d && (d.id || d.a));
  const out = mavenOrderDocs(docs, q).map((d) => {
    const g = String(d.g || "");
    const a = String(d.a || "");
    const id = String(d.id || (g && a ? `${g}:${a}` : a));
    const ts = Number(d.timestamp);
    const day = Number.isFinite(ts) && ts > 0 ? new Date(ts).toISOString().slice(0, 10) : "";
    return {
      title: id,
      url: g && a ? `https://search.maven.org/artifact/${g}/${a}` : "",
      snippet: truncateText([
        d.latestVersion ? `latest ${d.latestVersion}` : "",
        d.versionCount != null ? `${d.versionCount} versions` : "",
        day ? `index ${day}` : "",
      ].filter(Boolean).join(" · "), 400),
    };
  }).filter((h) => h.title && /^https?:\/\//.test(h.url));
  if (out.length === 0) throw new Error("no results parsed");
  return out.slice(0, ctx.n);
}

async function nugetSearchEndpoint(ctx) {
  const { status, body, retryAfterMs } = await fetchText("https://api.nuget.org/v3/index.json", {
    timeout: ctx.timeout, headers: { accept: "application/json" },
  });
  if (status !== 200) throw httpBodyError(status, body, retryAfterMs);
  const resources = (parseJson(body)?.resources || []).filter((r) => r && r["@id"]);
  const svc = resources.find((r) => r["@type"] === "SearchQueryService")
    || resources.find((r) => String(r["@type"] || "").startsWith("SearchQueryService"));
  if (!svc) throw new Error("nuget service index has no SearchQueryService");
  return String(svc["@id"]);
}

async function engineNuget(ctx) {
  const endpoint = await nugetSearchEndpoint(ctx);
  const params = new URLSearchParams({ q: ctx.intlQuery || ctx.query, take: String(ctx.n) });
  const sep = endpoint.includes("?") ? "&" : "?";
  const { status, body, retryAfterMs } = await fetchText(`${endpoint}${sep}${params}`, {
    timeout: ctx.timeout, headers: { accept: "application/json" },
  });
  if (status !== 200) throw httpBodyError(status, body, retryAfterMs);
  const items = parseJson(body)?.data || [];
  const out = items.filter((r) => r && r.id).map((r) => {
    const title = r.title && r.title !== r.id ? `${r.title} (${r.id})` : String(r.id);
    return {
      title: String(title),
      url: `https://www.nuget.org/packages/${String(r.id)}`,
      snippet: truncateText([
        r.version ? `v${r.version}` : "",
        r.totalDownloads != null ? `${r.totalDownloads} downloads` : "",
        oneLine(String(r.description || "")),
      ].filter(Boolean).join(" · "), 400),
    };
  });
  if (out.length === 0) throw new Error("no results parsed");
  return out.slice(0, ctx.n);
}

async function engineRubygems(ctx) {
  const q = ctx.intlQuery || ctx.query;
  const params = new URLSearchParams({ query: q });
  const { status, body, retryAfterMs } = await fetchText(`https://rubygems.org/api/v1/search.json?${params}`, {
    timeout: ctx.timeout, headers: { accept: "application/json" },
  });
  if (status !== 200) throw httpBodyError(status, body, retryAfterMs);
  const parsed = parseJson(body);
  const items = Array.isArray(parsed) ? parsed : [];
  const out = items.filter((r) => r && r.name).map((r) => ({
    title: String(r.name),
    url: String(r.project_uri || `https://rubygems.org/gems/${r.name}`),
    snippet: truncateText([
      r.version ? `v${r.version}` : "",
      r.downloads != null ? `${r.downloads} downloads` : "",
      oneLine(String(r.info || "")),
    ].filter(Boolean).join(" · "), 400),
  })).filter((h) => h.title && /^https?:\/\//.test(h.url));
  if (out.length === 0) throw new Error("no results parsed");
  return out.slice(0, ctx.n);
}

async function enginePackagist(ctx) {
  const q = ctx.intlQuery || ctx.query;
  const params = new URLSearchParams({ q });
  const { status, body, retryAfterMs } = await fetchText(`https://packagist.org/search.json?${params}`, {
    timeout: ctx.timeout, headers: { accept: "application/json" },
  });
  if (status !== 200) throw httpBodyError(status, body, retryAfterMs);
  const items = parseJson(body)?.results || [];
  const out = items.filter((r) => r && r.name).map((r) => ({
    title: String(r.name),
    url: String(r.url || `https://packagist.org/packages/${r.name}`),
    snippet: truncateText([
      r.downloads != null ? `${r.downloads} downloads` : "",
      r.favers != null ? `${r.favers} favers` : "",
      oneLine(String(r.description || "")),
    ].filter(Boolean).join(" · "), 400),
  })).filter((h) => h.title && /^https?:\/\//.test(h.url));
  if (out.length === 0) throw new Error("no results parsed");
  return out.slice(0, ctx.n);
}

async function engineCdnjs(ctx) {
  const q = ctx.intlQuery || ctx.query;
  const params = new URLSearchParams({
    search: q, fields: "name,description,version", limit: String(Math.max(ctx.n, 20)),
  });
  const { status, body, retryAfterMs } = await fetchText(`https://api.cdnjs.com/libraries?${params}`, {
    timeout: ctx.timeout, headers: { accept: "application/json" },
  });
  if (status !== 200) throw httpBodyError(status, body, retryAfterMs);
  const items = (parseJson(body)?.results || []).filter((r) => r && r.name);
  const out = exactNameFirst(items, q, "name").map((r) => ({
    title: String(r.name),
    url: `https://cdnjs.com/libraries/${String(r.name)}`,
    snippet: truncateText([
      r.version ? String(r.version) : "",
      oneLine(String(r.description || "")),
    ].filter(Boolean).join(" · "), 400),
  }));
  if (out.length === 0) throw new Error("no results parsed");
  return out.slice(0, ctx.n);
}

// ArtifactHub repository kind enum (artifacthub/pkg/hub/repo.go GetKindName).
const AH_KINDS = {
  0: "helm", 1: "falco", 2: "opa", 3: "olm", 4: "tbaction", 5: "krew",
  6: "helm-plugin", 7: "tekton-task", 8: "keda-scaler", 9: "coredns", 10: "keptn",
  11: "tekton-pipeline", 12: "container", 13: "kubewarden", 14: "gatekeeper", 15: "kyverno",
  16: "knative-client-plugin", 17: "backstage", 18: "argo-template", 19: "kubearmor", 20: "kcl",
  21: "headlamp", 22: "inspektor-gadget", 23: "tekton-stepaction", 24: "meshery", 25: "opencost",
  26: "radius", 27: "bootc", 28: "kagent",
};

async function engineArtifacthub(ctx) {
  const q = ctx.intlQuery || ctx.query;
  const params = new URLSearchParams({ ts_query_web: q, limit: String(ctx.n) });
  const { status, body, retryAfterMs } = await fetchText(`https://artifacthub.io/api/v1/packages/search?${params}`, {
    timeout: ctx.timeout, headers: { accept: "application/json" },
  });
  if (status !== 200) throw httpBodyError(status, body, retryAfterMs);
  const items = parseJson(body)?.packages || [];
  const out = [];
  for (const r of items) {
    if (!r || !r.name) continue;
    const repo = r.repository && typeof r.repository === "object" ? r.repository : {};
    const repoName = String(repo.name || "");
    const kindName = AH_KINDS[repo.kind];
    if (!kindName || !repoName) continue;
    out.push({
      title: String(r.name),
      url: `https://artifacthub.io/packages/${kindName}/${repoName}/${String(r.name)}`,
      snippet: truncateText([
        repoName,
        r.version ? `v${r.version}` : "",
        r.app_version ? `app ${r.app_version}` : "",
        r.stars != null ? `${r.stars} stars` : "",
        oneLine(String(r.description || "")),
      ].filter(Boolean).join(" · "), 400),
    });
  }
  if (out.length === 0) throw new Error("no results parsed");
  return out.slice(0, ctx.n);
}

async function engineEuropepmc(ctx) {
  const q = ctx.intlQuery || ctx.query;
  const params = new URLSearchParams({
    query: q, format: "json", pageSize: String(ctx.n), resultType: "lite",
  });
  const { status, body, retryAfterMs } = await fetchText(
    `https://www.ebi.ac.uk/europepmc/webservices/rest/search?${params}`, {
      timeout: ctx.timeout, headers: { accept: "application/json" },
    });
  if (status !== 200) throw httpBodyError(status, body, retryAfterMs);
  const items = parseJson(body)?.resultList?.result || [];
  const out = items
    .filter((r) => r && r.title && (r.id || r.pmid || r.doi))
    .map((r) => {
      const id = String(r.id || r.pmid || "");
      return {
        title: stripTags(String(r.title)),
        url: r.doi ? `https://doi.org/${String(r.doi)}`
          : `https://europepmc.org/article/${String(r.source || "MED")}/${id}`,
        snippet: truncateText([
          String(r.authorString || ""),
          String(r.journalTitle || ""),
          String(r.pubYear || ""),
          r.doi ? `doi:${r.doi}` : "",
        ].filter(Boolean).join(" · "), 400),
      };
    });
  if (out.length === 0) throw new Error("no results parsed");
  return out.slice(0, ctx.n);
}

async function engineOpenlibrary(ctx) {
  const q = ctx.intlQuery || ctx.query;
  const params = new URLSearchParams({ q, limit: String(ctx.n) });
  const { status, body, retryAfterMs } = await fetchText(`https://openlibrary.org/search.json?${params}`, {
    timeout: ctx.timeout, headers: { accept: "application/json" },
  });
  if (status !== 200) throw httpBodyError(status, body, retryAfterMs);
  const docs = parseJson(body)?.docs || [];
  const out = docs.filter((r) => r && r.title && r.key).map((r) => {
    const key = String(r.key);
    return {
      title: String(r.title),
      url: /^https?:\/\//.test(key) ? key : `https://openlibrary.org${key}`,
      snippet: truncateText([
        joinedString(r.author_name),
        r.first_publish_year ? String(r.first_publish_year) : "",
        r.edition_count != null ? `${r.edition_count} editions` : "",
      ].filter(Boolean).join(" · "), 400),
    };
  });
  if (out.length === 0) throw new Error("no results parsed");
  return out.slice(0, ctx.n);
}

// ── Keyless backups, 2026-12 batch (opt-in tier) ──────────────────────────────

const SCAFF_BAD_HOST_RE = /porn|xxx|hentai|onlyfans|xvideos|xnxx|redtube|youporn|chaturbate|spankbang|eporner|(?:^|\.)(?:sex|adult|nsfw)\./i;

/** Adult/spam host filter for scaff (Chinese queries leaked pornpics.com in the probe). */
export function scaffUrlAllowed(url) {
  let host;
  try { host = new URL(String(url)).hostname.toLowerCase(); } catch { return false; }
  if (!host) return false;
  return !SCAFF_BAD_HOST_RE.test(host);
}

async function engineScaff(ctx) {
  if (prefersZh(ctx)) throw new Error("scaff only serves English queries");
  const q = ctx.intlQuery || ctx.query;
  const params = new URLSearchParams({ q, num: String(ctx.n) });
  const { status, body, retryAfterMs } = await fetchText(`https://search.scaff.dev/api/search?${params}`, {
    timeout: ctx.timeout, headers: { accept: "application/json" },
  });
  if (status !== 200) throw httpBodyError(status, body, retryAfterMs);
  const items = parseJson(body)?.results || [];
  const out = items
    .filter((r) => r && r.title && /^https?:\/\//.test(String(r.url || "")) && scaffUrlAllowed(r.url))
    .map((r) => ({
      title: stripTags(String(r.title)),
      url: String(r.url),
      snippet: truncateText(oneLine(String(r.snippet || "")), 400),
    }));
  if (out.length === 0) throw new Error("no results parsed");
  return out.slice(0, ctx.n);
}

/** Parse context.dev's plain-text answer: "[N] Title: … / URL Source: … / Description: …". */
export function parseContextdev(ctx, body) {
  const out = [];
  let cur = null;
  for (const line of String(body).split(/\r?\n/)) {
    let m = line.match(/^\[(\d+)\] Title:\s*(.*)$/);
    if (m) {
      cur = { title: m[2].trim(), url: "", snippet: "", desc: false };
      out.push(cur);
      continue;
    }
    if (!cur) continue;
    m = line.match(/^\[(\d+)\] URL Source:\s*(\S+)/);
    if (m) { cur.url = m[2]; continue; }
    m = line.match(/^\[(\d+)\] Description:\s*(.*)$/);
    if (m) { cur.snippet = m[2].trim(); cur.desc = true; continue; }
    if (cur.desc && cur.snippet.length < 400) {
      const t = line.trim();
      if (t && !/^\[\d+\]/.test(t)) cur.snippet += " " + t;
    }
  }
  const hits = out
    .filter((h) => h.title && /^https?:\/\//.test(h.url))
    .map((h) => ({
      title: stripTags(h.title),
      url: h.url,
      snippet: truncateText(oneLine(stripTags(h.snippet)), 400),
    }));
  if (hits.length === 0) throw new Error("no results parsed");
  return hits.slice(0, ctx.n);
}

async function engineContextdev(ctx) {
  const q = ctx.intlQuery || ctx.query;
  const path = rfc3986(q).replace(/%20/g, "+");
  const { status, body, retryAfterMs } = await fetchText(`https://s.context.dev/${path}`, {
    timeout: ctx.timeout, headers: { accept: "text/plain" },
  });
  if (status !== 200) throw httpBodyError(status, body, retryAfterMs);
  return parseContextdev(ctx, body);
}

export {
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
  osvPackageQuery, devtoTag, rfc3986,
  arxivQueryParams, parseExaMcpText, searxngBaseAndAuth,
};
