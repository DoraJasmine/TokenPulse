import React, { useLayoutEffect, useMemo, useRef, useState } from "react";
import { fmtTokensCompact, fmtMoney } from "@/format";
import { cn } from "@/lib/utils";
import { nearestIndex, nearestOnPolylines } from "@/components/chart-geometry.mjs";
import { ProviderMark } from "@/components/usage/ProviderMark";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { TOOL_COLORS, chartColor as paletteChartColor } from "@/lib/palette";

/**
 * 按工具面积/折线图：
 * - 堆叠：相邻层共用边界 + 单调三次曲线；
 * - 非堆叠：各工具从 0 起独立绘制，便于对比；
 * - 可点选/悬停某条曲线高亮。
 */

const GUTTER_W = 48;
const X_STRIP_H = 20;
const TOP_HEADROOM = 10;
const EDGE_INSET = 2;
const SEAM_OVERLAP = 0.75;
/**
 * 折线命中半径（px）：到折线段的欧氏距离。
 * 对齐 Chart.js nearest + 宽命中靶；过大易误吸，过小难选。
 */
const LINE_HIT_PX = 18;
/** 透明加宽描边，便于沿曲线命中（visx 惯用手法） */
const LINE_HIT_STROKE = 22;
const CHART_MODE_KEY = "dora-home-chart-mode";

/** @deprecated 使用 `@/lib/palette` TOOL_COLORS；保留导出以免旧引用断裂。 */
export const CHART_COLORS = TOOL_COLORS;

function chartColor(key, fallback, index = 0) {
  return paletteChartColor(key, fallback, index);
}

function readChartMode() {
  try {
    const v = localStorage.getItem(CHART_MODE_KEY);
    if (v === "overlay" || v === "stack") return v;
  } catch { /* ignore */ }
  return "overlay";
}

function fritschCarlsonTangents(points) {
  const n = points.length;
  if (n < 2) return [0];
  const dx = points[1].x - points[0].x || 1;
  const slopes = [];
  for (let i = 0; i < n - 1; i++) slopes.push((points[i + 1].y - points[i].y) / dx);
  const tangents = new Array(n);
  tangents[0] = slopes[0];
  tangents[n - 1] = slopes[n - 2];
  for (let i = 1; i < n - 1; i++) {
    if (slopes[i - 1] * slopes[i] <= 0) tangents[i] = 0;
    else {
      const w1 = 2 * dx + dx;
      const w2 = dx + 2 * dx;
      tangents[i] = (w1 + w2) / (w1 / slopes[i - 1] + w2 / slopes[i]);
      const m = Math.min(Math.abs(slopes[i - 1]), Math.abs(slopes[i])) * 3;
      if (Math.abs(tangents[i]) > m) tangents[i] = Math.sign(tangents[i]) * m;
    }
  }
  if (Math.abs(tangents[0]) > Math.abs(slopes[0]) * 3) tangents[0] = slopes[0] * 3;
  if (Math.abs(tangents[n - 1]) > Math.abs(slopes[n - 2]) * 3) tangents[n - 1] = slopes[n - 2] * 3;
  return tangents;
}

/** Monotone cubic path (Fritsch–Carlson). */
export function monotonePath(points) {
  const n = points.length;
  if (!n) return "";
  if (n === 1) return `M ${points[0].x} ${points[0].y}`;
  const dx = points[1].x - points[0].x || 1;
  const tangents = fritschCarlsonTangents(points);
  let d = `M ${points[0].x} ${points[0].y}`;
  for (let i = 0; i < n - 1; i++) {
    const p1 = points[i];
    const p2 = points[i + 1];
    d += ` C ${(p1.x + dx / 3).toFixed(2)} ${(p1.y + (tangents[i] * dx) / 3).toFixed(2)}, ${(p2.x - dx / 3).toFixed(2)} ${(p2.y - (tangents[i + 1] * dx) / 3).toFixed(2)}, ${p2.x.toFixed(2)} ${p2.y.toFixed(2)}`;
  }
  return d;
}

