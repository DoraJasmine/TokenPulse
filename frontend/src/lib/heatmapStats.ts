export type HeatLevel = 0 | 1 | 2 | 3 | 4;

export interface HeatDailyInput {
  date: string;
  totalTokens: number;
  requests: number;
  costCny: number;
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
      cacheHitRate: resolveCacheHitRate(row),
    });
  }

  const positive = rawDays
    .map((c) => c.totalTokens)
    .filter((v) => v > 0)
    .sort((a, b) => a - b);
  const quantile = (q: number) =>
    positive.length
      ? positive[Math.min(positive.length - 1, Math.floor(positive.length * q))]!
      : 0;
  const q1 = quantile(0.25);
  const q2 = quantile(0.5);
  const q3 = quantile(0.75);

  const daysList: HeatDayData[] = rawDays.map((c) => {
    let level: HeatLevel = 0;
    if (c.totalTokens > 0) {
      if (c.totalTokens >= q3 && q3 > 0) level = 4;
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
