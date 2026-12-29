import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { isScrollHoverSuppressed, subscribeScrollStart } from "../lib/scrollHoverGuard";
import {
  computeWeekendSpans,
  formatLocalYmd,
  formatShortCnDate,
  niceChartScale,
  topRoundedBarPath,
} from "../lib/visualStats";

export interface TrendBarSeries {
  key: string;
  label: string;
  color: string;
  data: number[];
}

interface TrendBarPlotProps {
  width: number;
  height: number;
  labels: string[];
  rawDates?: string[];
  granularity: "1h" | "2h" | "3h" | "1d";
  visibleSeries: TrendBarSeries[];
  begunHours?: number;
  hourBaseline?: number[];
  dailyAverageLine: number | null;
  peakIndex: number;
  peakValue: number;
  hoverIdx: number | null;
  highlightSeriesKey?: string | null;
  motion: PlotMotion;
  onPointerMove: React.PointerEventHandler<SVGSVGElement>;
  onPointerLeave: () => void;
  onPointClick?: (index: number, rawDate?: string) => void;
  formatVal: (v: number) => string;
}

const PAD_LEFT = 54;
const PAD_RIGHT = 14;
const PAD_TOP = 24;
const PAD_BOTTOM = 24;

export function usePlotHover(count: number, plotW: number, bar: boolean, areaCount: number) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const last = useRef<number | null>(null);
  const frame = useRef<number | null>(null);
  const clientX = useRef(0);

  const clear = () => {
    if (frame.current != null) cancelAnimationFrame(frame.current);
    frame.current = null;
    if (last.current == null) return;
    last.current = null;
    setHoverIdx(null);
  };

  useLayoutEffect(() => {
    clear();
    const unsubscribe = subscribeScrollStart(clear);
    return () => {
      unsubscribe();
      if (frame.current != null) cancelAnimationFrame(frame.current);
      frame.current = null;
    };
  }, [count, plotW, bar, areaCount]);

  const move = (event: React.PointerEvent<SVGSVGElement>) => {
    if (!count || isScrollHoverSuppressed()) return;
    clientX.current = event.clientX;
    if (frame.current != null) return;
    const svg = event.currentTarget;
    frame.current = requestAnimationFrame(() => {
      frame.current = null;
      if (isScrollHoverSuppressed()) return;
      const x = clientX.current - svg.getBoundingClientRect().left - PAD_LEFT;
      if (bar && (x < 0 || x > plotW)) {
        clear();
        return;
      }
      const ratio = Math.max(0, Math.min(1, x / plotW));
      const index = bar
        ? Math.min(count - 1, Math.floor(ratio * count))
        : Math.min(areaCount - 1, Math.round(ratio * (count - 1)));
      if (index === last.current) return;
      last.current = index;
      setHoverIdx(index);
    });
  };
  return { hoverIdx, move, clear };
}

export interface PlotMotion {
  intent: string;
  structure: string;
  aligned: boolean;
}

// Solve x(t) for cubic-bezier(0.22, 1, 0.36, 1), then evaluate y(t).
function ease(progress: number) {
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 12; i++) {
    const t = (lo + hi) / 2;
    const inv = 1 - t;
    if (0.66 * t * inv * inv + 1.08 * t * t * inv + t * t * t < progress) lo = t;
    else hi = t;
  }
  const t = (lo + hi) / 2;
  const inv = 1 - t;
  return 1 - inv * inv * inv;
}

export interface PlotSeries {
  key: string;
  color: string;
  pixels: number[];
}

