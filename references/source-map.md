# Source map

Where every file lives, for maintainers and reviewers. Paths are relative to
the skill root. Node and Python twins (`*.mjs` / `*.py`) implement the same
behaviour; tests live in `tests/`.

## Entry points

- `bin/cli.mjs` — `easy-websearch` CLI dispatcher; spawns the scripts below.
- `server.mjs` — MCP stdio server (`web_search`, `read_page`, `deep_research`, `engine_status`).
- `scripts/search.mjs` / `scripts/search.py` — multi-engine search.
- `scripts/fetch.mjs` / `scripts/fetch.py` — URL → Markdown page reader.
- `scripts/research.mjs` / `scripts/research.py` — multi-round evidence-pack research.
- `scripts/doctor.mjs` / `scripts/doctor.py` — engine self-check.
- `scripts/setup.mjs` / `scripts/setup.py` — installer (skill + MCP config).

## Shared modules

- `scripts/http.mjs` / `scripts/http_io.py` — HTTP transport, proxy tunnel, timeouts, retries, status errors.
- `scripts/netio.mjs` / `scripts/netio.py` — body decoding, charset, SSRF guard.
- `scripts/safe-text.mjs` / `scripts/safe_text.py` — Unicode-safe text helpers, redaction, untrusted fences.
- `scripts/fuse.mjs` / `scripts/fuse.py` — URL normalisation, RRF fusion, dedupe, domain diversity, confidence.
- `scripts/rank.mjs` / `scripts/rank.py` — ranking and scoring.
- `scripts/query.mjs` / `scripts/query.py` — intent routing (`routeAuto` / `route_auto`).
- `scripts/identifiers.mjs` / `scripts/identifiers.py` — DOI / arXiv / PMID identifier handling.
- `scripts/time-range.mjs` / `scripts/time_range.py` — `--since` / `--days` window parsing.
- `scripts/cooldown.mjs` / `scripts/cooldown.py` — failure classification and cooldown / key-pool ledger.
- `scripts/cache.mjs` / `scripts/cache.py` — page cache.
- `scripts/state.mjs` / `scripts/state.py` — state paths and read-only gating.
- `scripts/page.mjs` / `scripts/page.py` — HTML → Markdown extraction and reader fallbacks.
- `scripts/cli.mjs` / `scripts/cli.py` — shared CLI parsing, config, timeout flag, engine suggestions.
- `scripts/serp-fallback.mjs` / `scripts/serp_fallback.py` — SERP fallback helpers.
- `scripts/extra-engines.mjs` / `scripts/extra_engines.py` — request-based extra engines (MCP / JSON APIs).
- `scripts/setup-toml.mjs` / `scripts/setup_toml.py` — TOML config editing for Codex CLI.
- `scripts/routing.json` — intent-routing rules.

## Engine registry and catalogue

- `scripts/engines/__init__.py` — package marker.
- `scripts/engines/registry.mjs` / `scripts/engines/registry.py` — engine registry.
- `scripts/engines/api.mjs` / `scripts/engines/api.py` — API-backed engines.
- `scripts/engines/scrape.mjs` / `scripts/engines/scrape.py` — scraped SERP engines.
- `scripts/engines/catalog.json` — engine catalogue.

## Vendored TOML parsers (for Codex config)

- `scripts/vendor/README.md` — provenance and licenses (LICENSE files sit in each vendor directory).
- `scripts/vendor/__init__.py` — package marker.
- `scripts/vendor/smol-toml/parse.js`, `scripts/vendor/smol-toml/struct.js`, `scripts/vendor/smol-toml/primitive.js`, `scripts/vendor/smol-toml/extract.js`, `scripts/vendor/smol-toml/date.js`, `scripts/vendor/smol-toml/error.js`, `scripts/vendor/smol-toml/util.js`, `scripts/vendor/smol-toml/package.json`
- `scripts/vendor/tomli/__init__.py`, `scripts/vendor/tomli/_parser.py`, `scripts/vendor/tomli/_re.py`, `scripts/vendor/tomli/_types.py`

## References (on-demand docs)

- `references/providers.md` — provider catalogue, env keys, key handling, network/proxy.
- `references/interpreting.md` — reading result sets, statuses, doctor tables.
- `references/evidence-pack.md` — `research --json` schema and field notes.
- `references/install.md` — skill / MCP / CLI installation and updates.
- `references/commands.md` — full flag tables and exit codes.
- `references/setup-paths.md` — `SKILL_DIR` resolution snippets and runtime probe.
- `references/fetch.md` — fetch fallback chain and extraction details.
- `references/engine-notes.md` — engine feasibility notes and probe history.
- `references/engine-notes-cookies.md` — cookie jar, WAF sensitivity, endpoint rotation.
- `references/engine-notes-keyless-probe.md` — keyless candidate probe tables.
- `references/engine-notes-keyless-followup.md` — probe takeaways and implemented engines.
- `references/deep-research.md` — legacy manual research workflow (superseded by `research`).
- `references/source-map.md` — this file.