function monotonePathReversed(points) {
  const n = points.length;
  if (!n) return "";
  if (n === 1) return `M ${points[0].x} ${points[0].y}`;
  const dx = points[1].x - points[0].x || 1;
  const tangents = fritschCarlsonTangents(points);
  let d = `M ${points[n - 1].x.toFixed(2)} ${points[n - 1].y.toFixed(2)}`;
  for (let i = n - 2; i >= 0; i--) {
    const p2 = points[i + 1];
    const p1 = points[i];
    const c2x = p2.x - dx / 3;
    const c2y = p2.y - (tangents[i + 1] * dx) / 3;
    const c1x = p1.x + dx / 3;
    const c1y = p1.y + (tangents[i] * dx) / 3;
    d += ` C ${c2x.toFixed(2)} ${c2y.toFixed(2)}, ${c1x.toFixed(2)} ${c1y.toFixed(2)}, ${p1.x.toFixed(2)} ${p1.y.toFixed(2)}`;
  }
  return d;
}

function stackedSmoothBand(topPts, bottomPts) {
  if (!topPts.length) return "";
  const top = monotonePath(topPts);
  const bottom = monotonePathReversed(bottomPts);
  const bottomBody = bottom.replace(/^M\s+[-\d.]+(?:e[+-]?\d+)?\s+[-\d.]+\s*/i, "");
  const lastTop = topPts[topPts.length - 1];
  return `${top} L ${lastTop.x.toFixed(2)} ${bottomPts[bottomPts.length - 1].y.toFixed(2)} ${bottomBody} Z`;
}

function niceTicks(maxVal) {
  if (!(maxVal > 0)) return [0, 1];
  const raw = maxVal / 4;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const norm = raw / mag;
  const step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10) * mag;
  const ticks = [];
  for (let v = 0; v <= maxVal * 1.0001 + step * 0.001; v += step) ticks.push(v);
  return ticks;
}

function areaPathFromZero(topPts, yZero) {
  if (!topPts.length) return "";
  const bottom = topPts.map((p) => ({ x: p.x, y: yZero }));
  return stackedSmoothBand(topPts, bottom);
}

/**
 * @param {"tool"|"swatch"} [legendMark] tool=ProviderMark；swatch=色点（模型趋势等）
 * @param {(index: number, label: string) => void} [onPointClick] 单击时间点回调（洞察日明细）
 */
