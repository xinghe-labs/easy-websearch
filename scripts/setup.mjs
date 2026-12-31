#!/usr/bin/env node
/**
 * easy-websearch setup — one-command onboarding.
 * Zero npm dependencies. Node >= 18.
 *
 *   node scripts/setup.mjs                    install Skill only (detected dirs)
 *   node scripts/setup.mjs --dir <path>       explicit skills dir (repeatable)
 *   node scripts/setup.mjs --mcp              configure detected MCP clients
 *   node scripts/setup.mjs --all              install Skill + configure MCP
 *   node scripts/setup.mjs --client <ids>     explicit MCP clients (comma/repeat)
 *   node scripts/setup.mjs --list             zero-write preview + env summary
 *   node scripts/setup.mjs --uninstall        remove Skill + MCP entries
 *   node scripts/setup.mjs --no-doctor        skip the post-install network probe
 *
 * What it does:
 *   1. Finds agent skill directories that exist (~/.claude/skills,
 *      ~/.agents/skills, ~/.codex/skills, ~/.pi/agent/skills,
 *      <xdg>/opencode/skills, ~/.cursor/skills, ~/.gemini/skills and the
 *      project-level .claude/skills, .agents/skills).
 *      If none exist, defaults to ~/.claude/skills.
 *   2. Copies the publishable skill files into <dir>/easy-websearch (the same
 *      allow-list as package.json "files"). Existing installs are updated in
 *      place.
 *   3. Optionally configures MCP clients: Claude Code, Claude Desktop, Cursor,
 *      Codex CLI, OpenCode, Gemini CLI and DeepSeek Harness (DSH).
 *   4. Runs the doctor health check from the installed copy and prints a
 *      summary (unless --no-doctor). MCP setups also get an offline stdio
 *      tools/list handshake check.
 *   5. Prints what to do next (talk to your agent; optional keys).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { upsertTomlMcp, removeTomlMcp } from "./setup-toml.mjs";
export { upsertTomlMcp, removeTomlMcp };

const NAME = "easy-websearch";
const CLIENT_IDS = ["claude-code", "claude-desktop", "cursor", "codex", "opencode", "gemini", "dsh"];
const REQUIRED_MCP_TOOLS = ["web_search", "read_page", "deep_research", "engine_status"];
const OPTIONAL_KEYS = [
  "BRAVE_API_KEY", "TAVILY_API_KEY", "SERPER_API_KEY", "EXA_API_KEY",
  "FIRECRAWL_API_KEY", "BOCHA_API_KEY", "METASO_API_KEY", "LINKUP_API_KEY",
  "OLLAMA_API_KEY",
];

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const skillRoot = path.resolve(scriptDir, ".."); // the folder to install

const help = () => {
  console.log(`Usage: node scripts/setup.mjs [options]

  (no mode flag)        install the Skill into detected agent dirs
  --mcp                 configure detected MCP clients (no Skill copy)
  --all                 install the Skill AND configure MCP clients
  --client <id[,id]>    explicit MCP client(s), repeatable
                        (${CLIENT_IDS.join(", ")})
  --uninstall           remove the Skill and the MCP entry
  --list                zero-write preview: dirs, clients, runtime/env
  --dir <skills-dir>    explicit Skill target (repeatable)
  --no-doctor           skip the post-install network doctor probe

MCP setups run a fast offline stdio tools/list handshake on server.mjs.
`);
};

/** True only when this file is executed directly (safe to import in tests). */
export function isEntryScript(moduleUrl) {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(moduleUrl));
  }
}

const isDir = (p) => {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
};
const isFile = (p) => {
  try { return fs.statSync(p).isFile(); } catch { return false; }
};

function resolveClientHome(home, value, fallback) {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw) return path.join(home, fallback);
  if (raw === "~") return home;
  if (raw.startsWith("~/") || raw.startsWith("~\\")) return path.join(home, raw.slice(2));
  return path.resolve(raw);
}

// ------------------------------------------------------- skill candidates ----
export function skillCandidates({ home, xdgConfig, cwd, dshHome, codexHome }) {
  const xdg = xdgConfig || path.join(home, ".config");
  const root = cwd || process.cwd();
  const dsh = resolveClientHome(home, dshHome, ".dsh");
  const codex = resolveClientHome(home, codexHome, ".codex");
  return [
    { dir: path.join(home, ".claude", "skills"), who: "Claude Code (user)" },
    { dir: path.join(home, ".agents", "skills"), who: "Agent Skills standard (user)" },
    { dir: path.join(codex, "skills"), who: "Codex CLI (user)" },
    { dir: path.join(home, ".pi", "agent", "skills"), who: "Pi Coding Agent (user)" },
    { dir: path.join(xdg, "opencode", "skills"), who: "OpenCode (user)" },
    { dir: path.join(home, ".cursor", "skills"), who: "Cursor (user)" },
    { dir: path.join(home, ".gemini", "skills"), who: "Gemini CLI (user)" },
    { dir: path.join(dsh, "skills"), who: "DeepSeek Harness (user)" },
    { dir: path.join(root, ".claude", "skills"), who: "Claude Code (project)" },
    { dir: path.join(root, ".agents", "skills"), who: "Agent Skills standard (project)" },
    { dir: path.join(root, ".dsh", "skills"), who: "DeepSeek Harness (project)" },
  ];
}

