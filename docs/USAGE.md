# easy-websearch Usage Guide

English | [简体中文](USAGE.zh-CN.md)

> End-to-end guide covering **one-command deploy, Agent Skill, MCP server, CLI recipes, optional keys, and troubleshooting**. Zero npm/pip dependencies — 11 keyless engines work out of the box.

---

## 1. 30-Second One-Command Deploy (Skill + MCP + CLI)

### macOS / Linux / Git Bash / PowerShell 7+

```bash
npm install -g easy-websearch && easy-websearch setup --all
```

### Windows PowerShell 5.1

```powershell
npm.cmd install -g easy-websearch
easy-websearch.cmd setup --list     # dry-run preview (zero writes)
easy-websearch.cmd setup --all      # install Skill + register MCP
```

### From a local clone (Node ≥18 or Python ≥3.9)

```bash
git clone https://github.com/xinghe-labs/easy-websearch
cd easy-websearch
node scripts/setup.mjs --all        # or python3 scripts/setup.py --all
```

### `setup` Quick Reference

| Command | What it does |
| --- | --- |
| `easy-websearch setup --list` | **Dry run**: lists detected Skill dirs, MCP clients, Node/Python versions, proxy status, and configured optional key count (never prints key values) |
| `easy-websearch setup --all` | **Full deploy**: installs Skill + registers MCP (auto-creates `.bak` backups) + runs MCP handshake & `doctor` |
| `easy-websearch setup` | Installs Skill only (backward-compatible default) |
| `easy-websearch setup --mcp` | Registers MCP in detected clients only |
| `easy-websearch setup --mcp --client claude-code,codex,cursor` | Targets specific MCP clients (`claude-code`, `claude-desktop`, `cursor`, `codex`, `opencode`, `gemini`, `dsh`) |
| `easy-websearch setup --all --no-doctor` | Offline deploy (skips network doctor probe; still verifies local 4-tool MCP handshake) |
| `easy-websearch setup --all --uninstall` | Cleanly removes `easy-websearch` Skill folders and MCP config entries without touching sibling entries |

---

## 2. Using as an Agent Skill

After `easy-websearch setup` or `npx skills add xinghe-labs/easy-websearch`, Agent-Skills-compatible agents automatically activate `SKILL.md` (Claude Code, Codex CLI, Pi, OpenCode, Cursor, Gemini CLI, DeepSeek Harness `~/.dsh/skills`, and `~/.agents/skills`).

Just talk to your agent naturally:

- *"Search for the latest Rust tokio releases from the past week"*
- *"Debug Next.js hydration mismatch using only nextjs.org and react.dev"*
- *"Read and summarize https://docs.python.org/3/library/sqlite3.html"*
- *"Deep research and compare PostgreSQL pgvector vs Qdrant vs Milvus"*

---

## 3. Using as an MCP Server

`easy-websearch setup --all` / `--mcp` writes the exact client schema automatically (with `.bak` backups). Manual snippets if you prefer:

### JSON clients (Claude Code `~/.claude.json`, Claude Desktop, Cursor `~/.cursor/mcp.json`, Gemini CLI `~/.gemini/settings.json`)

```json
{
  "mcpServers": {
    "easy-websearch": {
      "command": "npx",
      "args": ["-y", "easy-websearch", "mcp-serve"]
    }
  }
}
```
> With `npm install -g easy-websearch`, you can also use `"command": "easy-websearch", "args": ["mcp-serve"]` for instant startup.

### Codex CLI (`~/.codex/config.toml`)

```toml
[mcp_servers.easy-websearch]
command = "easy-websearch"
args = ["mcp-serve"]
```

### OpenCode (`~/.config/opencode/opencode.json`)

```json
{
  "mcp": {
    "easy-websearch": {
      "type": "local",
      "command": ["easy-websearch", "mcp-serve"],
      "enabled": true
    }
  }
}
```

### DeepSeek Harness / DSH (`~/.dsh/cordis.patch.yml` or `$DSH_HOME/cordis.patch.yml`)