// Only this SVG group renders animation frames. The last painted geometry is also
// the starting point of an interrupted tween, never the previous destination.
export function AnimatedPlot({ target, motion, children }: {
  target: PlotSeries[];
  motion: PlotMotion;
  children: (series: PlotSeries[]) => ReactNode;
}) {
  const [painted, setPainted] = useState(target);
  const previous = useRef({ motion, children });
  const [outgoing, setOutgoing] = useState<ReactNode>(null);
  const oldGroup = useRef<SVGGElement>(null);

  useLayoutEffect(() => {
    const before = previous.current;
    previous.current = { motion, children };
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
    setOutgoing(null);
    if (before.motion.intent === motion.intent || document.hidden || reduced.matches) {
      setPainted(target);
      return;
    }

    let frame = 0;
    const finish = () => {
      cancelAnimationFrame(frame);
      setPainted(target);
      setOutgoing(null);
    };
    const onVisibility = () => { if (document.hidden) finish(); };
    document.addEventListener("visibilitychange", onVisibility);
    reduced.addEventListener("change", finish);
    if (!motion.aligned || before.motion.structure !== motion.structure) {
      setOutgoing(before.children(painted));
      setPainted(target);
    } else {
      const start = performance.now();
      const tick = (now: number) => {
        const elapsed = now - start;
        if (elapsed >= 190) {
          setPainted(target);
          return;
        }
        const t = ease(Math.max(0, elapsed / 190));
        setPainted(target.map((row, i) => {
          const from = painted[i]!.pixels;
          return {
            ...row,
            pixels: row.pixels.map((v, j) => from[j]! + (v - from[j]!) * t),
          };
        }));
        frame = requestAnimationFrame(tick);
      };
      frame = requestAnimationFrame(tick);
    }
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("visibilitychange", onVisibility);
      reduced.removeEventListener("change", finish);
    };
  }, [target, motion]);

  useLayoutEffect(() => {
    if (!outgoing || !oldGroup.current) return;
    const fade = oldGroup.current.animate([{ opacity: 0.55 }, { opacity: 0 }], {
      duration: 160, easing: "cubic-bezier(0.22, 1, 0.36, 1)", fill: "both",
    });
    fade.onfinish = () => setOutgoing(null);
    return () => fade.cancel();
  }, [outgoing]);

  return (
    <g pointerEvents="none">
      {outgoing && <g aria-hidden="true" ref={oldGroup}>{outgoing}</g>}
      <g key={outgoing ? motion.intent : "stable"} className={outgoing ? "tp-plot-crossfade" : undefined}>
        {children(painted)}
      </g>
    </g>
  );
}

