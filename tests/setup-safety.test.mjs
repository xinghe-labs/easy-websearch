import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "../scripts/vendor/smol-toml/parse.js";

const name = "easy-websearch";
const repo = fileURLToPath(new URL("../", import.meta.url));
const scratch = fs.realpathSync(os.tmpdir());
const temp = fs.mkdtempSync(path.join(scratch, "ews-setup-safety-"));
const python = process.argv[2];
const runtimes = [["Node", process.execPath, []]];
if (python) runtimes.push(["Python", python, ["-B"]]);

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

const read = (file) => fs.readFileSync(file, "utf8");

function restoreFixture(root) {
  const first = path.join(root, "测试 first");
  const second = path.join(root, "second");
  const left = path.join(first, name);
  const right = path.join(second, name);
  const realLeft = path.join(left, "bin", "cli.mjs");
  const realRight = path.join(right, "bin", "cli.mjs");
  write(realLeft, "old first");
  write(realRight, "old second");
  write(path.join(left, "custom.txt"), "keep my local file");
  return { first, second, left, right, realLeft, realRight };
}

function installTests(label, executable, options) {
  const sandbox = path.join(temp, label);
  const home = path.join(sandbox, "home");
  fs.mkdirSync(home, { recursive: true });
  const env = { ...process.env, HOME: home, USERPROFILE: home,
    CODEX_HOME: path.join(home, ".codex"), DSH_HOME: path.join(home, ".dsh"),
    APPDATA: path.join(home, "AppData"), XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_CACHE_HOME: path.join(home, ".cache"), PYTHONIOENCODING: "utf-8",
    PYTHONDONTWRITEBYTECODE: "1" };
  const codex = path.join(home, ".codex", "config.toml");
  const cursor = path.join(home, ".cursor", "mcp.json");
  const isNode = label === "Node";
  const script = path.join(repo, "scripts", isNode ? "setup.mjs" : "setup.py");
  const run = (args, overrides = {}, runtimeOptions = options) => {
    const result = spawnSync(executable, [...runtimeOptions, script, ...args], {
      cwd: sandbox, env: { ...env, ...overrides }, encoding: "utf8", timeout: 15_000,
    });
    if (result.error) throw result.error;
    return result;
  };
  const check = (result, status = 0) => assert.equal(result.status, status, `${label}\n${result.stdout}\n${result.stderr}`);
  const original = ["description = '''", "[mcp_servers.easy-websearch]", "This is not a table.", "'''", "",
    `['mcp_servers'.'${name}'] # keep table comment`, 'command = "old-node" # keep command comment',
    'args = [', '  "old path",', ']', 'startup_timeout_sec = 42 # keep timeout', 'enabled = false', '',
    `[mcp_servers.'${name}'.env]`, 'LOCAL = "only mine"', '', '[mcp_servers.other]', 'command = "other"', ''].join("\r\n");
  write(codex, original);
  const upgrade = run(["--mcp", "--client", "codex"]);
  check(upgrade);
  assert.match(upgrade.stdout, /MCP handshake/);
  const updated = read(codex);
  assert.equal(read(`${codex}.bak`), original);
  assert.ok(updated.startsWith(original.slice(0, original.indexOf("['mcp_servers'"))));
  assert.ok(updated.includes("# keep command comment\r\n"));
  assert.ok(updated.includes("startup_timeout_sec = 42 # keep timeout\r\n"));
  const parsed = parse(updated).mcp_servers;
  const portableServer = path.join(repo, "server.mjs").replaceAll("\\", "/");
  assert.deepEqual(parsed[name], { command: "node", args: [portableServer],
    startup_timeout_sec: 42, enabled: false, env: { LOCAL: "only mine" } });
  assert.equal(parsed.other.command, "other");
  check(run(["--mcp", "--client", "codex"]));
  assert.equal(read(codex), updated);
  assert.equal(read(`${codex}.bak`), original);
  check(run(["--mcp", "--uninstall", "--client", "codex"]));
  const afterUninstall = read(codex);
  assert.match(afterUninstall, /\[mcp_servers\.easy-websearch\]\r\nThis is not a table/);
  assert.deepEqual(parse(afterUninstall).mcp_servers, { other: { command: "other" } });

  for (const layout of [
    [`[mcp_servers."easy\\u002dwebsearch".env]`, 'LOCAL = "keep"', '',
      '[mcp_servers."easy\\u002dwebsearch"]', 'startup_timeout_sec = 9', ''],
    ["[mcp_servers]", "'easy-websearch'.startup_timeout_sec = 9", ''],
  ]) {
    write(codex, layout.join("\n"));
    check(run(["--mcp", "--client", "codex"]));
    const server = parse(read(codex)).mcp_servers[name];
    assert.equal(server.startup_timeout_sec, 9);
    assert.equal(server.command, "node");
    assert.deepEqual(server.args, [portableServer]);
  }

  for (const layout of [
    `mcp_servers = { ${name} = { command = "old", env = { LOCAL = "keep" } }, other = { command = "other" } } # keep\r\n`,
    `mcp_servers = { other = { command = "other" }, ${name}.command = "old", ${name}.env = { LOCAL = "keep" } } # keep\n`,
    `[mcp_servers]\n${name} = { command = "old", env = { LOCAL = "keep" } }\nother = { command = "other" } # keep\n`,
  ]) {
    write(codex, layout);
    check(run(["--mcp", "--client", "codex"]));
    assert.deepEqual(parse(read(codex)).mcp_servers, { [name]: { command: "node", args: [portableServer],
      env: { LOCAL: "keep" } }, other: { command: "other" } });
    assert.ok(read(codex).includes('other = { command = "other" }'));
    assert.equal(read(`${codex}.bak`), layout);
    check(run(["--mcp", "--client", "codex", "--uninstall"]));
    assert.deepEqual(parse(read(codex)).mcp_servers, { other: { command: "other" } });
    assert.ok(read(codex).includes("# keep"));
  }

  const escapedPath = `fixture = "end${"\\".repeat(4)}"\n`;
  write(codex, escapedPath);
  check(run(["--mcp", "--client", "codex"]));
  assert.ok(read(codex).startsWith(escapedPath));

  const validValues = [
    "small = 42", "big = +9_223_372_036_854_775_807", "minimum = -9223372036854775808",
    "hex = 0x7fff_ffff_ffff_ffff", "octal = 0o77", "binary = 0b10_01",
    "leap_day = 2024-02-29", "crosses_midnight = 2024-02-29 00:15:00+02:00", "",
  ].join("\n");
  write(codex, validValues);
  check(run(["--mcp", "--client", "codex"]));
  assert.ok(read(codex).startsWith(validValues));
  assert.equal(read(`${codex}.bak`), validValues);
  const values = parse(read(codex));
  assert.equal(values.small, 42);
  assert.equal(values.big, 9223372036854775807n);
  assert.equal(values.minimum, -9223372036854775808n);
  assert.equal(values.hex, values.big);
  assert.equal(values.octal, 63);
  assert.equal(values.binary, 9);
  assert.equal(values.crosses_midnight.toISOString(), "2024-02-29T00:15:00.000+02:00");

  const priorBackup = read(`${codex}.bak`);
  const invalidUtf8 = Buffer.concat([Buffer.from('fixture = "'), Buffer.from([0xff]), Buffer.from('"\n')]);
  write(codex, invalidUtf8);
  const unreadable = run(["--mcp", "--client", "codex"]);
  check(unreadable, 1);
  assert.deepEqual(fs.readFileSync(codex), invalidUtf8);
  assert.equal(read(`${codex}.bak`), priorBackup);
  for (const invalid of [
    '[broken\nprivate = "fixture-sensitive-value"\n',
    '[mcp_servers.easy-websearch]\ncommand = "node"\ncommand = "duplicate"\n',
    'fixture = "\\uD800"\n',
    "fixture = true\u00a0\n",
    "fixture = 2026-02-30\n",
    "fixture = 2026-02-29T12:00:00-05:00\n",
    "fixture = 2024-02-29T24:00:00Z\n",
    "fixture = 0o78\n",
    "fixture = 0b102\n",
  ]) {
    write(codex, invalid);
    const refused = run(["--mcp", "--client", "codex"]);
    check(refused, 1);
    assert.match(refused.stderr, /invalid TOML/);
    if (isNode && invalid.startsWith("fixture = 20")) assert.match(refused.stderr, /line 1, column 11/);
    assert.doesNotMatch(refused.stderr, /fixture-sensitive-value/);
    assert.doesNotMatch(refused.stdout, /MCP handshake/);
    assert.equal(read(codex), invalid);
    assert.equal(read(`${codex}.bak`), priorBackup);
  }

  const bomSource = "\uFEFF" + ['[mcp_servers.other]', 'command = "other"', ''].join("\n");
  write(codex, bomSource);
  check(run(["--mcp", "--client", "codex"]));
  assert.equal(read(codex).startsWith("\uFEFF"), false, "rewritten TOML drops a leading BOM");
  const bomServers = parse(read(codex)).mcp_servers;
  assert.deepEqual(bomServers[name], { command: "node", args: [portableServer] });
  assert.equal(bomServers.other.command, "other");
  assert.equal(read(`${codex}.bak`), bomSource);
  const bomUpdated = read(codex);
  check(run(["--mcp", "--client", "codex"]));
  assert.equal(read(codex), bomUpdated);
  assert.equal(read(`${codex}.bak`), bomSource);

  const bomEntry = "\uFEFF" + [`[mcp_servers.${name}]`, 'command = "node"', 'args = ["old"]', "",
    "[mcp_servers.other]", 'command = "other"', ""].join("\n");
  write(codex, bomEntry);
  check(run(["--mcp", "--uninstall", "--client", "codex"]));
  assert.equal(read(codex).startsWith("\uFEFF"), false, "removed TOML drops a leading BOM");
  assert.deepEqual(parse(read(codex)).mcp_servers, { other: { command: "other" } });

  const claude = path.join(home, ".claude.json");
  const remote = { type: "http", url: "https://old.example.test/mcp", transport: "http",
    headers: { example: "fixture value" }, env: { LOCAL: "keep" } };
  write(claude, JSON.stringify({ mcpServers: { [name]: remote, sibling: remote } }));
  check(run(["--mcp", "--client", "claude-code"]));
  assert.deepEqual(JSON.parse(read(claude)).mcpServers, { [name]: { command: "node", args: [portableServer],
    env: { LOCAL: "keep" } }, sibling: remote });

  const opencode = path.join(env.XDG_CONFIG_HOME, "opencode", "opencode.json");
  const oldOpenCode = { type: "local", command: ["old-node"], disabled: true, timeout: 5000 };
  const siblingOpenCode = { type: "local", command: ["sibling"] };
  const staleFlat = { type: "local", command: ["obsolete-flat"], enabled: true };
  const nestedConfig = { mcp: { servers: { [name]: oldOpenCode, sibling: siblingOpenCode }, [name]: staleFlat } };
  write(opencode, JSON.stringify(nestedConfig));
  check(run(["--mcp", "--client", "opencode"]));
  assert.deepEqual(JSON.parse(read(opencode)), { mcp: { servers: {
    [name]: { ...oldOpenCode, command: ["node", portableServer] }, sibling: siblingOpenCode,
  } } });
  assert.deepEqual(JSON.parse(read(`${opencode}.bak`)), nestedConfig);
  write(opencode, JSON.stringify(nestedConfig));
  check(run(["--mcp", "--client", "opencode", "--uninstall"]));
  assert.deepEqual(JSON.parse(read(opencode)), { mcp: { servers: { sibling: siblingOpenCode } } });

  const originalCursor = JSON.stringify({ theme: "dark", mcpServers: {
    [name]: { command: "old-node", args: ["old"], env: { LOCAL: "keep" } },
    other: { command: "other" },
  } });
  write(cursor, originalCursor);
  const targets = restoreFixture(sandbox);
  const conflict = path.join(targets.right, "references");
  write(conflict, "blocks a directory copy");
  const all = ["--all", "--client", "cursor", "--dir", targets.first, "--dir", targets.second];
  for (const flags of [[], ["--no-doctor"]]) {
    const failed = run([...all, ...flags]);
    check(failed, 1);
    assert.match(failed.stderr, /FAILED/);
    assert.doesNotMatch(failed.stdout, /Configuring MCP clients|Verifying with doctor/);
    assert.equal(read(targets.realLeft), "old first");
    assert.equal(read(targets.realRight), "old second");
    assert.equal(read(cursor), originalCursor);
    assert.equal(fs.existsSync(`${cursor}.bak`), false);
  }
  fs.unlinkSync(conflict);

  // Simulate the second publish rename failing after the first copy is live.
  // Both genuine setup entry points must restore both old installations.
  const hook = path.join(sandbox, isNode ? "rename-fixture.cjs" : "sitecustomize.py");
  if (isNode) {
    write(hook, `const fs = require("node:fs");\nconst path = require("node:path");\n`
      + `const original = fs.renameSync;\nfs.renameSync = (from, to) => {\n`
      + `  if (path.basename(from) === "next" && to === process.env.EWS_FIXTURE_FAILURE) throw Error("fixture rename failed");\n`
      + `  original(from, to);\n};\n`
      + `const lstat = fs.lstatSync;\nfs.lstatSync = (target, ...args) => {\n`
      + `  if (target === process.env.EWS_FIXTURE_UNINSTALL_DENIED) throw Error("fixture permission denied");\n`
      + `  return lstat(target, ...args);\n};\n`);
  } else {
    write(hook, `import os\noriginal = os.rename\ndef rename(src, dest, *args, **kwargs):\n`
      + `    if os.path.basename(src) == "next" and dest.endswith(os.environ.get("EWS_FIXTURE_FAILURE", "*")):\n`
      + `        raise OSError("fixture rename failed")\n    return original(src, dest, *args, **kwargs)\nos.rename = rename\n`
      + `lstat = os.lstat\ndef denied_lstat(target, *args, **kwargs):\n`
      + `    if isinstance(target, str) and target.endswith(os.environ.get("EWS_FIXTURE_UNINSTALL_DENIED", "*")):\n`
      + `        raise PermissionError("fixture permission denied")\n    return lstat(target, *args, **kwargs)\nos.lstat = denied_lstat\n`);
  }
  const injection = isNode ? {} : { PYTHONPATH: sandbox };
  const runtimeOptions = isNode ? [...options, "--require", hook] : options;
  const rollback = run([...all, "--no-doctor"], { ...injection, EWS_FIXTURE_FAILURE: targets.right }, runtimeOptions);
  check(rollback, 1);
  assert.match(rollback.stderr, /fixture rename failed/);
  assert.equal(read(targets.realLeft), "old first");
  assert.equal(read(targets.realRight), "old second");
  assert.equal(read(cursor), originalCursor);
  assert.deepEqual(fs.readdirSync(targets.first), [name]);
  assert.deepEqual(fs.readdirSync(targets.second), [name]);

  const inaccessible = run(["--dir", targets.first, "--no-doctor"], {
    ...injection, EWS_FIXTURE_UNINSTALL_DENIED: targets.left,
  }, runtimeOptions);
  check(inaccessible, 1);
  assert.match(inaccessible.stderr, /fixture permission denied/);
  assert.deepEqual(fs.readdirSync(targets.first), [name], "a failed destination check must clean its stage and lock");

  const customHome = path.join(sandbox, "Codex with spaces");
  const customSkills = path.join(customHome, "skills");
  const customConfig = path.join(customHome, "config.toml");
  const defaultConfig = fs.readFileSync(codex);
  write(customConfig, '# fresh Codex home\n');
  const customEnv = { CODEX_HOME: customHome };
  check(run(["--all", "--client", "codex", "--no-doctor"], customEnv));
  assert.ok(fs.existsSync(path.join(customSkills, name, "SKILL.md")));
  assert.equal(fs.existsSync(path.join(home, ".claude", "skills")), false);
  assert.deepEqual(parse(read(customConfig)).mcp_servers[name], { command: "node",
    args: [path.join(customSkills, name, "server.mjs").replaceAll("\\", "/")] });
  const listing = run(["--list"], customEnv);
  check(listing);
  assert.ok(listing.stdout.includes(customSkills));
  assert.deepEqual(fs.readFileSync(codex), defaultConfig);
  check(run(["--all", "--uninstall", "--client", "codex"], customEnv));
  assert.equal(fs.existsSync(path.join(customSkills, name)), false);

  const explicitHome = path.join(sandbox, "Codex with explicit skill target");
  const explicitSkills = path.join(sandbox, "explicit skills");
  check(run(["--all", "--client", "codex", "--dir", explicitSkills, "--no-doctor"], { CODEX_HOME: explicitHome }));
  assert.equal(fs.existsSync(path.join(explicitHome, "skills")), false);
  assert.deepEqual(parse(read(path.join(explicitHome, "config.toml"))).mcp_servers[name].args,
    [path.join(explicitSkills, name, "server.mjs").replaceAll("\\", "/")]);

  const autoHome = path.join(sandbox, "auto detected Gemini home");
  const autoGemini = path.join(autoHome, ".gemini");
  const autoGeminiSkills = path.join(autoGemini, "skills");
  const autoGeminiConfig = path.join(autoGemini, "settings.json");
  write(autoGeminiConfig, "{}\n");
  const autoEnv = {
    HOME: autoHome, USERPROFILE: autoHome, APPDATA: path.join(autoHome, "AppData"),
    XDG_CONFIG_HOME: path.join(autoHome, ".config"), PYTHONIOENCODING: "utf-8",
    PYTHONDONTWRITEBYTECODE: "1", CODEX_HOME: path.join(autoHome, ".codex"),
    DSH_HOME: path.join(autoHome, ".dsh"),
  };
  check(run(["--all", "--no-doctor"], autoEnv));
  assert.ok(fs.existsSync(path.join(autoGeminiSkills, name, "SKILL.md")),
    "auto-detected clients must install into their native Skill directory");
  assert.equal(read(autoGeminiConfig).includes(
    path.join(autoGeminiSkills, name, "server.mjs").replaceAll("\\", "/")), true);
  assert.equal(fs.existsSync(path.join(autoHome, ".claude", "skills", name)), false);
  check(run(["--all", "--uninstall"], autoEnv));
  assert.equal(fs.existsSync(path.join(autoGeminiSkills, name)), false);

  for (const client of [
    { id: "opencode", config: opencode, skills: path.join(home, ".config", "opencode", "skills") },
    { id: "gemini", config: path.join(home, ".gemini", "settings.json"), skills: path.join(home, ".gemini", "skills") },
    { id: "dsh", config: path.join(home, ".dsh", "cordis.patch.yml"), skills: path.join(home, ".dsh", "skills") },
  ]) {
    fs.rmSync(client.skills, { recursive: true, force: true });
    fs.rmSync(client.config, { force: true });
    check(run(["--all", "--client", client.id, "--no-doctor"]));
    assert.ok(fs.existsSync(path.join(client.skills, name, "SKILL.md")), `${client.id} must use its native Skill directory`);
    assert.equal(fs.existsSync(path.join(home, ".claude", "skills", name)), false);
    if (client.id === "opencode") {
      assert.deepEqual(JSON.parse(read(client.config)).mcp[name].command,
        ["node", path.join(client.skills, name, "server.mjs").replaceAll("\\", "/")]);
    } else {
      assert.equal(read(client.config).includes(path.join(client.skills, name, "server.mjs").replaceAll("\\", "/")), true);
    }
    check(run(["--all", "--uninstall", "--client", client.id]));
    assert.equal(fs.existsSync(path.join(client.skills, name)), false);
  }

  if (process.platform === "win32") {
    const prefix = path.join(sandbox, "long", "a".repeat(70));
    const long = path.join(prefix, "b".repeat(Math.max(25, 235 - prefix.length - 1)));
    const flags = ["--all", "--client", "gemini", "--no-doctor", "--dir", long];
    const installed = path.join(long, name);
    check(run(flags));
    write(path.join(installed, "local.txt"), "keep my local file");
    check(run(flags));
    assert.equal(read(path.join(installed, "local.txt")), "keep my local file");
    assert.deepEqual(fs.readdirSync(long), [name]);
    check(run(["--uninstall", "--client", "gemini", "--dir", long]));
    assert.deepEqual(fs.readdirSync(long), []);

    const longCodexHome = path.join(long, "codex-home-" + "c".repeat(70));
    const longConfig = path.join(longCodexHome, "config.toml");
    const longEnv = { CODEX_HOME: longCodexHome };
    write(longConfig, '# long custom home\n[mcp_servers.other]\ncommand = "keep"\n');
    for (let attempt = 0; attempt < 2; attempt++) check(run(["--mcp", "--client", "codex"], longEnv));
    assert.equal(parse(read(longConfig)).mcp_servers[name].command, "node");
    assert.equal(parse(read(`${longConfig}.bak`)).mcp_servers.other.command, "keep");
    check(run(["--mcp", "--uninstall", "--client", "codex"], longEnv));
    assert.deepEqual(parse(read(longConfig)).mcp_servers, { other: { command: "keep" } });
    assert.deepEqual(fs.readdirSync(longCodexHome).sort(), ["config.toml", "config.toml.bak"]);
  }

  check(run([...all, "--no-doctor"]));
  assert.notEqual(read(targets.realLeft), "old first");
  assert.notEqual(read(targets.realRight), "old second");
  assert.equal(read(path.join(targets.left, "custom.txt")), "keep my local file");
  assert.equal(read(`${cursor}.bak`), originalCursor);
  const json = JSON.parse(read(cursor));
  assert.equal(json.theme, "dark");
  assert.deepEqual(json.mcpServers.other, { command: "other" });
  assert.deepEqual(json.mcpServers[name], { command: "node",
    args: [path.join(targets.left, "server.mjs").replaceAll("\\", "/")], env: { LOCAL: "keep" } });
  check(run([...all, "--no-doctor"]));
  assert.equal(read(path.join(targets.left, "custom.txt")), "keep my local file");
  assert.deepEqual(fs.readdirSync(targets.first), [name]);
  assert.deepEqual(fs.readdirSync(targets.second), [name]);
  const denied = run(["--uninstall", "--client", "gemini", "--dir", targets.first], {
    ...injection, EWS_FIXTURE_UNINSTALL_DENIED: targets.left,
  }, runtimeOptions);
  check(denied, 1);
  assert.match(denied.stderr, /fixture permission denied/);
  assert.match(denied.stdout, /Uninstall finished with 1 error/);
  assert.doesNotMatch(denied.stdout, /^Done\./m);
  assert.ok(fs.existsSync(targets.left));

  if (process.platform !== "win32") {
    const linkTarget = path.join(sandbox, "dangling");
    fs.mkdirSync(linkTarget);
    fs.symlinkSync(path.join(sandbox, "missing"), path.join(linkTarget, name));
    check(run(["--uninstall", "--client", "gemini", "--dir", linkTarget]));
    assert.deepEqual(fs.readdirSync(linkTarget), []);
  }
  console.log(`${label}: validated configuration, preserved settings, safe staging and rollback passed`);
}

try {
  for (const runtime of runtimes) installTests(...runtime);
} finally {
  assert.equal(path.dirname(temp), scratch);
  fs.rmSync(temp, { recursive: true, force: true });
}
