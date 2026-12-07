#!/usr/bin/env python3
"""easy-websearch setup — one-command onboarding.

Zero dependencies (stdlib only). Python >= 3.9.

  python3 scripts/setup.py                    install Skill only (detected dirs)
  python3 scripts/setup.py --dir <path>       explicit skills dir (repeatable)
  python3 scripts/setup.py --mcp              configure detected MCP clients
  python3 scripts/setup.py --all              install Skill + configure MCP
  python3 scripts/setup.py --client <ids>     explicit MCP clients (comma/repeat)
  python3 scripts/setup.py --list             zero-write preview + env summary
  python3 scripts/setup.py --uninstall        remove Skill + MCP entries
  python3 scripts/setup.py --no-doctor        skip the post-install network probe

What it does:
  1. Finds agent skill directories that exist (~/.claude/skills,
     ~/.agents/skills, ~/.codex/skills, ~/.pi/agent/skills,
     <xdg>/opencode/skills, ~/.cursor/skills, ~/.gemini/skills and the
     project-level .claude/skills, .agents/skills).
     If none exist, defaults to ~/.claude/skills.
  2. Copies the publishable skill files into <dir>/easy-websearch (the same
     allow-list as package.json "files"). Existing installs are updated in
     place.
  3. Optionally configures MCP clients: Claude Code, Claude Desktop, Cursor,
     Codex CLI, OpenCode, Gemini CLI and DeepSeek Harness (DSH).
  4. Runs the doctor health check from the installed copy and prints a
     summary (unless --no-doctor). MCP setups also get an offline stdio
     tools/list handshake check.
  5. Prints what to do next (talk to your agent; optional keys).
"""
import argparse
import contextlib
import json
import os
import platform
import re
import shutil
import subprocess
import sys

script_dir = os.path.dirname(os.path.abspath(__file__))
skill_root = os.path.dirname(script_dir)  # the folder to install
NAME = "easy-websearch"
CLIENT_IDS = ("claude-code", "claude-desktop", "cursor", "codex", "opencode", "gemini", "dsh")
REQUIRED_MCP_TOOLS = ("web_search", "read_page", "deep_research", "engine_status")
OPTIONAL_KEYS = (
    "BRAVE_API_KEY", "TAVILY_API_KEY", "SERPER_API_KEY", "EXA_API_KEY",
    "FIRECRAWL_API_KEY", "BOCHA_API_KEY", "METASO_API_KEY", "LINKUP_API_KEY",
    "OLLAMA_API_KEY",
)

# Runtime allow-list, kept in lockstep with package.json "files". A setup
# install must ship exactly what npm would publish: never tests, CI config,
# docs, sandbox, caches or a stray *.tgz.
ENTRIES = ("bin", "scripts", "references", "server.mjs", "SKILL.md",
           "package.json", "README.md", "README.zh-CN.md", "CHANGELOG.md",
           "LICENSE")
SKIP_DIRS = {"__pycache__", ".ruff_cache", "node_modules"}


def _is_dir(value):
    return os.path.isdir(value)


def _is_file(value):
    return os.path.isfile(value)


def _resolve_dsh_home(home, dsh_home=None):
    raw = (dsh_home or "").strip() if isinstance(dsh_home, str) else ""
    if not raw:
        return os.path.join(home, ".dsh")
    if raw == "~":
        return home
    if raw.startswith("~/") or raw.startswith("~\\"):
        return os.path.join(home, raw[2:])
    return os.path.abspath(raw)


# ------------------------------------------------------- skill candidates ----
def skill_candidates(home, xdg_config, cwd, dsh_home=None):
    xdg = xdg_config or os.path.join(home, ".config")
    root = cwd or os.getcwd()
    dsh = _resolve_dsh_home(home, dsh_home)
    return [
        (os.path.join(home, ".claude", "skills"), "Claude Code (user)"),
        (os.path.join(home, ".agents", "skills"), "Agent Skills standard (user)"),
        (os.path.join(home, ".codex", "skills"), "Codex CLI (user)"),
        (os.path.join(home, ".pi", "agent", "skills"), "Pi Coding Agent (user)"),
        (os.path.join(xdg, "opencode", "skills"), "OpenCode (user)"),
        (os.path.join(home, ".cursor", "skills"), "Cursor (user)"),
        (os.path.join(home, ".gemini", "skills"), "Gemini CLI (user)"),
        (os.path.join(dsh, "skills"), "DeepSeek Harness (user)"),
        (os.path.join(root, ".claude", "skills"), "Claude Code (project)"),
        (os.path.join(root, ".agents", "skills"), "Agent Skills standard (project)"),
        (os.path.join(root, ".dsh", "skills"), "DeepSeek Harness (project)"),
    ]


def _detect_skill_dirs(candidates):
    seen = set()
    detected = []
    for candidate in candidates:
        tdir, who = candidate
        if not _is_dir(tdir):
            continue
        key = os.path.abspath(tdir)
        if key in seen:
            continue
        seen.add(key)
        detected.append(candidate)
    return detected


