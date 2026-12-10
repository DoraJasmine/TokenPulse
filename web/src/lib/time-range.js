/** Shared range presets for 总览 + 洞察 (calendar days except rolling 24h). */

export const RANGE_PRESETS = [
  { value: "today", labelKey: "rangeToday" },
  { value: "24h", labelKey: "range24h" },
  { value: "7d", labelKey: "range7d" },
  { value: "14d", labelKey: "range14d" },
  { value: "30d", labelKey: "range30d" },
  { value: "all", labelKey: "rangeAll" },
];

/** 热力 / 每日趋势最多展示的本地日历日数（「全部」也封顶；KPI/三表不受此限）。 */
export const CHART_MAX_DAYS = 90;

/** 自定义区间的按小时分桶上限（与服务端 hourlyWindow 保持一致）。 */
export const HOURLY_WINDOW_MS = 48 * 3600_000;

const DAY_MS = 86400_000;
const VALID = new Set([...RANGE_PRESETS.map((r) => r.value), "custom"]);

/** Migrate legacy prefs (`90d` → `all`). */
export function normalizeRange(value, fallback = "7d") {
  if (value === "90d") return "all";
  if (VALID.has(value)) return value;
  return fallback;
}

/** 预设（不含 custom）：首页等不支持自定义区间的地方使用。 */
export function presetRangeOr(range, fallback = "7d") {
  return range === "custom" ? fallback : range;
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

/** Format an epoch timestamp as YYYY/MM/DD. Returns "" when missing. */
export function fmtCustomDate(ms) {
  if (!ms) return "";
  const d = new Date(ms);
  return `${d.getFullYear()}/${pad2(d.getMonth() + 1)}/${pad2(d.getDate())}`;
}

/**
 * Compact range label like "11/23 00:00 – 11/29 15:51" for the filter trigger.
 * `toMs` is an exclusive upper bound, so the shown end is `toMs - 1`.
 */
export function fmtCustomRangeLabel(fromMs, toMs, { liveEnd = false, nowLabel = "" } = {}) {
  if (!fromMs) return "";
  const fmt = (ms, inclusiveEnd = false) => {
    const dt = new Date(inclusiveEnd ? Math.max(0, ms - 1) : ms);
    return `${pad2(dt.getMonth() + 1)}/${pad2(dt.getDate())} ${pad2(dt.getHours())}:${pad2(dt.getMinutes())}`;
  };
  const left = fmt(fromMs, false);
  const right = liveEnd ? nowLabel || fmt(Date.now(), false) : toMs ? fmt(toMs, true) : "";
  return right ? `${left} – ${right}` : left;
}

/**
 * Inclusive local-day heat/trend window length for a top-bar range.
 * today/24h still show a 7-day calendar strip so the GitHub grid is usable.
 * `all` → CHART_MAX_DAYS（图封顶；合计/明细仍走全历史）。
 * `custom` → 区间覆盖的本地日历日数（封顶 CHART_MAX_DAYS）。
 */
export function chartDaysForRange(range, customRange = null) {
  if (range === "7d") return 7;
  if (range === "14d") return 14;
  if (range === "30d") return 30;
  if (range === "all") return CHART_MAX_DAYS;
  if (range === "custom" && customRange?.from) {
    const end = customRange.liveEnd ? Date.now() : customRange.to || Date.now();
    const startDay = new Date(customRange.from);
    startDay.setHours(0, 0, 0, 0);
    const endDay = new Date(Math.max(customRange.from, end - 1));
    endDay.setHours(0, 0, 0, 0);
    const span = Math.round((endDay.getTime() - startDay.getTime()) / DAY_MS) + 1;
    return Math.max(1, Math.min(CHART_MAX_DAYS, span));
  }
  return 7;
}

/** Keep the last `maxDays` points of a { dates, series[], totals? } chart bundle. */
export function sliceChartBundle(bundle, maxDays = CHART_MAX_DAYS) {
  if (!bundle?.dates?.length || !(maxDays > 0) || bundle.dates.length <= maxDays) return bundle;
  const start = bundle.dates.length - maxDays;
  return {
    ...bundle,
    dates: bundle.dates.slice(start),
    totals: Array.isArray(bundle.totals) ? bundle.totals.slice(start) : bundle.totals,
    series: (bundle.series || []).map((s) => ({
      ...s,
      values: Array.isArray(s.values) ? s.values.slice(start) : s.values,
      valuesCost: Array.isArray(s.valuesCost) ? s.valuesCost.slice(start) : s.valuesCost,
    })),
  };
}

/** Keep daily rows within the last `maxDays` calendar days (by date string). */
export function sliceDailyRows(daily, maxDays = CHART_MAX_DAYS, nowMs = Date.now()) {
  if (!Array.isArray(daily) || !daily.length || !(maxDays > 0)) return daily || [];
  const end = new Date(nowMs);
  end.setHours(0, 0, 0, 0);
  const start = new Date(end);
  start.setDate(start.getDate() - (maxDays - 1));
  const startKey = `${start.getFullYear()}-${pad2(start.getMonth() + 1)}-${pad2(start.getDate())}`;
  return daily.filter((row) => row && row.date >= startKey);
}

/**
 * [from, to) epoch ms for records/query requests.
 * Optional dayFilter (YYYY-MM-DD) intersects; `customRange` = { from, to, liveEnd } for range "custom".
 */
export function rangeBounds(range, nowMs = Date.now(), dayFilter = null, customRange = null) {
  let end = nowMs + 1;
  let from = 0;
  if (range === "custom" && customRange?.from != null) {
    from = Math.max(0, Number(customRange.from) || 0);
    end = customRange.liveEnd ? nowMs + 1 : Math.max(from + 1, Number(customRange.to) || nowMs + 1);
  } else if (range === "today") {
    const d = new Date(nowMs);
    d.setHours(0, 0, 0, 0);
    from = d.getTime();
  } else if (range === "24h") {
    from = nowMs - 24 * 3600_000;
  } else if (range === "7d" || range === "14d" || range === "30d") {
    const days = range === "7d" ? 7 : range === "14d" ? 14 : 30;
    const d = new Date(nowMs);
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() - (days - 1));
    from = d.getTime();
  }

  if (dayFilter && /^\d{4}-\d{2}-\d{2}$/.test(dayFilter)) {
    const [y, m, day] = dayFilter.split("-").map(Number);
    const dayStart = new Date(y, m - 1, day, 0, 0, 0, 0).getTime();
    // Next local midnight, not dayStart + 24h: on DST boundaries the local day
    // is 23 or 25 hours long and a fixed DAY_MS offset lands an hour off.
    const dayEnd = new Date(y, m - 1, day + 1, 0, 0, 0, 0).getTime();
    return {
      from: Math.max(from, dayStart),
      to: Math.min(end, dayEnd),
    };
  }
  return { from, to: end };
}