export function ProviderAreaChart({
  labels,
  series,
  metric = "tokens",
  t,
  resolution = "day",
  loading,
  moneyCfg,
  legendMark = "tool",
  onPointClick,
}) {
  const plotRef = useRef(null);
  const [size, setSize] = useState(null);
  const [hover, setHover] = useState(null);
  const [hoverSeries, setHoverSeries] = useState(null);
  const [focusKey, setFocusKey] = useState(null);
  const [hidden, setHidden] = useState(() => new Set());
  const [mode, setMode] = useState(readChartMode); // stack | overlay
  const stacked = mode === "stack";
  const money = moneyCfg || { currency: "CNY", symbol: "¥" };

  useLayoutEffect(() => {
    const el = plotRef.current;
    if (!el || typeof ResizeObserver === "undefined") return undefined;
    const ro = new ResizeObserver((entries) => {
      const rect = entries[0].contentRect;
      if (!rect || rect.width <= 0 || rect.height <= 0) return;
      setSize((prev) =>
        prev && prev.w === rect.width && prev.h === rect.height
          ? prev
          : { w: rect.width, h: rect.height }
      );
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const n = (labels || []).length;
  const fmtValue = metric === "cost" ? (v) => fmtMoney(v, money) : fmtTokensCompact;

  const allSeries = useMemo(
    () =>
      (series || [])
        .map((s, index) => ({
          ...s,
          color: chartColor(s.key, s.color, index),
          total: (s.values || []).reduce((a, b) => a + (b || 0), 0),
        }))
        .sort((a, b) => {
          // 「其他」是聚合桶，不参与总量排序，固定排在最后
          const ao = a.isOthers ? 1 : 0;
          const bo = b.isOthers ? 1 : 0;
          if (ao !== bo) return ao - bo;
          return b.total - a.total;
        }),
    [series]
  );

  const visibleSeries = useMemo(() => allSeries.filter((s) => !hidden.has(s.key)), [allSeries, hidden]);
  // 堆叠：小总量在下；非堆叠：大总量先画（垫底），小的后画（置顶便于点选）
  const drawOrder = useMemo(
    () => (stacked ? visibleSeries.toSorted((a, b) => a.total - b.total) : visibleSeries.toSorted((a, b) => b.total - a.total)),
    [visibleSeries, stacked]
  );

  const maxVal = useMemo(() => {
    if (!n) return 0;
    let m = 0;
    if (stacked) {
      for (let i = 0; i < n; i++) {
        let sum = 0;
        for (const s of visibleSeries) sum += (s.values || [])[i] || 0;
        m = Math.max(m, sum);
      }
    } else {
      for (const s of visibleSeries) {
        for (const v of s.values || []) m = Math.max(m, v || 0);
      }
    }
    return m;
  }, [visibleSeries, n, stacked]);

  const W = size ? Math.max(80, Math.round(size.w)) : 0;
  const H = size ? Math.max(60, Math.round(size.h)) : 0;

  const geometry = useMemo(() => {
    if (!W || !H || !n) return null;
    const xAt = (i) => (n <= 1 ? W / 2 : EDGE_INSET + (i / (n - 1)) * (W - 2 * EDGE_INSET));
    const yAt = (v) => H - ((maxVal > 0 ? v / maxVal : 0) * (H - TOP_HEADROOM));
    const yZero = yAt(0);

    let bands;
    if (stacked) {
      const boundaries = [Array.from({ length: n }, (_, i) => ({ x: xAt(i), y: yZero }))];
      const cum = new Array(n).fill(0);
      for (const s of drawOrder) {
        const top = [];
        for (let i = 0; i < n; i++) {
          cum[i] += (s.values || [])[i] || 0;
          top.push({ x: xAt(i), y: yAt(cum[i]) });
        }
        boundaries.push(top);
      }
      bands = drawOrder.map((s, bandIndex) => {
        const topPts = boundaries[bandIndex + 1];
        const bottomPts = boundaries[bandIndex].map((p) => ({
          x: p.x,
          y: bandIndex === 0 ? p.y : Math.min(H, p.y + SEAM_OVERLAP),
        }));
        const values = s.values || [];
        return {
          key: s.key,
          label: s.label,
          color: s.color,
          area: stackedSmoothBand(topPts, bottomPts),
          line: monotonePath(topPts),
          topYs: topPts.map((p, i) => ({ x: p.x, y: p.y, value: values[i] || 0 })),
          botYs: bottomPts.map((p) => p.y),
        };
      });
    } else {
      bands = drawOrder.map((s) => {
        const values = s.values || [];
        const topPts = values.map((v, i) => ({ x: xAt(i), y: yAt(v || 0) }));
        return {
          key: s.key,
          label: s.label,
          color: s.color,
          area: areaPathFromZero(topPts, yZero),
          line: monotonePath(topPts),
          topYs: topPts.map((p, i) => ({ x: p.x, y: p.y, value: values[i] || 0 })),
          botYs: topPts.map(() => yZero),
        };
      });
    }

    return { xAt, yAt, yZero, xs: (labels || []).map((_, i) => xAt(i)), bands };
  }, [W, H, n, maxVal, labels, drawOrder, stacked]);

  const ticks = useMemo(() => niceTicks(maxVal), [maxVal]);

  /**
   * Chart.js / Graphy 口径：
   * - index + intersect:false → 图内按 X 吸附，出 tooltip / 日筛选
   * - 系列高亮 → 到折线段最近距离（含顶点），限 LINE_HIT_PX
   */
  const pointerHit = (e) => {
    if (!geometry) return { index: null, seriesKey: null };
    const el = plotRef.current;
    if (!el) return { index: null, seriesKey: null };
    const rect = el.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    if (x < 0 || x > rect.width || y < 0 || y > rect.height) {
      return { index: null, seriesKey: null };
    }

    const index = nearestIndex(x, geometry.xs);
    const bands = geometry.bands;
    if (!bands.length) return { index, seriesKey: null };

    if (stacked) {
      if (index == null) return { index: null, seriesKey: null };
      // 只命中各层上沿附近，避免「整层面积占满高度 → 无法只选时间」
      for (let b = bands.length - 1; b >= 0; b--) {
        const topY = bands[b].topYs[index]?.y;
        if (!Number.isFinite(topY)) continue;
        if (Math.abs(y - topY) <= LINE_HIT_PX) {
          return { index, seriesKey: bands[b].key, lineIndex: index };
        }
      }
      return { index, seriesKey: null };
    }

    const polylines = bands.map((band) => ({
      key: band.key,
      points: (band.topYs || [])
        .map((pt, i) => (pt ? { x: pt.x, y: pt.y, index: i } : null))
        .filter(Boolean),
    }));
    const near = nearestOnPolylines(x, y, polylines, LINE_HIT_PX);
    return {
      index,
      seriesKey: near?.key || null,
      lineIndex: near?.index ?? null,
    };
  };

  const hi = hover != null ? hover : null;
  const activeKey = focusKey || hoverSeries;
  const tooltipLeftPx = hi != null && geometry ? geometry.xs[hi] : null;
  const flip = tooltipLeftPx != null && tooltipLeftPx > 260;
  const tipRows = hi != null
    ? visibleSeries
        .filter((s) => (s.values || [])[hi])
        .map((s) => ({ key: s.key, label: s.label, color: s.color, value: s.values[hi] }))
        .sort((a, b) => b.value - a.value)
    : [];
  const tipTotal = tipRows.reduce((a, r) => a + r.value, 0);
  const focusedMeta = activeKey ? allSeries.find((s) => s.key === activeKey) : null;

  const toggleSeries = (key) => {
    setHidden((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else {
        if (allSeries.length - next.size <= 1) return prev;
        next.add(key);
      }
      return next;
    });
    if (focusKey === key) setFocusKey(null);
  };

  const changeMode = (next) => {
    setMode(next);
    setFocusKey(null);
    try {
      localStorage.setItem(CHART_MODE_KEY, next);
    } catch { /* ignore */ }
  };

  const dayPickMode = typeof onPointClick === "function";

  const onPointerMove = (e) => {
    const hit = pointerHit(e);
    // 图内始终按 X 出十字线；贴线才高亮系列（空白处不高亮，便于只看时间）
    setHover(hit.index);
    setHoverSeries(hit.seriesKey);
  };

  const onPointerLeave = () => {
    setHover(null);
    setHoverSeries(null);
  };

  const onClick = (e) => {
    const hit = pointerHit(e);
    if (dayPickMode) {
      // 贴线 → 选曲线；点空白 → 只选日期（互不抢）
      if (hit.seriesKey) {
        setFocusKey((prev) => (prev === hit.seriesKey ? null : hit.seriesKey));
        return;
      }
      setFocusKey(null);
      if (hit.index != null) onPointClick(hit.index, (labels || [])[hit.index]);
      return;
    }
    if (hit.seriesKey) {
      setFocusKey((prev) => (prev === hit.seriesKey ? null : hit.seriesKey));
      return;
    }
    setFocusKey(null);
  };

  const onKeyDown = (e) => {
    if (!n) return;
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
      if (typeof onPointClick === "function" && hover != null) {
        e.preventDefault();
        onPointClick(hover, (labels || [])[hover]);
      }
    } else if (e.key === "Escape") {
      setHover(null);
      setFocusKey(null);
    }
  };

  const metricLabel = metric === "cost"
    ? resolution === "hour" ? t("homeHourlyCostTitle") : t("homeDailyCostTitle")
    : resolution === "hour" ? t("homeHourlyTokensTitle") : t("homeDailyTokensTitle");

  const empty = !n || !allSeries.length;
  // Stacked bands draw bottom-up (smallest total first); mirror that order in the
  // legend so each swatch sits next to its layer and color↔label mapping is 1:1.
  const legendSeries = stacked ? allSeries.toReversed() : allSeries;
  const xLabelIndexes = empty ? [] : [0, Math.floor((n - 1) / 2), n - 1].filter((v, i, a) => a.indexOf(v) === i);

  const bandStyle = (key) => {
    if (!activeKey) return { fillOp: hi != null ? 0.28 : stacked ? 0.18 : 0.12, lineOp: hi != null ? 0.7 : 1, strokeW: 1.75 };
    if (key === activeKey) return { fillOp: stacked ? 0.42 : 0.22, lineOp: 1, strokeW: 2.6 };
    return { fillOp: 0.05, lineOp: 0.22, strokeW: 1.2 };
  };

  return (
    <div className="flex w-full min-w-0 flex-col gap-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {!empty ? (
          <div className="flex min-w-0 flex-1 flex-wrap gap-1.5">
            {legendSeries.map((s) => {
              const off = hidden.has(s.key);
              const focused = focusKey === s.key;
              return (
                <button
                  key={s.key}
                  type="button"
                  onClick={() => toggleSeries(s.key)}
                  onDoubleClick={(e) => {
                    e.preventDefault();
                    if (off) return;
                    setFocusKey((prev) => (prev === s.key ? null : s.key));
                  }}
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-md border py-1 pl-1.5 pr-2 text-xs transition-opacity",
                    off ? "border-border/50 opacity-40" : "border-border/70 bg-background hover:bg-secondary/50",
                    focused && !off && "ring-1 ring-foreground/40"
                  )}
                  aria-pressed={!off}
                  title={`${s.label} · ${t("homeChartLegendHint")}`}
                >
                  <span className="inline-block h-3.5 w-1.5 shrink-0 rounded-sm" style={{ background: s.color }} aria-hidden />
                  {legendMark === "tool" ? (
                    <ProviderMark tool={s.key} label={s.label} color={s.color} size={12} />
                  ) : null}
                  <span className="max-w-[110px] truncate">{s.label}</span>
                </button>
              );
            })}
          </div>
        ) : (
          <div />
        )}
        <Tabs value={mode} onValueChange={changeMode}>
          <TabsList className="h-7" aria-label={t("homeChartMode")}>
            <TabsTrigger value="stack" className="px-2.5 text-xs">{t("homeChartStack")}</TabsTrigger>
            <TabsTrigger value="overlay" className="px-2.5 text-xs">{t("homeChartOverlay")}</TabsTrigger>
          </TabsList>
        </Tabs>
      </div>

      {focusKey && focusedMeta ? (
        <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
          <span className="inline-flex items-center gap-1.5">
            <span className="inline-block h-2 w-2 rounded-full" style={{ background: focusedMeta.color }} />
            {t("homeChartFocusing")} <span className="text-foreground">{focusedMeta.label}</span>
          </span>
          <button type="button" className="underline-offset-2 hover:underline" onClick={() => setFocusKey(null)}>
            {t("homeChartClearFocus")}
          </button>
        </div>
      ) : null}

      <div
        className={cn("relative flex w-full min-w-0 select-none transition-opacity duration-200", loading && "pointer-events-none opacity-40")}
        tabIndex={0}
        role="group"
        aria-label={metricLabel}
        onPointerMove={onPointerMove}
        onPointerLeave={onPointerLeave}
        onClick={onClick}
        onKeyDown={onKeyDown}
      >
        <div className="pointer-events-none relative shrink-0 self-stretch" style={{ width: GUTTER_W }}>
          {geometry
            ? ticks.map((v) => (
                <span
                  key={v}
                  className="t-micro absolute right-1.5 -translate-y-1/2 whitespace-nowrap tabular-nums"
                  style={{ top: geometry.yAt(v) }}
                >
                  {metric === "cost" ? fmtMoney(v, money) : fmtTokensCompact(v)}
                </span>
              ))
            : null}
        </div>

        <div className="relative flex min-w-0 flex-1 flex-col">
          <div ref={plotRef} className="relative w-full min-w-0 cursor-crosshair" style={{ height: "clamp(220px, 30vw, 340px)" }}>
            {empty || !visibleSeries.length ? (
              <div className="absolute inset-0 flex items-center justify-center text-sm text-muted-foreground">{t("noData")}</div>
            ) : geometry ? (
              <svg width={W} height={H} className="absolute inset-0" role="img" aria-label={metricLabel}>
                {ticks.map((v) => (
                  <line key={v} x1={0} x2={W} y1={geometry.yAt(v)} y2={geometry.yAt(v)} stroke="currentColor" className="text-border/35" strokeWidth={1} />
                ))}
                {hi != null && (
                  <line x1={geometry.xs[hi]} x2={geometry.xs[hi]} y1={TOP_HEADROOM} y2={H} stroke="currentColor" className="text-muted-foreground/35" strokeWidth={1} strokeDasharray="3 3" />
                )}
                {geometry.bands.map((band) => {
                  const st = bandStyle(band.key);
                  return (
                    <path
                      key={`${band.key}-fill`}
                      d={band.area}
                      fillOpacity={st.fillOp}
                      stroke="none"
                      className="transition-[fill-opacity] duration-150"
                      style={{ fill: band.color }}
                    />
                  );
                })}
                {geometry.bands.map((band) => {
                  const st = bandStyle(band.key);
                  return (
                    <path
                      key={`${band.key}-line`}
                      d={band.line}
                      fill="none"
                      strokeWidth={st.strokeW}
                      strokeLinejoin="round"
                      strokeLinecap="round"
                      opacity={st.lineOp}
                      className="transition-opacity duration-150"
                      style={{ stroke: band.color, pointerEvents: "none" }}
                    />
                  );
                })}
                {/* visx 式透明加宽描边：扩大沿曲线的可点区域（实际命中仍由 pointerHit 计算） */}
                {geometry.bands.map((band) => (
                  <path
                    key={`${band.key}-hit`}
                    d={band.line}
                    fill="none"
                    stroke="transparent"
                    strokeWidth={LINE_HIT_STROKE}
                    strokeLinejoin="round"
                    strokeLinecap="round"
                    style={{ pointerEvents: "none" }}
                  />
                ))}
                {hi != null &&
                  geometry.bands.map((band) => {
                    if (activeKey && band.key !== activeKey) return null;
                    const pt = band.topYs[hi];
                    if (!pt || !pt.value) return null;
                    return (
                      <circle
                        key={band.key}
                        cx={pt.x}
                        cy={pt.y}
                        r={activeKey === band.key ? 4 : 3.25}
                        stroke="hsl(var(--background))"
                        strokeWidth={1.5}
                        style={{ fill: band.color, pointerEvents: "none" }}
                      />
                    );
                  })}
              </svg>
            ) : null}
          </div>

          <div className="pointer-events-none relative shrink-0" style={{ height: X_STRIP_H }}>
            {geometry
              ? xLabelIndexes.map((i) => (
                  <span
                    key={i}
                    className="t-micro absolute whitespace-nowrap tabular-nums"
                    style={{
                      left: `${(geometry.xAt(i) / W) * 100}%`,
                      top: 2,
                      transform: i === 0 ? "translateX(2px)" : i === n - 1 ? "translateX(calc(-100% - 2px))" : "translateX(-50%)",
                    }}
                  >
                    {(labels || [])[i]}
                  </span>
                ))
              : null}
          </div>

          {hi != null && geometry && tooltipLeftPx != null && (
            <div
              className="pointer-events-none absolute top-1 z-10 min-w-[170px] rounded-lg border border-border bg-popover/95 px-2.5 py-1.5 text-popover-foreground shadow-panel backdrop-blur"
              style={{ left: tooltipLeftPx, transform: flip ? "translateX(calc(-100% - 12px))" : "translateX(12px)" }}
            >
              <div className="t-caption mb-1">{(labels || [])[hi]}</div>
              {tipRows.map((r) => (
                <div
                  key={r.key}
                  className={cn(
                    "flex items-center justify-between gap-3 py-0.5",
                    activeKey && r.key !== activeKey && "opacity-40"
                  )}
                >
                  <span className="flex min-w-0 items-center gap-1.5">
                    <span className="inline-block h-2.5 w-1.5 shrink-0 rounded-sm" style={{ background: r.color }} aria-hidden />
                    {legendMark === "tool" ? (
                      <ProviderMark tool={r.key} label={r.label} color={r.color} size={12} />
                    ) : null}
                    <span className={cn("t-body truncate text-xs", activeKey === r.key && "font-medium")}>{r.label}</span>
                  </span>
                  <span className="num t-label text-xs">{fmtValue(r.value)}</span>
                </div>
              ))}
              {tipRows.length > 1 && !activeKey && (
                <div className="mt-1 flex items-center justify-between gap-3 border-t border-border/60 pt-1">
                  <span className="t-caption">{t("homeTotal")}</span>
                  <span className="num t-label text-xs">{fmtValue(tipTotal)}</span>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
