/**
 * Time-range parsing and the per-provider dialects it feeds.
 *
 * `--since` accepts what a person or an agent actually types — `day`,
 * `week`, `month`, `year`, `12h`, `3d`, `2mo`, `1y`, or an absolute
 * `2026-07-01` — and normalises it to `{ days }` or `{ after }`. Each engine
 * then converts that one object into its own vocabulary, because no two
 * providers agree: Brave takes `pd|pw|pm|py` or a `YYYY-MM-DDtoYYYY-MM-DD`
 * span, Google-shaped resellers take `tbs=qdr:…`, Google CSE takes
 * `dateRestrict=d7`, SearXNG takes `time_range=week`, Keenable takes
 * `published_after=7d`, Tavily only takes a fixed bucket.
 *
 * Zero dependencies, mirrors scripts/time_range.py.
 */

export const TIME_RANGES = ["day", "week", "month", "year"];
export const DAYS_BY_RANGE = { day: 1, week: 7, month: 30, year: 365 };

const UNIT_DAYS = { h: 1 / 24, d: 1, w: 7, m: 30, y: 365 };
const RELATIVE_RE = /^(\d+(?:\.\d+)?)\s*(h|hour|hours|d|day|days|w|week|weeks|mo|month|months|y|year|years)$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isCalendarDate(value) {
  if (typeof value !== "string" || !DATE_RE.test(value) || value.startsWith("0000")) return false;
  const millis = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(millis) && new Date(millis).toISOString().slice(0, 10) === value;
}

/**
 * Parse a user-supplied window. Returns `{ days }` for a relative window,
 * `{ after: "YYYY-MM-DD" }` for an absolute one, or `undefined` when the input
 * is absent or invalid. CLI callers distinguish an omitted flag from an
 * invalid value.
 */
export function parseTimeRange(input) {
  if (input === undefined || input === null) return undefined;
  if (typeof input === "object") {
    if (typeof input.after === "string" && isCalendarDate(input.after)) return { after: input.after };
    if (Number.isFinite(input.days) && input.days > 0) return { days: input.days };
    return undefined;
  }
  const s = String(input).trim().toLowerCase();
  if (s.length === 0) return undefined;
  if (TIME_RANGES.includes(s)) return { days: DAYS_BY_RANGE[s] };
  if (isCalendarDate(s)) return { after: s };
  const m = RELATIVE_RE.exec(s);
  if (!m) return undefined;
  const n = parseFloat(m[1]);
  const unit = m[2][0];
  const days = n * (UNIT_DAYS[unit] ?? 0);
  return Number.isFinite(days) && days > 0 ? { days } : undefined;
}

/** Today's date shifted back by `days`, as `YYYY-MM-DD` (UTC). */
export function isoDaysAgo(days) {
  return new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
}

/**
 * Start of the window as `YYYY-MM-DD`. Absolute windows pass through, relative
 * ones become a date so providers that only accept a lower bound can still
 * honour them.
 */
export function startDateOf(time) {
  if (!time) return "";
  if (typeof time.after === "string" && time.after) return time.after;
  return isoDaysAgo(Math.max(1, Math.round(Number(time.days) || 0)));
}

/**
 * Whole calendar days from `after` to today (UTC), clamped to >= 1.
 *
 * Compares date to date, not instant to date: measuring from Date.now() made
 * the answer depend on the hour, so `--since 2d` came out as 2 days before
 * noon UTC and 3 after it — and those two pick different provider buckets
 * for the same query.
 */
export function daysSince(after) {
  const t = Date.parse(`${after}T00:00:00Z`);
  if (!Number.isFinite(t)) return 1;
  const todayIso = new Date().toISOString().slice(0, 10);
  const today = Date.parse(todayIso + "T00:00:00Z");
  return Math.max(1, Math.round((today - t) / 86400000));
}

/** Window length in days, whichever shape it arrived in. */
export function daysOf(time) {
  if (!time) return 0;
  if (typeof time.after === "string" && time.after) return daysSince(time.after);
  return Number(time.days) || 0;
}

/** Collapse an arbitrary window onto the four buckets fixed-range APIs accept. */
export function approximateTimeRange(days) {
  const d = Number(days) || 0;
  if (d <= 2) return "day";
  if (d <= 14) return "week";
  if (d <= 90) return "month";
  return "year";
}

/** Brave: `pd|pw|pm|py`, or an explicit `YYYY-MM-DDtoYYYY-MM-DD` span. */
export function braveFreshness(time) {
  if (!time) return "";
  if (typeof time.after === "string" && time.after) {
    return `${time.after}to${new Date().toISOString().slice(0, 10)}`;
  }
  const d = daysOf(time);
  if (d <= 0) return "";
  if (d <= 1) return "pd";
  if (d <= 7) return "pw";
  if (d <= 31) return "pm";
  return "py";
}

/**
 * Google's `tbs` bucket, used by Serper and every Google-shaped reseller.
 * Absolute windows use Google's own `cdr:1,cd_min:M/D/YYYY` form.
 */
