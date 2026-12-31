# Keyless engine candidate probe (2026-12-13)

Part of [Engine feasibility notes](engine-notes.md). The follow-up and what was implemented are in [keyless probe follow-up](engine-notes-keyless-followup.md).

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

## Keyless candidate probe (2026-12-31): cut candidates

Second probe round, 2026-12-31 17:45–19:13 CST from a mainland-China network
(Python 3.11 + `requests`, Chrome 131 UA, 20 s read timeout). **direct** =
`trust_env=False` (no proxy); **proxy** = `socks5h://127.0.0.1:10808`. A target
counts as usable only on HTTP 200 **and** ≥1 parsed real result. Raw evidence
(`results.jsonl`, `probe-run.log`, `probe2-run.log`, `scout.log`, `bodies/`)
lives in `D:/AgentWork/tmp/probe-v028/`, outside the repo.

Of the 18 candidates, 15 were added (11 `auto`: bilibili, gitlab, gopkg, maven,
nuget, rubygems, packagist, cdnjs, artifacthub, europepmc, openlibrary; 4
`backup`: shenma, toutiao, scaff, contextdev) and these 3 were cut:

| Engine | Direct | Proxy | Failure shape | Verdict |
|---|---|---|---|---|
| linux.do 社区搜索 | `ConnectTimeout` 20.0 s ×2 (`rust async`, `群晖 docker`), 0 B | HTTP 403 Cloudflare challenge `<title>Just a moment...</title>` ×2 (6,954 / 7,016 B) | 0 parsed hits on both routes; CF interstitial needs a JS-capable browser | **cut** |
| grep.app 代码搜索 | `ReadTimeout` 24.5 s ×2 (`fetch timeout`, `机器学习`), 0 B | HTTP 429 `{"error":{"code":"challenge","message":"This request requires a challenge to be completed.",…}}` ×2 (164 B); scout also saw the 25,201 B `<title>Vercel Security Checkpoint</title>` page | 0 parsed hits on both routes; Vercel challenge needs JS + clearance cookie | **cut — conditional retry** |
| Wiby | `ConnectTimeout` 20.04 / 20.02 s, 0 B | 200 3.74 s 10 items (`python asyncio`, top hit an unrelated acidvegas blog post); 200 0.43 s **0 items** (`机器学习`, body `[\n\n]`, 5 B) | proxy-only, 0 zh hits, weak en relevance | **cut (maintainer, 2026-12-31)** |

- **linux.do — cut.** Direct cannot connect (20 s timeout) and the proxy exit
  is stopped by a Cloudflare challenge that requires executing JS; neither
  route yields JSON, so the engine would only add timeouts and 403s.
- **grep.app — cut; conditional retry only (not permanently dead).** Direct
  reads time out after 24.5 s, and the proxy exit is answered with a Vercel
  challenge (429, 164 B) that needs a JS-capable browser. Retry only if the
  direct route starts returning 200 without a challenge, or grep.app offers
  an official API/key that answers plain HTTP. Until then it stays cut and
  code search remains an open gap.
- **Wiby — cut by maintainer decision.** Re-probed on 2026-12-31: direct times
  out, the proxy works but returns an empty array for Chinese queries and
  weak relevance for English ones. (The 2026-12-13 table above listed Wiby as
  usable; that entry predates this decision.)

Quota probes for existing engines from the same round (Tavily / Firecrawl) are
in [engine notes](engine-notes.md#keyless-anonymous-quota-probe-2026-12-31).

