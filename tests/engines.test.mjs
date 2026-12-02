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

/** Serve the recorded exchanges in order; a call past the end is a failure. */
function stubFor(exchanges) {
  let served = 0;
  const stub = async () => {
    const ex = exchanges[served++];
    if (!ex) throw new Error("engine made " + served + " requests; fixture holds " + exchanges.length);
    const res ={  status: ex.status, body: ex.body, headers: {}, retryAfterMs: null };
    return res;
  };
  return stub;
}

function ctxFor(fx) {
  return{  query: fx.query, n: 10, lang: "en", time: null, timeout: 15000, intlQuery: fx.query };
}

function fnOf(entry) {
  return typeof entry === "function" ? entry : entry.fn;
}

const files = readdirSync(SNAP).filter((f) => f.endsWith(".json")).sort();
if (files.length < 20) {
  console.error("FAIL: expected at least 20 engine fixtures, found " + files.length);
  process.exit(1);
}
console.log("engine fixtures: " + files.length + "\n");

const fixtures = files.map((file) => {
  const fx = JSON.parse(readFileSync(join(SNAP, file), "utf8"));
  fx.engine = fx.engine || file.replace(/\.json$/, "");
  return fx;
});

for (const fx of fixtures) {
  const name = fx.engine;
  const entry = ENGINES[name];
  if (!entry) {
    ok(name + ": registered", false, "engine is not in the registry");
    continue;
  }

  setFetchStub(stubFor(fx.exchanges || []));
  let hits = null;
  let err = null;
  try {
    hits = await fnOf(entry)(ctxFor(fx));
  } catch (e) {
    err = e;
  } finally {
    setFetchStub(null);
  }

  if (fx.expected_error) {
    // Negative snapshot: the recorded response MUST be rejected. Silent zero
    // hits here would hide a captcha wall.
    ok(name + ": rejects recorded failure", err !== null,
       err === null ? "returned " + hits.length + " hits instead of throwing" : undefined);
    if (err) ok(name + ": failure message kept", typeof err.message === "string" && err.message.length > 0);
    continue;
  }

  ok(name + ": parses without throwing", err === null, err && err.message);
  if (err) continue;

  // A recording of zero hits is legitimate (the provider answered, for this
  // query it had nothing). Replaying it must yield zero, not "looks broken".
  if (fx.hits === 0) {
    ok(name + ": empty recording replays empty", Array.isArray(hits) && hits.length === 0,
       "recorded 0, replayed " + (Array.isArray(hits) ? hits.length : "non-array"));
    continue;
  }

  ok(name + ": returns hits", Array.isArray(hits) && hits.length > 0,
     "got " + (Array.isArray(hits) ? hits.length : "null"));

  if (typeof fx.hits === "number") {
    ok(name + ": hit count matches the recording", hits.length === fx.hits,
       "recorded " + fx.hits + ", replayed " + hits.length);
  }
  if (!hits.length) continue;

  ok(name + ": every hit has a title",
     hits.every((h) => typeof h.title === "string" && h.title.trim().length > 0));
  ok(name + ": every hit has an http url",
     hits.every((h) => /^https?:\/\//.test(h.url || "")));
  ok(name + ": urls are absolute",
     hits.every((h) =>{  try{  return Boolean(new URL(h.url)); } catch{  return false; } }));

  // An engine that only ever returns one hit is fine; an engine that returns
  // the SAME hit ten times is a parser loop. Cheap guard against that class.
  if (hits.length > 1) {
    const distinct = new Set(hits.map((h) => h.url)).size;
    ok(name + ": hits are distinct", distinct > 1, hits.length + " hits, " + distinct + " distinct urls");
  }
}

console.log("\n" + pass + " passed, " + fail + " failed");
process.exit(fail ? 1 : 0);
