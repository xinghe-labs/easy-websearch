# skills.sh（The Agent Skills Directory）

状态：**已收录，无需提交**。
https://www.skills.sh/xinghe-labs/easy-websearch

调研日期：2026-12-31 实测：1 skill，**3 total installs**。

## 收录机制

skills.sh（Vercel 运营）自动索引"经开源 skills CLI
（github.com/vercel-labs/skills）安装过的公开 GitHub 技能"。安装命令：

```bash
npx skills add xinghe-labs/easy-websearch
```

排名来自匿名安装遥测（用户可 `DISABLE_TELEMETRY=1` 退出）。没有提交表单、
没有审核，装过就会出现在目录里。

## 已知问题：展示的是旧版描述

skills.sh 当前展示的 description 还是旧版 SKILL.md 的文案
（"reliability-first failover…"，来自 82c4548 之前的版本）。重新索引后才会
刷新为 98 引擎文案（当前 SKILL.md 前置元数据已是 98 engines / 11 keyless）；
刷新时机**未验证**（无公开说明）。

## 可选定制（需维护者拍板，均改仓库文件）

1. 仓库根加 `skills.sh.json`（schema
   `https://skills.sh/schemas/skills.sh.schema.json`）做分组：
   字段 `notGrouped`（"top"/"bottom"）、`groupings[{title, description, skills[]}]`、
   `hidden`（≤500）、`redirects`（≤200）。无审批，加文件即生效。
   本仓库只有 1 个 skill，分组收益低，可暂不做。
2. README 加徽章：

```markdown
[![skills.sh](https://skills.sh/b/xinghe-labs/easy-websearch)](https://www.skills.sh/xinghe-labs/easy-websearch)
```

## 出处

- 目录页：https://www.skills.sh/xinghe-labs/easy-websearch
- 技能页：https://www.skills.sh/xinghe-labs/easy-websearch/easy-websearch
- 定制说明：https://www.skills.sh/docs/customize
- CLI：https://github.com/vercel-labs/skills
