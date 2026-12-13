"""Query construction, intent routing and the rotation deadline.

Mirrors scripts/query.mjs.
"""
from __future__ import annotations

import re
import time

from identifiers import identify_query


def build_query(args):
    q = " ".join(args.query) if isinstance(args.query, list) else args.query
    sites = [s for s in (args.site or []) if s]
    if len(sites) == 1:
        q += f" site:{sites[0]}"
    elif len(sites) > 1:
        q += " (" + " OR ".join(f"site:{s}" for s in sites) + ")"
    for s in args.exclude_site or []:
        q += f" -site:{s}"
    return q.strip()


def _extract_intl_query(query: str) -> str:
    """Extract the longest ASCII keyword run."""
    runs = re.findall(r'[A-Za-z][A-Za-z0-9+#./\/_ -]{2,}', query)
    cleaned = [r.strip() for r in runs if len(r.strip()) >= 3]
    return max(cleaned, key=len) if cleaned else query


def route_identifier(ident: dict) -> list[str]:
    """Engines that can answer a whole-query identifier lookup exactly."""
    if ident["kind"] == "arxiv":
        return ["arxiv", "semanticscholar", "openalex"]
    return ["crossref", "openalex", "semanticscholar"]


_VERTICAL_DOMAINS = {
    "github": ("github.com",),
    "gitee": ("gitee.com",),
    "stackexchange": ("stackoverflow.com", "stackexchange.com", "superuser.com", "serverfault.com"),
    "arxiv": ("arxiv.org",),
    "pubmed": ("pubmed.ncbi.nlm.nih.gov", "ncbi.nlm.nih.gov"),
    "wikipedia": ("wikipedia.org",),
    "hn": ("news.ycombinator.com",),
    "juejin": ("juejin.cn",),
    "csdn": ("csdn.net",),
    "huggingface": ("huggingface.co",),
    "deepwiki": ("deepwiki.com",),
    "context7": ("context7.com",),
    # Keyless vertical APIs — mapped so `site:` filtering can drop a vertical
    # whose index cannot be on the requested domain (e.g. site:crates.io).
    "mdn": ("developer.mozilla.org",),
    "npm": ("npmjs.com", "npmjs.org"),
    "crates": ("crates.io",),
    "dockerhub": ("hub.docker.com", "docker.com"),
    "devto": ("dev.to",),
    "zenodo": ("zenodo.org",),
    "doaj": ("doaj.org",),
    "osv": ("osv.dev",),
    "archive": ("archive.org",),
    "googlenews": ("news.google.com",),
}


def _norm_domain(d: str) -> str:
    s = str(d or "").lower()
    s = re.sub(r"^https?://", "", s)
    s = re.sub(r"^www\.", "", s)
    return s.split("/", 1)[0]


def _domain_overlaps(a: str, b: str) -> bool:
    return a == b or a.endswith("." + b) or b.endswith("." + a)


def _filter_routed_by_site(engines: list[str], query: str) -> list[str]:
    sites, excluded = [], []
    for m in re.finditer(r"(?:^|[\s(])(-?)site:([^\s)]+)", str(query or ""), re.I):
        d = _norm_domain(m.group(2))
        if not d:
            continue
        (excluded if m.group(1) else sites).append(d)
    if not sites and not excluded:
        return engines
    out = []
    for name in engines:
        domains = _VERTICAL_DOMAINS.get(name)
        if not domains:
            out.append(name)
            continue
        if sites and not any(_domain_overlaps(vd, s) for vd in domains for s in sites):
            continue
        if excluded and all(any(vd == ex or vd.endswith("." + ex) for ex in excluded) for vd in domains):
            continue
        out.append(name)
    return out


def route_auto(query: str, env: dict | None = None) -> dict:
    """Query-intent routing: auto tier engines join on strong signals only."""
    # A query that IS an identifier is a resolver lookup: route to the engines
    # that can answer it exactly and skip keyword routing, which would otherwise
    # fire on words inside the id or on the topic of the paper.
    ident = identify_query(query)
    # Keep the full identifier intact: `_extract_intl_query` starts on an ASCII
    # letter and would strip `10.1038/` off a DOI before Crossref/OpenAlex see it.
    if ident:
        return {"engines": _filter_routed_by_site(route_identifier(ident), query),
                "intl_query": query.strip()}
    routed = _route_keywords(query, env)
    routed["engines"] = _filter_routed_by_site(routed["engines"], query)
    return routed


