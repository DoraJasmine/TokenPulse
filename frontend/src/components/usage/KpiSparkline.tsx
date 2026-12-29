import { useId, useMemo } from "react";

interface KpiSparklineProps {
  values: readonly number[];
  width?: number;
  height?: number;
  tone?: "primary" | "muted";
  className?: string;
}

interface Pt {
  x: number;
  y: number;
}

function monotonePath(points: Pt[]): string {
  const n = points.length;
  if (n === 0) return "";
  if (n === 1) return `M ${points[0]!.x.toFixed(2)} ${points[0]!.y.toFixed(2)}`;
  const slopes: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    const dx = points[i + 1]!.x - points[i]!.x || 1;
    slopes.push((points[i + 1]!.y - points[i]!.y) / dx);
  }
  const tangents = new Array<number>(n);
  tangents[0] = slopes[0]!;
  tangents[n - 1] = slopes[n - 2]!;
  for (let i = 1; i < n - 1; i++) {
    if (slopes[i - 1]! * slopes[i]! <= 0) {
      tangents[i] = 0;
    } else {
      tangents[i] = (slopes[i - 1]! + slopes[i]!) / 2;
      const limit = Math.min(Math.abs(slopes[i - 1]!), Math.abs(slopes[i]!)) * 2.5;
      if (Math.abs(tangents[i]!) > limit) tangents[i] = Math.sign(tangents[i]!) * limit;
    }
  }
  let d = `M ${points[0]!.x.toFixed(2)} ${points[0]!.y.toFixed(2)}`;
  for (let i = 0; i < n - 1; i++) {
    const p1 = points[i]!;
    const p2 = points[i + 1]!;
    const dx = p2.x - p1.x;
    d += ` C ${(p1.x + dx / 3).toFixed(2)} ${(p1.y + (tangents[i]! * dx) / 3).toFixed(2)}, ${(p2.x - dx / 3).toFixed(2)} ${(p2.y - (tangents[i + 1]! * dx) / 3).toFixed(2)}, ${p2.x.toFixed(2)} ${p2.y.toFixed(2)}`;
  }
  return d;
}

/**
 * Compact decorative sparkline for KPI summaries.
 * Full point-by-point numbers stay inside the parent HoverCard.
 */
export function KpiSparkline({
  values,
  width = 68,
  height = 22,
  tone = "muted",
  className = "",
}: KpiSparklineProps) {
  const gradId = useId();
  const geometry = useMemo(() => {
    const clean = values.map((v) => (Number.isFinite(v) && v > 0 ? v : 0));
    if (clean.length < 3) return null;
    const max = Math.max(...clean);
    if (max <= 0) return null;
    const padX = tone === "primary" ? 2.5 : 2;
    const padTop = tone === "primary" ? 3 : 2;
    const padBottom = tone === "primary" ? 2.5 : 2;
    const plotW = Math.max(4, width - padX * 2);
    const plotH = Math.max(4, height - padTop - padBottom);
    const pts: Pt[] = clean.map((v, i) => ({
      x: padX + (i / (clean.length - 1)) * plotW,
      y: padTop + plotH - (v / max) * plotH,
    }));
    const lineD = monotonePath(pts);
    const baseY = (padTop + plotH).toFixed(2);
    const firstX = pts[0]!.x.toFixed(2);
    const last = pts[pts.length - 1]!;
    const areaD = `${lineD} L ${last.x.toFixed(2)} ${baseY} L ${firstX} ${baseY} Z`;
    return { lineD, areaD, last };
  }, [values, width, height, tone]);

  if (!geometry) return null;

  const isPrimary = tone === "primary";
  const strokeWidth = isPrimary ? 1.5 : 1.25;
  const dotR = isPrimary ? 2 : 1.5;

  return (
    <svg
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      fill="none"
      aria-hidden="true"
      className={`tp-sparkline shrink-0 overflow-visible ${isPrimary ? "text-primary" : "text-muted-foreground/60"} ${className}`}
    >
      {isPrimary ? (
        <defs>
          <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="currentColor" stopOpacity="0.16" />
            <stop offset="100%" stopColor="currentColor" stopOpacity="0" />
          </linearGradient>
        </defs>
      ) : null}
      {isPrimary ? <path d={geometry.areaD} fill={`url(#${gradId})`} /> : null}
      <path
        d={geometry.lineD}
        stroke="currentColor"
        strokeWidth={strokeWidth}
        strokeLinecap="round"
        strokeLinejoin="round"
        className="tp-sparkline-path"
        pathLength={1}
      />
      <circle
        cx={geometry.last.x}
        cy={geometry.last.y}
        r={dotR}
        fill="currentColor"
        className="tp-sparkline-dot"
      />
    </svg>
  );
}
