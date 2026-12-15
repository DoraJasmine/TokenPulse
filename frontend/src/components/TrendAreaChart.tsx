import { useEffect, useMemo, useRef, useState } from "react";
import type { Currency, MetricMode, SeriesItem } from "../types";
import { fmtMoney, fmtTokensCompact, seriesColor, toolColor } from "../lib/format";
import {
  computeTrendFooterStats,
  formatLocalYmd,
  formatShortCnDate,
  niceChartScale,
} from "../lib/visualStats";
import { IconBarChart, IconTrendUp } from "./Icons";
import { TrendBarPlot } from "./TrendBarPlot";

interface TrendAreaChartProps {
  labels: string[];
  rawDates?: string[];
  granularity?: "1h" | "2h" | "3h" | "1d";
  series: SeriesItem[];
  metric: MetricMode;
  currency: Currency;
  fxRate: number;
  begunHours?: number;
  hourAverage?: number[];
  hourAverageCost?: number[];
  height?: number;
  loading?: boolean;
  pointClickHint?: string;
  onPointClick?: (index: number, rawDate?: string) => void;
  /** Optional measured card height; chart uses its available plot area, not this whole height. */
  matchHeight?: number;
  showSummaryFooter?: boolean;
}

type ChartMode = "overlay" | "stack";
type ChartType = "bar" | "area";

interface Point {
  x: number;
  y: number;
}

const CHART_MODE_STORAGE = "dm_chart_mode";
const CHART_TYPE_STORAGE = "tp_trend_chart_type";
const PAD_LEFT = 54;
const PAD_RIGHT = 14;
const PAD_TOP = 18;
const PAD_BOTTOM = 24;

function readInitialMode(): ChartMode {
  try {
    const saved = localStorage.getItem(CHART_MODE_STORAGE);
    if (saved === "stack" || saved === "overlay") return saved;
  } catch {
    /* ignore */
  }
  return "overlay";
}

function readInitialChartType(): ChartType {
  try {
    const saved = localStorage.getItem(CHART_TYPE_STORAGE);
    if (saved === "bar" || saved === "area") return saved;
  } catch {
    /* ignore */
  }
  return "bar";
}

function fritschCarlsonTangents(points: Point[]): number[] {
  const n = points.length;
  if (n < 2) return [0];
  const dx = points[1]!.x - points[0]!.x || 1;
  const slopes: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    slopes.push((points[i + 1]!.y - points[i]!.y) / dx);
  }
  const tangents = new Array<number>(n);
  tangents[0] = slopes[0]!;
  tangents[n - 1] = slopes[n - 2]!;
  for (let i = 1; i < n - 1; i++) {
    if (slopes[i - 1]! * slopes[i]! <= 0) {
      tangents[i] = 0;
    } else {
      const w1 = 3 * dx;
      const w2 = 3 * dx;
      let t = (w1 + w2) / (w1 / slopes[i - 1]! + w2 / slopes[i]!);
      const maxM = Math.min(Math.abs(slopes[i - 1]!), Math.abs(slopes[i]!)) * 3;
      if (Math.abs(t) > maxM) t = Math.sign(t) * maxM;
      tangents[i] = t;
    }
  }
  if (Math.abs(tangents[0]!) > Math.abs(slopes[0]!) * 3) tangents[0] = slopes[0]! * 3;
  if (Math.abs(tangents[n - 1]!) > Math.abs(slopes[n - 2]!) * 3) {
    tangents[n - 1] = slopes[n - 2]! * 3;
  }
  return tangents;
}

function monotonePath(points: Point[]): string {
  const n = points.length;
  if (n === 0) return "";
  if (n === 1) return `M ${points[0]!.x.toFixed(2)} ${points[0]!.y.toFixed(2)}`;
  const dx = points[1]!.x - points[0]!.x || 1;
  const tangents = fritschCarlsonTangents(points);
  let d = `M ${points[0]!.x.toFixed(2)} ${points[0]!.y.toFixed(2)}`;
  for (let i = 0; i < n - 1; i++) {
    const p1 = points[i]!;
    const p2 = points[i + 1]!;
    d += ` C ${(p1.x + dx / 3).toFixed(2)} ${(p1.y + (tangents[i]! * dx) / 3).toFixed(2)}, ${(p2.x - dx / 3).toFixed(2)} ${(p2.y - (tangents[i + 1]! * dx) / 3).toFixed(2)}, ${p2.x.toFixed(2)} ${p2.y.toFixed(2)}`;
  }
  return d;
}

