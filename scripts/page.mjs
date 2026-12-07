#!/usr/bin/env node
/**
 * page — URL → readable text, with fallbacks. Zero npm dependencies.
 *
 * Why this module exists: fetch.mjs had the fallback chain (direct → keyless
 * MCP readers → firecrawl → r.jina.ai) hard-wired into its CLI, so research.mjs
 * — which needs the same extraction for every page in an evidence pack — used a
 * bare direct fetch instead. In practice an evidence pack routinely came back
 * with "0 pages fetched" because the one site that mattered blocks datacenter
 * IPs. Extraction lives here now; both entry points share it.
 */
import http from "node:http";
import https from "node:https";
import { decodeBody, assertPublicUrl, shouldBypassProxy, makeSafeLookup, privateNetworkAllowed } from "./netio.mjs";
import { truncateText } from "./safe-text.mjs";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
export const DEFAULT_TIMEOUT = 15000;
// A page larger than this is not an article: reading it into one Buffer is how
// a fetch turns into an OOM. Streamed, so a lying Content-Length cannot help.
export const MAX_BODY_BYTES = 5 * 1024 * 1024;

// Content types that can never decode to text. `application/pdf` is kept apart:
// the direct fetch skips it (the bytes are not HTML), but a reader fallback may
// still extract its text, so it must not hard-fail the whole chain.
const BINARY_PREFIXES = ["image/", "audio/", "video/", "font/"];
const BINARY_EXACT = new Set([
  "application/zip", "application/gzip", "application/x-gzip", "application/x-tar",
  "application/octet-stream", "application/x-7z-compressed", "application/x-rar-compressed",
  "application/x-bzip2", "application/wasm",
]);
const PDF_TYPES = new Set(["application/pdf"]);

/**
 * Classify a Content-Type: `"hard"` = never readable, `"pdf"` = skip the direct
 * fetch but keep the reader fallbacks, `""` = text (including JSON and SSE).
 */
export function binaryKind(contentType) {
  const ct = String(contentType || "").split(";")[0].trim().toLowerCase();
  if (!ct) return "";
  if (PDF_TYPES.has(ct)) return "pdf";
  if (BINARY_PREFIXES.some((p) => ct.startsWith(p))) return "hard";
  if (BINARY_EXACT.has(ct)) return "hard";
  return "";
}

function bodyTooLarge(maxBytes) {
  const label = maxBytes % (1024 * 1024) === 0
    ? `${maxBytes / (1024 * 1024)}MB`
    : `${maxBytes} bytes`;
  const e = new Error(`response body too large (>${label})`);
  e.code = "EBODYTOOLARGE";
  e.limit = maxBytes;
  return e;
}

// ------------------------------------------------------------- fetch ----
function proxyConnect(proxyUrl, host, port, timeout = DEFAULT_TIMEOUT) {
  return new Promise((resolve, reject) => {
    let pu;
    try { pu = new URL(proxyUrl); } catch { return reject(new Error(`invalid proxy URL: ${proxyUrl}`)); }
    const req = http.request({
      host: pu.hostname, port: parseInt(pu.port, 10) || 80, method: "CONNECT",
      path: `${host}:${port}`, headers: { host: `${host}:${port}` },
    });
    req.setTimeout(timeout, () => req.destroy(new Error("proxy connect timeout")));
    req.on("connect", (res, socket) => {
      if (res.statusCode === 200) { socket.unref(); resolve(socket); }
      else { socket.destroy(); reject(new Error(`proxy CONNECT ${res.statusCode}`)); }
    });
    req.on("error", reject);
    req.end();
  });
}

