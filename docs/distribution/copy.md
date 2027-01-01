# 统一文案（各渠道复制粘贴用）

数字口径规则（先看这里再复制）：

- GitHub / skills.sh（跟仓库 main 走）：**98 引擎** = 11 always + 36 on intent
  + 4 opt-in + 45 need a key + 2 self-hosted
- npm / MCP Registry（跟已发布包走）：0.2.7 = **84 引擎** = 9 + 25 + 3 + 45 + 2；
  下一次发版后与 main 一致（98）

两组数字均用 `scripts/engines/catalog.json` 按 `engineTier()` 逐条统计得出
（2027-01-01 复核）。

## 一句话（MCP Registry description，≤100 字符，本句 82）

Zero-config multi-engine web search, page reader, and deep research for AI agents.

## 短描述（目录卡片）

Multi-engine web search for AI agents: 98 engines (11 keyless out of the box),
RRF fusion, a URL→Markdown page reader, deep-research packs, and a doctor
self-check. Node or Python, zero dependencies.

## 长描述（英文）

easy-websearch gives AI agents a web search stack with no configuration:

- 98 search engines in one catalog — 11 keyless by default, 36 keyless
  verticals on intent, 45 bring-your-own-key, 2 self-hosted
  (SearXNG / NineRouter), 4 opt-in. Chinese sources included (Baidu, Sogou,
  360, Bilibili, Zhihu…).
- Reciprocal Rank Fusion across engines, per-hit attribution, per-engine
  cooldowns.
- Page reader: any URL → clean Markdown, with an untrusted-content fence and
  forged-marker stripping.
- Deep research: multi-round evidence packs.
- doctor: self-check that tells you which engines are reachable from your
  network.
- Runs on Node ≥18 or Python 3, zero external dependencies.
- MCP server (`easy-websearch-mcp`) exposes web_search, read_page,
  deep_research, engine_status.
- Read-only mode (`--read-only`) disables all local state writes. No telemetry.

## 中文短描述

给 AI agent 的多引擎网页搜索：98 个引擎（11 个免密钥开箱即用）、RRF 融合、
URL 转 Markdown 页面阅读、深度研究报告、doctor 自检；Node / Python 双实现，
零外部依赖。

## 关键词

agent-skills, claude-code, web-search, multi-engine, searxng, search-engine,
chinese-search, rrf, ai-agents, zero-config, mcp, mcp-server,
model-context-protocol, deep-research

（前 10 个与 package.json keywords 一致；后 4 个是 MCP 目录常用检索词。）

## 链接

- 仓库：https://github.com/xinghe-labs/easy-websearch
- npm：https://www.npmjs.com/package/easy-websearch
- skills.sh：https://www.skills.sh/xinghe-labs/easy-websearch
