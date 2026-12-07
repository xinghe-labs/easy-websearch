# Install, update, MCP, CLI

One folder, three shapes. Name these accurately — do not invent commands.

## 1) Agent skill (SKILL.md)

```bash
npx skills add xinghe-labs/easy-websearch          # or update in place
node scripts/setup.mjs            # detect ~/.claude/skills, ~/.agents/skills, project dirs → install → doctor
node scripts/setup.mjs --list     # dry run
node scripts/setup.mjs --dir <p>  # explicit target (repeatable)
```

`setup.mjs` runs doctor from the installed copy, so a broken install fails
loudly instead of silently.

## 2) MCP server

`server.mjs`, JSON-RPC 2.0 over stdio, four tools: `web_search`, `read_page`,
`deep_research`, `engine_status`.

`web_search` accepts `query`, `lang`, `n`, `engines`, `site`, `exclude_site`
(comma-separated or repeated), `since` (same windows as the CLI), `days`,
`fast`, `direct`, `no_cooldown`, `no_dedupe`, `max_per_domain` (`0` = off), and
`timeout` (seconds, 1–60). `read_page` accepts `url`, `max_chars`, `direct`,
and `timeout` (seconds, 1–60). On success, the fenced page text is preceded by
a one-line metadata header outside the fence, e.g.
`[via direct · 8123 chars · published 2026-01-15]` (the `truncated to <n>` part
appears only when `max_chars` cut the page). `deep_research` accepts `question`,
`queries`, `depth`, `lang`, `since`, `engines`, `site`, `exclude_site`, `direct`,
`max_searches`, `max_fetches` (`0` = search only, no page fetches), `no_cache`,
`excerpt_chars` (200–20000), and `timeout` (seconds, 1–60).
`engine_status` is a static inventory of keys and cooldowns;
pass `probe: true` to run a live check of every engine (add `direct: true` to
answer "would this work without my proxy?"), or `clear_cooldown: true` to reset
the failure-cooldown state first (with `probe: true` the probe runs after the
clear).

```json
{"mcpServers":{"easy-websearch":{"command":"node","args":["<path>/server.mjs"]}}}
```

It answers one-shot piped requests too, which is the fastest way to check a
client-side problem:

```bash
echo '{"jsonrpc":"2.0","id":1,"method":"tools/call",
       "params":{"name":"web_search","arguments":{"query":"webgpu","n":3}}}' | node server.mjs
```

## 3) CLI

`bin/cli.mjs`, installed as `easy-websearch`:

```bash
easy-websearch search "query" --lang zh -n 5
easy-websearch fetch "https://example.com/article"
easy-websearch research "question" --json
easy-websearch doctor
easy-websearch setup --list
easy-websearch mcp-serve
```

All three share the same engines, filters and cooldown state — one install, same
behaviour whichever entry point is used.