> **Native DSH plugin (recommended)**: Install **[dsh-easysearch](https://github.com/xinghe-labs/dsh-easysearch)** (`dsh plugin add dsh-easysearch`) to register directly on DSH's `ctx.web` (`web_search` / `web_fetch` takeover + Settings UI + `deep_research`).

For MCP wiring, `easy-websearch setup --all` (or `easy-websearch setup --mcp --client dsh`) inserts this home-level Cordis patch automatically (applied across all DSH profiles: `web`, `desktop`, `headless`, `acp`, `sdk`). Manual snippet:

```yaml
- insert:
    - id: mcp-easy-websearch
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        serverName: easy-websearch
        transport: stdio
        command: npx
        args:
          - "-y"
          - "easy-websearch"
          - "mcp-serve"
```

> After restarting DSH, all 4 tools are exposed as `mcp__easy-websearch__web_search`, `mcp__easy-websearch__read_page`, `mcp__easy-websearch__deep_research`, and `mcp__easy-websearch__engine_status`. If installed globally (`npm install -g easy-websearch`), you can set `command: easy-websearch` with `args: ["mcp-serve"]` for faster startup.

### MCP Tools & Parameters

| Tool | Purpose | Key parameters |
| --- | --- | --- |
| `web_search` | Multi-engine RRF-fused search | `query` (req), `lang` (`zh`/`en`), `n`, `engines`, `site`, `exclude_site`, `since`, `fast`, `direct`, `no_cooldown`, `no_dedupe`, `max_per_domain`, `timeout`, `read_only` |
| `read_page` | URL → clean Markdown (preserves code blocks & tables) | `url` (req), `max_chars` (default 8000), `direct`, `timeout`, `read_only`; prepends a trusted `[via · chars · date]` header outside the untrusted content fence |
| `deep_research` | Multi-round sub-queries + page fetch + cross-hit evidence pack | `question` (req), `queries`, `depth`, `lang`, `since`, `engines`, `site`, `exclude_site`, `direct`, `max_searches`, `max_fetches` (`0` = search only), `no_cache`, `excerpt_chars`, `timeout`, `read_only` |

Pass `read_only: true` when the user requires a read-only run or no file writes. It disables page caching and cooldown/key-pool state writes. `no_cache` disables page caching only.

`web_search` accepts fractional `days`. For example, `0.5` selects the same
window as `since: "12h"`, subject to each provider's time-filter granularity.
Static `engine_status` includes `key_cooldown` when a configured credential is
cooling, with counts for cooling and available credentials and the time to the
next reset in minutes.

---

## 4. Using as a CLI (Practical Recipes)

Use `easy-websearch <subcommand>` globally, or run `node scripts/<script>.mjs` / `python3 scripts/<script>.py` directly (identical flags and JSON schemas).

### Multi-site docs debugging (`--site` OR grouping + `--exclude-site`)

```bash
easy-websearch search "Next.js hydration failed" \
  --site nextjs.org,react.dev,stackoverflow.com \
  --exclude-site csdn.net -n 6
```

### Freshness-filtered Chinese or English search

```bash
easy-websearch search "vLLM DeepSeek 部署 显存优化" --lang zh --since 30d -n 5
easy-websearch search "WebAssembly WASI 2026" --fast -n 5
```

`--fast` gives every engine a shared 4-second deadline: completed hits are
returned as they stand, engines still running are listed in `engines_cancelled`
(`kind: "deadline_exceeded"`, JSON `partial: true`) and are not put on
cooldown. MCP `web_search` takes `fast: true` for the same deadline.

### Exact DOI, arXiv, and GitHub `owner/repo` lookups

```bash
easy-websearch search "10.1038/nature14539" -n 4        # resolves directly via Crossref + OpenAlex
easy-websearch search "2305.10601" -n 5                 # arXiv + scholarly verticals
easy-websearch search "anthropics/claude-code" -n 5     # wakes GitHub + DeepWiki
```

### Reading web pages & localhost dev servers

```bash
easy-websearch fetch "https://docs.python.org/3/library/sqlite3.html" --max-chars 4000
easy-websearch fetch --allow-private "http://127.0.0.1:3000/docs" --json
```

### Multi-round deep research

```bash
easy-websearch research "PostgreSQL pgvector vs Qdrant vs Milvus" \
  --depth 2 --max-searches 3 --max-fetches 4 --json
```

### Persistent defaults (`config.json`)

Create `~/.config/easy-websearch/config.json` (or `$XDG_CONFIG_HOME/easy-websearch/config.json`); explicit CLI flags always override config defaults (UTF-8 BOM supported on Windows):

```json
{
  "lang": "en",
  "n": 8,
  "maxPerDomain": 2
}
```

---

## 5. Optional API Keys & Diagnostics

Zero API keys are required for the 11 keyless default engines + 36 intent-routed verticals. Adding any key upgrades the pool automatically (comma-separated multi-key rotation supported; see [references/providers.md](../references/providers.md)):

```bash
export BRAVE_API_KEY="key1,key2"
export TAVILY_API_KEY="..."
export SERPER_API_KEY="..."
export SEARXNG_BASE_URL="http://localhost:8080"
```

Health checks and troubleshooting:

```bash
easy-websearch doctor                   # check engine status (OK/WARN/FAIL/SKIP/unverified)
easy-websearch doctor --clear-cooldown  # clear benched engines
easy-websearch doctor --direct          # test without HTTP(S)_PROXY
```

- **Windows**: use `python` if `python3` triggers the Microsoft Store stub; all Python scripts force UTF-8 stdout/stderr so GBK consoles never crash.
- **Proxies**: `HTTPS_PROXY` / `HTTP_PROXY` are honored automatically (including built-in CONNECT tunneling in Node); CN endpoints and local/LAN hosts bypass the proxy automatically.
- **Minimal containers**: when `$HOME` is unset or read-only, cache/cooldown storage falls back to `os.tmpdir()` (or override with `XDG_CACHE_HOME`).
