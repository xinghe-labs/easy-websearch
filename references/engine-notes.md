# Engine Feasibility Notes (v1 baseline)

Verified 2026-11-07 from a mainland-China network with a local HTTP proxy
(`HTTPS_PROXY=http://127.0.0.1:<port>`).

## Baseline engines (no API key)

| Engine | Method | Result | Notes |
|---|---|---|---|
| DuckDuckGo | `POST https://html.duckduckgo.com/html/` form-encoded | ✅ 11 results | `kl=cn-zh` region param works for Chinese queries. Result links are `/l/?uddg=<urlencoded>` redirects that must be decoded. Returns HTTP 202 anomaly pages on some GETs — POST is more reliable. |
| Bing | `GET https://www.bing.com/search?q=…&mkt=zh-CN` | ✅ 10 results | Reachable from mainland China **without proxy** — this is the fallback that guarantees results for users behind the GFW. Results in `<li class="b_algo">` blocks. |
| SearXNG public instances | `GET /search?q=…&format=json` | ❌ dropped | Public instances returned 429 / SSL resets. Too unstable for a baseline; may return as user-configurable extra (`SEARXNG_BASE_URL`). |

## Runtime proxy behavior (critical implementation constraint)

- **Node `fetch` (undici) ignores `HTTP(S)_PROXY` env vars.** A naive
  `fetch()` implementation will fail for all non-CN-reachable engines even
  when the user has a working system proxy.
  → The Node implementation MUST implement an HTTP CONNECT tunnel itself
  (zero-dep, `node:net` + `node:tls`) when `HTTPS_PROXY`/`https_proxy` is set.
- **Python `urllib.request` honors `*_proxy` env vars automatically.**
  → No extra work needed in the Python implementation.

## Optional-key backup engines (v1.1)

Probed 2026-11-07 (both anonymous, from a proxied CN network):

| Engine | Method | Result | Notes |
|---|---|---|---|
| AnySearch | `POST https://api.anysearch.com/v1/search` `{query, max_results}` | ✅ anonymous 200 | Envelope `{code:0, data:{results:[{title,url,snippet,content}]}}`. Key optional (`ANYSEARCH_API_KEY`). Low anonymous quota — backup only. |
| Keenable | `POST https://api.keenable.ai/v1/search/public` `{query, max_results, snippet_max_length}` | ✅ keyless 200 | **Requires `X-Keenable-Title` header** on the public endpoint (400 otherwise). Results `{title,url,snippet}`; drop `cards.keenable.ai` URLs (ephemeral). Keyed path: `/v1/search` + `X-API-Key`. |

