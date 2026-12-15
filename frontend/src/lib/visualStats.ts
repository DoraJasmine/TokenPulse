import type { DailyRow, RangePreset, Totals, TrendBundle } from "../types.ts";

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
  if (params.range === "today") {
    const src =
      params.recentDaily && params.recentDaily.length > 0
        ? params.recentDaily
        : fillCalendarDays(params.daily, 7, todayStr);
    return {
      caption: `${src.length} 天`,
      labels: src.map((r) => formatShortCnDate(r.date, todayStr)),
      tokens: src.map((r) => r.totalTokens),
      requests: src.map((r) => r.requests),
      costCny: src.map((r) => r.costCny),
    };
  }
  const presetDays =
    params.range === "7d"
      ? 7
      : params.range === "14d"
        ? 14
        : params.range === "30d"
          ? 30
          : params.range === "24h"
            ? 2
            : 0;
  const sorted =
    presetDays > 0
      ? fillCalendarDays(params.daily, presetDays, todayStr)
      : [...params.daily].sort((a, b) => a.date.localeCompare(b.date));
  if (sorted.length === 0) {
    return { caption: "—", labels: [], tokens: [], requests: [], costCny: [] };
  }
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
    ? "比昨天同一时间"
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
  const abs = Math.abs(pct);
  const rounded = abs >= 10 || abs === 0 ? Math.round(pct) : Number(pct.toFixed(1));
  const sign = rounded > 0 ? "+" : "";
  return {
    prefix,
    deltaText: `${sign}${rounded}%`,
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
    const nowHour = (params.now ?? new Date()).getHours() + 1;
    const totalCount = Math.max(1, Math.min(24, trend.begunHours ?? nowHour));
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
