#!/usr/bin/env node
/**
 * Record a real response per engine, so tests/engines.test.mjs can replay it
 * through the real engine offline.
 *
 * The point of recording rather than hand-writing markup: a fixture I invent
 * tests my imagination, not the provider's HTML. When an engine changes shape,
 * a re-capture is a one-command diff.
 *
 * Run: node tests/capture.mjs [engine ...]     (needs network)
 * Writes: tests/snapshots/engines/<name>.json { url, status, body}
 */
import{  writeFileSync, mkdirSync } from "node:fs";
import{  fileURLToPath } from "node:url";
import{  dirname, join } from "node:path";
import{  setFetchStub, fetchTextReal } from "../scripts/http.mjs";
import{  ENGINES } from "../scripts/engines/registry.mjs";

const OUT = join(dirname(fileURLToPath(import.meta.url)), "snapshots", "engines");
mkdirSync(OUT,{  recursive: true });

const QUERY = "typescript satisfies operator";
// Engines whose result shape depends on the query: osv answers only a package
// name paired with an ecosystem ("typescript satisfies operator" names none).
const QUERY_OVERRIDES = { osv: "lodash npm" };
const ctxFor = (query) => ({ query, n: 10, lang: "en", time: null, timeout: 15000, intlQuery: query });

// Keyless engines only: a keyed engine recorded with a fake key stores a 401,
// which proves nothing about its parser.
const TARGETS = process.argv.slice(2).length
  ? process.argv.slice(2)
  : ["ddg", "bing", "baidu", "sogouweb", "so360", "degoog", "mwmbl", "juejin",
     "csdn", "wikipedia", "hn", "github", "stackexchange", "gitee", "deepwiki",
     "context7", "examcp", "parallelmcp", "arxiv", "openalex", "crossref",
     "pubmed", "huggingface",
     // Keyless vertical JSON APIs (auto tier).
     "mdn", "osv", "npm", "crates", "dockerhub", "devto", "zenodo", "doaj",
     "archive", "googlenews", "bingnews",
     // 2026-12 keyless batch (auto + backup).
     "bilibili", "gitlab", "gopkg", "maven", "nuget", "rubygems", "packagist",
     "cdnjs", "artifacthub", "europepmc", "openlibrary",
     "shenma", "toutiao", "scaff", "contextdev"];

let recorded = 0, skipped = 0;
for (const name of TARGETS) {
  const entry = ENGINES[name];
  if (!entry){  console.log(`  skip${name}: not an engine`); skipped++; continue; }
  const needsKey = typeof entry === "object" && entry.key && !process.env[entry.key];
  if (needsKey){  console.log(`  skip${name}: needs${entry.key}`); skipped++; continue; }
  const fn = typeof entry === "function" ? entry : entry.fn;
  const query = QUERY_OVERRIDES[name] || QUERY;
  const ctx = ctxFor(query);

  // Some engines need two calls (search, then a detail fetch). Record them all
  // in order; the replay serves them back in the same order.
  const captured = [];
  setFetchStub(async (url, opts, real) => {
    const res = await real(url, opts);
    const ex ={  url: url, status: res.status, body: res.body };
    captured.push(ex);
    return res;
  });
  try {
    const hits = await fn(ctx);
    if (captured.length) {
      writeFileSync(join(OUT, name + ".json"), JSON.stringify({
        engine: name, query, exchanges: captured, hits: hits.length,
      }, null, 1));
      recorded++;
      console.log(`  ok  ${name}:${hits.length} hits,${captured.length} request(s), ${captured.reduce((a, e) => a + e.body.length, 0)} bytes`);
    } else {
      console.log(`  skip${name}: no request recorded`);
      skipped++;
    }
  } catch (err) {
    if (captured) {
      // A recorded error response is worth keeping: it is the regression that
      // says "this engine must not mistake a captcha page for empty results".
      writeFileSync(join(OUT, name + ".json"), JSON.stringify({
        engine: name, query, exchanges: captured, expected_error: err.message,
      }, null, 1));
      recorded++;
      console.log(`  err ${name}:${err.message.slice(0, 70)} (response kept)`);
    } else {
      console.log(`  skip${name}:${err.message.slice(0, 70)}`);
      skipped++;
    }
  } finally {
    setFetchStub(null);
  }
}
console.log(`\nrecorded${recorded}, skipped${skipped} ->${OUT}`);