export function serpGoogleTbs(time) {
  if (!time) return "";
  if (typeof time.after === "string" && time.after) {
    const [y, m, d] = time.after.split("-").map((n) => parseInt(n, 10));
    return `cdr:1,cd_min:${m}/${d}/${y}`;
  }
  const d = daysOf(time);
  if (d <= 0) return "";
  const bucket = approximateTimeRange(d);
  return { day: "qdr:d", week: "qdr:w", month: "qdr:m", year: "qdr:y" }[bucket] || "";
}

/** SearXNG: `time_range=day|week|month|year` (fixed buckets only). */
export function searxngTimeRange(time) {
  if (!time) return "";
  const d = daysOf(time);
  return d > 0 ? approximateTimeRange(d) : "";
}

/** Keenable: `published_after` takes `12h`/`7d`/`1mo`/`1y` or a plain date. */
export function keenablePublishedAfter(time) {
  if (!time) return "";
  if (typeof time.after === "string" && time.after) return time.after;
  const d = daysOf(time);
  if (d <= 0) return "";
  if (d <= 0.5) return "12h";
  if (d < 1) return `${Math.round(d * 24)}h`;
  if (d < 30) return `${Math.round(d)}d`;
  if (d < 365) return `${Math.round(d / 30)}mo`;
  return `${Math.round(d / 365)}y`;
}

/** Google CSE: `dateRestrict=d7|m3|y1`. */
export function googleDateRestrict(time) {
  if (!time) return "";
  const d = daysOf(time);
  if (d <= 0) return "";
  if (d <= 31) return `d${Math.max(1, Math.ceil(d))}`;
  if (d <= 365) return `m${Math.max(1, Math.ceil(d / 30))}`;
  return `y${Math.max(1, Math.ceil(d / 365))}`;
}

/** DuckDuckGo's HTML UI: `df=d|w|m|y` (no absolute windows). */
export function ddgDf(time) {
  if (!time) return "";
  const d = daysOf(time);
  if (d <= 0) return "";
  if (d <= 1) return "d";
  if (d <= 7) return "w";
  if (d <= 31) return "m";
  return "y";
}

/** Bocha: `noLimit|oneDay|oneWeek|oneMonth|oneYear`. */
export function bochaFreshness(time) {
  if (!time) return "noLimit";
  const d = daysOf(time);
  if (d <= 0) return "noLimit";
  if (d <= 1) return "oneDay";
  if (d <= 7) return "oneWeek";
  if (d <= 31) return "oneMonth";
  return "oneYear";
}

/**
 * Baidu: `gpc=stf=<from>,<to>|stftype=1`, bounds in unix **seconds**.
 * Baidu takes an exact window rather than a bucket, so no rounding is needed.
 * Same dialect SearXNG's baidu engine emits (searx/engines/baidu.py:113).
 */
export function baiduGpc(time) {
  if (!time) return "";
  const days = daysOf(time);
  if (!(days > 0)) return "";
  const to = Math.floor(Date.now() / 1000);
  const from = to - Math.round(days * 86400);
  return `stf=${from},${to}|stftype=1`;
}

/** 360 Search: `adv_t=d|w|m|y` (buckets only). */
export function so360AdvTime(time) {
  if (!time) return "";
  const d = daysOf(time);
  if (!(d > 0)) return "";
  return { day: "d", week: "w", month: "m", year: "y" }[approximateTimeRange(d)] || "";
}

/** Sogou web: `s_from=inttime_<bucket>` together with `tsn=1`. */
export function sogouTimeParams(time) {
  if (!time) return null;
  const d = daysOf(time);
  if (!(d > 0)) return null;
  return { s_from: `inttime_${approximateTimeRange(d)}`, tsn: "1" };
}

/**
 * Bing: `filters=ex1:"ez1"` (24h), `ex1:"ez2"` (7d), `ex1:"ez3"` (30d), or
 * `ex1:"ez5_<fromEpochDay>_<toEpochDay>"` for wider/absolute ranges.
 */
export function bingFilters(time) {
  if (!time) return "";
  const d = daysOf(time);
  if (!(d > 0)) return "";
  if (!time.after) {
    if (d <= 1) return 'ex1:"ez1"';
    if (d <= 7) return 'ex1:"ez2"';
    if (d <= 31) return 'ex1:"ez3"';
  }
  const todayDay = Math.floor(Date.parse(new Date().toISOString().slice(0, 10) + "T00:00:00Z") / 86400000);
  const startIso = startDateOf(time);
  const startMs = Date.parse(`${startIso}T00:00:00Z`);
  if (!Number.isFinite(startMs)) return 'ex1:"ez3"';
  const fromDay = Math.min(todayDay, Math.floor(startMs / 86400000));
  return `ex1:"ez5_${fromDay}_${todayDay}"`;
}

/** Engines that turn `ctx.time` into a provider parameter. Used for honest notes. */
export const TIME_AWARE_ENGINES = new Set([
  "baidu", "bing", "bocha", "brave", "ddg", "exa", "googlecse", "keenable",
  "searxng", "serper", "serpapi", "so360", "sogouweb", "tavily", "you",
  // zhihu takes a native `publish_time>=<unix>` filter; zhihusite does not, so
  // only the global variant is listed. yandex takes PERIOD_* buckets.
  "yandex", "zhihu",
]);
