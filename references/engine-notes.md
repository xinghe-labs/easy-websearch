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

## SearXNG (self-hosted, v1.5)

`SEARXNG_BASE_URL` env activates the `searxng` engine (keyed-style: engine
joins automatically when the env var is set). Instance must enable JSON:
`search.formats: [html, json]` in settings.yml — otherwise the engine fails
with an explicit hint. Supports `--lang zh|en` via the `language` param.

## Cookie jar (v1.5)

Both runtimes keep a process-lifetime cookie jar (node: Map host→cookies,
injected into outgoing requests + stored from Set-Cookie; python: stdlib
CookieJar via HTTPCookieProcessor). Primary driver: Sogou /link requires
SNUID from the search response. Side benefit: more browser-like to anti-bot
layers everywhere.

### Baidu/Sogou WAF fingerprint sensitivity (v1.5 addendum)

After heavy same-day testing, Baidu serves its security-verification page to
the python-urllib fingerprint while node requests keep passing from the same
IP (Connection: close + header casing differences are the likely triggers).
Both engines fail soft. Recommendation: CN engines (baidu/sogouweixin) are
most reliable on the node runtime; python users should expect intermittent
`no results parsed` / captcha failures — other engines cover, cooldown
absorbs. Also: these engines + searxng now bypass user proxies entirely
(`direct=True`), since datacenter proxy exits get blocked by CN anti-bot
layers immediately.

### Endpoint-variant rotation (v1.8 addendum)

Anti-bot blocks are per-host, so ddg/bing/baidu now rotate endpoint variants
before failing (and arming a cooldown). First success wins; the last error
is rethrown when all variants fail:

| Engine | Variants (in order) | Notes |
|---|---|---|
| ddg | `html.duckduckgo.com/html/` (POST) → `duckduckgo.com/html/` (POST) → `lite.duckduckgo.com/lite/` (GET) | lite is a separate table UI: `href="…" class='result-link'` anchors (single quotes, href precedes class) + `result-snippet` `<td>`s. Same `/l/?uddg=` redirect decode. |
| bing | `www.bing.com` → `cn.bing.com` → `global.bing.com` → `www.bing.com/search?…&format=rss` | Same `b_algo` markup on all regional hosts; junk pages are host-local, so junk on www rotates to cn. RSS is the last resort: structured XML from a different content pipeline — HTML bot-junk doesn't affect it (verified: 10 items/query, direct `<link>` URLs, no /ck/a wrappers). |
| baidu | `www.baidu.com/s?wd=` → `m.baidu.com/s?word=` | Mobile SERP uses `word` (not `wd`); both keep `direct=True`. Mobile WAF is reportedly looser on other fingerprints — on the v1.8 probe host it also serves the verification page, so the fallback is best-effort. |
| so360 | `www.so.com/s` → `m.so.com/s` | Desktop: `h3.res-title > a` + `res-desc`, `/link?m=` wrappers. Mobile: different card layout — URL is the closest preceding `m.so.com/jump?u=<enc>` wrapper (decode directly, no /link resolver needed), snippet in `p.g-main.summary`. WAF fingerprint asymmetry is inverted vs baidu: python-urllib passed mobile while node got captcha'd on the same day. |
| sogou | `www.sogou.com/web` only | **m.sogou.com probed 2026-11-08, ❌ dropped**: the mobile SERP shares the desktop `<h3><a>` markup but its targets are relative `./id=<uuid>/keyword=…` wrappers that resolve to a 2.2 KB WAP interstitial with no meta-refresh / location / URL pattern and no non-sogou links — the real target is JS-resolved client-side, unextractable zero-dep. Titles are parseable but URLs would dead-end; not worth a variant. |

Trade-off: a fully-blocked engine now burns up to 3-4 fetches before the
cooldown arms (engines run in parallel, so wall-clock impact is bounded).
Verified 2026-11-08: all variants return real SERPs from the probe host
(lite validated online after DDG anomaly cooldown; bing RSS and so360
mobile validated live — so360 mobile via the python runtime); rotation
paths are shared-shape loops exercised via live runs. Boundary: ddg's three
endpoints share one backend rate limiter — rotation defeats per-host
blocks, not IP-level ones.

### Wikipedia reachability boundary (v1.7 addendum)

