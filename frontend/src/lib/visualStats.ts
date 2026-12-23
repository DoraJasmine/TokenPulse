import type { DailyRow, MetricMode, RangePreset, Totals, TrendBundle } from "../types.ts";
import type { ProviderQuota } from "./quota.ts";

export interface SparklineBundle {
  caption: string;
  labels: string[];
  tokens: number[];
  requests: number[];
  costCny: number[];
}

export interface ComparisonSummary {
  prefix: string;
  deltaText: string | null;
  detail: string | null;
  direction: "up" | "down" | "flat" | "empty";
}

type UsageValues = Pick<Totals, "totalTokens" | "costCny">;

export function rankUsageRows<T extends UsageValues>(
  rows: readonly T[],
  totals: UsageValues,
  metric: MetricMode,
) {
  const key = metric === "cost" ? "costCny" : "totalTokens";
  const sorted = [...rows].sort((a, b) => b[key] - a[key]);
  const peak = sorted[0]?.[key] ?? 0;
  return sorted.map((row) => ({
    row,
    share: totals[key] > 0 ? row[key] / totals[key] : 0,
    relativeToPeak: peak > 0 ? row[key] / peak : 0,
  }));
}

export interface PaceSummary {
  unitLabel: "每小时" | "每天";
  activeCount: number;
  totalCount: number;
  activeUnit: "小时" | "天";
  tokensPerActive: number | null;
  requestsPerActive: number | null;
  tokensPerRequest: number | null;
  costPerRequest: number | null;
}

/** Draw a rectangle with rounded top corners and square bottom corners. */
export function topRoundedBarPath(
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
): string {
  if (height <= 0 || width <= 0) return "";
  const r = Math.max(0, Math.min(radius, width / 2, height));
  if (r < 0.25) {
    return `M ${x.toFixed(2)} ${y.toFixed(2)} h ${width.toFixed(2)} v ${height.toFixed(2)} h ${(-width).toFixed(2)} Z`;
  }
  const right = x + width;
  const bottom = y + height;
  return [
    `M ${x.toFixed(2)} ${bottom.toFixed(2)}`,
    `V ${(y + r).toFixed(2)}`,
    `A ${r.toFixed(2)} ${r.toFixed(2)} 0 0 1 ${(x + r).toFixed(2)} ${y.toFixed(2)}`,
    `H ${(right - r).toFixed(2)}`,
    `A ${r.toFixed(2)} ${r.toFixed(2)} 0 0 1 ${right.toFixed(2)} ${(y + r).toFixed(2)}`,
    `V ${bottom.toFixed(2)}`,
    "Z",
  ].join(" ");
}

