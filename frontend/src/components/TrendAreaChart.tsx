import { useEffect, useMemo, useRef, useState } from "react";
import type { Currency, MetricMode, SeriesItem } from "../types";
import { fmtMoney, fmtTokensCompact, seriesColor, toolColor } from "../lib/format";

interface TrendAreaChartProps {
  labels: string[];
  rawDates?: string[];
  series: SeriesItem[];
  metric: MetricMode;
  currency: Currency;
  fxRate: number;
  height?: number;
  loading?: boolean;
  pointClickHint?: string;
  onPointClick?: (index: number, rawDate?: string) => void;
  /** Optional measured card height; chart uses its available plot area, not this whole height. */
  matchHeight?: number;
}

type ChartMode = "overlay" | "stack";

interface Point {
  x: number;
  y: number;
}

const CHART_MODE_STORAGE = "dm_chart_mode";
const PAD_LEFT = 54;
const PAD_RIGHT = 14;
const PAD_TOP = 14;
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

function niceMax(maxVal: number): { top: number; ticks: number[] } {
  if (!(maxVal > 0)) return { top: 1, ticks: [0, 1] };
  const rawStep = maxVal / 4;
  const mag = 10 ** Math.floor(Math.log10(rawStep));
  const norm = rawStep / mag;
  const step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10) * mag;
  const ticks: number[] = [];
  for (let v = 0; v <= maxVal + step * 0.001; v += step) {
    ticks.push(v);
  }
  if (ticks[ticks.length - 1]! < maxVal) {
    ticks.push(ticks[ticks.length - 1]! + step);
  }
  return { top: ticks[ticks.length - 1] || maxVal, ticks };
}

