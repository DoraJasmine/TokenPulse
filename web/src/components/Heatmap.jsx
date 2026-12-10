import React, { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { fmtPct, fmtTokens, fmtMoney } from "@/format";
import { cn } from "@/lib/utils";

const LEVEL_CLASS = {
  0: "bg-heat-0",
  1: "bg-heat-1",
  2: "bg-heat-2",
  3: "bg-heat-3",
  4: "bg-heat-4",
};

const DOW_LABELS_ZH = ["日", "一", "二", "三", "四", "五", "六"];
const DOW_LABELS_EN = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function HeatCell({ cell, selected, interactive, onDayClick, onHover, onLeave, className, style }) {
  if (!cell) {
    return <div className={cn("rounded-[3px] bg-transparent", className)} style={style} aria-hidden />;
  }
  const level = cell.level ?? 0;
  return (
    <div
      role={interactive ? "button" : undefined}
      tabIndex={interactive ? 0 : undefined}
      aria-label={interactive ? `${cell.date} · ${fmtTokens(cell.totalTokens)}` : undefined}
      aria-pressed={interactive && selected ? true : undefined}
      onKeyDown={
        interactive
          ? (e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onDayClick?.(cell);
              }
            }
          : undefined
      }
      onClick={interactive ? () => onDayClick?.(cell) : undefined}
      onMouseEnter={(e) => onHover?.(e, cell)}
      onMouseLeave={() => onLeave?.()}
      onFocus={(e) => onHover?.(e, cell)}
      onBlur={() => onLeave?.()}
      style={style}
      className={cn(
        "rounded-[3px] ring-1 ring-inset ring-black/5 dark:ring-white/5",
        "transition-transform duration-100 hover:scale-125",
        interactive && "cursor-pointer focus-visible:outline focus-visible:outline-1 focus-visible:outline-primary",
        selected && "ring-2 ring-primary ring-offset-1 ring-offset-background",
        LEVEL_CLASS[level] || LEVEL_CLASS[0],
        className
      )}
    />
  );
}

function Legend({ heatmap, t }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 t-caption ">
      <span>
        {heatmap.start} → {heatmap.end}
      </span>
      <div className="flex items-center gap-1.5">
        <span>{t("heatLess")}</span>
        {[0, 1, 2, 3, 4].map((lv) => (
          <div
            key={lv}
            className={cn(
              "h-3 w-3 rounded-[3px] ring-1 ring-inset ring-black/5 dark:ring-white/5",
              LEVEL_CLASS[lv]
            )}
          />
        ))}
        <span>{t("heatMore")}</span>
      </div>
    </div>
  );
}

function HeatTooltip({ tip, t, moneyCfg }) {
  if (!tip?.cell) return null;
  const { cell, x, y } = tip;
  const flip = typeof window !== "undefined" && x > window.innerWidth - 200;
  return createPortal(
    <div
      role="tooltip"
      className="pointer-events-none fixed z-[80] min-w-[160px] rounded-md border border-border bg-card px-3 py-2 text-xs shadow-panel"
      style={{
        left: x,
        top: y,
        transform: flip ? "translate(-100%, calc(-100% - 8px))" : "translate(0, calc(-100% - 8px))",
      }}
    >
      <div className="mb-1.5 font-medium text-foreground tabular-nums">{cell.date}</div>
      <div className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-muted-foreground">
        <span>{t("totalTokens")}</span>
        <span className="text-right tabular-nums text-foreground">{fmtTokens(cell.totalTokens)}</span>
        <span>{t("requests")}</span>
        <span className="text-right tabular-nums text-foreground">{cell.requests}</span>
        <span>{t("estCost")}</span>
        <span className="text-right tabular-nums text-foreground">{fmtMoney(cell.cost, moneyCfg)}</span>
        <span>{t("cacheHitRate")}</span>
        <span className="text-right tabular-nums text-foreground">{fmtPct(cell.cacheHitRate)}</span>
      </div>
    </div>,
    document.body
  );
}

/**
 * GitHub-style heatmap. `dense` enlarges cells for short ranges.
 * `fit` scales cells so the plot fills the container height (and width),
 * keeping the legend at the bottom — used next to the summary panel.
 * Hover uses a controlled portal tooltip (native title is unreliable with scale).
 */
