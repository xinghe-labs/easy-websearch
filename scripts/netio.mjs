/**
 * netio — HTTP body decoding + SSRF protection. Zero npm deps, Node >= 18.
 *
 * Two independent failure classes this module closes:
 *
 * 1) Charset. `Buffer#toString("utf8")` silently mangles GBK/GB18030 pages —
 *    which is most of the Chinese web (Baidu, Sogou, 163, old gov sites).
 *    Mojibake then poisons snippets, dedup hashes and the agent's citations.
 *    We honour Content-Type charset, then <meta charset>, then sniff.
 *
 * 2) SSRF. `fetch`/`read_page` take a URL straight from a model or a page.
 *    Without a guard, `http://127.0.0.1:6379/`, `http://169.254.169.254/`
 *    (cloud metadata), `http://10.0.0.5/` or a DNS name that resolves to one
 *    of those turns the tool into an internal port scanner. The guard is on by
 *    default for user-supplied URLs and can be relaxed with
 *    EASY_WEB_SEARCH_ALLOW_PRIVATE=1 (or --allow-private) on trusted networks.
 */
import { lookup as dnsLookup } from "node:dns";
import net from "node:net";
import { stripLoneSurrogates } from "./safe-text.mjs";

// ───────────────────────────────────────────────────── charset ──

