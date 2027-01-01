# Command reference

Full flag tables and exit codes for `search`, `research`, `fetch` and `doctor`.
SKILL.md keeps the everyday invocations; load this file when you need an exact
flag or exit code. Every command has Node (`scripts/*.mjs`) and Python
(`scripts/*.py`) twins with the same flags.

## search

```bash
node scripts/search.mjs "query" [options]
python3 scripts/search.py "query" [options]
```

| Flag | Meaning |
|---|---|
| `-n 10` | max results (default 10) |
| `--days 7` | time window in days |
| `--since 7d` | time window, richer: `day`/`week`/`month`/`year`, `12h`/`3d`/`2mo`/`1y`, or `2026-01-01`. Honoured by baidu, bing, bocha, brave, ddg, exa, googlecse, keenable, searxng, serper, serpapi, so360, sogouweb, tavily, yandex, you, zhihu — the rest still run and report `time window not applied by this engine` |
| `--site example.com` | restrict to domain (repeatable) |
| `--exclude-site foo.com` | exclude domain (repeatable) |
| `--lang zh` | language/region boost: `zh` or `en` — and on `yandex` it selects the market (`ru`/`tr`/`kk`/`be`/`uz`) |
| `--engine ddg,bing` | restrict/enable engines (backups `anysearch`,`contextdev`,`scaff`,`shenma` need this or `EASY_WEB_SEARCH_ENGINES`) |
| `--fast` | use a smaller default pool and return completed results at a 4-second search deadline |
| `--timeout 8` | per-**attempt** timeout in seconds; engines that rotate endpoint variants (bing, baidu, so360) can take a multiple of this before they give up |
| `--direct` | bypass the proxy for every engine (`EASY_WEB_SEARCH_DIRECT=1` does the same for the session). Use it when doctor reports several scrape engines failing behind a proxy |
| `--read-only` | disable page caching and cooldown/key-pool state writes for this run |
| `--no-cooldown` | disable the failure cooldown (per failure kind: 1–5 min first, escalating to 5–30 min; 6 h for `auth`/config; a provider `Retry-After`/reset hint wins — see `references/interpreting.md`) |
| `--json` | machine-readable output (use this for further processing) |

`--engine` **replaces** the default set (it does not add to it), so name every
engine you want. Backups (`anysearch`, `contextdev`, `scaff`, `shenma`) only run
when named or enabled via `EASY_WEB_SEARCH_ENGINES`.

The default pool is general web only, queried concurrently on every call:
`ddg bing baidu sogouweb so360 examcp parallelmcp degoog toutiao keenable searxng mwmbl`.
`searxng` joins only when `SEARXNG_BASE_URL` is configured, so out of the box
this is 11 keyless engines.

`--json` includes per-engine status (`{name, ok, count, ms, error, kind}`) and
`confidence: {level, score, notes}`. Fast search returns immediately when all
engines finish; if it cancels an unfinished engine, JSON adds `partial: true`
and `engines_cancelled`, and the corresponding rows carry
`kind: "deadline_exceeded"`. Completed failures appear in `engines_failed`. A
deadline cancellation leaves the engine's cooldown state as it was.

## research

```bash
node scripts/research.mjs "question" [options]
python3 scripts/research.py "question" [options]
```

| Flag | Meaning |
|---|---|
| `--queries "q1,q2,q3"` | agent-provided sub-queries (best quality); overrides automatic decomposition |
| `--depth 2` | pages fetched per sub-query |
| `--lang zh` | language/region boost |
| `--since 7d` | time window, same syntax as `search` |
| `--engine ddg,bing` | comma-separated list that overrides the default pool; without it each sub-query is intent-routed like `search` |
| `--site example.com` / `--exclude-site foo.com` | repeatable; appended to every sub-query as `site:`/`-site:` and then enforced on the fused results |
| `--max-searches 8` | cap on sub-queries |
| `--max-fetches 12` | cap on page reads (`0` = search only, no fetches) |
| `--excerpt-chars 2000` | per-page excerpt budget: the head plus the blocks that mention the question, not a blind first-N-chars slice |
| `--timeout 8` | per-attempt timeout in seconds |
| `--no-cache` | page cache only |
| `--read-only` | also disable cooldown/key-pool state writes |
| `--direct` | bypass the proxy for all requests |
| `--json` | machine-readable evidence pack |

The pack schema and field meanings are in `references/evidence-pack.md`.

Choosing a mode: `research --queries` for a broad mechanical question
("compare A vs B", "state of X") when you can name 3-6 angles; a plain `search`
loop when you need intermediate results to pick the next query;
`search --engine ddg,bing` + `fetch` to verify one claim against a page;
`research --site docs.example.com` to stay in one domain.

## fetch

```bash
node scripts/fetch.mjs "https://example.com/article" [options]
python3 scripts/fetch.py "https://example.com/article" [options]
```

| Flag | Meaning |
|---|---|
| `--json` | machine-readable output; always exits 0 — read the `ok` field |
| `--timeout 20` | per-attempt timeout in seconds (default 15) |
| `--max-chars 20000` | max content length (default 20000) |
| `--read-only` | disable page caching and cooldown/state writes |
| `--direct` | bypass any proxy for this request |
| `--allow-private` | allow localhost/private addresses (SSRF guard off) |

Extraction details — charset, page dates, SSRF guard, what gets stripped, body
limits — are in `references/fetch.md`.

## doctor

```bash
node scripts/doctor.mjs [--json] [--strict] [--clear-cooldown] [--direct] [--timeout 8]
python3 scripts/doctor.py [--json] [--strict] [--clear-cooldown] [--direct] [--timeout 8]
```

Runs one tiny real search per engine (concurrently). Four statuses: `OK`;
`SKIP` (key not configured); `WARN` (transient — anti-bot, rate limit, timeout,
unparsable response); `FAIL` (real problem, e.g. misconfiguration).
`--strict` promotes every failure to FAIL — use it in CI or when the user
explicitly asks "is everything really working?". Each failing row carries its
classified `kind` and, when an engine is benched, a `[cooldown 360m: bad or
missing credentials; HTTP 401]` note. Secrets are redacted from every message. Reading a doctor table
correctly is in `references/interpreting.md`.

## Exit codes

| Command | Code | Meaning |
|---|---|---|
| search | 0 | text mode returned results, or at least one engine answered in JSON mode |
| search | 1 | no results in text mode, or no engine answered in JSON mode |
| search | 2 | bad usage / no usable engine |
| research | 0 | evidence pack produced (possibly with empty evidence) |
| research | 2 | bad usage / unknown engine |
| fetch | 0 | `--json` always exits 0; read the `ok` field |
| fetch | 1 | text mode fetch failed |
| fetch | 2 | missing URL |
| doctor | 0 | all OK or WARN |
| doctor | 1 | any FAIL |
| doctor | 2 | nothing testable |

Where every script and reference file lives: [source-map.md](source-map.md).