# --------------------------------------------------------- MCP clients ----
def mcp_client_specs(home, xdg_config, app_data, platform_name, dsh_home=None):
    xdg = xdg_config or os.path.join(home, ".config")
    app = app_data or os.path.join(home, "AppData", "Roaming")
    dsh = _resolve_dsh_home(home, dsh_home)
    if platform_name == "win32":
        claude_desktop = os.path.join(app, "Claude", "claude_desktop_config.json")
    elif platform_name == "darwin":
        claude_desktop = os.path.join(
            home, "Library", "Application Support", "Claude", "claude_desktop_config.json")
    else:
        claude_desktop = os.path.join(xdg, "Claude", "claude_desktop_config.json")
    return [
        {
            "id": "claude-code", "name": "Claude Code",
            "path": os.path.join(home, ".claude.json"),
            "readyDir": os.path.join(home, ".claude"),
            "format": "json", "rootKey": "mcpServers",
        },
        {
            "id": "claude-desktop", "name": "Claude Desktop",
            "path": claude_desktop,
            "readyDir": os.path.dirname(claude_desktop),
            "format": "json", "rootKey": "mcpServers",
        },
        {
            "id": "cursor", "name": "Cursor",
            "path": os.path.join(home, ".cursor", "mcp.json"),
            "readyDir": os.path.join(home, ".cursor"),
            "format": "json", "rootKey": "mcpServers",
        },
        {
            "id": "codex", "name": "Codex CLI",
            "path": os.path.join(home, ".codex", "config.toml"),
            "readyDir": os.path.join(home, ".codex"),
            "format": "toml", "rootKey": "mcp_servers",
        },
        {
            "id": "opencode", "name": "OpenCode",
            "path": os.path.join(xdg, "opencode", "opencode.json"),
            "readyDir": os.path.join(xdg, "opencode"),
            "format": "json", "rootKey": "mcp",
        },
        {
            "id": "gemini", "name": "Gemini CLI",
            "path": os.path.join(home, ".gemini", "settings.json"),
            "readyDir": os.path.join(home, ".gemini"),
            "format": "json", "rootKey": "mcpServers",
        },
        {
            "id": "dsh", "name": "DeepSeek Harness",
            "path": os.path.join(dsh, "cordis.patch.yml"),
            "readyDir": dsh,
            "format": "dsh-yaml", "rootKey": "insert",
        },
    ]


def detect_mcp_clients(home, xdg_config, app_data, platform, dsh_home=None):
    """Only clients whose config file exists or whose parent dir is ready."""
    detected = []
    for spec in mcp_client_specs(home, xdg_config, app_data, platform, dsh_home=dsh_home):
        exists = _is_file(spec["path"])
        dir_ready = _is_dir(spec["readyDir"])
        if not exists and not dir_ready:
            continue
        detected.append({
            "id": spec["id"],
            "name": spec["name"],
            "path": spec["path"],
            "configPath": spec["path"],
            "format": spec["format"],
            "rootKey": spec["rootKey"],
            "exists": exists,
            "dirReady": dir_ready,
            "present": True,
            "status": "exists" if exists else "dir-ready",
        })
    return detected


# -------------------------------------------------------- JSON helpers ----
def _parse_json_object(raw_text):
    text = ("" if raw_text is None else str(raw_text)).removeprefix("\ufeff")
    if not text.strip():
        return {}
    try:
        obj = json.loads(text)
    except json.JSONDecodeError as exc:
        raise ValueError(f"invalid JSON: {exc}") from exc
    if not isinstance(obj, dict):
        raise ValueError("invalid JSON: top-level value must be an object")
    return obj


def upsert_json_mcp(raw_text, root_key, name, entry):
    obj = _parse_json_object(raw_text)
    if root_key not in obj:
        obj[root_key] = {}
    root = obj[root_key]
    if not isinstance(root, dict):
        raise ValueError(f'invalid config: "{root_key}" must be an object')
    obj[root_key][name] = entry
    return json.dumps(obj, indent=2, ensure_ascii=False) + "\n"


def remove_json_mcp(raw_text, root_key, name):
    obj = _parse_json_object(raw_text)
    root = obj.get(root_key)
    if not isinstance(root, dict):
        return {"changed": False, "text": raw_text}
    if name not in root:
        return {"changed": False, "text": raw_text}
    del root[name]
    return {"changed": True, "text": json.dumps(obj, indent=2, ensure_ascii=False) + "\n"}


# -------------------------------------------------------- TOML helpers ----
_TOML_BARE_KEY = re.compile(r"^[A-Za-z0-9_-]+$")


def _toml_escape(value):
    return str(value).replace("\\", "\\\\").replace('"', '\\"')


def _toml_string(value):
    return f'"{_toml_escape(value)}"'


def _toml_key(name):
    return name if _TOML_BARE_KEY.match(name) else _toml_string(name)


