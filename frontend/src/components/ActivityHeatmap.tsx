import { useMemo, useState } from "react";
import type { Currency, DailyRow } from "../types";
import { computeCacheHitRate, fmtInt, fmtMoney, fmtPct, fmtTokensCompact } from "../lib/format";

interface ActivityHeatmapProps {
  daily: DailyRow[];
  days?: number;
  currency: Currency;
  fxRate: number;
  selectedDate: string | null;
  onSelectDate: (date: string | null) => void;
}

interface HeatCellData {
  date: string;
  totalTokens: number;
  requests: number;
  costCny: number;
  cacheHitRate: number;
  level: 0 | 1 | 2 | 3 | 4;
}

const LEVEL_CLASSES: Record<0 | 1 | 2 | 3 | 4, string> = {
  0: "bg-heat-0",
  1: "bg-heat-1",
  2: "bg-heat-2",
  3: "bg-heat-3",
  4: "bg-heat-4",
};

const DOW_LABELS = ["日", "一", "二", "三", "四", "五", "六"];

function formatLocalDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function ActivityHeatmap({
  daily,
  days = 90,
  currency,
  fxRate,
  selectedDate,
  onSelectDate,
}: ActivityHeatmapProps) {
  const [hover, setHover] = useState<{ cell: HeatCellData; x: number; y: number } | null>(null);

  const { columns, startDate, endDate, activeDays } = useMemo(() => {
    const byDate = new Map<string, DailyRow>();
    for (const row of daily) byDate.set(row.date, row);

    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const rawCells: Omit<HeatCellData, "level">[] = [];
    for (let offset = days - 1; offset >= 0; offset--) {
      const d = new Date(today);
      d.setDate(today.getDate() - offset);
      const dateStr = formatLocalDate(d);
      const row = byDate.get(dateStr);
      rawCells.push({
        date: dateStr,
        totalTokens: row?.totalTokens ?? 0,
        requests: row?.requests ?? 0,
        costCny: row?.costCny ?? 0,
        cacheHitRate: row ? computeCacheHitRate(row) : 0,
      });
    }

    const positive = rawCells
      .map((c) => c.totalTokens)
      .filter((v) => v > 0)
      .sort((a, b) => a - b);
    const quantile = (q: number) =>
      positive.length ? positive[Math.min(positive.length - 1, Math.floor(positive.length * q))]! : 0;
    const q1 = quantile(0.25);
    const q2 = quantile(0.5);
    const q3 = quantile(0.75);

    const leveled: HeatCellData[] = rawCells.map((c) => {
      let level: 0 | 1 | 2 | 3 | 4 = 0;
      if (c.totalTokens > 0) {
        if (c.totalTokens >= q3 && q3 > 0) level = 4;
        else if (c.totalTokens >= q2 && q2 > 0) level = 3;
        else if (c.totalTokens >= q1 && q1 > 0) level = 2;
        else level = 1;
      }
      return { ...c, level };
    });

    const firstDate = new Date(`${leveled[0]!.date}T00:00:00`);
    const leadingBlanks = firstDate.getDay();
    const padded: (HeatCellData | null)[] = [
      ...Array.from({ length: leadingBlanks }, () => null),
      ...leveled,
    ];
    const cols: (HeatCellData | null)[][] = [];
    for (let i = 0; i < padded.length; i += 7) {
      const col = padded.slice(i, i + 7);
      while (col.length < 7) col.push(null);
      cols.push(col);
    }

    return {
      columns: cols,
      startDate: leveled[0]?.date ?? "",
      endDate: leveled[leveled.length - 1]?.date ?? "",
      activeDays: positive.length,
    };
  }, [daily, days]);

  return (
    <div className="relative flex flex-col justify-between gap-3">
      <div className="flex items-center justify-between gap-2">
        <span className="t-label">近 {days} 天活跃热力图</span>
        <span className="t-caption num">活跃 {activeDays} / {days} 天</span>
      </div>

      <div className="overflow-x-auto pb-1">
        <div className="inline-flex gap-1.5">
          <div className="flex flex-col justify-between py-0.5 text-[10px] text-muted-foreground/75">
            {DOW_LABELS.map((d, idx) => (
              <span key={d} className={idx % 2 === 1 ? "h-3.5 leading-[14px]" : "h-3.5 opacity-0"}>
                {d}
              </span>
            ))}
          </div>
          <div className="flex gap-1">
            {columns.map((col, colIdx) => (
              <div key={colIdx} className="flex flex-col gap-1">
                {col.map((cell, rowIdx) => {
                  if (!cell) {
                    return <div key={`empty-${rowIdx}`} className="h-3.5 w-3.5" aria-hidden />;
                  }
                  const selected = selectedDate === cell.date;
                  return (
                    <button
                      key={cell.date}
                      type="button"
                      aria-label={`${cell.date} · ${fmtTokensCompact(cell.totalTokens)} Token`}
                      aria-pressed={selected}
                      onClick={() => onSelectDate(selected ? null : cell.date)}
                      onMouseEnter={(e) => {
                        const rect = e.currentTarget.getBoundingClientRect();
                        setHover({ cell, x: rect.left + rect.width / 2, y: rect.top });
                      }}
                      onMouseLeave={() => setHover(null)}
                      className={`h-3.5 w-3.5 rounded-[3px] ring-1 ring-inset ring-black/10 transition-transform duration-100 hover:scale-125 ${LEVEL_CLASSES[cell.level]} ${
                        selected ? "ring-2 ring-primary ring-offset-1 ring-offset-background" : ""
                      }`}
                    />
                  );
                })}
              </div>
            ))}
          </div>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 t-caption">
        <span className="num">
          {startDate} → {endDate}
        </span>
        <div className="flex items-center gap-1.5">
          <span>少</span>
          {([0, 1, 2, 3, 4] as const).map((lv) => (
            <span
              key={lv}
              className={`inline-block h-3 w-3 rounded-[3px] ring-1 ring-inset ring-black/10 ${LEVEL_CLASSES[lv]}`}
            />
          ))}
          <span>多</span>
        </div>
      </div>

      {hover ? (
        <div
          role="tooltip"
          className="pointer-events-none fixed z-50 min-w-[165px] rounded-md border border-border bg-card px-3 py-2 text-xs shadow-panel"
          style={{
            left: Math.min(hover.x, window.innerWidth - 190),
            top: Math.max(8, hover.y - 108),
          }}
        >
          <div className="mb-1 font-medium text-foreground num">{hover.cell.date}</div>
          <div className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-[11px] text-muted-foreground">
            <span>Token</span>
            <span className="num text-right text-foreground">{fmtTokensCompact(hover.cell.totalTokens)}</span>
            <span>请求</span>
            <span className="num text-right text-foreground">{fmtInt(hover.cell.requests)}</span>
            <span>费用</span>
            <span className="num text-right text-foreground">{fmtMoney(hover.cell.costCny, currency, fxRate)}</span>
            <span>缓存命中</span>
            <span className="num text-right text-foreground">{fmtPct(hover.cell.cacheHitRate)}</span>
          </div>
        </div>
      ) : null}
    </div>
  );
}
