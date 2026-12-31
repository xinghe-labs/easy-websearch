# Keyless probe follow-up: takeaways, general web and Yahoo regional (2026-12-13)

Part of [Engine feasibility notes](engine-notes.md); the candidate tables are in [keyless candidate probe](engine-notes-keyless-probe.md).

## Key takeaways from the 2026-12-13 probe

1. **HTTP 200/202 is not a health signal**: 8 of 29 targets returned 200/202 with zero usable results (Anubis PoW, captcha, SPA shells, empty JSON envelopes, or soft blocks). Health checks must verify parsed result count > 0.
2. **Highest-ROI next additions**: structured vertical `auto` engines (`mdn`, `osv`, `npm`, `crates`, `dockerhub`, `devto`, `googlenews`, `doaj`, `zenodo`, `archive`) are all < 2.5 s, zero-captcha, and require minimal parsing code.
3. **CN general search fallback**: `shenma` and `toutiao` unexpectedly return parseable SSR HTML without captchas, making them viable opt-in/fallback candidates if paired with ad-card filtering and response-size caps.

## Follow-up general web & Yahoo regional probe (2026-12-13)

Probed 5 additional general web candidates (`scripts/http.mjs::fetchText`, 12 s timeout, no retry) and Yahoo regional search hosts:

| Candidate | HTTP | Results | Verdict & Notes |
|---|---|---|---|
| Yep (`api.yep.com/fs/2/search`) | 403 | 0 | ❌ Rejected — Cloudflare block on both proxy and direct (en & zh). |
| Ecosia (`www.ecosia.org/search`) | 403 / 200 | 0 | ❌ Rejected — Cloudflare managed challenge via proxy; empty Bing-CN shell (0 results) on direct. |
| AOL (`search.aol.com/aol/search`) | 404 | 0 | ❌ Rejected — endpoint removed; redirects to `search.yahoo.com/yhs/search`. |
| Swisscows (HTML / API) | 200 / 402 | 0 | ❌ Rejected — HTML is a client-only Next.js RSC shell (0 results); API returns `402 Payment Required`. |
| Quark 夸克 (`quark.sm.cn/s`) | 200 | 0 (direct) / 3 (proxy) | ⚠️ Constrained — direct hits `x5secdata` captcha (57 ms); proxy yields 998 KB mobile cards with only 3 organic external links (inferior to `m.sm.cn`). |
| Yahoo regional (`hk`/`tw`/`sg`/`uk`/`ca`/`au`/`de`/`in`) | 200 / 500 | 7–12 (hk/tw/sg) / 0 (others) | ⚠️ Constrained — international `*.search.yahoo.com` shares per-IP concurrency throttling (intermittent empty HTTP 500 under concurrency; `uk/ca/au/de/in` all 500); viable only with serial `hk → tw → sg` rotation (~4–4.7 s). |
| Yahoo! Japan (`search.yahoo.co.jp`) | 200 | 6–7 (en & zh) | ⚠️ Constrained — independent infra, no 500s (~4 s, ~700 KB), but results skew heavily toward Japanese sites. |

## Implemented from the 2026-12-13 probe

Added the 10 highest-stability keyless `auto` vertical engines to both Node and Python (`catalog.json` 74 → 84): `archive`, `crates`, `devto`, `doaj`, `dockerhub`, `googlenews`, `mdn`, `npm`, `osv`, `zenodo`. All 10 verified live on both runtimes (11/11 cases including OSV CVE + package branches).

