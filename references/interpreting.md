# Interpreting results

Loaded on demand. SKILL.md keeps the four rules that change what you *write*
(answer first, inline links, evidence labels, no engine status in the answer);
this file holds the detail for diagnosing a surprising result set.

## Status vocabulary

- `ok: true` with `count: 0` means **the engine answered but had nothing for
  this query** (it carries `note: "reachable, no hits for this query"`). That is
  not a failure — don't report it as one, and don't drop the engine from your
  mental model of what was searched.
- `kind` classifies a failure: `auth`, `quota`, `rate_limit`, `bot_wall`,
  `timeout`, `server`, `network`, `empty`, `unknown`. A missing key is
  distinguishable from an anti-bot wall without reading the message.
- A failed engine (`ddg: FAILED (HTTP 202)`) is normal and non-fatal: fusion
  continues with the rest. Do not retry the whole search because one engine
  failed.
- All engines failed → report the errors; suggest setting an API key.
- Engines marked `skipped (cooldown: 30m auth)` failed recently; the cooldown
  avoids re-burning requests on them (state:
  `$XDG_CACHE_HOME/easy-websearch/cooldowns.json`). The bench length follows the
  failure: 10 min for timeout/bot wall/5xx, 30 min for `auth` or `quota`, 60 min
  for `rate_limit` — or the provider's `Retry-After` / `X-RateLimit-Reset` when
  that names a longer window. Reset with `node scripts/doctor.mjs
  --clear-cooldown`; override with `--engine <name>` or `--no-cooldown` when the
  user asks to retry. An engine that answers with **zero hits twice in a row**
  is benched for 5 minutes too — a dead upstream should not keep costing a slot
  on every run. With a multi-key pool only the key that failed is benched;
  `doctor` shows `1/3 keys benched`.

## Why a result set looks thin

- **Pool is general web only**: `ddg bing baidu sogouweb so360 examcp
  parallelmcp degoog searxng mwmbl`. Vertical engines — `juejin`, `csdn`,
  `wikipedia`, `hn`, `arxiv`, `openalex`, `crossref`, `pubmed`,
  `semanticscholar`, `doaj`, `zenodo`, `archive`, `github`, `gitee`,
  `stackexchange`, `huggingface`, `bingnews`, `googlenews`, `mdn`, `osv`,
  `npm`, `crates`, `dockerhub`, `devto` — join only when the query shows the matching intent (tech terms,
  academic terms, 什么是/百科, repo/源码, ...). That is why a medical question no
  longer returns React interview posts from a tech blog. `--engine` always
  overrides the routing.
- **`--site` / `--exclude-site` are enforced on the fused set**, so the filter
  holds for every engine even though vertical engines ignore the `site:`
  operator internally.
- **Deduplication**: near-duplicate hits (the same article syndicated on five
  sites) collapse into the highest-ranked copy, and a single domain is capped at
  3 of the returned hits so one site cannot fill the list. Nothing is deleted —
  the extras move to the tail.
- **Off-topic filter**: hits from scraped SERP engines (`ddg bing baidu
  sogouweb so360`) are dropped when they are demonstrably about something else
  (Korean/Japanese title for a Chinese query, a bare latin site name, or a
  Chinese title sharing no 2-char run with the query). Content engines
  (`examcp`/`parallelmcp`/`degoog`) are never filtered this way. Validated on a
  hand-checked corpus: 8 junk dropped, 0 legitimate hits lost.
- **Engines OK but 0 results** → narrow / rephrase / add `--site`; **at most 2
  more attempts**, then say plainly that nothing was found.

## Identifiers are lookups, not topics

`10.1038/s41586-020-2649-2`, `doi:…`, `arxiv.org/abs/2401.12345`,
`arXiv:2401.12345v2` are recognised and routed to the citation indexes
(`crossref openalex semanticscholar`, plus `arxiv` for an id), with the
identifier passed through as `id_list` instead of being searched as a phrase.
`https://doi.org/…` and `arxiv.org/pdf/<id>v2.pdf` normalise to one hit, so the
same paper reported by three engines collapses to one row.

## `confidence` is a hint, not a verdict

`confidence: {level, score, notes}` (and `quality` in a research pack) describe
**the evidence**, not the truth. Use it to decide whether to hedge, not as
something to report. `high` on a single domain still means one domain.

## When things look broken

- **Wall clock**: a normal call is 2-4s. If one `search` call runs past ~15s, do
  not retry the same query — switch to `--engine ddg,bing` for a fast answer, or
  tell the user the network is slow and give them what you have. A single slow
  engine should not cost the user three identical attempts.
- **Two consecutive anomalies** → run `doctor` once and report which engine is
  down, which key is missing, whether the proxy is detected. Don't keep
  re-rolling keywords.
- **Proxy blocking the scrape engines** (doctor: several of `ddg baidu sogouweb
  so360` failing while a proxy is active): retry once with `--direct` (or
  `EASY_WEB_SEARCH_DIRECT=1`) before concluding the network is at fault.
  Anti-bot layers often reject datacenter proxy exits but accept the direct
  connection. `--direct` applies to `search`, `research` and `doctor`; `fetch`
  always tries direct first and only proxies when the environment says so.

## Reading a doctor table

Four statuses: `OK`, `SKIP` (key not configured), `WARN` (transient: anti-bot,
rate limit, timeout, unparsable response) and `FAIL` (real problem).

- **`WARN` is normal and does not change the exit code** — public engines block
  datacenter IPs constantly. Never report WARN rows as "the search environment
  is broken"; mention them only if they explain a thin result set.
- `[not in default set]` means the engine is healthy but not part of the default
  pool — not a failure.
- A separate `unverified over the wire` block lists engines whose request shape
  came from the provider docs and whose parser is unit-tested, but whose live
  endpoint has never answered (no key existed when they were added: `zhihu`,
  `zhihusite`, `yandex`, `claude`, `deepseek`). They are counted apart from
  `skipped` so a green doctor is never read as "this endpoint is known good". If
  one of them fails after you set a key, that is new information — report it
  rather than assuming the engine is broken for everyone.