export function formatLocalYmd(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function parseLocalYmd(dateStr: string): Date | null {
  const parts = dateStr.split("-");
  if (parts.length !== 3) return null;
  const y = Number(parts[0]);
  const m = Number(parts[1]);
  const d = Number(parts[2]);
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return null;
  const dt = new Date(y, m - 1, d);
  return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d ? dt : null;
}

export function isWeekendYmd(dateStr: string): boolean {
  const dt = parseLocalYmd(dateStr);
  if (!dt) return false;
  const dow = dt.getDay();
  return dow === 0 || dow === 6;
}

export function formatShortCnDate(dateStr: string, todayStr?: string): string {
  if (todayStr && dateStr === todayStr) return "今天";
  const parts = dateStr.split("-");
  if (parts.length === 3) {
    return `${Number(parts[1])}月${Number(parts[2])}日`;
  }
  return dateStr;
}

function fillCalendarDays(rows: readonly DailyRow[], minDays: number, todayStr: string): DailyRow[] {
  const byDate = new Map<string, DailyRow>();
  for (const row of rows) {
    byDate.set(row.date, row);
  }
  const dates = Array.from(byDate.keys()).sort();
  if (dates.length === 0 && minDays <= 1) return [];

  const endStr = dates.length > 0 && dates[dates.length - 1]! > todayStr ? dates[dates.length - 1]! : todayStr;
  const endDate = parseLocalYmd(endStr);
  if (!endDate) return [...rows].sort((a, b) => a.date.localeCompare(b.date));

  let startDate: Date | null = dates.length > 0 ? parseLocalYmd(dates[0]!) : null;
  if (!startDate || minDays > 0) {
    const windowStart = new Date(endDate.getFullYear(), endDate.getMonth(), endDate.getDate() - Math.max(0, minDays - 1));
    if (!startDate || (minDays > 0 && windowStart < startDate)) {
      startDate = windowStart;
    }
  }
  const out: DailyRow[] = [];
  const cursor = new Date(startDate.getFullYear(), startDate.getMonth(), startDate.getDate());
  while (cursor <= endDate && out.length < 4000) {
    const key = formatLocalYmd(cursor);
    out.push(
      byDate.get(key) ?? {
        date: key,
        requests: 0,
        totalTokens: 0,
        credits: 0,
        inputOther: 0,
        output: 0,
        inputCacheRead: 0,
        inputCacheCreation: 0,
        costCny: 0,
        cost: 0,
        cacheSavedCny: 0,
      },
    );
    cursor.setDate(cursor.getDate() + 1);
  }
  return out;
}

function rollupToMaxBars(
  rows: readonly DailyRow[],
  todayStr: string,
  maxBars = 24,
): SparklineBundle {
  if (rows.length <= maxBars) {
    return {
      caption: `${rows.length} 天`,
      labels: rows.map((r) => formatShortCnDate(r.date, todayStr)),
      tokens: rows.map((r) => r.totalTokens),
      requests: rows.map((r) => r.requests),
      costCny: rows.map((r) => r.costCny),
    };
  }
  const weekSize = 7;
  const groupCount = Math.ceil(rows.length / weekSize);
  if (groupCount <= maxBars) {
    const labels: string[] = [];
    const tokens: number[] = [];
    const requests: number[] = [];
    const costCny: number[] = [];
    for (let i = 0; i < rows.length; i += weekSize) {
      const slice = rows.slice(i, i + weekSize);
      const first = slice[0]!.date;
      const last = slice[slice.length - 1]!.date;
      labels.push(`${formatShortCnDate(first, todayStr)}–${formatShortCnDate(last, todayStr)}`);
      tokens.push(slice.reduce((sum, r) => sum + r.totalTokens, 0));
      requests.push(slice.reduce((sum, r) => sum + r.requests, 0));
      costCny.push(slice.reduce((sum, r) => sum + r.costCny, 0));
    }
    return { caption: `${labels.length} 周`, labels, tokens, requests, costCny };
  }
  const byMonth = new Map<string, { tokens: number; requests: number; costCny: number }>();
  for (const r of rows) {
    const ym = r.date.slice(0, 7);
    const cur = byMonth.get(ym) ?? { tokens: 0, requests: 0, costCny: 0 };
    cur.tokens += r.totalTokens;
    cur.requests += r.requests;
    cur.costCny += r.costCny;
    byMonth.set(ym, cur);
  }
  const entries = Array.from(byMonth.entries()).sort(([a], [b]) => a.localeCompare(b));
  const recent = entries.slice(-maxBars);
  return {
    caption: `${recent.length} 个月`,
    labels: recent.map(([ym]) => ym),
    tokens: recent.map(([, v]) => v.tokens),
    requests: recent.map(([, v]) => v.requests),
    costCny: recent.map(([, v]) => v.costCny),
  };
}

export function buildKpiSparklines(params: {
  range: RangePreset;
  daily: readonly DailyRow[];
  recentDaily?: readonly DailyRow[];
  now?: Date;
}): SparklineBundle {
  const todayStr = formatLocalYmd(params.now ?? new Date());
  if (params.range === "today" || params.range === "24h") {
    const src =
      params.range === "today" && params.recentDaily?.length
        ? params.recentDaily
        : fillCalendarDays(params.daily, params.range === "today" ? 7 : 2, todayStr);
    return {
      caption: "",
      labels: src.map((r) => formatShortCnDate(r.date, todayStr)),
      tokens: src.map((r) => r.totalTokens),
      requests: src.map((r) => r.requests),
      costCny: src.map((r) => r.costCny),
    };
  }
  if (params.daily.length === 0) {
    return { caption: "", labels: [], tokens: [], requests: [], costCny: [] };
  }
  if (params.range === "7d" || params.range === "14d" || params.range === "30d") {
    const days = { "7d": 7, "14d": 14, "30d": 30 }[params.range];
    const rows = fillCalendarDays(params.daily, days, todayStr).slice(-days);
    return rollupToMaxBars(rows, todayStr, days);
  }
  const sorted = [...params.daily].sort((a, b) => a.date.localeCompare(b.date));
  return rollupToMaxBars(sorted, todayStr, 28);
}

export function computeComparison(params: {
  current: number;
  previous: number | undefined;
  range: RangePreset;
  compareMode?: string;
  compareUntil?: string;
}): ComparisonSummary | null {
  if (params.range === "all" || params.previous == null) return null;
  const sameTime = params.compareMode === "sameTime";
  const prefix = sameTime
    ? "较昨日此刻"
    : params.range === "today"
      ? "比昨天"
      : params.range === "24h"
        ? "比前 24 小时"
        : params.range === "7d"
          ? "比前 7 天"
          : params.range === "14d"
            ? "比前 14 天"
            : params.range === "30d"
              ? "比前 30 天"
              : "比上一周期";
  const detail =
    sameTime && params.compareUntil
      ? `昨天 00:00 ~ ${params.compareUntil}`
      : sameTime
        ? "昨天同一时刻累计"
        : "上一等长周期合计";
  if (params.previous <= 0) {
    return {
      prefix: sameTime ? "昨天同时段无用量" : "上一周期无用量",
      deltaText: null,
      detail,
      direction: "empty",
    };
  }
  const pct = ((params.current - params.previous) / params.previous) * 100;
  if (!Number.isFinite(pct)) return null;
  const rounded = Number(pct.toFixed(1));
  const sign = rounded > 0 ? "+" : "";
  return {
    prefix,
    deltaText: `${sign}${rounded.toFixed(1)}%`,
    detail,
    direction: rounded > 0 ? "up" : rounded < 0 ? "down" : "flat",
  };
}

export function computeCardPaceMetrics(params: {
  range: RangePreset;
  totals: Totals;
  daily: readonly DailyRow[];
  trend?: TrendBundle;
  now?: Date;
}): PaceSummary {
  const { range, totals, daily, trend } = params;
  if (range === "today" && trend && trend.granularity === "1h") {
    const fallbackCount = trend.labels.length > 0 ? trend.labels.length : (params.now ?? new Date()).getHours() + 1;
    const totalCount = Math.max(1, Math.min(24, trend.begunHours ?? fallbackCount));
    let activeCount = 0;
    for (let i = 0; i < totalCount; i++) {
      const sum = trend.byTool.reduce((acc, s) => acc + (s.values[i] ?? 0), 0);
      if (sum > 0) activeCount++;
    }
    return {
      unitLabel: "每小时",
      activeCount,
      totalCount,
      activeUnit: "小时",
      tokensPerActive: activeCount > 0 ? totals.totalTokens / activeCount : null,
      requestsPerActive: activeCount > 0 ? totals.requests / activeCount : null,
      tokensPerRequest: totals.requests > 0 ? totals.totalTokens / totals.requests : null,
      costPerRequest: totals.requests > 0 ? totals.costCny / totals.requests : null,
    };
  }

  const presetDays =
    range === "today" || range === "24h"
      ? 1
      : range === "7d"
        ? 7
        : range === "14d"
          ? 14
          : range === "30d"
            ? 30
            : Math.max(1, daily.length);
  const activeCount = daily.filter((d) => d.totalTokens > 0 || d.requests > 0).length;
  const totalCount = Math.max(presetDays, activeCount, 1);
  return {
    unitLabel: "每天",
    activeCount,
    totalCount,
    activeUnit: "天",
    tokensPerActive: activeCount > 0 ? totals.totalTokens / activeCount : null,
    requestsPerActive: activeCount > 0 ? totals.requests / activeCount : null,
    tokensPerRequest: totals.requests > 0 ? totals.totalTokens / totals.requests : null,
    costPerRequest: totals.requests > 0 ? totals.costCny / totals.requests : null,
  };
}

export interface WeekendSpan {
  fromIdx: number;
  toIdx: number;
}

export function computeWeekendSpans(rawDates?: readonly string[]): WeekendSpan[] {
  if (!rawDates || rawDates.length === 0) return [];
  const spans: WeekendSpan[] = [];
  let start: number | null = null;
  for (let i = 0; i < rawDates.length; i++) {
    if (isWeekendYmd(rawDates[i]!)) {
      if (start === null) start = i;
    } else if (start !== null) {
      spans.push({ fromIdx: start, toIdx: i - 1 });
      start = null;
    }
  }
  if (start !== null) {
    spans.push({ fromIdx: start, toIdx: rawDates.length - 1 });
  }
  return spans;
}

export function niceChartScale(maxVal: number): { top: number; ticks: number[] } {
  if (!(maxVal > 0)) return { top: 1, ticks: [0, 1] };
  const rawStep = maxVal / 4;
  const mag = 10 ** Math.floor(Math.log10(rawStep));
  const norm = rawStep / mag;
  const step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10) * mag;
  const ticks: number[] = [];
  for (let v = 0; v <= maxVal + step * 0.001; v += step) {
    ticks.push(v);
  }
  if (ticks[ticks.length - 1]! < maxVal) {
    ticks.push(ticks[ticks.length - 1]! + step);
  }
  return { top: ticks[ticks.length - 1] || maxVal, ticks };
}

