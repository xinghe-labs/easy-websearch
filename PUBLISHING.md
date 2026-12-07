# Publishing checklist

Steps to ship easy-websearch to the skill marketplaces. Replace `<you>` with
the GitHub username.

## 1. GitHub repo — ✅ DONE 2026-11-07

- [x] Repo live: `xinghe-labs/easy-websearch` (public, main, topics set)
- [x] CI `engine-probe` enabled and passing
- [x] `v0.1.1` tagged, `.github/releases/v0.1.1.md` written (tags were renumbered from the original `v1.x` series — see `CHANGELOG.md`)

## 2. Skill directories + npm

| Channel | How | Priority |
|---|---|---|
| [skills.sh](https://skills.sh) | Auto-lists repos installable via `npx skills add <you>/easy-websearch` — verify after push | ⭐ highest traffic |
| [npm](https://www.npmjs.com/package/easy-websearch) | ✅ LIVE — `easy-websearch@0.2.3`, `latest` dist-tag points at it. 发版自动发布：`publish-npm` workflow 在 release published 时触发，repo secret `NPM_TOKEN` 已配置。跳过而不是报错的三种情况：tag ≠ `package.json` 版本、版本已在 npm 上、token 缺失。手动发布：`npm publish --access public --tag latest`（低于当前 latest 的新版本必须显式给 `--tag`，否则 npm 拒绝）。注意 `1.9.0` 等旧编号版本仍留在 npm 历史里，可以 `npm dist-tag add easy-websearch@<v> latest` 随时切换 | ⭐ highest traffic |
| [awesomeskill.ai](https://awesomeskill.ai) | Submit URL via site form (`/submit`) | high |
| [ComposioHQ/awesome-claude-skills](https://github.com/ComposioHQ/awesome-claude-skills) | PR adding entry to the curated list | high |
| [agentscli marketplace](https://marketplace.agentscli.com/submit) | Submit via form (需登录) | medium |
| clawhub (openclaw/skills) | Optional; archive of OpenClaw skills | low |

## 3. Ready-to-paste submission copy

### awesomeskill.ai / agentscli form

> **Name:** easy-websearch
> **URL:** https://github.com/xinghe-labs/easy-websearch
> **Category:** web-research
> **Description:** Multi-engine web search, URL-to-Markdown page reader, and
> deep-research evidence collector for AI coding agents — shipped as an Agent
> Skill, stdio MCP server (`server.mjs`), and CLI (`easy-websearch`). Works
> with zero API keys (9 keyless search engines out of the box: DuckDuckGo,
> Bing, Baidu, Sogou, 360, Mwmbl, Degoog, Exa MCP, Parallel MCP; 74 engines
> total with optional keys and intent-based vertical routing for GitHub, arXiv,
> npm, PyPI, Wikipedia, CSDN, Juejin, etc.). Fuses results with Reciprocal Rank
> Fusion, attributes every hit to its sources, enforces failure cooldowns, and
> fences untrusted page content. Zero npm/pip dependencies — Node ≥18 or Python
> ≥3.9 stdlib only; works on macOS, Linux, Windows (PowerShell/Git Bash/WSL)
> and minimal containers.
> **Tags:** web-search, agent-skills, mcp, claude-code, codex, multi-engine, zero-config

### ComposioHQ/awesome-claude-skills PR entry

> - [easy-websearch](https://github.com/xinghe-labs/easy-websearch) —
>   Multi-engine web search, URL-to-Markdown page reader, and deep-research
>   evidence pack skill + MCP server + CLI. Zero API keys required (9 keyless
>   engines out of the box, 74 engines total with optional keys and intent
>   routing), RRF fusion, failure cooldowns, and zero dependencies (Node ≥18 or
>   Python ≥3.9 stdlib). Cross-OS (macOS / Linux / Windows / WSL) and Chinese-source
>   optimized.

Suggested PR title: `Add easy-websearch (multi-engine web search skill + MCP server)`

### Announcement post — r/ClaudeAI / X (EN)

> **I built a zero-dependency web-search skill + MCP server for AI coding agents — 9 keyless engines out of the box, 74 total**
>
> Most search skills bind to one engine and one API key, then die the moment
> that endpoint rate-limits or blocks them. `easy-websearch` runs 9 keyless
> engines by default (DuckDuckGo, Bing, Baidu, Exa MCP, Parallel MCP, and more),
> automatically routes technical/academic queries to vertical engines (GitHub,
> arXiv, npm, PyPI, StackExchange, DeepWiki, Context7), fuses results with
> Reciprocal Rank Fusion, and benches failing engines on a typed cooldown so
> one bad provider never kills a search.
>
> - **One package, three shapes**: Agent Skill (`npx skills add xinghe-labs/easy-websearch`), stdio MCP server (`server.mjs` with `web_search` / `read_page` / `deep_research` / `engine_status`), or global CLI (`npm i -g easy-websearch`)
> - **Multi-agent**: works in Claude Code, Codex CLI, Pi, OpenCode, Cursor, Gemini CLI (`setup.mjs` auto-detects all of them)
> - **Zero deps, cross-OS**: Node ≥18 or Python ≥3.9 stdlib only — tested on macOS, Linux, Windows (PowerShell/Git Bash/WSL), and minimal containers
> - **URL → clean Markdown + deep research**: multi-fallback page reader (direct + reader fallbacks, 5 MB cap, prompt-injection fencing) and multi-round evidence packs with cross-hit & quality gating
> - **Optional keys scale it to 74 engines** (Brave, Tavily, Serper, Exa, Firecrawl, Bocha, Metaso, SearXNG, multi-key rotation)
>
> https://github.com/xinghe-labs/easy-websearch

### 宣传帖 — 掘金 / V2EX（中文）

> **给 AI 编程 agent 做了个零依赖、免 key 开箱即用的多引擎搜索 + 网页读取 + 深度研究工具（Skill / MCP / CLI 三合一）**
>
> 市面上的搜索 skill 大多绑死一个引擎、要配一个付费 key，被限流或反爬就全灭。
> `easy-websearch` 内置 74 个引擎，默认 **9 个免 Key 引擎开箱即用**（DuckDuckGo、Bing、百度、搜狗、360、Exa MCP、Parallel MCP 等），还会按查询意图自动路由 GitHub / arXiv / npm / PyPI / 掘金 / CSDN 等垂直源；多源结果用 RRF 融合排序、标注来源与交叉印证，单引擎故障自动分级冷却降级。
>
> - **一包三形态**：支持 Agent Skill（`npx skills add xinghe-labs/easy-websearch`）、标准 stdio MCP 服务（`web_search` / `read_page` / `deep_research` / `engine_status`）、全局 CLI（`npm i -g easy-websearch`）
> - **多 Agent 与多系统兼容**：Claude Code / Codex CLI / Pi / OpenCode / Cursor / Gemini CLI 通用；macOS / Linux / Windows（PowerShell / Git Bash / WSL）/ 容器均可用
> - **零第三方依赖**：纯 Node ≥18 或 Python ≥3.9 标准库双实现，不装任何 npm/pip 包
> - **网页正文抓取 + 深度研究**：多链路抓取转 Markdown（带 5 MB 体积上限、表格保留、防注入围栏）与多轮证据包质量门控
> - **中文与网络环境优化**：`cn-zh` / `zh-CN` 区域调优，国内直连可用，有代理自动走 `HTTPS_PROXY`（Node 内置 CONNECT 隧道）
>
> https://github.com/xinghe-labs/easy-websearch

## 4. Post-release

- [ ] Watch the first issues; engine parser breakage is the most likely kind — `references/engine-notes.md` documents each parser's assumptions
- [ ] Verify `npx skills add xinghe-labs/easy-websearch` and `npx easy-websearch --version` after publishing the next release tag (`v0.3.0`)
