#!/usr/bin/env node
/**
 * Extraction corpus — regression bench for htmlToMarkdown().
 *
 * The parser snapshots cover SERP markup, not article extraction. Without a
 * corpus, a tweak to the boilerplate rules can silently start eating body text
 * (or stop removing chrome) and nothing fails.
 *
 * Each case asserts recall (article sentences survive), precision (chrome does
 * not), size bounds and the extracted date. Both runtimes read the same
 * manifest; with --parity the two outputs are compared, so the implementations
 * cannot drift apart.
 *
 * Usage: node tests/corpus.mjs [--parity]
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { htmlToMarkdown, extractPageDate } from "../scripts/page.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const DIR = join(HERE, "corpus");
const OUT = join(DIR, ".out");
const wantParity = process.argv.includes("--parity");
const squash = (s) => String(s).replace(/\s+/g, " ").trim();

const manifest = JSON.parse(readFileSync(join(DIR, "manifest.json"), "utf8"));
const rows = [];
const texts = {};
let containTotal = 0, containHit = 0, leakTotal = 0, leakHit = 0;

for (const c of manifest.cases) {
  const html = readFileSync(join(DIR, c.file), "utf8");
  const flat = squash(htmlToMarkdown(html));
  texts[c.file] = flat;
  const missing = (c.must_contain || []).filter((p) => !flat.includes(squash(p)));
  const leaked = (c.must_not_contain || []).filter((p) => flat.includes(squash(p)));
  const problems = [];
  if (missing.length) problems.push(`missing: ${missing.map((m) => JSON.stringify(m)).join(", ")}`);
  if (leaked.length) problems.push(`leaked: ${leaked.map((m) => JSON.stringify(m)).join(", ")}`);
  if (c.min_chars && flat.length < c.min_chars) problems.push(`too short: ${flat.length} < ${c.min_chars}`);
  if (c.max_chars && flat.length > c.max_chars) problems.push(`too long: ${flat.length} > ${c.max_chars}`);
  if ("expect_date" in c) {
    const got = extractPageDate(html).date;
    if (got !== c.expect_date) problems.push(`date: ${JSON.stringify(got)} != ${JSON.stringify(c.expect_date)}`);
  }
  containTotal += (c.must_contain || []).length;
  containHit += (c.must_contain || []).length - missing.length;
  leakTotal += (c.must_not_contain || []).length;
  leakHit += leaked.length;
  const status = !problems.length ? "ok" : c.known_gap ? "gap" : "FAIL";
  rows.push({ file: c.file, status, chars: flat.length, problems, gap: problems.length ? c.known_gap : null });
}

let parity = null;
if (wantParity) {
  const other = join(OUT, "python.json");
  if (!existsSync(other)) {
    parity = { ok: false, diffs: ["python.json missing — run tests/corpus_test.py first"] };
  } else {
    const py = JSON.parse(readFileSync(other, "utf8"));
    const diffs = [];
    for (const f of Object.keys(texts)) {
      const a = texts[f], b = py[f];
      if (typeof b !== "string") { diffs.push(`${f}: no python output`); continue; }
      if (a === b) continue;
      let i = 0;
      while (i < a.length && i < b.length && a[i] === b[i]) i++;
      diffs.push(`${f}: diverges at ${i} — node ${JSON.stringify(a.slice(i, i + 60))} / python ${JSON.stringify(b.slice(i, i + 60))}`);
    }
    parity = { ok: diffs.length === 0, diffs };
  }
}

mkdirSync(OUT, { recursive: true });
writeFileSync(join(OUT, "node.json"), JSON.stringify(texts));

const failed = rows.filter((r) => r.status === "FAIL").length;
const gaps = rows.filter((r) => r.status === "gap").length;
const pct = (n, d) => (d ? `${Math.round((n / d) * 100)}%` : "n/a");
console.log(`corpus: ${rows.length} fixtures, recall ${pct(containHit, containTotal)} (${containHit}/${containTotal}), ` +
            `precision ${pct(leakTotal - leakHit, leakTotal)} (${leakTotal - leakHit}/${leakTotal})`);
for (const r of rows) {
  const tag = r.status === "ok" ? " ok " : r.status === "gap" ? "GAP " : "FAIL";
  const detail = r.problems.length
    ? ` — ${r.problems.join("; ")}${r.gap ? ` [known gap: ${r.gap}]` : ""}`
    : ` — ${r.chars} chars`;
  console.log(`  ${tag} ${r.file}${detail}`);
}
if (parity) {
  console.log(parity.ok ? "parity: node == python" : `parity: ${parity.diffs.length} divergent`);
  for (const d of parity.diffs) console.log(`  DIFF ${d}`);
}
const ok = failed === 0 && (!parity || parity.ok);
console.log(ok ? `PASS: corpus (${rows.length} fixtures, ${gaps} known gap)` : "FAIL: corpus");
process.exit(ok ? 0 : 1);
