import { useMemo } from "react";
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
  columnTotals: number[];
  begunHours?: number;
  hourBaseline?: number[];
  dailyAverageLine: number | null;
  peakIndex: number;
  peakValue: number;
  hoverIdx: number | null;
  onHoverChange: (idx: number | null) => void;
  onPointClick?: (index: number, rawDate?: string) => void;
  formatVal: (v: number) => string;
}

const PAD_LEFT = 54;
const PAD_RIGHT = 14;
const PAD_TOP = 24;
const PAD_BOTTOM = 24;

export function TrendBarPlot({
  width,
  height,
  labels,
  rawDates,
  granularity,
  visibleSeries,
  columnTotals,
  begunHours,
  hourBaseline,
  dailyAverageLine,
  peakIndex,
  peakValue,
  hoverIdx,
  onHoverChange,
  onPointClick,
  formatVal,
}: TrendBarPlotProps) {
  const count = labels.length;
  const plotW = Math.max(100, width - PAD_LEFT - PAD_RIGHT);
  const plotH = Math.max(80, height - PAD_TOP - PAD_BOTTOM);
  const slot = count > 0 ? plotW / count : plotW;
  const barW = Math.max(2, Math.min(slot * 0.68, 22));
  const todayStr = useMemo(() => formatLocalYmd(new Date()), []);

  const { maxVal, ticks, columns } = useMemo(() => {
    let rawMax = peakValue;
    if (dailyAverageLine && dailyAverageLine > rawMax) rawMax = dailyAverageLine;
    if (hourBaseline) {
      for (let i = 0; i < count; i++) {
        const b = hourBaseline[i] ?? 0;
        if (b > rawMax) rawMax = b;
      }
    }
    const { top, ticks: scaleTicks } = niceChartScale(rawMax);
    const cols = Array.from({ length: count }, (_, i) => {
      const colTotal = columnTotals[i] ?? 0;
      if (colTotal <= 0 || top <= 0) return [];
      const nonZero = visibleSeries
        .map((s) => ({ key: s.key, color: s.color, value: Math.max(0, s.data[i] ?? 0) }))
        .filter((s) => s.value > 0);
      if (nonZero.length === 0) return [];

      const totalH = Math.min(plotH, Math.max(2.5, (colTotal / top) * plotH));
      const n = nonZero.length;
      const gap = totalH > n * 3.5 ? 1.5 : totalH > n * 1.8 ? 0.8 : 0;
      const usableH = Math.max(1, totalH - gap * (n - 1));
      const x = PAD_LEFT + i * slot + (slot - barW) / 2;

      let cursorY = PAD_TOP + plotH;
      return nonZero.map((seg, segIdx) => {
        const h = (seg.value / colTotal) * usableH;
        const y = cursorY - h;
        cursorY = y - gap;
        const isTop = segIdx === n - 1;
        return {
          key: seg.key,
          color: seg.color,
          x,
          y,
          w: barW,
          h,
          isTop,
          d: isTop ? topRoundedBarPath(x, y, barW, h, Math.min(3, barW / 2)) : "",
        };
      });
    });
    return { maxVal: top, ticks: scaleTicks, columns: cols };
  }, [count, peakValue, dailyAverageLine, hourBaseline, columnTotals, visibleSeries, plotH, slot, barW]);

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
    const maxLabels = Math.max(2, Math.floor(plotW / 64));
    const indices: number[] = [];
    if (count <= maxLabels) {
      for (let i = 0; i < count; i++) indices.push(i);
    } else {
      const step = Math.ceil((count - 1) / (maxLabels - 1));
      for (let i = 0; i < count; i += step) indices.push(i);
      if (indices[indices.length - 1] !== count - 1) indices.push(count - 1);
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

  const hoverColIdx = (event: React.MouseEvent<SVGSVGElement>) => {
    if (count === 0) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const relX = event.clientX - rect.left - PAD_LEFT;
    if (relX < 0 || relX > plotW) {
      onHoverChange(null);
      return;
    }
    const idx = Math.max(0, Math.min(count - 1, Math.floor(relX / slot)));
    onHoverChange(idx);
  };

  const peakColCenterX = PAD_LEFT + peakIndex * slot + slot / 2;
  const peakTopY = Math.max(12, yAt(peakValue) - 6);

  return (
    <svg
      width={width}
      height={height}
      className={onPointClick ? "cursor-pointer overflow-visible" : "overflow-visible"}
      onMouseMove={hoverColIdx}
      onMouseLeave={() => onHoverChange(null)}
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
              strokeOpacity={idx === 0 ? 0.85 : 0.35}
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
      {columns.map((segs, colIdx) =>
        segs.length > 0 ? (
          <g key={colIdx}>
            {segs.map((seg) =>
              seg.isTop ? (
                <path key={seg.key} d={seg.d} fill={seg.color} />
              ) : (
                <rect
                  key={seg.key}
                  x={seg.x}
                  y={seg.y}
                  width={seg.w}
                  height={seg.h}
                  fill={seg.color}
                />
              ),
            )}
          </g>
        ) : null,
      )}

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
