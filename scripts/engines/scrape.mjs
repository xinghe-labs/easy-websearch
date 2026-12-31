/**
 * Scraped SERP engines: HTML in, hits out. Each parser is exported because the
 * only way to keep these honest is a fixed snapshot per engine
 * (tests/snapshots/), and a snapshot needs a pure function to test.
 */
import{  genericSerpHits } from "../serp-fallback.mjs";
import{  truncateText } from "../safe-text.mjs";
import{  looksLikeJunk } from "../rank.mjs";
import {
  ddgDf, baiduGpc, bingFilters, so360AdvTime, sogouTimeParams,
} from "../time-range.mjs";
import {
  fetchText, retryFetch, httpStatusError, httpBodyError, stripTags, decodeEntities,
} from "../http.mjs";

// Endpoint rotation gives an engine retries at its own timeout each; without a
// shared budget a dead first endpoint costs the full chain (observed: ddg 3
// endpoints x retry x 8s = 16s wall). The budget caps total wall time per
// engine at timeout x ROTATION_BUDGET, checked before each new attempt.
const ROTATION_BUDGET = 2;

function rotationDeadline(ctx) {
  return Date.now() + ctx.timeout * ROTATION_BUDGET;
}

function rotationExpired(deadline) {
  return Date.now() >= deadline;
}