def _toml_block_lines(name, command, args):
    return [
        f"[mcp_servers.{_toml_key(name)}]",
        f"command = {_toml_string(command)}",
        f"args = [{', '.join(_toml_string(arg) for arg in args)}]",
    ]


def _split_lines(text):
    """Split on LF only, matching the node twin byte for byte."""
    if not text:
        return []
    parts = text.split("\n")
    lines = [part + "\n" for part in parts[:-1]]
    if parts[-1]:
        lines.append(parts[-1])
    return lines


def _is_blank_or_comment(line):
    return re.match(r"^\s*(?:#.*)?$", line) is not None


def _is_table_header(line):
    return re.match(r"^\s*\[", line) is not None


def _header_matches_name(line, name):
    bare = re.escape(name)
    key = f"(?:{bare}|\"{bare}\")" if _TOML_BARE_KEY.match(name) else f'"{bare}"'
    pattern = (
        rf"^\s*\[\[?\s*mcp_servers\s*\.\s*{key}\s*"
        rf"(?:\.|\]\]?\s*(?:#.*)?$)"
    )
    return re.match(pattern, line) is not None


def _find_toml_block(lines, name):
    """Locate the block through the next table header (or EOF).

    Trailing blank/comment lines are treated as a separator for the next
    section, so they are preserved instead of being swallowed by a rewrite.
    """
    for index, line in enumerate(lines):
        if not _header_matches_name(line, name):
            continue
        end = index + 1
        while end < len(lines) and not _is_table_header(lines[end]):
            end += 1
        body_end = end
        while body_end > index + 1 and _is_blank_or_comment(lines[body_end - 1]):
            body_end -= 1
        return index, end, body_end
    return None


def upsert_toml_mcp(raw_text, name, command, args):
    block = _toml_block_lines(name, command, args)
    lines = _split_lines(raw_text)
    found = _find_toml_block(lines, name)
    if found:
        start, _end, body_end = found
        internal_comments = [
            line for line in lines[start + 1:body_end]
            if re.match(r"^\s*#", line)
        ]
        return "".join(
            lines[:start]
            + [line + "\n" for line in block]
            + internal_comments
            + lines[body_end:]
        )
    if not raw_text.strip():
        return "\n".join(block) + "\n"
    out = raw_text
    if not out.endswith("\n"):
        out += "\n"
    if not out.endswith("\n\n"):
        out += "\n"
    return out + "\n".join(block) + "\n"


def remove_toml_mcp(raw_text, name):
    lines = _split_lines(raw_text)
    out = []
    changed = False
    first_removed = -1
    index = 0
    while index < len(lines):
        if not _header_matches_name(lines[index], name):
            out.append(lines[index])
            index += 1
            continue
        if first_removed < 0:
            first_removed = index
        changed = True
        end = index + 1
        while end < len(lines) and not _is_table_header(lines[end]):
            end += 1
        body_end = end
        while body_end > index + 1 and _is_blank_or_comment(lines[body_end - 1]):
            body_end -= 1
        out.extend(lines[body_end:end])
        index = end
    if not changed:
        return {"changed": False, "text": raw_text}
    text = "".join(out)
    if all(_is_blank_or_comment(line) for line in lines[:first_removed]):
        while re.match(r"^\s*\r?\n", text):
            text = re.sub(r"^\s*\r?\n", "", text, count=1)
    if not text.strip():
        text = ""
    return {"changed": True, "text": text}


# --------------------------------------------------- DSH cordis.patch.yml ----
_DSH_MCP_PLUGIN = "@deepseek-ai/dsh-mcp-client"
_YAML_BARE_CMD = re.compile(r"^[A-Za-z0-9._/@-]+$")


def _yaml_quote(value):
    escaped = str(value).replace("\\", "\\\\").replace('"', '\\"')
    return f'"{escaped}"'


def _dsh_entry_lines(name, command, args, indent=4):
    pad = " " * indent
    cmd_val = command if _YAML_BARE_CMD.match(command) else _yaml_quote(command)
    lines = [
        f"{pad}- id: mcp-{name}",
        f"{pad}  name: {_yaml_quote(_DSH_MCP_PLUGIN)}",
        f"{pad}  config:",
        f"{pad}    serverName: {name}",
        f"{pad}    transport: stdio",
        f"{pad}    command: {cmd_val}",
        f"{pad}    args:",
    ]
    for arg in args:
        lines.append(f"{pad}      - {_yaml_quote(arg)}")
    return lines


def _dsh_patch_block_lines(name, command, args):
    return ["- insert:", *_dsh_entry_lines(name, command, args, indent=4)]


def _strip_eol(line):
    return line.rstrip("\r\n")


def _is_yaml_blank_or_comment(line):
    return re.match(r"^\s*(?:#.*)?$", _strip_eol(line)) is not None


def _is_yaml_doc_marker(line):
    return re.match(r"^(?:---|\.\.\.)\s*(?:#.*)?$", _strip_eol(line)) is not None