en/zh.wikipedia.org reachability varies by environment: blocked from CN
direct (GFW), intermittently RST through some proxy chains (observed: node
ECONNRESET at 29s while py urllib crawled through at 29.5s and curl-SOCKS at
1s). The engine is correct — verified on reachable networks (py doctor OK,
CI runners OK). e2e pre-checks reachability and SKIPs when blocked.

## Keyless engine candidate expansion probe (2026-12-13)

Probed 29 keyless candidate engines from a mainland-China network with a local HTTP proxy (`HTTPS_PROXY=http://127.0.0.1:10808`) using `scripts/http.mjs::fetchText` (Node v22.23.2, 6-way concurrency, 15s default timeout, 30s retest for GDELT). All 7 CN candidates were tested both `direct` and via `proxy` since none are in `DIRECT_HOSTS`. Summary: **14 usable, 6 constrained/unstable, 9 rejected**.

### Usable candidates (14)

| Engine | Mode | HTTP | Latency | Results | Contract & Notes |
|---|---|---|---|---|---|
| Google News RSS | proxy | 200 | 1.6 s | 102 `<item>` | `news.google.com/rss/search?q&hl&gl&ceid` (both `zh-CN` and `en-US` verified). RSS 2.0 (`title`, `pubDate`, `description`); `<link>` uses `CBMi…` encoded redirect wrappers. |
| MDN Web Docs | proxy | 200 | 640 ms | 10 `documents` | `developer.mozilla.org/api/v1/search?q&locale=zh-CN` → `mdn_url`, `title`, `summary`, `highlight`. |
| OSV.dev | proxy | 200 | 0.9–1.0 s | 10 `vulns` / CVE | `POST api.osv.dev/v1/query` (`{package:{name,ecosystem}}`) and `GET api.osv.dev/v1/vulns/<CVE>` both work cleanly. |
| npm Registry | proxy | 200 | 562 ms | 10 `objects` | `registry.npmjs.org/-/v1/search?text&size` → `objects[].package.{name,version,description,links}`. |
| crates.io | proxy | 200 | 612 ms | 10 `crates` | `crates.io/api/v1/crates?q&per_page`. **Requires descriptive `User-Agent`** (403 otherwise). |
| Docker Hub | proxy | 200 | 635 ms | 10 `results` | `hub.docker.com/v2/search/repositories/?query&page_size` → `repo_name`, `short_description`, `star_count`, `pull_count`, `is_official`. |
| GitLab public | proxy | 200 | 2.5 s | 10 projects | `gitlab.com/api/v4/projects?search&per_page`. Matches name/description only without relevance ranking; mixes in `deletion_scheduled` repos (weaker signal). |
| Wiby | proxy | 200 | 1.15 s | 11 items | `wiby.me/json/?q` → JSON array `{URL,Title,Snippet,Description}`. No pagination; niche indie-web index (`backup` tier only). |
| Dev.to | proxy | 200 | 706 ms | 10 articles | `dev.to/api/articles?tag&per_page` → `title`, `url`, `description`, `tag_list`, `positive_reactions_count`. |
| Internet Archive | proxy | 200 | 970 ms | 10 `docs` | `archive.org/advancedsearch.php?q&output=json&rows` → `response.docs[]{identifier,title,creator,year}`. |
| Zenodo | proxy | 200 | 2.4 s | 10 `hits` | `zenodo.org/api/records?q&size` → `hits.hits[].metadata.{title,creators,doi}`. |
| DOAJ | proxy | 200 | 847 ms | 10 `results` | `doaj.org/api/search/articles/<query>?pageSize` → `results[].bibjson.{title,author,journal}`. |
| Toutiao 头条搜索 | direct / proxy | 200 | 1.3–1.9 s | 6 unique links (13 cards) | `so.toutiao.com/search?keyword` returns 2.1 MB SSR HTML (`l-view block l-card` cards with titles/snippets). Requires custom DOM parsing and ad filtering. |
| Shenma 神马搜索 | direct / proxy | 200 | 0.8–1.3 s | 8 unique links (13 cards) | `m.sm.cn/s?q` returns 816 KB SSR HTML (`qk-card` + `a.qk-link-wrapper`, `data-reco` embeds `article_title`/`norm_url` JSON). Requires ad/aggregate card filtering. |