function ddgParams(ctx) {
  const params = new URLSearchParams({ q: ctx.query, nost: "1" });
  if (ctx.lang === "zh") params.set("kl", "cn-zh");
  else if (ctx.lang === "en") params.set("kl", "us-en");
  const df = ddgDf(ctx.time);
  if (df) params.set("df", df);
  return params;
}
function ddgPushResult(results, href, rawTitle) {
  const ud = href.match(/[?&]uddg=([^&]+)/);
  if (ud) href = decodeURIComponent(ud[1]);
  const title = stripTags(rawTitle);
  if (!title || !/^https?:\/\//.test(href)) return; // anomaly/challenge page guard
  results.push({ title, url: href, snippet: "" });
}
function parseDdgHtml(ctx, body) {
  const results = [];
  // Anchors: <a rel="nofollow" class="result__a" href="...">Title</a>, snippets follow.
  const re = /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
  for (const m of body.matchAll(re)) {
    if (results.length >= ctx.n * 2) break;
    ddgPushResult(results, decodeEntities(m[1]), m[2]);
  }
  // Snippets appear after each anchor in document order.
  const snRe = /<a[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/g;
  let i = 0;
  for (const s of body.matchAll(snRe)) {
    if (i >= results.length) break;
    results[i++].snippet = stripTags(s[1]);
  }
  if (results.length === 0 && /anomaly|challenge|captcha/i.test(body)) throw new Error("blocked (anomaly page)");
  if (results.length === 0) {
    // Layout changed: try a generic anchor harvest before declaring
    // failure — "no results parsed" also earns the engine a cooldown.
    results.push(...genericSerpHits(body, { ignoreHosts: ["duckduckgo.com", "duck.co"], base: "https://duckduckgo.com" }));
  }
  if (results.length === 0) throw new Error("no results parsed");
  return results;
}
function parseDdgLite(ctx, body) {
  const results = [];
  // lite UI is table-based; attributes use single quotes and href precedes
  // the class: <a rel="nofollow" href="..." class='result-link'>Title</a>.
  const re = /<a\b([^>]*result-link[^>]*)>([\s\S]*?)<\/a>/g;
  for (const m of body.matchAll(re)) {
    if (results.length >= ctx.n * 2) break;
    const href = (m[1].match(/href="([^"]+)"/) || m[1].match(/href='([^']+)'/) || [])[1] || "";
    ddgPushResult(results, decodeEntities(href), m[2]);
  }
  const snRe = /<td\b[^>]*result-snippet[^>]*>([\s\S]*?)<\/td>/g;
  let i = 0;
  for (const s of body.matchAll(snRe)) {
    if (i >= results.length) break;
    results[i++].snippet = stripTags(s[1]);
  }
  if (results.length === 0 && /anomaly|challenge|captcha/i.test(body)) throw new Error("blocked (anomaly page)");
  if (results.length === 0) {
    // Layout changed: try a generic anchor harvest before declaring
    // failure — "no results parsed" also earns the engine a cooldown.
    results.push(...genericSerpHits(body, { ignoreHosts: ["duckduckgo.com", "duck.co"], base: "https://duckduckgo.com" }));
  }
  if (results.length === 0) throw new Error("no results parsed");
  return results;
}
const DDG_ENDPOINTS = [
  { url: "https://html.duckduckgo.com/html/", parse: parseDdgHtml },
  { url: "https://duckduckgo.com/html/", parse: parseDdgHtml },
  { url: "https://lite.duckduckgo.com/lite/?", parse: parseDdgLite },
];
async function engineDDG(ctx) {
  const params = ddgParams(ctx);
  let lastErr;
  const deadline = rotationDeadline(ctx);
  for (const ep of DDG_ENDPOINTS) {
    if (lastErr && rotationExpired(deadline)) break;
    try {
      let status, body, retryAfterMs;
      if (ep.parse === parseDdgLite) {
        // lite serves a GET form; the html UIs take a POST form.
        ({ status, body, retryAfterMs } = await fetchText(ep.url + params.toString(), { timeout: ctx.timeout }));
      } else {
        ({ status, body, retryAfterMs } = await fetchText(ep.url, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: params.toString(),
          timeout: ctx.timeout,
        }));
      }
      if (status === 202) throw new Error("ddg anti-bot challenge (HTTP 202) — retry later");
      if (status !== 200) throw httpStatusError(status, retryAfterMs);
      return ep.parse(ctx, body);
    } catch (e) { lastErr = e; }
  }
  throw lastErr;
}
const BING_HOSTS = ["https://www.bing.com", "https://cn.bing.com", "https://global.bing.com"];
function parseBingResults(ctx, body) {
  const results = [];
  const liRe = /<li class="b_algo"[\s\S]*?<h2>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>\s*<\/h2>([\s\S]*?)<\/li>/g;
  for (const m of body.matchAll(liRe)) {
    if (results.length >= ctx.n * 2) break;
    let url = decodeEntities(m[1]);
    // Bing wraps targets in /ck/a click-tracking redirects; the real URL is
    // base64 (sometimes "a1"-prefixed) inside the u= param. Decode when present.
    const u = url.match(/[?&]u=a1?([A-Za-z0-9+/=]+)/);
    if (u) {
      try {
        const decoded = Buffer.from(u[1], "base64").toString("utf8");
        if (/^https?:\/\//.test(decoded)) url = decoded;
      } catch { /* not base64 — keep the redirect URL */ }
    }
    const title = stripTags(m[2]);
    const snip = truncateText(stripTags(m[3]), 400);
    if (!/^https?:\/\//.test(url) || !title) continue;
    results.push({ title, url, snippet: snip });
  }
  if (results.length === 0) {
    // Layout changed: try a generic anchor harvest before declaring
    // failure — "no results parsed" also earns the engine a cooldown.
    results.push(...genericSerpHits(body, { ignoreHosts: ["bing.com", "microsoft.com", "msn.com", "live.com"], base: "https://www.bing.com" }));
  }
  if (results.length === 0) throw new Error("no results parsed");
  return results;
}
async function engineBing(ctx) {
  const params = new URLSearchParams({ q: ctx.query });
  if (ctx.lang === "zh") { params.set("mkt", "zh-CN"); params.set("setlang", "zh"); }
  else if (ctx.lang === "en") { params.set("mkt", "en-US"); params.set("setlang", "en"); }
  const filters = bingFilters(ctx.time);
  if (filters) params.set("filters", filters);
  let lastErr;
  const deadline = rotationDeadline(ctx);
  for (const host of BING_HOSTS) {
    if (lastErr && rotationExpired(deadline)) break;
    try {
      const { status, body, retryAfterMs } = await retryFetch(`${host}/search?${params}`, {
        timeout: ctx.timeout,
        headers: { referer: `${host}/`, "upgrade-insecure-requests": "1" },
      });
      if (status !== 200) throw httpStatusError(status, retryAfterMs);
      const results = parseBingResults(ctx, body);
      if (looksLikeJunk(results, ctx.query)) {
        throw new Error("bot junk detected (results unrelated to query)");
      }
      return results;
    } catch (e) { lastErr = e; }
  }
  // All HTML hosts failed — try the RSS pipeline as the last variant.
  try {
    const { status, body, retryAfterMs } = await retryFetch(`https://www.bing.com/search?${params}&format=rss`, {
      timeout: ctx.timeout,
      headers: { referer: "https://www.bing.com/", "upgrade-insecure-requests": "1" },
    });
    if (status !== 200) throw httpStatusError(status, retryAfterMs);
    const rssResults = parseBingRss(ctx, body);
    if (looksLikeJunk(rssResults, ctx.query)) {
      throw new Error("bot junk detected (results unrelated to query)");
    }
    return rssResults;
  } catch (e) { lastErr = e; }
  throw lastErr;
}
function parseBingRss(ctx, body) {
  const results = [];
  const itemRe = /<item>([\s\S]*?)<\/item>/g;
  for (const m of body.matchAll(itemRe)) {
    if (results.length >= ctx.n * 2) break;
    const item = m[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
    const title = stripTags((item.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || "");
    const link = (item.match(/<link>([\s\S]*?)<\/link>/) || [])[1] || "";
    const desc = (item.match(/<description>([\s\S]*?)<\/description>/) || [])[1] || "";
    if (!/^https?:\/\//.test(link) || !title) continue;
    results.push({ title, url: decodeEntities(link), snippet: truncateText(stripTags(desc), 400) });
  }
  if (results.length === 0) throw new Error("no results parsed");
  return results;
}
async function resolveRedirect(url, timeout) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await fetchText(url, { timeout: Math.min(timeout, 5000) });
      if (r.status === 200 && r.finalUrl && /^https?:\/\//.test(r.finalUrl) &&
          !/baidu\.com\/link/.test(r.finalUrl)) {
        return r.finalUrl;
      }
    } catch { /* redirect resolution is best-effort — the wrapper URL still works */ }
  }
  return url;
}
const BAIDU_VARIANTS = [
  (q, rn, gpc) => ({ url: `https://www.baidu.com/s?wd=${encodeURIComponent(q)}&rn=${rn}${gpc ? `&gpc=${encodeURIComponent(gpc)}` : ""}`, referer: "https://www.baidu.com/" }),
  (q, rn, gpc) => ({ url: `https://m.baidu.com/s?word=${encodeURIComponent(q)}&rn=${rn}${gpc ? `&gpc=${encodeURIComponent(gpc)}` : ""}`, referer: "https://www.baidu.com/" }),
];
function parseBaiduResults(ctx, body) {
  const results = [];
  const re = /<h3[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
  for (const m of body.matchAll(re)) {
    if (results.length >= ctx.n * 2) break;
    const title = stripTags(m[2]);
    if (!title || !/^https?:\/\//.test(m[1])) continue;
    results.push({ title, url: decodeEntities(m[1]), snippet: "" });
  }
  if (results.length === 0) {
    // Layout changed: try a generic anchor harvest before declaring
    // failure — "no results parsed" also earns the engine a cooldown.
    results.push(...genericSerpHits(body, { ignoreHosts: ["baidu.com", "bdstatic.com"], base: "https://www.baidu.com" }));
  }
  if (results.length === 0) throw new Error("no results parsed");
  return results;
}
async function engineBaidu(ctx) {
  const rn = String(Math.min(Math.max(ctx.n, 1), 20));
  const gpc = baiduGpc(ctx.time);
  let lastErr;
  const deadline = rotationDeadline(ctx);
  for (const variant of BAIDU_VARIANTS) {
    if (lastErr && rotationExpired(deadline)) break;
    const { url, referer } = variant(ctx.query, rn, gpc);
    try {
      const { status, body, retryAfterMs } = await retryFetch(url, {
        timeout: ctx.timeout,
        headers: { referer },
      });
      if (status !== 200) throw httpStatusError(status, retryAfterMs);
      if (body.includes("百度安全验证") || body.includes("wappass")) {
        throw new Error("baidu anti-bot page (security verification)");
      }
      const results = parseBaiduResults(ctx, body);
      if (looksLikeJunk(results, ctx.query)) {
        throw new Error("bot junk detected (results unrelated to query)");
      }
      // Resolve baidu /link redirect wrappers to real targets (fusion dedup
      // needs canonical URLs).
      const tops = results.slice(0, ctx.n);
      const resolved = await Promise.all(tops.map((r) => resolveRedirect(r.url, ctx.timeout)));
      tops.forEach((r, i) => { r.url = resolved[i]; });
      return tops;
    } catch (e) { lastErr = e; }
  }
  throw lastErr;
}
async function resolveSogouLinks(urls, timeout, base = "https://weixin.sogou.com") {
  return Promise.all(urls.map(async (u) => {
    if (!u.startsWith("/link")) return u;
    try {
      const full = new URL(u, base).toString();
      const { body } = await fetchText(full, { timeout: Math.min(timeout, 4000) });
      // Stub looks like:  url += 'https://mp.';  url += 'weixin.qq.c';  …
      // Capture group excludes the quotes; concat the pieces directly.
      let target = "";
      for (const m of body.matchAll(/url\s*\+=\s*'([^']*)'/g)) target += m[1];
      target = target.replace(/@.*$/, "");
      if (/^https?:\/\//.test(target)) return target;
      const alt = body.match(/window\.location\.replace\("([^"]+)"\)/);
      if (alt && /^https?:\/\//.test(alt[1])) return alt[1];
    } catch { /* redirect resolution is best-effort — the wrapper URL still works */ }
    return u;
  }));
}
function snippetAfter(body, from, len = 200) {
  // The window can cut a tag in half, and sogou puts thumbnail <img> markup
  // inside result blurbs. Drop image markup and any dangling partial tag
  // BEFORE stripping, otherwise raw "<img src=..." leaks into the snippet
  // and from there into the agent's answer.
  const windowText = (n) => {
    let s = body.slice(from, from + n);
    const next = s.search(/<h3\b/i); // never bleed into the next result
    if (next > 0) s = s.slice(0, next);
    return stripTags(s.replace(/<img\b[^>]*>/gi, " ").replace(/<[^>]*$/, " "));
  };
  let text = windowText(700);
  // A blurb that is mostly thumbnail leaves nothing behind — look wider.
  if (text.length < 20) text = windowText(1600);
  return text.slice(0, len);
}
function resolveSo360Links(urls, timeout) {
  return Promise.all(urls.map(async (u) => {
    if (!/so\.com\/link/.test(u)) return u;
    try {
      const { body } = await fetchText(u, { timeout: Math.min(timeout, 4000) });
      const m = body.match(/window\.location\.replace\("([^"]+)"\)/) ||
                body.match(/window\.location\.href\s*=\s*"([^"]+)"/) ||
                body.match(/URL='([^']+)'/);
      if (m && /^https?:\/\//.test(m[1])) return m[1];
    } catch { /* redirect resolution is best-effort — the wrapper URL still works */ }
    return u;
  }));
}
async function engineSogouWeb(ctx) {
  const params = new URLSearchParams({ query: ctx.query });
  // Sogou's own time filter: s_from picks the bucket, tsn=1 switches it on.
  const timed = sogouTimeParams(ctx.time);
  if (timed) {
    params.set("s_from", timed.s_from);
    params.set("tsn", timed.tsn);
  }
  const { status, body, retryAfterMs } = await retryFetch("https://www.sogou.com/web?" + params.toString(), {
    timeout: ctx.timeout,
    headers: { referer: "https://www.sogou.com/" },
  });
  if (status !== 200) throw httpStatusError(status, retryAfterMs);
  if (/antispider|验证码|seccode/i.test(body)) {
    throw new Error("sogou anti-bot page (captcha) — retry later");
  }
  const results = [];
  const re = /<h3[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
  for (const m of body.matchAll(re)) {
    if (results.length >= ctx.n * 2) break;
    const title = stripTags(m[2]);
    if (!title) continue;
    results.push({ title, url: decodeEntities(m[1]), snippet: snippetAfter(body, m.index + m[0].length) });
  }
  if (results.length === 0) {
    // Layout changed: try a generic anchor harvest before declaring
    // failure — "no results parsed" also earns the engine a cooldown.
    results.push(...genericSerpHits(body, { ignoreHosts: ["sogou.com", "sogoucdn.com"], base: "https://www.sogou.com" }));
  }
  if (results.length === 0) throw new Error("no results parsed");
  const tops = results.slice(0, ctx.n);
  const urls = await resolveSogouLinks(tops.map((r) => r.url), ctx.timeout, "https://www.sogou.com");
  tops.forEach((r, i) => { r.url = urls[i]; });
  return tops;
}
function parseSo360Desktop(ctx, body) {
  const results = [];
  const re = /<h3[^>]*class="res-title[^"]*"[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
  for (const m of body.matchAll(re)) {
    if (results.length >= ctx.n * 2) break;
    const title = stripTags(m[2]);
    if (!title) continue;
    const desc = body.slice(m.index, m.index + 900).match(/<p class="res-desc[^"]*"[^>]*>([\s\S]*?)<\/p>/);
    results.push({ title, url: decodeEntities(m[1]), snippet: desc ? truncateText(stripTags(desc[1]), 300) : "" });
  }
  if (results.length === 0) {
    // Layout changed: try a generic anchor harvest before declaring
    // failure — "no results parsed" also earns the engine a cooldown.
    results.push(...genericSerpHits(body, { ignoreHosts: ["so.com", "360.cn", "qhimg.com"], base: "https://www.so.com" }));
  }
  if (results.length === 0) throw new Error("no results parsed");
  return results;
}
function parseSo360Mobile(ctx, body) {
  const results = [];
  const re = /<h3 class="res-title">([\s\S]*?)<\/h3>/g;
  for (const m of body.matchAll(re)) {
    if (results.length >= ctx.n * 2) break;
    const title = stripTags(m[1]);
    if (!title) continue;
    // Result URL: the closest jump?u=<enc> wrapper before the title (layout
    // varies by card type; the anchor always precedes the <h3>).
    const before = body.slice(Math.max(0, m.index - 800), m.index);
    const links = [...before.matchAll(/jump\?u=([^"'&\s]+)/g)];
    if (!links.length) continue;
    const url = decodeURIComponent(links[links.length - 1][1]);
    if (!/^https?:\/\//.test(url)) continue;
    const after = body.slice(m.index + m[0].length, m.index + m[0].length + 600);
    const sm = after.match(/<p class="g-main summary">([\s\S]*?)<\/p>/);
    results.push({ title, url, snippet: sm ? truncateText(stripTags(sm[1]), 300) : "" });
  }
  if (results.length === 0) {
    // Layout changed: try a generic anchor harvest before declaring
    // failure — "no results parsed" also earns the engine a cooldown.
    results.push(...genericSerpHits(body, { ignoreHosts: ["so.com", "360.cn", "qhimg.com"], base: "https://www.so.com" }));
  }
  if (results.length === 0) throw new Error("no results parsed");
  return results;
}
const SO360_VARIANTS = [
  { url: (q, adv) => `https://www.so.com/s?q=${encodeURIComponent(q)}${adv ? `&adv_t=${adv}` : ""}`, referer: "https://www.so.com/", parse: parseSo360Desktop },
  { url: (q, adv) => `https://m.so.com/s?q=${encodeURIComponent(q)}${adv ? `&adv_t=${adv}` : ""}`, referer: "https://m.so.com/", parse: parseSo360Mobile },
];
async function engineSo360(ctx) {
  const adv = so360AdvTime(ctx.time);
  let lastErr;
  const deadline = rotationDeadline(ctx);
  for (const variant of SO360_VARIANTS) {
    if (lastErr && rotationExpired(deadline)) break;
    const { url: buildUrl, referer, parse } = variant;
    try {
      const { status, body, retryAfterMs } = await retryFetch(buildUrl(ctx.query, adv), {
        timeout: ctx.timeout,
        headers: { referer },
      });
      if (status !== 200) throw httpStatusError(status, retryAfterMs);
      if (/验证码|wappass/i.test(body)) {
        throw new Error("so360 anti-bot page (captcha) — retry later");
      }
      const results = parse(ctx, body);
      const tops = results.slice(0, ctx.n);
      const urls = await resolveSo360Links(tops.map((r) => r.url), ctx.timeout);
      tops.forEach((r, i) => { r.url = urls[i]; });
      // Drop 360's own AI/search redirect pages (`ai.so.com/search/...`) that
      // are SERP chrome rather than external web pages.
      return tops.filter((r) => !/^https?:\/\/(?:ai|www|m)\.so\.com\/(?:search|s)\b/i.test(r.url));
    } catch (e) { lastErr = e; }
  }
  throw lastErr;
}
async function engineSogouWeixin(ctx) {
  const params = new URLSearchParams({ type: "2", query: ctx.query });
  const { status, body, retryAfterMs } = await fetchText("https://weixin.sogou.com/weixin?" + params.toString(), {
    timeout: ctx.timeout,
    headers: { referer: "https://weixin.sogou.com/" },
  });
  if (status !== 200) throw httpStatusError(status, retryAfterMs);
  if (!String(body).trim()) {
    // 200 with a 0-byte body: the endpoint answers but serves nothing without a
    // session cookie. "no results parsed" would blame our parser for it.
    throw new Error("empty response (0 bytes) — weixin.sogou.com needs a session cookie");
  }
  if (/antispider|验证码|seccode/i.test(body)) {
    throw new Error("sogou anti-bot page (captcha) — retry later");
  }
  const results = [];
  const re = /<h3>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
  for (const m of body.matchAll(re)) {
    if (results.length >= ctx.n * 2) break;
    const title = stripTags(m[2]);
    if (!title) continue;
    results.push({ title, url: decodeEntities(m[1]), snippet: "" });
  }
  if (results.length === 0) {
    // Layout changed: try a generic anchor harvest before declaring
    // failure — "no results parsed" also earns the engine a cooldown.
    results.push(...genericSerpHits(body, { ignoreHosts: ["sogou.com", "sogoucdn.com"], base: "https://weixin.sogou.com" }));
  }
  if (results.length === 0) throw new Error("no results parsed");
  const urls = await resolveSogouLinks(results.slice(0, ctx.n).map((r) => r.url), ctx.timeout);
  results.slice(0, ctx.n).forEach((r, i) => { r.url = urls[i]; });
  return results.slice(0, ctx.n);
}
function parseBingNewsRss(ctx, body) {
  const results = [];
  const itemRe = /<item>([\s\S]*?)<\/item>/g;
  for (const m of body.matchAll(itemRe)) {
    if (results.length >= ctx.n * 2) break;
    const item = m[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
    const title = stripTags((item.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || "");
    const link = decodeEntities((item.match(/<link>([\s\S]*?)<\/link>/) || [])[1] || "");
    // url= is the last param and carries the raw target — take the rest greedily.
    const up = link.match(/[?&]url=(.+)$/);
    const url = up ? decodeURIComponent(up[1]) : link;
    const source = stripTags((item.match(/<News:Source>([\s\S]*?)<\/News:Source>/) || [])[1] || "");
    const date = stripTags((item.match(/<pubDate>([\s\S]*?)<\/pubDate>/) || [])[1] || "");
    if (!/^https?:\/\//.test(url) || !title) continue;
    results.push({ title, url, snippet: [source, date].filter(Boolean).join(" · ") });
  }
  if (results.length === 0) throw new Error("no results parsed");
  return results;
}
async function engineBingNews(ctx) {
  const p = new URLSearchParams({ q: ctx.query, format: "rss" });
  if (ctx.lang === "zh") p.set("setmkt", "zh-CN");
  else if (ctx.lang === "en") p.set("setmkt", "en-US");
  const { status, body, retryAfterMs } = await fetchText(`https://www.bing.com/news/search?${p}`, {
    timeout: ctx.timeout,
    headers: { referer: "https://www.bing.com/", "upgrade-insecure-requests": "1" },
  });
  if (status !== 200) throw httpStatusError(status, retryAfterMs);
  return parseBingNewsRss(ctx, body);
}
function parseGoogleNewsRss(ctx, body) {
  const results = [];
  const itemRe = /<item>([\s\S]*?)<\/item>/g;
  for (const m of body.matchAll(itemRe)) {
    if (results.length >= ctx.n) break;
    const item = m[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
    const title = stripTags((item.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || "");
    const link = decodeEntities((item.match(/<link>([\s\S]*?)<\/link>/) || [])[1] || "").trim();
    const source = stripTags((item.match(/<source[^>]*>([\s\S]*?)<\/source>/) || [])[1] || "");
    const date = stripTags((item.match(/<pubDate>([\s\S]*?)<\/pubDate>/) || [])[1] || "");
    const desc = stripTags((item.match(/<description>([\s\S]*?)<\/description>/) || [])[1] || "");
    if (!/^https?:\/\//.test(link) || !title) continue;
    results.push({ title, url: link, snippet: truncateText([source, date, desc].filter(Boolean).join(" · "), 400) });
  }
  if (results.length === 0) throw new Error("no results parsed");
  return results;
}
async function engineGoogleNews(ctx) {
  // Google News RSS: the locale triple must agree, otherwise the feed answers
  // in the wrong language (hl/gl pick UI+edition, ceid picks the edition id).
  const cjk = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/.test(String(ctx.query || ""));
  const zh = ctx.lang === "zh" || cjk;
  const p = new URLSearchParams({ q: ctx.query });
  if (zh) { p.set("hl", "zh-CN"); p.set("gl", "CN"); p.set("ceid", "CN:zh-Hans"); }
  else { p.set("hl", "en-US"); p.set("gl", "US"); p.set("ceid", "US:en"); }
  const { status, body, retryAfterMs } = await fetchText(`https://news.google.com/rss/search?${p}`, {
    timeout: ctx.timeout,
    headers: { accept: "application/rss+xml,application/xml;q=0.9,*/*;q=0.8" },
  });
  if (status !== 200) throw httpStatusError(status, retryAfterMs);
  return parseGoogleNewsRss(ctx, body);
}

// ── Keyless SERP backups, 2026-12 probe (opt-in tier) ────────────────────────
// shenma and toutiao answer with deeply nested HTML; the parsers split on the
// card wrapper and harvest title/link/paragraph by regex (no DOM dependency).

const SHENMA_MOBILE_UA = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";

function parseShenma(ctx, body) {
  const out = [];
  const chunks = String(body).split('class="qk-card').slice(1);
  for (const ch of chunks) {
    // Quark-doc promo cards and "others also searched" are not organic hits.
    // Match the visible source label only: the trailing page scripts of the
    // last card contain "夸克文档" inside JSON and would poison a good hit.
    if (ch.includes(">夸克文档<")) continue;
    if (ch.slice(0, 2000).includes("其他人还搜了")) continue;
    const hm = ch.match(/href="([^"]+)"/);
    const href = hm ? decodeEntities(hm[1]) : "";
    if (!href || href.startsWith("javascript") || href.includes("m.sm.cn/s?")) continue;
    if (!/^https?:\/\//.test(href)) continue;
    const tm = ch.match(/qk-title-text[^>]*>([\s\S]*?)<\/div>/);
    const title = stripTags(tm ? tm[1] : ch.slice(0, 400));
    if (!title) continue;
    const pm = ch.match(/qk-paragraph-text[^>]*>([\s\S]*?)<\/div>/);
    const snippet = stripTags(pm ? pm[1] : "");
    if (out.some((h) => h.url === href)) continue;
    out.push({ title, url: href, snippet: truncateText(snippet, 400) });
    if (out.length >= ctx.n) break;
  }
  if (out.length === 0) throw new Error("no results parsed");
  return out.slice(0, ctx.n);
}

async function engineShenma(ctx) {
  const q = ctx.intlQuery || ctx.query;
  const { status, body, retryAfterMs } = await fetchText(`https://m.sm.cn/s?q=${encodeURIComponent(q)}`, {
    timeout: ctx.timeout,
    headers: { "user-agent": SHENMA_MOBILE_UA, accept: "text/html" },
  });
  if (status !== 200) throw httpStatusError(status, retryAfterMs);
  return parseShenma(ctx, body);
}

function parseToutiao(ctx, body) {
  const out = [];
  const seen = new Set();
  const chunks = String(body).split('<div class="result-content').slice(1);
  for (const ch of chunks) {
    let title = "";
    const cm = ch.match(/cr-params="([^"]*)"/);
    if (cm) {
      try {
        const meta = JSON.parse(decodeEntities(cm[1]));
        title = stripTags(String((meta && meta.title) || ""));
      } catch { title = ""; }
    }
    const am = ch.match(/<a[^>]+href="([^"]+)"/);
    const href = am ? decodeEntities(am[1]) : "";
    if (!href.includes("search/jump")) continue;
    let inner = "";
    try { inner = new URL(href, "https://so.toutiao.com").searchParams.get("url") || ""; } catch { inner = ""; }
    if (!inner) continue;
    let real = inner;
    try {
      const h5 = new URL(inner).searchParams.get("h5_url");
      if (h5) real = h5;
    } catch { /* keep inner */ }
    try { real = decodeURIComponent(real); } catch { /* keep as-is */ }
    if (!/^https?:\/\//.test(real)) continue;
    const key = real.split("?")[0];
    if (seen.has(key)) continue;
    seen.add(key);
    if (!title) title = stripTags(ch.slice(0, 600));
    if (!title) continue;
    out.push({ title, url: real, snippet: "" });
    if (out.length >= ctx.n) break;
  }
  if (out.length === 0) throw new Error("no results parsed");
  return out.slice(0, ctx.n);
}

async function engineToutiao(ctx) {
  const q = ctx.intlQuery || ctx.query;
  const { status, body, retryAfterMs } = await fetchText(`https://so.toutiao.com/search?keyword=${encodeURIComponent(q)}`, {
    timeout: ctx.timeout, headers: { accept: "text/html" },
  });
  if (status !== 200) throw httpStatusError(status, retryAfterMs);
  return parseToutiao(ctx, body);
}

export {
  engineDDG, engineBing, engineBaidu, engineSogouWeb, engineSo360, engineSogouWeixin,
  engineBingNews, engineGoogleNews, engineShenma, engineToutiao,
  // parsers, tested against tests/snapshots/ in both runtimes
  parseDdgHtml, parseDdgLite, parseBingResults, parseBingRss, parseBaiduResults,
  parseSo360Desktop, parseSo360Mobile, parseBingNewsRss, parseGoogleNewsRss,
  parseShenma, parseToutiao,
};
