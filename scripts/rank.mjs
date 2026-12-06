/**
 * Ranking and junk filtering: the rules that decide what a reader sees first and
 * what is dropped as off-topic. Separated from the engine modules because these
 * rules are about the *fused* set, not about any one provider.
 */
import{  fuseResults } from "./fuse.mjs";

const RRF_K = 60;
const CJK_STOP_BIGRAMS = new Set([
  "如何", "什么", "怎么", "怎样", "哪些", "哪个", "可以", "是否", "为什", "么样",
  "我们", "你们", "他们", "这个", "那个", "一个", "有没", "没有", "需要",
]);
function cjkBigrams(s) {
  const out = new Set();
  for (const seg of String(s || "").replace(/[^\u4e00-\u9fa5]+/g, " ").split(" ")) {
    for (let i = 0; i + 1 < seg.length; i++) out.add(seg.slice(i, i + 2));
  }
  return out;
}
function looksLikeJunk(results, query) {
  if (results.length < 2) return false;
  const hostOf = (r) => { try { return new URL(r.url).hostname.replace(/^www\./, ""); } catch { return r.url; } };
  const pathOf = (r) => { try { return new URL(r.url).pathname; } catch { return null; } };
  // 1) every result on the same domain is a bot page, not an SERP
  const hosts = new Set(results.map(hostOf));
  if (results.length >= 3 && hosts.size === 1) return true;
  // 2) real SERPs deep-link; a page of bare homepages is a bot page
  const rootCount = results.filter((r) => ["", "/"].includes(pathOf(r))).length;
  if (results.length >= 2 && rootCount >= Math.ceil(results.length * 0.8)) return true;
  // 3) latin-script queries: no query word appears in any title/url
  const words = query.toLowerCase().match(/[a-z][a-z0-9+#.-]{2,}/g);
  if (words && words.length) {
    const anyHit = results.some((r) => {
      const hay = `${r.title} ${r.url} ${r.snippet}`.toLowerCase();
      return words.some((w) => hay.includes(w));
    });
    if (!anyHit) return true;
  }
  // 4) CJK queries: under the same pressure bing degrades a multi-word query
  // to its first character and serves a plausible SERP for that
  // ("大模型 论文 综述" → ten dictionary entries for 大, "如何 备份 手机 照片" →
  // the 如何 baike page). If no title shares a 2-char run with the query and
  // no latin query word appears, the whole SERP answers something else.
  if (/[\u4e00-\u9fa5]/.test(query)) {
    const qb = [...cjkBigrams(query)].filter((b) => !CJK_STOP_BIGRAMS.has(b));
    if (qb.length) {
      const latin = query.toLowerCase().match(/[a-z][a-z0-9+#.-]{2,}/g) || [];
      const anyTitleMatch = results.some((r) => {
        const t = String(r.title || "");
        if (latin.some((w) => t.toLowerCase().includes(w))) return true;
        const tb = cjkBigrams(t);
        return qb.some((b) => tb.has(b));
      });
      if (!anyTitleMatch) return true;
    }
  }
  return false;
}
const SCRAPED_SERP = new Set(["ddg", "bing", "baidu", "sogouweb", "so360"]);
function isOffTopicScrapedHit(r, query) {
  if (!r.engines.every((e) => SCRAPED_SERP.has(e))) return false;
  const title = r.title || "";
  const snippet = r.snippet || "";
  const url = String(r.url || "").toLowerCase();
  const text = `${title} ${snippet}`;
  // Script mismatch applies to BOTH English and Chinese queries: e.g. Bing
  // answering "Tokio async runtime" with Japanese boyband ja.wikipedia.org/wiki/TOKIO
  // even though "tokio" appears verbatim in the title.
  if (!/[\u3040-\u30ff]/.test(query) && (/[\u3040-\u30ff]/.test(text) || /^https?:\/\/ja\.wikipedia\.org\//.test(url))) {
    return true;
  }
  if (!/[\uac00-\ud7af]/.test(query) && (/[\uac00-\ud7af]/.test(text) || /^https?:\/\/ko\.wikipedia\.org\//.test(url))) {
    return true;
  }
  const lower = title.toLowerCase();
  const latin = query.toLowerCase().match(/[a-z][a-z0-9+#.-]{2,}/g) || [];
  if (latin.length && latin.some((w) => lower.includes(w))) return false;
  if (!/[\u4e00-\u9fa5]/.test(query)) return false;
  // Latin-only title with no query term ("Web of Science").
  if (!/[\u4e00-\u9fa5]/.test(title)) return true;
  // Chinese title that shares no 2-char run with the query.
  const qb = [...cjkBigrams(query)].filter((b) => !CJK_STOP_BIGRAMS.has(b));
  if (qb.length && !qb.some((b) => cjkBigrams(title).has(b))) return true;
  return false;
}
const fuse = (engineResults) => fuseResults(engineResults, { rrfK: RRF_K });
export {
  RRF_K, CJK_STOP_BIGRAMS, cjkBigrams, looksLikeJunk, SCRAPED_SERP,
  isOffTopicScrapedHit, fuse,
};
