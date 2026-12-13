#!/usr/bin/env bash
# E2E test matrix for easy-websearch. Network-dependent; run manually or in CI.
# JSON assertions use node (present wherever the scripts can run).
set -u
PASS=0; FAIL=0
check() { if [ "$2" -eq 0 ]; then PASS=$((PASS+1)); echo "PASS: $1"; else FAIL=$((FAIL+1)); echo "FAIL: $1"; fi; }

json() { node -e "
const chunks=[];process.stdin.on('data',c=>chunks.push(c));
process.stdin.on('end',()=>{const d=JSON.parse(Buffer.concat(chunks).toString());
$1
});"; }

# Python twin probe: Windows Git Bash can resolve python3 to the Microsoft Store
# stub, which is not a usable interpreter — try python3, then python.
PY=$(python3 -c 'import sys' >/dev/null 2>&1 && echo python3 || (python -c 'import sys' >/dev/null 2>&1 && echo python || true))

# --- search: node, english ---
node scripts/search.mjs "rust async runtime" -n 3 >/tmp/t1.out 2>/tmp/t1.err; check "node search EN" $?
grep -q "engines:" /tmp/t1.out; check "node search prints engine status (stdout)" $?

# --- search: chinese sources ---
node scripts/search.mjs "机器学习 入门" -n 3 --lang zh >/tmp/t2.out 2>/dev/null; check "search ZH" $?
grep -qE "runoob|zhihu|csdn|juejin" /tmp/t2.out; check "search ZH returns CN sources" $?

# --- json schema, both runtimes (python twin tested when python3 exists) ---
node scripts/search.mjs "webgpu" -n 3 --json 2>/dev/null | json "
const ok = d.engines && Array.isArray(d.results) &&
  d.results.every(r => ['rank','title','url','engines'].every(k => k in r));
if (!ok) process.exit(1);"; check "node search --json schema" $?

if [ -n "$PY" ]; then
  "$PY" scripts/search.py "webgpu" -n 3 --json 2>/dev/null | "$PY" -c "
import json,sys; d=json.load(sys.stdin); assert d['engines'] and isinstance(d['results'], list)"
  check "py search --json schema" $?
  "$PY" scripts/search.py "test" -n 1 --json 2>/dev/null | "$PY" -c "
import json,sys,os; d=json.load(sys.stdin)
keyed={'brave','tavily','serper','exa','firecrawl','bocha','metaso','linkup','ollama'}
for e in d['engines']:
    if e['name'] in keyed and not os.environ.get(e['name'].upper()+'_API_KEY'):
        raise SystemExit('keyed engine present without key: '+e['name'])"
  check "keyed engines hidden without keys (9)" $?
else
  echo "SKIP: no working python3/python found (py twins not asserted here)"
fi

# --- filters ---
node scripts/search.mjs "react hooks" -n 5 --site react.dev --json >/dev/null 2>&1; check "search --site runs" $?
node scripts/search.mjs "kubernetes" -n 3 --engine bing --json 2>/dev/null | json "
if (d.engines.some(e => e.name !== 'bing')) process.exit(1);"; check "--engine bing only" $?
node scripts/search.mjs "kubernetes" -n 3 --engine ddg,bing --json 2>/dev/null | json "
if (!d.engines.some(e => e.ok)) process.exit(1);"; check "multi-engine at least one ok" $?

# --- backup engines: excluded by default, opt-in works ---
node scripts/search.mjs "webgpu" -n 1 --json 2>/dev/null | json "
const names = d.engines.map(e => e.name);
if (names.includes('anysearch') || names.includes('keenable') || names.includes('sogouweixin')) process.exit(1);"
check "backups excluded from default set" $?

# --- baidu in default pool; searxng only when SEARXNG_BASE_URL is configured ---
node scripts/search.mjs "webgpu" -n 1 --json 2>/dev/null | json "
const names = d.engines.map(e => e.name);
// searxng joins the default pool only when a self-hosted instance is set;
// assert the hidden case only when it is genuinely unconfigured.
if (!names.includes('baidu')) process.exit(1);
if (!process.env.SEARXNG_BASE_URL && names.includes('searxng')) process.exit(1);"
check "baidu in default set, searxng hidden without env" $?

node scripts/search.mjs "webgpu" -n 1 --json 2>/dev/null | json "
const names = d.engines.map(e => e.name);
// stackexchange + github are auto tier (quota-sensitive) — hidden from default
for (const auto of ['stackexchange', 'github']) {
  if (names.includes(auto)) process.exit(1);
}
// wikipedia/hn/juejin/arxiv/mwmbl/csdn/openalex/crossref/pubmed/huggingface are in default pool now
for (const required of ['baidu', 'sogouweb', 'so360']) {
  if (!names.includes(required)) process.exit(1);
}"
check "stackexchange/github auto-only, verticals in default pool" $?

SEARXNG_BASE_URL=http://127.0.0.1:9 node scripts/search.mjs "test" -n 1 --json 2>/dev/null | json "
const s = d.engines.find(e => e.name === 'searxng');
if (!s || s.ok !== false) process.exit(1);"
check "searxng activates with env (fails soft on bad URL)" $?

# --- v1.6.1: sogouweb + so360 in the no-key baseline ---
node scripts/search.mjs "webgpu" -n 1 --json 2>/dev/null | json "
const names = d.engines.map(e => e.name);
if (!names.includes('sogouweb') || !names.includes('so360')) process.exit(1);"
check "sogouweb + so360 in default pool" $?

node scripts/search.mjs "webgpu" -n 1 --engine so360 --json 2>/dev/null | json "
const s = d.engines.find(e => e.name === 'so360');
if (!s) process.exit(1);
if (s.ok && !d.results[0].url.startsWith('http')) process.exit(1);
if (!s.ok && !/captcha|anti-bot/.test(s.error)) process.exit(1);"
check "so360 runs (OK, or documented captcha soft-fail)" $?

# --- v1.7: query-intent routing + vertical engines ---
node --input-type=module -e "
import('./scripts/search.mjs').then(({ routeAuto }) => {
  const cases = [
    // 教程 is a tech signal: Chinese tutorial sites join github for a
    // tutorial-shaped query (they carry the practical walkthroughs).
    ['github 教程', ['github', 'juejin', 'csdn']],
    ['论文 写作', ['arxiv', 'openalex', 'crossref', 'pubmed', 'semanticscholar', 'doaj', 'zenodo']],
    ['什么是 webgpu', ['wikipedia']],
    ['掘金 教程', ['juejin', 'csdn']],
    ['今天天气', []],
  ];
  for (const [q, expected] of cases) {
    const got = routeAuto(q).engines;
    const ok = got.length === expected.length && expected.every(e => got.includes(e));
    if (!ok) { console.error('routeAuto(' + JSON.stringify(q) + ') =', JSON.stringify(got), 'want', expected); process.exit(1); }
  }
});"
check "query-intent router unit cases" $?

# --- v1.9.1: URL normalization must drop tracking params (dedup regression) ---
node --input-type=module -e "
import('./scripts/search.mjs').then(({ normalizeUrl }) => {
  const cases = [
    // CSDN appends these on every click — same article, two identities
    ['https://blog.csdn.net/u/article/details/167755497?ops_request_misc=%7B%7D&request_id=abc&biz_id=1',
     'https://blog.csdn.net/u/article/details/167755497'],
    ['https://a.com/p?utm_source=x&utm_medium=y', 'https://a.com/p'],
    ['https://b.com/p?spm=1.2.3&scene=126&isappinstalled=0', 'https://b.com/p'],
  ];
  for (const [a, b] of cases) {
    if (normalizeUrl(a) !== normalizeUrl(b)) {
      console.error('not merged:', normalizeUrl(a), '!=', normalizeUrl(b));
      process.exit(1);
    }
  }
  // real parameters must survive
  if (normalizeUrl('https://c.com/p?id=42&utm_source=x') !== 'https://c.com/p?id=42') process.exit(1);
});"
check "url normalization drops tracking params" $?

# --- keyless MCP verticals: routing only (offline, deterministic) ---
node --input-type=module -e "
import('./scripts/search.mjs').then(({ routeAuto }) => {
  const cases = [
    ['tokio-rs/tokio 调度器 实现', 'deepwiki', true],
    ['tokio spawn 用法 文档', 'context7', true],
    ['喝柠檬水能防癌 是真的吗', 'deepwiki', false],
    ['喝柠檬水能防癌 是真的吗', 'context7', false],
  ];
  for (const [q, eng, want] of cases) {
    const got = routeAuto(q).engines.includes(eng);
    if (got !== want) { console.error('routeAuto', q, eng, 'want', want); process.exit(1); }
  }
});"
check "deepwiki/context7 routing (offline)" $?

if [ -n "$PY" ]; then
  "$PY" -c "
import sys; sys.path.insert(0, 'scripts')
from search import normalize_url as n
assert n('https://blog.csdn.net/u/article/details/1?ops_request_misc=a&request_id=b&biz_id=1') == n('https://blog.csdn.net/u/article/details/1')
assert n('https://a.com/p?utm_source=x') == n('https://a.com/p')
assert n('https://c.com/p?id=42&utm_source=x') == 'https://c.com/p?id=42'"
  check "py url normalization drops tracking params" $?
fi

node scripts/search.mjs "webgpu 是什么" -n 2 --json 2>/dev/null | json "
const names = d.engines.map(e => e.name);
if (!names.includes('wikipedia')) process.exit(1);"
check "router auto-activates wikipedia on intent" $?

# 可达性预检: wikipedia 被 GFW/代理环境阻断时 SKIP(引擎代码在可达网络已验证)
if ! curl -s -o /dev/null -m 6 "https://en.wikipedia.org/w/api.php?action=query&format=json"; then
  echo "SKIP: wikipedia unreachable from this network (GFW/proxy — engine verified on reachable networks)"
  WP_DONE=1
fi
WP_OK=1
WP_RATE=0
WP_DONE=${WP_DONE:-0}
if [ $WP_DONE -eq 0 ]; then
for i in 1 2 3; do
  node scripts/search.mjs "rust" -n 1 --engine wikipedia --json 2>/dev/null > /tmp/wp.json
  if node -e "
const d = JSON.parse(require('fs').readFileSync('/tmp/wp.json', 'utf8'));
const w = d.engines.find(e => e.name === 'wikipedia');
process.exit(w && w.ok && d.results[0] && d.results[0].url.includes('wikipedia.org') ? 0 : 1);" 2>/dev/null; then
    WP_OK=0; WP_RATE=0; break
  fi
  # The suite itself hammers wikipedia in the tests above; a 429 here means
  # "rate-limited by our own traffic", not "the engine is broken". Only that
  # is tolerated — a 200-with-no-results still fails.
  WP_RATE=$(node -e "
const d = JSON.parse(require('fs').readFileSync('/tmp/wp.json', 'utf8'));
const w = d.engines.find(e => e.name === 'wikipedia') || {};
const transient = /429|rate limit|skipped \(cooldown|timeout/i.test(w.error || '');
console.log(transient ? 1 : 0);" 2>/dev/null || echo 0)
  [ "$WP_RATE" = "1" ] || break
  sleep $((i * 4))
done
fi
[ $WP_DONE -eq 1 ] || { [ $WP_OK -eq 0 ] || [ "$WP_RATE" = "1" ]; }; check "wikipedia engine live (reachable networks)" $?

# --- doctor BYOK hints ---
node scripts/doctor.mjs 2>/dev/null | grep -q 'BRAVE_API_KEY not set — get it: brave.com/search/api'
check "doctor SKIP rows show key signup links" $?

EASY_WEB_SEARCH_ENGINES=keenable node scripts/search.mjs "webgpu" -n 1 --json 2>/dev/null | json "
if (!d.engines.map(e => e.name).includes('keenable')) process.exit(1);"
check "env opt-in enables keenable" $?

# Backup engines are keyless and share a small anonymous quota, so a 429 or an
# anti-bot page here means "rate-limited", not "the flag is broken". Assert the
# engine is selectable and returns a structured status either way.
for eng in anysearch keenable; do
  node scripts/search.mjs "webgpu tutorial" -n 2 --engine "$eng" --json 2>/dev/null | json "
const e = d.engines.find(x => x.name === '$eng');
if (!e) process.exit(1);
if (!e.ok && !/429|rate limit|anti-bot|timeout|HTTP 5|skipped/i.test(e.error)) process.exit(1);"
  check "--engine $eng runs (results or documented transient)" $?
done

# --- fetch ---
node scripts/fetch.mjs "https://www.runoob.com/ml/ml-tutorial.html" --json 2>/dev/null | json "
if (!d.ok || d.chars < 1000) process.exit(1);"; check "node fetch direct" $?

if [ -n "$PY" ]; then
  "$PY" scripts/fetch.py "https://www.runoob.com/ml/ml-tutorial.html" --json 2>/dev/null | "$PY" -c "
import json,sys; d=json.load(sys.stdin); assert d['ok'] and d['chars']>1000"
  check "py fetch direct" $?
  "$PY" scripts/fetch.py "ftp://x" --json 2>/dev/null | "$PY" -c "
import json,sys; d=json.load(sys.stdin); assert d['ok'] is False"
  check "py fetch rejects bad scheme gracefully" $?
fi

node scripts/fetch.mjs "https://httpbin.org/status/403" --json 2>/dev/null | json "
if (!(d.via === 'r.jina.ai' || d.ok === false)) process.exit(1);"
check "node fetch blocked → fallback handled" $?

# --- arg validation ---
node scripts/search.mjs >/dev/null 2>&1; [ $? -eq 2 ]; check "node search no-args exit 2" $?

# --- doctor (node; python twin when python3 exists) ---
node scripts/doctor.mjs --timeout 8 >/dev/null 2>&1; rc=$?; [ $rc -le 2 ]; check "doctor.mjs runs (exit $rc)" $([ $rc -le 2 ] && echo 0 || echo 1)
node scripts/doctor.mjs --json 2>/dev/null | json "
if (!d.engines || !('summary' in d)) process.exit(1);"; check "doctor.mjs --json schema" $?
if [ -n "$PY" ]; then
  "$PY" scripts/doctor.py --json >/dev/null 2>&1; rc=$?; [ $rc -le 2 ]; check "doctor.py runs (exit $rc)" $([ $rc -le 2 ] && echo 0 || echo 1)
fi

# --- failure cooldown (isolated cache; fake key) ---
export XDG_CACHE_HOME="$(mktemp -d)"
METASO_API_KEY=fake node scripts/search.mjs "test" -n 1 --json >/dev/null 2>&1
METASO_API_KEY=fake node scripts/search.mjs "test" -n 1 --json 2>/dev/null | json "
const m = d.engines.find(e => e.name === 'metaso');
if (!m || m.ok !== false || !m.error.startsWith('skipped (cooldown')) process.exit(1);"
check "cooldown skips failed engine on next run" $?
METASO_API_KEY=fake node scripts/search.mjs "test" -n 1 --json --no-cooldown 2>/dev/null | json "
const m = d.engines.find(e => e.name === 'metaso');
if (!m || m.error.startsWith('skipped')) process.exit(1);"
check "--no-cooldown bypasses cooldown" $?

# --- v1.6: --direct flag + cooldown escalation ---
# 状态文件断言统一用 node(与被测 runtime 同路径解释, git-bash 下无 python3)
METASO_API_KEY=fake node scripts/search.mjs "test" -n 1 --direct --json >/dev/null 2>&1
node -e "
const fs = require('fs');
const p = process.env.XDG_CACHE_HOME + '/easy-websearch/cooldowns.json';
const d = JSON.parse(fs.readFileSync(p, 'utf8'));
if (d.metaso.failures !== 1) process.exit(1);"
check "--direct flag runs and records failure" $?

node -e "
const fs = require('fs');
const p = process.env.XDG_CACHE_HOME + '/easy-websearch/cooldowns.json';
const d = JSON.parse(fs.readFileSync(p, 'utf8'));
d.metaso.until = 0; fs.writeFileSync(p, JSON.stringify(d));"
METASO_API_KEY=fake node scripts/search.mjs "test" -n 1 --json 2>/dev/null | json "
const m = d.engines.find(e => e.name === 'metaso');
if (!m || m.ok !== false) process.exit(1);"
node -e "
const fs = require('fs');
const p = process.env.XDG_CACHE_HOME + '/easy-websearch/cooldowns.json';
const d = JSON.parse(fs.readFileSync(p, 'utf8')).metaso;
if (d.failures !== 2) process.exit(1);"
check "cooldown escalates on repeat failure (failures=2)" $?

EASY_WEB_SEARCH_DIRECT=1 node scripts/search.mjs "test" -n 1 --json >/dev/null 2>&1
check "EASY_WEB_SEARCH_DIRECT=1 env accepted" $?
unset XDG_CACHE_HOME

# --- P0-1: --help and flag validation ---
node scripts/search.mjs --help >/tmp/h.out 2>&1; rc=$?
[ $rc -eq 0 ] && grep -q "Usage:" /tmp/h.out; check "--help exits 0 with usage" $?
node scripts/search.mjs "test" --lanng zh >/dev/null 2>&1; [ $? -eq 2 ]; check "unknown flag exits 2" $?
node scripts/search.mjs "test" --site >/dev/null 2>&1; [ $? -eq 2 ]; check "missing value exits 2" $?

# --- P1-4: unknown engine: alias resolves, real typo gets did-you-mean ---
node scripts/search.mjs "test" --engine duckduckgo -n 1 --json >/tmp/alias.json 2>/dev/null
node -e "
const d = JSON.parse(require('fs').readFileSync('/tmp/alias.json','utf8'));
const names = d.engines.map(e => e.name);
// alias resolved to ddg (not 'duckduckgo'), and every other engine untouched
if (!names.includes('ddg') || names.includes('duckduckgo')) process.exit(1);"
check "engine alias duckduckgo -> ddg" $?
node scripts/search.mjs "test" --engine ddgx 2>&1 | grep -q 'did you mean "ddg"'
check "unknown engine suggests closest name" $?

# --- P2-6: time-window note (an engine without a time parameter must say so; bing supports it natively) ---
node scripts/search.mjs "AI news" --days 7 -n 1 --json 2>/dev/null | json "
const m = d.engines.find(e => e.name === 'mwmbl');
if (!m) process.exit(1);
if (m.ok && m.note !== 'time window not applied by this engine') process.exit(1);
const b = d.engines.find(e => e.name === 'bing');
if (b && b.ok && b.note === 'time window not applied by this engine') process.exit(1);"; check "time-window note in json" $?

# --- P0-2: junk detector unit test (synthetic) ---
node --input-type=module -e "
import('./scripts/search.mjs').then(({ looksLikeJunk }) => {
  const junk = [{title:'Google',url:'https://www.google.com/'},{title:'Google',url:'https://www.google.com.hk/'},{title:'Google',url:'https://google.cn/'}];
  const good = [{title:'WebGPU API - MDN',url:'https://developer.mozilla.org/zh-CN/docs/Web/API/WebGPU_API'},{title:'Learn WebGPU',url:'https://webgpufundamentals.org/'}];
  if (looksLikeJunk(junk, 'webgpu') !== true) process.exit(1);
  if (looksLikeJunk(good, 'webgpu') !== false) process.exit(1);
});"; check "bing junk detector (synthetic)" $?

# --- per-result junk filter (scraped SERP only; content engines exempt) ---
node --input-type=module -e "
import('./scripts/search.mjs').then(({ isOffTopicScrapedHit: f }) => {
  const cases = [
    [{engines:['bing'], title:'ㅋㅋㅋ avop 069 자막'}, '喝柠檬水能防癌', true],
    [{engines:['bing'], title:'Web of Science'}, '大模型 本地部署 显存 需求', true],
    [{engines:['bing'], title:'DVDMS-705松本一香作品'}, '如何 备份 手机 照片', true],
    [{engines:['bing'], title:'Rust 程序设计语言'}, 'rust async runtime', false],
    [{engines:['bing'], title:'大模型本地部署显存需求'}, '大模型 本地部署 显存 需求', false],
    [{engines:['examcp'], title:'Web of Science'}, '大模型 本地部署', false],
  ];
  for (const [r, q, want] of cases) {
    if (f(r, q) !== want) { console.error('mismatch', r.title, q, want); process.exit(1); }
  }
});"
check "per-result junk filter (synthetic)" $?

if [ -n "$PY" ]; then
  "$PY" -c "
import sys; sys.path.insert(0, 'scripts')
from search import _is_off_topic_scraped_hit as f
cases = [
    ({'engines':['bing'],'title':'ㅋㅋㅋ avop 069 자막'}, '喝柠檬水能防癌', True),
    ({'engines':['bing'],'title':'Web of Science'}, '大模型 本地部署 显存 需求', True),
    ({'engines':['bing'],'title':'Rust 程序设计语言'}, 'rust async runtime', False),
    ({'engines':['examcp'],'title':'Web of Science'}, '大模型 本地部署', False),
]
for r, q, want in cases:
    assert f(r, q) is want, (r, q, want)"
  check "py per-result junk filter (synthetic)" $?
fi

if [ -n "$PY" ]; then
  "$PY" -c "
import sys; sys.path.insert(0, 'scripts')
from search import _looks_like_junk as j
junk=[{'title':'Google','url':'https://www.google.com/'},{'title':'Google','url':'https://www.google.com.hk/'},{'title':'Google','url':'https://google.cn/'}]
good=[{'title':'WebGPU API - MDN','url':'https://developer.mozilla.org/zh-CN/docs/Web/API/WebGPU_API'},{'title':'Learn WebGPU','url':'https://webgpufundamentals.org/'}]
assert j(junk,'webgpu') is True and j(good,'webgpu') is False"
  check "py junk detector (synthetic)" $?
fi

# --- setup: one-command onboarding (isolated target) ---
SETUP_TARGET="$(mktemp -d)"
node scripts/setup.mjs --dir "$SETUP_TARGET" >/tmp/setup.out 2>&1
[ -f "$SETUP_TARGET/easy-websearch/SKILL.md" ] && [ -f "$SETUP_TARGET/easy-websearch/scripts/doctor.mjs" ]
check "setup installs skill folder" $?
grep -q "engines OK:" /tmp/setup.out; check "setup runs doctor from installed copy" $?
node scripts/setup.mjs --dir "$SETUP_TARGET" 2>&1 | grep -q "updated"
check "setup second run updates in place" $?
node scripts/setup.mjs --list >/dev/null 2>&1; check "setup --list exits 0" $?
rm -rf "$SETUP_TARGET"

# --- fetch: charset decoding + SSRF guard (local fixture, no network) ---
# A GBK page used to arrive as mojibake because the body was decoded as UTF-8
# unconditionally; a page on 127.0.0.1 used to be fetched happily because
# nothing checked where the URL pointed.
PORT=8731
node -e '
const http = require("http");
const gbk = Buffer.from([0xd6, 0xd0, 0xce, 0xc4]); // 中文
// Long enough that the markdown extractor does not reject it as a stub.
const para = Buffer.concat([Buffer.from("<p>"), gbk, Buffer.from("测试页面：这一段用于验证字符集解码，内容需要足够长，否则抽取器会判定为无效页面。</p>")]);
const s = http.createServer((req, res) => {
  res.writeHead(200, { "content-type": "text/html; charset=gbk" });
  res.end(Buffer.concat([Buffer.from("<html><body><h1>"), gbk, Buffer.from("</h1>"), para, para, para, para, Buffer.from("</body></html>")]));
});
s.listen(process.argv[1], "127.0.0.1");
setTimeout(() => process.exit(0), 40000);
' "$PORT" &
SRV=$!
sleep 1
EASY_WEB_SEARCH_ALLOW_PRIVATE=1 node scripts/fetch.mjs "http://127.0.0.1:$PORT/gbk" --json >/tmp/t_gbk.out 2>&1
check "node fetch GBK page (declared charset)" $?
grep -q "中文" /tmp/t_gbk.out; check "node fetch GBK decoded to 中文" $?

if [ -n "$PY" ]; then
  EASY_WEB_SEARCH_ALLOW_PRIVATE=1 "$PY" scripts/fetch.py "http://127.0.0.1:$PORT/gbk" --json >/tmp/t_gbk_py.out 2>&1
  check "py fetch GBK page (declared charset)" $?
  grep -q "中文" /tmp/t_gbk_py.out; check "py fetch GBK decoded to 中文" $?
fi

# Same URL, no allowlist: the guard must refuse before any socket work.
if node scripts/fetch.mjs "http://127.0.0.1:$PORT/gbk" >/tmp/t_ssrf.out 2>&1; then
  check "node fetch blocks loopback (SSRF)" 1
else
  grep -qiE "private|loopback|ssrf|local network" /tmp/t_ssrf.out
  check "node fetch blocks loopback (SSRF)" $?
fi
if [ -n "$PY" ]; then
  if "$PY" scripts/fetch.py "http://127.0.0.1:$PORT/gbk" >/tmp/t_ssrf_py.out 2>&1; then
    check "py fetch blocks loopback (SSRF)" 1
  else
    grep -qiE "private|loopback|ssrf|local network" /tmp/t_ssrf_py.out
    check "py fetch blocks loopback (SSRF)" $?
  fi
fi

# The cloud metadata endpoint is the reason this guard exists.
if node scripts/fetch.mjs "http://169.254.169.254/latest/meta-data/" >/tmp/t_meta.out 2>&1; then
  check "node fetch blocks link-local (metadata endpoint)" 1
else
  grep -qiE "private|loopback|link-local|ssrf" /tmp/t_meta.out
  check "node fetch blocks link-local (metadata endpoint)" $?
fi
kill $SRV 2>/dev/null

# --- MCP server surface (offline: no engine is contacted) ---
echo '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | node server.mjs 2>/dev/null | json "
const names = d.result.tools.map(t => t.name).sort();
const want = ['deep_research','engine_status','read_page','web_search'];
if (JSON.stringify(names) !== JSON.stringify(want)) { console.error(names); process.exit(1); }
const ws = d.result.tools.find(t => t.name === 'web_search').inputSchema.properties;
// The MCP surface must expose what the CLI can do, or agents cannot reach it.
for (const k of ['site','exclude_site','since','fast']) {
  if (!(k in ws)) { console.error('web_search missing ' + k); process.exit(1); }
}"; check "mcp tools/list exposes 4 tools and the search filters" $?

echo '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"engine_status","arguments":{}}}' \
  | node server.mjs 2>/dev/null | json "
const p = JSON.parse(d.result.content[0].text);
if (!(p.total > 0 && Array.isArray(p.engines))) process.exit(1);
if (!p.engines.every(e => 'tier' in e && 'key_configured' in e)) process.exit(1);"; check "mcp engine_status static inventory" $?

echo '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"web_search","arguments":{}}}' \
  | node server.mjs 2>/dev/null | json "
if (!/query/.test(d.result.content[0].text)) process.exit(1);"; check "mcp web_search rejects a missing query" $?

echo '{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"nope","arguments":{}}}' \
  | node server.mjs 2>/dev/null | json "
if (!d.error) process.exit(1);"; check "mcp unknown tool returns a JSON-RPC error" $?

echo; echo "== $PASS passed, $FAIL failed =="
exit $FAIL
