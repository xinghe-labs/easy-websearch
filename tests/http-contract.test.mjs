/** Local transport/adapter regressions. Run: node tests/http-contract.test.mjs [python] */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { classifyFailure, parseResetDelay, FAILURE_KIND } from "../scripts/cooldown.mjs";
import { decodeEntities, fetchText, fetchTextReal, httpBodyError, retryFetch, setFetchStub, stripTags, withRequestDeadline, withTimeoutLimit } from "../scripts/http.mjs";
import { fetchText as fetchPageText } from "../scripts/page.mjs";
import { engineCrossref, engineDegoog, engineGithub, engineParallelMcp, enginePubMed, engineSearxng } from "../scripts/engines/api.mjs";
import { engineSo360 } from "../scripts/engines/scrape.mjs";

const run = promisify(execFile);
const python = process.argv[2];
const hit = { title: "Local result", url: "https://fixture.example/result", snippet: "fixture", content: "fixture" };
const sockets = new Set();
const activeRequests = new Map();
const deadlineTargets = new Set();
const savedEnv = { ...process.env };
let assertions = 0;
function check(actual, expected, message) {
  assert.deepEqual(actual, expected, message);
  assertions++;
}
function reply(response, status, value, headers = {}) {
  const body = typeof value === "string" ? value : JSON.stringify(value);
  response.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(body), connection: "close", ...headers });
  response.end(body);
}
function later(socket, fn, delay) {
  const timer = setTimeout(fn, delay);
  socket.once("close", () => clearTimeout(timer));
}

function trackRequest(id, socket) {
  if (!activeRequests.has(id)) activeRequests.set(id, new Set());
  activeRequests.get(id).add(socket);
  socket.once("close", () => activeRequests.get(id).delete(socket));
}

