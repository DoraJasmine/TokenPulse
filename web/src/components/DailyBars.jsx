import React, { useLayoutEffect, useMemo, useRef, useState } from "react";
import { fmtPct, fmtTokens, fmtMoney } from "@/format";
import { cn } from "@/lib/utils";
import { nearestIndex } from "@/components/chart-geometry.mjs";
import { monotonePath } from "@/components/usage/ProviderAreaChart";

/** Theme-aligned fallback palette (no hard-coded neon). */
const SERIES_COLORS = [
  "hsl(var(--primary))",
  "hsl(210 70% 55%)",
  "hsl(280 55% 58%)",
  "hsl(330 65% 55%)",
  "hsl(38 90% 50%)",
  "hsl(150 50% 42%)",
  "hsl(25 85% 52%)",
  "hsl(var(--muted-foreground))",
];

const TOTAL_FILL = "hsl(var(--primary) / 0.18)";
const TOTAL_STROKE = "hsl(var(--primary))";

function shortModel(name) {
  if (!name) return "—";
  const s = String(name);
  if (s.length <= 22) return s;
  const bare = s.includes("/") ? s.split("/").pop() : s;
  return bare.length <= 22 ? bare : bare.slice(0, 20) + "…";
}

function seriesColor(s, index) {
  if (s.color) return s.color;
  if (s.isOthers) return SERIES_COLORS[SERIES_COLORS.length - 1];
  return SERIES_COLORS[index % SERIES_COLORS.length];
}

function areaPath(points, baselineY) {
  if (!points.length) return "";
  const line = monotonePath(points);
  const first = points[0];
  const last = points[points.length - 1];
  return `${line} L ${last.x} ${baselineY} L ${first.x} ${baselineY} Z`;
}

/**
 * Daily multi-series line chart — ResizeObserver 1:1 pixels + monotone cubic.
 */