Neither is in the default engine set (anonymous quotas are low). Opt in via
`--engine anysearch,keenable` or `EASY_WEB_SEARCH_ENGINES=anysearch,keenable`.
(Updated 2027-01-01: `keenable` is now in the default pool — see
[Pool adjustment (2027-01-01)](#pool-adjustment-2027-01-01).)

## Design consequences

1. Reliability-first ordering confirmed: with proxy → DDG + Bing; without
   proxy → DDG fails fast (seconds), Bing still returns results. Per-engine
   timeout + fail-open is mandatory.
2. Optional-key engines (Brave/Tavily/Serper/Exa) are all plain HTTPS JSON
   APIs, reachable from CN via the same proxy tunnel.
3. DDG HTML responses sometimes arrive as anomaly/challenge pages; parser
   must treat "0 results but 200 OK" as a soft failure, not success.

## Keyed engines added in v1.2

Schemas verified against live docs 2026-11-07; fake-key e2e shows clean
per-engine failures (HTTP 401 / wrapped error bodies) instead of crashes.

| Engine | Method | Request | Response results | Notes |
|---|---|---|---|---|
| Firecrawl | `POST api.firecrawl.dev/v1/search` | `{query, limit, scrapeOptions:{formats:["markdown"]}}` | `data[] {title,url,description,markdown?}` (array or `data.web[]`) | Bearer `FIRECRAWL_API_KEY`. `/v1/scrape` also powers the fetch fallback layer (direct → firecrawl → r.jina.ai). |
| Bocha 博查 | `POST api.bochaai.com/v1/web-search` | `{query, freshness, summary, count}` — freshness: noLimit/oneDay/oneWeek/oneMonth/oneYear (mapped from `--days`) | `data.webPages.value[] {name,url,snippet}` | Bearer `BOCHA_API_KEY`. **415 gotcha**: urllib's default form-urlencoded Content-Type beats `opener.addheaders` — fixed via a late `_HeaderInjector` handler. |
| Metaso 秘塔 | `POST metaso.cn/api/v1/search` | `{mode:"search", q, scope:"webpage", size:"10", includeSummary, conciseSnippet}` | envelope **not formally documented** — defensive walk for URL-bearing objects | Bearer `METASO_API_KEY`. **Wraps errors in HTTP 200**: `{"errCode":2005,"errMsg":"API密钥无效"}` (curl) and `{"code":5000,"message":"系统内部错误"}` (urllib) — both shapes checked. |
| Linkup | `POST api.linkup.so/v1/search` | `{q, depth:"standard", outputType:"searchResults"}` | `results[] {name,url,content}` | Bearer `LINKUP_API_KEY`. |
| Ollama | `POST ollama.com/api/web_search` | `{query}` | `results[] {title,url,content}` | Bearer `OLLAMA_API_KEY`. Free account key. |

Failure cooldown (v1.2): failed engines are recorded in
`$XDG_CACHE_HOME/easy-websearch/cooldowns.json` and skipped for 10 min on
default runs (never skip to zero; `--engine`/`--no-cooldown` bypass). This
stops a rate-limited engine from burning every subsequent request.

## No-key baseline expansion (v1.5)

Probed 2026-11-07 (proxied CN network + direct):

| Engine | Verdict | Evidence |
|---|---|---|
| Baidu | ✅ default pool | 200 OK, 7+ relevant `<h3><a>` results, no captcha; needs referer. `/link` wrappers resolved to real URLs (200-required, retry once — first hit often 403). Bot-junk guard armed. |
| Sogou Weixin | ✅ opt-in vertical | `weixin.sogou.com/weixin?type=2` stable x3, no captcha; 10 WeChat articles/query. `/link` needs SNUID cookie (shared jar) + JS-stub decode (`url += '…'` fragments). WeChat-articles-only. |
| Startpage | ❌ dropped | POST /sp/search → 302 to `/sp/captcha-block` (datacenter-IP block). |
| Mojeek | ❌ dropped | 403 Forbidden (proxy and direct). |
| Marginalia | ❌ dropped | API endpoint 404; HTML SERP yields ~2 external links/query — too weak. |

## Owner-requested engine expansion (v1.9, 2026-11-09)

Probed and added 4 engines (30 → 34); evidence below.

| Engine | Tier | Contract | Probe evidence |
|---|---|---|---|
| Google CSE | keyed (`GOOGLE_API_KEY` + `GOOGLE_CX`) | `GET www.googleapis.com/customsearch/v1?key&cx&q&num` → `items[]{title,link,snippet}`; `num` ≤ 10; `hl` for lang | Without a key: HTTP 400 `API key not valid` (clean JSON error shape, surfaced verbatim). Free 100/day per official docs. |
| Semantic Scholar | auto, `optional_key` (`S2_API_KEY`) | `GET api.semanticscholar.org/graph/v1/paper/search?query&limit&fields` → `data[]{title,url,year,venue,citationCount}` | Keyless probes returned **429 ×3** from this proxy exit — the anonymous pool is shared per-IP. Error message points at the free S2_API_KEY; cooldown absorbs. |
| Bing News | auto, keyless | `GET www.bing.com/news/search?q&format=rss&setmkt` → RSS items; `<link>` is an `apiclick.aspx` wrapper with the real target in the **`url=` param (last, raw)**; `News:Source` = publisher | 200, 9 items; `url=https://www.msn.cn/…` confirmed by decoding the full wrapper link. |
| Gitee | auto, keyed (`GITEE_TOKEN`) | `GET gitee.com/api/v5/search/repositories?q&per_page&access_token` → `[]{full_name,human_name,html_url,stargazers_count,description}` | **Anonymous search returns 200 with EMPTY arrays for every query** (vue / machine learning / rust) — effectively token-gated. Free personal access token unlocks it. Routed only when tokened. |

Also probed and rejected: **m.sogou.com** mobile variant — shares the desktop
`<h3><a>` markup but targets are relative `./id=<uuid>/keyword=…` wrappers
resolving to a 2.2 KB WAP interstitial with no meta-refresh / location / URL
pattern (JS-resolved client-side, unextractable zero-dep).

Free-tier verification for the existing keyed engines (2026-11-09, sources in
chat): Tavily 1,000/mo (no card) · Serper 2,500 one-time (no card) · Exa
$10/mo (no card) · Firecrawl 1,000/mo (no card) · Linkup $20/mo credit ·
Brave 2,000/mo (**card required**) · Bocha paid-only · Metaso API grant
(unpublished).

## Keyless anonymous quota probe (2026-12-31)

Probed the official no-API-key paths of two existing keyed engines from a
mainland-China network (Chrome 131 UA, ~1 req/s; raw logs `quota.jsonl` and
`tavily-retry.jsonl` in `D:/AgentWork/tmp/probe-v028/`, outside the repo).

| Engine | Official keyless call | Requests | Success | Limit response | Conclusion |
|---|---|---|---|---|---|
| Tavily | `POST https://api.tavily.com/search` with header `X-Tavily-Access-Mode: keyless` ([keyless docs](https://docs.tavily.com/documentation/keyless)) | 5 (direct 3 + proxy 2) | 0 | First request already 429 `{"error":{"code":"ip_rate_limit_exceeded","message":"Too many keyless requests from this IP address…","retry_after_seconds":60}}`, header `Retry-After: 600`. After a 600 s wait: still 429 (another 600 s). After a second 600 s wait: direct aborted (`RemoteDisconnected`, 21.7 s), proxy still 429. | **Keep `TAVILY_API_KEY` required.** Keyless is IP-rate-limited on both egresses and yields 0 hits — not enough for any pool slot; no keyless path in the engine (`optionalKey` not set). |
| Firecrawl | `POST https://api.firecrawl.dev/v2/search` with no `Authorization` header ([keyless docs](https://docs.firecrawl.dev/rate-limits#keyless-no-api-key)) | 51 direct (+1 proxy) | 50 | Requests 1–50: 200 with real `data.web` results (0.51–1.24 s). Request 51: 429 `{"success":false,"error":"You've hit Firecrawl's keyless free tier rate limit…","reason":"credits","retry_after_seconds":86315}`, header `Retry-After: 86315` (≈24 h). Proxy exit: 403 `your IP address looks like a VPN or proxy`. | **≈50 keyless requests/day/IP, direct only.** Official docs: keyless is capped per IP per day by two limits (requests + credits), reset at 00:00 UTC, 429 on exceed. Pool placement unchanged (`optionalKey` + `keyedDefault`); a keyless 429 means ≈24 h cooldown, never a retry. |

Re-checked live at 20:56 CST the same day: Tavily keyless still 429
`ip_rate_limit_exceeded` (`Retry-After: 600`, 2.85 s, 307 B); Firecrawl keyless
still 429 `reason: "credits"` with `Retry-After: 79074` (remaining seconds to
the 00:00 UTC reset, down from 86315 ≈ 2 h earlier — confirms the daily window).

## SearXNG (self-hosted, v1.5)

`SEARXNG_BASE_URL` env activates the `searxng` engine (keyed-style: engine
joins automatically when the env var is set). Instance must enable JSON:
`search.formats: [html, json]` in settings.yml — otherwise the engine fails
with an explicit hint. Supports `--lang zh|en` via the `language` param.

## Pool adjustment (2027-01-01)

Applied the 2026-12-31 50-query backup-pool benchmark (`docs/bench-baseline.md`,
mainland-China network, no proxy):

| Engine | Change | Evidence (backup pass, 50 queries) |
|---|---|---|
| Toutiao | opt-in backup → default pool | 49/50 OK, 424 results, p50 1.1 s |
| Keenable | opt-in backup → default pool | 47/50 OK, 470 results, p50 1.4 s |
| Sogou Weixin | removed from the catalogue and both runtimes | 0/50 OK, 0 results, p50 95 ms — every response was HTTP 200 with a 0-byte body: `weixin.sogou.com` now needs a WeChat session cookie, which a zero-dependency engine cannot supply. Restorable from git history (removed in the commit after `352a228`). |

The remaining opt-in backups are `anysearch`, `contextdev`, `scaff`, `shenma`.
`ddg` keeps its pool slot and timeout policy (its failures are network-specific;
tightening timeouts is a separate decision). The `--fast` pool is unchanged.

## Bing News and OSV fixes (2027-01-01)

Two fixes from the 2026-12-31 benchmark / health snapshot, verified live:

| Issue | Finding | Fix |
|---|---|---|
| bingnews `no results parsed` (bench 0/5, doctor WARN) | From a mainland-China network without a proxy, `www.bing.com/news/search?…&format=rss` 302s to `cn.bing.com/news/search` → `cn.bing.com/` homepage (HTML, 200, 0 `<item>`). Through the local proxy (7890) the RSS feed answers normally. Separately, `setmkt=zh-CN` redirects to the homepage even via proxy, while `setmkt=zh-Hans` returns 11 zh items. | Parser: HTML body without `<rss` now raises `bing news blocked: bing.com redirected the feed to an HTML page (region-restricted — use a proxy)` (BLOCKED kind → doctor WARN), empty `<rss>` still says `no results parsed`. `setmkt` zh value is `zh-Hans`. |
| bingnews URLs carry trailing junk | Live 2027-01-01 feed: `url=` is **not** the last param — `&c=…&mkt=en-sg` follow it, so the old greedy `url=(.+)$` swallowed them into the decoded URL (e.g. `…/6745676&c=5221223949685018928&mkt=en-sg`). | Both runtimes now take `url=([^&]+)`; parser fixture covers a link with trailing params. Snapshot `tests/snapshots/engines/bingnews.json` recorded via proxy. |
| doctor osv FAIL `HTTP 400: invalid query` | OSV `/v1/query` requires an `ecosystem` for package-name queries: `{"package":{"name":"lodash"}}` → 400 `invalid query`; `{"package":{"name":"lodash","ecosystem":"npm"}}` → 200, 10 vulns. The shared probe phrase `hello world` names no ecosystem, and the old fake snapshot (hand-written 200 for `typescript satisfies operator`) hid that every ecosystem-less query failed. | Engine: when the query names no ecosystem, ask npm, PyPI, crates.io, Go, Maven in order and merge/dedupe by URL (named ecosystem still = one request). Doctor: `osv` probes with `lodash npm`. Snapshot `osv.json` re-recorded live (10 hits, 43 KB). |

## Related notes

- [Cookie jar, WAF sensitivity and endpoint rotation](engine-notes-cookies.md) — cookie jar, WAF addendum, endpoint rotation, Wikipedia boundary.
- [Keyless candidate probe (2026-12-13, 2026-12-31)](engine-notes-keyless-probe.md) — 14 usable, 6 constrained, 9 rejected (2026-12-13); 15 added, 3 cut (2026-12-31).
- [Keyless probe follow-up](engine-notes-keyless-followup.md) — takeaways, Yahoo regional follow-up, implemented engines.