export function fetchText(url, { method = "GET", headers = {}, body, timeout = DEFAULT_TIMEOUT, maxBytes = MAX_BODY_BYTES } = {}, depth = 0) {
  let u;
  try { u = new URL(url); } catch { return Promise.reject(new Error(`invalid URL: ${url}`)); }
  const isHttps = u.protocol === "https:";
  // A local proxy (clash/v2ray) may be the only route out; a localhost target
  // must never go through it. --direct forces the same bypass for everything.
  const proxy = FORCE_DIRECT || shouldBypassProxy(u.hostname) ? "" :
    process.env.HTTPS_PROXY || process.env.https_proxy ||
    process.env.HTTP_PROXY || process.env.http_proxy || "";
  const mod = isHttps ? https : http;
  return new Promise((resolve, reject) => {
    let activeSocket = null;
    let activeReq = null;
    let settled = false;
    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(val);
    };
    const timer = setTimeout(() => {
      try { activeReq?.destroy(); } catch { /* already gone */ }
      try { activeSocket?.destroy(); } catch { /* already gone */ }
      finish(reject, new Error("timeout"));
    }, timeout);
    const opts = { method, headers: { "user-agent": UA, "accept-language": "zh-CN,zh;q=0.9,en;q=0.8", ...headers } };
    const handler = (res) => {
      // Follow up to 5 redirects ourselves (keeps the proxy tunnel intact).
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        if (depth >= 5) {
          finish(reject, new Error(`too many redirects (>5) at ${url}`));
          return;
        }
        const next = new URL(res.headers.location, url).toString();
        // A redirect is a new host: re-check it, or `http://evil.test →
        // http://169.254.169.254/` walks straight past the pre-flight guard.
        if (!privateNetworkAllowed()) {
          try { assertPublicUrl(next); } catch (e) {
            finish(reject, new Error(`redirect blocked: ${e.message}`));
            return;
          }
        }
        fetchText(next, { method, headers, body, timeout, maxBytes }, depth + 1).then((v) => finish(resolve, v), (e) => finish(reject, e));
        return;
      }
      const contentType = String(res.headers["content-type"] || "");
      // Refuse a binary body before spending a byte of the budget on it.
      const kind = binaryKind(contentType);
      if (kind) {
        const e = new Error(`binary content-type not readable: ${contentType.split(";")[0].trim()}`);
        e.code = "EBINARYBODY";
        e.contentType = contentType;
        e.binaryKind = kind;
        finish(reject, e);
        res.destroy();
        activeReq?.destroy();
        return;
      }
      // Content-Length is a cheap early exit; the streamed counter below is the
      // one that actually holds when the header lies or is missing.
      const declared = Number(res.headers["content-length"]);
      if (Number.isFinite(declared) && declared > maxBytes) {
        finish(reject, bodyTooLarge(maxBytes));
        res.destroy();
        activeReq?.destroy();
        return;
      }
      const chunks = [];
      let total = 0;
      res.on("data", (c) => {
        if (settled) return;
        total += c.length;
        if (total > maxBytes) {
          chunks.length = 0;
          try { res.destroy(); } catch { /* already gone */ }
          try { activeReq?.destroy(); } catch { /* already gone */ }
          finish(reject, bodyTooLarge(maxBytes));
          return;
        }
        chunks.push(c);
      });
      res.on("error", (e) => finish(reject, e));
      res.on("end", () => finish(resolve, {
        status: res.statusCode,
        // Decode with the declared charset (header or <meta>): a GBK page read
        // as UTF-8 comes back as a wall of U+FFFD and extraction then reports
        // "empty content".
        body: decodeBody(Buffer.concat(chunks), contentType),
        finalUrl: url,
      }));
    };
    if (proxy && isHttps) {
      proxyConnect(proxy, u.hostname, u.port || 443, timeout).then((socket) => {
        if (settled) { socket.destroy(); return; }
        activeSocket = socket;
        const req = mod.request({ ...opts, socket, servername: u.hostname, host: u.hostname, port: u.port || 443, path: u.pathname + u.search }, handler);
        activeReq = req;
        req.setTimeout(timeout, () => req.destroy(new Error("timeout")));
        req.on("error", (e) => finish(reject, e));
        if (body) req.write(body);
        req.end();
      }, (e) => finish(reject, e));
    } else if (proxy) {
      // Plain http:// through an HTTP proxy uses absolute-form request-URI.
      let pu;
      try { pu = new URL(proxy); } catch { pu = null; }
      if (!pu) { finish(reject, new Error(`invalid proxy URL: ${proxy}`)); return; }
      const req = http.request(
        { ...opts, host: pu.hostname, port: parseInt(pu.port, 10) || 80, path: url, headers: { ...opts.headers, host: u.host } },
        handler
      );
      activeReq = req;
      req.setTimeout(timeout, () => req.destroy(new Error("timeout")));
      req.on("error", (e) => finish(reject, e));
      if (body) req.write(body);
      req.end();
    } else {
      // DNS answers are checked at connect time too: `evil.test` resolving to
      // 127.0.0.1 is the case a literal-host check cannot see.
      const guardOpts = privateNetworkAllowed() ? {} : { lookup: makeSafeLookup() };
      const req = mod.request(url, { ...opts, ...guardOpts }, handler);
      activeReq = req;
      req.setTimeout(timeout, () => req.destroy(new Error("timeout")));
      req.on("error", (e) => finish(reject, e));
      if (body) req.write(body);
      req.end();
    }
  });
}

// --direct / EASY_WEB_SEARCH_DIRECT=1 ignore HTTPS_PROXY for every request.
let FORCE_DIRECT = process.env.EASY_WEB_SEARCH_DIRECT === "1";
export function setForceDirect(on = true) { FORCE_DIRECT = !!on; }

