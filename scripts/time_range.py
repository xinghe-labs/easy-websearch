"""Time-range parsing and the per-provider dialects it feeds.

`--since` accepts what a person or an agent actually types — `day`, `week`,
`month`, `year`, `12h`, `3d`, `2mo`, `1y`, or an absolute `2026-07-01` — and
normalises it to `{"days": n}` or `{"after": "YYYY-MM-DD"}`. Each engine then
converts that one object into its own vocabulary, because no two providers
agree: Brave takes `pd|pw|pm|py` or a `YYYY-MM-DDtoYYYY-MM-DD` span,
Google-shaped resellers take `tbs=qdr:…`, Google CSE takes `dateRestrict=d7`,
SearXNG takes `time_range=week`, Keenable takes `published_after=7d`, Tavily
only takes a fixed bucket.

Zero dependencies, mirrors scripts/time-range.mjs.
"""

import math
import re
import time as _time
from datetime import date

TIME_RANGES = ("day", "week", "month", "year")
DAYS_BY_RANGE = {"day": 1, "week": 7, "month": 30, "year": 365}

_UNIT_DAYS = {"h": 1 / 24, "d": 1, "w": 7, "m": 30, "y": 365}
_RELATIVE_RE = re.compile(
    r"^(\d+(?:\.\d+)?)\s*(h|hour|hours|d|day|days|w|week|weeks|mo|month|months|y|year|years)$"
)
_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_DATE_PARTS = re.compile(r"^(\d{4})-(\d{2})-(\d{2})$")


def _parse_calendar_date(value):
    if not isinstance(value, str) or not _DATE_RE.fullmatch(value):
        return None
    try:
        return date.fromisoformat(value)
    except ValueError:
        return None


def is_calendar_date(value):
    return _parse_calendar_date(value) is not None


def _num(value):
    """Coerce to float, 0 for anything unparseable (windows arrive from JSON)."""
    try:
        return float(value)
    except (TypeError, ValueError):
        return 0.0


def _tidy(days):
    """Keep integral windows as ints without changing fractional windows."""
    whole = int(days)
    return whole if whole == days else days


def _round_window(value):
    """Match Math.round at half values when converting to provider units."""
    whole = math.floor(value)
    return whole + int(value - whole >= 0.5)


def parse_time_range(value):
    """Parse a user-supplied window.

    Returns ``{"days": n}`` for a relative window, ``{"after": "YYYY-MM-DD"}``
    for an absolute one, or ``None`` when the input is absent or invalid.
    CLI callers distinguish an omitted flag from an invalid value.
    """
    if value is None:
        return None
    if isinstance(value, dict):
        after = value.get("after")
        if is_calendar_date(after):
            return {"after": after}
        days = value.get("days")
        if isinstance(days, (int, float)) and not isinstance(days, bool) and 0 < days < math.inf:
            return {"days": _tidy(days)}
        return None
    s = str(value).strip().lower()
    if not s:
        return None
    if s in TIME_RANGES:
        return {"days": DAYS_BY_RANGE[s]}
    if is_calendar_date(s):
        return {"after": s}
    m = _RELATIVE_RE.match(s)
    if not m:
        return None
    days = _num(m.group(1)) * _UNIT_DAYS.get(m.group(2)[0], 0)
    return {"days": _tidy(days)} if 0 < days < math.inf else None


def iso_days_ago(days):
    """Today's date shifted back by ``days``, as ``YYYY-MM-DD`` (UTC)."""
    return _time.strftime("%Y-%m-%d", _time.gmtime(_time.time() - days * 86400))


def start_date_of(window):
    """Start of the window as ``YYYY-MM-DD`` (``""`` when there is no window)."""
    if not window:
        return ""
    after = window.get("after")
    if isinstance(after, str) and after:
        return after
    return iso_days_ago(max(1, _round_window(_num(window.get("days")))))


def days_since(after):
    """Whole calendar days from ``after`` to today (UTC), clamped to >= 1.

    Compares date to date, not instant to date: measuring from ``time.time()``
    made the answer depend on the hour, so ``--since 2d`` came out as 2 days
    before noon UTC and 3 after it — and those two pick different provider
    buckets for the same query.
    """
    then = _parse_calendar_date(after)
    if then is None:
        return 1
    today = date(*_time.gmtime()[:3])
    return max(1, (today - then).days)


def days_of(window):
    """Window length in days, whichever shape it arrived in."""
    if not window:
        return 0
    after = window.get("after")
    if isinstance(after, str) and after:
        return days_since(after)
    return _num(window.get("days"))


def approximate_time_range(days):
    """Collapse an arbitrary window onto the four buckets fixed-range APIs accept."""
    d = _num(days)
    if d <= 2:
        return "day"
    if d <= 14:
        return "week"
    if d <= 90:
        return "month"
    return "year"


def brave_freshness(window):
    """Brave: ``pd|pw|pm|py``, or an explicit ``YYYY-MM-DDtoYYYY-MM-DD`` span."""
    if not window:
        return ""
    after = window.get("after")
    if isinstance(after, str) and after:
        return f"{after}to{_time.strftime('%Y-%m-%d', _time.gmtime())}"
    d = days_of(window)
    if d <= 0:
        return ""
    if d <= 1:
        return "pd"
    if d <= 7:
        return "pw"
    if d <= 31:
        return "pm"
    return "py"


