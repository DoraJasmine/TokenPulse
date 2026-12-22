import { memo, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { Currency, DailyRow } from "../types";
import { fmtInt, fmtMoney, fmtPct, fmtTokensCompact, isUnpriced, unpricedNote } from "../lib/format";
import {
  buildHeatGrid,
  resolveHeatHighlight,
  type HeatDayData,
  type HeatHighlight,
  type HeatLevel,
} from "../lib/heatmapStats";
import { isScrollHoverSuppressed, subscribeScrollStart } from "../lib/scrollHoverGuard";

interface ActivityHeatmapProps {
  daily: DailyRow[];
  days?: number;
  currency: Currency;
  fxRate: number;
  selectedDate: string | null;
  onSelectDate: (date: string | null) => void;
  /** Days drawn in the warm scale. Defaults to the selected day, otherwise today. */
  highlight?: HeatHighlight;
}

/** Unified 90-day brand-blue intensity scale (level 0 = neutral empty, 1..4 = blue ramp). */
const HEAT_LEVEL_CLASSES: Record<HeatLevel, string> = {
  0: "bg-heat-focus-0",
  1: "bg-heat-focus-1",
  2: "bg-heat-focus-2",
  3: "bg-heat-focus-3",
  4: "bg-heat-focus-4",
};

const DOW_SHORT: readonly [number, string][] = [
  [0, "周一"],
  [2, "周三"],
  [4, "周五"],
];

const DOW_FULL = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"] as const;

function formatMonthDay(dateStr: string): string {
  return dateStr.length >= 10 ? `${dateStr.slice(5, 7)}/${dateStr.slice(8, 10)}` : dateStr;
}

export const ActivityHeatmap = memo(function ActivityHeatmap({
  daily,
  days = 90,
  currency,
  fxRate,
  selectedDate,
  onSelectDate,
  highlight: highlightProp,
}: ActivityHeatmapProps) {
  const [hover, setHover] = useState<{ cell: HeatDayData; x: number; y: number } | null>(null);
  const buttonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());

  useEffect(() => {
    return subscribeScrollStart(() => {
      setHover((prev) => (prev ? null : prev));
    });
  }, []);

  const grid = useMemo(() => buildHeatGrid(daily, days), [daily, days]);
  const highlight = useMemo(
    () => highlightProp ?? resolveHeatHighlight({ range: "today", selectedDate }, grid.days),
    [highlightProp, selectedDate, grid.days],
  );

  const dayIndexByDate = useMemo(() => {
    const map = new Map<string, number>();
    grid.daysList.forEach((d, idx) => map.set(d.date, idx));
    return map;
  }, [grid.daysList]);

  const showTooltipFor = (el: HTMLElement, cell: HeatDayData, fromPointer = false) => {
    if (fromPointer && isScrollHoverSuppressed()) return;
    const rect = el.getBoundingClientRect();
    setHover({
      cell,
      x: rect.left + rect.width / 2,
      y: rect.top,
    });
  };

  const handleCellKeyDown = (event: KeyboardEvent<HTMLButtonElement>, date: string) => {
    const idx = dayIndexByDate.get(date);
    if (idx == null) return;
    let delta = 0;
    if (event.key === "ArrowUp") delta = -1;
    else if (event.key === "ArrowDown") delta = 1;
    else if (event.key === "ArrowLeft") delta = -7;
    else if (event.key === "ArrowRight") delta = 7;
    else return;

    event.preventDefault();
    const targetIdx = idx + delta;
    if (targetIdx < 0 || targetIdx >= grid.daysList.length) return;
    const targetDate = grid.daysList[targetIdx]?.date;
    if (!targetDate) return;
    const btn = buttonRefs.current.get(targetDate);
    btn?.focus();
  };

  const subtitle = highlight.subtitle;

  return (
    <div className="relative flex h-full min-w-0 flex-col">
      <div className="flex h-5 items-center justify-between gap-2">
        <h2 className="text-[13px] font-semibold text-foreground">活动</h2>
        {selectedDate ? (
          <button
            type="button"
            onClick={() => onSelectDate(null)}
            className="num inline-flex h-5 items-center gap-1 rounded-full bg-accent px-2 text-[10.5px] font-medium text-accent-foreground transition-colors hover:bg-primary/20 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary"
            aria-label={`清除已选日期 ${selectedDate}`}
          >
            <span>已选 {formatMonthDay(selectedDate)}</span>
            <span aria-hidden="true">×</span>
          </button>
        ) : (
          <div
            className="flex shrink-0 items-center gap-[3px] text-[10px] text-muted-foreground"
            aria-hidden="true"
          >
            <span className="mr-0.5">少</span>
            <span className="inline-block h-2.5 w-2.5 rounded-[2.5px] bg-heat-focus-0" />
            <span className="inline-block h-2.5 w-2.5 rounded-[2.5px] bg-heat-focus-1" />
            <span className="inline-block h-2.5 w-2.5 rounded-[2.5px] bg-heat-focus-2" />
            <span className="inline-block h-2.5 w-2.5 rounded-[2.5px] bg-heat-focus-3" />
            <span className="inline-block h-2.5 w-2.5 rounded-[2.5px] bg-heat-focus-4" />
            <span className="ml-0.5">多</span>
          </div>
        )}
      </div>

      <p className="t-caption mb-3 mt-1 truncate" title={subtitle} aria-live="polite">
        {subtitle}
      </p>

      <div
        className="grid gap-[3px]"
        style={{
          gridTemplateColumns: `26px repeat(${grid.cols}, minmax(0, 1fr))`,
        }}
        role="group"
        aria-label={`近 ${grid.days} 天活动热力图`}
      >
        {grid.monthLabels.map((m) => (
          <span
            key={`${m.col}-${m.label}`}
            className="h-3.5 whitespace-nowrap text-[10px] leading-[14px] text-muted-foreground"
            style={{ gridColumn: m.col + 2, gridRow: 1 }}
          >
            {m.label}
          </span>
        ))}

        {DOW_SHORT.map(([rowIdx, label]) => (
          <span
            key={label}
            className="self-center whitespace-nowrap text-[10px] leading-none text-muted-foreground"
            style={{ gridColumn: 1, gridRow: rowIdx + 2 }}
          >
            {label}
          </span>
        ))}

        {grid.cells.map((cell) => {
          const gridStyle = { gridColumn: cell.col + 2, gridRow: cell.row + 2 };
          if (cell.kind === "void") {
            return (
              <span
                key={`v-${cell.col}-${cell.row}`}
                className="invisible aspect-square rounded-[3px]"
                style={gridStyle}
                aria-hidden="true"
              />
            );
          }
          if (cell.kind === "future") {
            return (
              <span
                key={`f-${cell.date}`}
                className="aspect-square rounded-[3px] bg-transparent shadow-[inset_0_0_0_1px_hsl(var(--border))]"
                style={gridStyle}
                aria-hidden="true"
              />
            );
          }

          const { data } = cell;
          const isSelected = selectedDate === data.date;
          const isToday = data.date === grid.todayDate;
          // Single unified brand-blue scale across all 90 days; state is expressed orthogonally
          // via outlines (selected > today) so activity intensity never conflicts with selection.
          const toneClass = HEAT_LEVEL_CLASSES[data.level];
          const ringClass = isSelected
            ? "relative z-[2] outline outline-2 outline-offset-1 outline-primary"
            : isToday
              ? "relative z-[1] shadow-[inset_0_0_0_1.5px_hsl(var(--heat-focus-ring))]"
              : "";

          return (
            <button
              key={data.date}
              ref={(node) => {
                if (node) buttonRefs.current.set(data.date, node);
                else buttonRefs.current.delete(data.date);
              }}
              type="button"
              style={gridStyle}
              aria-label={`${data.date} ${DOW_FULL[data.dow]} · ${fmtTokensCompact(data.totalTokens)} Token`}
              aria-pressed={isSelected}
              onClick={() => onSelectDate(isSelected ? null : data.date)}
              onKeyDown={(e) => handleCellKeyDown(e, data.date)}
              onMouseEnter={(e) => showTooltipFor(e.currentTarget, data, true)}
              onMouseLeave={() => setHover(null)}
              onFocus={(e) => showTooltipFor(e.currentTarget, data, false)}
              onBlur={() => setHover(null)}
              className={`aspect-square rounded-[3px] p-0 transition-[background-color,opacity] duration-150 hover:opacity-80 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary motion-reduce:transition-none ${toneClass} ${ringClass}`}
            />
          );
        })}
      </div>

      <div className="num mt-auto flex items-center justify-between gap-2 whitespace-nowrap pt-3 text-[11.5px] text-muted-foreground">
        <span className="flex w-full items-center justify-between gap-2 border-t border-border/50 pt-2.5">
          <span>
            活跃 <strong className="font-semibold text-foreground">{fmtInt(grid.summary.activeDays)}</strong> /{" "}
            {fmtInt(grid.days)} 天
          </span>
          <span>
            当前连续 <strong className="font-semibold text-foreground">{fmtInt(grid.summary.streakDays)}</strong> 天
          </span>
          <span>
            日均{" "}
            <strong className="font-semibold text-foreground">
              {fmtTokensCompact(grid.summary.avgActiveTokens)}
            </strong>
          </span>
        </span>
      </div>

      {hover ? (
        <div
          role="tooltip"
          className="pointer-events-none fixed z-50 min-w-[164px] rounded-lg bg-well px-3 py-2 text-[11px] shadow-panel"
          style={{
            left: Math.max(8, Math.min(hover.x - 82, window.innerWidth - 178)),
            top: hover.y - 108 < 8 ? hover.y + 24 : hover.y - 108,
          }}
        >
          <div className="num font-semibold text-foreground">
            {formatMonthDay(hover.cell.date)} {DOW_FULL[hover.cell.dow]}
            {hover.cell.date === grid.todayDate ? " · 今天" : ""}
          </div>
          {hover.cell.totalTokens > 0 ? (
            <dl className="num mt-1.5 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-muted-foreground">
              <dt>Token</dt>
              <dd className="text-right text-foreground">{fmtTokensCompact(hover.cell.totalTokens)}</dd>
              <dt>请求</dt>
              <dd className="text-right text-foreground">{fmtInt(hover.cell.requests)}</dd>
              <dt>费用</dt>
              <dd className="text-right text-foreground">
                {isUnpriced(hover.cell)
                  ? "未定价"
                  : fmtMoney(hover.cell.costCny, currency, fxRate)}
              </dd>
              {!isUnpriced(hover.cell) && (hover.cell.unpricedRequests ?? 0) > 0 ? (
                <dd className="col-span-2 text-right text-[10px] text-muted-foreground">
                  {unpricedNote(hover.cell.unpricedRequests ?? 0)}
                </dd>
              ) : null}
              <dt>缓存命中</dt>
              <dd className="text-right text-foreground">{fmtPct(hover.cell.cacheHitRate)}</dd>
            </dl>
          ) : (
            <div className="t-caption mt-1">无用量</div>
          )}
        </div>
      ) : null}
    </div>
  );
});