def _is_empty_yaml_list_line(line):
    return re.match(r"^\s*\[\s*\]\s*(?:#.*)?$", _strip_eol(line)) is not None


def _validate_dsh_patch_lines(lines):
    empty_list_idx = -1
    seq_count = 0
    for idx, raw_line in enumerate(lines):
        line = _strip_eol(raw_line)
        if _is_yaml_blank_or_comment(line) or _is_yaml_doc_marker(line):
            continue
        if _is_empty_yaml_list_line(line) and seq_count == 0 and empty_list_idx < 0:
            empty_list_idx = idx
            continue
        if empty_list_idx >= 0:
            raise ValueError("invalid YAML: unexpected content after empty sequence []")
        if re.match(r"^-(?:\s|$)", line):
            seq_count += 1
            continue
        if re.match(r"^\s", line):
            if seq_count == 0:
                raise ValueError("invalid YAML: top-level value must be a sequence")
            continue
        raise ValueError("invalid YAML: top-level value must be a sequence")
    return empty_list_idx, seq_count


def _dsh_top_level_items(lines):
    items = []
    for idx, line in enumerate(lines):
        if not re.match(r"^-(?:\s|$)", _strip_eol(line)):
            continue
        end = idx + 1
        while (end < len(lines) and not re.match(r"^-(?:\s|$)", _strip_eol(lines[end]))
               and not _is_yaml_doc_marker(lines[end])):
            end += 1
        body_end = end
        while body_end > idx + 1 and _is_yaml_blank_or_comment(lines[body_end - 1]):
            body_end -= 1
        items.append({"start": idx, "end": end, "bodyEnd": body_end})
    return items


def _dsh_insert_children(lines, item):
    if not re.match(r"^-\s+insert\s*:\s*(?:#.*)?$", _strip_eol(lines[item["start"]])):
        return None
    child_indent = -1
    for idx in range(item["start"] + 1, item["bodyEnd"]):
        if _is_yaml_blank_or_comment(lines[idx]):
            continue
        match = re.match(r"^(\s+)-(?:\s|$)", _strip_eol(lines[idx]))
        if not match:
            return None
        child_indent = len(match.group(1))
        break
    if child_indent < 0:
        return []
    children = []
    for idx in range(item["start"] + 1, item["bodyEnd"]):
        match = re.match(r"^(\s+)-(?:\s|$)", _strip_eol(lines[idx]))
        if not match or len(match.group(1)) != child_indent:
            continue
        end = idx + 1
        while end < item["bodyEnd"]:
            if not _is_yaml_blank_or_comment(lines[end]):
                stripped = _strip_eol(lines[end])
                ind = len(re.match(r"^(\s*)", stripped).group(1))
                if ind < child_indent:
                    break
                if ind == child_indent and re.match(r"^\s+-(?:\s|$)", stripped):
                    break
            end += 1
        body_end = end
        while body_end > idx + 1 and _is_yaml_blank_or_comment(lines[body_end - 1]):
            body_end -= 1
        children.append({
            "start": idx, "end": end, "bodyEnd": body_end, "indent": child_indent,
        })
    return children


def _dsh_child_matches_id(lines, child, entry_id):
    pat = re.escape(entry_id)
    val_re = rf"(?:{pat}|\"{pat}\"|'{pat}')"
    if re.match(rf"^\s+-\s+id\s*:\s*{val_re}\s*(?:#.*)?$", _strip_eol(lines[child["start"]])):
        return True
    prop_indent = child["indent"] + 2
    prop_re = re.compile(rf"^\s{{{prop_indent}}}id\s*:\s*{val_re}\s*(?:#.*)?$")
    for idx in range(child["start"] + 1, child["bodyEnd"]):
        if prop_re.match(_strip_eol(lines[idx])):
            return True
    return False


def _find_dsh_mcp_entry(lines, name):
    entry_id = f"mcp-{name}"
    for item in _dsh_top_level_items(lines):
        children = _dsh_insert_children(lines, item)
        if children is None:
            continue
        for child in children:
            if _dsh_child_matches_id(lines, child, entry_id):
                return {"item": item, "child": child, "siblingCount": len(children) - 1}
    return None


def upsert_dsh_yaml_mcp(raw_text, name, command, args):
    text = ("" if raw_text is None else str(raw_text)).removeprefix("\ufeff")
    lines = _split_lines(text)
    empty_list_idx, seq_count = _validate_dsh_patch_lines(lines)
    found = _find_dsh_mcp_entry(lines, name)
    if found:
        replacement = [
            line + "\n"
            for line in _dsh_entry_lines(name, command, args, indent=found["child"]["indent"])
        ]
        return "".join(
            lines[:found["child"]["start"]]
            + replacement
            + lines[found["child"]["bodyEnd"]:]
        )
    block = [line + "\n" for line in _dsh_patch_block_lines(name, command, args)]
    if empty_list_idx >= 0:
        return "".join(lines[:empty_list_idx] + block + lines[empty_list_idx + 1:])
    if seq_count == 0:
        if not text.strip():
            return "".join(block)
        out = text if text.endswith("\n") else text + "\n"
        return out + "".join(block)
    out = text
    if not out.endswith("\n"):
        out += "\n"
    if not out.endswith("\n\n"):
        out += "\n"
    return out + "".join(block)