function detectSkillDirs(candidates, codexSkillDir) {
  const seen = new Set();
  const detected = [];
  for (const c of candidates) {
    if (c.dir !== codexSkillDir && !isDir(c.dir)) continue;
    const key = path.resolve(c.dir);
    if (seen.has(key)) continue;
    seen.add(key);
    detected.push(c);
  }
  return detected;
}

// --------------------------------------------------------- MCP clients ----
export function mcpClientSpecs({ home, xdgConfig, appData, platform, dshHome, codexHome }) {
  const xdg = xdgConfig || path.join(home, ".config");
  const app = appData || path.join(home, "AppData", "Roaming");
  const dsh = resolveClientHome(home, dshHome, ".dsh");
  const codex = resolveClientHome(home, codexHome, ".codex");
  const claudeDesktop = platform === "win32"
    ? path.join(app, "Claude", "claude_desktop_config.json")
    : platform === "darwin"
      ? path.join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json")
      : path.join(xdg, "Claude", "claude_desktop_config.json");
  return [
    {
      id: "claude-code", name: "Claude Code",
      path: path.join(home, ".claude.json"),
      readyDir: path.join(home, ".claude"),
      skillDir: path.join(home, ".claude", "skills"),
      format: "json", rootKey: "mcpServers",
    },
    {
      id: "claude-desktop", name: "Claude Desktop",
      path: claudeDesktop,
      readyDir: path.dirname(claudeDesktop),
      format: "json", rootKey: "mcpServers",
    },
    {
      id: "cursor", name: "Cursor",
      path: path.join(home, ".cursor", "mcp.json"),
      readyDir: path.join(home, ".cursor"),
      skillDir: path.join(home, ".cursor", "skills"),
      format: "json", rootKey: "mcpServers",
    },
    {
      id: "codex", name: "Codex CLI",
      path: path.join(codex, "config.toml"),
      readyDir: codex,
      skillDir: path.join(codex, "skills"),
      format: "toml", rootKey: "mcp_servers",
    },
    {
      id: "opencode", name: "OpenCode",
      path: path.join(xdg, "opencode", "opencode.json"),
      readyDir: path.join(xdg, "opencode"),
      skillDir: path.join(xdg, "opencode", "skills"),
      format: "json", rootKey: "mcp",
    },
    {
      id: "gemini", name: "Gemini CLI",
      path: path.join(home, ".gemini", "settings.json"),
      readyDir: path.join(home, ".gemini"),
      skillDir: path.join(home, ".gemini", "skills"),
      format: "json", rootKey: "mcpServers",
    },
    {
      id: "dsh", name: "DeepSeek Harness",
      path: path.join(dsh, "cordis.patch.yml"),
      readyDir: dsh,
      skillDir: path.join(dsh, "skills"),
      format: "dsh-yaml", rootKey: "insert",
    },
  ];
}

// Selected MCP clients use their own Skill directories. This avoids reporting
// a successful install into a different agent's discovered path.
function selectedSkillTargets(targets, candidates) {
  const candidateByDir = new Map(candidates.map((candidate) => [path.resolve(candidate.dir), candidate]));
  const seen = new Set();
  const selected = [];
  for (const target of targets) {
    if (!target.skillDir) continue;
    const key = path.resolve(target.skillDir);
    if (seen.has(key)) continue;
    seen.add(key);
    selected.push(candidateByDir.get(key) || { dir: target.skillDir, who: `${target.name} (user)` });
  }
  return selected;
}

/** Only clients whose config file exists or whose parent dir is ready. */
export function detectMcpClients(options) {
  const detected = [];
  for (const spec of mcpClientSpecs(options)) {
    const exists = isFile(spec.path);
    const dirReady = isDir(spec.readyDir);
    if (!exists && !dirReady) continue;
    detected.push({
      id: spec.id,
      name: spec.name,
      path: spec.path,
      configPath: spec.path,
      format: spec.format,
      rootKey: spec.rootKey,
      exists,
      dirReady,
      present: true,
      status: exists ? "exists" : "dir-ready",
    });
  }
  return detected;
}

// -------------------------------------------------------- JSON helpers ----
function parseJsonObject(rawText) {
  const text = String(rawText ?? "").replace(/^\uFEFF/, "");
  if (!text.trim()) return {};
  let obj;
  try {
    obj = JSON.parse(text);
  } catch (e) {
    throw new Error(`invalid JSON: ${e.message}`);
  }
  if (obj === null || typeof obj !== "object" || Array.isArray(obj)) {
    throw new Error("invalid JSON: top-level value must be an object");
  }
  return obj;
}

const jsonObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const remoteMcpTypes = new Set(["remote", "http", "sse", "streamable-http"]);

function nestedMcpServers(root, rootKey) {
  if (rootKey !== "mcp" || !Object.hasOwn(root, "servers")) return undefined;
  const servers = root.servers;
  if (!jsonObject(servers)) throw new Error('invalid config: "mcp.servers" must be an object');
  // OpenCode also accepts a flat MCP entry whose server name is literally "servers".
  if (typeof servers.type === "string" || typeof servers.enabled === "boolean") return undefined;
  return servers;
}

