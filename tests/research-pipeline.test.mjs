import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeUrl } from "../scripts/fuse.mjs";

const tempRoot = realpathSync(tmpdir());
const tempDir = mkdtempSync(join(tempRoot, "ews-research-test-"));
const script = (url) => fileURLToPath(new URL(url, import.meta.url));
const node = [process.execPath, script("../scripts/research.mjs")];
const mcp = [process.execPath, script("../server.mjs")];
const python = process.argv[2] && [process.argv[2], "-B", script("../scripts/research.py")];
const fakeToken = "sk-offlinefixture1234567890";
const namedFixtureKey = "offline-research-named-key";

const article = (content, published = "2024-06-15") => `<html><head>
  <meta property="article:published_time" content="${published}">
  <meta property="article:modified_time" content="2026-01-12">
  </head><body><article><h1>Annual operating report</h1>${content}</article></body></html>`;
const report = article(`<p>${"Ordinary report boilerplate. ".repeat(65)}</p>
  <p>${"ALPHA figures for the operating budget differ by region. ".repeat(12)}</p>
  <p>${"ZEBRA fiscal projection includes the capital expansion program. ".repeat(12)}</p>
  <p>${"Appendix boilerplate. ".repeat(50)}</p>`);
const wideReport = article(`<p>${"Background and general reference. ".repeat(700)}</p>
  <p>OMEGA deep cap schedule is in this paragraph.</p><p>${"Appendix. ".repeat(66)}</p>`);
const campaignReports = {
  annual: { title: "Annual audited statements", date: "2026-01-01", marker: "ANNUAL ONLY" },
  interim: { title: "Interim cash forecast", date: "2026-03-01", marker: "INTERIM ONLY" },
};
const filingsQuery = /^filings (redirected|direct)$/;
const conclusion = "ZEBRA FUNDING: final amount is 428 units.";
const lastParagraphAnswer = "OMEGA FUNDING: approved amount is 428 units.";
const centralEvidence = "CENTRAL EVIDENCE: approved amount is 428.";
const unicodeText = Array.from({ length: 12 }, (_, i) =>
  `<p>Background ${i}: ${"\u{20000}".repeat(900)}</p>`).join("") + `<p>${conclusion}</p>`;
const reportBodies = new Map([
  ["page/wide", wideReport],
  ["page/long-edges", `<article><p>${"Routine introductory notes. ".repeat(45)}</p>
    <p>${centralEvidence}</p><p>${"Standard repetitive appendix. ".repeat(45)}</p></article>`],
  ["page/last-para", `<article><p>${"Routine introductory material with technical descriptions. ".repeat(18)}</p>
    <p>${"Routine operational background covers standard accounting topics. ".repeat(18)}</p>
    <p>${lastParagraphAnswer} ${"Appendix boilerplate describes the administrative review. ".repeat(16)}</p></article>`],
  ["page/unicode", article(unicodeText)],
  ["page/unicode-capped", article(unicodeText + `<p>${"Appendix. ".repeat(1250)}</p>`)],
  ["page/soft-404", `<html><head><title>404 - Page Not Found | Fixture</title></head>
    <body><main><p>The requested document is no longer available. ${"Try the catalogue or contact the support desk. ".repeat(8)}</p></main></body></html>`],
  ["page/soft-404-zh", `<main><h1>404：页面不存在</h1>
    <p>${"您所查找的页面不存在。请返回首页或使用站内搜索。".repeat(12)}</p></main>`],
  ["page/404-guide", `<main><h1>404 - Page Not Found</h1>
    <p>${"Inspect the HTTP status code and review request routing to diagnose a missing resource. ".repeat(8)}</p></main>`],
]);
const searchDocs = new Map([
  ["deep report", ["wide"]],
  ["middle evidence", ["long-edges"]],
  ["last paragraph", ["last-para"]],
  ["unicode report", ["unicode"]],
  ["capped unicode report", ["unicode-capped"]],
  ["budget report", ["new-one", "report", "new-two"]],
  ["missing pages site:127.0.0.1", ["soft-404", "soft-404-zh", "404-guide"]],
  ["slow page site:127.0.0.1", ["slow"]],
]);
const exportPaper = "http://export.arxiv.org/html/1706.03762v1";
const currentPaper = "http://arxiv.org/abs/1706.03762v2";
const redirectHosts = ["alpha.test", "bravo.test", "charlie.test"];
const requestCounts = new Map();
const sockets = new Set();

function json(response, status, value) {
  response.writeHead(status, { "content-type": "application/json", connection: "close" });
  response.end(JSON.stringify(value));
}

