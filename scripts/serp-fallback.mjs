/**
 * Generic SERP fallback: harvest plausible result anchors when an engine's
 * structural parser finds nothing.
 *
 * Every scraped engine (bing, baidu, so360, sogou, ddg…) parses one layout. When
 * that layout changes, the parser returns 0 and the engine reports "no results
 * parsed" — indistinguishable from a real outage, and it earns the engine a
 * 10-minute cooldown. A generic pass over the same HTML usually still recovers
 * the links, because the anchors themselves are the last thing to change.
 *
 * The cost is precision: a generic harvest also picks up navigation and the
 * engine's own chrome. Both are filtered here (host list + pure-nav titles), and
 * the caller's junk gate still runs on the result.
 */

/** Browser-chrome / ad links that show up on nearly every SERP. */
const CHROME_HOSTS = [
  "microsoft.com",
  "msn.com",
  "msn.cn",
  "google.com",
  "gstatic.com",
  "googleusercontent.com",
  "mozilla.org",
  "apple.com",
  "adobe.com",
];

/** Pure navigation labels: "下载 Edge" is not a search result. */
const NAV_TITLES =
  /^(登录|注册|首页|主页|更多|下载|试试|帮助|反馈|设置|关于我们|Edge|Chrome|Firefox|Safari|MSN)$/i;

const ASSET_RE = /\.(png|jpe?g|gif|svg|ico|css|js|woff2?|webp|mp4|pdf)(\?|$)/i;

function hostOf(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

function textOf(html) {
  return String(html ?? "")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/\s+/g, " ")
    .trim();
}

function hostIgnored(host, ignored) {
  return ignored.some((entry) => host === entry || host.endsWith(`.${entry}`));
}

/**
 * @param {string} html SERP HTML
 * @param {{ignoreHosts?: string[], max?: number, base?: string}} [opts] engine
 *   hosts to skip, and the origin used to absolutise relative hrefs (`/link?…`
 *   redirect wrappers, which some engines serve for every result)
 * @returns {{title: string, url: string, snippet: string}[]}
 */
function genericSerpHits(html, opts = {}) {
  const ignored = [...(opts.ignoreHosts ?? []), ...CHROME_HOSTS];
  const max = opts.max ?? 20;
  // Script/style bodies carry template anchors that are not on the page.
  const body = String(html ?? "")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ");
  const results = [];
  const seen = new Set();
  const anchor = /<a\b[^>]*href\s*=\s*"([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  let match;
  while ((match = anchor.exec(body)) !== null) {
    let href = match[1].replace(/&amp;/g, "&").trim();
    if (href.startsWith("//")) href = `https:${href}`;
    if (href.startsWith("/") && opts.base) href = `${opts.base.replace(/\/$/, "")}${href}`;
    if (!/^https?:\/\//i.test(href)) continue;
    if (ASSET_RE.test(href)) continue;
    const host = hostOf(href);
    if (!host || hostIgnored(host, ignored)) continue;
    const title = textOf(match[2]);
    if (title.length < 2 || NAV_TITLES.test(title)) continue;
    if (seen.has(href)) continue;
    seen.add(href);
    results.push({ title, url: href, snippet: "" });
    if (results.length >= max) break;
  }
  return results;
}

export { genericSerpHits, CHROME_HOSTS, NAV_TITLES };