export interface TrendFooterStats {
  peakIndex: number;
  peakLabel: string;
  peakValue: number;
  activeBuckets: number;
  totalBuckets: number;
  slotUnit: "小时" | "天" | "时段";
  perLabel: "每小时" | "每天" | "均值";
  averagePerActive: number;
  dailyAverageLine: number | null;
  aboveBaselineCount: number | null;
  hasWeekends: boolean;
}

export function computeTrendFooterStats(params: {
  columnTotals: readonly number[];
  labels: readonly string[];
  rawDates?: readonly string[];
  granularity?: "1h" | "2h" | "3h" | "1d";
  begunHours?: number;
  hourBaseline?: readonly number[];
  todayStr?: string;
}): TrendFooterStats {
  const { columnTotals, labels, rawDates, granularity = "1d", begunHours, hourBaseline } = params;
  const n = columnTotals.length;
  const todayStr = params.todayStr ?? formatLocalYmd(new Date());
  const effectiveSlots =
    begunHours != null ? Math.max(1, Math.min(n, begunHours)) : Math.max(0, n);

  let peakIndex = 0;
  let peakValue = 0;
  let sum = 0;
  let activeBuckets = 0;
  for (let i = 0; i < effectiveSlots; i++) {
    const v = columnTotals[i] ?? 0;
    sum += v;
    if (v > 0) activeBuckets++;
    if (v > peakValue) {
      peakValue = v;
      peakIndex = i;
    }
  }

  let peakLabel = labels[peakIndex] ?? "";
  if (granularity === "1h" && !peakLabel.includes("-")) {
    const hrMatch = /^(\d{2}):00$/.exec(peakLabel);
    if (hrMatch) peakLabel = `${Number(hrMatch[1])}时`;
  } else if (granularity === "1d" && rawDates?.[peakIndex]) {
    peakLabel = formatShortCnDate(rawDates[peakIndex]!, todayStr);
  }

  const slotUnit: "小时" | "天" | "时段" =
    granularity === "1d" ? "天" : granularity === "1h" ? "小时" : "时段";
  const perLabel: "每小时" | "每天" | "均值" =
    granularity === "1d" ? "每天" : granularity === "1h" ? "每小时" : "均值";

  const averagePerActive = activeBuckets > 0 ? sum / activeBuckets : 0;
  const dailyAverageLine =
    granularity === "1d" && effectiveSlots > 1 && sum > 0 ? sum / effectiveSlots : null;

  let aboveBaselineCount: number | null = null;
  if (hourBaseline && hourBaseline.length >= effectiveSlots) {
    let count = 0;
    for (let i = 0; i < effectiveSlots; i++) {
      const base = hourBaseline[i] ?? 0;
      const val = columnTotals[i] ?? 0;
      if (val > 0 && base > 0 && val > base) count++;
    }
    aboveBaselineCount = count;
  }

  const hasWeekends =
    granularity === "1d" && Boolean(rawDates?.some((d) => isWeekendYmd(d)));

  return {
    peakIndex,
    peakLabel,
    peakValue,
    activeBuckets,
    totalBuckets: effectiveSlots,
    slotUnit,
    perLabel,
    averagePerActive,
    dailyAverageLine,
    aboveBaselineCount,
    hasWeekends,
  };
}

