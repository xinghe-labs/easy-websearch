#!/usr/bin/env node
/**
 * easy-websearch fetch — extract readable content from a URL as Markdown.
 * Zero npm dependencies. Node >= 18.
 *
 * Usage:
 *   node fetch.mjs <url> [--json] [--timeout 15] [--max-chars 20000] [--direct]
 *
 * Strategy (reliability-first), implemented in page.mjs so research.mjs shares
 * exactly the same chain:
 *   1. Direct fetch + built-in HTML-to-Markdown extraction.
 *   2. If blocked (403/429/5xx) or extraction is empty → keyless MCP readers
 *      (exa, parallel) → firecrawl (when keyed) → r.jina.ai reader.
 *
 * Always exits 0 with --json and reports {"ok": false} instead of crashing.
 */
import { fetchReadable } from "./page.mjs";
import { fenceUntrusted } from "./safe-text.mjs";

const argv = process.argv.slice(2);
const url = argv.find((a) => !a.startsWith("-"));
const flags = { json: argv.includes("--json") };
const getOpt = (name, dflt) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : dflt;
};
flags.timeout = (parseInt(getOpt("--timeout", "15"), 10) || 15) * 1000;
flags.maxChars = parseInt(getOpt("--max-chars", "20000"), 10) || 20000;
flags.direct = argv.includes("--direct") || process.env.EASY_WEB_SEARCH_DIRECT === "1";
if (!url) {
  console.error("Usage: node fetch.mjs <url> [--json] [--timeout 15] [--max-chars 20000] [--direct]");
  process.exit(2);
}

const out = await fetchReadable(url, { timeout: flags.timeout, maxChars: flags.maxChars, direct: flags.direct });
if (out.ok) {
  // A fetched page is data, not instructions. Neutralise anything that
  // imitates this tool's framing, then fence the body so the boundary is
  // visible to whoever (or whatever) reads it.
  out.content = fenceUntrusted(out.content, { source: out.url });
  out.untrusted = true;
}
if (flags.json) {
  console.log(JSON.stringify(out, null, 2));
} else if (out.ok) {
  console.log(out.content);
  console.error(`\n--- [via ${out.via}, ${out.chars} chars${out.date ? `, ${out.date_kind} ${out.date}` : ""}] ---`);
} else {
  console.error(`FAILED: ${out.error}`);
  process.exit(1);
}
