# easy-websearch 使用教程（简体中文）

[English](USAGE.md) | 简体中文

> 一份从 0 到上手的完整使用指南，涵盖 **一键部署 · Agent Skill · MCP 服务 · CLI 命令行 · 常见实战场景 · 跨系统与排错**。零第三方依赖，11 个免 Key 引擎开箱即用。

---

## 1. 30 秒一键部署（Skill + MCP + CLI）

### macOS / Linux / Git Bash / PowerShell 7+

```bash
npm install -g easy-websearch && easy-websearch setup --all
```

### Windows PowerShell 5.1（系统自带）

```powershell
npm.cmd install -g easy-websearch
easy-websearch.cmd setup --list     # 先预览将探测到的目录和客户端（零写入）
easy-websearch.cmd setup --all      # 确认无误后一键部署 Skill + MCP
```

### 不走 npm，直接克隆仓库部署（Node ≥18 或 Python ≥3.9 任选）

```bash
git clone https://github.com/xinghe-labs/easy-websearch
cd easy-websearch
node scripts/setup.mjs --all        # 或 python scripts/setup.py --all
```

### `setup` 常用参数速查

| 命令 | 作用 |
| --- | --- |
| `easy-websearch setup --list` | **零写入预览**：列出探测到的 Skill 目录、MCP 客户端、Node/Python 版本、代理状态与已配 Key 数量（绝不打印 Key） |
| `easy-websearch setup --all` | **三合一部署**：安装 Skill + 注册 MCP（写入前自动生成 `.bak` 备份）+ 跑 MCP 握手与 `doctor` 自检 |
| `easy-websearch setup` | 仅部署 Skill（兼容原行为） |
| `easy-websearch setup --mcp` | 仅注册 MCP 到本机已安装的客户端 |
| `easy-websearch setup --mcp --client claude-code,codex,cursor` | 仅针对指定客户端注册 MCP（可选：`claude-code`、`claude-desktop`、`cursor`、`codex`、`opencode`、`gemini`、`dsh`） |
| `easy-websearch setup --all --no-doctor` | 离线/受限网络部署（跳过联网 `doctor`，仍会做本地 MCP 4 工具握手校验） |
| `easy-websearch setup --all --uninstall` | 一键卸载：移除 `easy-websearch` 技能目录并删除各配置里的 `easy-websearch` 节点，不动其他配置 |

---

## 2. 作为 Agent Skill 使用

运行 `easy-websearch setup` 或 `npx skills add xinghe-labs/easy-websearch` 后，支持 Agent Skills 的客户端会自动识别本技能（覆盖 Claude Code、Codex CLI、Pi、OpenCode、Cursor、Gemini CLI、DeepSeek Harness `~/.dsh/skills` 及 `~/.agents/skills` 标准目录）。

你不需要记任何命令，直接用自然语言提问即可：

- **查最新资料**：「帮我查一下 Rust tokio 最近一周有什么更新」
- **查中文技术方案**：「搜一下 vLLM 部署 DeepSeek 的显存优化经验」
- **报错排错**：「按官方文档查一下 Next.js hydration mismatch 怎么修，限定 nextjs.org 和 react.dev」
- **精读网页**：「读一下这个页面并总结要点：https://docs.python.org/3/library/sqlite3.html」
- **多轮深度对比**：「深度调研对比 PostgreSQL pgvector、Qdrant 和 Milvus 的适用场景」

---

## 3. 作为 MCP 服务使用

如果跑过 `easy-websearch setup --all` 或 `--mcp`，下面配置已自动写入（并备份 `.bak`）；如需手动配置，请按客户端选择对应格式：

### 方式 A：通用 JSON 客户端（Claude Code `~/.claude.json` / Claude Desktop / Cursor `~/.cursor/mcp.json` / Gemini CLI `~/.gemini/settings.json`）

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
> 若已全局安装 `npm install -g easy-websearch`，也可写成 `"command": "easy-websearch", "args": ["mcp-serve"]`（冷启动更快）。

