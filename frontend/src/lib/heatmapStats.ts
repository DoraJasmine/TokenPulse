export type HeatLevel = 0 | 1 | 2 | 3 | 4;

export interface HeatDailyInput {
  date: string;
  totalTokens: number;
  requests: number;
  costCny: number;
  unpricedRequests?: number;
  inputOther?: number;
  inputCacheRead?: number;
  inputCacheCreation?: number;
  cacheHitRate?: number;
}

export interface HeatDayData {
  date: string;
  dow: number; // 0 = Monday .. 6 = Sunday
  totalTokens: number;
  requests: number;
  costCny: number;
  unpricedRequests?: number;
  cacheHitRate: number;
  level: HeatLevel;
}

export type HeatGridCell =
  | { kind: "void"; col: number; row: number }
  | { kind: "future"; col: number; row: number; date: string }
  | { kind: "day"; col: number; row: number; data: HeatDayData };

export interface HeatMonthLabel {
  col: number;
  label: string;
}

export interface HeatSummary {
  activeDays: number;
  streakDays: number;
  avgActiveTokens: number;
}

export interface HeatGridModel {
  cols: number;
  days: number;
  startDate: string;
  endDate: string;
  todayDate: string;
  cells: HeatGridCell[];
  daysList: HeatDayData[];
  monthLabels: HeatMonthLabel[];
  summary: HeatSummary;
}

export function formatLocalDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function mondayBasedDow(d: Date): number {
  return (d.getDay() + 6) % 7;
}

export function addLocalDays(d: Date, offset: number): Date {
  const next = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  next.setDate(next.getDate() + offset);
  return next;
}

function resolveCacheHitRate(row: HeatDailyInput | undefined): number {
  if (!row) return 0;
  if (typeof row.cacheHitRate === "number" && Number.isFinite(row.cacheHitRate)) {
    return row.cacheHitRate;
  }
  const input =
    (row.inputOther ?? 0) + (row.inputCacheRead ?? 0) + (row.inputCacheCreation ?? 0);
  return input > 0 ? (row.inputCacheRead ?? 0) / input : 0;
}

export function currentStreak(daysList: readonly Pick<HeatDayData, "totalTokens">[]): number {
  let streak = 0;
  for (let i = daysList.length - 1; i >= 0; i--) {
    if ((daysList[i]?.totalTokens ?? 0) > 0) {
      streak++;
    } else {
      break;
    }
  }
  return streak;
}

export function computeHeatSummary(
  daysList: readonly Pick<HeatDayData, "totalTokens">[],
): HeatSummary {
  let activeDays = 0;
  let totalActiveTokens = 0;
  for (const item of daysList) {
    if (item.totalTokens > 0) {
      activeDays++;
      totalActiveTokens += item.totalTokens;
    }
  }
  return {
    activeDays,
    streakDays: currentStreak(daysList),
    avgActiveTokens: activeDays > 0 ? totalActiveTokens / activeDays : 0,
  };
}

export type HeatRangePreset = "today" | "24h" | "7d" | "14d" | "30d" | "all" | "custom";

export interface HeatHighlightInput {
  range: HeatRangePreset;
  /** Custom range start (epoch ms), only used when `range === "custom"`. */
  customFrom?: number | null;
  /** Custom range end (epoch ms, exclusive), only used when `range === "custom"`. */
  customTo?: number | null;
  liveEnd?: boolean;
  /** A single drilled-down day (YYYY-MM-DD) always wins over the range preset. */
  selectedDate?: string | null;
}

export interface HeatHighlight {
  kind: "selected" | "range";
  /** Inclusive local date bounds (YYYY-MM-DD). `null` when nothing intersects the window. */
  from: string | null;
  to: string | null;
  /** Number of highlighted days inside the heatmap window. */
  dayCount: number;
  /** Full caption shown under the heatmap title. */
  subtitle: string;
}

const PRESET_DAYS_BACK: Partial<Record<HeatRangePreset, number>> = {
  today: 0,
  "7d": 6,
  "14d": 13,
  "30d": 29,
};

const PRESET_SCOPE_LABEL: Partial<Record<HeatRangePreset, string>> = {
  today: "今天",
  "24h": "近 24 小时",
  "7d": "近 7 天",
  "14d": "近 14 天",
  "30d": "近 30 天",
};

