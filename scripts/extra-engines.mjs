/**
 * Extra search providers — the key-gated half of the catalogue.
 *
 * Every engine here needs an API key; without one it reports SKIP in doctor and
 * never runs. They are grouped by the shape of their API so the boilerplate
 * stays small:
 *
 *   - "organic"  GET/POST -> { organic_results: [...] }      (Google-shaped)
 *   - "results"  GET/POST -> { results: [...] }              (most modern APIs)
 *   - "walk"     unknown/agentic shape -> walk the JSON for url-bearing objects
 *
 * Contracts were taken from the provider implementations in pi-web-access
 * (the built-in web_search tool) so the request bodies match what actually
 * works. Endpoints and auth styles are per provider; see each entry.
 *
 * NOTE: none of these can be exercised without the matching key, so they are
 * implemented but unverified against the live API. Each one fails with a clear
 * "key not set" / "auth rejected" message rather than crashing.
 */

const MIN_TIMEOUT = 12000;

import { truncateText } from "./safe-text.mjs";
import { engineCredential } from "./cooldown.mjs";
import { serpGoogleTbs, startDateOf, daysOf } from "./time-range.mjs";

// ── Parsers ──────────────────────────────────────────────────────────────
// Kept at module scope so tests can exercise them without a network call or
// an API key. Each one takes the provider's raw envelope and returns the same
// { title, url, snippet } rows every other engine produces, or throws with a
// message that names what went wrong.

const ZHIHU_MCP_URL = "https://developer.zhihu.com/api/mcp/v1";

/** MCP answers `{ result: { content: [{ type, text }] } }`; the payload is text. */
export function mcpContentText(data) {
  const content = data?.result?.content;
  if (!Array.isArray(content)) return "";
  const text = content.find((c) => c && typeof c.text === "string");
  return text ? text.text : "";
}

