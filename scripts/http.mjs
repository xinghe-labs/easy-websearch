/**
 * HTTP transport: one place for proxies, cookies, retries, charset decoding and
 * HTML text helpers. Every engine module imports from here, so the proxy and
 * retry policy cannot drift between a scraper and an API engine.
 */
import http from "node:http";
import https from "node:https";
import{  decodeBody, shouldBypassProxy } from "./netio.mjs";
import{  redactSecrets, truncateText, oneLine } from "./safe-text.mjs";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
const DESCRIPTIVE_UA =
  "easy-websearch/1.10 (+https://github.com/xinghe-labs/easy-websearch)";
const DEFAULT_TIMEOUT = 8000;
const cookieJar = new Map();
function storeCookies(host, setCookies) {
  if (!setCookies) return;
  if (!cookieJar.has(host)) cookieJar.set(host, new Map());
  const jar = cookieJar.get(host);
  for (const sc of [].concat(setCookies)) {
    const pair = sc.split(";")[0];
    const eq = pair.indexOf("=");
    if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
  }
}
function cookieHeader(host) {
  const jar = cookieJar.get(host);
  if (!jar || !jar.size) return "";
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}
function proxyConnect(proxyUrl, host, port, timeout = DEFAULT_TIMEOUT) {
  return new Promise((resolve, reject) => {
    let pu;
    try { pu = new URL(proxyUrl); } catch { return reject(new Error(`invalid proxy URL: ${proxyUrl}`)); }
    const req = http.request({
      host: pu.hostname,
      port: parseInt(pu.port, 10) || 80,
      method: "CONNECT",
      path: `${host}:${port}`,
      headers: { host: `${host}:${port}` },
    });
    req.setTimeout(timeout, () => req.destroy(new Error("proxy connect timeout")));
    req.on("connect", (res, socket) => {
      // unref(): the tunnel must not keep the event loop alive after the
      // response is done. Without this, a completed search sits for up to a
      // minute waiting on idle proxy sockets before the CLI exits (results
      // are ready in ~2s, the process exits ~65s later).
      if (res.statusCode === 200) { socket.unref(); resolve(socket); }
      else { socket.destroy(); reject(new Error(`proxy CONNECT ${res.statusCode}`)); }
    });
    req.on("error", reject);
    req.end();
  });
}
let FORCE_DIRECT = false;
function setForceDirect(v = true) { FORCE_DIRECT = v; }
const shouldBypassProxyUrl = (url) => {
  try { return shouldBypassProxy(new URL(url).hostname); } catch { return false; }
};
// Fixture seam. Engine snapshots (tests/engines.test.mjs) replay a recorded
// response through the real engine instead of reimplementing its parsing,
// which is the only way a snapshot can prove the engine still understands
// the shape. Null in production, so the hot path is one null check.
let FETCH_STUB = null;
function setFetchStub(fn){ 
  FETCH_STUB = fn;
}
function fetchText(url, opts = {}, depth = 0){ 
  if (FETCH_STUB) return FETCH_STUB(url, opts, fetchTextReal);
  return fetchTextReal(url, opts, depth);
}
function fetchTextReal(url, { method = "GET", headers = {}, body, timeout = DEFAULT_TIMEOUT } = {}, depth = 0) {
  let u;
  try { u = new URL(url); } catch { return Promise.reject(new Error(`invalid URL: ${url}`)); }
  const isHttps = u.protocol === "https:";
  const proxy =
    process.env.HTTPS_PROXY || process.env.https_proxy ||
    process.env.HTTP_PROXY || process.env.http_proxy || "";
  const mod = isHttps ? https : http;
  return new Promise((resolve, reject) => {
    // Transport handles that must be torn down on timeout. A bare reject()
    // leaves them pending and the process alive — measured >30s hang when the
    // proxy accepts the TCP connection but never answers CONNECT.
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
    const outgoing = { ...headers };
    const jarCookie = cookieHeader(u.hostname);
    if (jarCookie && !outgoing.cookie) outgoing.cookie = jarCookie;
    const opts = {
      method,
      headers: {
        "user-agent": UA,
        "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
        "accept": "text/html,application/json;q=0.9,*/*;q=0.8",
        ...outgoing,
      },
    };
    if (proxy && isHttps && !FORCE_DIRECT && !shouldBypassProxyUrl(url)) {
      // Socket is tunneled; request must address the target via the socket.
      proxyConnect(proxy, u.hostname, u.port || 443, timeout).then((socket) => {
        if (settled) { socket.destroy(); return; } // timed out while connecting
        activeSocket = socket;
        const req = mod.request(
          { ...opts, socket, servername: u.hostname, host: u.hostname, port: u.port || 443, path: u.pathname + u.search },
          handler
        );
        activeReq = req;
        req.setTimeout(timeout, () => req.destroy(new Error("timeout")));
        req.on("error", (e) => finish(reject, e));
        if (body) req.write(body);
        req.end();
      }, (e) => finish(reject, e));
    } else if (proxy && !FORCE_DIRECT && !shouldBypassProxyUrl(url)) {
      // Plain http:// through an HTTP proxy uses absolute-form request-URI, not
      // a tunnel. Without this branch http targets silently bypassed the proxy,
      // so the same install reached the network two different ways.
      let pu;
      try { pu = new URL(proxy); } catch { pu = null; }
      if (!pu) { finish(reject, new Error(`invalid proxy URL: ${proxy}`)); return; }
      const req = http.request(
        {
          ...opts,
          host: pu.hostname,
          port: parseInt(pu.port, 10) || 80,
          path: url,
          headers: { ...opts.headers, host: u.host },
        },
        handler
      );
      activeReq = req;
      req.setTimeout(timeout, () => req.destroy(new Error("timeout")));
      req.on("error", (e) => finish(reject, e));
      if (body) req.write(body);
      req.end();
    } else {
      const req = mod.request(url, opts, handler);
      activeReq = req;
      req.setTimeout(timeout, () => req.destroy(new Error("timeout")));
      req.on("error", (e) => finish(reject, e));
      if (body) req.write(body);
      req.end();
    }
    function handler(res) {
      storeCookies(u.hostname, res.headers["set-cookie"]);
      // Follow up to 3 redirects — Bing (and others) 302-redirect on direct
      // (non-proxied) connections, e.g. to regional hosts.
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && depth < 3) {
        res.resume();
        const next = new URL(res.headers.location, url).toString();
        fetchText(next, { method, headers, body, timeout }, depth + 1).then(
          (v) => finish(resolve, v),
          (e) => finish(reject, e)
        );
        return;
      }
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => finish(resolve, {
        status: res.statusCode,
        // Honour Content-Type/<meta> charset: Buffer#toString("utf8") turns
        // GBK/GB18030 pages (most of the Chinese web) into mojibake, which then
        // poisons snippets, dedupe keys and citations.
        body: decodeBody(Buffer.concat(chunks), res.headers["content-type"]),
        contentType: res.headers["content-type"] || "",
        // Retry-After / x-ratelimit-reset-* — carried so a 429 benches the
        // engine for as long as the server asked, not a guessed 2 minutes.
        retryAfterMs: parseRetryAfter(res.headers),
        finalUrl: url,
      }));
    }
  });
}
function httpStatusError(status, retryAfterMs = null) {
  const err = new Error(`HTTP ${status}`);
  err.status = status;
  if (retryAfterMs != null) err.resetMs = retryAfterMs;
  return err;
}
function httpBodyError(status, body, retryAfterMs = null) {
  const err = httpStatusError(status, retryAfterMs);
  let detail = null;
  try {
    const parsed = typeof body === "string" ? JSON.parse(body) : body;
    const raw = parsed && (parsed.error || parsed.message || parsed.detail || parsed.msg);
    detail = typeof raw === "string" ? raw : raw && (raw.message || raw.detail || raw.msg || null);
  } catch { detail = null; }
  if (detail) err.message = `HTTP ${status}: ${truncateText(oneLine(String(detail), 200), 200)}`;
  return err;
}
function parseRetryAfter(headers) {
  const raw = headers && (headers["retry-after"] || headers["Retry-After"]);
  if (raw == null) return null;
  const secs = parseFloat(String(raw).trim());
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const at = Date.parse(String(raw));
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : null;
}
const RETRYABLE = new Set(["timeout", "ECONNRESET", "ECONNREFUSED", "ENOTFOUND"]);
function isRetryable(err) {
  if (err.message === "timeout") return true;
  if (/HTTP [45]\d\d/.test(err.message)) return true;
  for (const code of RETRYABLE) if (err.message.includes(code)) return true;
  return false;
}
async function retryFetch(url, opts = {}, depth = 0) {
  try {
    return await fetchText(url, opts, depth);
  } catch (err) {
    if (!isRetryable(err) || opts.method === "POST" || depth >= 1) throw err;
    await new Promise((r) => setTimeout(r, 500));
    return retryFetch(url, opts, depth + 1);
  }
}
function parseJson(body) {
  try {
    return JSON.parse(body);
  } catch (e) {
    throw new Error(`invalid JSON response: ${e.message}`);
  }
}
const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ensp: " ", emsp: " ", thinsp: " ", zwnj: "", zwj: "", middot: "·", mdash: "—", ndash: "–", hellip: "…", ldquo: "“", rdquo: "”", lsquo: "‘", rsquo: "’", copy: "©", "#39": "'", "#x27": "'" };
function decodeEntities(s) {
  return s.replace(/&(#x?[0-9a-fA-F]+|[a-z]+);/g, (m, e) => {
    if (ENTITIES[e]) return ENTITIES[e];
    if (e[0] === "#") {
      const num = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(num) ? String.fromCodePoint(num) : m;
    }
    return m;
  });
}
const stripTags = (s) =>
  decodeEntities(String(s || "").replace(/<!--[\s\S]*?-->/g, "").replace(/<[^>]*>/g, ""))
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/\s+/g, " ")
    .trim();
export {
  UA, DESCRIPTIVE_UA, DEFAULT_TIMEOUT, storeCookies, cookieHeader, proxyConnect,
  setForceDirect, shouldBypassProxyUrl, httpStatusError, httpBodyError,
  parseRetryAfter, isRetryable, fetchText, fetchTextReal, retryFetch, parseJson, setFetchStub,
  decodeEntities, stripTags,
};