export function upsertJsonMcp(rawText, { rootKey, name, entry }) {
  const obj = parseJsonObject(rawText);
  if (!Object.hasOwn(obj, rootKey)) obj[rootKey] = {};
  const root = obj[rootKey];
  if (!jsonObject(root)) {
    throw new Error(`invalid config: "${rootKey}" must be an object`);
  }
  const nested = nestedMcpServers(root, rootKey);
  const servers = nested || root;
  const old = Object.hasOwn(servers, name) ? servers[name] : name !== "servers" ? root[name] : undefined;
  const previous = jsonObject(old) ? old : {};
  const next = { ...previous, ...entry };
  const urls = ["url", "httpUrl", "sseUrl"];
  if (Object.hasOwn(entry, "command") &&
      (remoteMcpTypes.has(previous.type) || remoteMcpTypes.has(previous.transport) || urls.some(key => Object.hasOwn(previous, key)))) {
    for (const key of [...urls, "headers", "oauth", "transport"]) delete next[key];
    if (!Object.hasOwn(entry, "type") && remoteMcpTypes.has(previous.type)) delete next.type;
  }
  if (nested) {
    if (typeof previous.enabled === "boolean" && !Object.hasOwn(next, "disabled")) next.disabled = !previous.enabled;
    delete next.enabled;
    if (name !== "servers") delete root[name];
  } else if (rootKey === "mcp" && typeof previous.enabled === "boolean") {
    next.enabled = previous.enabled;
  }
  servers[name] = next;
  return JSON.stringify(obj, null, 2) + "\n";
}

export function removeJsonMcp(rawText, { rootKey, name }) {
  const obj = parseJsonObject(rawText);
  const root = obj[rootKey];
  if (!jsonObject(root)) {
    return { changed: false, text: rawText };
  }
  const nested = nestedMcpServers(root, rootKey);
  let changed = false;
  for (const servers of nested ? (name === "servers" ? [nested] : [nested, root]) : [root]) {
    if (!Object.hasOwn(servers, name)) continue;
    delete servers[name];
    changed = true;
  }
  return { changed, text: changed ? JSON.stringify(obj, null, 2) + "\n" : rawText };
}

// Shared by the DSH YAML editor.
const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function splitLines(text) {
  if (!text) return [];
  return text.match(/[^\n]*\n|[^\n]+$/g) || [];
}

// --------------------------------------------------- DSH cordis.patch.yml ----
const DSH_MCP_PLUGIN = "@deepseek-ai/dsh-mcp-client";

