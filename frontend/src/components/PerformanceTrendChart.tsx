import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import type { CacheBucket, QuantileBucket, SeriesItem } from "../types";
import {
  fmtInt,
  fmtLatency,
  fmtPct,
  fmtSpeed,
  fmtTokensCompact,
  pickSeriesColor,
} from "../lib/format";
import { formatLocalYmd, formatShortCnDate, niceChartScale } from "../lib/visualStats";
import { isScrollHoverSuppressed, subscribeScrollStart } from "../lib/scrollHoverGuard";
import { SingleSelect } from "./FilterDropdown";
import { IconTrendUp } from "./Icons";

export type PerfMetric = "speed" | "ttft" | "cache";
type StatMode = "avg" | "p50" | "p95";
type CacheScaleMode = "auto" | "full";

interface PerformanceTrendChartProps {
  metric: PerfMetric;
  headerActions?: ReactNode;
  labels: string[];
  rawDates?: string[];
  granularity?: string;
  series: SeriesItem[];
  height?: number;
  loading?: boolean;
  pointClickHint?: string;
  onPointClick?: (index: number, rawDate?: string) => void;
}

const PAD_LEFT = 58;
const PAD_RIGHT = 16;
const PAD_TOP = 20;
const PAD_BOTTOM = 26;

const STAT_OPTIONS: { value: StatMode; label: string }[] = [
  { value: "avg", label: "加权均值" },
  { value: "p50", label: "P50 中位数" },
  { value: "p95", label: "P95" },
];

const CACHE_SCALE_OPTIONS: { value: CacheScaleMode; label: string }[] = [
  { value: "auto", label: "自适应轴" },
  { value: "full", label: "0–100%" },
];

interface Point {
  x: number;
  y: number;
}

function segmentedLinePath(points: (Point | null)[]): string {
  let d = "";
  let inSeg = false;
  for (const pt of points) {
    if (pt == null) {
      inSeg = false;
      continue;
    }
    d += inSeg
      ? ` L ${pt.x.toFixed(2)} ${pt.y.toFixed(2)}`
      : `M ${pt.x.toFixed(2)} ${pt.y.toFixed(2)}`;
    inSeg = true;
  }
  return d;
}

function segmentedGapBridges(points: (Point | null)[]): string {
  let d = "";
  let lastPt: Point | null = null;
  let lastIdx = -1;
  for (let i = 0; i < points.length; i++) {
    const pt = points[i];
    if (!pt) continue;
    if (lastPt && i - lastIdx > 1) {
      d += ` M ${lastPt.x.toFixed(2)} ${lastPt.y.toFixed(2)} L ${pt.x.toFixed(2)} ${pt.y.toFixed(2)}`;
    }
    lastPt = pt;
    lastIdx = i;
  }
  return d;
}

function segmentedBandPaths(highs: (Point | null)[], lows: (Point | null)[]): string[] {
  const paths: string[] = [];
  let hiSeg: Point[] = [];
  let loSeg: Point[] = [];
  const flush = () => {
    if (hiSeg.length >= 2) {
      const top = hiSeg
        .map((p, i) => `${i === 0 ? "M" : "L"} ${p.x.toFixed(2)} ${p.y.toFixed(2)}`)
        .join(" ");
      const bot = [...loSeg]
        .reverse()
        .map((p) => `L ${p.x.toFixed(2)} ${p.y.toFixed(2)}`)
        .join(" ");
      paths.push(`${top} ${bot} Z`);
    }
    hiSeg = [];
    loSeg = [];
  };
  for (let i = 0; i < highs.length; i++) {
    const h = highs[i];
    const l = lows[i];
    if (h != null && l != null) {
      hiSeg.push(h);
      loSeg.push(l);
    } else {
      flush();
    }
  }
  flush();
  return paths;
}

function statValue(bucket: QuantileBucket | null | undefined, mode: StatMode): number | null {
  if (!bucket) return null;
  const v = mode === "p50" ? bucket.p50 : mode === "p95" ? bucket.p95 : bucket.avg;
  return v != null && Number.isFinite(v) && v >= 0 ? v : null;
}

