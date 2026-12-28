import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { createPortal } from "react-dom";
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
import { IconClose } from "./Icons";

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

const HOVER_OPEN_DELAY_MS = 60;
const HOVER_CLOSE_DELAY_MS = 60;
const TOOLTIP_GAP_PX = 8;
const VIEWPORT_MARGIN_PX = 12;

export const ActivityHeatmap = memo(function ActivityHeatmap({
  daily,
  days = 90,
  currency,
  fxRate,
  selectedDate,
  onSelectDate,
  highlight: highlightProp,
}: ActivityHeatmapProps) {
  const tooltipId = useId();
  const [hover, setHover] = useState<HeatDayData | null>(null);
  const [coords, setCoords] = useState<{ top: number; left: number; ready: boolean }>({
    top: 0,
    left: 0,
    ready: false,
  });
  const gridRef = useRef<HTMLDivElement>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
  const buttonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const openTimerRef = useRef<number | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const hoverOpenRef = useRef(false);

  hoverOpenRef.current = hover !== null;

  const clearTimers = useCallback(() => {
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const hideTooltip = useCallback(() => {
    clearTimers();
    setHover((prev) => (prev ? null : prev));
  }, [clearTimers]);

  const updateTooltipPosition = useCallback(() => {
    const gridEl = gridRef.current;
    const tipEl = tooltipRef.current;
    if (!gridEl || !tipEl) return;

    const gridRect = gridEl.getBoundingClientRect();
    const tipRect = tipEl.getBoundingClientRect();

    // Anchor outside the heatmap grid so zero cells are obscured; flip below only when top lacks room.
    const spaceAbove = gridRect.top - VIEWPORT_MARGIN_PX;
    const spaceBelow = window.innerHeight - gridRect.bottom - VIEWPORT_MARGIN_PX;
    const needed = tipRect.height + TOOLTIP_GAP_PX;
    let top: number;
    if (spaceAbove >= needed) {
      top = gridRect.top - tipRect.height - TOOLTIP_GAP_PX;
    } else if (spaceBelow >= needed) {
      top = gridRect.bottom + TOOLTIP_GAP_PX;
    } else {
      const preferred =
        spaceAbove >= spaceBelow
          ? gridRect.top - tipRect.height - TOOLTIP_GAP_PX
          : gridRect.bottom + TOOLTIP_GAP_PX;
      const maxTop = Math.max(VIEWPORT_MARGIN_PX, window.innerHeight - tipRect.height - VIEWPORT_MARGIN_PX);
      top = Math.max(VIEWPORT_MARGIN_PX, Math.min(preferred, maxTop));
    }

    const rawLeft = gridRect.left + (gridRect.width - tipRect.width) / 2;
    const maxLeft = Math.max(VIEWPORT_MARGIN_PX, window.innerWidth - tipRect.width - VIEWPORT_MARGIN_PX);
    const left = Math.max(VIEWPORT_MARGIN_PX, Math.min(rawLeft, maxLeft));

    setCoords((prev) =>
      prev.ready && prev.top === top && prev.left === left
        ? prev
        : { top, left, ready: true },
    );
  }, []);

  useEffect(() => subscribeScrollStart(hideTooltip), [hideTooltip]);

  useEffect(() => clearTimers, [clearTimers]);

  useLayoutEffect(() => {
    if (!hover) {
      setCoords((prev) => (prev.ready ? { ...prev, ready: false } : prev));
      return undefined;
    }
    updateTooltipPosition();
    const onResize = () => updateTooltipPosition();
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        hideTooltip();
      }
    };
    window.addEventListener("resize", onResize);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("resize", onResize);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [hover, updateTooltipPosition, hideTooltip]);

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

  const showTooltipForPointer = (cell: HeatDayData) => {
    if (isScrollHoverSuppressed()) return;
    clearTimers();
    if (hoverOpenRef.current) {
      // Already inspecting the grid: switch immediately without flicker across 3px gaps.
      setHover(cell);
      return;
    }
    openTimerRef.current = window.setTimeout(() => {
      openTimerRef.current = null;
      setHover(cell);
    }, HOVER_OPEN_DELAY_MS);
  };

  const scheduleHideTooltip = () => {
    clearTimers();
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      setHover(null);
    }, HOVER_CLOSE_DELAY_MS);
  };

  const showTooltipForFocus = (cell: HeatDayData) => {
    clearTimers();
    setHover(cell);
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
    btn?.focus({ preventScroll: true });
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
            className="num inline-flex h-5 items-center gap-1 rounded-full bg-accent px-2 text-[10.5px] font-medium text-accent-foreground transition-colors hover:bg-primary/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 motion-safe:active:scale-[0.97]"
            aria-label={`清除已选日期 ${selectedDate}`}
          >
            <span>已选 {formatMonthDay(selectedDate)}</span>
            <IconClose size={10} />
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
        ref={gridRef}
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
          const isActiveHover = hover?.date === data.date;
          // Single unified brand-blue scale across all 90 days; state is expressed orthogonally
          // via outlines (selected > active hover > today) so activity intensity never conflicts with state.
          const toneClass = HEAT_LEVEL_CLASSES[data.level];
          const ringClass = isSelected
            ? "relative z-[2] outline outline-2 outline-offset-1 outline-primary"
            : isActiveHover
              ? `relative z-[2] outline outline-[1.5px] outline-offset-1 outline-foreground/55${
                  isToday ? " shadow-[inset_0_0_0_1.5px_hsl(var(--heat-focus-ring))]" : ""
                }`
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
              aria-describedby={isActiveHover ? tooltipId : undefined}
              onClick={() => onSelectDate(isSelected ? null : data.date)}
              onKeyDown={(e) => handleCellKeyDown(e, data.date)}
              onMouseEnter={() => showTooltipForPointer(data)}
              onMouseLeave={scheduleHideTooltip}
              onFocus={() => showTooltipForFocus(data)}
              onBlur={hideTooltip}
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

      {hover && typeof document !== "undefined"
        ? createPortal(
            <div
              ref={tooltipRef}
              id={tooltipId}
              role="tooltip"
              className="pointer-events-none fixed z-[75] min-w-[232px] max-w-[min(360px,calc(100vw-24px))] rounded-lg border border-border/75 bg-popover px-3 py-1.5 text-[11px] leading-[16px] text-popover-foreground shadow-panel transition-[opacity,transform] duration-[120ms] [transition-timing-function:var(--ease-out)] motion-reduce:transition-none"
              style={{
                top: `${coords.top}px`,
                left: `${coords.left}px`,
                opacity: coords.ready ? 1 : 0,
                transform: coords.ready ? "none" : "translateY(2px) scale(0.98)",
              }}
            >
              <div className="num flex items-baseline justify-between gap-4 whitespace-nowrap">
                <span className="font-semibold text-foreground">
                  {formatMonthDay(hover.date)} {DOW_FULL[hover.dow]}
                  {hover.date === grid.todayDate ? " · 今天" : ""}
                </span>
                {hover.totalTokens > 0 ? (
                  <span className="font-semibold text-foreground">
                    {fmtTokensCompact(hover.totalTokens)} Token
                  </span>
                ) : (
                  <span className="text-muted-foreground">无用量</span>
                )}
              </div>
              {hover.totalTokens > 0 ? (
                <>
                  <div className="num mt-0.5 flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5 text-[10.5px] leading-[15px] text-muted-foreground">
                    <span>{fmtInt(hover.requests)} 请求</span>
                    <span aria-hidden="true">·</span>
                    <span>
                      {isUnpriced(hover)
                        ? "未定价"
                        : fmtMoney(hover.costCny, currency, fxRate)}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span>命中 {fmtPct(hover.cacheHitRate)}</span>
                  </div>
                  {!isUnpriced(hover) && (hover.unpricedRequests ?? 0) > 0 ? (
                    <div className="num mt-0.5 text-[10px] leading-[14px] text-muted-foreground">
                      {unpricedNote(hover.unpricedRequests ?? 0)}
                    </div>
                  ) : null}
                </>
              ) : null}
            </div>,
            document.body,
          )
        : null}
    </div>
  );
});
