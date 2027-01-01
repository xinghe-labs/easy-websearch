# 分发材料（P4 草稿）

本目录只放**草稿**：渠道调研结论、元数据文件、提交步骤与所需账号动作。
**没有向任何注册表/目录实际提交**，也不包含版本号变更。

调研与实测日期：2026-12-31 ～ 2027-01-01（本地时间）；维护者网络直连实测
（本机代理端口全部不通，四个渠道站点均直连可达）。渠道状态会变，投递前按
各文件文末的入口复查。

## 四渠道一览

| 渠道 | 提交机制 | 入口 | 所需账号动作 | 当前状态 |
|---|---|---|---|---|
| MCP Registry | `mcp-publisher` CLI 发布，**不是 PR** | registry.modelcontextprotocol.io | GitHub device flow（个人命名空间 `io.github.xinghe-labs`）+ npm 包需含 `mcpName` | **阻塞**：npm 0.2.7 的 package.json 没有 `mcpName`，要等下一次发版 |
| Glama | 自动抓取 GitHub + 仓库根 `glama.json` 认领 | https://glama.ai/mcp/servers/claim | GitHub 登录（xinghe-labs） | 待认领；是否已收录**未验证**（页面客户端渲染） |
| Smithery | 无自助入口（2026-10-31 关停代理/API/CLI） | —（未找到） | — | **不投递**，每季度复查 |
| skills.sh | 自动索引，无需提交 | skills.sh（自动收录） | 无 | **已收录**（3 installs，2026-12-31 实测） |

## 文件

- [mcp-registry.md](mcp-registry.md) — server.json 草稿、前置条件、发布与验证步骤
- [glama.md](glama.md) — glama.json 草稿、认领流程
- [smithery.md](smithery.md) — 关停事实与"无入口"记录
- [skills-sh.md](skills-sh.md) — 已收录状态、旧描述问题、可选定制
- [copy.md](copy.md) — 各渠道统一文案（中英）、关键词、数字口径

## 数字口径（必须与 catalog 一致）

| 载体 | 引擎数 | always | on intent | opt-in | need a key | self-hosted |
|---|---|---|---|---|---|---|
| main（GitHub / skills.sh 跟这个） | 98 | 11 | 36 | 4 | 45 | 2 |
| npm 0.2.7（MCP Registry 当前已发布版本） | 84 | 9 | 25 | 3 | 45 | 2 |

来源：`scripts/engines/catalog.json` 按 `engineTier()` 逻辑逐条统计（2027-01-01
复核）；npm 侧用 0.2.7 tarball 内的 catalog 统计。下一次发版后两边一致（98）。

## 维护者动作清单（全部需要人工执行，按依赖排序）

- [ ] 决定是否把 `glama.json` 放到仓库根并合并（4 行文件，无构建影响；见 glama.md）
- [ ] 决定下一次 npm 发版是否同时加 `"mcpName": "io.github.xinghe-labs/easy-websearch"`
      到 package.json（改 package.json 需拍板；见 mcp-registry.md）
- [ ] 发版后：装 `mcp-publisher` → `login github` → `validate` → `publish`
      （步骤见 mcp-registry.md）
- [ ] 登录 glama.ai 完成 Claim（可与上一条并行）
- [ ] 可选：README 加 skills.sh 徽章；仓库根加 `skills.sh.json` 分组（见 skills-sh.md）
- [ ] 每季度复查 Smithery 是否恢复自助提交（见 smithery.md）

## 明确不做的事

- 不 bump 版本号、不打 tag、不发 npm（发版是独立决策）
- 不向 MCP Registry / Glama / Smithery / skills.sh 做任何提交动作
- 不改 GitHub 仓库描述、不改 package.json（`mcpName` 只作为"发版时的动作"记录）