def serp_google_tbs(window):
    """Google's ``tbs`` bucket, used by Serper and Google-shaped resellers."""
    if not window:
        return ""
    after = window.get("after")
    m = _DATE_PARTS.match(after) if isinstance(after, str) else None
    if m:
        # String arithmetic only: the regex already proved the shape, and
        # Google wants M/D/YYYY without leading zeros — lstrip gives exactly
        # what the Node twin's parseInt produces.
        year, month, day = m.group(1), m.group(2).lstrip("0") or "0", m.group(3).lstrip("0") or "0"
        return f"cdr:1,cd_min:{month}/{day}/{year}"
    d = days_of(window)
    if d <= 0:
        return ""
    return {"day": "qdr:d", "week": "qdr:w", "month": "qdr:m",
            "year": "qdr:y"}.get(approximate_time_range(d), "")


def searxng_time_range(window):
    """SearXNG: ``time_range=day|week|month|year`` (fixed buckets only)."""
    if not window:
        return ""
    d = days_of(window)
    return approximate_time_range(d) if d > 0 else ""


def keenable_published_after(window):
    """Keenable: ``published_after`` takes ``12h``/``7d``/``1mo``/``1y`` or a date."""
    if not window:
        return ""
    after = window.get("after")
    if isinstance(after, str) and after:
        return after
    d = days_of(window)
    if d <= 0:
        return ""
    if d <= 0.5:
        return "12h"
    if d < 1:
        return f"{_round_window(d * 24)}h"
    if d < 30:
        return f"{_round_window(d)}d"
    if d < 365:
        return f"{_round_window(d / 30)}mo"
    return f"{_round_window(d / 365)}y"


def google_date_restrict(window):
    """Google CSE: ``dateRestrict=d7|m3|y1``."""
    if not window:
        return ""
    d = days_of(window)
    if d <= 0:
        return ""
    if d <= 31:
        return f"d{max(1, math.ceil(d))}"
    if d <= 365:
        return f"m{max(1, math.ceil(d / 30))}"
    return f"y{max(1, math.ceil(d / 365))}"


def ddg_df(window):
    """DuckDuckGo's HTML UI: ``df=d|w|m|y`` (no absolute windows)."""
    if not window:
        return ""
    d = days_of(window)
    if d <= 0:
        return ""
    if d <= 1:
        return "d"
    if d <= 7:
        return "w"
    if d <= 31:
        return "m"
    return "y"


def bocha_freshness(window):
    """Bocha: ``noLimit|oneDay|oneWeek|oneMonth|oneYear``."""
    if not window:
        return "noLimit"
    d = days_of(window)
    if d <= 0:
        return "noLimit"
    if d <= 1:
        return "oneDay"
    if d <= 7:
        return "oneWeek"
    if d <= 31:
        return "oneMonth"
    return "oneYear"


def baidu_gpc(window):
    """Baidu: ``gpc=stf=<from>,<to>|stftype=1``, bounds in unix **seconds**.

    Baidu takes an exact window rather than a bucket, so nothing is rounded.
    Same dialect SearXNG's baidu engine emits (searx/engines/baidu.py:113).
    """
    if not window:
        return ""
    days = days_of(window)
    if not days > 0:
        return ""
    to = int(_time.time())
    frm = to - _round_window(days * 86400)
    return f"stf={frm},{to}|stftype=1"


def so360_adv_time(window):
    """360 Search: ``adv_t=d|w|m|y`` (buckets only)."""
    if not window:
        return ""
    d = days_of(window)
    if not d > 0:
        return ""
    return {"day": "d", "week": "w", "month": "m", "year": "y"}.get(approximate_time_range(d), "")


def sogou_time_params(window):
    """Sogou web: ``s_from=inttime_<bucket>`` together with ``tsn=1``."""
    if not window:
        return None
    d = days_of(window)
    if not d > 0:
        return None
    return {"s_from": f"inttime_{approximate_time_range(d)}", "tsn": "1"}


def bing_filters(window):
    """Bing: ``ex1:"ez1"`` (24h), ``ex1:"ez2"`` (7d), ``ex1:"ez3"`` (30d), or
    ``ex1:"ez5_<fromEpochDay>_<toEpochDay>"`` for wider/absolute ranges."""
    if not window:
        return ""
    d = days_of(window)
    if not d > 0:
        return ""
    if not window.get("after"):
        if d <= 1:
            return 'ex1:"ez1"'
        if d <= 7:
            return 'ex1:"ez2"'
        if d <= 31:
            return 'ex1:"ez3"'
    import calendar
    today_day = int(_time.time()) // 86400
    start_iso = start_date_of(window)
    m = _DATE_PARTS.match(start_iso)
    if not m:
        return 'ex1:"ez3"'
    start_sec = calendar.timegm((int(m.group(1)), int(m.group(2)), int(m.group(3)), 0, 0, 0, 0, 0, 0))
    from_day = min(today_day, start_sec // 86400)
    return f'ex1:"ez5_{from_day}_{today_day}"'


# Engines that turn the ctx window into a provider parameter. Used for honest
# notes about the ones that cannot.
TIME_AWARE_ENGINES = frozenset({
    "baidu", "bing", "bocha", "brave", "ddg", "exa", "googlecse", "keenable",
    "searxng", "serper", "serpapi", "so360", "sogouweb", "tavily", "you",
    # zhihu takes a native `publish_time>=<unix>` filter; zhihusite does not, so
    # only the global variant is listed. yandex takes PERIOD_* buckets.
    "yandex", "zhihu",
})