def remove_dsh_yaml_mcp(raw_text, name):
    text = ("" if raw_text is None else str(raw_text)).removeprefix("\ufeff")
    lines = _split_lines(text)
    _validate_dsh_patch_lines(lines)
    found = _find_dsh_mcp_entry(lines, name)
    if not found:
        return {"changed": False, "text": raw_text}
    if found["siblingCount"] > 0:
        next_lines = lines[:found["child"]["start"]] + lines[found["child"]["bodyEnd"]:]
    else:
        next_lines = lines[:found["item"]["start"]] + lines[found["item"]["bodyEnd"]:]
        if all(_is_yaml_blank_or_comment(line) or _is_yaml_doc_marker(line)
               for line in lines[:found["item"]["start"]]):
            while next_lines and re.match(r"^\s*\r?\n$", next_lines[0]):
                next_lines.pop(0)
    out = "".join(next_lines)
    if not _dsh_top_level_items(_split_lines(out)):
        if not out.strip():
            out = "[]\n"
        else:
            if not out.endswith("\n"):
                out += "\n"
            out += "[]\n"
    return {"changed": True, "text": out}


# ----------------------------------------------------------- env summary ----
def _probe_version(commands):
    for cmd, cmd_args in commands:
        try:
            run = subprocess.run(
                [cmd, *cmd_args], capture_output=True, text=True, timeout=10,
                encoding="utf-8", errors="replace",
            )
        except (OSError, subprocess.TimeoutExpired):
            continue
        if run.returncode != 0:
            continue
        text = f"{run.stdout or ''}{run.stderr or ''}".strip()
        if not text:
            continue
        return re.sub(r"^(?:Python\s+|Node\.?js\s+)", "", text, flags=re.IGNORECASE)
    return "not found"


def _proxy_active():
    return any(
        (os.environ.get(key) or "").strip()
        for key in ("HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy")
    )


def _configured_key_count():
    return sum(1 for key in OPTIONAL_KEYS if (os.environ.get(key) or "").strip())


def _print_runtime_summary():
    node_bin = shutil.which("node")
    node_version = _probe_version([[node_bin, ["--version"]]]) if node_bin else "not found"
    print("Runtime & environment:")
    print(f"  Node: {node_version}")
    print(f"  Python: {platform.python_version()}")
    print(f"  Proxy active: {'yes' if _proxy_active() else 'no'}")
    print(f"  Optional API keys configured: {_configured_key_count()} / "
          f"{len(OPTIONAL_KEYS)} (values never printed)")


# --------------------------------------------------------------- install ---
def copy_entry(src, dest):
    try:
        if os.path.isdir(src):
            os.makedirs(dest, exist_ok=True)
            for name in os.listdir(src):
                s = os.path.join(src, name)
                d = os.path.join(dest, name)
                if os.path.isdir(s):
                    if name in SKIP_DIRS:
                        continue
                    copy_entry(s, d)
                else:
                    if name.endswith((".pyc", ".pyo")):
                        continue
                    shutil.copy2(s, d)
        else:
            shutil.copy2(src, dest)
    except OSError as e:
        raise OSError(f"copy failed at {src}: {e}") from e


def copy_tree(src, dest):
    try:
        os.makedirs(dest, exist_ok=True)
        for name in ENTRIES:
            s = os.path.join(src, name)
            if os.path.exists(s):
                copy_entry(s, os.path.join(dest, name))
    except OSError as e:
        raise OSError(f"install failed at {src}: {e}") from e


def same_place(a, b):
    try:
        return os.path.realpath(a) == os.path.realpath(b)
    except OSError:
        return False


def _install_skill(dirs, detected, candidates):
    if dirs:
        targets = [(os.path.abspath(d), "explicit --dir") for d in dict.fromkeys(dirs)]
    elif detected:
        targets = detected
    else:
        tdir, who = candidates[0]
        print(f"No agent skill directories found — using {tdir} ({who}).")
        targets = [(tdir, who)]

    print(f"Installing {NAME} from {skill_root}\n")
    installed = []
    for tdir, who in targets:
        dest = os.path.join(tdir, NAME)
        if same_place(skill_root, dest):
            print(f"  – {dest}  (this IS the source copy — skipped)")
            continue
        existed = os.path.isdir(dest)
        try:
            os.makedirs(tdir, exist_ok=True)
            copy_tree(skill_root, dest)
            installed.append(dest)
            print(f"  ✓ {dest}  ({'updated' if existed else 'installed'})  [{who}]")
        except OSError as e:
            print(f"  ✗ {dest}  FAILED: {e}", file=sys.stderr)
    return installed


