# MCP Registry（registry.modelcontextprotocol.io）

状态：**未提交、当前不可提交（阻塞）**。官方 preview 注册表，v0.1 API 自
2025-10-24 冻结，schema 用 `2025-12-11` 版。发布走 `mcp-publisher` CLI，
**不是提 PR**（官方 README 原文：向 registry 仓库提 `server.json` 或改
`data/seed.json` 不会发布或列出服务器）。

调研日期：2026-12-31（直连实测，见文末出处）。

## 前置条件（按依赖顺序）

1. **npm 包已发布，且 package.json 含 `mcpName`**，值必须等于 server.json 的
   `name`。当前 npm 上 0.2.7 的 package.json **没有** `mcpName`（已核对 tarball），
   所以 0.2.7 无法注册 —— 需要下一次 npm 发版时在 package.json 加一行
   `"mcpName": "io.github.xinghe-labs/easy-websearch"`。
   注意：改 package.json / 发版都超出本阶段授权，这里只记录动作。
2. 命名空间 `io.github.xinghe-labs`：`xinghe-labs` 是 GitHub **用户**账号
   （`gh api repos/xinghe-labs/easy-websearch` 返回 `owner_type: User`），
   个人命名空间可用 device flow 登录，不需要 PAT。
   （组织命名空间才需要 PAT `read:org` 或 GitHub Actions OIDC；registry issue
   #1468 记录了 org 命名空间 device flow 尚不支持。）
3. 本机装 `mcp-publisher`（prebuilt 二进制，见下文）。

## server.json 草稿

发布时放到仓库根 `server.json`。`version` 必须等于届时 npm 上的**精确**版本号
（schema 拒绝范围写法）；`<next-npm-version>` 在发版时替换。

```json
{
  "$schema": "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json",
  "name": "io.github.xinghe-labs/easy-websearch",
  "title": "easy-websearch",
  "description": "Zero-config multi-engine web search, page reader, and deep research for AI agents.",
  "version": "<next-npm-version>",
  "repository": {
    "url": "https://github.com/xinghe-labs/easy-websearch",
    "source": "github"
  },
  "packages": [
    {
      "registryType": "npm",
      "registryBaseUrl": "https://registry.npmjs.org",
      "identifier": "easy-websearch",
      "version": "<next-npm-version>",
      "runtimeHint": "npx",
      "runtimeArguments": [
        { "type": "positional", "value": "-y" }
      ],
      "packageArguments": [
        { "type": "positional", "value": "mcp-serve" }
      ],
      "transport": { "type": "stdio" }
    }
  ]
}
```

字段说明：

- `description` 上限 100 字符，本稿 82 字符（见 copy.md，已用 node 校验长度）。
- `packages[0]`：npm 包 `easy-websearch`，`npx -y easy-websearch mcp-serve`
  启动 stdio MCP 服务器（`mcp-serve` 是 bin/cli.mjs 的子命令，已核对）。
  `runtimeArguments` 是给 npx 的（`-y`），`packageArguments` 是给包的
  （`mcp-serve`）。结构与真实条目 `com.pulsemcp/remote-filesystem` 一致。
- 所有 API key 环境变量都是可选的（catalog 里 48 个，含 `YANDEX_FOLDER_ID`
  这类 extraKeys），未在 `environmentVariables` 里逐一列出；schema 允许省略，
  README 有完整清单。如需在客户端弹配置界面，发版时可补。
- `repository.id`（GitHub 仓库数字 ID，防仓库复活）是可选字段，发版时可加：
  `gh api repos/xinghe-labs/easy-websearch --jq .id` → `1449027865`（2026-12-31 取）。
- `websiteUrl` 可选，本稿省略（没有独立站点，README 即安装文档）。

## 发布步骤（维护者执行，依赖：下一次 npm 发版 + mcpName 已上 npm）

```powershell
# 1. 安装 mcp-publisher（Windows；官方 quickstart 的 PowerShell 命令）
$arch = if ([System.Runtime.InteropServices.RuntimeInformation]::ProcessArchitecture -eq "Arm64") { "arm64" } else { "amd64" }
Invoke-WebRequest -Uri "https://github.com/modelcontextprotocol/registry/releases/latest/download/mcp-publisher_windows_$arch.tar.gz" -OutFile "mcp-publisher.tar.gz"
tar xf mcp-publisher.tar.gz mcp-publisher.exe
```

```bash
# 2. 等 npm 上的新版本公开（最多等 10 分钟；发版后立刻做可保 token 新鲜）
mcp-publisher wait-for-npm server.json
# 3. 登录（device flow：终端给一个代码，浏览器打开 https://github.com/login/device 输入）
mcp-publisher login github
# 4. 校验 server.json（不发布）
mcp-publisher validate
# 5. 发布
mcp-publisher publish
# 6. 验证（应能搜到条目）
curl "https://registry.modelcontextprotocol.io/v0.1/servers?search=io.github.xinghe-labs/easy-websearch"
```

## 当前状态核对

- `io.github.xinghe-labs/*` 在注册表上无条目（2026-12-31 搜索无结果）。
- 常见失败对照（官方 quickstart）：
  - `Registry validation failed for package` → npm 包缺 `mcpName`；
  - `You do not have permission to publish this server` → 登录的 GitHub 账号与
    `io.github.<username>/` 前缀不匹配。

## 出处

- 注册表：https://registry.modelcontextprotocol.io
- 发布仓库与说明：https://github.com/modelcontextprotocol/registry
- schema：https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json
- 发布指南（quickstart）：registry 仓库 `docs/modelcontextprotocol-io/quickstart.mdx`
- 真实条目样例：`com.pulsemcp/remote-filesystem`