/** One Zhihu item → one row, or null when it has no usable URL. */
function zhihuRow(it) {
  if (!it || typeof it.url !== "string" || !/^https?:\/\//.test(it.url)) return null;
  const date = Number.isFinite(it.edit_time) && it.edit_time > 0
    ? new Date(it.edit_time * 1000).toISOString().slice(0, 10)
    : "";
  const author = typeof it.author_name === "string" ? it.author_name.trim() : "";
  const meta = [date, author].filter(Boolean).join(" · ");
  const body = truncateText(String(it.summary || "").replace(/\s+/g, " ").trim(), 400, { marker: "" });
  return {
    title: truncateText(String(it.title || it.url).replace(/\s+/g, " ").trim(), 200, { marker: "" }),
    url: it.url,
    snippet: meta ? (body ? `${meta} · ${body}` : meta) : body,
  };
}

/**
 * Zhihu wraps the real payload in JSON *inside* the MCP text block and reports
 * failures as `{ code: 40001 }` with HTTP 200. Treating that as "zero results"
 * would hide an auth or quota problem behind an empty list.
 */
export function zhihuToResults(data, n = 10) {
  const text = mcpContentText(data);
  if (!text) throw new Error("zhihu: empty MCP content");
  let inner;
  try {
    inner = JSON.parse(text);
  } catch {
    throw new Error(`zhihu: content is not JSON (${truncateText(text, 120, { marker: "" })})`);
  }
  if (typeof inner?.code === "number" && inner.code !== 0) {
    throw new Error(`zhihu API error ${inner.code}: ${truncateText(String(inner.message || ""), 160, { marker: "" })}`);
  }
  const items = inner?.data?.items;
  if (!Array.isArray(items)) throw new Error("zhihu: response has no data.items");
  const out = items.map(zhihuRow).filter(Boolean).slice(0, n);
  if (out.length === 0) throw new Error("no results parsed");
  return out;
}

/** Zhihu's native time filter: `publish_time>=<unix seconds>`. */
export function zhihuFilter(time) {
  if (!time) return "";
  const t = Date.parse(`${startDateOf(time)}T00:00:00Z`);
  return Number.isFinite(t) ? `publish_time>=${Math.floor(t / 1000)}` : "";
}

const YANDEX_URL = "https://searchapi.api.cloud.yandex.net/v2/web/search";

// Yandex splits the index by market; the language flag picks one. "com" is the
// international index and the only sane default for a query with no lang.
export const YANDEX_SEARCH_TYPES = {
  ru: "SEARCH_TYPE_RU", tr: "SEARCH_TYPE_TR", kk: "SEARCH_TYPE_KK",
  be: "SEARCH_TYPE_BE", uz: "SEARCH_TYPE_UZ",
};

export function yandexSearchType(lang) {
  return YANDEX_SEARCH_TYPES[String(lang || "").trim().toLowerCase()] || "SEARCH_TYPE_COM";
}

// Yandex only accepts these three buckets, so a 5-day window becomes 2 weeks.
const YANDEX_PERIODS = [[1, "PERIOD_DAY"], [14, "PERIOD_2_WEEKS"], [31, "PERIOD_MONTH"]];

export function yandexPeriod(time) {
  const days = daysOf(time);
  if (!Number.isFinite(days) || days <= 0) return "";
  for (const [max, period] of YANDEX_PERIODS) if (days <= max) return period;
  return "";
}

const xmlText = (raw) => String(raw ?? "")
  .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
  .replace(/<[^>]*>/g, " ")
  .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"')
  .replace(/&apos;/g, "'").replace(/&amp;/g, "&")
  // Titles arrive with their markup entity-escaped, so stripping <...> before
  // unescaping leaves a literal "<b>" in the text. Strip again afterwards, but
  // only real tag shapes — "a < b > c" must survive.
  .replace(/<\/?[a-zA-Z][^>]*>/g, " ")
  .replace(/\s+/g, " ").trim();

/** `20250101` or `20250101T120000` → `2025-01-01`. */
function yandexDate(raw) {
  const m = String(raw ?? "").trim().match(/^(\d{4})(\d{2})(\d{2})/);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : "";
}

/**
 * The REST API answers with Base64 XML (`rawData`), not JSON rows: one <doc>
 * per hit, <passage> children for the snippet, <modtime> for the date.
 */
export function parseYandexXml(xml, n = 10) {
  const out = [];
  for (const m of String(xml ?? "").matchAll(/<doc(?:\s[^>]*)?>([\s\S]*?)<\/doc>/g)) {
    const block = m[1];
    const url = xmlText(block.match(/<url>([\s\S]*?)<\/url>/)?.[1]);
    if (!/^https?:\/\//.test(url)) continue;
    const title = xmlText(block.match(/<title>([\s\S]*?)<\/title>/)?.[1]);
    const passages = [...block.matchAll(/<passage>([\s\S]*?)<\/passage>/g)]
      .map((p) => xmlText(p[1])).filter(Boolean);
    const date = yandexDate(xmlText(block.match(/<modtime>([\s\S]*?)<\/modtime>/)?.[1]));
    const body = truncateText(passages.slice(0, 3).join(" "), 400, { marker: "" });
    out.push({
      title: truncateText(title || url, 200, { marker: "" }),
      url,
      snippet: date ? (body ? `${date} · ${body}` : date) : body,
    });
    if (out.length >= n) break;
  }
  if (out.length === 0) throw new Error("yandex: no <doc> entries in the XML");
  return out;
}

/** DeepSeek's native rows: `summary` is the long text, `snippet` the short one. */
export function deepseekRow(r) {
  if (!r || typeof r.url !== "string" || !r.url) return null;
  const summary = String(r.summary || "").trim();
  const snip = String(r.snippet || "").trim();
  const parts = [];
  const date = String(r.date || "").slice(0, 10);
  const site = String(r.site_name || r.site || "").trim();
  if (date) parts.push(date);
  if (site) parts.push(site);
  if (summary) parts.push(summary);
  if (snip && snip !== summary) parts.push(snip);
  const body = parts.join(" · ").replace(/\s+/g, " ").trim();
  return {
    title: truncateText(String(r.title || r.url).replace(/\s+/g, " ").trim(), 200, { marker: "" }),
    url: r.url,
    snippet: truncateText(body, 400, { marker: "" }),
  };
}

function claudeRow(url, title, date) {
  if (typeof url !== "string" || !/^https?:\/\//.test(url)) return null;
  return {
    title: truncateText(String(title || url), 200, { marker: "" }),
    url,
    snippet: typeof date === "string" ? date : "",
  };
}

/** Search-result blocks first, then citation blocks — both carry URLs. */
export function claudeToResults(data, n = 10) {
  if (data?.error) {
    throw new Error(`claude API error: ${truncateText(String(data.error.message || ""), 200, { marker: "" })}`);
  }
  const rows = [];
  const seen = new Set();
  const add = (url, title, date) => {
    const row = claudeRow(url, title, date);
    if (!row || seen.has(row.url)) return;
    seen.add(row.url);
    rows.push(row);
  };
  for (const block of data?.content || []) {
    if (block?.type === "web_search_tool_result" && Array.isArray(block.content)) {
      for (const hit of block.content) {
        if (hit?.type === "web_search_result") add(hit.url, hit.title, hit.page_age);
      }
    }
    if (block?.type === "text" && Array.isArray(block.citations)) {
      for (const c of block.citations) {
        if (c?.type === "web_search_result_location") add(c.url, c.title, "");
      }
    }
  }
  if (rows.length === 0) throw new Error("claude: no web_search results in the response");
  return rows.slice(0, n);
}

export function buildExtraEngines({ fetchText, parseJson }) {
  const request = async (url, { method = "POST", headers = {}, body, timeout = MIN_TIMEOUT } = {}) => {
    const res = await fetchText(url, {
      method,
      headers: { accept: "application/json", ...(body ? { "content-type": "application/json" } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
      timeout: Math.max(timeout, MIN_TIMEOUT),
    });
    if (res.status === 401 || res.status === 403) throw new Error(`auth rejected (HTTP ${res.status}) — check the API key`);
    if (res.status === 429) throw new Error("rate limit (HTTP 429) — retry later or raise the plan");
    if (res.status !== 200) throw new Error(`HTTP ${res.status}: ${res.body.slice(0, 120)}`);
    return parseJson(res.body);
  };

  const trim = (s, n = 400) => truncateText(String(s ?? "").replace(/\s+/g, " ").trim(), n, { marker: "" });

  // Pick title/url/snippet out of the shapes we see in the wild.
  const normalize = (item) => {
    if (!item || typeof item !== "object") return null;
    const url = item.url || item.link || item.href || item.source_url;
    if (typeof url !== "string" || !/^https?:\/\//.test(url)) return null;
    const title = item.title || item.name || item.heading || url;
    const snippet = item.snippet || item.description || item.content || item.summary || item.excerpt || "";
    return { title: trim(title, 200), url, snippet: trim(snippet) };
  };

  // Depth-limited walk for providers whose envelope we cannot pin down.
  const walk = (node, out, limit, depth = 0) => {
    if (out.length >= limit || depth > 6 || node == null) return out;
    if (Array.isArray(node)) {
      for (const v of node) walk(v, out, limit, depth + 1);
      return out;
    }
    if (typeof node !== "object") return out;
    const item = normalize(node);
    if (item) { out.push(item); return out; }
    for (const v of Object.values(node)) walk(v, out, limit, depth + 1);
    return out;
  };

  const collect = (items, ctx, mapper = normalize) => {
    const out = [];
    for (const raw of items || []) {
      const r = mapper(raw);
      if (r) out.push(r);
      if (out.length >= ctx.n) break;
    }
    if (out.length === 0) throw new Error("no results parsed");
    return out;
  };

  const organicOf = (data) => data?.organic_results || data?.organic || data?.results || [];

  const engines = {
    // ── Google-shaped SERP resellers ─────────────────────────────────────
    serpapi: {
      key: "SERPAPI_API_KEY",
      fn: async (ctx) => {
        const p = new URLSearchParams({
          engine: "google", q: ctx.query, num: String(Math.min(ctx.n, 10)),
          api_key: engineCredential(ctx, "SERPAPI_API_KEY"),
        });
        // Google's own tbs syntax, forwarded verbatim by SerpApi.
        const tbs = serpGoogleTbs(ctx.time);
        if (tbs) p.set("tbs", tbs);
        const data = await request(`https://serpapi.com/search.json?${p}`, { method: "GET" });
        return collect(organicOf(data), ctx);
      },
    },
    serpbase: {
      key: "SERPBASE_API_KEY",
      fn: async (ctx) => {
        const p = new URLSearchParams({ q: ctx.query, api_key: engineCredential(ctx, "SERPBASE_API_KEY") });
        const data = await request(`https://api.serpbase.dev/google/search?${p}`, { method: "GET" });
        return collect(organicOf(data), ctx);
      },
    },
    searchapi: {
      key: "SEARCHAPI_API_KEY",
      fn: async (ctx) => {
        const p = new URLSearchParams({
          engine: "google", q: ctx.query, num: String(Math.min(ctx.n, 10)),
          api_key: engineCredential(ctx, "SEARCHAPI_API_KEY"),
        });
        const data = await request(`https://www.searchapi.io/api/v1/search?${p}`, { method: "GET" });
        return collect(organicOf(data), ctx);
      },
    },
    serply: {
      key: "SERPLY_API_KEY",
      fn: async (ctx) => {
        const p = new URLSearchParams({ q: ctx.query, num: String(Math.min(ctx.n, 10)) });
        const data = await request(`https://api.serply.io/v1/search?${p}`, {
          method: "GET", headers: { "x-api-key": engineCredential(ctx, "SERPLY_API_KEY") },
        });
        return collect(organicOf(data), ctx);
      },
    },
    xcrawl: {
      key: "XCRAWL_API_KEY",
      fn: async (ctx) => {
        const data = await request("https://run.xcrawl.com/v1/serp", {
          headers: { authorization: `Bearer ${engineCredential(ctx, "XCRAWL_API_KEY")}` },
          body: { query: ctx.query, num_results: Math.min(ctx.n, 10) },
        });
        return collect(organicOf(data), ctx);
      },
    },

    // ── Modern "results[]" APIs ──────────────────────────────────────────
    kagi: {
      key: "KAGI_API_KEY",
      fn: async (ctx) => {
        const data = await request("https://kagi.com/api/v1/search", {
          headers: { authorization: `Bearer ${engineCredential(ctx, "KAGI_API_KEY")}` },
          body: { query: ctx.query, limit: Math.min(ctx.n, 10) },
        });
        return collect(walk(data, [], ctx.n), ctx, (x) => x);
      },
    },
    serpdive: {
      key: "SERPDIVE_API_KEY",
      fn: async (ctx) => {
        const data = await request("https://api.serpdive.com/v1/search", {
          headers: { authorization: `Bearer ${engineCredential(ctx, "SERPDIVE_API_KEY")}` },
          body: { query: ctx.query, max_results: Math.min(ctx.n, 10) },
        });
        return collect(data?.results || [], ctx);
      },
    },
    valyu: {
      key: "VALYU_API_KEY",
      fn: async (ctx) => {
        const data = await request("https://api.valyu.ai/v1/search", {
          headers: { authorization: `Bearer ${engineCredential(ctx, "VALYU_API_KEY")}` },
          body: { query: ctx.query, max_num_results: Math.min(ctx.n, 10) },
        });
        return collect(data?.results || data?.data || [], ctx);
      },
    },
    you: {
      key: "YOU_API_KEY",
      fn: async (ctx) => {
        const body = { query: ctx.query, count: Math.min(ctx.n, 10) };
        // You.com takes an absolute lower bound rather than a bucket.
        const after = startDateOf(ctx.time);
        if (after) body.after_date = after;
        const data = await request("https://ydc-index.io/v1/search", {
          headers: { "x-api-key": engineCredential(ctx, "YOU_API_KEY") },
          body,
        });
        return collect(walk(data, [], ctx.n), ctx, (x) => x);
      },
    },
    jina: {
      key: "JINA_API_KEY",
      fn: async (ctx) => {
        const p = new URLSearchParams({ q: ctx.query, count: String(Math.min(ctx.n, 10)) });
        const data = await request(`https://s.jina.ai/?${p}`, {
          method: "GET", headers: { authorization: `Bearer ${engineCredential(ctx, "JINA_API_KEY")}` },
        });
        return collect(data?.data || [], ctx);
      },
    },
    search1api: {
      key: "SEARCH1API_API_KEY",
      fn: async (ctx) => {
        const data = await request("https://api.search1api.com/search", {
          headers: { authorization: `Bearer ${engineCredential(ctx, "SEARCH1API_API_KEY")}` },
          body: { query: ctx.query, max_results: Math.min(ctx.n, 10) },
        });
        return collect(data?.results || [], ctx);
      },
    },
    searchinfinity: {
      key: "SEARCHINFINITY_API_KEY",
      fn: async (ctx) => {
        const data = await request("https://torchlight.byteintlapi.com/search_api/web_search", {
          headers: { authorization: `Bearer ${engineCredential(ctx, "SEARCHINFINITY_API_KEY")}` },
          body: { query: ctx.query, count: Math.min(ctx.n, 10) },
        });
        return collect(walk(data, [], ctx.n), ctx, (x) => x);
      },
    },
    querit: {
      key: "QUERIT_API_KEY",
      fn: async (ctx) => {
        const data = await request("https://api.querit.ai/v1/search", {
          headers: { authorization: `Bearer ${engineCredential(ctx, "QUERIT_API_KEY")}` },
          body: { query: ctx.query, max_results: Math.min(ctx.n, 10) },
        });
        return collect(data?.results || data?.data || [], ctx);
      },
    },
    sofya: {
      key: "SOFYA_API_KEY",
      fn: async (ctx) => {
        const data = await request("https://sofya.co/v1/search", {
          headers: { authorization: `Bearer ${engineCredential(ctx, "SOFYA_API_KEY")}` },
          body: { query: ctx.query, max_results: Math.min(ctx.n, 10) },
        });
        return collect(data?.results || [], ctx);
      },
    },
    outcrawl: {
      key: "OUTCRAWL_API_KEY",
      fn: async (ctx) => {
        const data = await request("https://api.outcrawl.ai/v1/search", {
          headers: { authorization: `Bearer ${engineCredential(ctx, "OUTCRAWL_API_KEY")}` },
          body: { query: ctx.query, max_results: Math.min(ctx.n, 10) },
        });
        return collect(data?.results || data?.data || [], ctx);
      },
    },
    ceramic: {
      key: "CERAMIC_API_KEY",
      fn: async (ctx) => {
        const data = await request("https://api.ceramic.ai/search", {
          headers: { authorization: `Bearer ${engineCredential(ctx, "CERAMIC_API_KEY")}` },
          body: { query: ctx.query, max_results: Math.min(ctx.n, 10) },
        });
        return collect(data?.results || data?.result?.results || [], ctx);
      },
    },
    tinyfish: {
      key: "TINYFISH_API_KEY",
      fn: async (ctx) => {
        const p = new URLSearchParams({ query: ctx.query, num_results: String(Math.min(ctx.n, 10)) });
        const data = await request(`https://api.search.tinyfish.ai?${p}`, {
          method: "GET", headers: { "x-api-key": engineCredential(ctx, "TINYFISH_API_KEY") },
        });
        return collect(data?.results || [], ctx);
      },
    },
    tabstack: {
      key: "TABSTACK_API_KEY",
      fn: async (ctx) => {
        const data = await request("https://api.tabstack.ai/v1/research", {
          headers: { authorization: `Bearer ${engineCredential(ctx, "TABSTACK_API_KEY")}` },
          body: { query: ctx.query, max_results: Math.min(ctx.n, 10) },
        });
        return collect(walk(data, [], ctx.n), ctx, (x) => x);
      },
    },
    parallel: {
      key: "PARALLEL_API_KEY",
      fn: async (ctx) => {
        const data = await request("https://api.parallel.ai/v1/search", {
          headers: { authorization: `Bearer ${engineCredential(ctx, "PARALLEL_API_KEY")}` },
          body: { objective: ctx.query, search_queries: [ctx.query], max_results: Math.min(ctx.n, 10) },
        });
        return collect(data?.results || [], ctx, (r) => ({
          title: trim(r.title || r.url, 200),
          url: r.url,
          snippet: trim(Array.isArray(r.excerpts) ? r.excerpts.join(" ") : r.excerpt || r.content),
        }));
      },
    },
    deepseek: {
      key: "DEEPSEEK_API_KEY",
      fn: async (ctx) => {
        // The native endpoint has no date field — the window goes into the
        // query as `after:YYYY-MM-DD`, the only filter the API understands.
        const after = startDateOf(ctx.time);
        const q = after ? `${ctx.query} after:${after}` : ctx.query;
        const data = await request("https://api.deepseek.com/v1/tools/search", {
          headers: { authorization: `Bearer ${engineCredential(ctx, "DEEPSEEK_API_KEY")}` },
          // Billed per request, not per row, so over-fetch and let dedupe trim.
          body: { query: q, count: Math.min(50, Math.max(ctx.n, Math.ceil(ctx.n * 1.5))) },
        });
        const rows = Array.isArray(data?.results) ? data.results : [];
        return collect(rows, ctx, deepseekRow);
      },
    },
    kimi: {
      // Moonshot's web-search tool API. Keys are regional: api.moonshot.cn for
      // China accounts, api.moonshot.ai for international ones — override with
      // KIMI_BASE_URL when the key belongs to the other region.
      key: "MOONSHOT_API_KEY",
      fn: async (ctx) => {
        const base = (process.env.KIMI_BASE_URL || "https://api.moonshot.cn").replace(/\/+$/, "");
        const data = await request(`${base}/v1/tools/search`, {
          headers: { authorization: `Bearer ${engineCredential(ctx, "MOONSHOT_API_KEY")}` },
          body: { text_query: ctx.query, limit: Math.min(ctx.n, 20) },
        });
        const chunkText = (r) => (Array.isArray(r.chunks) ? r.chunks : [])
          .map((c) => (typeof c === "string" ? c : c?.text || ""))
          .filter(Boolean).join(" ");
        const items = Array.isArray(data?.search_results) ? data.search_results : [];
        return items
          .filter((r) => r && typeof r.url === "string")
          .map((r) => ({
            title: trim(r.title || r.url, 200),
            url: r.url,
            // `chunks` is the page text Moonshot returns next to the snippet;
            // it is [{ text }], not an array of strings.
            snippet: trim(chunkText(r) || r.snippet),
          }));
      },
    },
    perplexity: {
      key: "PERPLEXITY_API_KEY",
      fn: async (ctx) => {
        const data = await request("https://api.perplexity.ai/search", {
          headers: { authorization: `Bearer ${engineCredential(ctx, "PERPLEXITY_API_KEY")}` },
          body: { query: ctx.query, max_results: Math.min(ctx.n, 10) },
        });
        return collect(data?.results || data?.data || [], ctx);
      },
    },

    // ── LLM-native search (the model does the searching) ─────────────────
    openai: {
      key: "OPENAI_API_KEY",
      fn: async (ctx) => {
        const data = await request("https://api.openai.com/v1/responses", {
          headers: { authorization: `Bearer ${engineCredential(ctx, "OPENAI_API_KEY")}` },
          body: {
            model: process.env.OPENAI_SEARCH_MODEL || "gpt-4o-mini",
            tools: [{ type: "web_search_preview" }],
            input: ctx.query,
          },
          timeout: 45000,
        });
        return collect(walk(data, [], ctx.n), ctx, (x) => x);
      },
    },
    xai: {
      key: "XAI_API_KEY",
      fn: async (ctx) => {
        const data = await request("https://api.x.ai/v1/responses", {
          headers: { authorization: `Bearer ${engineCredential(ctx, "XAI_API_KEY")}` },
          body: {
            model: process.env.XAI_SEARCH_MODEL || "grok-4",
            tools: [{ type: "web_search" }],
            input: ctx.query,
          },
          timeout: 45000,
        });
        return collect(walk(data, [], ctx.n), ctx, (x) => x);
      },
    },
    gemini: {
      key: "GEMINI_API_KEY",
      fn: async (ctx) => {
        const model = process.env.GEMINI_SEARCH_MODEL || "gemini-2.0-flash";
        const data = await request(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${engineCredential(ctx, "GEMINI_API_KEY")}`,
          {
            body: { contents: [{ parts: [{ text: ctx.query }] }], tools: [{ google_search: {} }] },
            timeout: 45000,
          },
        );
        return collect(walk(data, [], ctx.n), ctx, (x) => x);
      },
    },
    mistral: {
      key: "MISTRAL_API_KEY",
      fn: async (ctx) => {
        const data = await request("https://api.mistral.ai/v1/conversations", {
          headers: { authorization: `Bearer ${engineCredential(ctx, "MISTRAL_API_KEY")}` },
          body: {
            model: process.env.MISTRAL_SEARCH_MODEL || "mistral-medium-latest",
            inputs: [{ role: "user", content: ctx.query }],
            tools: [{ type: "web_search" }],
          },
          timeout: 45000,
        });
        return collect(walk(data, [], ctx.n), ctx, (x) => x);
      },
    },
    claude: {
      // Anthropic's server-side web_search tool. ANTHROPIC_BASE_URL also points
      // this at DeepSeek's Anthropic-compatible endpoint (/anthropic), which
      // speaks the same block format — one engine, two providers.
      key: "ANTHROPIC_API_KEY",
      fn: async (ctx) => {
        const base = (process.env.ANTHROPIC_BASE_URL || "https://api.anthropic.com/v1").replace(/\/+$/, "");
        const url = base.endsWith("/messages") ? base : `${base}/messages`;
        const data = await request(url, {
          headers: {
            "x-api-key": engineCredential(ctx, "ANTHROPIC_API_KEY"),
            "anthropic-version": "2023-06-01",
          },
          body: {
            model: process.env.ANTHROPIC_SEARCH_MODEL || "claude-sonnet-4-5",
            max_tokens: 1024,
            messages: [{ role: "user", content: ctx.query }],
            tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 5 }],
          },
          timeout: 45000,
        });
        return claudeToResults(data, ctx.n);
      },
    },

    // ── Non-English indexes ──────────────────────────────────────────────
    yandex: {
      // The only engine that indexes ru/tr/kk/be/uz at all. `searchType` picks
      // the market from --lang; YANDEX_FOLDER_ID is the billing folder the key
      // belongs to (extraKeys keeps it out of the pool when unset).
      key: "YANDEX_API_KEY",
      extraKeys: ["YANDEX_FOLDER_ID"],
      fn: async (ctx) => {
        const folder = process.env.YANDEX_FOLDER_ID;
        if (!folder) throw new Error("YANDEX_FOLDER_ID not set — the folder the Search API key belongs to");
        const body = {
          query: { searchType: yandexSearchType(ctx.lang), queryText: ctx.query },
          groupSpec: {
            groupMode: "GROUP_MODE_FLAT",
            groupsOnPage: String(Math.min(Math.max(ctx.n, 1), 50)),
            docsInGroup: "1",
          },
          maxPassages: "3",
          folderId: folder,
          responseFormat: "FORMAT_XML",
        };
        const period = yandexPeriod(ctx.time);
        if (period) body.period = period;
        const data = await request(YANDEX_URL, {
          headers: { authorization: `Api-Key ${engineCredential(ctx, "YANDEX_API_KEY")}` },
          body,
          timeout: 30000,
        });
        const raw = typeof data?.rawData === "string" ? data.rawData : "";
        if (!raw) throw new Error("yandex: response has no rawData");
        return parseYandexXml(Buffer.from(raw, "base64").toString("utf8"), ctx.n);
      },
    },

    // ── MCP-shaped (tools/call over JSON-RPC) ────────────────────────────
    // Zhihu: the Chinese Q&A corpus. `zhihu` searches the open web through
    // Zhihu's index, `zhihusite` restricts to zhihu.com itself. Both need a
    // key from developer.zhihu.com; the site variant has no time filter.
    zhihu: {
      key: "ZHIHU_API_KEY",
      fn: async (ctx) => {
        const args = {
          query: truncateText(ctx.query, 100, { marker: "" }),
          count: Math.min(Math.max(ctx.n, 1), 20),
          search_db: "all",
        };
        const filter = zhihuFilter(ctx.time);
        if (filter) args.filter = filter;
        const data = await request(ZHIHU_MCP_URL, {
          headers: { authorization: `Bearer ${engineCredential(ctx, "ZHIHU_API_KEY")}` },
          body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "global_search", arguments: args } },
          timeout: 20000,
        });
        return zhihuToResults(data, ctx.n);
      },
    },
    zhihusite: {
      key: "ZHIHU_API_KEY",
      fn: async (ctx) => {
        const data = await request(ZHIHU_MCP_URL, {
          headers: { authorization: `Bearer ${engineCredential(ctx, "ZHIHU_API_KEY")}` },
          body: {
            jsonrpc: "2.0", id: 1, method: "tools/call",
            params: {
              name: "zhihu_search",
              arguments: { query: truncateText(ctx.query, 100, { marker: "" }), count: Math.min(Math.max(ctx.n, 1), 20) },
            },
          },
          timeout: 20000,
        });
        return zhihuToResults(data, ctx.n);
      },
    },
    baizhi: {
      key: "BAIZHI_API_KEY",
      fn: async (ctx) => {
        const data = await request("https://agent-toolkit.app.baizhi.cloud/mcp", {
          headers: { authorization: `Bearer ${engineCredential(ctx, "BAIZHI_API_KEY")}` },
          body: {
            jsonrpc: "2.0", id: 1, method: "tools/call",
            params: { name: "web_search", arguments: { query: ctx.query, count: Math.min(ctx.n, 10) } },
          },
        });
        return collect(walk(data, [], ctx.n), ctx, (x) => x);
      },
    },
    zai: {
      key: "ZAI_API_KEY",
      fn: async (ctx) => {
        const base = process.env.ZAI_BASE_URL || "https://api.z.ai/api/mcp/web_search_prime/mcp";
        const data = await request(base, {
          headers: { authorization: `Bearer ${engineCredential(ctx, "ZAI_API_KEY")}` },
          body: {
            jsonrpc: "2.0", id: 1, method: "tools/call",
            params: { name: "web_search_prime", arguments: { search_query: ctx.query } },
          },
        });
        return collect(walk(data, [], ctx.n), ctx, (x) => x);
      },
    },

    // ── Self-hosted / account-scoped ─────────────────────────────────────
    ninerouter: {
      key: "NINEROUTER_BASE_URL",
      setup: "instance",
      fn: async (ctx) => {
        const base = (process.env.NINEROUTER_BASE_URL || "").replace(/\/+$/, "");
        if (!base) throw new Error("NINEROUTER_BASE_URL not set (e.g. https://your-router/v1)");
        const headers = process.env.NINEROUTER_API_KEY ? { authorization: `Bearer ${process.env.NINEROUTER_API_KEY}` } : {};
        const data = await request(`${base}/search`, { headers, body: { query: ctx.query, limit: Math.min(ctx.n, 10) } });
        return collect(data?.results || data?.data || [], ctx);
      },
    },
    cloudflare: {
      key: "CLOUDFLARE_API_TOKEN",
      fn: async (ctx) => {
        const account = process.env.CLOUDFLARE_ACCOUNT_ID;
        if (!account) throw new Error("CLOUDFLARE_ACCOUNT_ID not set");
        const data = await request(`https://api.cloudflare.com/client/v4/accounts/${account}/ai/search`, {
          headers: { authorization: `Bearer ${engineCredential(ctx, "CLOUDFLARE_API_TOKEN")}` },
          body: { query: ctx.query, max_results: Math.min(ctx.n, 10) },
        });
        return collect(data?.result || data?.results || [], ctx);
      },
    },
    brightdata: {
      key: "BRIGHTDATA_API_KEY",
      fn: async (ctx) => {
        const zone = process.env.BRIGHTDATA_ZONE;
        if (!zone) throw new Error("BRIGHTDATA_ZONE not set");
        const p = new URLSearchParams({ q: ctx.query, zone, format: "json" });
        const data = await request(`https://api.brightdata.com/request?${p}`, {
          headers: { authorization: `Bearer ${engineCredential(ctx, "BRIGHTDATA_API_KEY")}` },
        });
        return collect(organicOf(data), ctx);
      },
    },
  };

  // An explicitly requested engine without its key must say so, not 401.
  for (const [name, e] of Object.entries(engines)) {
    const inner = e.fn;
    engines[name] = {
      ...e,
      fn: async (ctx) => {
        if (e.key && !engineCredential(ctx, e.key)) {
          throw new Error(`${e.key} not set — this engine needs an API key (see README for the signup link)`);
        }
        return inner(ctx);
      },
    };
  }
  return engines;
}

export const EXTRA_ENGINE_KEYS = [
  "SERPAPI_API_KEY", "SERPBASE_API_KEY", "SEARCHAPI_API_KEY", "SERPLY_API_KEY", "XCRAWL_API_KEY",
  "KAGI_API_KEY", "SERPDIVE_API_KEY", "VALYU_API_KEY", "YOU_API_KEY", "JINA_API_KEY",
  "SEARCH1API_API_KEY", "SEARCHINFINITY_API_KEY", "QUERIT_API_KEY", "SOFYA_API_KEY",
  "OUTCRAWL_API_KEY", "CERAMIC_API_KEY", "TINYFISH_API_KEY", "TABSTACK_API_KEY",
  "PARALLEL_API_KEY", "DEEPSEEK_API_KEY", "KIMI_API_KEY", "PERPLEXITY_API_KEY",
  "OPENAI_API_KEY", "XAI_API_KEY", "GEMINI_API_KEY", "MISTRAL_API_KEY",
  "BAIZHI_API_KEY", "ZAI_API_KEY", "NINEROUTER_BASE_URL", "CLOUDFLARE_API_TOKEN",
  "BRIGHTDATA_API_KEY",
];