// -------------------------------------------------- html → markdown ----
const ENTITIES = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ensp: " ", emsp: " ", thinsp: " ",
  mdash: "—", ndash: "–", middot: "·", bull: "•", para: "¶", sect: "§",
  ldquo: "“", rdquo: "”", lsquo: "‘", rsquo: "’", laquo: "«", raquo: "»",
  hellip: "…", copy: "©", reg: "®", trade: "™",
  times: "×", divide: "÷", plusmn: "±", deg: "°", le: "≤", ge: "≥", ne: "≠", approx: "≈",
  rarr: "→", larr: "←", uarr: "↑", darr: "↓",
};
function decodeEntities(s) {
  return s.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (m, e) => {
    if (ENTITIES[e]) return ENTITIES[e];
    if (e[0] === "#") {
      const num = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(num) ? String.fromCodePoint(num) : m;
    }
    return m;
  });
}
const TAG_STRIP_RE = /<(?:[^>"']|"[^"]*"|'[^']*')*>/g;
const inline = (s) =>
  decodeEntities(s.replace(/<(script|style|noscript|svg)[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(TAG_STRIP_RE, "")).replace(/[ \t]+/g, " ").trim();

// ------------------------------------------------- boilerplate removal ----
// Chrome is removed *before* conversion, by block, with a depth counter. A
// plain `<div class="footer">[\s\S]*?</div>` stops at the first nested close
// and leaves the footer's own children behind; counting the same tag name
// keeps the whole block. Nothing here is a DOM: it is one left-to-right scan.
const VOID_TAGS = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input",
  "link", "meta", "param", "source", "track", "wbr"]);
const BLOCK_TAGS = new Set(["div", "section", "aside", "nav", "footer", "header", "form",
  "ul", "ol", "table", "figure", "p", "span", "a", "h1", "h2", "h3", "h4", "h5", "h6"]);
// Dropped by tag name alone: these never hold article text.
const DROP_TAGS = new Set(["nav", "footer", "aside", "form"]);
// Whole-token matches on class/id.
const BOILERPLATE_EXACT = new Set([
  "ad", "ads", "adslot", "ad-slot", "adverts", "advertisement", "advertisements",
  "adsbygoogle", "sponsor", "sponsored", "promo", "promoted", "promotion",
  "share", "shares", "sharing", "share-buttons", "share-bar", "social", "socials",
  "related", "related-posts", "related-articles", "recommend", "recommended",
  "read-next", "readmore", "newsletter", "subscribe", "signup", "sign-up", "subscription",
  "sidebar", "widget", "widgets", "widget-area", "comment", "comments", "comment-list",
  "comment-form", "comment-area", "disqus", "disqus_thread", "reply", "replies", "responses",
  "breadcrumb", "breadcrumbs", "toc", "table-of-contents", "on-this-page",
  "cookie", "cookies", "cookie-banner", "consent", "gdpr", "banner", "popup", "modal",
  "overlay", "footer", "site-footer", "page-footer", "nav", "navigation", "navbar", "menu",
  "topnav", "top-bar", "site-nav", "main-nav", "post-nav", "post-navigation",
  "pagination", "pager", "paging", "prev-next", "next-prev", "tags", "tag-list",
  "skip-link", "skip-to-content", "jump-link", "mw-jump-link", "sr-only",
  "visually-hidden", "screen-reader-text", "catlinks", "p-lang-btn",
  "interlanguage-link", "vector-header", "vector-main-menu",
  "vector-page-toolbar", "vector-column-start", "vector-column-end",
  "masthead", "icp", "beian",
]);
// First segment of a compound token (`related-articles` → `related`).
const BOILERPLATE_HEADS = new Set([
  "ad", "ads", "adslot", "advert", "advertisement", "adsbygoogle", "sponsor", "sponsored",
  "promo", "promoted", "share", "shares", "sharing", "social", "related", "recommend",
  "recommended", "read-next", "newsletter", "subscribe", "signup", "sidebar", "widget",
  "comment", "comments", "disqus", "reply", "responses", "breadcrumb", "breadcrumbs", "toc",
  "cookie", "cookies", "consent", "popup", "overlay", "masthead", "icp", "beian",
  "nav", "menu", "footer", "banner", "pagination", "pager",
]);
// Last segment (`gallery-nav`, `inline-promo` → nav, promo).
const BOILERPLATE_TAILS = new Set(["nav", "menu", "footer", "sidebar", "widget", "comments",
  "share", "promo", "ad", "ads", "banner", "popup", "toc"]);

const BOILERPLATE_ROLE_RE = /\brole\s*=\s*["']\s*(?:navigation|banner|complementary|contentinfo|search)\s*["']/i;

function isBoilerplateAttr(tagText) {
  if (BOILERPLATE_ROLE_RE.test(tagText)) return true;
  const m = /(?:class|id)\s*=\s*["']([^"']*)["']/i.exec(tagText);
  if (!m) return false;
  for (const raw of m[1].toLowerCase().split(/\s+/)) {
    if (!raw) continue;
    if (BOILERPLATE_EXACT.has(raw)) return true;
    const parts = raw.split(/[-_]/);
    if (parts.length > 1 && (BOILERPLATE_HEADS.has(parts[0]) || BOILERPLATE_TAILS.has(parts[parts.length - 1]))) return true;
  }
  return false;
}

// Inline hiding: no CSS engine, but the two styles and the boolean attribute
// that keyword-stuffers actually ship are visible in the tag text itself.
const HIDDEN_STYLE_RE = /style\s*=\s*(["'])([\s\S]*?)\1/i;
const HIDDEN_STYLE_VALUE_RE = /(?:display\s*:\s*none|visibility\s*:\s*hidden)/i;
const QUOTED_ATTR_VALUE_RE = /=\s*(?:"[^"]*"|'[^']*')/g;

function isHiddenAttr(tagText) {
  const style = HIDDEN_STYLE_RE.exec(tagText);
  if (style && HIDDEN_STYLE_VALUE_RE.test(style[2])) return true;
  // Strip quoted values first, or `title="... hidden ..."` reads as the
  // boolean attribute. `\shidden` also keeps `data-hidden`/`aria-hidden` out.
  const bare = tagText.replace(QUOTED_ATTR_VALUE_RE, "=");
  return /\shidden(?=[\s/>=]|$)/i.test(bare);
}

/** End offset (exclusive) of the block opened at `from`, or null if unclosed. */
function blockEnd(html, from, name) {
  const re = new RegExp(`<(/?)${name}\\b((?:"[^"]*"|'[^']*'|[^>"'])*)>`, "gi");
  re.lastIndex = from;
  let depth = 1, m;
  while ((m = re.exec(html))) {
    if (m[1]) {
      if (--depth === 0) return re.lastIndex;
    } else if (!/\/\s*$/.test(m[2]) && !VOID_TAGS.has(name)) depth++;
  }
  return null;
}

/**
 * Remove chrome blocks. An article's own <header> (h1 + byline, no nav) is
 * kept: dropping every <header> loses the byline on most CMS themes.
 */
function dropBoilerplate(html) {
  const re = /<(\/?)([a-zA-Z][\w-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g;
  let out = "", last = 0, m;
  while ((m = re.exec(html))) {
    const tagText = m[0];
    if (m[1]) continue;
    const name = m[2].toLowerCase();
    const hidden = isHiddenAttr(tagText);
    // A hidden block is never article text, whatever tag carries it. A void
    // element carries no text at all, so it is not worth a block scan.
    if (VOID_TAGS.has(name)) continue;
    if (!hidden && !BLOCK_TAGS.has(name)) continue;
    const byAttr = hidden || isBoilerplateAttr(tagText);
    if (!byAttr && !DROP_TAGS.has(name)) continue;
    const end = blockEnd(html, re.lastIndex, name);
    // An unclosed block is more likely a truncated page than chrome: leaving it
    // in costs a few words, eating it would cost the article.
    if (end === null) continue;
    if (name === "header" && !byAttr) {
      const inner = html.slice(re.lastIndex, end);
      if (/<h1\b/i.test(inner) && !/<nav\b/i.test(inner)) continue;
    }
    out += html.slice(last, m.index);
    last = end;
    re.lastIndex = end;
  }
  return out + html.slice(last);
}

// ------------------------------------------------- code blocks ----
// <pre> is extracted into a placeholder before tag stripping, so its
// indentation and internal blank lines never pass through the whitespace
// collapser. The fence itself is restored after normalization for the same
// reason. Inline <code> is rendered as `code` while it is still a tag.
const PRE_BLOCK_RE = /<pre\b((?:"[^"]*"|'[^']*'|[^>"'])*)>([\s\S]*?)<\/pre>/gi;
const INLINE_CODE_RE = /<code\b((?:"[^"]*"|'[^']*'|[^>"'])*)>([\s\S]*?)<\/code>/gi;
const PRE_INNER_CODE_RE = /<code\b((?:"[^"]*"|'[^']*'|[^>"'])*)>([\s\S]*?)<\/code>/i;
const CLASS_ATTR_RE = /class\s*=\s*["']([^"']*)["']/i;
const LANG_HINT_RE = /\b(?:language|lang)-([a-z0-9_+#.-]+)/i;
const LANG_SANITIZE_RE = /[^a-z0-9_+#.-]/g;
const LEADING_BLANK_LINES_RE = /^(?:[ \t]*\n)+/;
const TRAILING_BLANK_LINES_RE = /(?:\n[ \t]*)+$/;

function languageHint(attrs) {
  const cls = CLASS_ATTR_RE.exec(attrs || "");
  if (!cls) return "";
  const hint = LANG_HINT_RE.exec(cls[1]);
  return hint ? hint[1].toLowerCase().replace(LANG_SANITIZE_RE, "") : "";
}

function renderPreBlock(attrs, body) {
  const innerCode = PRE_INNER_CODE_RE.exec(body);
  const lang = languageHint(attrs) || (innerCode ? languageHint(innerCode[1]) : "");
  let code = body.replace(/<br\s*\/?>/gi, "\n");
  code = code.replace(TAG_STRIP_RE, "");
  code = decodeEntities(code).replace(/\r\n/g, "\n");
  // Blank lines at the edges only: internal newlines and indentation are the
  // code, and the whole point of the placeholder is to keep them verbatim.
  code = code.replace(LEADING_BLANK_LINES_RE, "").replace(TRAILING_BLANK_LINES_RE, "");
  if (!code.trim()) return "";
  const fence = code.includes("```") ? "````" : "```";
  return `\n\n${fence}${lang}\n${code}\n${fence}\n\n`;
}

function renderInlineCode(body) {
  const text = body.replace(TAG_STRIP_RE, "").replace(/[ \t]+/g, " ").trim();
  // A multi-line <code> is a mislabelled block, not an inline span: leave the
  // tag to the normal stripper instead of inventing a broken backtick run.
  if (!text || text.includes("\n")) return null;
  return text.includes("`") ? `\`\` ${text} \`\`` : `\`${text}\``;
}

function restoreCodeBlocks(text, blocks) {
  for (let i = 0; i < blocks.length; i++) {
    const token = `\u0000CODEBLOCK${i}\u0000`;
    const block = blocks[i];
    if (!block) {
      text = text.split(token).join("");
      continue;
    }
    // Function replacer: a code block may legitimately contain `$&` or `$'`.
    text = text.replace(new RegExp(`\\n*${token}\\n*`), () => block);
  }
  return text.trim();
}

export function htmlToMarkdown(html) {
  let h = html
    // <head> holds no article text, but its <title>/<meta> text would land in
    // the body as a stray line right above the real headline.
    .replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, "")
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "");
  h = dropBoilerplate(h);
  // Code first: a placeholder survives every later whitespace pass untouched.
  const codeBlocks = [];
  h = h.replace(PRE_BLOCK_RE, (_, attrs, body) => {
    const token = `\u0000CODEBLOCK${codeBlocks.length}\u0000`;
    codeBlocks.push(renderPreBlock(attrs, body));
    return `\n\n${token}\n\n`;
  });
  h = h.replace(INLINE_CODE_RE, (m, attrs, body) => renderInlineCode(body) || m);
  const title = (h.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1];
  const desc = (h.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i) ||
                h.match(/<meta[^>]+content=["']([^"']+)["'][^>]+name=["']description["']/i) || [])[1];
  h = h
    .replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_, lv, t) => `\n\n${"#".repeat(+lv)} ${inline(t)}\n\n`)
    .replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (_, t) => `\n- ${inline(t)}`)
    // Cells become `a | b | c` per row — process each <tr> as a unit so
    // pretty-printed newlines between <td> tags (or <p> inside <td>) do not
    // shatter one table row into vertical lines and get their `|` stripped.
    .replace(/<tr\b(?:[^>"']|"[^"]*"|'[^']*')*>([\s\S]*?)<\/tr>/gi, (_, row) => {
      const cells = [];
      for (const m of row.matchAll(/<t([dh])\b(?:[^>"']|"[^"]*"|'[^']*')*>([\s\S]*?)<\/t\1>/gi)) {
        cells.push(inline(m[2]));
      }
      return cells.length ? `\n${cells.join(" | ")}\n` : "\n";
    })
    .replace(/<t([dh])\b(?:[^>"']|"[^"]*"|'[^']*')*>([\s\S]*?)<\/t\1>/gi, (_, __, cell) => `${inline(cell)} | `)
    .replace(/<\/(p|div|section|article|blockquote|pre)>/gi, "\n\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<hr\s*\/?>/gi, "\n\n---\n\n")
    .replace(TAG_STRIP_RE, " ");
  let text = decodeEntities(h)
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n\s*\n\s*\n+/g, "\n\n")
    // Drop the separator we just added at the end of a row.
    .replace(/[ \t]*(\|[ \t]*)+$/gm, "")
    .trim();
  // Restore last: the row cleanup above would eat a code line ending in `|`.
  text = restoreCodeBlocks(text, codeBlocks);
  // A CMS emits the same headline twice: <title> and the article's own <h1>.
  const titleLine = title && title.trim() ? `# ${inline(title)}` : "";
  if (titleLine && text.startsWith(`${titleLine}\n`)) {
    text = text.slice(titleLine.length).replace(/^\s+/, "");
  }
  const meta = [];
  if (titleLine) meta.push(titleLine);
  if (desc) meta.push(`> ${inline(desc)}`);
  if (meta.length) text = meta.join("\n\n") + "\n\n" + text;
  return text;
}

// ---------------------------------------------------------------- dates ----
/**
 * Publish/update date of a page as `YYYY-MM-DD`.
 *
 * A search hit's snippet never says when the page was written, so freshness
 * claims ("the latest benchmark", "2026 numbers") are unverifiable without the
 * page's own date. Reads the shapes that actually ship: the OpenGraph/article
 * meta family, JSON-LD datePublished/dateModified, and <time datetime>.
 * Cheap regex pass over the head of the document — no DOM, no dependency.
 */
const PUBLISHED_META = [
  "article:published_time", "citation_publication_date", "citation_date",
  "citation_online_date", "weibo:article:create_at", "og:release_date",
  "datePublished", "datepublished", "pubdate",
  "publishdate", "parsely-pub-date", "sailthru.date", "dc.date",
  "dc.date.issued", "article:published", "date",
];
const MODIFIED_META = [
  "article:modified_time", "dateModified", "datemodified", "og:updated_time",
  "last-modified", "lastmod",
];

// JSON-LD is the shape CMSes emit when the og: tags are missing, and the only
// one that carries a machine-readable date on most news sites. @graph and
// nested objects are common, so walk the tree instead of reading top level.
const JSONLD_KEYS = {
  published: ["datePublished", "dateCreated", "uploadDate", "datePosted"],
  modified: ["dateModified", "lastReviewed"],
};

function jsonLdDate(html, which) {
  const keys = JSONLD_KEYS[which];
  const re = /<script[^>]+type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html))) {
    let data;
    try { data = JSON.parse(m[1].trim()); } catch { continue; }
    const queue = Array.isArray(data) ? data.slice() : [data];
    let budget = 500;
    while (queue.length && budget-- > 0) {
      const node = queue.shift();
      if (!node || typeof node !== "object") continue;
      for (const k of keys) if (typeof node[k] === "string") return node[k];
      for (const v of Object.values(node)) {
        if (v && typeof v === "object") queue.push(...(Array.isArray(v) ? v : [v]));
      }
    }
  }
  return null;
}

export function extractPageDate(html) {
  const head = String(html || "").slice(0, 300000);
  if (!head) return { date: null, date_kind: null };

  const metaContent = (name) => {
    const re = new RegExp(`<meta[^>]+(?:property|name|itemprop)\\s*=\\s*["']${name}["'][^>]*>`, "i");
    const tag = re.exec(head);
    if (!tag) return null;
    const c = /content\s*=\s*["']([^"']+)["']/i.exec(tag[0]);
    return c ? c[1] : null;
  };
  const firstMeta = (keys) => {
    for (const k of keys) {
      const v = metaContent(k);
      if (v) return v;
    }
    return null;
  };

  const modified = toDay(firstMeta(MODIFIED_META));
  if (modified) return { date: modified, date_kind: "modified" };
  const published = toDay(firstMeta(PUBLISHED_META)) ||
    toDay(jsonLdDate(head, "published")) ||
    toDay((/(?:<time|relative-time|date-time)[^>]*\sdatetime\s*=\s*["']([^"']+)["']/i.exec(head) || [])[1]);
  if (published) return { date: published, date_kind: "published" };
  const ldModified = toDay(jsonLdDate(head, "modified"));
  if (ldModified) return { date: ldModified, date_kind: "modified" };
  // Last resort: a visible dateline. Academic pages and Chinese CMSes often
  // publish the date only as article text ("发布时间：2026-12-02 13:59").
  const visible = visiblePageDate(head);
  if (visible) return visible;
  return { date: null, date_kind: null };
}

// Explicit publish/update labels only: a bare date in body text is usually a
// link target, a release number, or a copyright year, not this page's date.
const VISIBLE_DATE_RE = /(?:发布时间|发表于|更新时间|Published(?:\s+on)?|Updated(?:\s+on)?)\s*[:：]?\s*(\d{4}\s*[-/年]\s*\d{1,2}\s*[-/月]\s*\d{1,2}日?)/i;

function visiblePageDate(html) {
  const scope = String(html || "").slice(0, 25000)
    .replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ");
  const m = VISIBLE_DATE_RE.exec(scope.replace(TAG_STRIP_RE, " "));
  if (!m) return null;
  const day = toDay(m[1]);
  if (!day) return null;
  return { date: day, date_kind: /更新|updated/i.test(m[0]) ? "modified" : "published" };
}

const pad2 = (n) => String(n).padStart(2, "0");

/** Normalize the date shapes that appear in the wild to `YYYY-MM-DD`. */
function toDay(raw) {
  if (!raw) return null;
  const s = String(raw).trim();
  const cjk = /(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/.exec(s);
  if (cjk) return `${cjk[1]}-${pad2(cjk[2])}-${pad2(cjk[3])}`;
  if (/^\d{10}$/.test(s)) return isoDay(Number(s) * 1000);
  if (/^\d{13}$/.test(s)) return isoDay(Number(s));
  // arXiv and Chinese CMSes write `2023/05/17`; a single-digit month/day
  // (`2026-3-5`) is common too and Date.parse is not portable about it.
  const slash = /^(\d{4})\/(\d{1,2})\/(\d{1,2})(?!\d)/.exec(s);
  if (slash) return `${slash[1]}-${pad2(slash[2])}-${pad2(slash[3])}`;
  const ymd = /^(\d{4})-(\d{1,2})-(\d{1,2})(?!\d)/.exec(s);
  if (ymd) return `${ymd[1]}-${pad2(ymd[2])}-${pad2(ymd[3])}`;
  // `Date.parse` accepts bare counters ("0" → 2000-01-01). A real date string
  // carries a four-digit year or a month name; anything else is a stray number.
  if (!/\d{4}|[A-Za-z]{3}/.test(s)) return null;
  const t = Date.parse(s);
  return Number.isFinite(t) ? isoDay(t) : null;
}

function isoDay(ms) {
  const d = new Date(ms);
  if (!Number.isFinite(d.getTime())) return null;
  const y = d.getUTCFullYear();
  // Outside 1990..2100 is a parse artifact (epoch 0, a stray counter), not a date.
  if (y < 1990 || y > 2100) return null;
  return `${y}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

// ---------------------------------------------------------------- main ----
// ---------------------------------------------------- keyless MCP readers ----
// exa and parallel both expose a free fetch tool over the same JSON-RPC shape
// their search uses. They extract cleaner text than r.jina.ai and need no key.
async function mcpFetchText(url, toolName, args, flags) {
  const payload = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: toolName, arguments: args } };
  const { status, body } = await fetchText(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "user-agent": "easy-websearch",
    },
    body: JSON.stringify(payload),
    timeout: Math.max(flags.timeout, 20000),
  });
  if (status !== 200) return null;
  let parsed = null;
  if (body.includes("data:")) {
    for (const line of body.split("\n")) {
      if (!line.startsWith("data:")) continue;
      try { const f = JSON.parse(line.slice(5).trim()); if (f?.result) parsed = f; } catch { /* partial */ }
    }
  }
  if (!parsed) { try { parsed = JSON.parse(body); } catch { return null; } }
  if (parsed?.error || parsed?.result?.isError) return null;
  return parsed?.result?.content?.[0]?.text || null;
}

const EXA_FETCH_ERROR_RE = /^(?:error fetching url|no content found)|\bCRAWL_(?:NOT_FOUND|TIMEOUT|LIVECRAWL_TIMEOUT|FAILED)\b/i;

function extractReaderDate(text) {
  const head = String(text || "").slice(0, 600);
  const m = /(?:^|\n|\s)Published(?:\s+Time)?:\s*([^\n]+)/i.exec(head);
  const day = m ? toDay(m[1]) : null;
  return day ? { date: day, date_kind: "published" } : { date: null, date_kind: null };
}

async function exaFetch(url, flags) {
  const text = await mcpFetchText("https://mcp.exa.ai/mcp?tools=web_fetch_exa", "web_fetch_exa",
    { urls: [url], maxCharacters: flags.maxChars }, flags);
  if (!text || text.length < 100 || EXA_FETCH_ERROR_RE.test(text.trim())) return null;
  // The reader prefixes "# Title\nURL: <url>" — keep it, it is useful context.
  return { via: "exa-mcp", content: text, ...extractReaderDate(text) };
}

async function parallelFetch(url, flags) {
  const text = await mcpFetchText("https://search.parallel.ai/mcp", "web_fetch",
    { urls: [url], objective: "extract the readable content of this page" }, flags);
  if (!text) return null;
  let inner;
  try { inner = JSON.parse(text); } catch { return null; }
  const hit = (inner.results || [])[0];
  const content = (hit?.excerpts || []).join("\n\n").trim();
  if (content.length < 100) return null;
  return { via: "parallel-mcp", content: `${hit.title ? `# ${hit.title}\n\n` : ""}${content}` };
}

export async function fetchReadable(url, opts = {}) {
  const flags = { timeout: DEFAULT_TIMEOUT, maxChars: 20000, ...opts };
  // --direct also has to reach the transport, not just the option object.
  if (flags.direct) setForceDirect(true);
  // Refuse to be a proxy into the caller's own network. `fetch http://127.0.0.1:
  // 6379/` used to be a working Redis probe; `--allow-private` (or
  // EASY_WEB_SEARCH_ALLOW_PRIVATE=1) restores localhost access deliberately.
  try {
    assertPublicUrl(url);
  } catch (e) {
    return { ok: false, url, error: e.message };
  }

  // 1) Direct fetch + local extraction.
  try {
    const { status, body } = await fetchText(url, { timeout: flags.timeout });
    if (status === 200 && /<\w+[\s\S]*>/.test(body)) {
      const md = htmlToMarkdown(body);
      if (md.length > 200) {
        const { date, date_kind } = extractPageDate(body);
        return { ok: true, via: "direct", url, chars: md.length, truncated: md.length > flags.maxChars, content: truncateText(md, flags.maxChars), date, date_kind };
      }
    }
  } catch (e) {
    // A definitively binary body will not become readable by trying another
    // reader: fail the fetch now instead of burning the fallback chain.
    if (e && e.code === "EBINARYBODY" && e.binaryKind === "hard") {
      return { ok: false, url, error: e.message };
    }
    /* direct fetch failed (blocked/timeout/empty) → reader fallback */
  }

  // 1b) Keyless MCP readers — cleaner than the jina reader, no key required.
  for (const reader of [exaFetch, parallelFetch]) {
    try {
      const got = await reader(url, flags);
      if (got) return {
        ok: true, via: got.via, url, chars: got.content.length,
        truncated: got.content.length > flags.maxChars,
        content: truncateText(got.content, flags.maxChars),
        ...(got.date ? { date: got.date, date_kind: got.date_kind } : {}),
      };
    } catch { /* try the next reader */ }
  }

  // 2) Firecrawl scrape (when FIRECRAWL_API_KEY is set) — higher quality
  //    extraction than the reader fallback, uses the key's quota.
  if (process.env.FIRECRAWL_API_KEY) {
    try {
      const { status, body } = await fetchText("https://api.firecrawl.dev/v1/scrape", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${process.env.FIRECRAWL_API_KEY}` },
        body: JSON.stringify({ url, formats: ["markdown"] }),
        timeout: flags.timeout,
      });
      const res = JSON.parse(body);
      if (status === 200 && res.success !== false && res.data?.markdown && res.data.markdown.length > 100) {
        return { ok: true, via: "firecrawl", url, chars: res.data.markdown.length, truncated: res.data.markdown.length > flags.maxChars, content: truncateText(res.data.markdown, flags.maxChars) };
      }
    } catch { /* firecrawl unavailable — fall through to reader */ }
  }

  // 3) r.jina.ai reader fallback (free, no key; rate-limited).
  try {
    const { status, body } = await fetchText(`https://r.jina.ai/${url}`, {
      headers: { accept: "text/plain" }, timeout: flags.timeout,
    });
    if (status === 200 && body && body.trim().length > 100) {
      // Jina returns HTTP 200 even when the origin returned 404/410/5xx,
      // prefixing `Warning: Target URL returned error 404: Not Found`.
      const warn = body.slice(0, 600).match(/^Warning:\s*Target URL returned error\s+(404|410|451|5\d\d)\b[^\r\n]*/im);
      if (warn) {
        return { ok: false, url, error: warn[0].replace(/^Warning:\s*/i, "") };
      }
      const rd = extractReaderDate(body);
      return {
        ok: true, via: "r.jina.ai", url, chars: body.length,
        truncated: body.length > flags.maxChars,
        content: truncateText(body, flags.maxChars),
        ...(rd.date ? rd : {}),
      };
    }
    return { ok: false, url, error: `direct + firecrawl extraction failed; reader fallback HTTP ${status} — the target site may have rejected the reader too (note: fetch targets HTML pages — read JSON/text endpoints directly)` };
  } catch (e) {
    // Both paths failed — report structured failure instead of crashing.
    return { ok: false, url, error: `direct extraction failed; reader fallback: ${e.message} (note: fetch targets HTML pages — read JSON/text endpoints directly)` };
  }
}

