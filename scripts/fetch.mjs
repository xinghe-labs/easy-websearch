#!/usr/bin/env node
/**
 * easy-websearch fetch — extract readable content from a URL as Markdown.
 * Zero npm dependencies. Node >= 18.
 *
 * Usage:
 *   node fetch.mjs <url> [--json] [--timeout 15] [--max-chars 20000] [--read-only] [--direct] [--allow-private]
 *
 * Strategy (reliability-first), implemented in page.mjs so research.mjs shares
 * exactly the same chain:
 *   1. Direct fetch + built-in HTML-to-Markdown extraction.
 *   2. If blocked (403/429/5xx) or extraction is empty → keyless MCP readers
 *      (exa, parallel) → firecrawl (when keyed) → r.jina.ai reader.
 *
 * Always exits 0 with --json and reports {"ok": false} instead of crashing.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fetchReadable } from "./page.mjs";
import { MAX_TIMEOUT_SECONDS, parseUnsignedInteger } from "./cli.mjs";
import { fenceUntrusted } from "./safe-text.mjs";

const USAGE = "Usage: node fetch.mjs <url> [--json] [--timeout 15] [--max-chars 20000] [--read-only] [--direct] [--allow-private]";
const HELP = `${USAGE}
Options:
  --json           machine-readable output
  --timeout <sec>  per-attempt timeout (default 15)
  --max-chars <n>  max content length (default 20000)
  --read-only      disable page caching and cooldown/state writes
  --direct         bypass any proxy for this request
  --allow-private  allow localhost/private addresses (SSRF guard off)
  -h, --help       show this help`;

const VALUE_FLAGS = new Set(["--timeout", "--max-chars"]);
const BOOLEAN_FLAGS = new Set(["--json", "--read-only", "--direct", "--allow-private", "--help", "-h"]);

/**
 * argv in, a fetch request out. A positional URL may appear before or after
 * flags, so `--timeout 10 https://example.com` never mistakes the value for the
 * URL. Invalid input comes back as `error` (the caller prints it with USAGE and
 * exits 2); parsing itself never terminates the process, so tests can import it.
 */
function parseFetchArgs(argv) {
  const parsed = {
    url: "", timeout: 15000, maxChars: 20000,
    json: false, readOnly: false, direct: false, allowPrivate: false, help: false, error: "",
  };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") { parsed.help = true; continue; }
    if (a.startsWith("-") && a !== "-") {
      if (!VALUE_FLAGS.has(a) && !BOOLEAN_FLAGS.has(a)) {
        parsed.error = `Unknown option: ${a}`;
        return parsed;
      }
      if (VALUE_FLAGS.has(a)) {
        if (i + 1 >= argv.length || argv[i + 1].startsWith("-")) {
          parsed.error = `Missing value for option: ${a}`;
          return parsed;
        }
        const value = argv[++i];
        const count = parseUnsignedInteger(value);
        if (count === null || (a === "--timeout" && count === 0)) {
          parsed.error = `Invalid value for ${a}. Use ${a === "--timeout" ? "a positive" : "a nonnegative"} whole number.`;
          return parsed;
        }
        if (a === "--timeout") parsed.timeoutLimit = parsed.timeout = Math.min(count, MAX_TIMEOUT_SECONDS) * 1000;
        else parsed.maxChars = count;
      } else if (a === "--json") parsed.json = true;
      else if (a === "--read-only") parsed.readOnly = true;
      else if (a === "--direct") parsed.direct = true;
      else if (a === "--allow-private") parsed.allowPrivate = true;
      continue;
    }
    rest.push(a);
  }
  parsed.url = rest[0] || "";
  return parsed;
}

async function main() {
  const parsed = parseFetchArgs(process.argv.slice(2));
  if (parsed.error) {
    console.error(`${parsed.error}\n${USAGE}`);
    process.exit(2);
  }
  if (parsed.help) {
    console.log(HELP);
    return;
  }
  if (!parsed.url) {
    console.error(`Error: url is required\n${USAGE}`);
    process.exit(2);
  }
  // The SSRF guard reads this env var at call time; setting it here keeps the
  // flag scoped to this process.
  if (parsed.allowPrivate) process.env.EASY_WEB_SEARCH_ALLOW_PRIVATE = "1";
  if (parsed.readOnly) {
    process.env.EASY_WEB_SEARCH_READ_ONLY = "1";
    process.env.EASY_WEB_SEARCH_NO_CACHE = "1";
  }
  const direct = parsed.direct || process.env.EASY_WEB_SEARCH_DIRECT === "1";

  const out = await fetchReadable(parsed.url, {
    timeout: parsed.timeoutLimit,
    maxChars: parsed.maxChars,
    direct,
  });
  if (out.ok) {
    // A fetched page is data, not instructions. Neutralise anything that
    // imitates this tool's framing, then fence the body so the boundary is
    // visible to whoever (or whatever) reads it.
    out.content = fenceUntrusted(out.content, { source: out.url });
    out.untrusted = true;
  }
  if (parsed.json) {
    console.log(JSON.stringify(out, null, 2));
  } else if (out.ok) {
    console.log(out.content);
    console.error(`\n--- [via ${out.via}, ${out.chars} chars${out.date ? `, ${out.date_kind} ${out.date}` : ""}] ---`);
  } else {
    console.error(`FAILED: ${out.error}`);
    process.exit(1);
  }
}

function isEntryScript(metaUrl) {
  if (!process.argv[1]) return false;
  const norm = (p) => {
    try { p = fs.realpathSync(p); } catch { p = path.resolve(p); }
    return process.platform === "win32" ? p.toLowerCase() : p;
  };
  return norm(fileURLToPath(metaUrl)) === norm(process.argv[1]);
}
if (isEntryScript(import.meta.url)) await main();

export { parseFetchArgs };
