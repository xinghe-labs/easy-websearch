#!/usr/bin/env node
/**
 * Engine snapshots — replay a recorded real response through the real engine.
 *
 * Why this exists next to tests/parsers.test.mjs: the parser tests cover eight
 * hand-trimmed documents. These cover twenty-one whole requests — URL shape,
 * headers, charset, status handling, and the parser — for the keyless engines
 * that need no account. When a provider changes its HTML the parser test still
 * passes and this one goes red.
 *
 * A fixture with `expected_error` is a negative snapshot: a captcha or a 403
 * must fail loudly, not return zero hits. That distinction is the difference
 * between "no results" and "blocked", which is the whole point of the failure
 * classification.
 *
 * Network-free. Re-capture with: node tests/capture.mjs
 * Run: node tests/engines.test.mjs
 */
import{  readFileSync, readdirSync } from "node:fs";
import{  fileURLToPath } from "node:url";
import{  dirname, join } from "node:path";
import{  setFetchStub } from "../scripts/http.mjs";
import{  ENGINES } from "../scripts/engines/registry.mjs";

const SNAP = join(dirname(fileURLToPath(import.meta.url)), "snapshots", "engines");

let pass = 0, fail = 0;
function ok(name, cond, detail) {
  if (cond){  pass++; }
  else{  fail++; console.error("FAIL: " + name + (detail ? " — " + detail : "")); }
}

const files = readdirSync(SNAP).filter((f) => f.endsWith(".json")).sort();
if (files.length < 20) {
  console.error("FAIL: expected at least 20 engine fixtures, found " + files.length);
  process.exit(1);
}
console.log("engine fixtures: " + files.length + "\n");

for (const file of files) {
  const fx = JSON.parse(readFileSync(join(SNAP, file), "utf8"));
  const name = fx.engine || file.replace(/\.json$/, "");
  const entry = ENGINES[name];
  if (!entry) {
    ok(name + ": registered", false, "engine is not in the registry");
    continue;
  }
  const fn = typeof entry === "function" ? entry : entry.fn;
  const ctx ={  query: fx.query, n: 10, lang: "en", time: null, timeout: 15000, intlQuery: fx.query };

  // Serve the recorded exchanges in order. A call beyond what was recorded is
  // a real regression: the engine started making a request the fixture does
  // not describe, so its parsing is no longer the thing under test.
  const exchanges = fx.exchanges || [];
  let calls = 0;
  setFetchStub(async () =>{ 
    const ex = exchanges[calls];
    calls++;
    if (!ex) throw new Error("engine made " + calls + " requests; fixture holds " + exchanges.length);
    return{  status: ex.status, body: ex.body, headers: {}, retryAfterMs: null };
  });

  let hits = null;
  let err = null;
  try {
    hits = await fn(ctx);
  } catch (e) {
    err = e;
  } finally {
    setFetchStub(null);
  }

  if (fx.expected_error) {
    // Negative snapshot: the recorded response MUST be rejected with the same
    // class of failure. Silent zero hits here would hide a captcha wall.
    ok(name + ": rejects recorded failure", err !== null,
       err === null ? "returned " + hits.length + " hits instead of throwing" : undefined);
    if (err) {
      ok(name + ": failure message kept", typeof err.message === "string" && err.message.length > 0);
    }
    continue;
  }

  ok(name + ": parses without throwing", err === null, err && err.message);
  if (err) continue;
  // An empty recording is legitimate: huggingface answers "[]" for a query it
  // has no models for. Only demand hits when the recording had some.
  if (!fx.hits) {
    ok(name + ": empty recording replays empty", Array.isArray(hits) && hits.length === 0,
       "recorded 0, replayed " + (hits ? hits.length : "null"));
    continue;
  }
  ok(name + ": returns hits", Array.isArray(hits) && hits.length > 0, "got " + (hits ? hits.length : "null"));
  // Replay must reproduce the recorded count exactly. A parser that starts
  // dropping hits still "returns hits", so the count is the assertion that
  // catches a half-broken selector.
  if (typeof fx.hits === "number") {
    ok(name + ": hit count matches the recording", hits.length === fx.hits,
       "recorded " + fx.hits + ", replayed " + hits.length);
  }
  if (!hits || !hits.length) continue;
  ok(name + ": every hit has a title", hits.every((h) => typeof h.title === "string" && h.title.trim().length > 0));
  ok(name + ": every hit has an http url", hits.every((h) => /^https?:\/\//.test(h.url || "")));
  ok(name + ": urls are absolute", hits.every((h) =>{  try{  return !!new URL(h.url); } catch{  return false; } }));
}

// An engine that only ever returns one hit is fine; an engine that returns the
// SAME hit ten times is a parser loop. Cheap guard against that class.
for (const file of files) {
  const fx = JSON.parse(readFileSync(join(SNAP, file), "utf8"));
  if (fx.expected_error) continue;
  const entry = ENGINES[fx.engine];
  if (!entry) continue;
  const fn = typeof entry === "function" ? entry : entry.fn;
  const ctx ={  query: fx.query, n: 10, lang: "en", time: null, timeout: 15000, intlQuery: fx.query };
  setFetchStub(async () => ({ status: fx.status, body: fx.body, headers: {}, retryAfterMs: null }));
  let hits = [];
  try{  hits = await fn(ctx); } catch (e){  /* covered above */ }
  setFetchStub(null);
  if (hits.length > 1) {
    ok(fx.engine + ": hits are distinct", new Set(hits.map((h) => h.url)).size > 1);
  }
}

console.log("\n" + pass + " passed, " + fail + " failed");
process.exit(fail ? 1 : 0);