export function DailyBars({ daily, dailyByModel, t, moneyCfg, onDayClick }) {
  const plotRef = useRef(null);
  const [size, setSize] = useState(null);
  const [hover, setHover] = useState(null);
  const [hidden, setHidden] = useState(() => new Set());

  useLayoutEffect(() => {
    const el = plotRef.current;
    if (!el || typeof ResizeObserver === "undefined") return undefined;
    const ro = new ResizeObserver((entries) => {
      const rect = entries[0].contentRect;
      setSize((prev) =>
        prev && prev.w === rect.width && prev.h === rect.height
          ? prev
          : { w: rect.width, h: rect.height }
      );
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const chart = useMemo(() => {
    if (dailyByModel?.dates?.length) {
      return {
        dates: dailyByModel.dates,
        totals: dailyByModel.totals || [],
        series: dailyByModel.series || [],
      };
    }
    if (!daily?.length) return null;
    return {
      dates: daily.map((d) => d.date),
      totals: daily.map((d) => ({
        date: d.date,
        totalTokens: d.totalTokens || 0,
        cost: d.cost || 0,
        requests: d.requests || 0,
        cacheHitRate: d.cacheHitRate || 0,
      })),
      series: [],
    };
  }, [daily, dailyByModel]);

  const { dates = [], totals = [], series = [] } = chart || {};
  const n = dates.length;
  const pad = { top: 12, right: 12, bottom: 28, left: 48 };

  const W = size ? Math.max(80, Math.round(size.w)) : 0;
  const H = size ? Math.max(160, Math.round(size.h)) : 0;
  const innerW = Math.max(1, W - pad.left - pad.right);
  const innerH = Math.max(1, H - pad.top - pad.bottom);

  const visibleSeries = useMemo(
    () => series.filter((s) => !hidden.has(s.key)),
    [series, hidden]
  );

  const maxVal = useMemo(
    () =>
      Math.max(
        1,
        ...totals.map((row) => row.totalTokens || 0),
        ...visibleSeries.flatMap((s) => s.values || [])
      ),
    [totals, visibleSeries]
  );

  const geometry = useMemo(() => {
    if (!W || !H || !n) return null;
    const xAt = (i) =>
      pad.left + (n <= 1 ? innerW / 2 : (i / (n - 1)) * innerW);
    const yAt = (v) => pad.top + innerH - (v / maxVal) * innerH;
    const xs = dates.map((_, i) => xAt(i));
    const totalPoints = totals.map((row, i) => ({
      x: xAt(i),
      y: yAt(row.totalTokens || 0),
    }));
    const modelPaths = visibleSeries.map((s) => {
      const pts = (s.values || []).map((v, i) => ({
        x: xAt(i),
        y: yAt(v || 0),
      }));
      return monotonePath(pts);
    });
    return { xAt, yAt, xs, totalPoints, modelPaths };
  }, [W, H, n, maxVal, totals, visibleSeries, dates, innerW, innerH, pad.left, pad.top]);

  const pointerIndex = (e) => {
    if (!geometry || !n) return null;
    const el = plotRef.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    const x = e.clientX - rect.left;
    if (x < pad.left - 8 || x > W - pad.right + 8) return null;
    return nearestIndex(x, geometry.xs);
  };

  if (!chart) {
    return (
      <div className="flex h-48 items-center justify-center text-sm text-muted-foreground">
        {t("noData")}
      </div>
    );
  }

  const { xAt, yAt, xs, totalPoints, modelPaths } = geometry || {};
  const labelStep = Math.max(1, Math.ceil(n / 8));
  const hi = hover != null ? hover : null;
  const tip = hi != null ? totals[hi] : null;

  const onKeyDown = (e) => {
    if (n === 0) return;
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      setHover((h) => (h == null ? n - 1 : Math.max(0, h - 1)));
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      setHover((h) => (h == null ? 0 : Math.min(n - 1, h + 1)));
    } else if (e.key === "Home") {
      e.preventDefault();
      setHover(0);
    } else if (e.key === "End") {
      e.preventDefault();
      setHover(n - 1);
    } else if (e.key === "Enter") {
      if (typeof onDayClick === "function" && hi != null && totals[hi]) {
        e.preventDefault();
        onDayClick(totals[hi]);
      }
    } else if (e.key === "Escape") {
      setHover(null);
    }
  };

  const onClick = (e) => {
    if (typeof onDayClick !== "function") return;
    const idx = pointerIndex(e);
    if (idx != null && totals[idx]) onDayClick(totals[idx]);
  };

  const toggle = (key) => {
    setHidden((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  return (
    <div className="space-y-3">
      {series.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          <button
            type="button"
            onClick={() => setHidden(new Set())}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-[11px] transition-colors",
              hidden.size === 0
                ? "border-primary/40 bg-primary/10 text-foreground"
                : "border-border/60 text-muted-foreground hover:border-border"
            )}
          >
            <span className="inline-block h-1.5 w-3 rounded-full" style={{ background: TOTAL_STROKE }} />
            {t("dailyTotal") || "Total"}
          </button>
          {series.map((s, i) => {
            const color = seriesColor(s, i);
            const off = hidden.has(s.key);
            const label = s.isOthers ? t("dailyOthers") || "Others" : shortModel(s.label || s.modelDisplay);
            return (
              <button
                key={s.key}
                type="button"
                title={s.label || s.modelDisplay}
                onClick={() => toggle(s.key)}
                className={cn(
                  "inline-flex max-w-[160px] items-center gap-1.5 rounded-md border px-2 py-1 text-[11px] transition-colors",
                  off
                    ? "border-border/40 text-muted-foreground/50 line-through"
                    : "border-border/60 text-foreground/90 hover:border-border"
                )}
              >
                <span
                  className="inline-block h-1.5 w-3 shrink-0 rounded-full"
                  style={{ background: color, opacity: off ? 0.35 : 1 }}
                />
                <span className="truncate">{label}</span>
              </button>
            );
          })}
        </div>
      )}

      <div
        className="relative w-full select-none"
        tabIndex={0}
        role="group"
        aria-label={`${t("dailyTrend")}${tip ? ` — ${tip.date}` : ""}`}
        onPointerMove={(e) => setHover(pointerIndex(e))}
        onPointerLeave={() => setHover(null)}
        onKeyDown={onKeyDown}
        onClick={typeof onDayClick === "function" ? onClick : undefined}
      >
        <div ref={plotRef} className="relative h-52 w-full">
          {geometry ? (
            <svg width={W} height={H} className="absolute inset-0" role="img" aria-label={t("dailyTrend")}>
              {[0, 0.25, 0.5, 0.75, 1].map((r) => {
                const y = pad.top + innerH * (1 - r);
                return (
                  <g key={r}>
                    <line
                      x1={pad.left}
                      x2={W - pad.right}
                      y1={y}
                      y2={y}
                      stroke="currentColor"
                      className="text-border/40"
                      strokeWidth={1}
                    />
                    {r > 0 && (
                      <text
                        x={pad.left - 6}
                        y={y + 3}
                        textAnchor="end"
                        className="fill-muted-foreground"
                        style={{ fontSize: 10 }}
                      >
                        {fmtTokens(maxVal * r)}
                      </text>
                    )}
                  </g>
                );
              })}

              <path d={areaPath(totalPoints, pad.top + innerH)} fill={TOTAL_FILL} />
              <path
                d={monotonePath(totalPoints)}
                fill="none"
                stroke={TOTAL_STROKE}
                strokeWidth={2}
                strokeLinejoin="round"
                strokeLinecap="round"
              />

              {series.map((s, si) => {
                if (hidden.has(s.key)) return null;
                const color = seriesColor(s, si);
                const pathIdx = visibleSeries.findIndex((v) => v.key === s.key);
                return (
                  <path
                    key={s.key}
                    d={modelPaths[pathIdx] || ""}
                    fill="none"
                    stroke={color}
                    strokeWidth={1.75}
                    strokeLinejoin="round"
                    strokeLinecap="round"
                    opacity={0.95}
                  />
                );
              })}

              {hi != null && (
                <g>
                  <line
                    x1={xAt(hi)}
                    x2={xAt(hi)}
                    y1={pad.top}
                    y2={pad.top + innerH}
                    stroke="currentColor"
                    className="text-foreground/30"
                    strokeWidth={1}
                    strokeDasharray="3 3"
                  />
                  <circle
                    cx={xAt(hi)}
                    cy={yAt(tip?.totalTokens || 0)}
                    r={3.5}
                    fill={TOTAL_STROKE}
                    stroke="hsl(var(--background))"
                    strokeWidth={1.5}
                  />
                </g>
              )}

              {dates.map((date, i) => {
                const isLast = i === n - 1;
                if (i % labelStep !== 0 && !isLast) return null;
                if (isLast && i % labelStep !== 0) {
                  const prevIdx = Math.floor(i / labelStep) * labelStep;
                  if (i - prevIdx < Math.ceil(labelStep / 2)) return null;
                }
                return (
                  <text
                    key={date}
                    x={xAt(i)}
                    y={H - 8}
                    textAnchor="middle"
                    className="fill-muted-foreground"
                    style={{ fontSize: 10 }}
                  >
                    {date.slice(5)}
                  </text>
                );
              })}
            </svg>
          ) : null}
        </div>

        {tip && hi != null && geometry && (
          <div
            className="pointer-events-none absolute z-20 min-w-[168px] max-w-[260px] rounded-lg border border-border bg-popover px-2.5 py-2 text-xs text-popover-foreground shadow-panel"
            role="status"
            aria-live="polite"
            style={{
              left: xs[hi],
              top: 8,
              transform:
                hi > n * 0.65
                  ? "translateX(-100%)"
                  : hi < n * 0.15
                    ? "translateX(0)"
                    : "translateX(-50%)",
            }}
          >
            <div className="mb-1 font-medium">{tip.date}</div>
            <div className="text-muted-foreground">
              {t("dailyTotal") || "Total"} · {fmtTokens(tip.totalTokens)} ·{" "}
              {fmtMoney(tip.cost, moneyCfg)}
              {tip.cacheHitRate != null ? ` · hit ${fmtPct(tip.cacheHitRate)}` : ""}
            </div>
            {series.length > 0 && (
              <ul className="mt-1.5 space-y-0.5 border-t border-border pt-1.5">
                {series.map((s, si) => {
                  if (hidden.has(s.key)) return null;
                  const v = s.values?.[hi] || 0;
                  if (!v) return null;
                  const color = seriesColor(s, si);
                  return (
                    <li key={s.key} className="flex items-center justify-between gap-3">
                      <span className="flex min-w-0 items-center gap-1.5 truncate">
                        <span className="inline-block h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: color }} />
                        <span className="truncate">
                          {s.isOthers ? t("dailyOthers") || "Others" : shortModel(s.label)}
                        </span>
                      </span>
                      <span className="shrink-0 tabular-nums">{fmtTokens(v)}</span>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
