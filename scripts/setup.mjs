#!/usr/bin/env node
/**
 * easy-websearch setup — one-command onboarding.
 * Zero npm dependencies. Node >= 18.
 *
 *   node scripts/setup.mjs              detect agent dirs → install → verify
 *   node scripts/setup.mjs --dir <path> install into a specific skills dir
 *                                       (repeatable)
 *   node scripts/setup.mjs --list       only show detected dirs
 *   node scripts/setup.mjs --no-doctor  skip the post-install network probe
 *
 * What it does:
 *   1. Finds agent skill directories that exist (~/.claude/skills,
 *      ~/.agents/skills, project-level .claude/skills, .agents/skills).
 *      If none exist, defaults to ~/.claude/skills.
 *   2. Copies the publishable skill files into <dir>/easy-websearch (the same
 *      allow-list as package.json "files"). Existing installs are updated in
 *      place.
 *   3. Runs the doctor health check from the installed copy and prints a
 *      summary (unless --no-doctor).
 *   4. Prints what to do next (talk to your agent; optional keys).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const argv = process.argv.slice(2);
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const skillRoot = path.resolve(scriptDir, ".."); // the folder to install
const NAME = "easy-websearch";

const help = () => {
  console.log(`Usage: node scripts/setup.mjs [--dir <skills-dir>]... [--list] [--no-doctor]

Detects agent skill directories, installs ${NAME} into them (in-place update
if already present), then runs the doctor health check and prints next steps.
--no-doctor skips the network probe (offline installs and offline tests).
`);
};

// ------------------------------------------------------------ cli args ----
const dirs = [];
let listOnly = false;
let noDoctor = false;
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--help" || argv[i] === "-h") { help(); process.exit(0); }
  else if (argv[i] === "--list") listOnly = true;
  else if (argv[i] === "--no-doctor") noDoctor = true;
  else if (argv[i] === "--dir") {
    const v = argv[++i];
    if (!v || v.startsWith("-")) { console.error("Missing value for --dir"); process.exit(2); }
    dirs.push(path.resolve(v));
  } else {
    console.error(`Unknown argument: ${argv[i]}\nRun with --help for details.`);
    process.exit(2);
  }
}

const home = os.homedir();
const xdgConfig = process.env.XDG_CONFIG_HOME || path.join(home, ".config");
const candidates = [
  { dir: path.join(home, ".claude", "skills"), who: "Claude Code (user)" },
  { dir: path.join(home, ".agents", "skills"), who: "Agent Skills standard (user)" },
  { dir: path.join(home, ".codex", "skills"), who: "Codex CLI (user)" },
  { dir: path.join(home, ".pi", "agent", "skills"), who: "Pi Coding Agent (user)" },
  { dir: path.join(xdgConfig, "opencode", "skills"), who: "OpenCode (user)" },
  { dir: path.resolve(".claude", "skills"), who: "Claude Code (project)" },
  { dir: path.resolve(".agents", "skills"), who: "Agent Skills standard (project)" },
];
const detected = candidates.filter((c) => fs.existsSync(c.dir));

if (listOnly) {
  console.log("Detected agent skill directories:");
  for (const c of detected) console.log(`  ${c.dir}  (${c.who})`);
  if (!detected.length) console.log("  (none found — setup will default to ~/.claude/skills)");
  if (dirs.length) console.log("Explicit --dir targets:", dirs.join(", "));
  process.exit(0);
}

// -------------------------------------------------------------- targets ----
let targets;
if (dirs.length) {
  targets = [...new Set(dirs)].map((d) => ({ dir: d, who: "explicit --dir" }));
} else if (detected.length) {
  targets = detected;
} else {
  const fallback = candidates[0];
  console.log(`No agent skill directories found — using ${fallback.dir} (${fallback.who}).`);
  targets = [fallback];
}

// --------------------------------------------------------------- install ---
// Runtime allow-list, kept in lockstep with package.json "files". A setup
// install must ship exactly what npm would publish: never tests, CI config,
// docs, sandbox, caches or a stray *.tgz.
const ENTRIES = [
  "bin", "scripts", "references",
  "server.mjs", "SKILL.md", "package.json",
  "README.md", "README.zh-CN.md", "CHANGELOG.md", "LICENSE",
];
const SKIP_DIRS = new Set(["__pycache__", ".ruff_cache", "node_modules"]);
const SKIP_FILE = /\.(pyc|pyo)$/i;
const samePlace = (a, b) => {
  try { return fs.realpathSync(a) === fs.realpathSync(b); } catch { return false; }
};

function copyEntry(src, dest) {
  if (fs.statSync(src).isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        copyEntry(path.join(src, entry.name), path.join(dest, entry.name));
      } else {
        if (SKIP_FILE.test(entry.name)) continue;
        fs.copyFileSync(path.join(src, entry.name), path.join(dest, entry.name));
      }
    }
  } else {
    fs.copyFileSync(src, dest);
  }
}

function install(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const name of ENTRIES) {
    const s = path.join(src, name);
    if (fs.existsSync(s)) copyEntry(s, path.join(dest, name));
  }
}

console.log(`Installing ${NAME} from ${skillRoot}\n`);
const installed = [];
for (const t of targets) {
  const dest = path.join(t.dir, NAME);
  if (samePlace(skillRoot, dest)) {
    console.log(`  – ${dest}  (this IS the source copy — skipped)`);
    continue;
  }
  const existed = fs.existsSync(dest);
  try {
    fs.mkdirSync(t.dir, { recursive: true });
    install(skillRoot, dest);
    installed.push(dest);
    console.log(`  ✓ ${dest}  (${existed ? "updated" : "installed"})  [${t.who}]`);
  } catch (e) {
    console.error(`  ✗ ${dest}  FAILED: ${e.message}`);
  }
}
if (!installed.length) {
  console.error("\nNothing was installed (source == target, or all targets failed).");
  process.exit(1);
}

// --------------------------------------------------------------- verify ----
if (noDoctor) {
  console.log("\nSkipping doctor (--no-doctor). Run it later: node scripts/doctor.mjs\n");
} else {
  console.log("\nVerifying with doctor...\n");
  const isPy = process.argv[1]?.endsWith(".py");
  const doctorBin = isPy ? "python3" : process.execPath;
  const doctorScript = path.join(path.dirname(installed[0]), NAME, "scripts", isPy ? "doctor.py" : "doctor.mjs");
  const probe = spawnSync(doctorBin, [doctorScript, "--json", "--timeout", "8"], { encoding: "utf8" });
  let summaryLine = "doctor could not run — run it manually: node scripts/doctor.mjs";
  if (probe.status === 0 || probe.status === 1) {
    try {
      const d = JSON.parse(probe.stdout);
      const ok = d.engines.filter((e) => e.status === "OK").map((e) => e.engine);
      const warned = d.engines.filter((e) => e.status === "WARN").length;
      const failed = d.engines.filter((e) => e.status === "FAIL").map((e) => e.engine);
      const skipped = d.engines.filter((e) => e.status === "SKIP").length;
      summaryLine = `engines OK: ${ok.join(", ") || "none"}` +
        ` | WARN (transient): ${warned}` +
        (failed.length ? ` | FAILED: ${failed.join(", ")} (other engines cover them; see README Troubleshooting)` : "") +
        ` | skipped (no key): ${skipped}`;
    } catch { /* keep default summary line */ }
  } else if (probe.error) {
    summaryLine = `doctor did not start: ${probe.error.message}`;
  }
  console.log(`  ${summaryLine}\n`);
}

// ------------------------------------------------------------ next steps ---
console.log(`Done. Now just talk to your agent — no configuration needed:
  "帮我查一下 rust async runtime 的最新资料"
  "search for the latest webgpu news"
  "读一下这个网页的内容: https://..."

Optional upgrades (never required): set BRAVE_API_KEY, TAVILY_API_KEY,
SERPER_API_KEY, EXA_API_KEY, FIRECRAWL_API_KEY, BOCHA_API_KEY, METASO_API_KEY,
LINKUP_API_KEY, or OLLAMA_API_KEY — engines join automatically.
Troubleshooting: README "Troubleshooting" section, or node scripts/doctor.mjs`);
