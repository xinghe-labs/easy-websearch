#!/usr/bin/env node
/**
 * Query benchmark harness — zero dependencies.
 *
 * Runs every query in tests/bench/queries.json through the default search CLI
 * (sequentially) and writes a summary: p50/p95 wall latency, empty-result rate,
 * per-engine participation/results/failures, and whether the vertical engines
 * the intent router should wake actually did.
 *
 * Usage:
 *   node tests/bench/run.mjs [--runtime node|python] [--limit N]
 *                            [--engines a,b,c] [--timeout 180]
 *                            [--out docs/bench-baseline.md]
 *                            [--append docs/bench-baseline.md --title "..."]
 *                            [--json-out FILE] [--validate]
 *
 * --validate is offline: it checks the query set against the engine catalog and
 * the intent router (tests/parity.sh runs it).
 *
 * Each search runs as `search <query> --json --read-only --no-cooldown` so a
 * bench never writes cooldown/cache state and a stale bench never skews it.
 * --engines runs the given list explicitly (default pool and routing bypassed);
 * that is how the backup pool is probed. The result file carries an
 * environment annotation (runner, runtime, OS, proxy env, commit, flags) so a
 * maintainer-network run and a CI run can never be mistaken for each other.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ENGINES, engineTier } from "../../scripts/engines/registry.mjs";
import { routeAuto } from "../../scripts/query.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..");
const QUERIES_FILE = path.join(HERE, "queries.json");
const SEARCH_FLAGS = ["--json", "--read-only", "--no-cooldown"];

const argv = process.argv.slice(2);
const has = (flag) => argv.includes(flag);
const opt = (flag, dflt) => {
  const i = argv.indexOf(flag);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : dflt;
};

function loadQueries() {
  return JSON.parse(fs.readFileSync(QUERIES_FILE, "utf8").replace(/^\uFEFF/, ""));
}

function validate(file) {
  const problems = [];
  const categories = Object.keys(file.categories || {});
  const queries = Array.isArray(file.queries) ? file.queries : [];
  if (queries.length !== 50) problems.push(`expected 50 queries, found ${queries.length}`);
  const ids = new Set();
  for (const [i, q] of queries.entries()) {
    const where = `#${i + 1} (${q.id || "no id"})`;
    if (!q.id || ids.has(q.id)) problems.push(`${where}: id missing or duplicated`);
    ids.add(q.id);
    if (typeof q.query !== "string" || !q.query.trim()) problems.push(`${where}: empty query`);
    if (!categories.includes(q.category)) problems.push(`${where}: unknown category "${q.category}"`);
    if (!Array.isArray(q.expect)) {
      problems.push(`${where}: expect must be an array`);
      continue;
    }
    for (const name of q.expect) if (!ENGINES[name]) problems.push(`${where}: unknown engine "${name}"`);
    if (typeof q.query !== "string" || !q.query.trim()) continue;
    const routed = new Set(routeAuto(q.query).engines);
    const expected = new Set(q.expect);
    const missing = [...expected].filter((n) => !routed.has(n));
    const extra = [...routed].filter((n) => !expected.has(n));
    if (missing.length || extra.length) {
      problems.push(`${where}: router mismatch — expect [${[...expected].join(", ")}] vs routed [${[...routed].join(", ")}]`
        + (missing.length ? `; missing: ${missing.join(", ")}` : "")
        + (extra.length ? `; unexpected: ${extra.join(", ")}` : ""));
    }
  }
  return problems;
}

if (has("--validate")) {
  const file = loadQueries();
  const problems = validate(file);
  if (problems.length) {
    for (const p of problems) console.error("FAIL " + p);
    process.exit(1);
  }
  console.log(`bench: ${file.queries.length} queries valid (categories: ${Object.keys(file.categories).join(", ")})`);
  process.exit(0);
}

function resolveRuntime(name) {
  if (name === "python") {
    for (const cand of ["python3", "python"]) {
      const probe = spawnSync(cand, ["-c", "import sys"], { stdio: "ignore" });
      if (!probe.error && probe.status === 0) {
        const v = spawnSync(cand, ["-c", "import platform;print(platform.python_version())"], { encoding: "utf8" });
        return {
          cmd: cand,
          pre: [path.join(ROOT, "scripts", "search.py")],
          label: `python ${(v.stdout || "").trim() || "?"}`,
        };
      }
    }
    console.error("bench: no working python3/python found");
    process.exit(2);
  }
  return { cmd: process.execPath, pre: [path.join(ROOT, "scripts", "search.mjs")], label: `node ${process.version}` };
}

function wakeReport(expect, engines) {
  const byName = new Map(engines.map((e) => [e.name, e]));
  const details = expect.map((name) => {
    const e = byName.get(name);
    if (!e) return { engine: name, state: "not_routed" };
    if (e.skipped) return { engine: name, state: "skipped" };
    if (e.ok && e.count > 0) return { engine: name, state: "ok", count: e.count };
    if (e.ok) return { engine: name, state: "empty" };
    return { engine: name, state: "failed", error: e.error };
  });
  const awake = details.filter((d) => d.state !== "not_routed" && d.state !== "skipped").length;
  const answered = details.filter((d) => d.state === "ok").length;
  const autoNames = new Set(Object.keys(ENGINES).filter((n) => ENGINES[n].auto));
  const unexpected = engines.map((e) => e.name).filter((n) => autoNames.has(n) && !expect.includes(n));
  return { details, awake, answered, total: expect.length, unexpected };
}

function runQuery(runtime, q, opts) {
  const searchArgv = [...runtime.pre, q.query, ...SEARCH_FLAGS];
  if (opts.engineList) searchArgv.push("--engine", opts.engineList);
  const started = Date.now();
  const r = spawnSync(runtime.cmd, searchArgv, {
    cwd: ROOT,
    encoding: "utf8",
    timeout: opts.timeoutSec * 1000,
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024,
  });
  const wall = Date.now() - started;
  let data = null;
  let parseError = null;
  const stdout = (r.stdout || "").trim();
  if (stdout) {
    try {
      data = JSON.parse(stdout);
    } catch (e) {
      parseError = `unparseable JSON: ${e.message}`;
    }
  } else {
    parseError = r.error?.code === "ETIMEDOUT"
      ? `harness timeout after ${opts.timeoutSec}s`
      : `no stdout (exit ${r.status})`;
  }
  if (!data) {
    const stderrTail = String(r.stderr || "").trim().split(/\r?\n/).slice(-2).join(" | ");
    return {
      id: q.id, category: q.category, query: q.query, expect: q.expect,
      wall_ms: wall, ok: false, results: 0, top: null, all_failed: false, partial: false,
      engines: [], engines_ok: [], engines_failed: [], engines_skipped: [],
      error: [parseError, stderrTail].filter(Boolean).join(" — "),
      wake: opts.engineList ? null : { details: [], awake: 0, answered: 0, total: q.expect.length, unexpected: [] },
    };
  }
  const engines = (data.engines || []).map((e) => ({
    name: e.name, ok: !!e.ok, count: Number(e.count) || 0, ms: Number(e.ms) || 0,
    skipped: !!e.skipped, error: e.error || "", kind: e.kind || "",
  }));
  const topResult = Array.isArray(data.results) && data.results[0] ? data.results[0] : null;
  let top = null;
  if (topResult) {
    let domain = "";
    try {
      domain = new URL(topResult.url).hostname.replace(/^www\./i, "");
    } catch { /* keep empty domain for an unparseable URL */ }
    top = { title: String(topResult.title || ""), url: String(topResult.url || ""), domain };
  }
  return {
    id: q.id, category: q.category, query: q.query, expect: q.expect,
    wall_ms: wall, ok: !!data.ok, results: (data.results || []).length, top,
    all_failed: !!data.all_failed, partial: !!data.partial,
    engines_ok: data.engines_ok || [], engines_failed: data.engines_failed || [],
    engines_skipped: data.engines_skipped || [],
    engines, error: null,
    wake: opts.engineList ? null : wakeReport(q.expect, engines),
  };
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))];
}

