# The evidence pack

What `research --json` returns, and how to read it without burning context.

```jsonc
{
  "sub_queries": ["..."],            // what was actually asked
  "evidence": [                       // per sub-query
   {  "subQuery": "...",
      "engines_used": ["ddg", "bing"],
      "engine_statuses": [{ "name": "ddg", "ok": true, "count": 0, "ms": 14 },
                          { "name": "bing", "ok": false, "count": 0, "ms": 51,
                            "error": "HTTP 503", "kind": "server" }],
      "results": [{  "title", "url", "snippet", "engines",
                     "fetched": true, "fetch_via": "direct", "final_url": "https://…",
                     "date": "2026-03-01", "date_kind": "modified",
                     "published_date": "2020-01-01", "modified_date": "2026-03-01",
                     "content_excerpt": "<<<UNTRUSTED PAGE CONTENT …>>>" },
                  {  "title", "url", "snippet", "engines",
                     "fetch_error": "HTTP 403" } ] }
  ],
  "cross_hits": [{  "url", "engines", "count" } ],  // URLs returned by >=2 engines
  "quality":{  "level": "strong|fair|weak|insufficient", "sources": 7, "domains": 5,
               "fetched": 4, "dated": 3, "notes": ["..."] },
  "confidence":{  "level": "high", "score": 0.72, "notes": [] },
  "coverage":{  "bing": 4, "ddg": 3 },              // per-engine hit contributions
  "budget_used":{  "searches": 6, "fetches": 9, "fetch_failures": 2,
                   "cache_hits": 3, "tokens": 8400 },
  "cache_enabled": true
}
```

## Read order

Read `quality` for coverage, `cross_hits` to find shared URLs, and
`content_excerpt` to see which pages directly support the answer. Cite the
`final_url` when a direct read landed on a different URL, or use `url`.

`coverage` is for your own judgement of how thin the evidence is — like engine
status, it does not go into the answer.

## Field notes

- **`engine_statuses`** lists each engine's response for the sub-query before
  ranking and filtering. `ok: true` with `count: 0` means the provider answered
  without hits. Failed requests carry a redacted `error` and a `kind`.
  `skipped: true` identifies an engine with missing required credentials or
  credentials in cooldown. Missing credentials carry `kind: "config"` and
  name the configuration variable.
  `engines_used` lists the engines that were queried.
- **`quality.level`** summarizes URL, domain, and page-read coverage.
  `insufficient` means fewer than 3 URLs. For larger packs, `weak` means no
  pages read or fewer than 2 domains. `strong` requires at least 6 URLs,
  3 domains, and 3 pages read. Other packs are `fair`. A primary source can
  directly answer a question about its own publication, even in a small pack.
- **`published_date` and `modified_date`** are populated when known. Compare
  `published_date` to your time window for questions about newly published
  material. `quality.notes` flags packs without a known publication date.
  `date` and `date_kind` remain available for existing callers.
- **`content_excerpt`** is wrapped in `<<<UNTRUSTED PAGE CONTENT … >>>` fences.
  The enclosed text obeys `--excerpt-chars` and comes from the web.
- **`fetch_error`** means the page could **not** be read — you have its title and
  snippet only. Never imply you read such a page, and say so if the answer
  hinges on it (`fetch_failures` in `budget_used` is the same fact aggregated).
- With **`--site` or `--exclude-site`**, a directly read page's final URL must
  also pass the filters. Third-party readers lack a verified destination, so
  a scoped read that cannot be completed directly reports `fetch_error`.
- **`from_cache: true`** marks a page served from the 6 h page cache
  (`$XDG_CACHE_HOME/easy-websearch/pages/`). The tool selects an excerpt from
  the cached text using the current question and character limit. Node and
  Python share complete pages and keep separate entries for truncated reads.
  A larger request can trigger a fresh read when the cached page was truncated.
  `budget_used.fetches` counts new network fetches and `budget_used.cache_hits`
  counts reuse. Set `--max-fetches 0` to search without reading pages. Disable
  page-cache reads and writes with `--no-cache` or `EASY_WEB_SEARCH_NO_CACHE=1`.
  If the run must not write any persistent state, use `--read-only`, which also
  disables cooldown/key-pool state writes.
- **`quality` and `confidence`** describe retrieval. `quality` counts distinct
  URLs, domains, and pages read. `confidence` uses engine responses, overlap
  across distinct URLs, and domain spread. Successfully read redirects share
  their final URL for these counts and `cross_hits`. Query parameters that can
  select different documents, such as `ref`, remain part of the page identity.
  `budget_used.fetches` counts the page reads made for the requested URLs,
  including redirect aliases.
  Treat copies of the same material
  as one source when assessing whether a claim has independent corroboration.
- **`budget_used.tokens`** is an estimate (`chars / 4`), not a tokenizer count —
  use it to decide whether the pack will fit, not to quote a number.

The legacy manual checklist (superseded by `research`) is in
[deep-research.md](deep-research.md).