function aliasHits(lane, query) {
  const alias = /^redirect alias ([1-6])$/.exec(query);
  if (alias) {
    const host = redirectHosts[(Number(alias[1]) - 1) % redirectHosts.length];
    return [{ title: `Report alias ${alias[1]}`, url: `http://${host}/alias/${alias[1]}?fixture=${lane}` }];
  }
  const page = query.startsWith("alias export") ? exportPaper :
    query.startsWith("alias current") ? currentPaper : undefined;
  if (!page) return null;
  const tracking = query.includes("tracking") ? "&utm_source=fixture#abstract" : "";
  const redirect = query.includes("redirected") ? "&redirect=1" : "";
  return [{ title: "Scholarly article", url: `${page}?fixture=${lane}${redirect}${tracking}` }];
}

function filingHit(lane, edition, kind) {
  const route = kind === "redirected" ? "filing-alias" : "filing";
  return { title: campaignReports[edition].title, url: `${base(lane)}/page/${route}?ref=${edition}` };
}

const fixture = createServer(async (request, response) => {
  const url = new URL(request.url, "http://127.0.0.1");
  if (request.method === "GET" && redirectHosts.includes(url.hostname)) {
    const lane = url.searchParams.get("fixture");
    response.writeHead(302, { location: `${base(lane)}/page/report`, connection: "close" });
    response.end();
    return;
  }
  if (request.method === "GET" && ["arxiv.org", "export.arxiv.org"].includes(url.hostname)) {
    // The local fixture serves both pages as a proxy without querying arXiv.
    const key = `/${url.searchParams.get("fixture")}/${url.hostname}`;
    requestCounts.set(key, (requestCounts.get(key) ?? 0) + 1);
    if (url.searchParams.has("redirect")) {
      const target = url.hostname === "arxiv.org" ? exportPaper : currentPaper;
      response.writeHead(302, { location: `${target}?fixture=${url.searchParams.get("fixture")}`, connection: "close" });
      response.end();
      return;
    }
    const marker = url.hostname === "arxiv.org" ? "CURRENT V2" : "EXPORT V1";
    response.writeHead(200, { "content-type": "text/html; charset=utf-8", connection: "close" });
    response.end(article(`<p>${`${marker} is the text of this specific paper version. `.repeat(15)}</p>`));
    return;
  }
  requestCounts.set(url.pathname, (requestCounts.get(url.pathname) ?? 0) + 1);
  const [, lane, ...parts] = url.pathname.split("/");
  const route = parts.join("/");
  if (route === "api/search") {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const query = JSON.parse(Buffer.concat(chunks).toString("utf8")).query;
    if (query === "stalled request") {
      response.writeHead(200, { "content-type": "application/json" });
      response.write('{"results":[');
      return;
    }
    if (query === "campaign annual" || query === "campaign reports") {
      const editions = query === "campaign annual" ? ["annual"] : ["annual", "interim"];
      json(response, 200, { results: editions.map((edition) => ({
        title: campaignReports[edition].title, url: `${base(lane)}/page/campaign?campaign=${edition}`,
      })) });
      return;
    }
    const filing = filingsQuery.exec(query);
    if (filing) {
      json(response, 200, { results: [filingHit(lane, "annual", filing[1])] });
      return;
    }
    if (["normal port", "leading zero port", "dot path"].includes(query)) {
      const port = (query === "leading zero port" ? "000" : "") + fixture.address().port;
      const path = query === "dot path" ? "page/extra/../request-key" : "page/request-key";
      json(response, 200, { results: [{ title: "Request target",
        url: `http://127.0.0.1:${port}/${lane}/${path}?ref=a%20b&ref=a+b` }] });
      return;
    }
    const docs = searchDocs.get(query) ?? ["report"];
    json(response, 200, { results: aliasHits(lane, query) ?? docs.map((doc) => ({
      title: `Operating figures ${doc}`, url: `${base(lane)}/page/${doc}`, snippet: "Annual report attachment.",
    })) });
  } else if (route === "keyed") {
    request.resume();
    if (request.headers.authorization !== `Bearer ${namedFixtureKey}`) {
      json(response, 401, { error: "The fixture did not receive the configured named key." });
    } else {
      json(response, 200, { results: [{ title: "ZAI fixture provider", url: "https://example.test/zai" }] });
    }
  } else if (route === "search") {
    const query = url.searchParams.get("q") || "";
    const failed = query === "outage";
    const filing = filingsQuery.exec(query);
    json(response, failed ? 503 : 200, failed ? { error: `Temporary provider outage ${fakeToken}` } :
      { results: filing ? [filingHit(lane, "interim", filing[1])] : aliasHits(lane, query) ?? [] });
  } else if (route.startsWith("page/")) {
    if (route === "page/slow") {
      const timer = setTimeout(() => {
        response.writeHead(200, { "content-type": "text/html; charset=utf-8", connection: "close" });
        response.end(report);
      }, 1750);
      response.once("close", () => clearTimeout(timer));
      return;
    }
    if (route === "page/filing-alias") {
      response.writeHead(302, { location: `${base(lane)}/page/filing${url.search}`, connection: "close" });
      response.end();
      return;
    }
    response.writeHead(200, { "content-type": "text/html; charset=utf-8", connection: "close" });
    if (route === "page/campaign" || route === "page/filing") {
      const edition = url.searchParams.get(route === "page/filing" ? "ref" : "campaign");
      const { date, marker } = campaignReports[edition];
      response.end(article(`<p>${marker}. ${"Background and methods for the report. ".repeat(15)}</p>`, date));
      return;
    }
    if (route === "page/request-key") {
      const pathKind = request.url.includes("/extra/../") ? "DOT PATH" : "NORMAL PATH";
      response.end(article(`<p>${pathKind} ${request.headers.host} ${request.url.split("?")[1]}.
        ${"The server recorded the request for the operating report. ".repeat(12)}</p>`));
      return;
    }
    response.end(reportBodies.get(route) ?? report);
  } else {
    json(response, 404, { error: "Unknown fixture endpoint" });
  }
});
fixture.on("connect", (_request, socket) => socket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n"));
fixture.on("connection", (socket) => {
  sockets.add(socket);
  socket.once("close", () => sockets.delete(socket));
});

function base(lane) {
  return `http://127.0.0.1:${fixture.address().port}/${lane}`;
}

function count(lane, route) {
  return requestCounts.get(`/${lane}/${route}`) ?? 0;
}

function run([command, ...prefix], args, lane, input, overrides = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...prefix, ...args], {
      env: {
        ...process.env, DEGOOG_URL: base(lane), DEGOOG_API_KEY: "", SEARXNG_BASE_URL: base(lane),
        ZAI_BASE_URL: `${base(lane)}/keyed`, ZAI_API_KEY: "", EASY_WEB_SEARCH_ZAI_KEYS: namedFixtureKey,
        XDG_CACHE_HOME: join(tempDir, lane), XDG_CONFIG_HOME: tempDir,
        EASY_WEB_SEARCH_NO_CACHE: "0", EASY_WEB_SEARCH_ALLOW_PRIVATE: "1", PYTHONDONTWRITEBYTECODE: "1",
        ...overrides,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => { child.kill(); reject(new Error(`Research fixture timed out for ${lane}`)); }, 15_000);
    child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
    child.on("error", error => { clearTimeout(timer); reject(error); });
    child.on("close", code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

async function cli(client, lane, question, queries, engine, extra = []) {
  const result = await run(client, [question, "--queries", queries, "--engine", engine, "--direct", "--json", ...extra], lane);
  assert.equal(result.code, 0, result.stderr);
  return JSON.parse(result.stdout);
}

async function rpc(lane, args, errorPattern) {
  const input = { jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "deep_research", arguments: { question: "annual report", queries: "annual report",
      engines: "degoog", direct: true, ...args } } };
  const runResult = await run(mcp, [], lane, `${JSON.stringify(input)}\n`);
  assert.equal(runResult.code, 0, runResult.stderr);
  const { result } = JSON.parse(runResult.stdout);
  if (errorPattern) {
    assert.equal(result.isError, true, runResult.stdout);
    assert.match(result.content[0].text, errorPattern);
    return;
  }
  assert.equal(result.isError, undefined, runResult.stdout);
  return JSON.parse(result.content[0].text);
}

function writeLegacyCache(lane) {
  const url = `${base(lane)}/page/report`;
  const missingUrl = `${base(lane)}/page/soft-404`;
  const cacheDir = join(tempDir, lane, "easy-websearch", "pages");
  mkdirSync(cacheDir, { recursive: true });
  const entries = [
    [`page:${normalizeUrl(url)}`, { url, ok: true, excerpt: "Old query-specific excerpt" }],
    [`page:v3:${url}`, { content: "Old partial body marked complete", truncated: false }],
    [`page:v4:${url}:complete`, { content: "Old capped reader response", truncated: false }],
    [`page:v5:${missingUrl}:complete`, { content: "The requested document is no longer available.",
      via: "direct", final_url: missingUrl, truncated: false }],
    [`page:v6:${url}:complete`, { content: "Page from the old request identity", truncated: false }],
  ];
  for (const [key, value] of entries) {
    const hash = createHash("sha256").update(key).digest("hex").slice(0, 20);
    writeFileSync(join(cacheDir, `${hash}.json`), JSON.stringify({ key, expires: Date.now() + 60_000, value }));
  }
}

async function checkCampaignCache(client, lane) {
  const read = (query) => cli(client, lane, "operating results", query, "degoog");
  const first = await read("campaign annual");
  assert.equal(first.budget_used.fetches, 1);
  assert.equal(first.evidence[0].results[0].published_date, campaignReports.annual.date);

  const both = await read("campaign reports");
  assert.deepEqual([both.budget_used.fetches, both.budget_used.cache_hits], [1, 1]);
  const results = both.evidence[0].results;
  assert.equal(results.length, 2);
  for (const [edition, { date, marker }] of Object.entries(campaignReports)) {
    const hit = results.find(result => new URL(result.url).searchParams.get("campaign") === edition);
    assert.equal(hit.published_date, date);
    assert.ok(hit.content_excerpt.includes(marker));
    assert.equal(Boolean(hit.from_cache), edition === "annual");
  }

  const repeated = await read("campaign reports");
  assert.deepEqual([repeated.budget_used.fetches, repeated.budget_used.cache_hits], [0, 2]);
  assert.equal(count(lane, "page/campaign"), 2);
}

async function checkSharedUnicodeCache(doc, query, pythonReadsCompletePage) {
  const read = (client) => cli(client, "shared-unicode", "ZEBRA FUNDING final amount", query, "degoog");
  const first = await read(node);
  assert.equal(first.budget_used.fetches, 1);
  assert.equal(first.evidence[0].results[0].content_excerpt.includes(conclusion), false);
  const sameRuntime = await read(node);
  assert.deepEqual([sameRuntime.budget_used.fetches, sameRuntime.budget_used.cache_hits], [0, 1]);

  const otherRuntime = await read(python);
  assert.deepEqual([otherRuntime.budget_used.fetches, otherRuntime.budget_used.cache_hits], [1, 0]);
  assert.ok(otherRuntime.evidence[0].results[0].content_excerpt.includes(conclusion));
  const nodeAgain = await read(node);
  assert.deepEqual([nodeAgain.budget_used.fetches, nodeAgain.budget_used.cache_hits], [0, 1]);
  assert.equal(nodeAgain.evidence[0].results[0].content_excerpt.includes(conclusion), pythonReadsCompletePage);
  const pythonAgain = await read(python);
  assert.deepEqual([pythonAgain.budget_used.fetches, pythonAgain.budget_used.cache_hits], [0, 1]);
  assert.ok(pythonAgain.evidence[0].results[0].content_excerpt.includes(conclusion));
  assert.equal(count("shared-unicode", `page/${doc}`), 2);
}

async function checkResearch(client, lane) {
  writeLegacyCache(lane);
  const getReport = (question, chars, extra = []) => cli(client, lane, question, "annual report", "degoog",
    ["--excerpt-chars", String(chars), ...extra]);
  const first = await getReport("ALPHA operating budget", 2000);
  assert.equal(first.budget_used.fetches, 1, lane);
  assert.match(first.evidence[0].results[0].content_excerpt, /ALPHA/);
  assert.doesNotMatch(first.evidence[0].results[0].content_excerpt, /ZEBRA|Old query-specific excerpt/);

  const followup = await getReport("ZEBRA capital projection", 2000);
  const cached = followup.evidence[0].results[0];
  assert.equal(cached.from_cache, true, lane);
  assert.equal(cached.published_date, "2024-06-15", lane);
  assert.equal(cached.modified_date, "2026-01-12", lane);
  assert.match(cached.content_excerpt, /ZEBRA/);
  assert.doesNotMatch(cached.content_excerpt, /ALPHA/);
  const short = await getReport("ZEBRA capital projection", 120);
  assert.equal(short.evidence[0].results[0].from_cache, true, lane);
  const body = short.evidence[0].results[0].content_excerpt.split("\n").slice(1, -1).join("\n");
  assert.ok(body.length > 0 && body.length <= 120, `Excerpt contained ${body.length} characters for ${lane}`);
  assert.equal(count(lane, "page/report"), 1);

  const noRead = await getReport("ALPHA operating budget", 2000, ["--max-fetches", "0"]);
  assert.equal(noRead.evidence[0].results[0].content_excerpt, undefined);
  assert.equal(noRead.budget_used.cache_hits, 0);
  const sharing = await cli(client, lane, "budget report", "budget report", "degoog", ["--depth", "3", "--max-fetches", "1"]);
  assert.deepEqual([sharing.budget_used.fetches, sharing.budget_used.cache_hits], [1, 1]);
  assert.equal(count(lane, "page/new-one"), 1);
  assert.equal(count(lane, "page/new-two"), 0);
  const deep = (chars) => cli(client, lane, "OMEGA deep cap schedule", "deep report", "degoog", ["--excerpt-chars", String(chars)]);
  assert.doesNotMatch((await deep(2000)).evidence[0].results[0].content_excerpt, /OMEGA/);
  const deeper = await deep(6000);
  assert.equal(deeper.evidence[0].results[0].from_cache, undefined);
  assert.match(deeper.evidence[0].results[0].content_excerpt, /OMEGA/);
  assert.equal(count(lane, "page/wide"), 2);

  const middle = await cli(client, lane, "CENTRAL EVIDENCE approved amount", "middle evidence", "degoog");
  const middleExcerpt = middle.evidence[0].results[0].content_excerpt;
  assert.match(middleExcerpt, /CENTRAL EVIDENCE: approved amount is 428\./);
  assert.ok(middleExcerpt.split("\n").slice(1, -1).join("\n").length <= 2000);

  const last = await cli(client, lane, "OMEGA FUNDING approved amount", "last paragraph", "degoog",
    ["--excerpt-chars", "1500"]);
  const lastExcerpt = last.evidence[0].results[0].content_excerpt.split("\n").slice(1, -1).join("\n");
  assert.ok(lastExcerpt.includes(lastParagraphAnswer));
  assert.ok(lastExcerpt.length <= 1500);

  for (const query of ["empty", "outage"]) {
    const statusPack = await cli(client, lane, "official report", query, "searxng", ["--max-fetches", "0"]);
    const { results, engines_used, engine_statuses } = statusPack.evidence[0];
    const [status] = engine_statuses;
    assert.deepEqual(results, []);
    assert.deepEqual(engines_used, ["searxng"]);
    assert.equal(status.count, 0);
    assert.ok(Number.isInteger(status.ms) && status.ms >= 0);
    assert.equal(status.ok, query === "empty");
    if (query === "outage") {
      assert.equal(status.kind, "server");
      assert.match(status.error, /^HTTP 503/);
      assert.ok(!status.error.includes(fakeToken));
      assert.deepEqual(statusPack.confidence.notes, ["no engine answered"]);
    } else {
      assert.deepEqual(statusPack.confidence.notes, ["no hits from any answering engine"]);
    }
  }

  const timed = await cli(client, lane, "anything", "stalled request", "degoog", ["--timeout", "1"]);
  const [timedStatus] = timed.evidence[0].engine_statuses;
  assert.equal(timedStatus.kind, "timeout");
  assert.ok(timedStatus.ms >= 800 && timedStatus.ms < 2_500, `per-attempt timeout reported ${timedStatus.ms} ms`);

  const pages = await cli(client, lane, "missing pages", "missing pages", "degoog",
    ["--site", "127.0.0.1", "--depth", "3"]);
  assert.equal(pages.quality.fetched, 1);
  assert.equal(pages.budget_used.fetch_failures, 2);
  assert.equal(pages.budget_used.cache_hits, 0);
  const hits = new Map(pages.evidence[0].results.map(hit => [new URL(hit.url).pathname.split("/").at(-1), hit]));
  for (const doc of ["soft-404", "soft-404-zh"]) {
    assert.equal(count(lane, `page/${doc}`), 1);
    assert.match(hits.get(doc).fetch_error, /soft 404/);
    assert.equal(hits.get(doc).content_excerpt, undefined);
  }
  assert.match(hits.get("404-guide").content_excerpt, /Inspect the HTTP status code/);

  const slow = await cli(client, lane, "slow page", "slow page", "degoog",
    ["--site", "127.0.0.1", "--timeout", "1"]);
  assert.equal(count(lane, "page/slow"), 1);
  assert.equal(slow.quality.fetched, 0);
  assert.equal(slow.budget_used.fetch_failures, 1);

  const keyed = await cli(client, lane, "named credential", "named credential", "zai", ["--max-fetches", "0"]);
  assert.equal(keyed.evidence[0].engine_statuses[0].ok, true);
  assert.equal(keyed.evidence[0].results[0].url, "https://example.test/zai");
  assert.equal(count(lane, "keyed"), 1);
  const keyId = createHash("sha256").update(namedFixtureKey).digest("hex").slice(0, 12);
  writeFileSync(join(tempDir, lane, "easy-websearch", "cooldowns.json"), JSON.stringify({
    __keys: { [keyId]: { until: Date.now() + 60_000, kind: "rate_limit" } },
  }));
  const keySkipped = await cli(client, lane, "named credential", "named credential", "zai", ["--max-fetches", "0"]);
  assert.deepEqual(keySkipped.evidence[0].engines_used, []);
  assert.equal(keySkipped.evidence[0].engine_statuses[0].skipped, true);
  assert.equal(count(lane, "keyed"), 1);

  const invalid = await run(client, ["anything", "--queries", ", ,", "--json"], lane);
  assert.equal(invalid.code, 2);
  assert.match(invalid.stderr, /--queries requires at least one nonempty query/);
  const validationLane = `${lane}-invalid-numeric`;
  for (const [flag, value] of [["--max-fetches", "one"], ["--depth", "2.5"],
    ["--max-searches", "-1"], ["--excerpt-chars", "9007199254740992"], ["--timeout", "0"]]) {
    const rejected = await run(client, ["annual report", "--queries", "annual report", "--engine", "degoog",
      "--direct", "--json", flag, value], validationLane);
    assert.equal(rejected.code, 2, rejected.stdout || rejected.stderr);
    assert.ok(rejected.stderr.includes(flag));
  }
  const searchClient = [...client.slice(0, -1), client.at(-1).replace(/research\.(mjs|py)$/, "search.$1")];
  for (const [flag, value] of [["--days", "typo"], ["--days", "3weeks"], ["--days", "1e309"],
    ["--num", "2junk"], ["--num", "2.5"], ["-n", "0"], ["--max-per-domain", "2junk"],
    ["--max-per-domain", "-1"]]) {
    const rejected = await run(searchClient, ["annual report", "--engine", "degoog", "--direct", "--json",
      flag, value], validationLane);
    assert.equal(rejected.code, 2, `${flag} ${value}: ${rejected.stdout || rejected.stderr}`);
    assert.ok(rejected.stderr.includes(flag));
  }
  assert.equal(count(validationLane, "api/search"), 0);
  assert.equal(count(validationLane, "page/report"), 0);

  const fetchClient = [...client.slice(0, -1), client.at(-1).replace(/research\.(mjs|py)$/, "fetch.$1")];
  const fetchLane = `${lane}-fetch-limits`;
  const fetchArgs = [`${base(fetchLane)}/page/report`, "--direct", "--allow-private", "--json"];
  for (const [flag, value] of [["--max-chars", "twenty"], ["--max-chars", "20cats"], ["--timeout", "0"]]) {
    const rejected = await run(fetchClient, [...fetchArgs, flag, value], fetchLane);
    assert.equal(rejected.code, 2, rejected.stdout || rejected.stderr);
    assert.ok(rejected.stderr.includes(flag));
  }
  assert.equal(count(fetchLane, "page/report"), 0);
  const emptyBody = await run(fetchClient, [...fetchArgs, "--max-chars", "0"], fetchLane);
  assert.equal(emptyBody.code, 0, emptyBody.stderr);
  const page = JSON.parse(emptyBody.stdout);
  assert.equal(page.ok, true);
  assert.equal(page.truncated, true);
  assert.doesNotMatch(page.content, /Annual operating report|Ordinary report boilerplate/);
  assert.equal(count(fetchLane, "page/report"), 1);

  const searchCount = count(lane, "search");
  const skipped = await cli(client, lane, "official report", "empty,outage", "searxng", ["--max-searches", "0"]);
  assert.deepEqual([skipped.sub_queries, skipped.evidence, skipped.budget_used.searches], [[], [], 0]);
  assert.equal(count(lane, "search"), searchCount);
  const budgeted = await cli(client, lane, "official report", "empty,outage", "searxng", ["--max-searches", "1"]);
  assert.deepEqual(budgeted.sub_queries, ["empty"]);
  assert.equal(budgeted.budget_used.searches, 1);
  assert.equal(count(lane, "search"), searchCount + 1);

  const explicitQueries = Array.from({ length: 8 }, (_, i) => `explicit query ${i + 1}`);
  const beforeExplicit = count(lane, "search");
  const fullBudget = await cli(client, lane, "official report", explicitQueries.join(","), "searxng",
    ["--max-searches", "8", "--max-fetches", "0"]);
  assert.deepEqual(fullBudget.sub_queries, explicitQueries);
  assert.equal(fullBudget.budget_used.searches, 8);
  assert.equal(count(lane, "search"), beforeExplicit + 8);
  const reducedBudget = await cli(client, lane, "official report", explicitQueries.join(","), "searxng",
    ["--max-searches", "3", "--max-fetches", "0"]);
  assert.deepEqual(reducedBudget.sub_queries, explicitQueries.slice(0, 3));
  assert.equal(reducedBudget.budget_used.searches, 3);
  assert.equal(count(lane, "search"), beforeExplicit + 11);
}

async function checkPaperAliases(client, lane) {
  const proxy = `http://127.0.0.1:${fixture.address().port}`;
  async function read(queries, ...filters) {
    const args = ["scholarly article", "--queries", queries, "--engine", "degoog,searxng", "--json", ...filters];
    const result = await run(client, args, lane, undefined, {
      HTTP_PROXY: proxy, http_proxy: proxy, HTTPS_PROXY: proxy, https_proxy: proxy,
      NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1", EASY_WEB_SEARCH_DIRECT: "0",
    });
    assert.equal(result.code, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  const pack = await read("alias export,alias current");
  const [older, newer] = pack.evidence.map(group => group.results[0]);
  assert.equal(pack.budget_used.fetches, 2, lane);
  assert.match(older.content_excerpt, /EXPORT V1/);
  assert.doesNotMatch(older.content_excerpt, /CURRENT V2/);
  assert.match(newer.content_excerpt, /CURRENT V2/);
  assert.doesNotMatch(newer.content_excerpt, /EXPORT V1/);

  const filtered = await read("alias export tracking", "--site", "export.arxiv.org");
  const eligible = filtered.evidence[0].results[0];
  assert.equal(eligible.from_cache, true);
  assert.equal(filtered.budget_used.fetches, 0);
  assert.match(eligible.content_excerpt, /EXPORT V1/);
  assert.equal(filtered.cross_hits[0].url, eligible.url);
  assert.equal(new URL(filtered.cross_hits[0].url).hostname, "export.arxiv.org");
  assert.equal(count(lane, "export.arxiv.org"), 1);
  assert.equal(count(lane, "arxiv.org"), 1);

  const repeated = await read(Array.from({ length: 8 }, (_, i) => `alias export coverage ${i}`).join(","));
  assert.equal(repeated.evidence.length, 8);
  assert.equal(repeated.quality.sources, 1);
  assert.equal(repeated.confidence.level, "fair");
  assert.ok(repeated.confidence.notes.includes("1/1 URLs returned by 2+ engines"));

  for (const [query, args, finalHost] of [
    ["alias export redirected", ["--site", "export.arxiv.org"], "arxiv.org"],
    ["alias current redirected", ["--exclude-site", "export.arxiv.org"], "export.arxiv.org"],
  ]) {
    const unrestricted = await read(query);
    const redirected = unrestricted.evidence[0].results[0];
    assert.equal(redirected.fetched, true);
    assert.equal(new URL(redirected.final_url).hostname, finalHost);
    for (const scope of [args, [...args, "--no-cache"]]) {
      const rejected = await read(query, ...scope);
      const hit = rejected.evidence[0].results[0];
      assert.equal(rejected.quality.fetched, 0);
      assert.equal(rejected.budget_used.cache_hits, 0);
      assert.match(hit.fetch_error, /outside the requested site filters/);
      assert.equal(hit.content_excerpt, undefined);
    }
  }
}

async function checkRedirectAliases(client, cacheClient, lane) {
  const proxy = `http://127.0.0.1:${fixture.address().port}`;
  const env = { HTTP_PROXY: proxy, http_proxy: proxy, HTTPS_PROXY: proxy, https_proxy: proxy,
    NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1", EASY_WEB_SEARCH_DIRECT: "0" };
  const queries = Array.from({ length: 6 }, (_, i) => `redirect alias ${i + 1}`).join(",");
  const args = ["operating report", "--queries", queries, "--engine", "degoog,searxng", "--json"];
  for (const [runner, cacheHits] of [[client, 0], [cacheClient, 6]]) {
    const result = await run(runner, args, lane, undefined, env);
    assert.equal(result.code, 0, result.stderr);
    const pack = JSON.parse(result.stdout);
    const { sources, fetched, domains, dated, hits, level } = pack.quality;
    assert.deepEqual({ sources, fetched, domains, dated, hits, level },
      { sources: 1, fetched: 1, domains: 1, dated: 1, hits: 6, level: "insufficient" });
    assert.equal(pack.cross_hits.length, 1);
    assert.deepEqual(pack.cross_hits[0].engines, ["degoog", "searxng"]);
    assert.ok(pack.confidence.notes.includes("1/1 URLs returned by 2+ engines"));
    assert.equal(pack.budget_used.cache_hits, cacheHits);
    assert.equal(pack.budget_used.fetches, 6 - cacheHits);
    assert.equal(count(lane, "page/report"), 6);
  }
}

async function checkDistinctFilings(client, lane) {
  for (const kind of ["redirected", "direct"]) {
    const pack = await cli(client, lane, "operating filings", `filings ${kind}`, "degoog,searxng", ["--no-cache"]);
    assert.deepEqual([pack.quality.sources, pack.quality.fetched, pack.quality.dated], [2, 2, 2], kind);
    assert.deepEqual(pack.cross_hits, [], kind);
    assert.ok(pack.confidence.notes.every(note => !note.includes("URLs returned by 2+ engines")), kind);
    const hits = pack.evidence[0].results;
    for (const [edition, { marker, date }] of Object.entries(campaignReports)) {
      const hit = hits.find((row) => new URL(row.final_url || row.url).searchParams.get("ref") === edition);
      assert.equal(hit.published_date, date);
      assert.match(hit.content_excerpt, new RegExp(marker));
      assert.equal(hit.engines.length, 1);
    }
  }
}

async function checkSharedRequestKeys(firstClient, secondClient, lane) {
  const read = (client, query) => cli(client, lane, "request target", query, "degoog");
  const metrics = (pack) => [pack.budget_used.fetches, pack.budget_used.cache_hits];
  assert.deepEqual(metrics(await read(firstClient, "leading zero port")), [1, 0]);
  const shared = await read(secondClient, "leading zero port");
  assert.deepEqual(metrics(shared), [0, 1]);
  assert.match(shared.evidence[0].results[0].content_excerpt,
    new RegExp(`NORMAL PATH 127\\.0\\.0\\.1:${fixture.address().port} ref=a%20b&ref=a\\+b`));
  assert.deepEqual(metrics(await read(secondClient, "normal port")), [0, 1]);
  assert.equal(count(lane, "page/request-key"), 1);

  const pythonDot = await read(python, "dot path");
  assert.deepEqual(metrics(pythonDot), [1, 0]);
  assert.match(pythonDot.evidence[0].results[0].content_excerpt, /DOT PATH/);
  const nodeDot = await read(node, "dot path");
  assert.deepEqual(metrics(nodeDot), [0, 1]);
  assert.match(nodeDot.evidence[0].results[0].content_excerpt, /NORMAL PATH/);
  assert.equal(count(lane, "page/request-key"), 2);
}

try {
  await new Promise((resolve, reject) => {
    fixture.once("error", reject);
    fixture.listen(0, "127.0.0.1", resolve);
  });
  const outcomes = await Promise.allSettled([
    checkResearch(node, "node"), checkPaperAliases(node, "node-alias"),
    checkCampaignCache(node, "node-campaign"),
    python && checkResearch(python, "python"), python && checkPaperAliases(python, "python-alias"),
    python && checkCampaignCache(python, "python-campaign"),
    python && checkSharedUnicodeCache("unicode", "unicode report", true),
    python && checkSharedUnicodeCache("unicode-capped", "capped unicode report", false),
    checkRedirectAliases(node, python || node, "node-redirects"),
    python && checkRedirectAliases(python, node, "python-redirects"),
    checkDistinctFilings(node, "node-filings"),
    python && checkDistinctFilings(python, "python-filings"),
    python && checkSharedRequestKeys(node, python, "node-request-keys"),
    python && checkSharedRequestKeys(python, node, "python-request-keys"),
  ]);
  const failures = outcomes.filter((outcome) => outcome.status === "rejected").map((outcome) => outcome.reason);
  if (failures.length) throw new AggregateError(failures, "Research CLI scenarios failed");
  if (python) {
    const shared = await cli(python, "node", "ZEBRA capital projection", "annual report", "degoog");
    assert.equal(shared.evidence[0].results[0].from_cache, true);
    assert.equal(count("node", "page/report"), 1);
  }

  const searches = count("node", "api/search");
  const zeroDepth = await rpc("node", { depth: 0 });
  assert.equal(zeroDepth.evidence[0].results[0].content_excerpt, undefined);
  assert.equal(zeroDepth.budget_used.cache_hits, 0);
  assert.equal(zeroDepth.budget_used.fetches, 0);
  const zeroSearches = await rpc("node", { max_searches: 0 });
  assert.deepEqual([zeroSearches.sub_queries, zeroSearches.evidence, zeroSearches.budget_used.searches], [[], [], 0]);
  assert.equal(count("node", "api/search"), searches + 1);
  await rpc("node", { queries: "" }, /--queries requires at least one nonempty query/);

  const explicitQueries = Array.from({ length: 21 }, (_, i) => `explicit MCP query ${i + 1}`);
  const beforeExplicit = count("mcp-explicit", "search");
  const defaultBudget = await rpc("mcp-explicit", { queries: explicitQueries.join(","),
    engines: "searxng", max_fetches: 0 });
  assert.deepEqual(defaultBudget.sub_queries, explicitQueries.slice(0, 8));
  assert.equal(defaultBudget.budget_used.searches, 8);
  assert.equal(count("mcp-explicit", "search"), beforeExplicit + 8);
  const cappedBudget = await rpc("mcp-explicit", { queries: explicitQueries.join(","),
    engines: "searxng", max_searches: 21, max_fetches: 0 });
  assert.deepEqual(cappedBudget.sub_queries, explicitQueries.slice(0, 20));
  assert.equal(cappedBudget.budget_used.searches, 20);
  assert.equal(count("mcp-explicit", "search"), beforeExplicit + 28);
  const timed = await rpc("node", { queries: "stalled request", timeout: 1.5 });
  const [status] = timed.evidence[0].engine_statuses;
  assert.equal(status.kind, "timeout");
  assert.ok(status.ms >= 800 && status.ms < 2_500);
  const slowPage = await rpc("mcp-slow-page", { queries: "slow page", site: "127.0.0.1", timeout: 1 });
  assert.equal(count("mcp-slow-page", "page/slow"), 1);
  assert.equal(slowPage.quality.fetched, 0);
  assert.equal(slowPage.budget_used.fetch_failures, 1);
  console.log(`Research cache, engine diagnostics, and budgets verified through Node, MCP${python ? ", and Python" : ""}.`);
} finally {
  for (const socket of sockets) socket.destroy();
  await new Promise(resolve => fixture.close(resolve));
  assert.equal(dirname(realpathSync(tempDir)), tempRoot);
  rmSync(tempDir, { recursive: true, force: true });
}