export interface ResetAheadItem {
  id: string;
  cardId: string;
  tool: string;
  toolLabel: string;
  windowKind: string;
  windowLabel: string;
  deviceLabel: string | null;
  showDevice: boolean;
  accountKey: string;
  sharedDevices: string[];
  resetAtMs: number;
  resetsAtIso: string;
  usedPercent: number;
  remainingPercent: number;
  level: "ok" | "warn" | "bad";
}

const SEVEN_DAYS_MS = 7 * 86_400_000;

function resolveWindowTitle(kind: string, label?: string): string {
  if (label === "5-hour" || (!label && kind === "session")) return "5 小时";
  if (label === "Weekly" || (!label && kind === "weekly")) return "每周";
  if (label === "Monthly" || (!label && kind === "monthly")) return "每月";
  if (label === "Monthly code" || kind === "bucket:month-code" || kind === "bucket:month_code") {
    return "月度 · Code";
  }
  return label || kind;
}

export function formatCompactCountdown(targetMs: number, nowMs: number): string {
  const diffMs = targetMs - nowMs;
  if (!(diffMs > 0)) return "即将重置";
  const totalMins = Math.max(1, Math.ceil(diffMs / 60_000));
  if (totalMins < 60) return `${totalMins} 分钟`;
  const totalHours = Math.floor(totalMins / 60);
  const remMins = totalMins % 60;
  if (totalHours < 48) {
    return remMins > 0 ? `${totalHours} 小时 ${remMins} 分` : `${totalHours} 小时`;
  }
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours > 0 ? `${days} 天 ${remHours} 小时` : `${days} 天`;
}