# --------------------------------------------------------------- MCP I/O ---
def _mcp_entry(spec, server_path):
    if spec["id"] == "opencode":
        return {"type": "local", "command": ["node", server_path], "enabled": True}
    return {"command": "node", "args": [server_path]}


def _read_text(file):
    with open(file, "r", encoding="utf-8", newline="") as fh:
        return fh.read()


def _backup_and_write(file, text):
    if os.path.isfile(file):
        shutil.copy2(file, file + ".bak")
    parent = os.path.dirname(file)
    if parent:
        os.makedirs(parent, exist_ok=True)
    with open(file, "w", encoding="utf-8", newline="") as fh:
        fh.write(text)


def _configure_mcp(specs, server_path):
    failed = 0
    changed = 0
    for spec in specs:
        file = spec["path"]
        existed = _is_file(file)
        raw = _read_text(file) if existed else ""
        try:
            if spec["format"] == "toml":
                next_text = upsert_toml_mcp(raw, NAME, "node", [server_path])
            elif spec["format"] == "dsh-yaml":
                next_text = upsert_dsh_yaml_mcp(raw, NAME, "node", [server_path])
            else:
                next_text = upsert_json_mcp(
                    raw, spec["rootKey"], NAME, _mcp_entry(spec, server_path))
        except (ValueError, OSError, TypeError) as exc:
            print(f"  ✗ {spec['name']}  {file}  FAILED: {exc}", file=sys.stderr)
            failed += 1
            continue
        if existed and next_text == raw:
            print(f"  ✓ {spec['name']}  {file}  (already configured)")
            continue
        try:
            _backup_and_write(file, next_text)
            changed += 1
            suffix = f" · backup: {os.path.basename(file)}.bak" if existed else ""
            print(f"  ✓ {spec['name']}  {file}  "
                  f"({'updated' if existed else 'created'}){suffix}")
        except OSError as exc:
            print(f"  ✗ {spec['name']}  {file}  FAILED: {exc}", file=sys.stderr)
            failed += 1
    return {"changed": changed, "failed": failed}


def _uninstall_mcp(specs):
    failed = 0
    changed = 0
    for spec in specs:
        file = spec["path"]
        if not _is_file(file):
            print(f"  – {spec['name']}  {file}  (not found)")
            continue
        raw = _read_text(file)
        try:
            if spec["format"] == "toml":
                result = remove_toml_mcp(raw, NAME)
            elif spec["format"] == "dsh-yaml":
                result = remove_dsh_yaml_mcp(raw, NAME)
            else:
                result = remove_json_mcp(raw, spec["rootKey"], NAME)
        except (ValueError, OSError, TypeError) as exc:
            print(f"  ✗ {spec['name']}  {file}  FAILED: {exc}", file=sys.stderr)
            failed += 1
            continue
        if not result["changed"]:
            print(f"  – {spec['name']}  {file}  (no {NAME} entry)")
            continue
        try:
            _backup_and_write(file, result["text"])
            changed += 1
            print(f"  ✓ {spec['name']}  {file}  (removed) · "
                  f"backup: {os.path.basename(file)}.bak")
        except OSError as exc:
            print(f"  ✗ {spec['name']}  {file}  FAILED: {exc}", file=sys.stderr)
            failed += 1
    return {"changed": changed, "failed": failed}


# ----------------------------------------------------------- verification ---
def _run_doctor(installed):
    print("\nVerifying with doctor...\n")
    doctor_script = os.path.join(os.path.dirname(installed[0]), NAME, "scripts", "doctor.py")
    summary_line = "doctor could not run — run it manually: python3 scripts/doctor.py"
    try:
        probe = subprocess.run(
            [sys.executable, doctor_script, "--json", "--timeout", "8"],
            capture_output=True, text=True, timeout=120,
            encoding="utf-8", errors="replace",
        )
        if probe.returncode in (0, 1):
            d = json.loads(probe.stdout)
            ok = [e["engine"] for e in d["engines"] if e["status"] == "OK"]
            warned = sum(1 for e in d["engines"] if e["status"] == "WARN")
            failed = [e["engine"] for e in d["engines"] if e["status"] == "FAIL"]
            skipped = sum(1 for e in d["engines"] if e["status"] == "SKIP")
            summary_line = (f"engines OK: {', '.join(ok) or 'none'}"
                            + f" | WARN (transient): {warned}"
                            + (f" | FAILED: {', '.join(failed)} (other engines cover them; "
                               f"see README Troubleshooting)" if failed else "")
                            + f" | skipped (no key): {skipped}")
    except (OSError, subprocess.TimeoutExpired, ValueError) as exc:
        summary_line = f"doctor did not run cleanly: {exc}"
    print(f"  {summary_line}\n")