export function TrendBarPlot({
  width,
  height,
  labels,
  rawDates,
  granularity,
  visibleSeries,
  begunHours,
  hourBaseline,
  dailyAverageLine,
  peakIndex,
  peakValue,
  hoverIdx,
  highlightSeriesKey = null,
  motion,
  onPointerMove,
  onPointerLeave,
  onPointClick,
  formatVal,
}: TrendBarPlotProps) {
  const count = labels.length;
  const plotW = Math.max(100, width - PAD_LEFT - PAD_RIGHT);
  const plotH = Math.max(80, height - PAD_TOP - PAD_BOTTOM);
  const slot = count > 0 ? plotW / count : plotW;
  const barW = Math.max(2, Math.min(slot * 0.68, 22));
  const todayStr = useMemo(() => formatLocalYmd(new Date()), []);

  const { maxVal, ticks, bars } = useMemo(() => {
    let rawMax = peakValue;
    if (dailyAverageLine && dailyAverageLine > rawMax) rawMax = dailyAverageLine;
    if (hourBaseline) {
      for (let i = 0; i < count; i++) {
        const b = hourBaseline[i] ?? 0;
        if (b > rawMax) rawMax = b;
      }
    }
    const { top, ticks: scaleTicks } = niceChartScale(rawMax);
    const bars = visibleSeries.map(({ key, color, data }) => ({
      key,
      color,
      pixels: Array.from({ length: count }, (_, i) => Math.max(0, data[i] ?? 0) / top * plotH),
    }));
    return { maxVal: top, ticks: scaleTicks, bars };
  }, [count, peakValue, dailyAverageLine, hourBaseline, visibleSeries, plotH]);

  const yAt = (v: number) => PAD_TOP + plotH - (v / maxVal) * plotH;

  const weekendSpans = useMemo(
    () => (granularity === "1d" ? computeWeekendSpans(rawDates) : []),
    [granularity, rawDates],
  );

  const xTicks = useMemo(() => {
    if (count === 0) return [] as { i: number; text: string; strong: boolean }[];
    if (granularity === "1h" && count === 24 && !labels[0]?.includes("-")) {
      return [0, 3, 6, 9, 12, 15, 18, 21].map((i) => ({
        i,
        text: `${i}时`,
        strong: false,
      }));
    }
    const minLabelW = granularity === "1d" ? 64 : 96;
    const maxLabels = Math.max(2, Math.floor(plotW / minLabelW));
    const indices: number[] = [];
    if (count <= maxLabels) {
      for (let i = 0; i < count; i++) indices.push(i);
    } else {
      const step = Math.ceil((count - 1) / (maxLabels - 1));
      for (let i = 0; i < count; i += step) indices.push(i);
      const last = indices[indices.length - 1];
      if (last !== count - 1) {
        if (last != null && indices.length > 1 && (count - 1 - last) * slot < minLabelW * 0.85) {
          indices.pop();
        }
        indices.push(count - 1);
      }
    }
    return indices.map((i) => {
      const raw = rawDates?.[i];
      const isToday = granularity === "1d" && raw === todayStr;
      const text =
        granularity === "1d" && raw ? formatShortCnDate(raw, todayStr) : (labels[i] ?? "");
      return { i, text, strong: isToday };
    });
  }, [count, granularity, labels, plotW, rawDates, todayStr]);

  const nowX =
    begunHours != null && begunHours > 0 && begunHours < count
      ? PAD_LEFT + begunHours * slot
      : null;

  const peakColCenterX = PAD_LEFT + peakIndex * slot + slot / 2;
  const peakTopY = Math.max(12, yAt(peakValue) - 6);

  return (
    <svg
      width={width}
      height={height}
      className={onPointClick ? "cursor-pointer overflow-visible" : "overflow-visible"}
      onPointerMove={onPointerMove}
      onPointerLeave={onPointerLeave}
      onClick={() => {
        if (hoverIdx != null && onPointClick) {
          onPointClick(hoverIdx, rawDates?.[hoverIdx]);
        }
      }}
    >
      {/* Weekend shaded bands (daily view) */}
      {weekendSpans.map((span) => (
        <rect
          key={`wk-${span.fromIdx}`}
          x={PAD_LEFT + span.fromIdx * slot}
          y={PAD_TOP}
          width={(span.toIdx - span.fromIdx + 1) * slot}
          height={plotH}
          rx={4}
          fill="var(--chart-weekend)"
        />
      ))}

      {/* Hover full-column highlight */}
      {hoverIdx != null && hoverIdx >= 0 && hoverIdx < count ? (
        <rect
          x={PAD_LEFT + hoverIdx * slot}
          y={PAD_TOP}
          width={slot}
          height={plotH}
          rx={4}
          fill="var(--chart-hover)"
          pointerEvents="none"
        />
      ) : null}

      {/* Grid lines & Y axis */}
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
              strokeOpacity={idx === 0 ? 0.78 : 0.26}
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

      {/* Daily average reference line */}
      {dailyAverageLine != null && dailyAverageLine > 0 && granularity === "1d" ? (
        <line
          x1={PAD_LEFT}
          x2={width - PAD_RIGHT}
          y1={yAt(dailyAverageLine)}
          y2={yAt(dailyAverageLine)}
          stroke="hsl(var(--muted-foreground))"
          strokeOpacity={0.62}
          strokeWidth={1.25}
          strokeDasharray="4 3"
          pointerEvents="none"
        />
      ) : null}

      {/* Stacked rounded bar columns */}
      <AnimatedPlot target={bars} motion={motion}>
        {(series) => Array.from({ length: count }, (_, i) => {
          let total = 0;
          let n = 0;
          for (const row of series) {
            const h = row.pixels[i]!;
            if (h > 0) {
              total += h;
              n++;
            }
          }
          if (!n) return null;
          const height = Math.min(plotH, Math.max(2.5, total));
          const gap = height > n * 3.5 ? 1.5 : height > n * 1.8 ? 0.8 : 0;
          const scale = Math.max(1, height - gap * (n - 1)) / total;
          const x = PAD_LEFT + i * slot + (slot - barW) / 2;
          let cursor = PAD_TOP + plotH;
          const colOpacity = hoverIdx == null || hoverIdx === i ? 1 : 0.42;
          return (
            <g
              key={i}
              style={{ opacity: colOpacity, transition: "opacity 140ms var(--ease-out)" }}
            >
              {series.map((row) => {
                const h = row.pixels[i]! * scale;
                if (h <= 0) return null;
                const y = cursor - h;
                cursor = y - gap;
                n--;
                const segOpacity =
                  highlightSeriesKey == null || highlightSeriesKey === row.key ? 1 : 0.25;
                const segStyle = {
                  opacity: segOpacity,
                  transition: "opacity 140ms var(--ease-out)",
                };
                return n === 0 ? (
                  <path
                    key={row.key}
                    d={topRoundedBarPath(x, y, barW, h, Math.min(3, barW / 2))}
                    fill={row.color}
                    style={segStyle}
                  />
                ) : (
                  <rect
                    key={row.key}
                    x={x}
                    y={y}
                    width={barW}
                    height={h}
                    fill={row.color}
                    style={segStyle}
                  />
                );
              })}
            </g>
          );
        })}
      </AnimatedPlot>

      {/* 30-day per-hour step baseline ticks (Today view across all 24h slots) */}
      {hourBaseline && hourBaseline.length === count
        ? hourBaseline.map((avgVal, i) => {
            if (!(avgVal > 0)) return null;
            const y = yAt(avgVal);
            const inset = Math.max(1.5, slot * 0.14);
            return (
              <line
                key={`hb-${i}`}
                x1={PAD_LEFT + i * slot + inset}
                x2={PAD_LEFT + (i + 1) * slot - inset}
                y1={y}
                y2={y}
                stroke="hsl(var(--muted-foreground))"
                strokeOpacity={0.72}
                strokeWidth={1.5}
                strokeLinecap="round"
                pointerEvents="none"
              />
            );
          })
        : null}

      {/* Vertical "Now" boundary line for Today view */}
      {nowX != null ? (
        <g pointerEvents="none">
          <line
            x1={nowX}
            x2={nowX}
            y1={PAD_TOP - 6}
            y2={PAD_TOP + plotH}
            stroke="hsl(var(--muted-foreground))"
            strokeOpacity={0.55}
            strokeWidth={1}
            strokeDasharray="2.5 2.5"
          />
          <text
            x={Math.max(PAD_LEFT + 18, nowX - 5)}
            y={PAD_TOP - 8}
            textAnchor="end"
            fontSize={10}
            fill="hsl(var(--muted-foreground))"
          >
            现在
          </text>
        </g>
      ) : null}

      {/* Peak callout directly above tallest column */}
      {peakValue > 0 ? (
        <text
          x={peakColCenterX}
          y={peakTopY}
          textAnchor="middle"
          fontSize={10.5}
          fontWeight={600}
          fill="hsl(var(--foreground))"
          className="num"
          pointerEvents="none"
        >
          {formatVal(peakValue)}
        </text>
      ) : null}

      {/* X axis tick labels */}
      {xTicks.map(({ i, text, strong }) => (
        <text
          key={`x-${i}`}
          x={PAD_LEFT + i * slot + slot / 2}
          y={height - 6}
          textAnchor="middle"
          fontSize={10}
          fontWeight={strong ? 600 : 400}
          fill={strong ? "hsl(var(--foreground))" : "hsl(var(--muted-foreground))"}
          className="num"
        >
          {text}
        </text>
      ))}
    </svg>
  );
}