function daysBetween(fromDate: string, toDate: string): number {
  const [fy, fm, fd] = fromDate.split("-").map(Number);
  const [ty, tm, td] = toDate.split("-").map(Number);
  const a = new Date(fy ?? 0, (fm ?? 1) - 1, fd ?? 1);
  const b = new Date(ty ?? 0, (tm ?? 1) - 1, td ?? 1);
  return Math.round((b.getTime() - a.getTime()) / 86_400_000) + 1;
}

/**
 * Resolves which heatmap days are highlighted (warm scale) for the page's active time scope.
 * Mirrors the backend preset semantics: `7d` = today and the previous 6 calendar days,
 * `24h` = the rolling 24 hours (usually yesterday + today), `custom` = the picked bounds.
 */
export function resolveHeatHighlight(
  input: HeatHighlightInput,
  days = 90,
  nowInput?: Date,
): HeatHighlight {
  const safeDays = Math.max(1, Math.floor(days));
  const now = nowInput ?? new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const windowStart = formatLocalDate(addLocalDays(today, -(safeDays - 1)));
  const windowEnd = formatLocalDate(today);
  const prefix = `近 ${safeDays} 天`;

  const clamp = (from: string, to: string) => {
    const a = from < windowStart ? windowStart : from;
    const b = to > windowEnd ? windowEnd : to;
    return a <= b ? { from: a, to: b, dayCount: daysBetween(a, b) } : null;
  };

  if (input.selectedDate) {
    const hit = clamp(input.selectedDate, input.selectedDate);
    return {
      kind: "selected",
      from: hit?.from ?? null,
      to: hit?.to ?? null,
      dayCount: hit?.dayCount ?? 0,
      subtitle: `${prefix} · 已选单日，点击再次取消`,
    };
  }

  if (input.range === "all") {
    const hit = clamp(windowStart, windowEnd);
    return {
      kind: "range",
      from: hit?.from ?? null,
      to: hit?.to ?? null,
      dayCount: hit?.dayCount ?? 0,
      subtitle: `${prefix} · 全部时间，点击日期筛选`,
    };
  }

  if (input.range === "today" || input.range === "24h") {
    const from =
      input.range === "24h"
        ? formatLocalDate(new Date(now.getTime() - 86_400_000))
        : windowEnd;
    const hit = clamp(from, windowEnd);
    return {
      kind: "range",
      from: hit?.from ?? null,
      to: hit?.to ?? null,
      dayCount: hit?.dayCount ?? 0,
      subtitle: `${prefix} · 按日活跃度着色，点击日期筛选`,
    };
  }

  let from: string;
  let to: string = windowEnd;
  let scope: string;
  if (input.range === "custom") {
    if (input.customFrom == null) {
      from = windowEnd;
      scope = "今天";
    } else {
      from = formatLocalDate(new Date(input.customFrom));
      if (!input.liveEnd && input.customTo != null) {
        // `customTo` is an exclusive bound; step back 1 ms so a midnight end stays on the prior day.
        to = formatLocalDate(new Date(Math.max(input.customFrom, input.customTo - 1)));
      }
      scope = "所选区间";
    }
  } else {
    const back = PRESET_DAYS_BACK[input.range] ?? 0;
    from = formatLocalDate(addLocalDays(today, -back));
    scope = PRESET_SCOPE_LABEL[input.range] ?? "今天";
  }

  const hit = clamp(from, to);
  return {
    kind: "range",
    from: hit?.from ?? null,
    to: hit?.to ?? null,
    dayCount: hit?.dayCount ?? 0,
    subtitle: hit
      ? `${prefix} · 当前范围：${scope}，点击日期筛选`
      : `${prefix} · ${scope}不在近 ${safeDays} 天内`,
  };
}

export function isHeatHighlighted(date: string, highlight: HeatHighlight): boolean {
  return highlight.from != null && highlight.to != null && date >= highlight.from && date <= highlight.to;
}