### 方式 B：Codex CLI（`~/.codex/config.toml`）

```toml
[mcp_servers.easy-websearch]
command = "easy-websearch"
args = ["mcp-serve"]
```

### 方式 C：OpenCode（`~/.config/opencode/opencode.json`）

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

### 方式 D：DeepSeek Harness / DSH（`~/.dsh/cordis.patch.yml` 或 `$DSH_HOME/cordis.patch.yml`）

> **原生 DSH 插件（推荐）**：直接安装 **[dsh-easysearch](https://github.com/xinghe-labs/dsh-easysearch)**（`dsh plugin add dsh-easysearch`），原生接入 `ctx.web`（接管内置 `web_search` / `web_fetch` + DSH 设置页可视化配置 + `deep_research`）。

如需以 MCP 方式挂载，运行 `easy-websearch setup --all`（或 `easy-websearch setup --mcp --client dsh`）会自动把下面的全局补丁写入 `$DSH_HOME/cordis.patch.yml`（同时对 `web` / `desktop` / `headless` / `acp` / `sdk` 等全部 profile 生效，写前自动 `.bak` 备份）。手动配置示例：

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

> 重启 DSH 后，模型即可直接调用 `mcp__easy-websearch__web_search`、`mcp__easy-websearch__read_page`、`mcp__easy-websearch__deep_research` 和 `mcp__easy-websearch__engine_status`。如果已全局安装 `easy-websearch`，把 `command` 改成 `easy-websearch`、`args` 改成 `["mcp-serve"]` 冷启动更快。

### MCP 提供的 4 个工具与常用参数

| 工具 | 用途 | 关键参数 |
| --- | --- | --- |
| `web_search` | 多引擎 RRF 融合搜索 | `query`（必填）, `lang` (`zh`/`en`), `n`, `engines`, `site`, `exclude_site`, `since`, `fast`, `direct`, `no_cooldown`, `no_dedupe`, `max_per_domain`, `timeout`, `read_only` |
| `read_page` | 网页转干净 Markdown（保留代码块与表格） | `url`（必填）, `max_chars` (默认 8000), `direct`, `timeout`, `read_only`；返回不可信内容围栏及首行 `[via · chars · date]` 元信息头 |
| `deep_research` | 多轮拆解 + 抓取 + 交叉印证证据包 | `question`（必填）, `queries`, `depth`, `lang`, `since`, `engines`, `site`, `exclude_site`, `direct`, `max_searches`, `max_fetches`（`0` = 仅搜索不抓页）, `no_cache`, `excerpt_chars`, `timeout`, `read_only` |

用户要求只读或保证不写文件时，传入 `read_only: true`。它会关闭页面缓存以及冷却和密钥池状态写入。`no_cache` 只关闭页面缓存。

`web_search` 的 `days` 支持小数。`0.5` 与 `since: "12h"` 表示同一时间窗口，
搜索引擎按各自支持的粒度应用。有凭据处于冷却时，静态 `engine_status` 会在
`key_cooldown` 报告冷却数、可用数，以及距离最近一次冷却结束的分钟数。

---

## 4. 作为 CLI 命令行使用（实战场景）

全局安装后用 `easy-websearch <子命令>`，或直接用 `node scripts/<脚本>.mjs` / `python scripts/<脚本>.py`（两端参数与 JSON 结构完全一致）。

### 场景 1：中文技术搜索 + 时间窗过滤

```bash
easy-websearch search "vLLM DeepSeek 部署 显存优化" --lang zh --since 30d -n 5
easy-websearch search "WebAssembly WASI 2026" --fast -n 5
```

`--fast` 给所有引擎共计 4 秒搜索截止：到期时返回已完成的结果，仍在运行的引擎列在
`engines_cancelled`（`kind: "deadline_exceeded"`，JSON `partial: true`），且不进入冷却。
MCP 的 `web_search` 传入 `fast: true` 时采用同一时限。

### 场景 2：多站点限定 + 排除干扰站（报错查官方文档）

多个 `--site` 会自动用 `OR` 分组（支持逗号分隔或重复传入）：

```bash
easy-websearch search "Next.js hydration failed" \
  --site nextjs.org,react.dev,stackoverflow.com \
  --exclude-site csdn.net -n 6
```

### 场景 3：精确查学术论文（DOI / arXiv）与开源仓库

- **DOI 直查**（自动唤醒 Crossref / OpenAlex / Semantic Scholar）：
  ```bash
  easy-websearch search "10.1038/nature14539" -n 4
  ```
- **arXiv ID 直查**：
  ```bash
  easy-websearch search "2305.10601" -n 5
  ```
- **GitHub 仓库直查**（自动唤醒 GitHub + DeepWiki）：
  ```bash
  easy-websearch search "anthropics/claude-code" -n 5
  ```

### 场景 4：网页正文抓取（保留代码块、支持本地调试）

```bash
# 抓公开网页（自动走 直连 → Exa MCP → Parallel MCP → Firecrawl → r.jina.ai 五级回退）
easy-websearch fetch "https://docs.python.org/3/library/sqlite3.html" --max-chars 4000

# 抓本地开发服务器（显式放行 SSRF 保护）
easy-websearch fetch --allow-private "http://127.0.0.1:3000/docs" --json
```

### 场景 5：多轮深度调研（技术选型 / 对比）

```bash
# 自动拆分子查询 + 多引擎检索 + 抓正文（6 小时页面缓存）+ 交叉命中统计 + 质量门控
easy-websearch research "PostgreSQL pgvector vs Qdrant vs Milvus" \
  --depth 2 --max-searches 3 --max-fetches 4 --json
```

### 场景 6：保存默认配置（`config.json`）

在 `~/.config/easy-websearch/config.json`（或 `$XDG_CONFIG_HOME/easy-websearch/config.json`）写入常用默认值（命令行参数永远覆盖配置文件；Windows UTF-8 BOM 也完全兼容）：

```json
{
  "lang": "zh",
  "n": 8,
  "maxPerDomain": 2
}
```

---

## 5. 可选升级：配置 API Key（完全按需）

零 Key 默认已有 **11 个通用引擎 + 36 个按意图唤醒的垂直引擎**。如果需要更高稳定性或额度，任意配置以下环境变量即自动生效，且支持逗号分隔多 Key 自动轮转：

```bash
export BRAVE_API_KEY="key1,key2"
export TAVILY_API_KEY="..."
export SERPER_API_KEY="..."
export BOCHA_API_KEY="..."
export SEARXNG_BASE_URL="http://localhost:8080"
```

全部 98 个引擎明细见 [references/providers.md](../references/providers.md)。

---

## 6. 诊断与常见问题排查

```bash
# 一键体检（查看每个引擎 OK / WARN / FAIL / SKIP / unverified 状态）
easy-websearch doctor

# 清除因临时限流/断网触发的冷却记录
easy-websearch doctor --clear-cooldown

# 测试脱离代理直连是否可用
easy-websearch doctor --direct
```

- **Windows 下 `python3` 报错或弹微软商店**：请改用 `python`（如 `python scripts/search.py`）；脚本已内置 UTF-8 输出重配，不会在中文 GBK 控制台崩坏。
- **开了 Clash / V2Ray 等本地代理**：默认自动读取 `HTTPS_PROXY` / `HTTP_PROXY`（Node 内置 CONNECT 隧道），同时国内源（百度/搜狗/360/CSDN）与局域网自建 SearXNG 会自动绕过代理直连；加 `--direct` 可强制全直连。
- **极简容器 / 只读 `$HOME`**：缓存与冷却目录会自动回退到系统临时目录，也可通过 `XDG_CACHE_HOME` 显式指定。