export function collectResetsAhead(
  entries: readonly { provider: ProviderQuota; sharedDevices: readonly string[] }[],
  nowMs: number,
  limit = Number.POSITIVE_INFINITY,
): ResetAheadItem[] {
  const raw: Omit<ResetAheadItem, "showDevice">[] = [];
  const signatureCounts = new Map<string, number>();

  for (const { provider, sharedDevices } of entries) {
    if (
      !provider.available ||
      provider.windows.length === 0 ||
      provider.accountState === "switched" ||
      provider.accountState === "signed-out" ||
      provider.accountState === "cached"
    ) {
      continue;
    }
    const cardId = `${provider.device || "local"}::${provider.accountKey}`;
    const deviceLabel =
      provider.deviceLabel || (provider.device === "local" || !provider.device ? "本机" : provider.device);

    for (const win of provider.windows) {
      // A one-time balance runs out rather than resetting, so it is not listed here.
      const kind = win.kind.toLowerCase();
      if (
        kind === "one_time" ||
        kind.startsWith("one_time:") ||
        kind === "bucket:month-code" ||
        kind === "bucket:month_code"
      ) {
        continue;
      }
      if (!win.resetsAt) continue;
      const resetAtMs = Date.parse(win.resetsAt);
      if (!Number.isFinite(resetAtMs) || resetAtMs <= nowMs || resetAtMs > nowMs + SEVEN_DAYS_MS) {
        continue;
      }
      const windowLabel = resolveWindowTitle(win.kind, win.label);
      const sig = `${provider.tool}::${windowLabel}`;
      signatureCounts.set(sig, (signatureCounts.get(sig) ?? 0) + 1);

      const usedPercent = Math.max(0, Math.min(100, win.usedPercent));
      const remainingPercent = Math.max(0, 100 - usedPercent);
      const level: "ok" | "warn" | "bad" =
        usedPercent >= 90 ? "bad" : usedPercent >= 70 ? "warn" : "ok";

      raw.push({
        id: `${cardId}::${win.kind}::${win.label}::${resetAtMs}`,
        cardId,
        tool: provider.tool,
        toolLabel: provider.label,
        windowKind: win.kind,
        windowLabel,
        deviceLabel,
        accountKey: provider.accountKey,
        sharedDevices: [...sharedDevices],
        resetAtMs,
        resetsAtIso: win.resetsAt,
        usedPercent,
        remainingPercent,
        level,
      });
    }
  }

  raw.sort((a, b) => a.resetAtMs - b.resetAtMs || b.usedPercent - a.usedPercent);
  const sliced = Number.isFinite(limit) ? raw.slice(0, limit) : raw;
  return sliced.map((item) => ({
    ...item,
    showDevice: (signatureCounts.get(`${item.tool}::${item.windowLabel}`) ?? 0) > 1,
  }));
}