def _route_keywords(query: str, env: dict | None = None) -> dict:
    """Keyword/topic routing — the path every non-identifier query takes."""
    add = []
    q = query.lower()
    # An unambiguous bare `owner/repo` query (e.g. `anthropics/claude-code`,
    # `tokio-rs/tokio`, `vercel/next.js`) — never slashes inside prose or dates.
    q_stripped = q.strip()
    bare_repo = bool(re.fullmatch(r"[a-z][a-z0-9-]{1,38}/[a-z0-9_.-]{2,99}", q_stripped)) and q_stripped not in {
        "and/or", "yes/no", "true/false", "read/write", "input/output",
        "client/server", "async/await", "mac/linux", "win/linux", "node/python",
    }
    # A query naming a code host wants repos, not blog posts. "github 教程" used
    # to route juejin/csdn too and the first page was 掘金 articles about GitHub
    # instead of the repos themselves.
    repo_query = bare_repo or bool(re.search(r"github|gitee|开源仓库|源码|repo\b|open[- ]?source", q))
    if repo_query:
        add.append("github")
        # Gitee anonymous search is empty (engine-notes v1.9) — only route when tokened.
        if env and env.get("GITEE_TOKEN"):
            add.append("gitee")
    if re.search(r"stackoverflow|stack\s?exchange|报错|exception|traceback|怎么解决|how to (fix|debug)", q):
        add.append("stackexchange")
    if re.search(r"论文|文献|arxiv|学术|research paper|preprint", q):
        add.extend(["arxiv", "openalex", "crossref", "pubmed", "semanticscholar", "doaj", "zenodo"])
    if re.search(r"新闻|快讯|资讯|breaking news|latest news", q):
        add.extend(["bingnews", "googlenews"])
    if re.search(r"什么是|是什么|啥是|是啥|什么意思|百科|维基百科|wikipedia|是谁|who is|history of", q):
        add.append("wikipedia")
    if re.search(r"hacker\s?news|show\s?hn|tech news|科技新闻", q):
        add.append("hn")
    # Tech-vertical engines: only useful for technical questions, and actively
    # harmful elsewhere (a medical query returned "React 面试题" from juejin).
    if re.search(r"编程|代码|程序员|开发者|教程|报错|调试|\bbug\b|算法|面试|框架|源码|数据库|\bsql\b|docker|k8s|kubernetes|linux|\bgit\b|\bapi\b|\bsdk\b|javascript|typescript|python|\bjava\b|golang|\brust\b|\breact\b|\bvue\b|node\.?js|webpack|vite|\bcss\b|\bhtml\b|掘金|juejin|csdn|机器学习|深度学习|大模型|\bllm\b|模型部署|神经网络", q):
        add.extend(["juejin", "csdn"])
    if re.search(r"huggingface|数据集|dataset|模型权重|safetensors", q):
        add.extend(["huggingface", "zenodo"])
    # Repo Q&A: when the query names an owner/repo (bare slug or with repo intent).
    if bare_repo or (re.search(r"github|仓库|源码|实现|架构|internals|architecture|codebase", q)
                     and re.search(r"\b[\w.-]+/[\w.-]+\b", q)):
        add.append("deepwiki")
    # Library docs: a docs-ish ask about a library/API.
    if re.search(r"文档|用法|怎么用|\bapi\b|\bdocs?\b|usage|教程", q) \
            and re.search(r"python|javascript|typescript|rust|\bgo\b|\bjava\b|react|vue|node|tokio|npm|pip|docker|sql|redis|kafka|fastapi|django|flask|express|next\.?js", q):
        add.append("context7")
    # Vulnerability / CVE lookups: OSV is the canonical advisory database.
    # The explicit id forms (`CVE-2024-1234`, `GHSA-xxxx-...`) are the strongest
    # signal; the words alone still mean "vuln", not "web search".
    if re.search(r"\bcve-\d{4}-\d{4,}\b|\bghsa-[a-z0-9-]+\b|漏洞|vulnerability|advisory", q):
        add.append("osv")
    # MDN / Web-platform docs: only when the query also asks for documentation
    # or names MDN outright, so "css 布局" alone does not wake a docs index.
    if re.search(r"\bmdn\b|web\s?api|fetch\s?api|css\s|html\s|dom\s", q) \
            and re.search(r"\bmdn\b|文档|用法|属性|docs?|usage|reference", q):
        add.append("mdn")
    # Package/registry intents. Each names its registry explicitly — a bare
    # "docker" or "rust" is a tech topic, not a package-manager lookup.
    if re.search(r"\bnpm\b|npmjs|npm\s*包", q):
        add.append("npm")
    if re.search(r"crates\.io|\bcargo\b|rust\s*crate|rust\s*包", q):
        add.append("crates")
    if re.search(r"docker\s?hub|docker\s?image|docker\s*镜像|容器镜像", q):
        add.append("dockerhub")
    if re.search(r"dev\.to|devto", q):
        add.append("devto")
    if re.search(r"archive\.org|internet\s?archive|历史档案|public\s?domain", q):
        add.append("archive")
    return {"engines": add, "intl_query": _extract_intl_query(query)}


# Endpoint rotation gives an engine retries at its own timeout each; without a
# shared budget a dead first endpoint costs the full chain (observed: ddg 3
# endpoints x retry x 8s = 16s wall). The budget caps total wall time per
# engine at timeout x ROTATION_BUDGET, checked before each new attempt.
ROTATION_BUDGET = 2


def _rotation_expired(deadline: float) -> bool:
    return time.time() >= deadline