function yamlQuote(value) {
  return `"${String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function dshEntryLines(name, command, args, indent = 4) {
  const p = " ".repeat(indent);
  const lines = [
    `${p}- id: mcp-${name}`,
    `${p}  name: ${yamlQuote(DSH_MCP_PLUGIN)}`,
    `${p}  config:`,
    `${p}    serverName: ${name}`,
    `${p}    transport: stdio`,
    `${p}    command: ${/^[A-Za-z0-9._/@-]+$/.test(command) ? command : yamlQuote(command)}`,
    `${p}    args:`,
  ];
  for (const arg of args) lines.push(`${p}      - ${yamlQuote(arg)}`);
  return lines;
}

function dshPatchBlockLines(name, command, args) {
  return ["- insert:", ...dshEntryLines(name, command, args, 4)];
}

function stripEol(line) {
  return line.replace(/\r?\n$/, "");
}

function isYamlBlankOrComment(line) {
  return /^\s*(?:#.*)?$/.test(stripEol(line));
}

function isYamlDocMarker(line) {
  return /^(?:---|\.\.\.)\s*(?:#.*)?$/.test(stripEol(line));
}

function isEmptyYamlListLine(line) {
  return /^\s*\[\s*\]\s*(?:#.*)?$/.test(stripEol(line));
}

function validateDshPatchLines(lines) {
  let emptyListIdx = -1;
  let seqCount = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = stripEol(lines[i]);
    if (isYamlBlankOrComment(line) || isYamlDocMarker(line)) continue;
    if (isEmptyYamlListLine(line) && seqCount === 0 && emptyListIdx < 0) {
      emptyListIdx = i;
      continue;
    }
    if (emptyListIdx >= 0) {
      throw new Error("invalid YAML: unexpected content after empty sequence []");
    }
    if (/^-(?:\s|$)/.test(line)) {
      seqCount++;
      continue;
    }
    if (/^\s/.test(line)) {
      if (seqCount === 0) {
        throw new Error("invalid YAML: top-level value must be a sequence");
      }
      continue;
    }
    throw new Error("invalid YAML: top-level value must be a sequence");
  }
  return { emptyListIdx, seqCount };
}

function dshTopLevelItems(lines) {
  const items = [];
  for (let i = 0; i < lines.length; i++) {
    if (!/^-(?:\s|$)/.test(stripEol(lines[i]))) continue;
    let end = i + 1;
    while (end < lines.length && !/^-(?:\s|$)/.test(stripEol(lines[end])) && !isYamlDocMarker(lines[end])) {
      end++;
    }
    let bodyEnd = end;
    while (bodyEnd > i + 1 && isYamlBlankOrComment(lines[bodyEnd - 1])) bodyEnd--;
    items.push({ start: i, end, bodyEnd });
  }
  return items;
}

function dshInsertChildren(lines, item) {
  if (!/^-\s+insert\s*:\s*(?:#.*)?$/.test(stripEol(lines[item.start]))) return null;
  let childIndent = -1;
  for (let i = item.start + 1; i < item.bodyEnd; i++) {
    if (isYamlBlankOrComment(lines[i])) continue;
    const m = stripEol(lines[i]).match(/^(\s+)-(?:\s|$)/);
    if (!m) return null;
    childIndent = m[1].length;
    break;
  }
  if (childIndent < 0) return [];
  const children = [];
  for (let i = item.start + 1; i < item.bodyEnd; i++) {
    const m = stripEol(lines[i]).match(/^(\s+)-(?:\s|$)/);
    if (!m || m[1].length !== childIndent) continue;
    let end = i + 1;
    while (end < item.bodyEnd) {
      if (!isYamlBlankOrComment(lines[end])) {
        const s = stripEol(lines[end]);
        const ind = s.match(/^(\s*)/)[1].length;
        if (ind < childIndent) break;
        if (ind === childIndent && /^\s+-(?:\s|$)/.test(s)) break;
      }
      end++;
    }
    let bodyEnd = end;
    while (bodyEnd > i + 1 && isYamlBlankOrComment(lines[bodyEnd - 1])) bodyEnd--;
    children.push({ start: i, end, bodyEnd, indent: childIndent });
  }
  return children;
}

function dshChildMatchesId(lines, child, entryId) {
  const pat = escapeRegExp(entryId);
  const valRe = `(?:${pat}|"${pat}"|'${pat}')`;
  const firstRe = new RegExp(`^\\s+-\\s+id\\s*:\\s*${valRe}\\s*(?:#.*)?$`);
  if (firstRe.test(stripEol(lines[child.start]))) return true;
  const propIndent = child.indent + 2;
  const propRe = new RegExp(`^\\s{${propIndent}}id\\s*:\\s*${valRe}\\s*(?:#.*)?$`);
  for (let i = child.start + 1; i < child.bodyEnd; i++) {
    if (propRe.test(stripEol(lines[i]))) return true;
  }
  return false;
}

function findDshMcpEntry(lines, name) {
  const entryId = `mcp-${name}`;
  for (const item of dshTopLevelItems(lines)) {
    const children = dshInsertChildren(lines, item);
    if (!children) continue;
    for (const child of children) {
      if (dshChildMatchesId(lines, child, entryId)) {
        return { item, child, siblingCount: children.length - 1 };
      }
    }
  }
  return null;
}

export function upsertDshYamlMcp(rawText, { name, command, args }) {
  const text = String(rawText ?? "").replace(/^\uFEFF/, "");
  const lines = splitLines(text);
  const { emptyListIdx, seqCount } = validateDshPatchLines(lines);
  const found = findDshMcpEntry(lines, name);
  if (found) {
    const replacement = dshEntryLines(name, command, args, found.child.indent)
      .map((line) => line + "\n");
    return [
      ...lines.slice(0, found.child.start),
      ...replacement,
      ...lines.slice(found.child.bodyEnd),
    ].join("");
  }
  const block = dshPatchBlockLines(name, command, args).map((line) => line + "\n");
  if (emptyListIdx >= 0) {
    return [
      ...lines.slice(0, emptyListIdx),
      ...block,
      ...lines.slice(emptyListIdx + 1),
    ].join("");
  }
  if (seqCount === 0) {
    if (!text.trim()) return block.join("");
    let out = text;
    if (!out.endsWith("\n")) out += "\n";
    return out + block.join("");
  }
  let out = text;
  if (!out.endsWith("\n")) out += "\n";
  if (!out.endsWith("\n\n")) out += "\n";
  return out + block.join("");
}

export function removeDshYamlMcp(rawText, { name }) {
  const text = String(rawText ?? "").replace(/^\uFEFF/, "");
  const lines = splitLines(text);
  validateDshPatchLines(lines);
  const found = findDshMcpEntry(lines, name);
  if (!found) return { changed: false, text: rawText };
  let nextLines;
  if (found.siblingCount > 0) {
    nextLines = [
      ...lines.slice(0, found.child.start),
      ...lines.slice(found.child.bodyEnd),
    ];
  } else {
    nextLines = [
      ...lines.slice(0, found.item.start),
      ...lines.slice(found.item.bodyEnd),
    ];
    if (lines.slice(0, found.item.start).every((l) => isYamlBlankOrComment(l) || isYamlDocMarker(l))) {
      while (nextLines.length && /^\s*\r?\n$/.test(nextLines[0])) nextLines.shift();
    }
  }
  let out = nextLines.join("");
  if (dshTopLevelItems(splitLines(out)).length === 0) {
    if (!out.trim()) {
      out = "[]\n";
    } else {
      if (!out.endsWith("\n")) out += "\n";
      out += "[]\n";
    }
  }
  return { changed: true, text: out };
}

// ----------------------------------------------------------- env summary ----
function probeVersion(commands) {
  for (const [cmd, args] of commands) {
    const run = spawnSync(cmd, args, { encoding: "utf8", timeout: 10000 });
    if (run.error || run.status !== 0) continue;
    const text = `${run.stdout || ""}${run.stderr || ""}`.trim();
    if (!text) continue;
    return text.replace(/^Python\s+/i, "").replace(/^Node\.?js\s+/i, "");
  }
  return "not found";
}

function proxyActive() {
  return ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"]
    .some((key) => (process.env[key] || "").trim() !== "");
}

function configuredKeyCount() {
  return OPTIONAL_KEYS.filter((key) => (process.env[key] || "").trim() !== "").length;
}

function printRuntimeSummary() {
  const nodeVersion = process.version;
  const pythonCommands = process.platform === "win32" ? ["python", "python3"] : ["python3", "python"];
  const pythonVersion = probeVersion(pythonCommands.map(command => [command, ["--version"]]));
  console.log("Runtime & environment:");
  console.log(`  Node: ${nodeVersion}`);
  console.log(`  Python: ${pythonVersion}`);
  console.log(`  Proxy active: ${proxyActive() ? "yes" : "no"}`);
  console.log(`  Optional API keys configured: ${configuredKeyCount()} / ${OPTIONAL_KEYS.length} (values never printed)`);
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
  const directory = fs.statSync(src).isDirectory();
  const existing = fs.lstatSync(dest, { throwIfNoEntry: false });
  if (existing && !(directory ? existing.isDirectory() : existing.isFile())) {
    throw new Error(`cannot copy over ${dest}: incompatible file type`);
  }
  if (directory) {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        copyEntry(path.join(src, entry.name), path.join(dest, entry.name));
      } else {
        if (SKIP_FILE.test(entry.name)) continue;
        copyEntry(path.join(src, entry.name), path.join(dest, entry.name));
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

function installSkill(dirs, detected, candidates, selectedTargets) {
  let targets;
  if (dirs.length) {
    targets = [...new Set(dirs)].map((d) => ({ dir: d, who: "explicit --dir" }));
  } else if (selectedTargets.length) {
    targets = selectedTargets;
  } else if (detected.length) {
    targets = detected;
  } else {
    const fallback = candidates[0];
    console.log(`No agent skill directories found — using ${fallback.dir} (${fallback.who}).`);
    targets = [fallback];
  }

  console.log(`Installing ${NAME} from ${skillRoot}\n`);
  const changes = [];
  const locks = new Set();
  let dest;
  try {
    // Stage every requested copy before replacing any live directory.
    for (const t of targets) {
      dest = path.join(t.dir, NAME);
      if (samePlace(skillRoot, dest)) {
        console.log(`  – ${dest}  (this IS the source copy — skipped)`);
        continue;
      }
      fs.mkdirSync(t.dir, { recursive: true });
      const lock = path.join(fs.realpathSync(t.dir), `.${NAME}.install-lock`);
      if (locks.has(lock)) continue;
      try { fs.mkdirSync(lock); }
      catch (error) {
        if (error.code !== "EEXIST") throw error;
        throw new Error(`installation lock already exists at ${lock}. After confirming no installer is running, remove the empty lock directory and retry.`);
      }
      locks.add(lock);

      const work = fs.mkdtempSync(path.toNamespacedPath(path.join(t.dir, `.${NAME}-install-`)));
      const next = path.join(work, "next");
      const backup = path.join(work, "previous");
      const change = { dest, who: t.who, work, next, backup, existed: false };
      changes.push(change);
      const existing = fs.lstatSync(dest, { throwIfNoEntry: false });
      if (existing) {
        if (!existing.isDirectory() || existing.isSymbolicLink()) {
          throw new Error("existing installation is not a regular directory");
        }
        change.existed = true;
        // Overlay the published files on a copy of the old tree so extra files
        // and a conflicting destination type keep their existing meaning.
        fs.cpSync(dest, next, {
          recursive: true, verbatimSymlinks: true, preserveTimestamps: true,
          // Node's native recursive copy can crash on Windows Unicode paths.
          // A filter selects the traversal that copies each entry separately.
          filter: process.platform === "win32" ? () => true : undefined,
        });
      }
      install(skillRoot, next);
    }
    for (const change of changes) {
      dest = change.dest;
      if (change.existed) {
        fs.renameSync(dest, change.backup);
        change.backedUp = true;
      }
      fs.renameSync(change.next, dest);
      change.published = true;
    }
    for (const change of changes) {
      console.log(`  ✓ ${change.dest}  (${change.existed ? "updated" : "installed"})  [${change.who}]`);
    }
    return changes.map((change) => change.dest);
  } catch (error) {
    console.error(`  ✗ ${dest}  FAILED: ${error.message}`);
    for (const change of changes.reverse()) {
      try {
        if (change.published) fs.renameSync(change.dest, change.next);
        if (change.backedUp) fs.renameSync(change.backup, change.dest);
      } catch (restoreError) {
        change.keep = true;
        console.error(`  ✗ Could not restore ${change.dest}: ${restoreError.message}. Recovery files: ${change.work}`);
      }
    }
    return null;
  } finally {
    for (const change of changes) {
      if (change.keep) continue;
      try { fs.rmSync(change.work, { recursive: true, force: true }); }
      catch (error) { console.error(`  Could not remove ${change.work}: ${error.message}`); }
    }
    for (const lock of locks) {
      try { fs.rmdirSync(lock); }
      catch (error) { console.error(`  Could not release ${lock}: ${error.message}`); }
    }
  }
}

// --------------------------------------------------------------- MCP I/O ---
function mcpEntry(spec, serverPath) {
  if (spec.id === "opencode") {
    return { type: "local", command: ["node", serverPath], enabled: true };
  }
  return { command: "node", args: [serverPath] };
}

function readMcpConfig(file) {
  const entry = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!entry) return { file, raw: "", existed: false };
  const target = entry.isSymbolicLink() ? fs.realpathSync(file) : file;
  if (!fs.statSync(target).isFile()) throw new Error("configuration path must be a regular file");
  const bytes = fs.readFileSync(target);
  const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  return { file: target, raw, existed: true };
}

function backupAndWrite({ file, raw, existed }, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lock = `${file}.easy-websearch.lock`;
  fs.mkdirSync(lock, { mode: 0o700 });
  const candidate = path.join(lock, "config");
  const backup = path.join(lock, "backup");
  try {
    const current = readMcpConfig(file);
    if (current.file !== file || current.existed !== existed || current.raw !== raw) {
      throw new Error("configuration changed during setup; retry with the current file");
    }
    const mode = existed ? fs.statSync(file).mode & 0o777 : 0o600;
    fs.writeFileSync(candidate, text, { flag: "wx", mode });
    if (existed) {
      fs.chmodSync(candidate, mode);
      fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
      fs.renameSync(backup, `${file}.bak`);
    }
    fs.renameSync(candidate, file);
  } finally {
    for (const tempFile of [candidate, backup]) {
      try { fs.unlinkSync(tempFile); } catch (error) {
        if (error.code !== "ENOENT") console.error(`  Could not remove ${tempFile}: ${error.message}`);
      }
    }
    try { fs.rmdirSync(lock); } catch (error) { console.error(`  Could not release ${lock}: ${error.message}`); }
  }
}

function configureMcp(specs, serverPathFor) {
  let failed = 0;
  let changed = 0;
  const configuredPaths = new Set();
  for (const spec of specs) {
    const file = spec.path;
    const serverPathOs = serverPathFor(spec);
    const serverPath = serverPathOs.replace(/\\/g, "/");
    try {
      const config = readMcpConfig(file);
      const { raw, existed } = config;
      let next;
      if (spec.format === "toml") {
        next = upsertTomlMcp(raw, { name: NAME, command: "node", args: [serverPath] });
      } else if (spec.format === "dsh-yaml") {
        next = upsertDshYamlMcp(raw, { name: NAME, command: "node", args: [serverPath] });
      } else {
        next = upsertJsonMcp(raw, {
          rootKey: spec.rootKey,
          name: NAME,
          entry: mcpEntry(spec, serverPath),
        });
      }
      if (existed && next === raw) {
        configuredPaths.add(serverPathOs);
        console.log(`  ✓ ${spec.name}  ${file}  (already configured)`);
        continue;
      }
      backupAndWrite(config, next);
      configuredPaths.add(serverPathOs);
      changed++;
      console.log(`  ✓ ${spec.name}  ${file}  (${existed ? "updated" : "created"})`
        + (existed ? ` · backup: ${config.file}.bak` : ""));
    } catch (e) {
      console.error(`  ✗ ${spec.name}  ${file}  FAILED: ${e.message}`);
      failed++;
    }
  }
  return { changed, failed, configuredPaths };
}

function uninstallMcp(specs) {
  let failed = 0;
  let changed = 0;
  for (const spec of specs) {
    const file = spec.path;
    try {
      const config = readMcpConfig(file);
      if (!config.existed) {
        console.log(`  – ${spec.name}  ${file}  (not found)`);
        continue;
      }
      const result = spec.format === "toml"
        ? removeTomlMcp(config.raw, { name: NAME })
        : spec.format === "dsh-yaml"
          ? removeDshYamlMcp(config.raw, { name: NAME })
          : removeJsonMcp(config.raw, { rootKey: spec.rootKey, name: NAME });
      if (!result.changed) {
        console.log(`  – ${spec.name}  ${file}  (no ${NAME} entry)`);
        continue;
      }
      backupAndWrite(config, result.text);
      changed++;
      console.log(`  ✓ ${spec.name}  ${file}  (removed) · backup: ${config.file}.bak`);
    } catch (e) {
      console.error(`  ✗ ${spec.name}  ${file}  FAILED: ${e.message}`);
      failed++;
    }
  }
  return { changed, failed };
}

// ----------------------------------------------------------- verification ---
function runDoctor(installRoot) {
  console.log("\nVerifying with doctor...\n");
  const isPy = process.argv[1]?.endsWith(".py");
  const doctorBin = isPy ? "python3" : process.execPath;
  const doctorScript = path.join(installRoot, "scripts", isPy ? "doctor.py" : "doctor.mjs");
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

function checkMcpHandshake(serverPath) {
  const requests = [
    {
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: {
        protocolVersion: "2024-11-05", capabilities: {},
        clientInfo: { name: "setup", version: "1" },
      },
    },
    { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
  ].map((m) => JSON.stringify(m)).join("\n") + "\n";
  const run = spawnSync(process.execPath, [serverPath], {
    input: requests, encoding: "utf8", timeout: 15000,
  });
  if (run.error) return { ok: false, error: run.error.message };
  const msgs = (run.stdout || "").split("\n").filter(Boolean).map((line) => {
    try { return JSON.parse(line); } catch { return null; }
  }).filter(Boolean);
  const list = msgs.find((m) => m.id === 2 && m.result && Array.isArray(m.result.tools));
  if (!list) return { ok: false, error: "no tools/list response" };
  const names = list.result.tools.map((t) => t.name);
  const missing = REQUIRED_MCP_TOOLS.filter((n) => !names.includes(n));
  return { ok: missing.length === 0, count: names.length, missing };
}

function reportMcpHandshake(serverPath) {
  const result = checkMcpHandshake(serverPath);
  if (result.ok) {
    console.log(`  ✓ MCP handshake: ${result.count} tools respond (${REQUIRED_MCP_TOOLS.join(", ")})\n`);
    return true;
  }
  const reason = result.error || `missing ${result.missing.join(", ")}`;
  console.error(`  ✗ MCP handshake failed: ${reason}\n`);
  return false;
}

// ------------------------------------------------------------------ list ---
function printList({ candidates, detected, dirs, clientSpecs, clients, mcpDetected }) {
  console.log("Detected agent skill directories:");
  for (const c of detected) console.log(`  ${c.dir}  (${c.who})`);
  if (!detected.length) console.log("  (none found — setup will default to ~/.claude/skills)");
  if (dirs.length) console.log("Explicit --dir targets:", dirs.join(", "));

  console.log("\nDetected MCP clients:");
  for (const c of mcpDetected) {
    console.log(`  ${c.name}  ${c.path}  (${c.status})`);
  }
  if (!mcpDetected.length) console.log("  (none found — use --client to configure one explicitly)");
  if (clients.length) console.log("Explicit --client targets:", clients.join(", "));
  else if (clientSpecs.length && !mcpDetected.length) {
    console.log("  Available clients:", CLIENT_IDS.join(", "));
  }

  console.log("");
  printRuntimeSummary();
}

// ------------------------------------------------------------------- cli ---
function parseArgs(argv) {
  const opts = {
    dirs: [], clients: [], list: false, noDoctor: false,
    mcp: false, all: false, uninstall: false,
  };
  const addClients = (value) => {
    for (const part of String(value).split(",")) {
      const id = part.trim();
      if (id && !opts.clients.includes(id)) opts.clients.push(id);
    }
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") return { help: true };
    if (arg === "--list") { opts.list = true; continue; }
    if (arg === "--no-doctor") { opts.noDoctor = true; continue; }
    if (arg === "--mcp") { opts.mcp = true; continue; }
    if (arg === "--all") { opts.all = true; continue; }
    if (arg === "--uninstall") { opts.uninstall = true; continue; }
    if (arg === "--dir" || arg.startsWith("--dir=")) {
      const value = arg === "--dir" ? argv[++i] : arg.slice("--dir=".length);
      if (!value || value.startsWith("-")) {
        console.error("Missing value for --dir");
        process.exit(2);
      }
      opts.dirs.push(path.resolve(value));
      continue;
    }
    if (arg === "--client" || arg.startsWith("--client=")) {
      const value = arg === "--client" ? argv[++i] : arg.slice("--client=".length);
      if (!value || value.startsWith("-")) {
        console.error("Missing value for --client");
        process.exit(2);
      }
      addClients(value);
      continue;
    }
    console.error(`Unknown argument: ${arg}\nRun with --help for details.`);
    process.exit(2);
  }
  return opts;
}

function validateClients(clients) {
  for (const id of clients) {
    if (CLIENT_IDS.includes(id)) continue;
    console.error(`Unknown client: ${id}`);
    console.error(`Valid clients: ${CLIENT_IDS.join(", ")}`);
    process.exit(2);
  }
}

function resolveClientTargets(specs, mcpDetected, clients) {
  if (clients.length) return specs.filter((s) => clients.includes(s.id));
  // Detection returns a reduced display object. Resolve it back to the complete
  // client spec so installation can still use fields such as skillDir.
  const detectedIds = new Set(mcpDetected.map((spec) => spec.id));
  return specs.filter((spec) => detectedIds.has(spec.id));
}

function uninstallSkill(dirs, detected) {
  const targets = dirs.length
    ? [...new Set(dirs)].map((d) => ({ dir: d, who: "explicit --dir" }))
    : detected;
  let failed = 0;
  for (const t of targets) {
    const dest = path.join(t.dir, NAME);
    if (samePlace(skillRoot, dest)) {
      console.log(`  – ${dest}  (this IS the source copy — skipped)`);
      continue;
    }
    try {
      if (!fs.lstatSync(dest, { throwIfNoEntry: false })) {
        console.log(`  – ${dest}  (not installed)`);
        continue;
      }
      fs.rmSync(dest, { recursive: true });
      console.log(`  ✓ ${dest}  (removed)  [${t.who}]`);
    } catch (e) {
      failed++;
      console.error(`  ✗ ${dest}  FAILED: ${e.message}`);
    }
  }
  return failed;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) { help(); return; }
  validateClients(opts.clients);

  const home = os.homedir();
  const xdgConfig = process.env.XDG_CONFIG_HOME || path.join(home, ".config");
  const appData = process.env.APPDATA || path.join(home, "AppData", "Roaming");
  const dshHome = process.env.DSH_HOME || "";
  const codexHome = process.env.CODEX_HOME || "";
  const platform = process.platform;
  const candidates = skillCandidates({ home, xdgConfig, cwd: process.cwd(), dshHome, codexHome });
  const detected = detectSkillDirs(candidates);
  const clientOptions = { home, xdgConfig, appData, platform, dshHome, codexHome };
  const clientSpecs = mcpClientSpecs(clientOptions);
  const mcpDetected = detectMcpClients(clientOptions);

  if (opts.list) {
    printList({ candidates, detected, dirs: opts.dirs, clientSpecs, clients: opts.clients, mcpDetected });
    return;
  }

  const wantsMcp = opts.mcp || opts.all || opts.clients.length > 0;
  const uninstallAll = opts.uninstall && !opts.mcp;
  const mode = opts.uninstall
    ? (uninstallAll ? "uninstall-all" : "uninstall-mcp")
    : opts.all
      ? "all"
      : opts.mcp || opts.clients.length > 0
        ? "mcp"
        : "skill";

  const targets = resolveClientTargets(clientSpecs, mcpDetected, opts.clients);
  // Explicit --client targets use their native Skill directories even when
  // those directories do not exist yet.
  const selectedSkills = mode === "all" && !opts.dirs.length && targets.length
    ? selectedSkillTargets(targets, candidates)
    : [];
  let failed = 0;

  if (mode === "uninstall-all") {
    console.log(`Uninstalling ${NAME}\n`);
    console.log("Skill directories:");
    failed += uninstallSkill(opts.dirs, detected);
    console.log("\nMCP clients:");
    failed += uninstallMcp(targets).failed;
    console.log(failed ? `\nUninstall finished with ${failed} error(s). Review the errors and retry.`
      : "\nDone. Restart any MCP client you removed the server from.");
    process.exit(failed ? 1 : 0);
  }
  if (mode === "uninstall-mcp") {
    console.log(`Removing ${NAME} from MCP configs\n`);
    failed += uninstallMcp(targets).failed;
    console.log(failed ? `\nUninstall finished with ${failed} error(s). Review the errors and retry.`
      : "\nDone. Restart any MCP client you removed the server from.");
    process.exit(failed ? 1 : 0);
  }

  let installed = [];
  if (mode === "skill" || mode === "all") {
    installed = installSkill(opts.dirs, detected, candidates, selectedSkills);
    if (!installed) {
      process.exitCode = 1;
      return;
    }
    if (!installed.length) {
      if (mode === "all") {
        console.log("The Skill target is the source tree. MCP entries will use it directly.");
      } else {
        console.error("\nNothing was installed (source == target).");
        process.exit(1);
      }
    }
  }

  if (wantsMcp) {
    if (!targets.length) {
      console.log(`\nNo MCP clients detected — skipped MCP configuration.`);
      console.log(`Available clients: ${CLIENT_IDS.join(", ")} (use --client to pick one).`);
    } else {
      const serverPathOs = path.join(installed[0] || skillRoot, "server.mjs");
      const serverPathFor = (spec) => mode === "all" && !opts.dirs.length && spec.skillDir
        ? path.join(spec.skillDir, NAME, "server.mjs")
        : serverPathOs;
      console.log("\nConfiguring MCP clients\n");
      const result = configureMcp(targets, serverPathFor);
      failed += result.failed;
      console.log("");
      for (const serverPath of result.configuredPaths) {
        if (!reportMcpHandshake(serverPath)) failed++;
      }
    }
  }

  if (mode === "skill" || mode === "all") {
    if (opts.noDoctor) {
      console.log("\nSkipping doctor (--no-doctor). Run it later: node scripts/doctor.mjs\n");
    } else {
      runDoctor(installed[0] || skillRoot);
    }
  }

  if (failed) {
    console.error(`\nFinished with ${failed} setup error(s). Review the errors and re-run setup.`);
    process.exit(1);
  }

  if (mode === "mcp") {
    if (!targets.length) {
      console.log("Nothing to configure. Re-run with --client <id> to pick a client.");
      return;
    }
    console.log(`Done. Restart your MCP client to pick up ${NAME}.\n`
      + `Quick check without install: npx -y easy-websearch mcp-serve`);
    return;
  }

  console.log(`Done. Now just talk to your agent — no configuration needed:
  "帮我查一下 rust async runtime 的最新资料"
  "search for the latest webgpu news"
  "读一下这个网页的内容: https://..."

Optional upgrades (never required): set BRAVE_API_KEY, TAVILY_API_KEY,
SERPER_API_KEY, EXA_API_KEY, FIRECRAWL_API_KEY, BOCHA_API_KEY, METASO_API_KEY,
LINKUP_API_KEY, or OLLAMA_API_KEY — engines join automatically.
Troubleshooting: README "Troubleshooting" section, or node scripts/doctor.mjs`);
}

if (isEntryScript(import.meta.url)) main();