function p50p95(values) {
  const s = [...values].sort((a, b) => a - b);
  return { p50: percentile(s, 50), p95: percentile(s, 95), max: s[s.length - 1] || 0 };
}

function aggregate(rows) {
  const lat = p50p95(rows.map((r) => r.wall_ms));
  const empty = rows.filter((r) => !r.ok || r.results === 0).length;
  const allFailed = rows.filter((r) => r.all_failed).length;
  const wakeRows = rows.filter((r) => r.wake);
  const withExpect = wakeRows.filter((r) => r.wake.total > 0);
  const wake = {
    queries: wakeRows.length,
    queriesChecked: withExpect.length,
    queriesOk: withExpect.filter((r) => r.wake.awake === r.wake.total).length,
    expectTotal: wakeRows.reduce((a, r) => a + r.wake.total, 0),
    awakeTotal: wakeRows.reduce((a, r) => a + r.wake.awake, 0),
    answeredTotal: wakeRows.reduce((a, r) => a + r.wake.answered, 0),
    unexpected: wakeRows.flatMap((r) => r.wake.unexpected.map((n) => `${r.id}:${n}`)),
  };
  const engines = new Map();
  for (const r of rows) {
    for (const e of r.engines) {
      let s = engines.get(e.name);
      if (!s) {
        s = { name: e.name, tier: engineTier(e.name), attempted: 0, skipped: 0, ok: 0, failed: 0,
          empty: 0, results: 0, ms: [], kinds: {} };
        engines.set(e.name, s);
      }
      s.attempted += 1;
      if (e.skipped) {
        s.skipped += 1;
        continue;
      }
      if (e.ok) {
        s.ok += 1;
        s.results += e.count;
        if (e.count === 0) s.empty += 1;
      } else {
        s.failed += 1;
        const k = e.kind || "error";
        s.kinds[k] = (s.kinds[k] || 0) + 1;
      }
      s.ms.push(e.ms);
    }
  }
  const engineRows = [...engines.values()].map((s) => ({
    ...s,
    lat: p50p95(s.ms),
    topKind: Object.entries(s.kinds).sort((a, b) => b[1] - a[1])[0]?.[0] || "",
    kinds: undefined,
  }));
  engineRows.sort((a, b) => b.attempted - a.attempted || a.name.localeCompare(b.name));
  return { total: rows.length, empty, allFailed, lat, wake, engineRows };
}