const fixture = createServer((request, response) => {
  const url = new URL(request.url, "http://127.0.0.1");
  const mode = url.pathname.split("/")[1];
  const id = request.headers["x-contract-id"];
  if (id) trackRequest(id, request.socket);
  let data = "";
  request.setEncoding("utf8").on("data", (part) => { data += part; });
  request.on("end", () => {
    if (mode === "header-stream" || mode === "header-idle") {
      request.socket.write("HTTP/1.1 200 OK\r\nX-Drip: ");
      if (mode === "header-idle") later(request.socket, () => request.socket.end("done\r\nContent-Length: 2\r\n\r\n{}"), 1400);
      else {
        let count = 0;
        const timer = setInterval(() => {
          request.socket.write("x");
          if (++count === 20) {
            clearInterval(timer);
            request.socket.end("\r\nContent-Length: 2\r\n\r\n{}");
          }
        }, 75);
        request.socket.once("close", () => clearInterval(timer));
      }
      return;
    }
    if (["body-stream", "body-idle", "error-stream"].includes(mode)) {
      response.writeHead(mode === "error-stream" ? 429 : 200,
        { "content-type": "application/json", "content-length": 60, connection: "close" });
      response.write("abc");
      if (mode === "body-idle") later(request.socket, () => response.end("x".repeat(57)), 1400);
      else {
        let count = 1;
        const timer = setInterval(() => {
          response.write("abc");
          if (++count === 20) { clearInterval(timer); response.end(); }
        }, 75);
        request.socket.once("close", () => clearInterval(timer));
      }
      return;
    }
    if (mode === "body-disconnect" || mode === "redirect-body-disconnect") {
      response.writeHead(mode === "body-disconnect" ? 200 : 302, {
        "content-type": "application/json", "content-length": 60, connection: "close",
        ...(mode === "redirect-body-disconnect" ? { location: "/slow-quick" } : {}),
      });
      response.write("abc");
      later(request.socket, () => request.socket.end(), 100);
      return;
    }
    if (mode === "redirect-disconnect") {
      reply(response, 302, "", { location: "/body-disconnect" });
      return;
    }
    if (mode === "redirect-malformed" || mode === "redirect-protocol") {
      reply(response, 302, "", { location: mode === "redirect-malformed" ? "http://[" : "file:///fixture" });
      return;
    }
    if (mode === "deadline-redirect") {
      later(request.socket, () => {
        response.writeHead(302, { location: "/deadline-target", "content-length": 60, connection: "close" });
        response.write("discarded");
      }, 575);
      return;
    }
    if (mode === "redirect-stalled-body") {
      response.writeHead(302, { location: "/quick", "content-length": 60, connection: "close" });
      response.write("discarded");
      return;
    }
    if (mode === "deadline-target") {
      deadlineTargets.add(id);
      return;
    }
    if (mode === "deadline-proxy-redirect") {
      later(request.socket, () => reply(response, 302, "", { location: `https://${id}.example/target` }), 575);
      return;
    }
    if (mode === "slow-quick") {
      later(request.socket, () => reply(response, 200, { results: [hit] }), 200);
      return;
    }
    if (mode === "redirect") {
      reply(response, 302, "", { location: "/quick", "set-cookie": "contract=kept; Path=/" });
      return;
    }
    if (mode === "echo") {
      reply(response, 200, { method: request.method, headers: request.headers, data, target: request.url });
      return;
    }
    if (mode === "429-short-delayed") {
      later(request.socket, () => reply(response, 429, { error: "fixture rate limit" }, { "retry-after": "1" }), 1200);
      return;
    }
    if (mode === "doi-missing") {
      reply(response, 404, { error: "fixture DOI missing" });
      return;
    }
    if (mode.startsWith("429-") || mode.startsWith("503-") || mode.startsWith("403-")) {
      const status = Number(mode.slice(0, 3));
      const headers = mode.endsWith("hint") ? { "retry-after": status === 503 ? "7" : "7200" }
        : mode.endsWith("date") ? { "retry-after": new Date(Date.now() + 7_200_000).toUTCString() }
        : mode.endsWith("reset") ? { "x-ratelimit-reset-requests": "2m" }
        : mode.endsWith("zero") ? { "retry-after": "0" } : {};
      reply(response, status, { error: "fixture rate limit" }, headers);
      return;
    }
    const values = {
      quick: { results: [hit] }, empty: { results: [] },
      error: { error: "fixture provider error" }, missing: {}, wrong: { results: {} },
      "invalid-items": { results: [null, {}] },
      "error-results": { results: [], error: { message: "fixture provider error" } },
      "pubmed-find": { esearchresult: { idlist: ["1"] } },
      "crossref-find": { message: { items: [{ title: ["Offline article"], DOI: "10.1000/fixture" }] } },
      malformed: "<html>upstream error</html>",
    };
    reply(response, 200, values[mode] ?? { error: "unexpected fixture route" });
  });
});
fixture.on("connect", (request, socket) => {
  const id = request.url.split(".")[0];
  trackRequest(id, socket);
  deadlineTargets.add(id);
  if (id.endsWith("-tunnel")) socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
  socket.once("end", () => socket.end());
  socket.resume();
});
fixture.on("connection", (socket) => {
  sockets.add(socket);
  socket.once("close", () => sockets.delete(socket));
});