function monotoneBand(top: Point[], bottom: Point[]): string {
  if (top.length === 0) return "";
  if (top.length === 1) {
    const p = top[0]!;
    const b = bottom[0]!;
    return `M ${(p.x - 8).toFixed(2)} ${p.y.toFixed(2)} L ${(p.x + 8).toFixed(2)} ${p.y.toFixed(2)} L ${(b.x + 8).toFixed(2)} ${b.y.toFixed(2)} L ${(b.x - 8).toFixed(2)} ${b.y.toFixed(2)} Z`;
  }
  const topD = monotonePath(top);
  const revBottom = [...bottom].reverse();
  const revD = monotonePath(revBottom).replace(/^M\s+[-\d.]+\s+[-\d.]+\s*/i, "");
  const lastTop = top[top.length - 1]!;
  const lastBottom = bottom[bottom.length - 1]!;
  return `${topD} L ${lastTop.x.toFixed(2)} ${lastBottom.y.toFixed(2)} ${revD} Z`;
}

export function TrendAreaChart({
  labels,
  rawDates,
  granularity = "1d",
  series,
  metric,
  currency,
  fxRate,
  begunHours,
  hourAverage,
  hourAverageCost,
  height,
  loading = false,
  pointClickHint = "点击筛选该时段明细",
  onPointClick,
  matchHeight,
  showSummaryFooter = true,
}: TrendAreaChartProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const legendRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 640, legendHeight: 40 });
  const [chartType, setChartType] = useState<ChartType>(readInitialChartType);
  const [mode, setMode] = useState<ChartMode>(readInitialMode);
  const [hidden, setHidden] = useState<Set<string>>(() => new Set());
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const todayStr = useMemo(() => formatLocalYmd(new Date()), []);

  useEffect(() => {
    const container = containerRef.current;
    const legend = legendRef.current;
    if (!container || !legend || typeof ResizeObserver === "undefined") return undefined;
    const measure = () => {
      const width = Math.floor(container.clientWidth);
      if (width > 120) {
        setSize({ width, legendHeight: Math.ceil(legend.getBoundingClientRect().height) });
      }
    };
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    observer.observe(legend);
    measure();
    return () => observer.disconnect();
  }, []);

  const width = size.width;
  const plotHeight =
    matchHeight != null
      ? Math.max(180, Math.min(matchHeight - size.legendHeight - 48, 320))
      : height != null
        ? Math.max(155, height)
        : Math.max(195, Math.min(Math.round(width * 0.24), 240));

  const changeChartType = (next: ChartType) => {
    setChartType(next);
    setHoverIdx(null);
    try {
      localStorage.setItem(CHART_TYPE_STORAGE, next);
    } catch {
      /* ignore */
    }
  };

  const changeMode = (next: ChartMode) => {
    setMode(next);
    try {
      localStorage.setItem(CHART_MODE_STORAGE, next);
    } catch {
      /* ignore */
    }
  };

  const toggleSeries = (key: string) => {
    setHidden((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const enrichedSeries = useMemo(
    () =>
      series.map((item, idx) => {
        const data = metric === "cost" ? item.valuesCost : item.values;
        const total = data.reduce((acc, v) => acc + Math.max(0, v ?? 0), 0);
        return {
          ...item,
          color: toolColor(item.key) ?? seriesColor(item.key, idx),
          data,
          total,
        };
      }),
    [series, metric],
  );

  const visibleSeries = useMemo(
    () => enrichedSeries.filter((item) => !hidden.has(item.key)),
    [enrichedSeries, hidden],
  );

  const count = labels.length;
  const plotW = Math.max(100, width - PAD_LEFT - PAD_RIGHT);
  const plotH = Math.max(80, plotHeight - PAD_TOP - PAD_BOTTOM);
  const formatVal = (v: number) =>
    metric === "cost" ? fmtMoney(v, currency, fxRate) : fmtTokensCompact(v);

  const activeHourBaseline = useMemo(() => {
    if (granularity !== "1h" || begunHours == null) return undefined;
    const raw = metric === "cost" ? hourAverageCost : hourAverage;
    if (!raw || raw.length !== count) return undefined;
    return raw.some((v) => v > 0) ? raw : undefined;
  }, [granularity, begunHours, metric, hourAverageCost, hourAverage, count]);

  const columnTotals = useMemo(() => {
    const sums = new Array<number>(count).fill(0);
    for (const s of visibleSeries) {
      for (let i = 0; i < count; i++) {
        sums[i] = sums[i]! + Math.max(0, s.data[i] ?? 0);
      }
    }
    return sums;
  }, [count, visibleSeries]);

  const footerStats = useMemo(
    () =>
      computeTrendFooterStats({
        columnTotals,
        labels,
        rawDates,
        granularity,
        begunHours,
        hourBaseline: activeHourBaseline,
        todayStr,
      }),
    [columnTotals, labels, rawDates, granularity, begunHours, activeHourBaseline, todayStr],
  );

  const areaPlotCount =
    begunHours != null && begunHours > 0 ? Math.min(count, begunHours) : count;

  const { maxVal, ticks, layers } = useMemo(() => {
    if (chartType === "bar" || count === 0 || visibleSeries.length === 0) {
      return { maxVal: 1, ticks: [0, 1], layers: [] };
    }
    let peak = 0;
    const cumulative = new Array<number>(areaPlotCount).fill(0);
    const stackedTops: number[][] = [];
    const stackedBottoms: number[][] = [];

    for (const s of visibleSeries) {
      const bottom = [...cumulative];
      const top = new Array<number>(areaPlotCount);
      for (let i = 0; i < areaPlotCount; i++) {
        const val = Math.max(0, s.data[i] ?? 0);
        if (mode === "stack") {
          cumulative[i] = cumulative[i]! + val;
          top[i] = cumulative[i]!;
          if (top[i]! > peak) peak = top[i]!;
        } else {
          top[i] = val;
          if (val > peak) peak = val;
        }
      }
      stackedBottoms.push(bottom);
      stackedTops.push(top);
    }

    const { top, ticks: yTicks } = niceChartScale(peak);
    const xAt = (i: number) =>
      count <= 1 ? PAD_LEFT + plotW / 2 : PAD_LEFT + (i / (count - 1)) * plotW;
    const yAt = (v: number) => PAD_TOP + plotH - (v / top) * plotH;
    const yZero = PAD_TOP + plotH;

    const computedLayers = visibleSeries.map((s, sIdx) => {
      const topPts: Point[] = [];
      const bottomPts: Point[] = [];
      for (let i = 0; i < areaPlotCount; i++) {
        const x = xAt(i);
        topPts.push({ x, y: yAt(stackedTops[sIdx]![i]!) });
        bottomPts.push({
          x,
          y: mode === "stack" ? yAt(stackedBottoms[sIdx]![i]!) : yZero,
        });
      }
      return {
        key: s.key,
        label: s.label,
        color: s.color,
        values: s.data,
        topPts,
        linePath: monotonePath(topPts),
        areaPath: monotoneBand(topPts, bottomPts),
      };
    });
    return { maxVal: top, ticks: yTicks, layers: computedLayers };
  }, [chartType, count, areaPlotCount, visibleSeries, mode, plotW, plotH]);

  const xAtLine = (i: number) =>
    count <= 1 ? PAD_LEFT + plotW / 2 : PAD_LEFT + (i / (count - 1)) * plotW;
  const xAtBar = (i: number) => {
    const slot = count > 0 ? plotW / count : plotW;
    return PAD_LEFT + i * slot + slot / 2;
  };

  const xTickIndices = useMemo(() => {
    if (count === 0) return [];
    if (granularity === "1h" && count === 24 && !labels[0]?.includes("-")) {
      return [0, 3, 6, 9, 12, 15, 18, 21];
    }
    const maxLabels = Math.max(2, Math.floor(plotW / 68));
    if (count <= maxLabels) return Array.from({ length: count }, (_, i) => i);
    const step = Math.ceil((count - 1) / (maxLabels - 1));
    const list: number[] = [];
    for (let i = 0; i < count; i += step) list.push(i);
    if (list[list.length - 1] !== count - 1) list.push(count - 1);
    return list;
  }, [count, granularity, labels, plotW]);

  const handleAreaPointerMove = (event: React.MouseEvent<SVGSVGElement>) => {
    if (count === 0) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const relX = event.clientX - rect.left - PAD_LEFT;
    const ratio = Math.max(0, Math.min(1, relX / plotW));
    const idx = count === 1 ? 0 : Math.round(ratio * (count - 1));
    setHoverIdx(Math.min(idx, areaPlotCount - 1));
  };

  const hoverDetails = useMemo(() => {
    if (hoverIdx == null || hoverIdx < 0 || hoverIdx >= count) return null;
    const items = visibleSeries
      .map((s) => ({
        key: s.key,
        label: s.label,
        color: s.color,
        value: s.data[hoverIdx] ?? 0,
      }))
      .filter((item) => item.value > 0)
      .sort((a, b) => b.value - a.value);
    const total = items.reduce((acc, item) => acc + item.value, 0);
    const rawDate = rawDates?.[hoverIdx];
    const displayLabel = rawDate
      ? formatShortCnDate(rawDate, todayStr)
      : labels[hoverIdx] ?? "";
    const baseline = activeHourBaseline?.[hoverIdx];
    const isFutureHour = begunHours != null && hoverIdx >= begunHours;
    return {
      label: displayLabel,
      total,
      items,
      baseline: baseline != null && baseline > 0 ? baseline : null,
      isFutureHour,
      x: chartType === "bar" ? xAtBar(hoverIdx) : xAtLine(hoverIdx),
    };
  }, [
    hoverIdx,
    count,
    visibleSeries,
    rawDates,
    todayStr,
    labels,
    activeHourBaseline,
    begunHours,
    chartType,
    plotW,
  ]);

  const areaNowX =
    begunHours != null && begunHours > 0 && begunHours < count
      ? xAtLine(begunHours - 1)
      : null;

  return (
    <div ref={containerRef} className="w-full select-none">
      <div ref={legendRef} className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
          {enrichedSeries.map((s) => {
            const isHidden = hidden.has(s.key);
            return (
              <button
                key={s.key}
                type="button"
                onClick={() => toggleSeries(s.key)}
                aria-pressed={!isHidden}
                title={`${s.label} · 点击显示或隐藏`}
                className={`inline-flex min-w-0 items-center gap-1.5 rounded-md px-1.5 py-0.5 text-[11px] outline-none transition-opacity focus-visible:ring-2 focus-visible:ring-primary/60 ${
                  isHidden
                    ? "opacity-40 line-through"
                    : "hover:bg-well-strong/80"
                }`}
              >
                <span
                  className="h-2 w-2 shrink-0 rounded-[2.5px]"
                  style={{ backgroundColor: s.color }}
                  aria-hidden
                />
                <span className="max-w-36 truncate text-muted-foreground">{s.label}</span>
                {s.total > 0 ? (
                  <span className="num font-medium text-foreground">{formatVal(s.total)}</span>
                ) : null}
              </button>
            );
          })}

          {chartType === "bar" && activeHourBaseline ? (
            <span className="inline-flex items-center gap-1.5 px-1 text-[11px] text-muted-foreground">
              <span className="h-[1.5px] w-3 rounded bg-muted-foreground/75" aria-hidden />
              <span>30 天平均</span>
            </span>
          ) : null}

          {chartType === "bar" && !activeHourBaseline && footerStats.dailyAverageLine != null ? (
            <span className="inline-flex items-center gap-1.5 px-1 text-[11px] text-muted-foreground">
              <span
                className="w-3.5 border-t-[1.5px] border-dashed border-muted-foreground/70"
                aria-hidden
              />
              <span>日均</span>
            </span>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {chartType === "area" ? (
            <div className="tp-tray inline-flex items-center gap-0.5 text-[11px]">
              <button
                type="button"
                onClick={() => changeMode("stack")}
                className={
                  mode === "stack"
                    ? "tp-tray-thumb rounded-[6px] px-2 py-0.5 font-medium text-foreground transition-colors"
                    : "rounded-[6px] px-2 py-0.5 text-muted-foreground transition-colors hover:text-foreground"
                }
              >
                堆叠
              </button>
              <button
                type="button"
                onClick={() => changeMode("overlay")}
                className={
                  mode === "overlay"
                    ? "tp-tray-thumb rounded-[6px] px-2 py-0.5 font-medium text-foreground transition-colors"
                    : "rounded-[6px] px-2 py-0.5 text-muted-foreground transition-colors hover:text-foreground"
                }
              >
                非堆叠
              </button>
            </div>
          ) : null}

          <div className="tp-tray inline-flex items-center gap-0.5 text-[11px]" role="group" aria-label="图表形态">
            <button
              type="button"
              onClick={() => changeChartType("bar")}
              aria-pressed={chartType === "bar"}
              className={`inline-flex items-center gap-1 rounded-[6px] px-2 py-0.5 transition-colors ${
                chartType === "bar"
                  ? "tp-tray-thumb font-medium text-foreground"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              <IconBarChart size={11} />
              <span>柱状</span>
            </button>
            <button
              type="button"
              onClick={() => changeChartType("area")}
              aria-pressed={chartType === "area"}
              className={`inline-flex items-center gap-1 rounded-[6px] px-2 py-0.5 transition-colors ${
                chartType === "area"
                  ? "tp-tray-thumb font-medium text-foreground"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              <IconTrendUp size={11} />
              <span>曲线</span>
            </button>
          </div>
        </div>
      </div>

      {loading ? (
        <div className="skeleton w-full" style={{ height: plotHeight }} />
      ) : count === 0 || series.length === 0 ? (
        <div
          className="flex items-center justify-center rounded-lg border border-dashed border-border/50 text-xs text-muted-foreground"
          style={{ height: plotHeight }}
        >
          所选范围内暂无趋势数据
        </div>
      ) : (
        <>
          <div className="relative">
            {chartType === "bar" ? (
              <TrendBarPlot
                width={width}
                height={plotHeight}
                labels={labels}
                rawDates={rawDates}
                granularity={granularity}
                visibleSeries={visibleSeries}
                columnTotals={columnTotals}
                begunHours={begunHours}
                hourBaseline={activeHourBaseline}
                dailyAverageLine={footerStats.dailyAverageLine}
                peakIndex={footerStats.peakIndex}
                peakValue={footerStats.peakValue}
                hoverIdx={hoverIdx}
                onHoverChange={setHoverIdx}
                onPointClick={
                  onPointClick
                    ? (idx, raw) => {
                        if (begunHours != null && idx >= begunHours) return;
                        onPointClick(idx, raw);
                      }
                    : undefined
                }
                formatVal={formatVal}
              />
            ) : (
              <svg
                width={width}
                height={plotHeight}
                className={onPointClick ? "cursor-pointer overflow-visible" : "overflow-visible"}
                onMouseMove={handleAreaPointerMove}
                onMouseLeave={() => setHoverIdx(null)}
                onClick={() => {
                  if (hoverIdx != null && onPointClick) {
                    onPointClick(hoverIdx, rawDates?.[hoverIdx]);
                  }
                }}
              >
                {ticks.map((tick, idx) => {
                  const y = PAD_TOP + plotH - (tick / maxVal) * plotH;
                  return (
                    <g key={idx}>
                      <line
                        x1={PAD_LEFT}
                        x2={width - PAD_RIGHT}
                        y1={y}
                        y2={y}
                        stroke="hsl(var(--border))"
                        strokeOpacity={idx === 0 ? 0.85 : 0.35}
                        strokeDasharray={idx === 0 ? undefined : "3 3"}
                      />
                      <text
                        x={PAD_LEFT - 8}
                        y={y + 3.5}
                        textAnchor="end"
                        fontSize={10}
                        fill="hsl(var(--muted-foreground))"
                        className="num"
                      >
                        {tick === 0 ? "0" : formatVal(tick)}
                      </text>
                    </g>
                  );
                })}

                {layers.map((layer) => (
                  <path
                    key={`area-${layer.key}`}
                    d={layer.areaPath}
                    fill={layer.color}
                    fillOpacity={mode === "stack" ? 0.24 : 0.08}
                  />
                ))}

                {layers.map((layer) => (
                  <path
                    key={`line-${layer.key}`}
                    d={layer.linePath}
                    fill="none"
                    stroke={layer.color}
                    strokeWidth={1.85}
                  />
                ))}

                {areaNowX != null ? (
                  <line
                    x1={areaNowX}
                    x2={areaNowX}
                    y1={PAD_TOP}
                    y2={PAD_TOP + plotH}
                    stroke="hsl(var(--muted-foreground))"
                    strokeOpacity={0.45}
                    strokeDasharray="2.5 2.5"
                    pointerEvents="none"
                  />
                ) : null}

                {hoverDetails && hoverIdx != null && !hoverDetails.isFutureHour ? (
                  <g pointerEvents="none">
                    <line
                      x1={hoverDetails.x}
                      x2={hoverDetails.x}
                      y1={PAD_TOP}
                      y2={PAD_TOP + plotH}
                      stroke="hsl(var(--primary))"
                      strokeOpacity={0.55}
                      strokeDasharray="3 2"
                    />
                    {layers.map((layer) => {
                      const pt = layer.topPts[hoverIdx];
                      if (!pt || (layer.values[hoverIdx] ?? 0) <= 0) return null;
                      return (
                        <circle
                          key={`dot-${layer.key}`}
                          cx={pt.x}
                          cy={pt.y}
                          r={3.5}
                          fill={layer.color}
                          stroke="hsl(var(--card))"
                          strokeWidth={1.5}
                        />
                      );
                    })}
                  </g>
                ) : null}

                {xTickIndices.map((i) => (
                  <text
                    key={`x-${i}`}
                    x={xAtLine(i)}
                    y={plotHeight - 6}
                    textAnchor="middle"
                    fontSize={10}
                    fill="hsl(var(--muted-foreground))"
                    className="num"
                  >
                    {granularity === "1h" && !labels[i]?.includes("-")
                      ? `${i}时`
                      : labels[i]}
                  </text>
                ))}
              </svg>
            )}

            {hoverDetails ? (
              <div
                className="pointer-events-none absolute top-2 z-20 min-w-[175px] rounded-xl border border-border bg-popover/95 px-3 py-2 text-xs shadow-panel backdrop-blur-sm"
                style={{
                  left:
                    hoverDetails.x > width * 0.62
                      ? undefined
                      : Math.min(hoverDetails.x + 14, width - 190),
                  right:
                    hoverDetails.x > width * 0.62
                      ? Math.max(width - hoverDetails.x + 14, 8)
                      : undefined,
                }}
              >
                <div className="mb-1.5 flex items-center justify-between gap-4 border-b border-border/60 pb-1">
                  <span className="font-medium text-foreground num">{hoverDetails.label}</span>
                  <span className="font-semibold text-foreground num">
                    {hoverDetails.isFutureHour ? "未到该时段" : formatVal(hoverDetails.total)}
                  </span>
                </div>
                {hoverDetails.items.length === 0 ? (
                  <div className="text-[11px] text-muted-foreground">
                    {hoverDetails.isFutureHour ? "暂无用量" : "无消耗"}
                  </div>
                ) : (
                  <div className="space-y-1">
                    {hoverDetails.items.slice(0, 6).map((item) => (
                      <div key={item.key} className="flex items-center justify-between gap-3 text-[11px]">
                        <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
                          <span
                            className="h-2 w-2 shrink-0 rounded-full"
                            style={{ backgroundColor: item.color }}
                          />
                          <span className="truncate">{item.label}</span>
                        </span>
                        <span className="num font-medium text-foreground">{formatVal(item.value)}</span>
                      </div>
                    ))}
                  </div>
                )}
                {hoverDetails.baseline != null ? (
                  <div className="mt-1.5 flex items-center justify-between gap-3 border-t border-border/50 pt-1 text-[11px] text-muted-foreground num">
                    <span>30 天平均</span>
                    <span>{formatVal(hoverDetails.baseline)}</span>
                  </div>
                ) : null}
                {onPointClick && !hoverDetails.isFutureHour ? (
                  <div className="mt-1.5 border-t border-border/50 pt-1 text-[10px] text-muted-foreground">
                    {pointClickHint}
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>

          {showSummaryFooter && visibleSeries.length > 0 ? (
            <div className="mt-2 flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-[11px] text-muted-foreground num">
              <div className="flex flex-wrap items-center gap-x-3.5 gap-y-1">
                {footerStats.peakValue > 0 ? (
                  <span>
                    最忙{" "}
                    <strong className="font-medium text-foreground">
                      {footerStats.peakLabel} · {formatVal(footerStats.peakValue)}
                    </strong>
                  </span>
                ) : null}
                <span>
                  <strong className="font-medium text-foreground">{footerStats.totalBuckets}</strong>{" "}
                  {footerStats.slotUnit}中有{" "}
                  <strong className="font-medium text-foreground">{footerStats.activeBuckets}</strong>{" "}
                  {footerStats.slotUnit}有用量
                </span>
                {footerStats.averagePerActive > 0 ? (
                  <span>
                    {footerStats.perLabel}{" "}
                    <strong className="font-medium text-foreground">
                      {formatVal(footerStats.averagePerActive)}
                    </strong>
                  </span>
                ) : null}
                {footerStats.aboveBaselineCount != null && activeHourBaseline ? (
                  <span>
                    <strong className="font-medium text-foreground">
                      {footerStats.aboveBaselineCount}
                    </strong>{" "}
                    小时高于 30 天平均
                  </span>
                ) : null}
              </div>

              {chartType === "bar" && footerStats.hasWeekends ? (
                <span className="inline-flex items-center gap-1.5 text-[11px] text-muted-foreground">
                  <span
                    className="h-2.5 w-2.5 rounded-[3px] border border-border/70"
                    style={{ backgroundColor: "var(--chart-weekend)" }}
                    aria-hidden
                  />
                  <span>周末</span>
                </span>
              ) : null}
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}