function gitCommit() {
  const r = spawnSync("git", ["rev-parse", "--short", "HEAD"], { cwd: ROOT, encoding: "utf8" });
  return (r.stdout || "").trim() || "unknown";
}

function envInfo(runtime, opts) {
  const proxy = process.env.HTTPS_PROXY || process.env.https_proxy
    || process.env.HTTP_PROXY || process.env.http_proxy || "";
  return {
    generated_at: new Date().toISOString(),
    runner: process.env.GITHUB_ACTIONS === "true" ? "github-actions" : "local",
    runtime: runtime.label,
    os: `${process.platform} ${process.arch}`,
    commit: gitCommit(),
    proxy: proxy ? "configured (env; URL withheld)" : "none",
    flags: [...SEARCH_FLAGS, ...(opts.engineList ? ["--engine", opts.engineList] : [])].join(" "),
    engine_list: opts.engineList || null,
    timeout_s: opts.timeoutSec,
  };
}

function esc(s) {
  return String(s ?? "").replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();
}

function trunc(s, n) {
  const chars = Array.from(String(s ?? ""));
  return chars.length > n ? chars.slice(0, n - 1).join("") + "…" : chars.join("");
}

function renderPass(agg, rows, env, opts, level, categories) {
  const H = "#".repeat(level);
  const L = [];
  const ci = env.runner === "github-actions";
  L.push(`${H} Environment`);
  L.push("");
  L.push(`- Generated (UTC): ${env.generated_at}`);
  L.push(`- Runner: ${ci ? "GitHub Actions (datacenter egress IP) — availability here is not a mainland-China direct-connect result" : "local machine (maintainer network)"}`);
  L.push(`- Runtime: ${env.runtime} (${env.os}); repo commit \`${env.commit}\``);
  L.push(`- Proxy: ${env.proxy}`);
  L.push(`- Search flags: \`${env.flags}\`; n=10 (default); harness timeout ${env.timeout_s}s per query; queries run sequentially`);
  if (env.engine_list) L.push(`- Explicit engine list: \`${env.engine_list}\` (default pool and intent routing bypassed)`);
  if (opts.partial) L.push(`- Partial run: first ${rows.length} queries only (--limit)`);
  L.push("");
  L.push(`${H} Summary`);
  L.push("");
  const emptyPct = agg.total ? ((agg.empty / agg.total) * 100).toFixed(1) : "0.0";
  L.push(`- Queries: ${agg.total}; empty results: ${agg.empty} (${emptyPct}%); all engines failed: ${agg.allFailed}`);
  L.push(`- Wall latency per query (process start + all engines): p50 ${agg.lat.p50} ms, p95 ${agg.lat.p95} ms, max ${agg.lat.max} ms`);
  if (env.engine_list) {
    L.push("- Vertical wake-up: not checked (explicit --engine list bypasses intent routing)");
  } else {
    L.push(`- Vertical wake-up: ${agg.wake.expectTotal} expected wake-ups across ${agg.wake.queries} queries; routed ${agg.wake.awakeTotal}/${agg.wake.expectTotal}; answered with ≥1 result ${agg.wake.answeredTotal}/${agg.wake.expectTotal}; queries with every expected engine routed: ${agg.wake.queriesOk}/${agg.wake.queriesChecked}`);
    L.push(`- Unexpected auto-routed engines: ${agg.wake.unexpected.length ? agg.wake.unexpected.join(", ") : "none"}`);
  }
  L.push("");
  L.push(`${H} By category`);
  L.push("");
  L.push("| Category | Queries | Empty | p50 ms | p95 ms | Wake ok (queries) |");
  L.push("|---|---|---|---|---|---|");
  for (const cat of Object.keys(categories)) {
    const rs = rows.filter((r) => r.category === cat);
    if (!rs.length) continue;
    const l = p50p95(rs.map((r) => r.wall_ms));
    const e = rs.filter((r) => !r.ok || r.results === 0).length;
    const checked = rs.filter((r) => r.wake && r.wake.total > 0);
    const wk = env.engine_list ? "—" : `${checked.filter((r) => r.wake.awake === r.wake.total).length}/${checked.length}`;
    L.push(`| ${cat} | ${rs.length} | ${e} | ${l.p50} | ${l.p95} | ${wk} |`);
  }
  L.push("");
  L.push(`${H} Per query`);
  L.push("");
  L.push("| # | Category | Query | Wall ms | Results | Top result (domain — title) | Wake (routed · answered / expected) | Note |");
  L.push("|---|---|---|---|---|---|---|---|");
  rows.forEach((r, i) => {
    const top = r.top ? `${esc(r.top.domain)} — ${esc(trunc(r.top.title, 60))}` : "—";
    let wake = "—";
    if (r.wake && r.wake.total > 0) wake = `${r.wake.awake}/${r.wake.total} · ${r.wake.answered}/${r.wake.total}`;
    const note = r.error ? esc(trunc(r.error, 80)) : (r.partial ? "partial (deadline)" : "");
    L.push(`| ${i + 1} | ${r.category} | ${esc(trunc(r.query, 44))} | ${r.wall_ms} | ${r.results} | ${top} | ${wake} | ${note} |`);
  });
  L.push("");
  L.push(`${H} Engines`);
  L.push("");
  L.push("| Engine | Tier | Attempted | Skipped | OK | Failed | Results | Empty (ok, 0 hits) | p50 ms | Top failure kind |");
  L.push("|---|---|---|---|---|---|---|---|---|---|");
  for (const s of agg.engineRows) {
    L.push(`| ${s.name} | ${s.tier} | ${s.attempted} | ${s.skipped} | ${s.ok} | ${s.failed} | ${s.results} | ${s.empty} | ${s.lat.p50} | ${s.topKind || "—"} |`);
  }
  L.push("");
  return L;
}

