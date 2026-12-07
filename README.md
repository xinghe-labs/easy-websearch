# easy-websearch

[English](README.md) | [简体中文](README.zh-CN.md) | [Usage Guide](docs/USAGE.md) | [使用教程](docs/USAGE.zh-CN.md)

[![engine-probe](https://github.com/xinghe-labs/easy-websearch/actions/workflows/engine-probe.yml/badge.svg)](https://github.com/xinghe-labs/easy-websearch/actions/workflows/engine-probe.yml)
[![Release](https://img.shields.io/github/v/release/xinghe-labs/easy-websearch)](https://github.com/xinghe-labs/easy-websearch/releases)
[![npm](https://img.shields.io/npm/v/easy-websearch)](https://www.npmjs.com/package/easy-websearch)
[![npm downloads](https://img.shields.io/npm/dw/easy-websearch)](https://www.npmjs.com/package/easy-websearch)
[![License: MIT](https://img.shields.io/badge/License-MIT-2F9E4F.svg)](LICENSE)
![Node](https://img.shields.io/badge/Node-%E2%89%A518-3C873A)
![Python](https://img.shields.io/badge/Python-%E2%89%A53.9-3776AB)

Multi-engine web search + page reader for AI coding agents — as a single
[Agent Skills](https://agentskills.io)-compatible skill folder.

**Zero-config**: 74 engines, with 9 keyless search engines in the default pool:
`ddg`, `bing`, `baidu`, `sogouweb`, `so360`, `mwmbl`, `degoog`, `examcp` and
`parallelmcp`.
**Better with keys**: optional credentials enable more engines — see the
[engine keys table](#engine-keys-all-optional) for a selection and the
[full provider catalogue](references/providers.md) for all 74 engines.
Failing engines enter a cooldown based on the failure type, so one bad engine
never burns the whole request.

```text
query ──► [ ddg ] [ bing ] [ baidu ] [ brave ] [ tavily ] [ serper ] [ exa ]
              │        │        │        │        │         │        │
              └──────── per-engine timeout, independent failover ────────┘
                 [+ firecrawl, bocha, metaso, linkup, ollama w/ keys]
                 [+ searxng when SEARXNG_BASE_URL is configured]
                              ▼
              Reciprocal Rank Fusion + URL dedup
                              ▼
            ranked results, engine attribution, JSON output
```

Plus keyless backups (AnySearch, Keenable, Sogou Weixin) for when the
baselines degrade, a `doctor` self-check command, and a failure cooldown.

## Quick start

**1. One-command deploy** (CLI + Skill + MCP for Claude Code / Claude Desktop / Cursor / Codex / OpenCode / Gemini CLI):

```bash
npm install -g easy-websearch && easy-websearch setup --all
```

Or install only the Agent Skill: `npx skills add xinghe-labs/easy-websearch`
(Windows PowerShell 5.1, offline installs, `--list` preview, and full recipes → see **[docs/USAGE.md](docs/USAGE.md)**).

**2. Verify** (optional but recommended — no API key needed for this):

```bash
easy-websearch doctor                                    # npm install path
node ~/.agents/skills/easy-websearch/scripts/doctor.mjs  # skills add path
```

**3. Use it** — talk to your agent, or run the CLI. No configuration, no
flags to remember:

> “帮我查一下 rust async runtime 的最新资料” · “search for the latest webgpu news” · “读一下这个网页讲了什么：https://…”

```bash
easy-websearch search "大模型 本地部署" --lang zh -n 5
```

That's it — the baseline (9 keyless engines, DuckDuckGo + Bing + Baidu included)
works with zero API keys; optional keys upgrade the pool automatically (see
[Engine keys](#engine-keys-all-optional)).

## Why easy-websearch

| | built-in web tools | single-engine skills | **easy-websearch** |
|---|---|---|---|
| Works with no API key | agent-dependent | often not | ✅ 9 keyless engines out of the box |
| Survives engine blocks/rate limits | n/a | ❌ single point of failure | ✅ failover + fusion + cooldown |
| Chinese sources | varies | rarely tuned | ✅ `cn-zh` / `zh-CN` region tuning, Baidu + CSDN/知乎/juejin reachable |
| Tells you *which* engines answered | no | no | ✅ per-engine status + per-hit attribution |
| Runtime deps | — | often npm/pip | ✅ zero (Node ≥18 **or** Python ≥3.9 stdlib; macOS / Linux / Windows / WSL) |
| Proxy-aware | varies | rarely | ✅ honors `HTTPS_PROXY` (incl. a CONNECT tunnel for Node `fetch`) |

<p align="center"><img src="assets/demo.svg" alt="easy-websearch real search output: engines status + fused results" width="720"></p>

## Install

One folder, three ways to use it — pick any combination, they share the same
engines, filters and cooldown:

| Shape | Entry point | Who calls it |
|---|---|---|
| **Agent skill** | `SKILL.md` + `scripts/` | the agent, mid-conversation |
| **MCP server** | `server.mjs` (stdio JSON-RPC) | Claude Desktop / Cursor / any MCP client |
| **CLI** | `bin/cli.mjs` → `easy-websearch` | you, in a terminal |

### 1. As an agent skill (Claude Code / Codex / Pi / OpenCode / Cursor / Gemini CLI…)

The agent then searches automatically whenever you ask it to.

```bash
# skills CLI (re-running updates in place)
npx skills add xinghe-labs/easy-websearch

# or clone directly
git clone https://github.com/xinghe-labs/easy-websearch ~/.claude/skills/easy-websearch

# or let the skill install itself and verify the engines
node scripts/setup.mjs            # detects ~/.claude/skills, ~/.agents/skills, ~/.codex/skills, ~/.pi/agent/skills, ~/.config/opencode/skills, ~/.cursor/skills, ~/.gemini/skills, project dirs
node scripts/setup.mjs --list     # zero-write preview: dirs, MCP clients, runtime/env
node scripts/setup.mjs --dir ~/.agents/skills   # explicit target (repeatable)
node scripts/setup.mjs --no-doctor              # install without the network probe

# one command: Skill + MCP for every detected client
npx -y easy-websearch setup --all
node scripts/setup.mjs --mcp                    # MCP only
node scripts/setup.mjs --all --client cursor,codex   # explicit clients
node scripts/setup.mjs --all --uninstall        # remove Skill + MCP entry
```

`setup.mjs` installs only the publishable files (the same allow-list as
`package.json` `files`), then runs `doctor` from the installed copy, so a broken
install fails loudly instead of silently. `--all` also configures Claude Code,
Claude Desktop, Cursor, Codex CLI, OpenCode and Gemini CLI when detected;
existing configs get a `.bak` backup, and corrupt JSON/TOML is never
overwritten. Valid `--client` ids: `claude-code`, `claude-desktop`, `cursor`,
`codex`, `opencode`, `gemini` (comma-separated or repeated).

### 2. As an MCP server

No install needed — point your client at `server.mjs`, or run the npm bin
without installing:

```bash
npx -y easy-websearch-mcp
```

It speaks JSON-RPC 2.0 over stdio and exposes four tools: `web_search`,
`read_page`, `deep_research`, `engine_status`.

```json
{
  "mcpServers": {
    "easy-websearch": {
      "command": "node",
      "args": ["/absolute/path/to/easy-websearch/server.mjs"]
    }
  }
}
```

Or let the client launch the published package:

```json
{"mcpServers":{"easy-websearch":{"command":"npx","args":["-y","easy-websearch-mcp"]}}}
```

Same tools from a terminal, for debugging:

```bash
easy-websearch mcp-serve          # npm install -g route
# or: node server.mjs
```

A request/response pair, so you can script against it:

```bash
echo '{"jsonrpc":"2.0","id":1,"method":"tools/call",
       "params":{"name":"web_search","arguments":{"query":"webgpu","n":3}}}' \
  | node server.mjs
```

`engine_status` reports every engine with its tier (`always` / `on intent` /
`opt-in` / `self-hosted` / `need a key`) and whether its key is configured —
useful before blaming the network.

### 3. As a CLI

```bash
npm install -g easy-websearch
```

Gives you the `easy-websearch` command everywhere. Or run without installing:
`npx easy-websearch@latest doctor`

```bash
easy-websearch search "大模型 本地部署" --lang zh -n 5
easy-websearch search "webgpu" --engine ddg,bing --json
easy-websearch fetch "https://example.com/article"
easy-websearch research "compare local LLM deployment options" --json
easy-websearch doctor
easy-websearch setup --list
easy-websearch setup --all
easy-websearch mcp-serve
```

Every subcommand forwards its flags to the matching script unchanged, so
`easy-websearch search --help` and `node scripts/search.mjs --help` describe
the same options.

> Behind the GFW? Direct GitHub access can be flaky — the **npm route**
> (`npm install -g easy-websearch`) never touches GitHub and is the most
> reliable install path there.

### Engine keys (all optional)

Every key is optional. Most keyed engines join the default pool when configured;
intent-routed and opt-in engines keep their routing rules. Selected providers
are listed below; the [full catalogue](references/providers.md) covers all 74 engines:

| Order | Engine | What it adds | Free | Sign up (direct link) | Env var |
|---|---|---|---|---|---|
| 1 | **Brave** | stable international results | 2,000/mo | [brave.com/search/api](https://brave.com/search/api/) → Free plan | `BRAVE_API_KEY` |
| 2 | **Tavily** | LLM-friendly summaries | 1,000/mo | [app.tavily.com](https://app.tavily.com/) | `TAVILY_API_KEY` |
| 3 | **Ollama** | one more solid source | free account | [ollama.com](https://ollama.com/) → Account → API keys | `OLLAMA_API_KEY` |
| 4 | **Bocha 博查** | best Chinese web results | grant (paid) | [open.bochaai.com](https://open.bochaai.com/) | `BOCHA_API_KEY` |
| 5 | **Serper** | Google results | 2,500 one-time | [serper.dev](https://serper.dev/) | `SERPER_API_KEY` |
| 6 | **Exa** | semantic search | $10/mo credits | [dashboard.exa.ai](https://dashboard.exa.ai/) | `EXA_API_KEY` |
| 7 | **Firecrawl** | search + better `fetch` | 1,000/mo | [firecrawl.dev](https://firecrawl.dev/) | `FIRECRAWL_API_KEY` |
| 8 | **Metaso 秘塔** | Chinese AI search | grant (paid) | [metaso.cn/search-api/api-keys](https://metaso.cn/search-api/api-keys) | `METASO_API_KEY` |
| 9 | **Linkup** | sourced answers | free tier | [linkup.so](https://linkup.so/) | `LINKUP_API_KEY` |
| 10 | **Google CSE** | official Google results (keyed) | 100/day | [programmablesearchengine.google.com](https://programmablesearchengine.google.com/) + [console.cloud.google.com](https://console.cloud.google.com/) | `GOOGLE_API_KEY` + `GOOGLE_CX` |
| 11 | **Gitee** | CN code search (tokened) | free token | [gitee.com/profile/personal_access_tokens](https://gitee.com/profile/personal_access_tokens) | `GITEE_TOKEN` |
| — | AnySearch / Keenable | keyless backups (opt-in) | anonymous OK | [anysearch.com](https://anysearch.com/) / [keenable.ai](https://keenable.ai/) | `ANYSEARCH_API_KEY` / `KEENABLE_API_KEY` |

Keyless vertical engines join automatically on matching queries (no keys,
no config): Wikipedia / HN / Juejin / CSDN / arXiv / OpenAlex / Crossref /
PubMed / HuggingFace / Semantic Scholar (papers — often rate-limited
keyless; a free `S2_API_KEY` raises the limit) / Bing News / GitHub /
Stack Exchange / DeepWiki / Context7. Mwmbl is already in the default pool;
Gitee requires `GITEE_TOKEN`.

Put keys in your agent's env (e.g. Claude Code `~/.claude/settings.json`):

```json
{ "env": { "BRAVE_API_KEY": "…", "TAVILY_API_KEY": "…" } }
```

Then `easy-websearch doctor` (or `node scripts/doctor.mjs`) — each missing
key prints where to get it.

Any `*_API_KEY` also accepts **several keys** (comma, semicolon or newline
separated). The engine rotates through them and benches only the key that
failed, so one exhausted free tier does not take the engine down.

Common aliases are accepted too, so an existing export usually just works:
`KIMI_API_KEY` → `MOONSHOT_API_KEY`, `GOOGLE_CSE_API_KEY` → `GOOGLE_API_KEY`,
`SEMANTIC_SCHOLAR_API_KEY` → `S2_API_KEY`. Kimi keys are regional —
`MOONSHOT_API_KEY` targets `api.moonshot.cn`; set
`KIMI_BASE_URL=https://api.moonshot.ai` for an international key.

## Self-hosted SearXNG (unlimited, no keys)

Full deployment guide (docker-compose, settings.yml, remote servers, NAT,
network gotchas): [`docs/searxng-setup.md`](docs/searxng-setup.md).

If you run [SearXNG](https://docs.searxng.org/) yourself (docker one-liner:
`docker run -p 8080:8080 searxng/searxng`), point the skill at it:

```bash
export SEARXNG_BASE_URL=http://localhost:8080   # or https://searx.example.com
```

The `searxng` engine joins the pool automatically. Two requirements on the
instance side:

1. **JSON format enabled** — in `settings.yml`:
   ```yaml
   search:
     formats:
       - html
       - json
   ```
   (If it's missing, doctor/search reports: `SearXNG rejected JSON — add
   'json' to search.formats in settings.yml`.)
2. **Reachability** — the skill honors `HTTPS_PROXY`; a local instance should
   be reachable directly.

A private instance gives you an unlimited engine with no API keys and no
rate limits — a clean alternative to sharing accounts.

## Research mode

Multi-round evidence collection (the agent writes the answer):

```bash
easy-websearch research "compare local LLM deployment options" --json
```

Decomposes into sub-queries → parallel search → fetches top pages → outputs
a structured evidence pack with cross-hit annotations. The agent reads this
and writes the cited answer.

The pack opens with a `quality` gate (`strong` / `fair` / `weak` / `insufficient` — sources,
domains, pages actually read, dated hits) so a thin pack is visible before
anyone writes an answer from it. Page text arrives inside
`<<<UNTRUSTED PAGE CONTENT>>>` fences, and pages are cached for 6 h so a
follow-up question on the same topic re-reads them for free (`--no-cache`
disables it).

## Usage

The agent runs these itself when you ask it to search; you can also run them directly.

```bash
# search (Node or Python — both included, zero deps)
node scripts/search.mjs "large language model local deployment" --lang zh -n 5
python3 scripts/search.py "fusion reactor progress 2026" --days 30

# filters
node scripts/search.mjs "webgpu tutorial" --site developer.mozilla.org --exclude-site pinterest.com

# machine-readable
node scripts/search.mjs "qwen3 benchmarks" --json

# read a page as Markdown (same reader as MCP read_page)
node scripts/fetch.mjs "https://example.com/some/article"
```

Five-step reader fallback: direct fetch → keyless exa MCP → keyless parallel MCP
→ Firecrawl (when `FIRECRAWL_API_KEY` is set) → r.jina.ai. Direct fetch honors
proxy settings; `--direct` bypasses them.

Example output (text mode):

```text
engines:
  ddg: 10 results in 1214ms
  bing: 10 results in 786ms

1. 大模型本地部署保姆级教程 ...
   https://blog.csdn.net/...
   本文分享大模型本地部署基础知识...
   [bing, ddg]          ← hit by both engines ⇒ ranked first
```

## How fusion works

Each engine returns a ranked list. A URL found at rank *r* by an engine
contributes `1/(60+r)` to its score (Reciprocal Rank Fusion). Scores are
summed across engines after URL normalization (tracking params stripped,
Bing `/ck/a` and DDG `/l/?uddg=` redirects decoded), so pages that
*multiple independent engines* agree on rise to the top.

Failure is expected and handled: any engine can time out, get rate-limited,
or serve an anti-bot page — its status is reported, it enters a cooldown
(skipped on subsequent default runs; override with `--engine` or
`--no-cooldown`), and fusion proceeds with the rest. The bench length follows
the failure: 10 min transient, 30 min for a bad/expired key, 60 min for a
rate limit (or whatever `Retry-After` names). If *all* engines fail, you get
their error messages, not silence.

Two post-fusion passes keep a thin result set honest: near-duplicate hits (the
same article syndicated on five sites) collapse to the best-ranked copy, and
hits are then interleaved by site — one domain is capped at 3 of the returned
results, and its 2nd/3rd hits stop forming a block. Nothing is silently
dropped: anything past the cap moves to the tail.

## Layout

Both runtimes follow `parse` → `route` → `run` → `rank` → `render`:

```text
scripts/
  search.mjs / search.py       pipeline + compatible public exports
  cli.mjs / cli.py             arguments, config, aliases
  query.mjs / query.py         query construction + intent routing
  http.mjs / http_io.py        HTTP, proxies, retries, text cleanup
  rank.mjs / rank.py           fusion + result filtering
  state.mjs / state.py         key pools + cooldown state
  engines/
    catalog.json              shared metadata for all 74 engines
    registry.mjs / registry.py binds catalog rows to functions
    scrape.mjs / scrape.py     HTML-scraped engines
    api.mjs / api.py           API engines
    __init__.py               Python package entry
  doctor.mjs / doctor.py       per-engine health
tests/                        parity matrix (see below)
```

`catalog.json` is the single source of engine metadata for **both** runtimes:
the Python twin reads the same file, so an engine cannot be keyless in one and
keyed in the other. Each runtime only binds names to functions; if the catalog
and the code disagree, both fail at import.

Every assertion in `tests/` runs twice, once per runtime (`bash tests/parity.sh`
— network-free, 10 suites). `tests/e2e.sh` is the network matrix and runs
nightly in CI.

## Health check & troubleshooting

```bash
easy-websearch doctor          # per-engine status, latency, config gaps
node scripts/doctor.mjs        # same, from a skill folder
python3 scripts/doctor.py --json
```

**An engine says `skipped (cooldown: 30m auth)`** — it failed recently (timeout,
bot-block, bad key). Failing engines are skipped on default searches so they
don't burn every request; the length follows the failure class (10 min
transient, 30 min auth/quota, 60 min rate limit). State lives in
`$XDG_CACHE_HOME/easy-websearch/cooldowns.json` (`~/.cache/...` by default).
Reset it with `easy-websearch doctor --clear-cooldown`, bypass per-run with
`--no-cooldown`, or name the engine explicitly (`--engine ddg`).

**DDG fails with timeout / HTTP 202** — DuckDuckGo blocks some networks.
Bing stays reachable from most networks; setting `HTTPS_PROXY` also helps
(both runtimes honor it).

**Bing says `bot junk detected`** — Bing served an anti-bot page disguised
as results. The guard failed the engine soft so other engines cover; retry
later or use a keyed engine.

## Requirements

- Node ≥ 18 (`scripts/*.mjs`) or Python ≥ 3.11 (`scripts/*.py`) — one is enough
- Outbound HTTPS. Behind a proxy? Set `HTTPS_PROXY`; both runtimes honor it.

## Known limits (honesty section)

- Baseline HTML scraping (DDG/Bing) can break when engines change markup —
  CI re-probes engines weekly and opens an issue when one dies.
- `--days` / `--since` is approximate on DDG (day/week/month granularity) and
  not supported by Bing HTML, bingnews, or the vertical engines (arxiv, github,
  hn, pubmed…). Those still run and say `time window not applied by this
  engine` rather than pretending the filter applied.
- Baidu/Sogou anti-bot pages are fingerprint-sensitive: the node runtime
  passes consistently; the python runtime may intermittently hit
  verification pages — those engines fail soft and other engines cover.

## License

MIT
