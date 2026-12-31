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
import { proxyConnect, withRequestDeadline } from "./http.mjs";
import { truncateText, redactSecrets, oneLine } from "./safe-text.mjs";
import { isCalendarDate } from "./time-range.mjs";
import { classifyFailure, FAILURE_KIND, KeyPool, keyId, parseResetDelay, resolveKeys } from "./cooldown.mjs";
import { loadCooldowns, updateCooldowns } from "./state.mjs";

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
export function fetchText(url, { method = "GET", headers = {}, body, timeout = DEFAULT_TIMEOUT, maxBytes = MAX_BODY_BYTES } = {}, depth = 0) {
  return withRequestDeadline(timeout, (signal) => fetchTextHop(url, { method, headers, body, maxBytes }, depth, signal));
}
function fetchTextHop(url, { method, headers, body, maxBytes }, depth, signal) {
  let u;
  try { u = new URL(url); } catch { return Promise.reject(new Error(`invalid URL: ${url}`)); }
  u.hash = "";
  const requestPath = u.pathname + (u.search || (u.href.endsWith("?") ? "?" : ""));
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
    let followingRedirect = false;
    const failTransport = (error) => {
      reject(error);
      activeReq?.destroy();
      activeSocket?.destroy();
    };
    function startRequest(req) {
      activeReq = req;
      req.on("error", (error) => {
        if (!followingRedirect) failTransport(error);
      });
      if (body) req.write(body);
      req.end();
    }
    const opts = { method, signal, headers: { "user-agent": UA, "accept-language": "zh-CN,zh;q=0.9,en;q=0.8", ...headers } };
    const handler = (res) => {
      // Follow up to 5 redirects and discard each intermediate response body.
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        followingRedirect = true;
        res.on("error", () => { /* The redirect response body is discarded. */ });
        res.destroy();
        activeSocket?.destroy();
        if (depth >= 5) {
          reject(new Error(`too many redirects (>5) at ${url}`));
          return;
        }
        let next;
        try {
          next = new URL(res.headers.location, url);
          if (next.protocol !== "http:" && next.protocol !== "https:") throw new TypeError("unsupported redirect scheme");
        } catch (cause) {
          const error = new Error("invalid redirect URL", { cause });
          error.code = "EINVALIDREDIRECT";
          reject(error);
          return;
        }
        // A redirect is a new host: re-check it, or `http://evil.test →
        // http://169.254.169.254/` walks straight past the pre-flight guard.
        try { assertPublicUrl(next.href); } catch (e) {
          reject(new Error(`redirect blocked: ${e.message}`));
          return;
        }
        resolve(fetchTextHop(next.href, { method, headers, body, maxBytes }, depth + 1, signal));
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
        res.destroy();
        failTransport(e);
        return;
      }
      // Content-Length is a cheap early exit; the streamed counter below is the
      // one that actually holds when the header lies or is missing.
      const declared = Number(res.headers["content-length"]);
      if (Number.isFinite(declared) && declared > maxBytes) {
        res.destroy();
        failTransport(bodyTooLarge(maxBytes));
        return;
      }
      const chunks = [];
      let total = 0;
      res.on("data", (c) => {
        total += c.length;
        if (total > maxBytes) {
          chunks.length = 0;
          res.destroy();
          failTransport(bodyTooLarge(maxBytes));
          return;
        }
        chunks.push(c);
      });
      res.on("error", failTransport);
      res.on("end", () => resolve({
        status: res.statusCode,
        // Decode with the declared charset (header or <meta>): a GBK page read
        // as UTF-8 comes back as a wall of U+FFFD and extraction then reports
        // "empty content".
        body: decodeBody(Buffer.concat(chunks), contentType),
        retryAfterMs: parseResetDelay(res.headers),
        finalUrl: u.href,
      }));
    };
    if (proxy && isHttps) {
      proxyConnect(proxy, u.hostname, u.port || 443, signal).then((socket) => {
        activeSocket = socket;
        signal.throwIfAborted();
        startRequest(mod.request({ ...opts, agent: false, socket, servername: u.hostname, host: u.hostname, port: u.port || 443, path: requestPath }, handler));
      }).catch(failTransport);
    } else if (proxy) {
      // Plain http:// through an HTTP proxy uses absolute-form request-URI.
      let pu;
      try { pu = new URL(proxy); } catch { pu = null; }
      if (!pu) { reject(new Error(`invalid proxy URL: ${proxy}`)); return; }
      startRequest(http.request(
        { ...opts, host: pu.hostname, port: parseInt(pu.port, 10) || 80, path: u.href, headers: { ...opts.headers, host: u.host } },
        handler
      ));
    } else {
      // DNS answers are checked at connect time too: `evil.test` resolving to
      // 127.0.0.1 is the case a literal-host check cannot see.
      const guardOpts = privateNetworkAllowed() ? {} : { lookup: makeSafeLookup() };
      startRequest(mod.request(u, { ...opts, ...guardOpts, path: requestPath }, handler));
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
      return Number.isInteger(num) && num <= 0x10ffff ? String.fromCodePoint(num) : m;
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
function dropBoilerplate(html, dropTags = DROP_TAGS) {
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
    if (!byAttr && !dropTags.has(name)) continue;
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

const NOT_FOUND_LABEL = /^(?:page not found|not found|(?:该|此)?(?:页面|网页)不存在|(?:找不到|未找到)(?:该)?页面)[.!。！]?$/i;
const NOT_FOUND_NOTICES = [
  /^(?:the (?:requested )?|this |that )(?:page|document|resource|file|url)(?:(?: you (?:are|were)| you['’]re) looking for)? (?:could not be found|was not found|does not exist|is no longer available|has been removed)\b/i,
  /^we (?:cannot|could not|can['’]t|couldn['’]t) find (?:the (?:requested )?|this |that )?(?:page|document|resource|file|url)\b/i,
  /^(?:您(?:所)?(?:请求|访问|查找)的|该|此)?(?:页面|网页)(?:不存在|已删除)/,
];

function isNotFoundLabel(value) {
  const title = value.replace(/^(?:error\s+)?404(?:\s*[-:：–—]\s*|\s+|$)/i, "");
  const label = title.split(/\s+[-–—]\s+|[|｜]/, 1)[0].trim();
  return (!label && value !== title) || NOT_FOUND_LABEL.test(label);
}

function isSoft404(html, markdown) {
  // A missing-page notice in the lead distinguishes templates from articles
  // that explain the HTTP status, even when they have the same title.
  const lead = /^(?![#>])\S[^\r\n]*/m.exec(markdown)?.[0] || "";
  const notice = lead.replace(/^(?:sorry|抱歉)[,.!，。！\s]+/i, "");
  if (notice && !NOT_FOUND_NOTICES.some((pattern) => pattern.test(notice)) && !isNotFoundLabel(notice)) return false;
  const heading = /^# +([^\r\n]+)/m.exec(markdown)?.[1] || "";
  if (isNotFoundLabel(heading)) return true;
  const title = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] || "";
  return isNotFoundLabel(inline(title));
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
// Unqualified dates still participate in the legacy field's precedence.
const EXPLICIT_PUBLISHED_META = PUBLISHED_META.filter((name) => name !== "date" && name !== "dc.date");
const MODIFIED_META = [
  "article:modified_time", "dateModified", "datemodified", "og:updated_time",
  "last-modified", "lastmod",
];
const DATE_META_NAMES = new Set([...PUBLISHED_META, ...MODIFIED_META].map((name) => name.toLowerCase()));

const JSONLD_KEYS = {
  legacyPublished: ["datePublished", "dateCreated", "uploadDate", "datePosted"],
  published: ["datePublished", "uploadDate", "datePosted"],
  modified: ["dateModified", "lastReviewed"],
};
const ARTICLE_TYPE = /(?:^|[/:#])(?:[a-z]*article|[a-z]*posting|apiReference)$/i;
const RELATED_TYPE = /(?:^|[/:#])(?:[a-z]*review|[a-z]*comment|answer)$/i;
const RELATED_PROPERTIES = new Set([
  "comment", "comments", "review", "reviews", "isrelatedto", "relatedarticle", "itemreviewed", "mentions",
]);

function datePageContext(html, context = {}) {
  if (typeof context === "string") context = { url: context };
  const requestedUrls = [context.url, context.requestedUrl, context.requested_url]
    .filter((url) => typeof url === "string" && url);
  const currentUrls = [context.finalUrl, context.final_url, context.canonicalUrl, context.canonical_url]
    .filter((url) => typeof url === "string" && url);
  let base = context.finalUrl || context.final_url || context.url || context.requestedUrl || context.requested_url || currentUrls[0];
  for (const [tag] of html.matchAll(/<link\b[^>]*>/gi)) {
    const rel = /\srel\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1];
    const href = /\shref\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1];
    if (rel?.toLowerCase().split(/\s+/).includes("canonical") && href) currentUrls.push(decodeEntities(href));
  }
  base ||= currentUrls[0];
  const normalize = (value, keepFragment = false) => {
    if (typeof value !== "string" || !value) return null;
    try {
      const url = new URL(value, base);
      if (!/^https?:$/.test(url.protocol)) return null;
      if (!keepFragment) {
        url.hash = "";
        url.pathname = url.pathname.replace(/\/+$/, "") || "/";
      }
      return url.href;
    } catch { return null; }
  };
  const urls = new Map();
  for (const [priority, addresses] of [[1, requestedUrls], [2, currentUrls]]) {
    for (const address of addresses) {
      const url = normalize(address);
      if (url) urls.set(url, priority);
    }
  }
  return { normalize, urls };
}

function jsonLdPageNodes(html, context) {
  const nodes = [];
  const mainIds = new Map();
  const page = datePageContext(html, context);
  // Fragments identify separate nodes within the same page.
  const nodeId = (value) => typeof value === "string" && value ? page.normalize(value, true) || value : null;
  const identityUrls = (value) => (Array.isArray(value) ? value : [value]).flatMap((entry) => {
    if (typeof entry === "string") return [entry];
    return entry && typeof entry === "object" ? identityUrls(entry["@id"] || entry.url) : [];
  });
  const identity = (node) => [node.mainEntityOfPage, node.url, node["@id"]].map((value) =>
    identityUrls(value).map((url) => page.normalize(url)).filter(Boolean)).find((urls) => urls.length) || [];
  const belongs = (node) => !page.urls.size || !identity(node).length || identity(node).some((url) => page.urls.has(url));
  const matchRank = (node) => {
    let priority = 0, field = 0;
    for (const [index, value] of [node.mainEntityOfPage, node.url, node["@id"]].entries()) {
      for (const url of identityUrls(value)) {
        const urlPriority = page.urls.get(page.normalize(url)) || 0;
        if (urlPriority <= priority) continue;
        priority = urlPriority;
        field = 3 - index;
      }
    }
    return { priority, field };
  };
  const re = /<script[^>]+type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  for (const [, text] of html.matchAll(re)) {
    let data;
    try { data = JSON.parse(text); } catch { continue; }
    const queue = (Array.isArray(data) ? data : [data]).map((node) => ({ node, scope: "page", parentPriority: 0 }));
    for (let i = 0; i < queue.length && i < 500; i++) {
      const { node, scope, parentPriority } = queue[i];
      if (!node || typeof node !== "object" || Array.isArray(node)) continue;
      const types = Array.isArray(node["@type"]) ? node["@type"] : [node["@type"]];
      if (scope === "nested" && types.some((type) => RELATED_TYPE.test(type))) continue;
      nodes.push({ node, scope, parentPriority, article: types.some((type) => ARTICLE_TYPE.test(type)) });
      for (const [key, value] of Object.entries(node)) {
        if (RELATED_PROPERTIES.has(key.toLowerCase())) continue;
        const childScope = key === "@graph" ? scope
          : key === "mainEntity" && scope !== "nested" ? "main" : "nested";
        const relevantMain = key === "mainEntity" && childScope === "main" && belongs(node);
        const childPriority = relevantMain ? matchRank(node).priority || parentPriority : 0;
        for (const child of Array.isArray(value) ? value : [value]) {
          if (relevantMain) {
            const id = nodeId(typeof child === "string" ? child : child?.["@id"]);
            if (id) mainIds.set(id, Math.max(mainIds.get(id) || 0, childPriority));
          }
          if (!child || typeof child !== "object" || Array.isArray(child)) continue;
          queue.push({ node: child, scope: relevantMain ? "main" : childScope === "main" ? "nested" : childScope,
            parentPriority: childPriority });
        }
      }
    }
  }
  const articles = nodes.filter((entry) => entry.article);
  const pageArticles = articles.filter(({ scope }) => scope === "page");
  let mainEntity, matching, mainPriority = 0, matchingPriority = 0, matchingField = 0;
  for (const entry of nodes) {
    const { node, scope, parentPriority, article } = entry;
    if (!belongs(node)) continue;
    const { priority, field } = matchRank(node);
    if (article && (priority > matchingPriority || (priority === matchingPriority && field > matchingField))) {
      matching = entry;
      matchingPriority = priority;
      matchingField = field;
    }
    const referencedPriority = mainIds.get(nodeId(node["@id"]));
    if (!node["@type"] || (scope !== "main" && referencedPriority === undefined)) continue;
    // An entity without a URL inherits its WebPage's rank. When both have URLs, use the weaker match.
    const sourcePriority = Math.max(parentPriority, referencedPriority || 0);
    const entityPriority = sourcePriority && priority ? Math.min(sourcePriority, priority) : sourcePriority || priority;
    if (!mainEntity || entityPriority > mainPriority) {
      mainEntity = entry;
      mainPriority = entityPriority;
    }
  }
  const primary = (mainPriority && mainPriority >= matchingPriority ? mainEntity : matching)
    || mainEntity || pageArticles.find(({ node }) => belongs(node) && node.mainEntityOfPage)
    || pageArticles.find(({ node }) => belongs(node)) || articles.find(({ node }) => belongs(node));
  if (!primary) return articles.length ? [] : nodes.filter(({ node, scope }) => scope !== "nested" && belongs(node));
  const id = nodeId(primary.node["@id"]);
  // Multiple blocks can describe the same article. Both dates must come from that article.
  return id ? nodes.filter(({ node }) => nodeId(node["@id"]) === id) : [primary];
}

function jsonLdDates(html, context) {
  const dates = {};
  for (const { node } of jsonLdPageNodes(html, context)) {
    for (const [field, keys] of Object.entries(JSONLD_KEYS)) {
      if (dates[field]) continue;
      for (const key of keys) {
        const day = typeof node[key] === "string" ? toDay(node[key]) : null;
        if (!day) continue;
        dates[field] = day;
        break;
      }
    }
  }
  return dates;
}

function metaDates(html) {
  const dates = new Map();
  for (const [tag] of html.matchAll(/<meta\b[^>]*>/gi)) {
    const names = [...tag.matchAll(/\s(?:property|name|itemprop)\s*=\s*["']([^"']+)["']/gi)]
      .map(([, name]) => name.toLowerCase())
      .filter((name) => DATE_META_NAMES.has(name) && !dates.has(name));
    if (!names.length) continue;
    const date = toDay(/\scontent\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1]);
    if (!date) continue;
    for (const name of names) dates.set(name, date);
  }
  return dates;
}

export function pageDateFields({ date, date_kind, published_date, modified_date }) {
  const fields = date ? { date, date_kind } : {};
  if (published_date) fields.published_date = published_date;
  if (modified_date) fields.modified_date = modified_date;
  return fields;
}

const DATE_CHROME_TAGS = new Set(["aside", "nav"]);

function dateHtmlScope(html) {
  const body = dropBoilerplate(html, DATE_CHROME_TAGS);
  const re = /<(\/?)([a-zA-Z][\w-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g;
  let out = "", last = 0, match;
  while ((match = re.exec(body))) {
    if (match[1] || VOID_TAGS.has(match[2].toLowerCase())) continue;
    const type = /\sitemtype\s*=\s*["']([^"']+)["']/i.exec(match[0])?.[1] || "";
    const prop = /\sitemprop\s*=\s*["']([^"']+)["']/i.exec(match[0])?.[1] || "";
    if (!/(?:^|[/:#])(?:[a-z]*comment|answer)(?:\s|$)/i.test(type)
        && !prop.toLowerCase().split(/\s+/).some((name) => RELATED_PROPERTIES.has(name))) continue;
    const end = blockEnd(body, re.lastIndex, match[2].toLowerCase());
    if (end === null) continue;
    out += body.slice(last, match.index);
    last = end;
    re.lastIndex = end;
  }
  return out + body.slice(last);
}

export function extractPageDate(html, context = {}) {
  const head = String(html || "").slice(0, 300000);
  if (!head) return { date: null, date_kind: null };

  const body = dateHtmlScope(head);
  const meta = metaDates(body);
  const firstMeta = (keys) => keys.map((key) => meta.get(key.toLowerCase())).find(Boolean);
  const ld = jsonLdDates(body, context);
  const times = timeDates(body);
  const metaModified = firstMeta(MODIFIED_META);
  const published = firstMeta(EXPLICIT_PUBLISHED_META) || ld.published || times.published_date;
  const modified = metaModified || ld.modified || times.modified_date;
  const visible = published && modified ? {} : visiblePageDates(body);

  // Keep the original single-date precedence for existing callers.
  const legacyPublished = firstMeta(PUBLISHED_META) || ld.legacyPublished;
  const date = metaModified || legacyPublished || times.first || ld.modified || visible.date || null;
  const dateKind = metaModified ? "modified" : legacyPublished ? "published" :
    times.firstKind || (ld.modified ? "modified" : visible.date_kind || null);
  return {
    date, date_kind: dateKind,
    ...pageDateFields({
      published_date: published || visible.published_date,
      modified_date: modified || visible.modified_date,
    }),
  };
}

function timeDates(html) {
  const fields = {};
  for (const [tag] of html.matchAll(/<(?:time|relative-time|date-time)\b[^>]*>/gi)) {
    const raw = /\sdatetime\s*=\s*["']([^"']+)["']/i.exec(tag);
    const date = toDay(raw?.[1]);
    if (!date) continue;
    const prop = /\sitemprop\s*=\s*["'](datePublished|dateModified)["']/i.exec(tag);
    const kind = prop?.[1].toLowerCase() === "datemodified" ? "modified" : "published";
    fields.first ??= date;
    fields.firstKind ??= kind;
    if (!prop) continue;
    fields[`${kind}_date`] ??= date;
    if (fields.published_date && fields.modified_date) break;
  }
  return fields;
}

// Explicit publish/update labels only: a bare date in body text is usually a
// link target, a release number, or a copyright year, not this page's date.
const VISIBLE_DATE_RE = /(?:发布时间|发表于|更新时间|Published(?:\s+on)?|Updated(?:\s+on)?)\s*[:：]?\s*(\d{4}\s*[-/年]\s*\d{1,2}\s*[-/月]\s*\d{1,2}日?)/gi;

function visiblePageDates(html) {
  const scope = String(html || "").slice(0, 25000)
    .replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ");
  const fields = {};
  for (const match of scope.replace(TAG_STRIP_RE, " ").matchAll(VISIBLE_DATE_RE)) {
    const date = toDay(match[1]);
    if (!date) continue;
    const kind = /更新|updated/i.test(match[0]) ? "modified" : "published";
    fields.date ??= date;
    fields.date_kind ??= kind;
    fields[`${kind}_date`] ??= date;
    if (fields.published_date && fields.modified_date) break;
  }
  return fields;
}

const pad2 = (n) => String(n).padStart(2, "0");
const MONTH_NAMES = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const MONTH_TOKEN = `(?:${MONTH_NAMES.join("|")})[a-z]*`;
const NAMED_MONTH = new RegExp(`(?<![a-z])${MONTH_TOKEN}`, "i");
const NAMED_MONTH_GROUP = `(?<month>${MONTH_TOKEN})`;
const NAMED_DATE_SEPARATOR = "[\\s.,/-]";
const NAMED_DATES = [
  new RegExp(`\\b(?<year>\\d{4})${NAMED_DATE_SEPARATOR}*${NAMED_MONTH_GROUP}${NAMED_DATE_SEPARATOR}*(?<day>\\d{1,2})\\b`, "i"),
  new RegExp(`\\b(?<day>\\d{1,2})${NAMED_DATE_SEPARATOR}*${NAMED_MONTH_GROUP}${NAMED_DATE_SEPARATOR}*(?<year>\\d{4}|\\d{2})\\b(?!:)`, "i"),
  new RegExp(`\\b${NAMED_MONTH_GROUP}${NAMED_DATE_SEPARATOR}*(?<day>\\d{1,2})${NAMED_DATE_SEPARATOR}+`
    + "(?:(?<time>\\d{1,2}:\\d{2}(?::\\d{2})?)\\s+)?(?<year>\\d{4}|\\d{2})\\b(?!:)", "i"),
];
const NAMED_DATE_PREFIX = /^(?:(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*[,.\s]*)?$/i;
const CLOCK_WITHOUT_ZONE = /^\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/;

/** Normalize the date shapes that appear in the wild to `YYYY-MM-DD`. */
function toDay(raw) {
  if (!raw) return null;
  const s = String(raw).trim();
  // arXiv and Chinese CMSes write `2023/05/17`; a single-digit month/day
  // (`2026-3-5`) is common too and Date.parse is not portable about it.
  const direct = /(?<year>\d{4})\s*年\s*(?<month>\d{1,2})\s*月\s*(?<day>\d{1,2})(?!\d)/.exec(s)
    || /^(?<year>\d{4})\s*(?<sep>[-\/])\s*(?<month>\d{1,2})\s*\k<sep>\s*(?<day>\d{1,2})(?!\d)/.exec(s);
  const parts = direct || /^(?<year>\d{4})[\s.,\/-]+(?<month>\d{1,2})[\s.,\/-]+(?<day>\d{1,2})(?!\d)/.exec(s)
    || /^(?<month>\d{1,2})[\s.,\/-]+(?<day>\d{1,2})[\s.,\/-]+(?<year>\d{4})(?!\d)/.exec(s);
  if (parts) {
    const { year, month, day } = parts.groups;
    const date = `${year}-${pad2(month)}-${pad2(day)}`;
    if (!isCalendarDate(date)) return null;
    if (direct || parts[0] === s) return date;
  }
  if (/^\d{10}$/.test(s)) return isoDay(Number(s) * 1000);
  if (/^\d{13}$/.test(s)) return isoDay(Number(s));
  // `Date.parse` accepts bare counters ("0" → 2000-01-01). A real date string
  // carries a four-digit year or a month name; anything else is a stray number.
  if (!/\d{4}|[A-Za-z]{3}/.test(s)) return null;
  const namedDate = NAMED_DATES.map((pattern) => pattern.exec(s)).find(Boolean);
  if (namedDate) {
    if (!NAMED_DATE_PREFIX.test(s.slice(0, namedDate.index).trim())) return null;
    const { day, month, year, time } = namedDate.groups;
    let fullYear = Number(year);
    if (year.length === 2) fullYear += fullYear < 50 ? 2000 : 1900;
    const monthName = month.slice(0, 3).toLowerCase();
    const date = `${String(fullYear).padStart(4, "0")}-${pad2(MONTH_NAMES.indexOf(monthName) + 1)}-${pad2(day)}`;
    if (!isCalendarDate(date)) return null;
    const suffix = s.slice(namedDate.index + namedDate[0].length).trim();
    const clock = [time, suffix].filter(Boolean).join(" ");
    if (!clock) return date;
    // Date.parse treats years below 100 as abbreviations in named timestamps.
    if (fullYear < 100) return null;
    const zone = CLOCK_WITHOUT_ZONE.test(clock) ? " GMT" : "";
    const timestamp = Date.parse(`${day} ${monthName} ${fullYear} ${clock}${zone}`);
    return Number.isFinite(timestamp) ? isoDay(timestamp) : null;
  }
  // Do not pass unrecognized named dates to Date.parse, which can roll them over.
  if (NAMED_MONTH.test(s)) return null;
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
    timeout: flags.readerTimeout,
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
  const parts = parsed?.result?.content;
  const text = Array.isArray(parts) ? parts[0]?.text : null;
  return typeof text === "string" ? text : null;
}

const EXA_FETCH_ERROR_RE = /^(?:error fetching url|no content found)|\bCRAWL_(?:NOT_FOUND|TIMEOUT|LIVECRAWL_TIMEOUT|FAILED)\b/i;

export function jinaUpstreamError(body) {
  const boundary = body.search(/^Markdown Content:[ \t]*\r?$/im);
  const header = body.slice(0, boundary < 0 ? 600 : boundary);
  return header.match(/^Warning:\s*(Target URL returned error\s+[45]\d\d\b[^\r\n]*)/im)?.[1] || "";
}

function extractReaderDate(text) {
  const head = String(text || "").slice(0, 600);
  const m = /(?:^|\n|\s)Published(?:\s+Time)?:\s*([^\n]+)/i.exec(head);
  const day = m ? toDay(m[1]) : null;
  return day ? { date: day, date_kind: "published", published_date: day } : { date: null, date_kind: null };
}

async function exaFetch(url, flags) {
  // Read enough to recognize a usable response before applying the output cap.
  const maxCharacters = Math.max(flags.maxChars, 100);
  const text = await mcpFetchText("https://mcp.exa.ai/mcp?tools=web_fetch_exa", "web_fetch_exa",
    { urls: [url], maxCharacters }, flags);
  if (!text || text.length < 100 || EXA_FETCH_ERROR_RE.test(text.trim())) return null;
  // The reader prefixes "# Title\nURL: <url>" — keep it, it is useful context.
  // A response at the requested ceiling may already have been cut upstream.
  return { via: "exa-mcp", content: text, truncated: text.length >= flags.maxChars, ...extractReaderDate(text) };
}

async function parallelFetch(url, flags) {
  const text = await mcpFetchText("https://search.parallel.ai/mcp", "web_fetch",
    { urls: [url], objective: "extract the readable content of this page" }, flags);
  if (!text) return null;
  let inner;
  try { inner = JSON.parse(text); } catch { return null; }
  const hit = Array.isArray(inner?.results) ? inner.results[0] : null;
  if (!Array.isArray(hit?.excerpts) || !hit.excerpts.every((excerpt) => typeof excerpt === "string")) return null;
  const content = hit.excerpts.join("\n\n").trim();
  if (content.length < 100) return null;
  const title = typeof hit.title === "string" && hit.title ? `# ${hit.title}\n\n` : "";
  return { via: "parallel-mcp", content: title + content };
}

function recordReaderKeyOutcome(outcome) {
  updateCooldowns((state) => {
    const pool = new KeyPool({ state: state.__keys });
    pool.applyOutcome(outcome);
    if (!pool.dirty) return false;
    if (Object.keys(pool.state).length) state.__keys = pool.state;
    else delete state.__keys;
    return true;
  });
}

async function firecrawlFetch(url, flags) {
  const keys = resolveKeys("firecrawl", "FIRECRAWL_API_KEY");
  if (!keys.length) return null;
  const pool = new KeyPool({ state: loadCooldowns().__keys });
  for (const key of keys) {
    if (pool.isCooling(key)) continue;
    const id = keyId(key);
    const started = Date.now();
    let kind, message, resetMs;
    try {
      const { status, body, retryAfterMs } = await fetchText("https://api.firecrawl.dev/v1/scrape", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
        body: JSON.stringify({ url, formats: ["markdown"] }),
        timeout: flags.timeout,
      });
      let res;
      try { res = JSON.parse(body); } catch { /* classify an HTTP error even when its body is not JSON */ }
      const content = res?.data?.markdown;
      if (status === 200 && res?.success !== false && typeof content === "string" && content.length > 100) {
        recordReaderKeyOutcome({ id, at: started });
        return { ok: true, via: "firecrawl", url, chars: content.length,
          truncated: content.length > flags.maxChars, content: truncateText(content, flags.maxChars) };
      }
      message = `HTTP ${status}: ${res?.error || body || "empty extraction"}`;
      kind = classifyFailure(message, status);
      resetMs = retryAfterMs;
    } catch (error) {
      message = String(error?.message ?? error);
      kind = classifyFailure(error);
    }
    if (kind !== FAILURE_KIND.AUTH && kind !== FAILURE_KIND.RATE_LIMIT) break;
    // Providers sometimes echo the supplied token. Never put it into the ledger.
    for (const secret of [...keys].sort((a, b) => b.length - a.length)) {
      message = message.replaceAll(secret, "[REDACTED]");
    }
    recordReaderKeyOutcome({ id, at: Date.now(), kind, resetMs, reason: oneLine(redactSecrets(message)) });
  }
  return null;
}

export async function fetchReadable(url, opts = {}) {
  const { timeout, defaultTimeout = DEFAULT_TIMEOUT } = opts;
  const flags = {
    maxChars: 20000, ...opts,
    timeout: timeout ?? defaultTimeout,
    readerTimeout: timeout ?? Math.max(defaultTimeout, 20000),
  };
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
    const { status, body, finalUrl } = await fetchText(url, { timeout: flags.timeout });
    if (flags.allowFinalUrl && !flags.allowFinalUrl(finalUrl)) {
      return { ok: false, url, error: "page destination is outside the requested site filters" };
    }
    if (status === 200 && /<\w+[\s\S]*>/.test(body)) {
      const md = htmlToMarkdown(body);
      if (isSoft404(body, md)) {
        return { ok: false, url, error: "page not found (soft 404, HTTP 200)" };
      }
      if (md.length > 200) {
        return { ok: true, via: "direct", url, final_url: finalUrl, chars: md.length,
          truncated: md.length > flags.maxChars, content: truncateText(md, flags.maxChars),
          ...extractPageDate(body, { url, finalUrl }) };
      }
    }
  } catch (e) {
    // A definitively binary body will not become readable by trying another
    // reader: fail the fetch now instead of burning the fallback chain.
    if (e?.code === "EINVALIDREDIRECT" || (e?.code === "EBINARYBODY" && e.binaryKind === "hard")) {
      return { ok: false, url, error: e.message };
    }
    /* direct fetch failed (blocked/timeout/empty) → reader fallback */
  }
  if (flags.allowFinalUrl) {
    // Reader output does not establish which URL the provider ultimately read.
    return { ok: false, url, error: "direct page read failed; fallback reader destination cannot be verified for the requested site filters" };
  }

  // 1b) Keyless MCP readers — cleaner than the jina reader, no key required.
  for (const reader of [exaFetch, parallelFetch]) {
    try {
      const got = await reader(url, flags);
      if (got) return {
        ok: true, via: got.via, url, chars: got.content.length,
        truncated: got.truncated ?? got.content.length > flags.maxChars,
        content: truncateText(got.content, flags.maxChars),
        ...pageDateFields(got),
      };
    } catch { /* try the next reader */ }
  }

  // 2) Firecrawl scrape (when FIRECRAWL_API_KEY is set) — higher quality
  //    extraction than the reader fallback, uses the key's quota.
  const firecrawl = await firecrawlFetch(url, flags);
  if (firecrawl) return firecrawl;

  // 3) r.jina.ai reader fallback (free, no key; rate-limited).
  try {
    const { status, body } = await fetchText(`https://r.jina.ai/${url}`, {
      headers: { accept: "text/plain" }, timeout: flags.timeout,
    });
    if (status === 200 && body) {
      // Jina can report an upstream HTTP error in an otherwise successful response.
      const error = jinaUpstreamError(body);
      if (error) return { ok: false, url, error };
      if (body.trim().length > 100) {
        return {
          ok: true, via: "r.jina.ai", url, chars: body.length,
          truncated: body.length > flags.maxChars,
          content: truncateText(body, flags.maxChars),
          ...pageDateFields(extractReaderDate(body)),
        };
      }
    }
    return { ok: false, url, error: `direct + firecrawl extraction failed; reader fallback HTTP ${status} — the target site may have rejected the reader too (note: fetch targets HTML pages — read JSON/text endpoints directly)` };
  } catch (e) {
    // Both paths failed — report structured failure instead of crashing.
    return { ok: false, url, error: `direct extraction failed; reader fallback: ${e.message} (note: fetch targets HTML pages — read JSON/text endpoints directly)` };
  }
}

