import React, { useMemo } from "react";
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

function cellTitle(cell, t, moneyCfg) {
  return `${cell.date} · ${fmtTokens(cell.totalTokens)} · ${cell.requests} ${t("requests")} · ${fmtMoney(cell.cost, moneyCfg)} · ${t("cacheHitRate")} ${fmtPct(cell.cacheHitRate)}`;
}

function HeatCell({ cell, t, moneyCfg, onDayClick, className, style }) {
  if (!cell) {
    return <div className={cn("rounded-[3px] bg-transparent", className)} style={style} aria-hidden />;
  }
  const level = cell.level ?? 0;
  const title = cellTitle(cell, t, moneyCfg);
  const interactive = typeof onDayClick === "function";
  return (
    <div
      title={title}
      role={interactive ? "button" : undefined}
      tabIndex={interactive ? 0 : undefined}
      aria-label={interactive ? title : undefined}
      onKeyDown={
        interactive
          ? (e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onDayClick(cell);
              }
            }
          : undefined
      }
      onClick={interactive ? () => onDayClick(cell) : undefined}
      style={style}
      className={cn(
        "rounded-[3px] ring-1 ring-inset ring-black/5 dark:ring-white/5",
        "transition-transform duration-100 hover:scale-125",
        interactive && "cursor-pointer focus-visible:outline focus-visible:outline-1 focus-visible:outline-primary",
        LEVEL_CLASS[level] || LEVEL_CLASS[0],
        className
      )}
    />
  );
}

function Legend({ heatmap, t }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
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

/**
 * GitHub-style heatmap. `dense` enlarges cells for 7d/30d and caps width —
 * no per-cell date labels (details live in the native title tooltip).
 */
export function Heatmap({ heatmap, locale = "zh", t, moneyCfg, onDayClick, dense = false }) {
  const cells = heatmap?.cells || [];
  const weekCount = useMemo(() => {
    if (!cells.length) return 0;
    return Math.max(...cells.map((c) => c.weekIndex)) + 1;
  }, [cells]);

  const cellPx = dense ? (weekCount <= 2 ? 16 : weekCount <= 6 ? 13 : 11) : 12;
  const gapPx = dense ? 4 : 3;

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

  if (!cells.length) {
    return (
      <div className="flex h-28 items-center justify-center text-sm text-muted-foreground">
        {t("noData")}
      </div>
    );
  }

  return (
    <div className={cn("space-y-3", dense && (weekCount <= 2 ? "max-w-xs" : weekCount <= 6 ? "max-w-md" : "max-w-xl"))}>
      <div className="overflow-x-auto thin-scroll pb-1">
        <div className={cn("inline-block", !dense && "min-w-full")}>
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
                  className="text-[10px] leading-none text-muted-foreground"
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
                    "flex items-center text-[10px] text-muted-foreground",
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
                      t={t}
                      moneyCfg={moneyCfg}
                      onDayClick={onDayClick}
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
    </div>
  );
}