export function buildHeatGrid(
  daily: readonly HeatDailyInput[],
  days = 90,
  todayInput?: Date,
): HeatGridModel {
  const safeDays = Math.max(1, Math.floor(days));
  const byDate = new Map<string, HeatDailyInput>();
  for (const row of daily) {
    byDate.set(row.date, row);
  }

  const base = todayInput ?? new Date();
  const today = new Date(base.getFullYear(), base.getMonth(), base.getDate());
  const start = addLocalDays(today, -(safeDays - 1));
  const todayDate = formatLocalDate(today);
  const startDate = formatLocalDate(start);

  const rawDays: Omit<HeatDayData, "level">[] = [];
  for (let offset = safeDays - 1; offset >= 0; offset--) {
    const d = addLocalDays(today, -offset);
    const dateStr = formatLocalDate(d);
    const row = byDate.get(dateStr);
    rawDays.push({
      date: dateStr,
      dow: mondayBasedDow(d),
      totalTokens: row?.totalTokens ?? 0,
      requests: row?.requests ?? 0,
      costCny: row?.costCny ?? 0,
      unpricedRequests: row?.unpricedRequests ?? 0,
      cacheHitRate: resolveCacheHitRate(row),
    });
  }

  const positive = rawDays
    .map((c) => c.totalTokens)
    .filter((v) => v > 0)
    .sort((a, b) => a - b);
  const allEqualPositive =
    positive.length > 0 && positive[0] === positive[positive.length - 1];
  const quantile = (q: number) =>
    positive.length
      ? positive[Math.min(positive.length - 1, Math.floor(positive.length * q))]!
      : 0;
  const q1 = quantile(0.25);
  const q2 = quantile(0.5);
  const q3 = quantile(0.75);
  const degenerateTies = !allEqualPositive && positive.length > 1 && (q1 === q2 || q2 === q3);

  const daysList: HeatDayData[] = rawDays.map((c) => {
    let level: HeatLevel = 0;
    if (c.totalTokens > 0) {
      if (allEqualPositive) {
        // Single active day or uniform daily volume maps to a calm mid-tone instead of max dark.
        level = 2;
      } else if (degenerateTies) {
        // Mid-rank percentile protects tied distributions from collapsing every day into level 4.
        let less = 0;
        let equal = 0;
        for (const v of positive) {
          if (v < c.totalTokens) less++;
          else if (v === c.totalTokens) equal++;
        }
        const pct = (less + equal * 0.5) / positive.length;
        if (pct >= 0.75) level = 4;
        else if (pct >= 0.5) level = 3;
        else if (pct >= 0.25) level = 2;
        else level = 1;
      } else if (c.totalTokens >= q3 && q3 > 0) level = 4;
      else if (c.totalTokens >= q2 && q2 > 0) level = 3;
      else if (c.totalTokens >= q1 && q1 > 0) level = 2;
      else level = 1;
    }
    return { ...c, level };
  });

  const dayMap = new Map<string, HeatDayData>();
  for (const item of daysList) {
    dayMap.set(item.date, item);
  }

  const startDow = mondayBasedDow(start);
  const todayDow = mondayBasedDow(today);
  const gridStart = addLocalDays(start, -startDow);
  const cols = Math.ceil((startDow + safeDays + (6 - todayDow)) / 7);

  const monthLabels: HeatMonthLabel[] = [];
  let lastMonthCol = -9;
  for (let col = 0; col < cols; col++) {
    for (let row = 0; row < 7; row++) {
      const d = addLocalDays(gridStart, col * 7 + row);
      if (d < start || d > today) continue;
      if ((col === 0 && row === startDow) || d.getDate() === 1) {
        if (col - lastMonthCol >= 2) {
          monthLabels.push({ col, label: `${d.getMonth() + 1}月` });
          lastMonthCol = col;
        }
        break;
      }
    }
  }

  const cells: HeatGridCell[] = [];
  for (let col = 0; col < cols; col++) {
    for (let row = 0; row < 7; row++) {
      const d = addLocalDays(gridStart, col * 7 + row);
      if (d < start) {
        cells.push({ kind: "void", col, row });
      } else if (d > today) {
        cells.push({ kind: "future", col, row, date: formatLocalDate(d) });
      } else {
        const key = formatLocalDate(d);
        const data = dayMap.get(key)!;
        cells.push({ kind: "day", col, row, data });
      }
    }
  }

  return {
    cols,
    days: safeDays,
    startDate,
    endDate: todayDate,
    todayDate,
    cells,
    daysList,
    monthLabels,
    summary: computeHeatSummary(daysList),
  };
}