export function Heatmap({
  heatmap,
  locale = "zh",
  t,
  moneyCfg,
  onDayClick,
  dense = false,
  selectedDate = null,
  fit = false,
}) {
  const cells = heatmap?.cells || [];
  const [tip, setTip] = useState(null);
  const leaveTimer = useRef(null);
  const boxRef = useRef(null);
  const [box, setBox] = useState(null);
  const [coarse, setCoarse] = useState(false);

  // 触屏上把格子放大到可点尺寸（>=22px），宁可横向滚动也不要 12px 的难点目标
  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return undefined;
    const mq = window.matchMedia("(pointer: coarse)");
    const apply = () => setCoarse(mq.matches);
    apply();
    mq.addEventListener?.("change", apply);
    return () => mq.removeEventListener?.("change", apply);
  }, []);

  useEffect(() => {
    if (!fit) return undefined;
    const el = boxRef.current;
    if (!el || typeof ResizeObserver === "undefined") return undefined;
    const ro = new ResizeObserver((entries) => {
      const r = entries[0]?.contentRect;
      if (!r || r.width <= 0 || r.height <= 0) return;
      // 尺寸没变就不写新对象：格子大小由这个盒子算出来，再触发一次观察回调
      // 只会多一轮无谓重渲染。
      setBox((prev) => (prev && prev.w === r.width && prev.h === r.height ? prev : { w: r.width, h: r.height }));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [fit]);

  const weekCount = useMemo(() => {
    if (!cells.length) return 0;
    return Math.max(...cells.map((c) => c.weekIndex)) + 1;
  }, [cells]);

  const gapPx = coarse ? 6 : dense || fit ? 5 : 3;
  const MONTH_LABEL_H = 18;
  const LEGEND_H = 26;
  let cellPx = dense ? (weekCount <= 2 ? 18 : weekCount <= 6 ? 15 : weekCount <= 14 ? 13 : 12) : 13;
  if (coarse) {
    cellPx = 22;
  } else if (fit && box && weekCount > 0) {
    const byHeight = Math.floor((box.h - MONTH_LABEL_H - LEGEND_H - 12 - 6 * gapPx) / 7);
    const byWidth = Math.floor((box.w - 28 - (weekCount - 1) * gapPx) / weekCount);
    cellPx = Math.max(9, Math.min(26, byHeight, byWidth));
  }

  const grid = useMemo(() => {
    const cols = Array.from({ length: weekCount }, () => Array(7).fill(null));
    for (const c of cells) {
      if (c.weekIndex >= 0 && c.weekIndex < weekCount) {
        cols[c.weekIndex][c.dow] = c;
      }
    }
    return cols;
  }, [cells, weekCount]);

  const monthLabels = heatmap?.monthLabels || [];
  const dowLabels = locale === "zh" ? DOW_LABELS_ZH : DOW_LABELS_EN;
  const interactive = typeof onDayClick === "function";

  const clearLeaveTimer = () => {
    if (leaveTimer.current) {
      clearTimeout(leaveTimer.current);
      leaveTimer.current = null;
    }
  };

  const onHover = (e, cell) => {
    clearLeaveTimer();
    const r = e.currentTarget.getBoundingClientRect();
    setTip({ cell, x: r.left + r.width / 2, y: r.top });
  };

  const onLeave = () => {
    clearLeaveTimer();
    leaveTimer.current = setTimeout(() => setTip(null), 120);
  };

  useEffect(() => () => clearLeaveTimer(), []);

  if (!cells.length) {
    return (
      <div className="flex h-28 items-center justify-center text-sm text-muted-foreground">
        {t("noData")}
      </div>
    );
  }

  return (
    <div
      ref={boxRef}
      className={cn(
        "space-y-3",
        dense && "w-full max-w-none",
        fit && "flex h-full flex-col space-y-0"
      )}
    >
      <div className={cn("overflow-x-auto thin-scroll pb-1", fit && "flex min-h-0 flex-1 flex-col justify-center")}>
        <div className={cn("inline-block", dense && "min-w-0")}>
          <div
            className="mb-1 grid"
            style={{
              gap: gapPx,
              gridTemplateColumns: `28px repeat(${weekCount}, ${cellPx}px)`,
            }}
          >
            <div />
            {Array.from({ length: weekCount }, (_, wi) => {
              const label = monthLabels.find((m) => m.weekIndex === wi);
              return (
                <div
                  key={wi}
                  className="t-micro leading-none "
                >
                  {label ? label.label : ""}
                </div>
              );
            })}
          </div>

          <div className="flex" style={{ gap: gapPx }}>
            <div className="flex w-7 flex-col pr-1" style={{ gap: gapPx }}>
              {dowLabels.map((d, i) => (
                <div
                  key={d}
                  className={cn(
                    "flex items-center t-micro ",
                    i % 2 === 1 ? "opacity-100" : "opacity-0"
                  )}
                  style={{ height: cellPx }}
                >
                  {d}
                </div>
              ))}
            </div>

            <div className="flex" style={{ gap: gapPx }}>
              {grid.map((week, wi) => (
                <div key={wi} className="flex flex-col" style={{ gap: gapPx }}>
                  {week.map((cell, di) => (
                    <HeatCell
                      key={cell?.date || `${wi}-${di}`}
                      cell={cell}
                      selected={Boolean(cell && selectedDate && cell.date === selectedDate)}
                      interactive={interactive}
                      onDayClick={onDayClick}
                      onHover={onHover}
                      onLeave={onLeave}
                      style={{ width: cellPx, height: cellPx }}
                    />
                  ))}
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>

      <Legend heatmap={heatmap} t={t} />
      <HeatTooltip tip={tip} t={t} moneyCfg={moneyCfg} />
    </div>
  );
}
