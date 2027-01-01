# Providers and Setup

Loaded on demand. SKILL.md keeps only the resolution commands and the
"never echo a key" rules; everything about *which* providers exist and how keys
behave lives here.

## Resolving the script directory

```bash
SKILL_DIR=$(for d in . ./easy-websearch ../easy-websearch \
    "$HOME/.agents/skills/easy-websearch" \
    "$HOME/.claude/skills/easy-websearch" \
    "$HOME/.codex/skills/easy-websearch" \
    "$HOME/.pi/agent/skills/easy-websearch" \
    "$HOME/.config/opencode/skills/easy-websearch"; do
  if [ -f "$d/scripts/search.mjs" ] || [ -f "$d/scripts/search.py" ]; then
    (cd "$d" && pwd); break
  fi
done)
[ -n "$SKILL_DIR" ] || echo SKILL_NOT_FOUND
```

`SKILL_NOT_FOUND`, or no runtime at all → stop and tell the user. Never invent
search results.

## Keys that change the default pool

All optional; detected automatically.

```bash
export BRAVE_API_KEY=...      # https://brave.com/search/api/  (2k free/mo, card required)
export TAVILY_API_KEY=...     # https://tavily.com             (1k free/mo)
export SERPER_API_KEY=...     # https://serper.dev             (2,500 one-time, Google results)
export EXA_API_KEY=...        # https://exa.ai                 ($10/mo credits, semantic search)
export FIRECRAWL_API_KEY=...  # https://firecrawl.dev          (1k/mo, search + better fetch)
export BOCHA_API_KEY=...      # https://open.bochaai.com       (Chinese web search, paid)
export METASO_API_KEY=...     # https://metaso.cn/search-api   (Chinese AI search)
export LINKUP_API_KEY=...     # https://linkup.so              ($20/mo credit, sourced answers)
export OLLAMA_API_KEY=...     # https://ollama.com             (web search API)
export GOOGLE_API_KEY=...     # https://console.cloud.google.com (CSE, 100/day)
export GOOGLE_CX=...          # https://programmablesearchengine.google.com (search engine id)
export GITEE_TOKEN=...        # https://gitee.com/profile/personal_access_tokens (CN code search)
export SEARXNG_BASE_URL=...   # self-hosted SearXNG (enable JSON in settings.yml)
export ANYSEARCH_API_KEY=...  # optional; anonymous works with lower limits
export KEENABLE_API_KEY=...   # optional; anonymous works with lower limits
export S2_API_KEY=...         # optional; https://www.semanticscholar.org/product/api (lifts 429s)
```

