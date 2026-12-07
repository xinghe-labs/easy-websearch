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
| [npm](https://www.npmjs.com/package/easy-websearch) | ✅ LIVE — `easy-websearch@0.2.5`, `latest` dist-tag points at it. 发版自动发布：`publish-npm` workflow 在 release published 时触发，repo secret `NPM_TOKEN` 已配置。跳过而不是报错的三种情况：tag ≠ `package.json` 版本、版本已在 npm 上、token 缺失。手动发布：`npm publish --access public --tag latest`（低于当前 latest 的新版本必须显式给 `--tag`，否则 npm 拒绝）。注意 `1.9.0` 等旧编号版本仍留在 npm 历史里，可以 `npm dist-tag add easy-websearch@<v> latest` 随时切换 | ⭐ highest traffic |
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
>   Zero-dependency multi-engine web search, code-preserving URL-to-Markdown
>   reader, and deep-research evidence pack (Agent Skill + MCP server + CLI).
>   Works with zero API keys (9 keyless engines out of the box, 74 total with
>   optional keys & intent routing), RRF fusion, failure cooldowns, and
>   one-command deployment (`npm i -g easy-websearch && easy-websearch setup --all`)
>   for Claude Code, Claude Desktop, Cursor, Codex, OpenCode, and Gemini CLI.

Suggested PR title: `Add easy-websearch (multi-engine web search skill + MCP server + CLI)`

### Announcement post — r/ClaudeAI / r/LocalLLaMA (EN)

> **I built a zero-dependency web search + page reader + deep research tool for AI coding agents — 9 keyless engines out of the box, one-command Skill + MCP deploy**
>
> Most search skills or MCP servers bind to one provider and one paid API key,
> then break the moment they hit a rate limit or anti-bot wall.
>
> `easy-websearch` (`v0.2.5`) is MIT-licensed, zero-dependency (Node ≥18 or
> Python ≥3.9 stdlib only), and gives your coding agent **74 catalogued
> engines** with **9 keyless engines working out of the box** (DuckDuckGo,
> Bing, Baidu, Sogou, 360, Mwmbl, Degoog, Exa MCP, Parallel MCP) plus automatic
> intent routing for GitHub, DeepWiki, arXiv, Crossref/DOI, OpenAlex, Wikipedia,
> Hacker News, etc.
>
> **30-second one-command deploy (Skill + MCP + CLI):**
> ```bash
> npm install -g easy-websearch && easy-websearch setup --all
> ```
> Or preview without writing a single file first: `easy-websearch setup --list`
>
> What `setup --all` does:
> - Auto-detects installed Skill dirs & MCP configs for **Claude Code, Claude Desktop, Cursor, Codex CLI, OpenCode, and Gemini CLI**
> - Auto-creates `.bak` backups before updating JSON/TOML (never touches other servers or corrupt configs; `--uninstall` cleans up cleanly)
> - Runs an offline 4-tool MCP handshake (`web_search`, `read_page`, `deep_research`, `engine_status`) + engine health check
>
> Highlights:
> - **RRF fusion + typed cooldowns**: every hit is attributed to its engines; failing providers cool down independently without killing the search
> - **Code-preserving page reader (`read_page` / `fetch`)**: 5-step fallback chain (direct → Exa MCP → Parallel MCP → Firecrawl → Jina), preserves `<pre><code>` fences & indentation, 5 MB cap, SSRF guard, and prompt-injection fencing
> - **Deep research (`deep_research` / `research`)**: multi-round sub-queries, 6h page cache, cross-hit corroboration, and quality gating
> - **Cross-OS**: tested in CI on Linux, macOS, and Windows (PowerShell / Git Bash / WSL)
>
> Repo: https://github.com/xinghe-labs/easy-websearch
> Usage guide: https://github.com/xinghe-labs/easy-websearch/blob/main/docs/USAGE.md

### Short post — X / Twitter (EN)

> Shipped `easy-websearch` v0.2.5 — a zero-dependency web search + Markdown reader + deep research tool for Claude Code, Cursor, Codex, OpenCode & Gemini CLI.
>
> One command sets up CLI + Skill + MCP (with `.bak` backups):
> `npm i -g easy-websearch && easy-websearch setup --all`
>
> - 9 keyless engines out of the box (74 total w/ optional keys)
> - RRF fusion + per-engine attribution + failure cooldowns
> - Preserves `<pre><code>` blocks & tables, SSRF + prompt-injection fenced
> - Node ≥18 or Python ≥3.9 stdlib only
>
> https://github.com/xinghe-labs/easy-websearch

### 宣传帖 — V2EX（分享创造）/ Linux.do（中文）

> **标题：开源了一个零依赖 AI 搜索工具 easy-websearch：9 个免 Key 引擎开箱即用，一条命令自动配齐 Claude / Codex / Cursor / OpenCode / Gemini 的 Skill + MCP**
>
> 平时用 Claude Code / Codex / Cursor / OpenCode 写代码时，内置搜索要么限流、要么搜不到中文技术资料，市面上的搜索 MCP/Skill 又大多绑死一个付费 API Key。
>
> 于是做了 **easy-websearch**（MIT 开源，刚发 `v0.2.5`），特点是**零第三方依赖、免 Key 开箱可用、一包三形态（Skill + MCP + CLI）**：
>
> **30 秒一键部署（macOS / Linux / Git Bash / PowerShell 7+）：**
> ```bash
> npm install -g easy-websearch && easy-websearch setup --all
> ```
> （Windows 自带 PowerShell 5.1 分两行跑：`npm.cmd install -g easy-websearch` → `easy-websearch.cmd setup --list` 预览后跑 `--all`）
>
> **这条命令会自动做什么：**
> - 自动探测本机已安装的 **Claude Code、Claude Desktop、Cursor、Codex CLI、OpenCode、Gemini CLI**（没装的软件跳过，绝不乱建目录）
> - 一键装好 Skill 目录 + 自动按对应格式（JSON / Codex TOML / OpenCode schema）写入 MCP 配置；修改前自动备份 `.bak`，不动原有其他 MCP 服务，支持 `--uninstall` 一键清理
> - 装完自动做本地 4 工具 MCP 握手 + 引擎体检
>
> **核心能力：**
> 1. **74 个引擎、9 个免 Key 默认开箱**：DuckDuckGo / Bing / 百度 / 搜狗 / 360 / Mwmbl / Degoog / Exa MCP / Parallel MCP；按意图自动路由 GitHub / DeepWiki / arXiv / DOI / 掘金 / CSDN / 维基等垂直源
> 2. **RRF 多源融合 + 分级冷却**：单引擎被反爬或限流自动冷却降级，不拖垮整体；支持多站点 `OR`（`--site nextjs.org,react.dev`）、时间窗 `--since 7d`、DOI/arXiv/`owner/repo` 直查
> 3. **代码友好的网页阅读器（`read_page` / `fetch`）**：直连 → Exa MCP → Parallel MCP → Firecrawl → Jina 五级回退，保留 `<pre><code>` 缩进与语言围栏、多行表格、防提示注入围栏、SSRF 保护（支持 `--allow-private` 抓本地服务）
> 4. **多轮深度调研（`deep_research` / `research`）**：自动拆子查询 + 6 小时页面缓存 + 交叉印证 + 质量门控
> 5. **国内与跨平台友好**：纯 Node ≥18 / Python ≥3.9 双实现，自动走 `HTTPS_PROXY` 且国内引擎/局域网自建 SearXNG 自动直连；已过 Linux / macOS / Windows 三系统 CI
>
> GitHub：https://github.com/xinghe-labs/easy-websearch
> 中文完整使用教程：https://github.com/xinghe-labs/easy-websearch/blob/main/docs/USAGE.zh-CN.md
>
> 欢迎试用拍砖，特别是不同代理环境和各类客户端的适配反馈！

### 宣传帖 — 掘金（偏技术实战风格）

> **标题：给 AI 编程助手装个“永不掉线”的多引擎搜索：零依赖、免 Key 开箱、一条命令打通 Skill + MCP + CLI**
>
> 很多同学给 Claude Code / Cursor / Codex 配联网搜索时都会踩三个坑：
> 1. 绑单个搜索引擎，一遇到反爬/限流就全挂；
> 2. 抓回来的技术文档把代码块缩进全压扁了，或者混进满屏侧边栏和登录墙；
> 3. 每个客户端（Claude JSON、Codex TOML、OpenCode schema）MCP 配置格式都不一样，配起来太折腾。
>
> 最近把开源项目 **easy-websearch** 升级到了 `v0.2.5`，把这三个痛点一次性解掉了：
>
> - **一键三端部署**：`npm install -g easy-websearch && easy-websearch setup --all`（先用 `--list` 可零写入预览），自动识别本机已装的 Claude Code / Claude Desktop / Cursor / Codex / OpenCode / Gemini CLI，写前自动 `.bak` 备份并做 MCP 握手校验；
> - **9 个免 Key 引擎开箱 + 74 引擎可扩展**：RRF 倒数排名融合，每条结果标明来源引擎与交叉印证次数；单引擎故障自动按类型分级冷却，配置 Brave / Tavily / 博查 / 秘塔 / SearXNG 等可选 Key 后自动加入池子；
> - **专为写代码优化的网页抓取**：五级回退链 + `<pre><code>` 围栏缩进保留 + 表格保留 + 5 MB 流式上限 + 不可信内容围栏，实测抽取语料 100% 召回 / 100% 精确；
> - **零第三方依赖双运行时**：Node ≥18 与 Python ≥3.9 标准库双实现，跨 Windows / macOS / Linux / WSL 均可用。
>
> 仓库地址：https://github.com/xinghe-labs/easy-websearch
> 30 秒上手教程：https://github.com/xinghe-labs/easy-websearch/blob/main/docs/USAGE.zh-CN.md

## 4. Post-release

- [ ] Watch the first issues; engine parser breakage is the most likely kind — `references/engine-notes.md` documents each parser's assumptions
- [ ] Verify `npx skills add xinghe-labs/easy-websearch` and `npx easy-websearch --version` after publishing `v0.2.5`