/** Extract the charset token from a Content-Type header. */
export function parseCharset(contentType) {
  const m = /charset\s*=\s*["']?([\w-]+)/i.exec(contentType || "");
  return m ? m[1].toLowerCase() : "";
}

/**
 * Sniff the charset from the first bytes of an HTML document:
 * <meta charset="gbk"> or <meta http-equiv=... content="text/html; charset=gb2312">.
 * Only the first 4 KB is scanned — that is where browsers look too.
 */
export function sniffHtmlCharset(buf) {
  const head = buf.subarray(0, 4096).toString("latin1");
  let m = /<meta[^>]+charset\s*=\s*["']?([\w-]+)/i.exec(head);
  if (m) return m[1].toLowerCase();
  m = /<meta[^>]+content\s*=\s*["'][^"']*charset\s*=\s*([\w-]+)/i.exec(head);
  if (m) return m[1].toLowerCase();
  return "";
}

// Browsers treat these as GBK supersets; Node's TextDecoder supports them.
const CHARSET_ALIASES = {
  gb2312: "gbk", "x-gbk": "gbk", gb_2312: "gbk", "gb2312-80": "gbk",
  "utf8": "utf-8", "unicode-1-1-utf-8": "utf-8",
  "iso-8859-1": "windows-1252", // WHATWG: latin1 maps to cp1252
  "us-ascii": "windows-1252", ascii: "windows-1252",
  "shift_jis": "shift_jis", sjis: "shift_jis", "x-sjis": "shift_jis",
  big5: "big5", "big5-hkscs": "big5",
  "euc-kr": "euc-kr", ks_c_5601: "euc-kr",
};

/**
 * Decode an HTTP body using (in order) the header charset, a <meta> charset,
 * then UTF-8. Unknown labels fall back to UTF-8 instead of throwing: a wrong
 * decoding is bad, a crash is worse.
 */
export function decodeBody(buf, contentType = "") {
  if (!buf || !buf.length) return "";
  const bytes = buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf ? buf.subarray(3) : buf;
  let label = parseCharset(contentType) || sniffHtmlCharset(bytes) || "utf-8";
  label = CHARSET_ALIASES[label] || label;
  let text;
  try {
    text = new TextDecoder(label, { fatal: false }).decode(bytes);
  } catch {
    // Node built without full ICU or an exotic label: UTF-8 is the least
    // surprising answer (and what the old code did unconditionally).
    text = bytes.toString("utf8");
  }
  return stripLoneSurrogates(text);
}

// ──────────────────────────────────────────────────────── SSRF ──

function ipv4ToInt(ip) {
  return ip.split(".").reduce((acc, p) => (acc << 8) + (parseInt(p, 10) & 0xff), 0) >>> 0;
}

function inV4(ip, base, bits) {
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (ipv4ToInt(ip) & mask) === (ipv4ToInt(base) & mask);
}

const V4_BLOCKED = [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4], ["255.255.255.255", 32],
];

/** Expand an IPv6 string to 8 hextets, or null if it is not IPv6. */
function expandV6(addr) {
  let s = addr.toLowerCase();
  const zone = s.indexOf("%");
  if (zone !== -1) s = s.slice(0, zone);
  // Embedded IPv4 tail (::ffff:1.2.3.4).
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (v4) {
    const n = ipv4ToInt(v4[1]);
    s = s.slice(0, -v4[1].length) + `${((n >>> 16) & 0xffff).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const [head, tail] = s.split("::");
  if (tail === undefined) {
    const parts = head.split(":");
    if (parts.length !== 8) return null;
    return parts.map((p) => parseInt(p, 16));
  }
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  if (h.length + t.length > 8) return null;
  const zeros = [0, 0, 0, 0, 0, 0, 0, 0].slice(0, 8 - h.length - t.length);
  const parts = [...h, ...zeros, ...t];
  if (parts.length !== 8) return null;
  return parts.map((p) => parseInt(p, 16));
}

function inV6(parts, baseParts, bits) {
  let remaining = bits;
  for (let i = 0; i < 8 && remaining > 0; i++) {
    const take = Math.min(16, remaining);
    const mask = take === 16 ? 0xffff : (0xffff << (16 - take)) & 0xffff;
    if ((parts[i] & mask) !== (baseParts[i] & mask)) return false;
    remaining -= take;
  }
  return true;
}

function v6ToV4(parts, offset) {
  return `${(parts[offset] >> 8) & 0xff}.${parts[offset] & 0xff}.` +
         `${(parts[offset + 1] >> 8) & 0xff}.${parts[offset + 1] & 0xff}`;
}

/**
 * Is this IP a public, routable unicast address? Anything loopback, private,
 * link-local, CGNAT, multicast, documentation, or an IPv4-mapped/NAT64/6to4
 * form of one is rejected.
 */
export function isPublicAddress(address) {
  if (!address) return false;
  const addr = address.replace(/^\[|\]$/g, "");
  if (net.isIPv4(addr)) {
    return !V4_BLOCKED.some(([base, bits]) => inV4(addr, base, bits));
  }
  const p = expandV6(addr);
  if (!p) return false;
  const zero = [0, 0, 0, 0, 0, 0, 0, 0];
  const loopback = [...zero]; loopback[7] = 1;
  if (inV6(p, zero, 128)) return false;                       // ::
  if (inV6(p, loopback, 128)) return false;                   // ::1
  // ::ffff:0:0/96 — IPv4-mapped.
  const mapped = [0, 0, 0, 0, 0, 0xffff, 0, 0];
  if (inV6(p, mapped, 96)) return isPublicAddress(v6ToV4(p, 6));
  // 64:ff9b::/96 — NAT64.
  const nat64 = [0x64, 0xff9b, 0, 0, 0, 0, 0, 0];
  if (inV6(p, nat64, 96)) return isPublicAddress(v6ToV4(p, 6));
  // 2002::/16 — 6to4 embeds the IPv4 address in bits 16..47.
  const sixtofour = [0x2002, 0, 0, 0, 0, 0, 0, 0];
  if (inV6(p, sixtofour, 16)) {
    const v4 = `${(p[1] >> 8) & 0xff}.${p[1] & 0xff}.${(p[2] >> 8) & 0xff}.${p[2] & 0xff}`;
    return isPublicAddress(v4);
  }
  if (inV6(p, [0xfc00, 0, 0, 0, 0, 0, 0, 0], 7)) return false;  // fc00::/7 ULA
  if (inV6(p, [0xfe80, 0, 0, 0, 0, 0, 0, 0], 10)) return false; // fe80::/10 link-local
  if (inV6(p, [0x2001, 0xdb8, 0, 0, 0, 0, 0, 0], 32)) return false; // 2001:db8::/32 doc
  if (inV6(p, [0xff00, 0, 0, 0, 0, 0, 0, 0], 8)) return false;  // ff00::/8 multicast
  if (inV6(p, [0x100, 0, 0, 0, 0, 0, 0, 0], 64)) return false;  // 100::/64 discard-only
  return true;
}

// Hostnames that never legitimately appear in a search result.
// Hosts that must be reached directly, never through the configured proxy.
// CN search endpoints get a captcha from datacenter proxy exits while the same
// request succeeds direct (observed 2026-11), and a localhost target obviously
// must not be tunnelled.
const DIRECT_HOSTS = [
  "baidu.com", "weixin.sogou.com", "sogou.com", "so.com", "360.cn",
  // CSDN's search API answers direct where a datacenter proxy exit gets an
  // empty page; python forced this per call, so node has to agree.
  "csdn.net",
  // Bilibili's search API answers 200 direct while the same request through a
  // proxy exit is answered -412 (observed 2026-12-31); direct is the only path
  // that works, and the engine never retries (see engineBilibili).
  "bilibili.com",
  "localhost", "127.0.0.1",
];

/**
 * True when `host` (a hostname) should bypass HTTPS_PROXY/HTTP_PROXY.
 * A LAN target is unreachable through a proxy: private literals, `.local`
 * names and bare hostnames (`searxng`, no dot) are resolved locally only, so
 * tunnelling them through a proxy fails with a name-resolution error that
 * looks like the self-hosted instance is down.
 */
export function shouldBypassProxy(host) {
  const h = String(host || "").toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!h) return false;
  if (h === "::1") return true;
  if (DIRECT_HOSTS.some((d) => h === d || h.endsWith("." + d))) return true;
  if (!h.includes(".") && !h.includes(":")) return true;
  if (h.endsWith(".local")) return true;
  return net.isIP(h) ? !isPublicAddress(h) : false;
}

const BLOCKED_HOSTNAMES = [
  "localhost", "localhost.localdomain", "metadata", "metadata.google.internal",
  "instance-data", "instance-data.ec2.internal", "metadata.azure.internal",
];

/** Is this hostname (or literal IP) unsafe to connect to? */
export function isPrivateHost(hostname) {
  const host = String(hostname || "").toLowerCase().replace(/\.$/, "");
  if (!host) return true;
  if (BLOCKED_HOSTNAMES.includes(host)) return true;
  if (host.endsWith(".localhost") || host.endsWith(".local") ||
      host.endsWith(".internal") || host.endsWith(".home.arpa") ||
      host.endsWith(".in-addr.arpa") || host.endsWith(".ip6.arpa")) return true;
  if (net.isIP(host)) return !isPublicAddress(host);
  return false;
}

export function privateNetworkAllowed() {
  return process.env.EASY_WEB_SEARCH_ALLOW_PRIVATE === "1";
}

/**
 * Throw when `urlStr` must not be fetched. Checks the scheme and literal host;
 * DNS-resolved addresses are checked at connect time by makeSafeLookup().
 */
export function assertPublicUrl(urlStr, { allowPrivate = privateNetworkAllowed() } = {}) {
  let u;
  try {
    u = new URL(urlStr);
  } catch {
    throw new Error(`invalid URL: ${urlStr}`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new Error(`disallowed URL scheme (want http/https): ${u.protocol}`);
  }
  if (allowPrivate) return;
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (isPrivateHost(host)) {
    throw new Error(`blocked private/internal address: ${host} (SSRF guard; set EASY_WEB_SEARCH_ALLOW_PRIVATE=1 to allow)`);
  }
  // URL keeps IPv4 in canonical form, but be explicit for IPv6 zone ids.
  if (net.isIP(host) && !isPublicAddress(host)) {
    throw new Error(`blocked non-public IP: ${host} (SSRF guard)`);
  }
}

/**
 * DNS lookup plugin for http.request: rejects any hostname whose answers
 * include a private address, so `evil.com → 127.0.0.1` cannot slip past the
 * literal-host check above. Passing `all: true` through is required by
 * Node's happy-eyeballs code path.
 */
export function makeSafeLookup() {
  return function safeLookup(hostname, options, callback) {
    const opts = typeof options === "object" && options ? options : {};
    dnsLookup(hostname, { ...opts, all: true }, (err, addresses) => {
      if (err) return callback(err);
      const list = Array.isArray(addresses) ? addresses : [{ address: addresses, family: opts.family || 4 }];
      const bad = list.find((a) => !isPublicAddress(a.address));
      if (bad) {
        const reason = `blocked DNS answer ${bad.address} for ${hostname} (SSRF guard; set EASY_WEB_SEARCH_ALLOW_PRIVATE=1 to allow)`;
        const e = new Error(reason);
        e.code = "ESSRFBLOCKED";
        return callback(e);
      }
      if (opts.all) return callback(null, list);
      return callback(null, list[0].address, list[0].family);
    });
  };
}
