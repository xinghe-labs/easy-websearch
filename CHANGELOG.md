# Changelog

All notable changes are summarized here. Full notes per version live in
[`.github/releases/`](.github/releases/) and on the
[Releases page](https://github.com/xinghe-labs/easy-websearch/releases).

## Version numbering

This project is numbered `0.x`. Every published release was renumbered
one-to-one, tags included, so the sections below and the tags on the
releases page agree:

`1.0.0→0.1.0` · `1.1.0→0.1.1` · `1.2.0→0.1.2` · `1.3.0→0.1.3` · `1.4.0→0.1.4` ·
`1.5.0→0.1.5` · `1.5.1→0.1.6` · `1.6.0→0.1.7` · `1.6.1→0.2.0` · `1.7.0→0.2.1` ·
`1.9.0→0.2.2` · `1.10.0→0.2.3`.

Four tags — `1.7.1`, `1.8.0`, `1.8.1`, `1.8.2` — shipped without a section here
and were folded away in the renumbering; they sit between `0.2.1` and `0.2.2`
in history. npm keeps the versions it was published under
(`easy-websearch@1.5.1`): a published version cannot be renamed.

## [0.2.7] - 2026-12-26

### Changed

- Fast search returns completed results at a 4-second deadline in Node, Python,
  and MCP. Engines canceled at the deadline are reported separately from
  provider failures (`partial: true`, `engines_cancelled`, and
  `kind: "deadline_exceeded"` in JSON) and do not enter cooldown.
- Add one read-only contract across Skill, CLI, and MCP. `--read-only`,
  `EASY_WEB_SEARCH_READ_ONLY=1`, and `read_only: true` disable page caching and
  cooldown/key-pool state writes so a no-file-write request cannot leave a
  cooldown ledger behind. Existing cooldowns still apply in read-only mode in
  both runtimes.
- Add per-engine `engine_statuses` to research evidence-pack sub-queries and
  `final_url` to directly read research results and `fetch --json` output.
- Bundle the TOML parsers the installer uses to validate and edit Codex
  configuration (`smol-toml` 1.3.4, BSD-3-Clause for Node; `tomli` 2.0.2, MIT
  for Python) under `scripts/vendor/`, with provenance and local corrections in
  `scripts/vendor/README.md`.
- Trim `SKILL.md` to the skill context budget and move command tables, setup
  snippets and fetch details into on-demand references (`commands.md`,
  `setup-paths.md`, `fetch.md`, `source-map.md`). Split `references/engine-notes.md`
  into per-topic notes and link every reference and script from the docs.

### Fixed

- Reject common English and Chinese soft 404 pages and refresh page cache
  entries created before this check.
- Honor explicit page timeouts during research, direct reads, and reader
  fallbacks. Bound Node redirect chains and proxy connections by the attempt
  deadline. Apply zero and small body limits in MCP `read_page`.
- Measure Node search and research engine durations with a monotonic clock so
  wall-clock corrections cannot produce negative timings.
- Honor `CODEX_HOME` (alongside `XDG_CONFIG_HOME` and `DSH_HOME`) for Skill and
  MCP setup, including long Windows paths. Install `setup --all --client <id>` and detected
  clients into each client's native Skill directory and point its MCP entry to
  that installed copy. Explicit `--dir` still overrides the Skill destination.
- Load the installed Skill copy the host selected instead of choosing an
  earlier-scanned copy when Pi and another host both have one installed.
  Update existing OpenCode `mcp.servers` entries, clear obsolete remote JSON
  transport fields, and report failed Skill removal with a nonzero exit.
- Edit Codex inline TOML server tables while preserving sibling settings.
  Validate Unicode escapes and TOML whitespace, and handle escaped backslashes.
  Preserve large integers and reject impossible calendar dates. Strip a leading
  UTF-8 BOM before validating so BOM-prefixed config files still load.
- Avoid the Windows Unicode directory-copy crash during Skill upgrades and
  clean staging directories when a destination check fails.
- Count redirect aliases by their successfully read destination in research
  quality and confidence, preserving query parameters that can select different
  documents. Share cached pages across equivalent port spellings while preserving
  distinct request paths. Retain relevant text in the final paragraph and
  detect Jina origin warnings after long reader headers.
- Rotate research credentials after authentication and quota failures. Report
  missing required keys as configuration skips, preserve longer concurrent
  cooldowns, and retain Crossref DOI service-error retry hints.
- Reject malformed search, fetch, and research numeric options before sending
  requests. Require a positive search result count and honor `fetch --max-chars 0`.
  Validate MCP `n` and `excerpt_chars` as whole numbers before launching the CLI.
- Apply search config defaults consistently in Node and Python, and preserve
  fractional time windows through provider conversion.
- Apply domain filters to the original provider URLs before fusion in search and
  research, preserving the eligible hit's source and provider rank.
- Match mixed Chinese and ASCII routing keywords consistently in Node and
  Python, and restore Python 3.9 result handling for 360 and Sogou.
- Reject invalid `--since` values and retain both publication and modification
  dates in page and research output. Skip invalid metadata and prioritize the
  main article's dates in JSON-LD.
- Honor zero search and page-fetch budgets in MCP research. Reuse extracted
  pages while selecting excerpts for the current question and length, and
  distinguish reachable engines with no hits from provider failures.
- Merge concurrent Node and Python cooldown updates. Rotate credentials per
  provider attempt and skip credentials with an active cooldown.
- Honor an explicit `--timeout` for provider HTTP attempts, including providers
  with a longer default and searches using `--fast`.
- Describe cross-engine hits as retrieval coverage and use the current engine
  count in the MCP tool description.
- Drain MCP responses before exiting after input closes, accept opaque queries
  after `--`, and use the published npm package in no-install MCP examples.
- Share credential-pool configuration across diagnostics, intent routing, and
  Firecrawl page reads. Keep credential failures in per-key cooldowns so unused
  keys remain available after the search retry budget is reached.
- Bound Python streaming HTTP reads by the attempt deadline and retain server
  reset hints. Validate provider result shapes while accepting valid empty lists.
- Prefer article dates for the final or canonical URL after redirects. Fall
  back to dates tied to the requested URL, ignore nested comment metadata, and
  reject invalid named calendar dates without rollover.
- Preserve configured engine order for equal fusion scores in Python, including
  fast searches whose engines finish before the deadline.
- Retain successful credential timestamps when merging concurrent cooldown
  updates. Preserve zero and epoch reset hints, and start Python engine
  cooldowns after completed work so delayed responses keep their full reset window.
- Reject incomplete Python page responses and allow a fresh read when the
  server recovers.
- Keep content-selecting query parameters when caching and attaching research
  pages. Share complete pages between Node and Python and store capped reads
  by character unit. Older cache entries miss and are refetched on demand.
- Count each engine's best eligible rank once per URL during fusion.
- Run explicit research subqueries up to the search budget and let MCP search
  callers clear a configured time window with `days: 0`.
- Report premature provider response closure promptly as a network failure
  in both runtimes.
- Leave out-of-range numeric HTML entities undecoded in Node engine result
  parsing instead of failing the whole engine with a range error.
- Preserve custom MCP settings during setup, validate Codex TOML before
  writing it, and recover the previous Skill installation if a copy fails.
- Guard Skill installs and MCP config writes with lock directories so a
  concurrent setup fails cleanly, and report a stale
  `.easy-websearch.install-lock` path with recovery guidance.
- Keep successful results when a provider sends an invalid redirect. Handle
  unexpected reader responses without losing JSON output, and report Jina
  origin errors as failed page reads.
- Check the destination of a research page against the site filters and count
  distinct URLs in retrieval confidence. Treat capped Exa reads as partial,
  keep relevant passages in excerpts, and exclude sidebar dates.
- Preserve fractional MCP search windows, accept research subqueries that
  start with a hyphen, and show credential availability in `engine_status`.
- Report `doctor --clear-cooldown` failures with a nonzero exit and return the
  error through MCP `engine_status`.
- Report the failure kind and remaining minutes in Python `doctor` cooldown
  notes with the same wording as Node.
- Merge engine cooldown updates by outcome time, discard outdated credential
  cooldowns when recording a new server failure, and carry `Retry-After`
  through Crossref and PubMed error handling.
- Retry a hintless retryable HTTP status (403, 429, 500, 502, 503, 504) once
  in Node engine requests, matching Python. A positive `Retry-After` or reset
  hint and POST requests are not retried. Node PubMed and 360 now use the
  retrying fetch like Python, and Python Bing retries like Node. Clamp the
  Node request-deadline timer to 32-bit bounds so a huge timeout cannot
  overflow to 1 ms.
- Report credentials redacted from Python engine error messages as
  `[REDACTED]`, matching Node.
- Cap `--timeout` at 2,147,483 seconds in both runtimes so Node timers cannot
  overflow and Python socket timeouts stay valid.
- Read the process environment in Python `route_auto()` when no env mapping is
  passed, matching Node `routeAuto()`.
- Ignore the local `work/` scratch directory in `.gitignore` and drop unused
  shebangs from library-only Node modules.

## [0.2.6] - 2026-12-13

### Added

- **10 new keyless `auto` vertical engines (74 → 84 total, 15 → 25 keyless intent verticals).**
  Added dual-runtime (Node + Python) implementations, intent routing, `VERTICAL_DOMAINS`
  mappings, and recorded engine snapshots for:
  - **Developer, docs & advisories**: `mdn` (MDN Web Docs, zh-CN/en-US), `osv` (OSV.dev CVE/GHSA
    direct lookup + package vulnerability queries), `npm` (npm Registry), `crates` (crates.io
    with descriptive `User-Agent`), `dockerhub` (Docker Hub), `devto` (Dev.to).
  - **News, open science & archives**: `googlenews` (Google News RSS, zh-CN/en-US, complementing
    `bingnews`), `doaj` (DOAJ open-access journals), `zenodo` (Zenodo datasets & preprints),
    `archive` (Internet Archive).
- **DeepSeek Harness (DSH) setup support.** `setup.mjs` / `setup.py` now detect and wire
  DeepSeek Harness (`cordis.patch.yml` + skills), bringing auto-configured clients to 7.
- **34-engine keyless probe notes.** Documented live availability evidence for 29 initial + 5
  follow-up keyless candidates and Yahoo regional domains in `references/engine-notes.md`.

### Changed

- **Shared routing table (`scripts/routing.json`).** Extracted `bareRepoPattern`,
  `bareRepoStopwords`, `identifierRoutes`, `verticalDomains`, and all 17 intent-routing rules
  from `scripts/query.mjs` and `scripts/query.py` into a single source of truth, eliminating
  duplicate regex maintenance across runtimes.
- **Docs & CI polish.** Refreshed `README.md`, `README.zh-CN.md`, `SKILL.md`, `docs/USAGE*.md`,
  `references/providers.md`, and `references/interpreting.md` for 84 engines; updated demo SVG
  and Python 3.9 CI matrix leg (`ubuntu-22.04`).

## [0.2.5] - 2026-12-07

### Added

- **One-command Skill + MCP deployment (`setup --all` / `--mcp` / `--client` / `--uninstall`) and `easy-websearch-mcp` bin.**
  `package.json` now exports `"easy-websearch-mcp": "server.mjs"` alongside
  `easy-websearch`. `setup.mjs` and `setup.py` add `~/.cursor/skills` and
  `~/.gemini/skills` detection plus automatic MCP registration for the top 6
  clients (`claude-code`, `claude-desktop`, `cursor`, `codex`, `opencode`,
  `gemini`) with `.bak` backups, corrupt-JSON protection, offline 4-tool MCP
  handshake verification, and `--list` runtime/environment preview.
- **Full bilingual usage tutorials.** Added `docs/USAGE.md` and
  `docs/USAGE.zh-CN.md` covering one-command deploy, Agent Skill, MCP server
  configurations, CLI recipes, `config.json`, optional keys, and cross-OS
  troubleshooting.
- **CLI & MCP feature parity.** `fetch.mjs` / `fetch.py` add `--allow-private`,
  proper flag-before-URL parsing, `--help` (exit 0) and unknown-flag errors
  (exit 2); `research.mjs` validates unknown flags and missing values;
  `server.mjs` adds `no_cooldown`, `no_dedupe`, `max_per_domain`, `timeout` to
  `web_search`, `timeout` + a trusted `[via · chars · date]` metadata header
  outside the fence on `read_page`, `no_cache`/`excerpt_chars`/`timeout` to
  `deep_research`, and `clear_cooldown` + `required: []` to `engine_status`.
- **Markdown code blocks & extended date extraction.** `page.mjs` / `page.py`
  preserve `<pre><code>` indentation, blank lines and language-tagged fenced
  code blocks plus inline `` `code` `` with byte-for-byte Node/Python parity;
  `extractPageDate` adds academic `citation_date` / `YYYY/MM/DD` slash dates
  and guarded visible Chinese/English publish-date fallbacks.

- **Four engines that close coverage gaps rather than add another SERP
  reseller.** `zhihu` and `zhihusite` (ZHIHU_API_KEY) reach 知乎's own index —
  the site `--site zhihu.com` could only reach indirectly through bing/baidu.
  `zhihu` takes a native `publish_time>=<unix>` filter, so `--since` is exact
  there instead of approximated. `yandex` (YANDEX_API_KEY + YANDEX_FOLDER_ID)
  adds Yandex's own index — keyless engines already return Cyrillic results
  through Google/Bing, but not Yandex's ranking. `--lang` picks the market
  (`SEARCH_TYPE_RU`/`_TR`/`_KK`/`_BE`/`_UZ`, else `_COM`) and `--since` maps to
  Yandex's `PERIOD_*` buckets. `claude` (ANTHROPIC_API_KEY) completes the
  server-side search family alongside openai/xai/gemini/mistral.
- `doctor` reports engines whose live endpoint has never answered in their
  own `unverified over the wire` block, counted apart from `skipped`. A green
  doctor no longer implies "this endpoint is known good".
- `deepseek` now uses DeepSeek's two official shapes instead of the generic
  OpenAI-compatible one: `/v1/tools/search` (native `after:` time syntax,
  `rerank_score`/`authority` ranking) and `/anthropic/v1/messages`.

- **Two CI gates that were missing.** `lint.yml` runs `node --check` on every
  module and `python3 -m compileall` on every file, so a syntax error in a path
  nothing imports yet fails at PR time instead of at user time.
  `e2e-nightly.yml` runs the full `tests/e2e.sh` matrix daily against live
  engines and opens an issue (deduplicated) instead of blocking: the offline
  suites cannot see a broken flag or an MCP tool that stopped answering, and
  the matrix was previously only ever run by hand.
- **`research.mjs` / `research.py` now reach parity with `search`.**
  `applyKeyAliases()` and `KeyPool` make a `*_API_KEY` alias or a multi-key
  rotation behave the same in both pipelines; `routeAuto` intent routing wakes
  the vertical engines on a matching sub-query instead of always hitting the
  default pool; and `--engine` / `--site` / `--exclude-site` are accepted with
  the same semantics as `search`. The pure helpers `filterBySite`,
  `attachFetchResults`, `computeCrossHits` and `computeCoverage` are exported
  and import-safe, guarded by twin unit tests so a refactor cannot silently
  change what the evidence pack reports.
- **`setup.mjs` / `setup.py` install from a runtime file allowlist.** The
  installer copies exactly the files `package.json` `files` lists instead of a
  hand-maintained set that had already drifted from it. `--no-doctor` skips
  the post-install network probe (offline installs, CI); the doctor summary
  now shows a `WARN (transient)` count alongside OK/SKIP/FAIL; and `setup.py`
  writes UTF-8 on the Windows legacy console instead of garbling its output.
- **`page.mjs` / `page.py` stop reading pages that lie about their size or
  hide their text.** A 5 MB streaming body cap (`MAX_BODY_BYTES`) aborts an
  oversized response mid-stream instead of buffering it whole; a non-readable
  binary `Content-Type` is rejected before the body is read; and inline hidden
  blocks (`display:none`, `visibility:hidden`, the boolean `hidden` attribute)
  are stripped as boilerplate. The extraction corpus precision goes from 97%
  (1 known gap) to **100% (0 known gaps)** in both runtimes.

### Changed

- **`SKILL.md` is 344 lines instead of 594.** The parts an agent needs on every
  turn (how to run it, what the flags mean, how to present results, the
  `quality` gate, anti-patterns) stayed; the parts it needs occasionally moved
  to `references/` — `providers.md` (74-provider catalogue, multi-key rotation,
  aliases, proxy rules), `interpreting.md` (cooldown lengths, dedupe and
  off-topic filtering, doctor table reading), `evidence-pack.md` (the full
  `research --json` schema), `install.md` (skill/MCP/CLI wiring). The file is
  injected into context on every activation, so its length was a per-call cost
  paid for detail most calls never touch.
- **`search.mjs` is a pipeline plus eight modules instead of one 2,376-line
  file.** `parse.mjs` → `route.mjs` → `run.mjs` → `render.mjs` is now visible in
  the file layout, with `engines/registry.mjs` as the one place that knows which
  engine is which. `main()` went from 267 lines to a 20-line call chain. No
  behaviour change: the 175 unit assertions, the extraction corpus and the
  engine snapshots all pass unchanged.
- **Engine metadata lives in one file, `scripts/engines/catalog.json`, and both
  runtimes read it.** The name, key variable, pool flags and prerequisites for
  all 74 engines used to be written out twice — once as a JS object, once as a
  Python tuple literal — which is one typo away from an engine that is
  "keyless" in one runtime and "needs a key" in the other. The catalog is now
  the authority; `registry.mjs` and `search.py` only bind names to functions,
  and both fail loudly at import if the catalog and the code disagree. A
  missing or malformed catalog names the file and the fix instead of throwing a
  bare parse error.
- **`search.py` is a pipeline plus nine modules instead of one 2,204-line
  file.** `cli.py` → `query.py` → `http_io.py` → `rank.py` → `state.py` and
  `engines/{__init__,api,registry,scrape}.py` now mirror the `search.mjs`
  layout, with `search.py` itself down to a 386-line pipeline and a single
  re-export block. No behaviour change: `doctor.py`, `research.py` and both
  unit suites import the same names they always did.

### Fixed

- **Python and Node disagreed about the internal tier name.** Node returned
  `"always"` and relabelled it `always on` at render time; Python used
  `"always on"` as the internal name too. `--help` printed the same thing on
  both, so nothing looked wrong — but the two vocabularies were one typo apart
  from a real split. Python now returns `"always"` and relabels, like Node.
- **`research` counted cross-hits per sub-query, not per engine.** `cross_hits`
  now counts each distinct confirming engine once; URL cache and attachment
  keys are normalized so the same page cannot appear twice under two spellings;
  near-duplicate, domain-diversity and off-topic passes trim the pack before it
  is capped; `coverage` reports actual hits per engine; and Python's `dated` /
  freshness notes match Node in `fuse.py` (with an empty-input guard in
  `diversify_by_domain`).
- **`fenceUntrusted` could be closed early by text that smuggled in its own
  fence string.** Embedded fence-escape sequences — including multi-whitespace
  variants — are neutralised before fencing, and sanitising before truncation
  preserves the genuine `smartTruncate` omitted-char counts.
- **`netio.py` disagreed with `netio.mjs` about which hosts skip the proxy.**
  `should_bypass_proxy` now matches the Node twin for `csdn.net`, bare
  hostnames, `.local` and non-public IP literals.
- **`server.mjs` and two test entry points drifted from the code they wrap.**
  The MCP `tools/list` schema now advertises `deep_research`
  `since`/`engines`/`site`/`exclude_site`/`direct`/`max_searches`/`max_fetches`
  and `read_page` `direct`, splits comma-separated `site`/`exclude_site` cleanly,
  honors `max_fetches: 0` (search-only mode), and returns `isError: true` on tool
  failures. `tests/catalog.test.mjs` imports its fixture by relative path instead
  of a local absolute one; and `tests/parity.sh` and `tests/e2e.sh` probe for a
  working `python3` before falling back to `python` on Windows Git Bash, where
  `python3` is the Microsoft Store stub.
- **Cross-OS, Windows, minimal-container and Python 3.9+ compatibility.**
  `bin/cli.mjs` adds `--version`/`-v`; `scripts/safe_text.py` reconfigures
  Windows legacy GBK stdout/stderr to UTF-8 across all Python CLIs; `page.py`
  and sibling modules drop Python 3.11-only `datetime.UTC` and add
  `from __future__ import annotations` for Python ≥3.9; `search.mjs` and
  `research.mjs` use `realpathSync` + case-insensitive Windows entry-script
  matching; `state` and `cache` fall back to `os.tmpdir()` when `$HOME` is
  unavailable; `setup.mjs`/`setup.py` also auto-detect `~/.codex/skills`,
  `~/.pi/agent/skills` and `$XDG_CONFIG_HOME/opencode/skills`; and
  `package.json` excludes `scripts/**/__pycache__` and `*.pyc` from npm tarballs.
- **Live search, fetch, CLI and doctor polish from multi-agent dogfooding.**
  `cli.mjs` restores the missing `node:fs` import so `~/.config/easy-websearch/config.json`
  loads cleanly, and both `search` and `research` accept comma-separated
  `--site`/`--exclude-site` (plus `research.mjs` now honors `--max-fetches 0`
  and `--depth 0`). `bing` now honors `--since` (`ex1:"ez*"`) and guards RSS
  fallbacks against off-topic junk; `rank` filters Kana/Hangul & `ja`/`ko`
  Wikipedia homonyms on English queries; `query` drops excluded single-domain
  verticals; `parallelmcp` treats empty `results: []` as 0 hits instead of an
  engine failure; `fuse` deduplicates `fetched`/`dated` by normalized URL;
  `page` rejects Exa/Parallel error bodies and `r.jina.ai` 404/410/5xx masks,
  preserves multiline HTML tables, strips Wikipedia jump/language chrome and
  ARIA navigation roles, decodes common named HTML entities (`&para;`, `&times;`,
  `&ndash;`, `&middot;`, etc.), and extracts reader-supplied dates; `http`
  strips raw and entity-encoded `<!-- ... -->` comments and extracts JSON
  `error.detail` so Brave HTTP 422 invalid-key errors classify as `auth`;
  `query` groups multiple `--site` domains with `OR`, routes bare `owner/repo`
  slugs to `github`+`deepwiki`, and keeps full DOI `intlQuery` for direct
  Crossref `/works/<doi>` lookup; `page.py` skips local DNS SSRF lookup when
  tunnelling through `HTTP(S)_PROXY` (matching `page.mjs` behind Fake-IP/GFW
  proxies); `cli.py` honors explicit `-n 10` over `config.json` and both
  runtimes tolerate UTF-8 BOM in `config.json`/`cooldowns.json`; `search`
  exposes `engines_skipped` and aligns `confidence` over attempted engines;
  `research` aggregates per-engine statuses for `confidence`; `so360` filters
  internal `ai.so.com/search` URLs; `doctor` demotes unenabled `opt-in` backup
  failures to `WARN [backup]` in non-strict mode and detects all 60+ keyed
  engines in Python.

### Testing

- **Engine snapshots replay 22 recorded real responses through the real
  engines**, in both runtimes. The parser tests cover eight hand-trimmed
  documents; these cover whole requests — URL shape, headers, charset, status
  handling and parsing — for the keyless engines that need no account. Five
  are negative snapshots (`arxiv 403`, `baidu captcha`, `deepwiki 403`,
  `so360 302`, `sogouweb 403`): a captcha must fail loudly, not return zero
  hits, because "blocked" and "no results" are different answers. Re-capture
  with `node tests/capture.mjs`.
- **`tests/catalog.test.mjs` / `tests/catalog_test.py` guard the registry.**
  Eleven checks per runtime: every catalog row is bound to a function, no
  function is missing from the catalog, flags imply a key, key names are valid
  env vars, and every engine lands in exactly one tier.

## [0.2.3] — 2026-12-02

- **The MCP server exposes what the CLI can do.** `web_search` gained `site`,
  `exclude_site`, `since`, `fast`; `deep_research` gained `since`,
  `max_searches`, `max_fetches`. They existed as CLI flags and in SKILL.md but
  were unreachable from the MCP shape, which is the shape most agents actually
  use. `engine_status` also gained `probe: true` — a live check through
  `doctor` (OK/SKIP/WARN/FAIL per engine) instead of only reporting which keys
  are configured, plus `direct: true` to answer "would this work without my
  proxy?".
- **MCP surface tests.** `tests/e2e.sh` had no coverage of the second of the
  three shapes: `tools/list`, the static inventory, a missing-query rejection
  and an unknown-tool JSON-RPC error are now asserted offline.

- **`--since` time windows across the catalogue.** `--days N` only ever reached
  three engines (ddg, exa, bocha); every other provider silently searched
  unfiltered, so "news from this week" quietly returned 2021 results. `--since`
  takes what people and agents actually type — `day`/`week`/`month`/`year`,
  `12h`/`3d`/`2mo`/`1y`, or an absolute `2026-01-01` — and each engine now gets
  its own dialect: Brave `freshness` (including an exact
  `YYYY-MM-DDtoYYYY-MM-DD` span), Serper/SerpApi `tbs`, Google CSE
  `dateRestrict`, SearXNG `time_range`, Keenable `published_after`, Tavily
  `time_range`, Exa `startPublishedDate`, Bocha `freshness`, DDG `df`, You.com
  `after_date`. Absolute dates stay exact on brave/exa/keenable/you; the rest
  round to their nearest bucket. Engines with no time parameter now report
  `time window not applied by this engine` instead of silently ignoring the
  flag — the old note only ever admitted it for bing.
- `scripts/time-range.mjs` / `scripts/time_range.py`: one window object in,
  eleven provider spellings out (mirrored, 25 unit assertions each).

- **Extraction regression corpus.** `tests/corpus/` — ten fixtures shaped like
  pages that actually ship (WordPress chrome, ad slots and sponsored blocks, a
  docs TOC, an ICP footer, div-only markup, an eight-comment thread, lazy
  figures, a short page) plus a manifest of what must survive and what must
  not. `tests/corpus.mjs` and `tests/corpus_test.py` score recall and
  precision, and with `--parity` compare both runtimes' output character by
  character, so the extractor can no longer be "improved" in one language
  only. Wired into `tests/parity.sh` as two suites.


- **`<head>` text leaked into the body.** `<title>` and `<meta>` were only
  read for the header block, never removed, so every page carried a stray
  duplicate of its own headline above the real one.
- **Nested boilerplate blocks were only partly removed.**
  `<div class="footer">…<div>…</div></div>` matched up to the *first* closing
  tag, leaving the footer's own children in the output. Block removal now
  counts the same tag name before cutting (both runtimes).
- **Boilerplate is matched by class/id token, not by substring.** `sidebar`,
  `related-*`, `comments`, `newsletter`, `ad-slot`, `share-*`, `gallery-nav`,
  `icp-beian` and friends are now removed on pages that never use `<aside>` or
  `<footer>`. Measured on the corpus: precision 32% → 97%, recall 100%.
- **An article's own `<header>` was dropped**, which lost the byline on most
  CMS themes (`<header class="entry-header">` wraps the h1 and the date). It
  is kept when it holds an `<h1>` and no `<nav>`.
- **JSON-LD dates were never read.** `extractPageDate`'s docstring promised
  `datePublished`/`dateModified` but no code parsed `application/ld+json`, so
  news pages whose only date is JSON-LD came back undated. It now walks
  `@graph` and nested objects (bounded at 500 nodes).
- Table cells were space-joined (`npm 3,412,000 12.4%`); they now come out as
  `npm | 3,412,000 | 12.4%`.
- `searxng` sent `language=en` twice and never sent `zh-CN` for `--lang zh`
  (copy-paste `else if` that compared `en` against itself).
- **`--since` reached three engines it claimed to, and missed three it could.**
  `baidu`, `so360` and `sogouweb` accept a native time window but were never
  sent one — they now take `gpc` (unix-second span), `adv_t` and
  `s_time`/`tsn` respectively, which is exactly what SearXNG sends for the
  same engines. `TIME_AWARE_ENGINES` is now guarded by a test that asserts
  every name in it is a real engine, so a typo cannot silently disable both
  the filter and the "this engine ignored your window" note.
- **`searxng` and `ninerouter` are self-hosted, not keyed.** Their env vars are
  endpoints, so grouping them under "need a key" made `doctor` answer
  `SEARXNG_BASE_URL not set — get it: self-hosted — see README`, advice nobody
  can follow: there is no signup page for a base URL. They now have their own
  `self-hosted` tier in `--help` and `engine_status`, and `doctor` says where to
  point the endpoint. `build_extra_engines` also stopped dropping the `flags`
  field when wrapping engines in the key guard, which is what made the tier
  unreachable for `ninerouter`.

Dual-runtime hardening set (Node + Python parity):

- **Charset truth**: `fetch` decodes by `Content-Type`, then by a `<meta
  charset>` sniff of the first 2 KB. GBK/Shift_JIS/Big5 pages no longer come
  back as `\uFFFD` noise (a GBK page used to lose its whole body).
- **SSRF guard**: `fetch` refuses loopback/private/link-local/metadata
  addresses and re-checks after every redirect; `EASY_WEB_SEARCH_ALLOW_PRIVATE=1`
  is the deliberate escape hatch.
- **Surrogate-safe truncation**: every snippet/excerpt cut is codepoint-safe
  and never leaves a lone UTF-16 surrogate — a Chinese snippet ending on an
  emoji boundary no longer produces an invalid `--json` payload (invalid
  surrogate → `unicode_escape` decode error).
- **Failure classification + tiered cooldown**: `auth`/`quota` bench 30 min,
  `rate_limit` 60 min (or the provider's `Retry-After`/`X-RateLimit-Reset`),
  transient 10 min. `kind` is surfaced in `--json` and in `doctor`.
- **Multi-key pools**: any `*_API_KEY` accepts comma/semicolon/newline
  separated keys; the failing key is benched alone and the next key is tried
  in the same run.
- **Near-duplicate collapse + domain diversity**: syndicated copies collapse
  to the best-ranked one (MinHash, 64 perms, 0.8 threshold) and one domain is
  capped at 3 hits (extras move to the tail, nothing is dropped).
- **Tracking-param whitelist**: `fbclid`/`gclid`/`utm_*`/`spm`/`from`… are
  stripped by an explicit list instead of one broad regex; fragments are kept
  (SPA routes are different pages).
- **Secret redaction**: engine errors and doctor output are redacted
  (`sk-…`, `?key=…`, `Authorization: …`) before they reach a log or a report.
- **`fetch --direct`** and `NO_PROXY`/`no_proxy` support in both runtimes.
- **research**: page cache (6 h), `--excerpt-chars`/`--no-cache`, excerpts
  built from the head plus question-relevant blocks, `quality` gate
  (`strong`/`fair`/`weak`) and `confidence`, and `<<<UNTRUSTED PAGE CONTENT>>>`
  fences around page text.
- **search**: `confidence` in `--json`; benched engines are skipped by
  `research` too, not just by `search`.
- **Generic SERP fallback**: when a scraped engine's structural parser finds
  nothing (layout change), the same HTML is re-harvested for result anchors
  before the engine is reported dead — chrome/nav/asset links are filtered and
  the caller's junk gate still runs. Wired into ddg (html+lite), bing, baidu,
  so360 (desktop+mobile), sogou web and sogou weixin.
- **Engine tiers**: `--help` grouping and the default pool now read the same
  `engineTier()` decision, so a keyless-tier engine can never silently drift
  into (or out of) the default pool.
- **Key aliases**: `KIMI_API_KEY` → `MOONSHOT_API_KEY`, `GOOGLE_CSE_API_KEY` →
  `GOOGLE_API_KEY`, `SEMANTIC_SCHOLAR_API_KEY` → `S2_API_KEY`; Kimi keys are
  regional (`KIMI_BASE_URL` for `api.moonshot.ai`).
- **Firecrawl v2** (v1 retired) and moved to the keyless tier: no key works at
  the anonymous rate limit, a key only raises it.
- Fixed: `fetch.mjs` referenced an undeclared `FORCE_DIRECT` (a `--direct`
  run crashed instead of going direct); `research.py` lost its content
  fetcher; `page.mjs`/`page.py` silently swallowed a non-zero `--direct` exit;
  `engineDDG` threw `retryAfterMs is not defined` on every non-200 (the
  rotation never reported a real status, and DDG was benched as `unknown`);
  DDG's HTTP 202 challenge page is now reported as `blocked`, not `unknown`.
- **Cross-engine diversity** is interleaved rather than blocked: a domain's
  2nd/3rd hits are spread out, and subdomains collapse to one eTLD+1.
- **Scholar identifiers**: a DOI or arXiv id in the query is treated as a
  lookup, not a topic — routed to `crossref openalex semanticscholar` (+ `arxiv`
  for an id) and passed as `id_list`. `normalizeUrl` folds
  `arxiv.org/pdf/<id>v2.pdf` → `arxiv.org/abs/<id>` and lowercases the DOI
  suffix, so three engines reporting one paper collapse to one row.
- Fixed: `search.py` crashed on any OpenAlex work without a host venue
  (`source: null`), losing the whole engine on a DOI query; a **keyless**
  engine answering 401/403 is now benched as `blocked` (5 m) instead of `auth`
  (6 h), so one Cloudflare minute can no longer remove a working engine for the
  day; the arXiv export endpoint is queried over https (http cost a 301 hop).
- **Wikipedia works again**: Wikimedia answers a browser-mimicking UA from a
  non-browser TLS stack with `429 Wikimedia Error` and serves the same request
  under an honest client name — `wikipedia` was silently contributing nothing
  to every 百科/什么是 query. It now sends
  `easy-websearch/1.10 (+https://github.com/xinghe-labs/easy-websearch)`.
- **Actionable 4xx**: a JSON error body is surfaced instead of a bare status
  (`HTTP 403: Unfortunately, your IP address looks like a VPN or proxy …`
  instead of `HTTP 403`), so the fix (set a key / use `--direct`) is in the
  error itself. Body text is one-lined and capped at 200 chars.
- **Proxy bypass is host-based in both runtimes**: `csdn.net` joins the direct
  list (python forced it per call, node proxied it — the CSDN API answers
  direct and returns an empty page through a datacenter exit), and a LAN
  target is never tunnelled — private literals, `.local` names, bare hostnames
  (`searxng`) and `::1`. A self-hosted SearXNG on a LAN address used to fail
  with a name-resolution error that looked like the instance was down.
- `sogouweixin` reports a 0-byte body as `empty response (0 bytes) — needs a
  session cookie` instead of blaming the parser with `no results parsed`.
- **Page dates**: `fetch --json` reports `date` / `date_kind`
  (`published`|`modified`) read from OpenGraph/`article:*` meta, JSON-LD
  `datePublished`/`dateModified`, `<time datetime>` and `<relative-time>`.
  Research evidence items carry the same fields, so `quality.dated` — which
  SKILL.md promised but nothing computed — is now real, and a pack whose pages
  state no date says so (`no fetched page carries a publish date — freshness
  unverified`) instead of looking merely thin.

## [0.2.2] — 2026-11-09

- **Owner-requested engine expansion (unfreezes the v1.7.1 list)**: 30 → 34
  engines. New: **Google CSE** (official Google results, free 100/day,
  `GOOGLE_API_KEY` + `GOOGLE_CX`), **Semantic Scholar** (academic papers,
  keyless auto-tier; free `S2_API_KEY` lifts the shared-pool 429s), **Bing
  News** (keyless news vertical, apiclick url= unwrap), **Gitee** (CN code
  search, requires free `GITEE_TOKEN` — anonymous API returns empty arrays)
- Probe-rejected: m.sogou.com mobile variant (JS-resolved targets,
  unextractable zero-dep) — engine-notes
- Intent routing: 新闻/快讯 → Bing News; 学术 queries now also hit Semantic
  Scholar; Gitee routes only when tokened (zero noise without keys)
- Docs: verified free-tier table for all keyed engines (README both langs);
  SKILL.md env guide extended


## [0.2.1] — 2026-11-07

- **7 个垂直引擎**（官方免 key API，双运行时）：wikipedia / stackexchange /
  hn / github / 掘金 juejin / arxiv / mwmbl —— 官方 API 免疫反爬，可用性有保障
- **查询意图路由**：code→github、报错→stackexchange、论文→arxiv、
  什么是→wikipedia、科技新闻→hn、掘金/前端→juejin（保守模式，仅强信号触发，
  避免烧配额）；路由函数导出可单测
- **SearXNG basic-auth 支持**：`SEARXNG_BASE_URL=https://user:pass@host`
  （Caddy/nginx 鉴权实例可用；node fetch 拒绝 userinfo URL、py urllib 解析
  错误 —— 双运行时改为显式提取凭据发送 Authorization 头，httpbin 实测）
- **wikipedia 引擎超时加长**（1.5×，≥12s）：慢代理路径实测 5-9s，通用 8s
  超时卡死；e2e 加可达性预检（被 GFW/代理阻断的网络 SKIP，CI 可达正常验证）
- **冷却递增**：首败 2 分钟、连败 10 分钟（瞬态网络抖动快恢复）
- **--direct / EASY_WEB_SEARCH_DIRECT=1**：强制全引擎绕过代理（代理出口
  被反爬的场景）
- doctor 代理提示、searxng basic-auth、README 重构去重、npm 徽章


## [0.2.0] — 2026-11-07

- **免 key 基线加厚**：搜狗网页 + 360 搜索进默认池（中文基线 1→3 源）
- `/link` 包装链接解析的 base 主机参数化（修复搜狗网页解析）
- doctor 代理提示抓取清单扩展；e2e 扩至 37 项


## [0.1.7] — 2026-11-07

UX review v2 落地：

- **`--direct` / `EASY_WEB_SEARCH_DIRECT=1`**（P1-1+P2-3）：强制所有引擎绕过
  代理 —— 解决"挂代理的国内用户 4 个基线引擎被数据中心出口反爬集体拦截"
- **doctor 代理提示**（P1-1）：检测到代理且 ≥2 个抓取引擎失败时，文本/JSON
  输出明确提示绕过手段（双运行时）
- **冷却时长递增**（P3-6）：首次失败 2 分钟（瞬时抖动快恢复），连败升 10
  分钟；成功即清零（双运行时）
- **fetch 错误文案**（P3-7）：reader 被拒场景补充说明
- 文档（P1-2/P2-4/P2-5）：README 双语新增「代理用户推荐引擎池」、
  `npx easy-websearch setup` 安装路径、「国内用户 npm 路径更稳」注记


## [0.1.6] — 2026-11-07

- npm 正式发布 `easy-websearch@1.5.1`：`npm install -g easy-websearch` 或 `npx easy-websearch doctor` 免安装体验（README 已加 npm 安装文档）
- fix: npm bin dispatcher 脚本路径（npx doctor 此前 MODULE_NOT_FOUND）
- fix: searxng 未配置 env 时给出明确引导提示；basic-auth 支持（user:pass@）


## [0.1.5] — 2026-11-07

- **Thicker no-key baseline**: Baidu joins the default pool (Chinese results,
  `/link` wrappers resolved to real URLs); cookie jar added to both runtimes
  (browser-like anti-bot posture, required by Sogou)
- **Sogou Weixin engine** (opt-in vertical): WeChat公众号 article search —
  unique content no other engine covers; `/link` JS-stub decoding
- **Self-hosted SearXNG engine**: set `SEARXNG_BASE_URL` and it joins the
  pool (unlimited, no keys); explicit hint when JSON format is disabled
- **BYOK friction to zero**: doctor SKIP rows now show where to apply for
  each missing key; README/zh gained a “30 seconds per key” guide with
  direct signup links and a SearXNG self-host section
- Rejected after probing: Startpage (captcha-block), Mojeek (403),
  Marginalia (weak) — see `references/engine-notes.md`


## [0.1.4] — 2026-11-07

- **One-command onboarding**: `scripts/setup.mjs` / `setup.py` — detects
  agent skill directories (~/.claude/skills, ~/.agents/skills, project-level),
  installs the skill into them (in-place update on re-run), runs the doctor
  health check from the installed copy, and prints next steps
- README Quick start section (install → verify → talk to your agent),
  bilingual


## [0.1.3] — 2026-11-07

UX-review fixes:

- `--help`/`-h`; unknown flags and missing values now error instead of being
  searched as query terms
- Bing bot-junk guard: unrelated-result pages fail soft instead of surfacing
  garbage (unit-tested, both runtimes)
- Engines status moved to stdout (piped output no longer interleaves)
- Unknown engine names error with the full valid list
- Failure cooldown documented + visible in `doctor`; `--clear-cooldown` added
- `--days` on Bing shows `[days ignored by bing]`; fetch error copy and
  footer stripping improved; docs polish (real repo URLs, doctor step)


## [0.1.2] — 2026-11-07

- Five new keyed engines: Firecrawl, Bocha 博查, Metaso 秘塔, Linkup, Ollama
- `doctor` self-check command (node + python)
- Failure cooldown (10 min, persistent, `--no-cooldown`/`--engine` bypass)
- `fetch` fallback chain: direct → Firecrawl → r.jina.ai
- Fixes: env-key collection for new engines, urllib Content-Type override
  (Bocha 415), Metaso 200-wrapped error shapes


## [0.1.1] — 2026-11-07

- Two keyless backup engines: AnySearch, Keenable (opt-in via `--engine` or
  `EASY_WEB_SEARCH_ENGINES`)
- `fetch.mjs` structured failure instead of crash; node redirect following;
  broader HTML entity decoding


## [0.1.0] — 2026-11-07

- Initial public release: multi-engine search (DuckDuckGo + Bing baseline;
  Brave / Tavily / Serper / Exa via keys) with Reciprocal Rank Fusion,
  per-engine status, URL→Markdown page reader, zero dependencies
  (Node or Python stdlib)