async function closed(id) {
  for (let i = 0; i < 30 && activeRequests.get(id)?.size; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  check(activeRequests.has(id), true, `${id}: reached local server`);
  check(activeRequests.get(id).size, 0, `${id}: request socket closed`);
}

try {
  const now = Date.now();
  check(parseResetDelay({ "retry-after": "0" }, now), 0);
  check(parseResetDelay({ "x-ratelimit-reset": String(now + 120000) }, now), 120000);
  check(parseResetDelay({ "x-ratelimit-reset": String((now + 120000) / 1000) }, now), 120000);
  check(parseResetDelay({ "retry-after": new Date(now - 60000).toUTCString() }, now), 0);
  check(parseResetDelay({ "retry-after": "invalid" }, now), null);
  const serverFailure = new Error("quota authentication error");
  serverFailure.status = 503;
  check(classifyFailure(serverFailure), FAILURE_KIND.SERVER);
  const rateFailure = new Error("unauthorized credentials");
  rateFailure.status = 429;
  check(classifyFailure(rateFailure), FAILURE_KIND.RATE_LIMIT);
  fixture.listen(0, "127.0.0.1");
  await once(fixture, "listening");
  const base = `http://127.0.0.1:${fixture.address().port}`;
  for (const mode of ["body-stream", "body-idle", "header-stream", "header-idle", "error-stream"]) {
    const id = `node-timeout-${mode}`;
    const start = performance.now();
    await assert.rejects(withTimeoutLimit(300, () => fetchText(`${base}/${mode}`,
      { timeout: 3000, headers: { "x-contract-id": id } })), /timeout|timed out/);
    assertions++;
    assert.ok(performance.now() - start < 1000, `${mode}: whole attempt exceeded timeout`);
    assertions++;
    await closed(id);
  }
  process.env.HTTPS_PROXY = base;
  process.env.EASY_WEB_SEARCH_ALLOW_PRIVATE = "1";
  try {
    for (const [kind, transport] of [["engine", fetchText], ["page", fetchPageText]]) {
      const discarded = `node-${kind}-discarded-body`;
      const result = await transport(`${base}/redirect-stalled-body`,
        { timeout: 1000, headers: { "x-contract-id": discarded } });
      check(result.finalUrl, `${base}/quick`);
      await closed(discarded);
      for (const target of ["http", "connect", "tunnel"]) {
        const id = `node-${kind}-deadline-${target}`;
        const route = target === "http" ? "deadline-redirect" : "deadline-proxy-redirect";
        await assert.rejects(transport(`${base}/${route}`, { timeout: 1000, headers: { "x-contract-id": id } }), /^Error: timeout$/);
        check(deadlineTargets.has(id), true, `${id}: redirect reached the next hop`);
        await closed(id);
      }
    }
  } finally {
    if (Object.hasOwn(savedEnv, "HTTPS_PROXY")) process.env.HTTPS_PROXY = savedEnv.HTTPS_PROXY;
    else delete process.env.HTTPS_PROXY;
    if (Object.hasOwn(savedEnv, "EASY_WEB_SEARCH_ALLOW_PRIVATE")) {
      process.env.EASY_WEB_SEARCH_ALLOW_PRIVATE = savedEnv.EASY_WEB_SEARCH_ALLOW_PRIVATE;
    } else {
      delete process.env.EASY_WEB_SEARCH_ALLOW_PRIVATE;
    }
  }
  for (const mode of ["body-disconnect", "redirect-disconnect"]) {
    const id = `node-disconnect-${mode}`;
    const start = performance.now();
    await assert.rejects(fetchText(`${base}/${mode}`,
      { timeout: 1500, headers: { "x-contract-id": id } }), (error) => {
      check(classifyFailure(error), FAILURE_KIND.NETWORK, `${mode}: premature response close is a network error`);
      check(error.code, "ECONNRESET", `${mode}: stable network error code`);
      return true;
    });
    assertions++;
    assert.ok(performance.now() - start < 1000, `${mode}: waited for timeout after response closed`);
    assertions++;
    await closed(id);
  }
  const truncatedRedirectId = "node-truncated-redirect";
  const truncatedRedirect = await fetchText(`${base}/redirect-body-disconnect`,
    { headers: { "x-contract-id": truncatedRedirectId } });
  check(truncatedRedirect.finalUrl, `${base}/slow-quick`, "redirect ignores its discarded response body's premature close");
  check(JSON.parse(truncatedRedirect.body).results.length, 1, "redirect target response remains usable");
  await closed(truncatedRedirectId);
  const redirect = await fetchText(`${base}/redirect`, { headers: { "x-custom": "preserved" } });
  check(redirect.finalUrl, `${base}/quick`, "final URL follows redirects");
  check(JSON.parse(redirect.body).results.length, 1, "short request succeeds");
  await assert.rejects(fetchText(`${base}/redirect-malformed`), /Invalid HTTP redirect location/);
  await assert.rejects(fetchText(`${base}/redirect-protocol`), /Unsupported HTTP redirect protocol/);
  const engineFailures = await run(process.execPath, [
    fileURLToPath(new URL("../scripts/search.mjs", import.meta.url)),
    "local fixture", "--engine", "degoog,searxng", "--direct", "--no-cooldown", "--json",
  ], { env: { ...savedEnv, DEGOOG_URL: `${base}/quick`,
    SEARXNG_BASE_URL: `${base}/redirect-malformed` }, timeout: 10000 });
  const isolatedResult = JSON.parse(engineFailures.stdout);
  check(isolatedResult.results.length, 1, "a malformed redirect preserves another engine's result");
  check(isolatedResult.engines.find(engine => engine.name === "searxng").ok, false);
  const echoed = JSON.parse((await fetchText(`${base}/echo`, {
    method: "POST", headers: { "content-type": "application/json", authorization: "Bearer fixture", "x-custom": "preserved" },
    body: '{"fixture":true}',
  })).body);
  check(echoed.method, "POST");
  check(echoed.headers["content-type"], "application/json");
  check(echoed.headers.authorization, "Bearer fixture");
  check(echoed.headers["x-custom"], "preserved");
  check(echoed.headers.cookie, "contract=kept");
  check(echoed.data, '{"fixture":true}');
  for (const [mode, resetMs] of [["429-hint", 7200000], ["429-none", null], ["429-zero", 0], ["429-reset", 120000], ["503-hint", 7000]]) {
    const response = await fetchText(`${base}/${mode}`);
    check(response.retryAfterMs, resetMs, `${mode}: response hint`);
    const error = httpBodyError(response.status, response.body, response.retryAfterMs);
    check(error.status, response.status);
    check(error.resetMs ?? null, resetMs);
  }
  const ctx = { query: "fixture", n: 5, lang: "en", time: null, timeout: 2000 };
  for (const [name, engine] of [["degoog", engineDegoog], ["searxng", engineSearxng]]) {
    const envName = name === "degoog" ? "DEGOOG_URL" : "SEARXNG_BASE_URL";
    for (const mode of ["quick", "empty", "error", "error-results", "missing", "wrong", "invalid-items", "malformed"]) {
      process.env[envName] = `${base}/${mode}`;
      if (mode === "quick") check((await engine(ctx)).length, 1);
      else if (mode === "empty") check(await engine(ctx), []);
      else { await assert.rejects(engine(ctx), /invalid .*response|no results parsed/); assertions++; }
    }
    for (const [mode, resetMs] of [["429-hint", 7200000], ["429-none", null], ["429-reset", 120000]]) {
      process.env[envName] = `${base}/${mode}`;
      await assert.rejects(engine(ctx), (error) => {
        check(error.status, 429, `${name}: HTTP status retained`);
        check(error.resetMs ?? null, resetMs, `${name}: retry hint retained`);
        return true;
      });
    }
  }
  setFetchStub((_url, opts) => fetchTextReal(`${base}/429-hint`, opts));
  await assert.rejects(engineParallelMcp(ctx), (error) => {
    check(error.status, 429);
    check(error.resetMs, 7200000, "Parallel provider message retains hint");
    return true;
  });
  setFetchStub((_url, opts) => fetchTextReal(`${base}/403-hint`, opts));
  await assert.rejects(engineGithub(ctx), (error) => {
    check(error.status, 403);
    check(error.resetMs, 7200000, "GitHub provider message retains hint");
    return true;
  });
  for (const [mode, expectedCalls] of [["429-none", 2], ["503-none", 2], ["403-none", 2], ["429-hint", 1], ["503-hint", 1]]) {
    let calls = 0;
    setFetchStub((_url, opts) => {
      calls++;
      return fetchTextReal(`${base}/${mode}`, opts);
    });
    const response = await retryFetch("https://fixture.example/retry", {});
    check(calls, expectedCalls, `${mode}: hintless retryable status retries once`);
    check(response.status, Number(mode.slice(0, 3)), `${mode}: status returned`);
  }
  let postCalls = 0;
  setFetchStub((_url, opts) => {
    postCalls++;
    return fetchTextReal(`${base}/429-none`, opts);
  });
  const postResponse = await retryFetch("https://fixture.example/retry", { method: "POST", body: "{}" });
  check(postCalls, 1, "POST is not retried on a hintless 429");
  check(postResponse.status, 429, "POST 429 status returned");
  setFetchStub(null);
  let so360Calls = 0;
  setFetchStub((_url, opts) => {
    so360Calls++;
    return fetchTextReal(`${base}/429-none`, opts);
  });
  await assert.rejects(engineSo360({ ...ctx, timeout: 4000 }), (error) => {
    check(error.status, 429, "so360 keeps the final HTTP status");
    return true;
  });
  check(so360Calls, 4, "so360 retries each hintless variant once");
  setFetchStub(null);
  const aborted = await withRequestDeadline(9007199254740991, async (signal) => { await new Promise((resolve) => setTimeout(resolve, 30)); return signal.aborted; });
  check(aborted, false, "huge request deadline does not overflow");
  const doi = { ...ctx, query: "10.1000/fixture" };
  const cases = [
    [engineCrossref, ctx, ["/works"], []],
    [engineCrossref, doi, ["/works/10.1000%2Ffixture"], []],
    [enginePubMed, ctx, ["/entrez/eutils/esearch.fcgi"], []],
    [enginePubMed, ctx, ["/entrez/eutils/esearch.fcgi", "/entrez/eutils/esummary.fcgi"], ["pubmed-find"]],
  ];
  for (const [adapter, searchCtx, expectedPaths, leadingResponses] of cases) {
    for (const [mode, resetMs] of [["429-hint", 7200000], ["429-none", null], ["503-hint", 7000], ["503-date", 7200000]]) {
      const requests = [];
      const responseModes = [...leadingResponses, mode];
      setFetchStub((url, opts) => {
        requests.push(new URL(url).pathname);
        // Node retries a hintless 429 once for GET. Replay the terminal
        // response, then check the caller did not switch to the DOI fallback.
        const mode = responseModes.length > 1 ? responseModes.shift() : responseModes[0];
        return fetchTextReal(`${base}/${mode}`, opts);
      });
      await assert.rejects(adapter(searchCtx), (error) => {
        check(error.status, Number(mode.slice(0, 3)));
        if (mode.endsWith("date")) {
          check(error.resetMs > resetMs - 5000 && error.resetMs <= resetMs, true,
            `${adapter.name} retains its HTTP-date retry hint`);
        } else check(error.resetMs ?? null, resetMs, `${adapter.name} retains its provider retry hint`);
        return true;
      });
      // Both runtimes retry a hintless retryable status once for GET; the
      // caller must not fall through to the DOI fallback path.
      const expected = resetMs == null ? [...expectedPaths, expectedPaths[expectedPaths.length - 1]] : expectedPaths;
      check(requests, expected, `no further ${adapter.name} request after ${mode}${resetMs == null ? " beyond its single retry" : ""}`);
    }
  }
  const fallbackModes = ["doi-missing", "crossref-find"];
  setFetchStub((_url, opts) => fetchTextReal(`${base}/${fallbackModes.shift()}`, opts));
  check((await engineCrossref(doi))[0].title, "Offline article", "Crossref still falls back after 404");
  setFetchStub(null);
  process.env.HTTP_PROXY = process.env.HTTPS_PROXY = base;
  const proxyEcho = JSON.parse((await fetchText("http://contract-proxy.example/echo")).body);
  check(proxyEcho.target, "http://contract-proxy.example/echo", "HTTP proxy uses absolute request target");
  check(proxyEcho.headers.host, "contract-proxy.example");
  // HTML entity decoding must not throw on out-of-range numeric code points.
  check(decodeEntities("&#1114112;"), "&#1114112;", "out-of-range decimal entity left literal");
  check(decodeEntities("&#x110000;"), "&#x110000;", "out-of-range hex entity left literal");
  check(decodeEntities("&#99999999999999999999;"), "&#99999999999999999999;", "huge numeric entity left literal");
  check(stripTags("<b>&#1114112;</b>"), "&#1114112;", "stripTags survives an out-of-range entity");
  check(decodeEntities("&#65;"), "A");
  check(decodeEntities("&#x1F600;"), "\u{1F600}");
  check(decodeEntities("&amp;"), "&");
  check(decodeEntities("&#1114111;"), String.fromCodePoint(0x10FFFF), "maximum valid code point still decodes");
  if (python) {
    const result = await run(python, ["-B", fileURLToPath(new URL("./http-contract.fixture.py", import.meta.url)), base],
      { env: { ...savedEnv, PYTHONDONTWRITEBYTECODE: "1", PYTHONUTF8: "1" }, timeout: 20000 });
    const report = JSON.parse(result.stdout);
    check(report.ok, true, result.stderr);
    for (const id of report.closed_requests) await closed(id);
    console.log(`Python transport: ${report.assertions} assertions passed`);
  }
  console.log(`Node transport: ${assertions} assertions passed`);
} finally {
  setFetchStub(null);
  for (const key of ["DEGOOG_URL", "SEARXNG_BASE_URL", "HTTP_PROXY", "HTTPS_PROXY"]) {
    if (Object.hasOwn(savedEnv, key)) process.env[key] = savedEnv[key];
    else delete process.env[key];
  }
  for (const socket of sockets) socket.destroy();
  await new Promise((resolve) => fixture.close(resolve));
}