const file = loadQueries();
const runtime = resolveRuntime(opt("--runtime", "node"));
const limit = parseInt(opt("--limit", "0"), 10) || 0;
const opts = {
  timeoutSec: parseInt(opt("--timeout", "180"), 10) || 180,
  engineList: opt("--engines", "") || "",
  partial: limit > 0 && limit < file.queries.length,
};
const queries = limit > 0 ? file.queries.slice(0, limit) : file.queries;

const rows = [];
for (const [i, q] of queries.entries()) {
  process.stderr.write(`[${i + 1}/${queries.length}] ${q.id} … `);
  const row = runQuery(runtime, q, opts);
  process.stderr.write(`${row.wall_ms} ms, ${row.results} results${row.error ? " (error)" : ""}\n`);
  rows.push(row);
}
const env = envInfo(runtime, opts);
const agg = aggregate(rows);
const date = env.generated_at.slice(0, 10);

const outPath = opt("--out", "");
const appendPath = opt("--append", "");
const jsonOut = opt("--json-out", "");

if (jsonOut) {
  fs.writeFileSync(jsonOut, JSON.stringify({
    environment: env,
    queries_file: path.relative(ROOT, QUERIES_FILE).replaceAll("\\", "/"),
    summary: {
      total: agg.total, empty: agg.empty, all_failed: agg.allFailed,
      latency_ms: agg.lat, wake: agg.wake,
    },
    engine_stats: agg.engineRows,
    queries: rows,
  }, null, 2) + "\n");
}

if (appendPath) {
  if (!fs.existsSync(appendPath)) {
    console.error(`bench: --append target does not exist: ${appendPath}`);
    process.exit(2);
  }
  const title = opt("--title", "Additional pass");
  const section = [`## ${title} — ${date}`, "", ...renderPass(agg, rows, env, opts, 3, file.categories), ""].join("\n");
  fs.appendFileSync(appendPath, "\n" + section);
  process.stderr.write(`bench: appended to ${appendPath}\n`);
} else {
  const doc = [
    `# Search quality baseline — ${date}`,
    "",
    "Generated by `tests/bench/run.mjs` from `tests/bench/queries.json`. Results are environment-specific:",
    "latency and engine availability depend on the network the run used. Rerun on your own network to compare.",
    "",
    ...renderPass(agg, rows, env, opts, 2, file.categories),
  ].join("\n");
  if (outPath) {
    fs.writeFileSync(outPath, doc);
    process.stderr.write(`bench: wrote ${outPath}\n`);
  } else {
    process.stdout.write(doc);
  }
}
