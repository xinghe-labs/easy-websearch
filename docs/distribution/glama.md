# Glama（glama.ai/mcp/servers）

状态：**待认领**。Glama 自动抓取公开 GitHub 仓库生成 MCP 服务器条目；认领后
可改 listing 名称/描述/属性、配 Docker 镜像、看用量报告、收 review 通知。
是否已被收录：**未验证**（搜索页客户端渲染，HTML 里取不到结果；目录 API 需
认证，401）。

调研日期：2026-12-31（直连实测，见文末出处）。

## 认领方式

两种（官方说明）：

1. 个人账号仓库：直接用 GitHub 认证认领（glama.ai 用 `xinghe-labs` 登录）。
2. 通用方式（org 仓库必须用）：仓库根加 `glama.json`，然后重走 Claim 流程
   （加/改 `glama.json` 后都要重新认领）。

本仓库 owner 是个人账号（User），两种都可用；建议加 `glama.json`，因为它把
维护者声明固化在仓库里。

## glama.json 草稿

放到仓库根 `glama.json` 并合并后，在 https://glama.ai/mcp/servers/claim 认领。

```json
{
  "$schema": "https://glama.ai/mcp/schemas/server.json",
  "maintainers": ["xinghe-labs"]
}
```

schema 只要求 `maintainers`：GitHub 用户名数组（unique），每项对应一个可认领
该服务器的 GitHub 账号。

## 维护者动作

- [ ] 合并仓库根 `glama.json`（4 行文件，无构建影响；本阶段只备草稿）
- [ ] 登录 glama.ai（GitHub 账号 `xinghe-labs`）→ Claim
- [ ] 认领后核对 listing 描述与数字口径（用 copy.md；npm 0.2.7 是 84 引擎，
      main 是 98，跟 Glama 抓到的默认分支一致）
- [ ] 可选：配 Docker 镜像（仓库有 `server.mjs` 入口，可直接 `node server.mjs`）

## 出处

- 认领页：https://glama.ai/mcp/servers/claim
- glama.json 说明：https://glama.ai/blog/2025-07-08-what-is-glamajson
- schema：https://glama.ai/mcp/schemas/server.json