def _check_mcp_handshake(server_path):
    node_bin = shutil.which("node")
    if not node_bin:
        return {"ok": True, "skipped": True, "error": "node not found"}
    requests = "\n".join(json.dumps(message) for message in (
        {
            "jsonrpc": "2.0", "id": 1, "method": "initialize",
            "params": {
                "protocolVersion": "2024-11-05", "capabilities": {},
                "clientInfo": {"name": "setup", "version": "1"},
            },
        },
        {"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}},
    )) + "\n"
    try:
        run = subprocess.run(
            [node_bin, server_path], input=requests, capture_output=True, text=True,
            timeout=20, encoding="utf-8", errors="replace",
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        return {"ok": False, "error": str(exc)}
    messages = []
    for line in (run.stdout or "").splitlines():
        if not line.strip():
            continue
        try:
            messages.append(json.loads(line))
        except json.JSONDecodeError:
            continue
    listed = next(
        (m for m in messages
         if m.get("id") == 2 and isinstance(m.get("result"), dict)
         and isinstance(m["result"].get("tools"), list)),
        None,
    )
    if listed is None:
        return {"ok": False, "error": "no tools/list response"}
    names = [tool.get("name") for tool in listed["result"]["tools"]]
    missing = [name for name in REQUIRED_MCP_TOOLS if name not in names]
    return {"ok": not missing, "count": len(names), "missing": missing}


def _report_mcp_handshake(server_path):
    result = _check_mcp_handshake(server_path)
    if result.get("skipped"):
        print(f"  – MCP handshake: skipped ({result.get('error', 'node not found')})\n")
        return True
    if result["ok"]:
        print(f"  ✓ MCP handshake: {result['count']} tools respond "
              f"({', '.join(REQUIRED_MCP_TOOLS)})\n")
        return True
    reason = result.get("error") or f"missing {', '.join(result.get('missing', []))}"
    print(f"  ✗ MCP handshake failed: {reason}\n", file=sys.stderr)
    return False


# ------------------------------------------------------------------ list ---
def _print_list(dirs, detected, client_specs, clients, mcp_detected):
    print("Detected agent skill directories:")
    for tdir, who in detected:
        print(f"  {tdir}  ({who})")
    if not detected:
        print("  (none found — setup will default to ~/.claude/skills)")
    if dirs:
        print("Explicit --dir targets:", ", ".join(dirs))

    print("\nDetected MCP clients:")
    for client in mcp_detected:
        print(f"  {client['name']}  {client['path']}  ({client['status']})")
    if not mcp_detected:
        print("  (none found — use --client to configure one explicitly)")
    if clients:
        print("Explicit --client targets:", ", ".join(clients))
    elif client_specs and not mcp_detected:
        print("  Available clients:", ", ".join(CLIENT_IDS))

    print("")
    _print_runtime_summary()


# ------------------------------------------------------------------- cli ---
def _build_parser():
    parser = argparse.ArgumentParser(
        description="easy-websearch one-command setup", allow_abbrev=False)
    parser.add_argument("--dir", action="append", default=[],
                        help="install into this skills directory (repeatable)")
    parser.add_argument("--list", action="store_true",
                        help="zero-write preview: dirs, clients, runtime/env")
    parser.add_argument("--no-doctor", action="store_true",
                        help="skip the post-install doctor network probe")
    parser.add_argument("--mcp", action="store_true",
                        help="configure detected MCP clients (no Skill copy)")
    parser.add_argument("--all", action="store_true",
                        help="install the Skill AND configure MCP clients")
    parser.add_argument("--client", action="append", default=[], metavar="ID[,ID...]",
                        help="explicit MCP client(s), repeatable ("
                             + ", ".join(CLIENT_IDS) + ")")
    parser.add_argument("--uninstall", action="store_true",
                        help="remove the Skill and the MCP entry")
    return parser


def _parse_clients(values):
    clients = []
    for value in values:
        for part in value.split(","):
            client_id = part.strip()
            if client_id and client_id not in clients:
                clients.append(client_id)
    return clients


def _resolve_client_targets(specs, mcp_detected, clients):
    if clients:
        return [spec for spec in specs if spec["id"] in clients]
    return mcp_detected


def _uninstall_skill(dirs, detected):
    if dirs:
        targets = [(os.path.abspath(d), "explicit --dir") for d in dict.fromkeys(dirs)]
    else:
        targets = detected
    removed = 0
    for tdir, who in targets:
        dest = os.path.join(tdir, NAME)
        if same_place(skill_root, dest):
            print(f"  – {dest}  (this IS the source copy — skipped)")
            continue
        if not os.path.exists(dest):
            print(f"  – {dest}  (not installed)")
            continue
        try:
            if os.path.isdir(dest):
                shutil.rmtree(dest)
            else:
                os.remove(dest)
            removed += 1
            print(f"  ✓ {dest}  (removed)  [{who}]")
        except OSError as exc:
            print(f"  ✗ {dest}  FAILED: {exc}", file=sys.stderr)
    return removed


def main():
    # Windows pipes default to the ANSI code page (GBK on zh-CN), which cannot
    # encode the ✓/✗/– markers below. Force UTF-8 so a redirected/piped setup
    # does not die with UnicodeEncodeError.
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure is not None:
            with contextlib.suppress(ValueError):
                reconfigure(encoding="utf-8", errors="replace")

    parser = _build_parser()
    args = parser.parse_args()
    clients = _parse_clients(args.client)
    for client_id in clients:
        if client_id not in CLIENT_IDS:
            print(f"Unknown client: {client_id}", file=sys.stderr)
            print(f"Valid clients: {', '.join(CLIENT_IDS)}", file=sys.stderr)
            sys.exit(2)

    dirs = [os.path.abspath(value) for value in args.dir]
    home = os.path.expanduser("~")
    xdg_config = os.environ.get("XDG_CONFIG_HOME") or os.path.join(home, ".config")
    app_data = os.environ.get("APPDATA") or os.path.join(home, "AppData", "Roaming")
    dsh_home = os.environ.get("DSH_HOME") or ""
    platform_name = sys.platform
    candidates = skill_candidates(home, xdg_config, os.getcwd(), dsh_home=dsh_home)
    detected = _detect_skill_dirs(candidates)
    client_specs = mcp_client_specs(home, xdg_config, app_data, platform_name, dsh_home=dsh_home)
    mcp_detected = detect_mcp_clients(home, xdg_config, app_data, platform_name, dsh_home=dsh_home)

    if args.list:
        _print_list(dirs, detected, client_specs, clients, mcp_detected)
        return

    wants_mcp = args.mcp or args.all or bool(clients)
    if args.uninstall:
        mode = "uninstall-all" if not args.mcp else "uninstall-mcp"
    elif args.all:
        mode = "all"
    elif args.mcp or clients:
        mode = "mcp"
    else:
        mode = "skill"

    targets = _resolve_client_targets(client_specs, mcp_detected, clients)
    failed = 0

    if mode == "uninstall-all":
        print(f"Uninstalling {NAME}\n")
        print("Skill directories:")
        _uninstall_skill(dirs, detected)
        print("\nMCP clients:")
        failed += _uninstall_mcp(targets)["failed"]
        print("\nDone. Restart any MCP client you removed the server from.")
        sys.exit(1 if failed else 0)
    if mode == "uninstall-mcp":
        print(f"Removing {NAME} from MCP configs\n")
        failed += _uninstall_mcp(targets)["failed"]
        print("\nDone. Restart any MCP client you removed the server from.")
        sys.exit(1 if failed else 0)

    installed = []
    if mode in ("skill", "all"):
        installed = _install_skill(dirs, detected, candidates)
        if not installed:
            if mode == "all":
                print("No Skill copy was installed (source == target, or all targets "
                      "failed); MCP entries will point at this source tree.")
            else:
                print("\nNothing was installed (source == target, or all targets failed).",
                      file=sys.stderr)
                sys.exit(1)

    if wants_mcp:
        if not targets:
            print("\nNo MCP clients detected — skipped MCP configuration.")
            print(f"Available clients: {', '.join(CLIENT_IDS)} "
                  "(use --client to pick one).")
        else:
            server_path_os = os.path.join(installed[0] if installed else skill_root,
                                          "server.mjs")
            server_path = server_path_os.replace("\\", "/")
            print(f"\nConfiguring MCP clients (server: {server_path})\n")
            result = _configure_mcp(targets, server_path)
            failed += result["failed"]
            print("")
            if not _report_mcp_handshake(server_path_os):
                failed += 1

    if mode in ("skill", "all"):
        if args.no_doctor:
            print("\nSkipping doctor (--no-doctor). Run it later: "
                  "python3 scripts/doctor.py\n")
        else:
            _run_doctor(installed)

    if failed:
        print(f"\nFinished with {failed} MCP error(s). Nothing was clobbered — "
              "fix the config and re-run.", file=sys.stderr)
        sys.exit(1)

    if mode == "mcp":
        if not targets:
            print("Nothing to configure. Re-run with --client <id> to pick a client.")
            return
        print(f"Done. Restart your MCP client to pick up {NAME}.\n"
              "Quick check without install: npx -y easy-websearch-mcp")
        return

    print("Done. Now just talk to your agent — no configuration needed:\n"
          '  "帮我查一下 rust async runtime 的最新资料"\n'
          '  "search for the latest webgpu news"\n'
          '  "读一下这个网页的内容: https://..."\n\n'
          "Optional upgrades (never required): set BRAVE_API_KEY, TAVILY_API_KEY,\n"
          "SERPER_API_KEY, EXA_API_KEY, FIRECRAWL_API_KEY, BOCHA_API_KEY, METASO_API_KEY,\n"
          "LINKUP_API_KEY, or OLLAMA_API_KEY — engines join automatically.\n"
          'Troubleshooting: README "Troubleshooting" section, or python3 scripts/doctor.py')


if __name__ == "__main__":
    main()