### Constrained or unstable candidates (6)

| Engine | Mode | HTTP | Latency | Results | Constraint |
|---|---|---|---|---|---|
| Europe PMC | proxy | 200 | 1.7–24.5 s | 10 items | Clean JSON (`resultList.result`), but latency spikes up to 24.5 s — exceeds `DEFAULT_TIMEOUT` (8 s); needs ~25 s timeout + retry. |
| GDELT DOC 2.0 | proxy | 200 / 429 | 14–16 s | 10 `articles` | Very slow (15 s timeout hits frequently), shared proxy IP trips 1 req / 5 s rate limit (2/6 succeeded), and response has **no snippet** field. |
| Yahoo Search | proxy | 500 (US) / 200 (HK) | 1.5 / 2.4 s | 0 / 7 items | `search.yahoo.com` returns HTTP 500 (empty body); only `hk.search.yahoo.com` works (`data-matarget="algo"`, clean `RU=` redirect param decode). |
| Wikidata | proxy | 429 | 0.6 s | 0 (1/9 ok) | Shared proxy exit heavily rate-limited by Wikimedia (`429 Too Many Requests`); direct times out at 15 s from CN. |
| Moegirl MediaWiki | direct | 200 | 1.9 s | 1 title | `list=search` and `prefixsearch` return `action-notallowed`; `rest.php` returns 403. Only `action=opensearch` works (title + URL only, no snippets). |
| Bilibili 搜索 | direct / proxy | 412 / 200 | 0.1 / 0.45 s | 0 / 20 items | **Direct returns `-412` banned**, whereas **proxy returns 200** with 20 results (needs `Referer: https://search.bilibili.com/`). Opposite of the usual CN-direct rule. |

### Rejected candidates (9)

| Engine | HTTP | Reason for rejection |
|---|---|---|
| DBLP | 202 | Site-wide Anubis JS PoW anti-bot challenge (`dblp.org` and `dblp.uni-trier.de`). |
| Lobste.rs | 200 | Same Anubis JS PoW challenge on both HTML and `.json` search endpoints. |
| Qwant Lite | 200 | 116 KB empty shell (`<title>Service unavailable`, 0 external links) on proxy exit. |
| DDG Instant Answer | 200 | `Abstract`, `RelatedTopics`, and `Results` all empty across tested queries. |
| Stract | 404 | `/beta/api/search` and `/api/search` removed; site pivoted away from public search. |
| CNBlogs 博客园 | 200 | Both direct and proxy hit human verification (`captcha/index.css`, 0 results). |
| OSChina 开源中国 | 200 | 720 B client-only SPA shell (`<div id="IndexeaApp">`), no public data API. |
| SSPai 少数派 | 200 | Search API returns empty `{data:[], error:0, total:0}` across all parameter variants (only `/feed` RSS works). |
| Reddit `.json` | 403 | IP-level network security block (`old.reddit.com/search.json` 404). |

### Key takeaways from the 2026-12-13 probe

1. **HTTP 200/202 is not a health signal**: 8 of 29 targets returned 200/202 with zero usable results (Anubis PoW, captcha, SPA shells, empty JSON envelopes, or soft blocks). Health checks must verify parsed result count > 0.
2. **Highest-ROI next additions**: structured vertical `auto` engines (`mdn`, `osv`, `npm`, `crates`, `dockerhub`, `devto`, `googlenews`, `doaj`, `zenodo`, `archive`) are all < 2.5 s, zero-captcha, and require minimal parsing code.
3. **CN general search fallback**: `shenma` and `toutiao` unexpectedly return parseable SSR HTML without captchas, making them viable opt-in/fallback candidates if paired with ad-card filtering and response-size caps.

### Follow-up general web & Yahoo regional probe (2026-12-13)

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

### Implemented from the 2026-12-13 probe

Added the 10 highest-stability keyless `auto` vertical engines to both Node and Python (`catalog.json` 74 → 84): `archive`, `crates`, `devto`, `doaj`, `dockerhub`, `googlenews`, `mdn`, `npm`, `osv`, `zenodo`. All 10 verified live on both runtimes (11/11 cases including OSV CVE + package branches).