function cacheAutoDomain(values: number[]): { min: number; max: number; ticks: number[] } {
  if (values.length === 0) return { min: 0, max: 1, ticks: [0, 0.25, 0.5, 0.75, 1] };
  const lo = Math.min(...values);
  const hi = Math.max(...values);
  if (lo >= 0.85) {
    const min = Math.max(0, Math.floor((lo - 0.03) * 20) / 20);
    const max = 1;
    const step = (max - min) / 4;
    return { min, max, ticks: [0, 1, 2, 3, 4].map((i) => min + i * step) };
  }
  if (lo >= 0.5) {
    const min = Math.max(0, Math.floor((lo - 0.05) * 10) / 10);
    const max = Math.min(1, Math.ceil((hi + 0.02) * 10) / 10);
    const span = Math.max(0.1, max - min);
    return { min, max, ticks: [0, 1, 2, 3, 4].map((i) => min + (i * span) / 4) };
  }
  return { min: 0, max: 1, ticks: [0, 0.25, 0.5, 0.75, 1] };
}

export function PerformanceTrendChart({
  metric,
  headerActions,
  labels,
  rawDates,
  granularity = "1d",
  series,
  height = 228,
  loading = false,
  pointClickHint = "点击筛选该时段明细",
  onPointClick,
}: PerformanceTrendChartProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(640);
  const [statModes, setStatModes] = useState<{ speed: StatMode; ttft: StatMode }>({
    speed: "avg",
    ttft: "p50",
  });
  const [cacheScale, setCacheScale] = useState<CacheScaleMode>("auto");
  const [showCacheBars, setShowCacheBars] = useState(true);
  const [hidden, setHidden] = useState<Set<string>>(() => new Set());
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const todayStr = useMemo(() => formatLocalYmd(new Date()), []);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === "undefined") return undefined;
    const measure = () => {
      const next = Math.floor(el.clientWidth);
      if (next > 120) setWidth((prev) => (prev === next ? prev : next));
    };
    const obs = new ResizeObserver(measure);
    obs.observe(el);
    measure();
    return () => obs.disconnect();
  }, []);

  const activeStat: StatMode = metric === "ttft" ? statModes.ttft : statModes.speed;
  const count = labels.length;
  const plotW = Math.max(100, width - PAD_LEFT - PAD_RIGHT);
  const plotH = Math.max(100, height - PAD_TOP - PAD_BOTTOM);

  const meta =
    metric === "speed"
      ? {
          title: "生成速度趋势",
          badge: "越高越好",
          subtitle: "生成速度（不含 TTFT），按输出 token 加权 · 仅统计 ≥100 tok、≥250ms、≤1,000 tok/s 的请求；单系列显示 P25–P75 分布带",
        }
      : metric === "ttft"
        ? {
            title: "首字延迟趋势",
            badge: "越低越好",
            subtitle: "默认 P50 中位数以避免长尾拉偏；单系列显示 P25–P75 分布带",
          }
        : {
            title: "缓存命中率趋势",
            badge: "越高越好",
            subtitle: "缓存读取 ÷ 总输入 token；底层柱展示读取 / 写入 / 未命中构成",
          };

  const formatVal = (v: number) => {
    if (metric === "speed") return fmtSpeed(v);
    if (metric === "ttft") return fmtLatency(v);
    return fmtPct(v);
  };

  const formatTick = (v: number) => {
    if (metric === "speed") return `${Math.round(v)} tok/s`;
    if (metric === "ttft") return v >= 1000 ? `${(v / 1000).toFixed(1)}s` : `${Math.round(v)}ms`;
    return `${Math.round(v * 100)}%`;
  };

  const { availableSeries, emptyLabels } = useMemo(() => {
    const avail: Array<{
      item: SeriesItem;
      color: string;
      values: (number | null)[];
      quantiles: (QuantileBucket | null)[];
      cacheBuckets: (CacheBucket | null)[];
      summaryValue: number | null;
      sampleCount: number;
    }> = [];
    const empty: string[] = [];
    const usedColors = new Set<string>();

    series.forEach((item, idx) => {
      const color = pickSeriesColor(item.key, idx, usedColors);
      if (metric === "cache") {
        const cBuckets = item.perf?.cache.buckets ?? [];
        const fallback = item.valuesCache ?? [];
        const values = Array.from({ length: count }, (_, i) => {
          const v = cBuckets[i]?.rate ?? fallback[i];
          return v != null && Number.isFinite(v) ? v : null;
        });
        const hasAny = values.some((v) => v != null);
        if (!hasAny) {
          empty.push(item.label);
          return;
        }
        const summaryValue = item.perf?.cache.rate ?? null;
        avail.push({
          item,
          color,
          values,
          quantiles: [],
          cacheBuckets: cBuckets,
          summaryValue,
          sampleCount: item.perf?.cache.read ?? 0,
        });
      } else {
        const group = metric === "ttft" ? item.perf?.ttft : item.perf?.speed;
        const qBuckets = group?.buckets ?? [];
        const fallback = (metric === "ttft" ? item.valuesTtft : item.valuesSpeed) ?? [];
        const values = Array.from({ length: count }, (_, i) => {
          const v = qBuckets.length > 0 ? statValue(qBuckets[i], activeStat) : fallback[i];
          return v != null && Number.isFinite(v) && v >= 0 ? v : null;
        });
        const hasAny = values.some((v) => v != null);
        if (!hasAny) {
          empty.push(item.label);
          return;
        }
        const summaryValue =
          activeStat === "p50"
            ? group?.p50 ?? null
            : activeStat === "p95"
              ? group?.p95 ?? null
              : group?.avg ?? null;
        avail.push({
          item,
          color,
          values,
          quantiles: qBuckets,
          cacheBuckets: [],
          summaryValue,
          sampleCount: group?.count ?? 0,
        });
      }
    });
    return { availableSeries: avail, emptyLabels: empty };
  }, [series, metric, activeStat, count]);

  const visibleSeries = useMemo(
    () => availableSeries.filter((s) => !hidden.has(s.item.key)),
    [availableSeries, hidden],
  );

  const toggleSeries = (key: string) => {
    setHidden((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const { yMin, yMax, ticks } = useMemo(() => {
    const allVals: number[] = [];
    for (const s of visibleSeries) {
      for (let i = 0; i < count; i++) {
        const v = s.values[i];
        if (v != null) allVals.push(v);
        if (metric !== "cache" && visibleSeries.length === 1) {
          const q = s.quantiles[i];
          if (q?.p75 != null) allVals.push(q.p75);
        }
      }
    }
    if (metric === "cache") {
      if (cacheScale === "full") {
        return { yMin: 0, yMax: 1, ticks: [0, 0.25, 0.5, 0.75, 1] };
      }
      const d = cacheAutoDomain(allVals);
      return { yMin: d.min, yMax: d.max, ticks: d.ticks };
    }
    const peak = allVals.length > 0 ? Math.max(...allVals) : 1;
    const { top, ticks } = niceChartScale(peak);
    return { yMin: 0, yMax: top, ticks };
  }, [visibleSeries, count, metric, cacheScale]);

  const cacheAggBuckets = useMemo(() => {
    if (metric !== "cache" || !showCacheBars) return null;
    const buckets = Array.from({ length: count }, () => ({ read: 0, write: 0, other: 0, total: 0 }));
    let maxTotal = 0;
    for (const s of visibleSeries) {
      for (let i = 0; i < count; i++) {
        const b = s.cacheBuckets[i];
        if (!b) continue;
        buckets[i]!.read += b.read;
        buckets[i]!.write += b.write;
        buckets[i]!.other += b.other;
      }
    }
    for (const b of buckets) {
      b.total = b.read + b.write + b.other;
      if (b.total > maxTotal) maxTotal = b.total;
    }
    return maxTotal > 0 ? { buckets, maxTotal } : null;
  }, [metric, showCacheBars, visibleSeries, count]);

  const xAt = (i: number) =>
    count <= 1 ? PAD_LEFT + plotW / 2 : PAD_LEFT + (i / (count - 1)) * plotW;
  const yAt = (val: number) => {
    const span = Math.max(1e-6, yMax - yMin);
    const clamped = Math.max(yMin, Math.min(yMax, val));
    return PAD_TOP + plotH - ((clamped - yMin) / span) * plotH;
  };

  const singleRef = visibleSeries.length === 1 ? visibleSeries[0]!.summaryValue : null;

  const summary = useMemo(() => {
    let min: { value: number; label: string } | null = null;
    let max: { value: number; label: string } | null = null;
    let totalSamples = 0;
    for (const s of visibleSeries) {
      totalSamples += metric === "cache" ? 0 : s.sampleCount;
      for (let i = 0; i < count; i++) {
        const v = s.values[i];
        if (v == null) continue;
        const label = labels[i] ?? "";
        if (!min || v < min.value) min = { value: v, label };
        if (!max || v > max.value) max = { value: v, label };
      }
    }
    return { min, max, totalSamples };
  }, [visibleSeries, count, labels, metric]);

  const xTickIndices = useMemo(() => {
    if (count === 0) return [];
    const maxLabels = Math.max(2, Math.floor(plotW / 72));
    if (count <= maxLabels) return Array.from({ length: count }, (_, i) => i);
    const step = Math.ceil((count - 1) / (maxLabels - 1));
    const list: number[] = [];
    for (let i = 0; i < count; i += step) list.push(i);
    if (list[list.length - 1] !== count - 1) list.push(count - 1);
    return list;
  }, [count, plotW]);

  useEffect(() => subscribeScrollStart(() => setHoverIdx(null)), []);

  const handlePointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    if (count === 0 || isScrollHoverSuppressed()) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const relX = e.clientX - rect.left - PAD_LEFT;
    const ratio = Math.max(0, Math.min(1, relX / plotW));
    const idx = count <= 1 ? 0 : Math.round(ratio * (count - 1));
    setHoverIdx(idx);
  };

  const hoverInfo = useMemo(() => {
    if (hoverIdx == null || hoverIdx < 0 || hoverIdx >= count) return null;
    const rawDate = rawDates?.[hoverIdx];
    const label = rawDate ? formatShortCnDate(rawDate, todayStr) : labels[hoverIdx] ?? "";
    const items = visibleSeries
      .map((s) => ({
        key: s.item.key,
        label: s.item.label,
        color: s.color,
        value: s.values[hoverIdx],
        q: s.quantiles[hoverIdx] ?? null,
        c: s.cacheBuckets[hoverIdx] ?? null,
        baseline: s.summaryValue,
      }))
      .filter((it): it is typeof it & { value: number } => it.value != null);
    return { label, x: xAt(hoverIdx), items };
  }, [hoverIdx, count, rawDates, todayStr, labels, visibleSeries, plotW]);

  const barWidth = Math.max(6, Math.min(22, (plotW / Math.max(count, 1)) * 0.42));

  return (
    <div ref={containerRef} className="w-full select-none">
      <div className="mb-2 space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <h3 className="t-label">{meta.title}</h3>
              <span className="rounded bg-well-strong px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                {meta.badge}
              </span>
            </div>
            <p className="t-caption num">{meta.subtitle}</p>
          </div>
          <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-2">
            {headerActions}
            {metric === "cache" ? (
              <>
                <SingleSelect
                  ariaLabel="缓存 Y 轴范围"
                  className="w-[96px]"
                  align="right"
                  value={cacheScale}
                  onChange={(next) => setCacheScale(next === "full" ? "full" : "auto")}
                  options={CACHE_SCALE_OPTIONS}
                />
                <button
                  type="button"
                  onClick={() => setShowCacheBars((v) => !v)}
                  aria-pressed={showCacheBars}
                  className={`h-7 rounded-md px-2 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 ${
                    showCacheBars
                      ? "bg-well-strong text-foreground"
                      : "text-muted-foreground hover:bg-well-strong/60"
                  }`}
                >
                  构成柱
                </button>
              </>
            ) : (
              <SingleSelect
                ariaLabel="统计口径"
                className="w-[104px]"
                align="right"
                value={activeStat}
                onChange={(next) => {
                  const mode: StatMode = next === "p50" ? "p50" : next === "p95" ? "p95" : "avg";
                  setStatModes((prev) =>
                    metric === "ttft" ? { ...prev, ttft: mode } : { ...prev, speed: mode },
                  );
                }}
                options={STAT_OPTIONS}
              />
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
          {availableSeries.map((s) => {
            const isHidden = hidden.has(s.item.key);
            return (
              <button
                key={s.item.key}
                type="button"
                onClick={() => toggleSeries(s.item.key)}
                aria-pressed={!isHidden}
                title={`${s.item.label} · 点击显示或隐藏`}
                className={`inline-flex min-w-0 items-center gap-1.5 rounded-md px-1.5 py-0.5 text-[11px] outline-none transition-opacity focus-visible:ring-2 focus-visible:ring-primary/60 ${
                  isHidden ? "opacity-40 line-through" : "hover:bg-well-strong/80"
                }`}
              >
                <span
                  className="h-2 w-2 shrink-0 rounded-full"
                  style={{ backgroundColor: s.color }}
                  aria-hidden
                />
                <span className="max-w-36 truncate text-muted-foreground">{s.item.label}</span>
                {s.summaryValue != null ? (
                  <span className="num font-medium text-foreground">{formatVal(s.summaryValue)}</span>
                ) : null}
                {metric !== "cache" && s.sampleCount > 0 ? (
                  <span className="num text-[10px] text-muted-foreground">n={fmtInt(s.sampleCount)}</span>
                ) : null}
              </button>
            );
          })}
          {metric === "cache" && showCacheBars && cacheAggBuckets ? (
            <span className="ml-auto flex flex-wrap items-center gap-2 text-[10px] text-muted-foreground">
              <span className="inline-flex items-center gap-1">
                <span className="h-2 w-2 rounded-[2px] bg-primary/20" aria-hidden />读取
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="h-2 w-2 rounded-[2px] bg-warning/35" aria-hidden />写入
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="h-2 w-2 rounded-[2px] bg-muted-foreground/25" aria-hidden />未命中
              </span>
            </span>
          ) : null}
        </div>
      </div>

      {loading && count === 0 ? (
        <div className="skeleton w-full" style={{ height }} />
      ) : count === 0 || availableSeries.length === 0 ? (
        <div
          role="status"
          className="flex flex-col items-center justify-center gap-2 text-xs text-muted-foreground"
          style={{ height }}
        >
          <span
            aria-hidden="true"
            className="flex h-9 w-9 items-center justify-center rounded-lg bg-foreground/[0.05] text-muted-foreground"
          >
            <IconTrendUp size={16} />
          </span>
          <span>
            所选范围内暂无符合条件的{metric === "speed" ? "生成速度" : metric === "ttft" ? "首字延迟" : "缓存"}采样
          </span>
        </div>
      ) : (
        <>
          <div className="relative">
            <svg
              width={width}
              height={height}
              className={onPointClick ? "cursor-pointer overflow-visible" : "overflow-visible"}
              onPointerMove={handlePointerMove}
              onPointerLeave={() => setHoverIdx(null)}
              onClick={() => {
                if (hoverIdx != null && onPointClick) {
                  onPointClick(hoverIdx, rawDates?.[hoverIdx]);
                }
              }}
            >
              {ticks.map((tick, idx) => {
                const y = yAt(tick);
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
                      {formatTick(tick)}
                    </text>
                  </g>
                );
              })}

              {metric === "cache" && cacheAggBuckets
                ? cacheAggBuckets.buckets.map((b, i) => {
                    if (b.total <= 0) return null;
                    const maxBarH = plotH * 0.48;
                    const scale = maxBarH / cacheAggBuckets.maxTotal;
                    const hRead = b.read * scale;
                    const hWrite = b.write * scale;
                    const hOther = b.other * scale;
                    const x = xAt(i) - barWidth / 2;
                    const base = PAD_TOP + plotH;
                    return (
                      <g key={`cbar-${i}`} pointerEvents="none">
                        {hRead > 0 ? (
                          <rect
                            x={x}
                            y={base - hRead}
                            width={barWidth}
                            height={hRead}
                            className="fill-primary/20"
                          />
                        ) : null}
                        {hWrite > 0 ? (
                          <rect
                            x={x}
                            y={base - hRead - hWrite}
                            width={barWidth}
                            height={hWrite}
                            className="fill-warning/35"
                          />
                        ) : null}
                        {hOther > 0 ? (
                          <rect
                            x={x}
                            y={base - hRead - hWrite - hOther}
                            width={barWidth}
                            height={hOther}
                            className="fill-muted-foreground/25"
                          />
                        ) : null}
                      </g>
                    );
                  })
                : null}

              {singleRef != null ? (
                <g pointerEvents="none">
                  <line
                    x1={PAD_LEFT}
                    x2={width - PAD_RIGHT}
                    y1={yAt(singleRef)}
                    y2={yAt(singleRef)}
                    stroke={visibleSeries[0]!.color}
                    strokeOpacity={0.5}
                    strokeDasharray="4 3"
                  />
                </g>
              ) : null}

              {metric !== "cache" && visibleSeries.length === 1
                ? (() => {
                    const s = visibleSeries[0]!;
                    const highs = Array.from({ length: count }, (_, i) => {
                      const p75 = s.quantiles[i]?.p75;
                      return p75 != null ? { x: xAt(i), y: yAt(p75) } : null;
                    });
                    const lows = Array.from({ length: count }, (_, i) => {
                      const p25 = s.quantiles[i]?.p25;
                      return p25 != null ? { x: xAt(i), y: yAt(p25) } : null;
                    });
                    return segmentedBandPaths(highs, lows).map((d, idx) => (
                      <path
                        key={`band-${idx}`}
                        d={d}
                        fill={s.color}
                        fillOpacity={0.14}
                        pointerEvents="none"
                      />
                    ));
                  })()
                : null}

              {visibleSeries.map((s) => {
                const pts: (Point | null)[] = Array.from({ length: count }, (_, i) => {
                  const v = s.values[i];
                  return v != null ? { x: xAt(i), y: yAt(v) } : null;
                });
                const d = segmentedLinePath(pts);
                const gapD = segmentedGapBridges(pts);
                return (
                  <g key={`series-${s.item.key}`}>
                    {gapD ? (
                      <path
                        d={gapD}
                        fill="none"
                        stroke={s.color}
                        strokeOpacity={0.35}
                        strokeWidth={1.35}
                        strokeDasharray="3 3"
                        pointerEvents="none"
                      />
                    ) : null}
                    {d ? (
                      <path
                        d={d}
                        fill="none"
                        stroke={s.color}
                        strokeWidth={2}
                        strokeLinejoin="round"
                        strokeLinecap="round"
                      />
                    ) : null}
                    {pts.map((pt, i) => {
                      if (!pt) return null;
                      const active = hoverIdx === i;
                      return (
                        <circle
                          key={`dot-${s.item.key}-${i}`}
                          cx={pt.x}
                          cy={pt.y}
                          r={active ? 4.2 : 2.8}
                          fill={s.color}
                          stroke="hsl(var(--card))"
                          strokeWidth={active ? 1.8 : 1.2}
                        />
                      );
                    })}
                  </g>
                );
              })}

              {hoverInfo ? (
                <line
                  x1={hoverInfo.x}
                  x2={hoverInfo.x}
                  y1={PAD_TOP}
                  y2={PAD_TOP + plotH}
                  stroke="hsl(var(--primary))"
                  strokeOpacity={0.5}
                  strokeDasharray="3 2"
                  pointerEvents="none"
                />
              ) : null}

              {xTickIndices.map((i) => (
                <text
                  key={`x-${i}`}
                  x={xAt(i)}
                  y={height - 6}
                  textAnchor="middle"
                  fontSize={10}
                  fill="hsl(var(--muted-foreground))"
                  className="num"
                >
                  {(() => {
                    const raw = labels[i] ?? "";
                    if (granularity === "1h" && !raw.includes("-")) {
                      const match = /^(\d{2}):00$/.exec(raw);
                      if (match) return `${Number(match[1])}时`;
                    }
                    return raw;
                  })()}
                </text>
              ))}
            </svg>

            {hoverInfo ? (
              <div
                className="pointer-events-none absolute top-2 z-20 min-w-[205px] rounded-xl border border-border bg-popover px-3 py-2 text-xs shadow-panel"
                style={{
                  left:
                    hoverInfo.x > width * 0.62
                      ? undefined
                      : Math.min(hoverInfo.x + 14, width - 220),
                  right:
                    hoverInfo.x > width * 0.62
                      ? Math.max(width - hoverInfo.x + 14, 8)
                      : undefined,
                }}
              >
                <div className="mb-1.5 flex items-center justify-between gap-4 border-b border-border/60 pb-1">
                  <span className="num font-medium text-foreground">{hoverInfo.label}</span>
                  <span className="text-[10px] text-muted-foreground">
                    {metric === "cache"
                      ? "缓存命中率"
                      : activeStat === "p50"
                        ? "P50 中位数"
                        : activeStat === "p95"
                          ? "P95"
                          : "加权均值"}
                  </span>
                </div>
                {hoverInfo.items.length === 0 ? (
                  <div className="text-[11px] text-muted-foreground">该时段无有效采样</div>
                ) : (
                  <div className="space-y-1.5">
                    {hoverInfo.items.slice(0, 6).map((it) => {
                      const deltaPct =
                        it.baseline != null && it.baseline > 0 && metric !== "cache"
                          ? ((it.value - it.baseline) / it.baseline) * 100
                          : null;
                      return (
                        <div key={it.key} className="space-y-0.5 text-[11px]">
                          <div className="flex items-center justify-between gap-3">
                            <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
                              <span
                                className="h-2 w-2 shrink-0 rounded-full"
                                style={{ backgroundColor: it.color }}
                              />
                              <span className="truncate">{it.label}</span>
                            </span>
                            <span className="num font-semibold text-foreground">
                              {formatVal(it.value)}
                              {deltaPct != null && Math.abs(deltaPct) >= 1 ? (
                                <span className="ml-1 text-[10px] font-normal text-muted-foreground">
                                  ({deltaPct > 0 ? "+" : ""}
                                  {deltaPct.toFixed(0)}%)
                                </span>
                              ) : null}
                            </span>
                          </div>
                          {it.q ? (
                            <div className="num pl-3.5 text-[10px] text-muted-foreground">
                              P50 {it.q.p50 != null ? formatVal(it.q.p50) : "—"} · P95{" "}
                              {it.q.p95 != null ? formatVal(it.q.p95) : "—"} · n={fmtInt(it.q.n)}
                            </div>
                          ) : it.c ? (
                            <div className="num pl-3.5 text-[10px] text-muted-foreground">
                              读 {fmtTokensCompact(it.c.read)} · 写 {fmtTokensCompact(it.c.write)} · 未{" "}
                              {fmtTokensCompact(it.c.other)}
                            </div>
                          ) : null}
                        </div>
                      );
                    })}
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

          <div className="num mt-2 flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-[11px] text-muted-foreground">
            <div className="flex flex-wrap items-center gap-x-3.5 gap-y-1">
              {summary.max ? (
                <span>
                  最高{" "}
                  <strong className="font-medium text-foreground">
                    {summary.max.label} · {formatVal(summary.max.value)}
                  </strong>
                </span>
              ) : null}
              {summary.min ? (
                <span>
                  最低{" "}
                  <strong className="font-medium text-foreground">
                    {summary.min.label} · {formatVal(summary.min.value)}
                  </strong>
                </span>
              ) : null}
              {metric !== "cache" && summary.totalSamples > 0 ? (
                <span>
                  样本 <strong className="font-medium text-foreground">{fmtInt(summary.totalSamples)}</strong> 条
                </span>
              ) : null}
            </div>
            {emptyLabels.length > 0 ? (
              <span className="text-[10.5px] text-muted-foreground/85">
                已隐藏无{metric === "cache" ? "输入" : "耗时"}数据：{emptyLabels.join("、")}
              </span>
            ) : null}
          </div>
        </>
      )}
    </div>
  );
}