Keyless backup engines (anysearch, shenma, scaff, contextdev) are OFF by
default.
Opt in per-run with `--engine shenma` or for the session with
`export EASY_WEB_SEARCH_ENGINES=shenma`. `toutiao` and `keenable` are in the
default pool (promoted 2027-01-01; see
[engine-notes.md](engine-notes.md#pool-adjustment-2027-01-01)).

Chinese queries get baidu in the default pool (no key) — plus bocha/metaso
when configured.

## Provider catalogue (98 engines)

Beyond the keys above, more providers are wired and dormant until their key
exists. `doctor` lists each one as `SKIP … get it: <url>`, and `--engine <name>`
without the key answers `"<ENV> not set"` instead of failing obscurely.

Two take an **endpoint, not a credential** — `searxng` (`SEARXNG_BASE_URL`) and
`ninerouter` (`NINEROUTER_BASE_URL`). They show up under a separate
`self-hosted` tier in `--help` and `engine_status`, and `doctor` says *"point it
at your own instance"* rather than *"get it: <url>"*, because there is no signup
page to send you to.

| Group | Engines (env var) |
|---|---|
| Google SERP resellers | `serpapi` (SERPAPI_API_KEY), `serpbase` (SERPBASE_API_KEY), `searchapi` (SEARCHAPI_API_KEY), `serply` (SERPLY_API_KEY), `xcrawl` (XCRAWL_API_KEY) |
| Modern search APIs | `kagi` (KAGI_API_KEY), `serpdive` (SERPDIVE_API_KEY), `valyu` (VALYU_API_KEY), `you` (YOU_API_KEY), `jina` (JINA_API_KEY), `search1api` (SEARCH1API_API_KEY), `searchinfinity` (SEARCHINFINITY_API_KEY), `querit` (QUERIT_API_KEY), `sofya` (SOFYA_API_KEY), `outcrawl` (OUTCRAWL_API_KEY), `ceramic` (CERAMIC_API_KEY), `tinyfish` (TINYFISH_API_KEY), `tabstack` (TABSTACK_API_KEY), `parallel` (PARALLEL_API_KEY), `deepseek` (DEEPSEEK_API_KEY), `kimi` (KIMI_API_KEY), `perplexity` (PERPLEXITY_API_KEY) |
| LLM-native search | `openai` (OPENAI_API_KEY), `xai` (XAI_API_KEY), `gemini` (GEMINI_API_KEY), `mistral` (MISTRAL_API_KEY), `claude` (ANTHROPIC_API_KEY) |
| Chinese Q&A / UGC | `zhihu` (ZHIHU_API_KEY) searches 知乎's global index with a native `publish_time>=` filter, so `--since` is exact; `zhihusite` (ZHIHU_API_KEY) is 站内 only |
| Language-specific | `yandex` (YANDEX_API_KEY + YANDEX_FOLDER_ID) — Yandex's own index for ru/tr/kk/be/uz; `--lang` picks the market. Keyless engines already return Cyrillic hits via Google/Bing, so this is a ranking improvement, not new coverage |
| MCP-shaped | `baizhi` (BAIZHI_API_KEY), `zai` (ZAI_API_KEY) |
| MCP-shaped, **keyless** | `deepwiki` (GitHub repo Q&A), `context7` (library docs) — auto tier, no key |
| Developer & package APIs, **keyless** | `mdn` (MDN Web Docs), `osv` (OSV.dev CVE & package advisories), `npm` (npm Registry), `crates` (crates.io), `dockerhub` (Docker Hub), `devto` (Dev.to articles), `gitlab` (GitLab projects), `gopkg` (pkg.go.dev), `maven` (Maven Central; index dates shown, exact artifact names first), `nuget` (NuGet), `rubygems` (RubyGems), `packagist` (Packagist), `cdnjs` (cdnjs libraries; exact names first), `artifacthub` (Artifact Hub Helm/OLM packages) — auto tier, no key |
| News, open science & archives, **keyless** | `googlenews` (Google News RSS), `doaj` (DOAJ open-access journals), `europepmc` (Europe PMC biomedical literature), `zenodo` (Zenodo datasets & preprints), `openlibrary` (Open Library books), `archive` (Internet Archive) — auto tier, no key |
| Video, **keyless** | `bilibili` (Bilibili videos; direct-only, single attempt, ≥15 min cooldown after HTTP 412 risk control) — auto tier, no key |
| Keyless SERP backups (opt-in) | `shenma` (Shenma mobile), `scaff` (Scaff Search, English queries only, adult hosts filtered), `contextdev` (context.dev) — off by default, `--engine <name>` or `EASY_WEB_SEARCH_ENGINES` |
| Self-hosted | `searxng` (SEARXNG_BASE_URL), `ninerouter` (NINEROUTER_BASE_URL) — endpoint, not a key |
| Account-scoped | `cloudflare` (CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID), `brightdata` (BRIGHTDATA_API_KEY + BRIGHTDATA_ZONE) |

None of these join the default pool — they run only when `--engine` names them
or `EASY_WEB_SEARCH_ENGINES` opts them in. Their request shapes come from the
same provider implementations the built-in web_search uses, but **they are
unverified against the live APIs** (no keys were available to test), so treat
the first run of a newly keyed engine as a smoke test.

## Key handling rules

Show any `*_API_KEY` as first/last 4 chars only (e.g. `sk-…a1b2`); never echo
a key into a command line, log, or file; never spend paid quota just to
"verify a key works".

Any `*_API_KEY` may hold **several keys** separated by comma, semicolon or
newline. The engine rotates through them on authentication or quota failures.
Cooldowns apply to individual keys: authentication failures use the credential
cooldown, and rate limits honor the server's reset hint. Node search attempts
up to three usable keys per run; unused keys remain available on the next run
while failed keys cool down:

```bash
export BRAVE_API_KEY="key1,key2,key3"
```

A few keys are also accepted under their common alias, so an existing shell
export usually just works: `KIMI_API_KEY` → `MOONSHOT_API_KEY`,
`GOOGLE_CSE_API_KEY` → `GOOGLE_API_KEY`, `SEMANTIC_SCHOLAR_API_KEY` → `S2_API_KEY`.

Kimi keys are regional: `MOONSHOT_API_KEY` works against `api.moonshot.cn` by
default; set `KIMI_BASE_URL=https://api.moonshot.ai` for an international key.

## Network

If the user's environment has an HTTP(S)_PROXY set, both runtimes honor it
automatically (Node via a built-in CONNECT tunnel; Python via urllib).
`NO_PROXY`/`no_proxy` is honored in both (comma-separated suffixes, `*`, CIDR
and `host:port` forms); `localhost`, `127.0.0.1` and `::1` always go direct.

## Engine feasibility notes

Probe evidence, rejected candidates and version history for individual engines
live in [engine-notes.md](engine-notes.md).