export function TrendAreaChart({
  labels,
  rawDates,
  series,
  metric,
  currency,
  fxRate,
  height,
  loading = false,
  pointClickHint = "点击筛选该时段明细",
  onPointClick,
  matchHeight,
}: TrendAreaChartProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const legendRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 640, legendHeight: 44 });
  const [mode, setMode] = useState<ChartMode>(readInitialMode);
  const [hidden, setHidden] = useState<Set<string>>(() => new Set());
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  useEffect(() => {
    const container = containerRef.current;
    const legend = legendRef.current;
    if (!container || !legend || typeof ResizeObserver === "undefined") return undefined;
    const measure = () => {
      const width = Math.floor(container.clientWidth);
      if (width > 120) setSize({ width, legendHeight: Math.ceil(legend.getBoundingClientRect().height) });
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
      ? Math.max(180, Math.min(matchHeight - size.legendHeight - 32, 320))
      : height != null
        ? Math.max(150, height)
        : Math.max(190, Math.min(Math.round(width * 0.24), 240));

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

  const visibleSeries = useMemo(
    () =>
      series
        .map((item, idx) => ({
          ...item,
          color: toolColor(item.key) ?? seriesColor(item.key, idx),
          data: metric === "cost" ? item.valuesCost : item.values,
        }))
        .filter((item) => !hidden.has(item.key)),
    [series, metric, hidden],
  );

  const count = labels.length;
  const plotW = Math.max(100, width - PAD_LEFT - PAD_RIGHT);
  const plotH = Math.max(80, plotHeight - PAD_TOP - PAD_BOTTOM);

  const { maxVal, ticks, layers } = useMemo(() => {
    if (count === 0 || visibleSeries.length === 0) {
      return { maxVal: 1, ticks: [0, 1], layers: [] };
    }
    let peak = 0;
    const cumulative = new Array<number>(count).fill(0);
    const stackedTops: number[][] = [];
    const stackedBottoms: number[][] = [];

    for (const s of visibleSeries) {
      const bottom = [...cumulative];
      const top = new Array<number>(count);
      for (let i = 0; i < count; i++) {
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

    const { top, ticks: yTicks } = niceMax(peak);
    const xAt = (i: number) =>
      count === 1 ? PAD_LEFT + plotW / 2 : PAD_LEFT + (i / (count - 1)) * plotW;
    const yAt = (v: number) => PAD_TOP + plotH - (v / top) * plotH;
    const yZero = PAD_TOP + plotH;

    const computedLayers = visibleSeries.map((s, sIdx) => {
      const topPts: Point[] = [];
      const bottomPts: Point[] = [];
      for (let i = 0; i < count; i++) {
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
  }, [count, visibleSeries, mode, plotW, plotH]);

  const formatVal = (v: number) =>
    metric === "cost" ? fmtMoney(v, currency, fxRate) : fmtTokensCompact(v);

  const xAt = (i: number) =>
    count <= 1 ? PAD_LEFT + plotW / 2 : PAD_LEFT + (i / (count - 1)) * plotW;

  const xTickIndices = useMemo(() => {
    if (count === 0) return [];
    const maxLabels = Math.max(2, Math.floor(plotW / 68));
    if (count <= maxLabels) return Array.from({ length: count }, (_, i) => i);
    const step = Math.ceil((count - 1) / (maxLabels - 1));
    const list: number[] = [];
    for (let i = 0; i < count; i += step) list.push(i);
    if (list[list.length - 1] !== count - 1) list.push(count - 1);
    return list;
  }, [count, plotW]);

  const handlePointerMove = (event: React.MouseEvent<SVGSVGElement>) => {
    if (count === 0) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const relX = event.clientX - rect.left - PAD_LEFT;
    const ratio = Math.max(0, Math.min(1, relX / plotW));
    const idx = count === 1 ? 0 : Math.round(ratio * (count - 1));
    setHoverIdx(idx);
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
    return {
      label: rawDates?.[hoverIdx] ?? labels[hoverIdx] ?? "",
      total,
      items,
      x: xAt(hoverIdx),
    };
  }, [hoverIdx, count, visibleSeries, rawDates, labels, plotW]);

  return (
    <div ref={containerRef} className="w-full select-none">
      <div ref={legendRef} className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {series.map((s, idx) => {
            const isHidden = hidden.has(s.key);
            const color = toolColor(s.key) ?? seriesColor(s.key, idx);
            return (
              <button
                key={s.key}
                type="button"
                onClick={() => toggleSeries(s.key)}
                aria-pressed={!isHidden}
                title={`${s.label} · 点击显示或隐藏`}
                className={`inline-flex min-w-0 items-center gap-1.5 rounded-md border px-2 py-1 text-[11px] outline-none transition-colors focus-visible:ring-2 focus-visible:ring-primary/60 ${
                  isHidden
                    ? "border-border/50 text-muted-foreground/45 line-through"
                    : "border-border/70 bg-background text-muted-foreground hover:bg-secondary/50 hover:text-foreground"
                }`}
              >
                <span className="h-3.5 w-1.5 shrink-0 rounded-sm" style={{ backgroundColor: color }} aria-hidden />
                <span className="max-w-40 truncate">{s.label}</span>
              </button>
            );
          })}
        </div>

        <div className="inline-flex rounded-md bg-secondary/70 p-0.5 text-[11px]">
          <button
            type="button"
            onClick={() => changeMode("stack")}
            className={
              mode === "stack"
                ? "rounded px-2 py-0.5 font-medium bg-card text-foreground shadow-sm"
                : "rounded px-2 py-0.5 text-muted-foreground hover:text-foreground"
            }
          >
            堆叠
          </button>
          <button
            type="button"
            onClick={() => changeMode("overlay")}
            className={
              mode === "overlay"
                ? "rounded px-2 py-0.5 font-medium bg-card text-foreground shadow-sm"
                : "rounded px-2 py-0.5 text-muted-foreground hover:text-foreground"
            }
          >
            非堆叠
          </button>
        </div>
      </div>

      {loading ? (
        <div className="skeleton w-full" style={{ height: plotHeight }} />
      ) : count === 0 || series.length === 0 ? (
        <div
          className="flex items-center justify-center rounded-md border border-dashed border-border/60 text-xs text-muted-foreground"
          style={{ height: plotHeight }}
        >
          所选范围内暂无趋势数据
        </div>
      ) : (
        <div className="relative">
          <svg
            width={width}
            height={plotHeight}
            className={onPointClick ? "cursor-pointer overflow-visible" : "overflow-visible"}
            onMouseMove={handlePointerMove}
            onMouseLeave={() => setHoverIdx(null)}
            onClick={() => {
              if (hoverIdx != null && onPointClick) {
                onPointClick(hoverIdx, rawDates?.[hoverIdx]);
              }
            }}
          >
            {/* Grid lines & Y axis */}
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
                    strokeOpacity={idx === 0 ? 0.85 : 0.4}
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
                    {formatVal(tick)}
                  </text>
                </g>
              );
            })}

            {/* Area fills */}
            {layers.map((layer) => (
              <path
                key={`area-${layer.key}`}
                d={layer.areaPath}
                fill={layer.color}
                fillOpacity={mode === "stack" ? 0.24 : 0.08}
              />
            ))}

            {/* Curves */}
            {layers.map((layer) => (
              <path
                key={`line-${layer.key}`}
                d={layer.linePath}
                fill="none"
                stroke={layer.color}
                strokeWidth={1.85}
              />
            ))}

            {/* Hover vertical guide & dots */}
            {hoverDetails && hoverIdx != null ? (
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

            {/* X axis labels */}
            {xTickIndices.map((i) => (
              <text
                key={`x-${i}`}
                x={xAt(i)}
                y={plotHeight - 6}
                textAnchor="middle"
                fontSize={10}
                fill="hsl(var(--muted-foreground))"
                className="num"
              >
                {labels[i]}
              </text>
            ))}
          </svg>

          {hoverDetails ? (
            <div
              className="pointer-events-none absolute top-2 z-20 min-w-[175px] rounded-md border border-border bg-card/95 px-3 py-2 text-xs shadow-panel backdrop-blur-sm"
              style={{
                left: hoverDetails.x > width * 0.62 ? undefined : Math.min(hoverDetails.x + 14, width - 190),
                right: hoverDetails.x > width * 0.62 ? Math.max(width - hoverDetails.x + 14, 8) : undefined,
              }}
            >
              <div className="mb-1.5 flex items-center justify-between gap-4 border-b border-border/60 pb-1">
                <span className="font-medium text-foreground num">{hoverDetails.label}</span>
                <span className="font-semibold text-foreground num">{formatVal(hoverDetails.total)}</span>
              </div>
              {hoverDetails.items.length === 0 ? (
                <div className="text-[11px] text-muted-foreground">无消耗</div>
              ) : (
                <div className="space-y-1">
                  {hoverDetails.items.slice(0, 6).map((item) => (
                    <div key={item.key} className="flex items-center justify-between gap-3 text-[11px]">
                      <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
                        <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: item.color }} />
                        <span className="truncate">{item.label}</span>
                      </span>
                      <span className="num font-medium text-foreground">{formatVal(item.value)}</span>
                    </div>
                  ))}
                </div>
              )}
              {onPointClick ? (
                <div className="mt-1.5 border-t border-border/50 pt-1 text-[10px] text-muted-foreground">
                  {pointClickHint}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}
