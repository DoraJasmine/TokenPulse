import { useId, useMemo, useState, type CSSProperties } from "react";
import { fmtAxisTime, fmtFullTime } from "../../lib/format";
import { quotaPercent, type QuotaHours, type QuotaSample } from "../../lib/quota";
import { buildTrendGeometry, PLOT_HEIGHT, PLOT_WIDTH } from "../../lib/quotaTrend";

const Y_TICKS = ["100%", "75%", "50%", "25%", "0%"] as const;
const X_TICK_COUNT = 5;

function rangeText(hours: QuotaHours): string {
  return hours === 720 ? "30 天" : hours === 168 ? "7 天" : `${hours} 小时`;
}

export function QuotaTrend({
  samples,
  hours,
  now,
  metric,
  windowKind,
}: {
  samples: QuotaSample[];
  hours: QuotaHours;
  now: number;
  metric: "remaining" | "used";
  windowKind?: string;
}) {
  const gradId = useId();
  const start = now - hours * 3_600_000;
  const { points, resetXs, segments } = useMemo(
    () => buildTrendGeometry(samples, start, now, metric, windowKind),
    [samples, start, now, metric, windowKind],
  );
  const changePoints = useMemo(() => points.filter((p) => p.isChange).slice(-80), [points]);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  if (points.length === 0) {
    return (
      <div className="tp-qtrend-empty grid min-h-[96px] place-items-center px-6 py-4 text-center text-xs text-muted-foreground">
        该 {rangeText(hours)} 内暂无采样点；上方数值来自最近一次采集，不按 0 绘制。
      </div>
    );
  }

  const clampedHoverIdx = hoverIdx != null && hoverIdx < points.length ? hoverIdx : null;
  const hovered = clampedHoverIdx != null ? (points[clampedHoverIdx] ?? null) : null;

  const handleMove = (event: React.MouseEvent<SVGSVGElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
    const targetX = ratio * PLOT_WIDTH;
    let lo = 0;
    let hi = points.length - 1;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (points[mid]!.x < targetX) lo = mid + 1;
      else hi = mid;
    }
    const best = lo > 0 && targetX - points[lo - 1]!.x <= points[lo]!.x - targetX ? lo - 1 : lo;
    setHoverIdx(best);
  };

  const handleKeyDown = (event: React.KeyboardEvent<SVGSVGElement>) => {
    if (points.length === 0) return;
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      setHoverIdx((prev) => (prev == null ? points.length - 1 : Math.max(0, prev - 1)));
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      setHoverIdx((prev) => (prev == null ? 0 : Math.min(points.length - 1, prev + 1)));
    } else if (event.key === "Escape") {
      setHoverIdx(null);
    }
  };

  const xTicks = Array.from({ length: X_TICK_COUNT }, (_, i) =>
    Math.round(start + ((now - start) * i) / (X_TICK_COUNT - 1)),
  );

  // Dots and the tooltip live in an HTML overlay positioned in % so they stay round while
  // the SVG line/area stretch freely with `preserveAspectRatio="none"`.
  const pct = (x: number, y: number): CSSProperties => ({
    left: `${(x / PLOT_WIDTH) * 100}%`,
    top: `${(y / PLOT_HEIGHT) * 100}%`,
  });

  let tooltipStyle: CSSProperties | undefined;
  if (hovered) {
    const xr = hovered.x / PLOT_WIDTH;
    const yr = hovered.y / PLOT_HEIGHT;
    const tx = xr < 0.14 ? "-12px" : xr > 0.86 ? "calc(-100% + 12px)" : "-50%";
    const ty = yr < 0.36 ? "14px" : "calc(-100% - 14px)";
    tooltipStyle = { ...pct(hovered.x, hovered.y), transform: `translate(${tx}, ${ty})` };
  }

  return (
    <figure className="tp-qtrend flex min-w-0 flex-col gap-2.5">
      <div className="flex min-h-5 flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <figcaption className="flex flex-wrap items-center gap-x-3.5 gap-y-1 text-[11px] text-muted-foreground">
          <span className="inline-flex items-center gap-1.5">
            <span className="h-0.5 w-3 rounded-full bg-primary" aria-hidden="true" />
            {metric === "remaining" ? "剩余比例" : "已用比例"}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-1.5 w-1.5 rounded-full bg-primary" aria-hidden="true" />
            真实变动
          </span>
          {resetXs.length > 0 ? (
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2.5 w-0 border-l border-dashed border-warning" aria-hidden="true" />
              窗口重置
            </span>
          ) : null}
        </figcaption>
        {hovered ? (
          <span className="num flex flex-wrap items-center gap-x-2 text-[11px] leading-4 text-muted-foreground">
            <span>{fmtFullTime(hovered.time)}</span>
            <span className="text-foreground font-medium">
              剩余 {quotaPercent(hovered.remaining)}
            </span>
            <span>已用 {quotaPercent(hovered.used)}</span>
          </span>
        ) : (
          <span className="t-micro">悬停或 ← → 查看单点</span>
        )}
      </div>

      <div className="flex items-stretch gap-2">
        <div
          aria-hidden="true"
          className="tp-qtrend-plot num flex w-7 shrink-0 flex-col justify-between text-right text-[10px] leading-none text-muted-foreground"
        >
          {Y_TICKS.map((label) => (
            <span key={label}>{label}</span>
          ))}
        </div>

        <div className="tp-qtrend-plot relative min-w-0 flex-1">
          <svg
            role="img"
            tabIndex={0}
            aria-label={`过去 ${rangeText(hours)}官方额度${metric === "remaining" ? "剩余" : "已用"}比例趋势，方向键逐点查看`}
            viewBox={`0 0 ${PLOT_WIDTH} ${PLOT_HEIGHT}`}
            preserveAspectRatio="none"
            onMouseMove={handleMove}
            onMouseLeave={() => setHoverIdx(null)}
            onBlur={() => setHoverIdx(null)}
            onKeyDown={handleKeyDown}
            className="absolute inset-0 h-full w-full cursor-crosshair overflow-visible rounded-[2px] text-primary outline-none focus-visible:ring-2 focus-visible:ring-primary/40 focus-visible:ring-offset-2 focus-visible:ring-offset-well"
          >
            <defs>
              <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="currentColor" stopOpacity="0.14" />
                <stop offset="100%" stopColor="currentColor" stopOpacity="0" />
              </linearGradient>
            </defs>
            {[0, PLOT_HEIGHT * 0.25, PLOT_HEIGHT * 0.5, PLOT_HEIGHT * 0.75, PLOT_HEIGHT].map((y) => (
              <path
                key={y}
                d={`M0,${y}H${PLOT_WIDTH}`}
                className={y === PLOT_HEIGHT ? "stroke-border" : "stroke-border/50"}
                strokeDasharray={y === 0 || y === PLOT_HEIGHT ? undefined : "2 4"}
                vectorEffect="non-scaling-stroke"
              />
            ))}
            {resetXs.map((rx, idx) => (
              <line
                key={`${rx}:${idx}`}
                x1={rx}
                x2={rx}
                y1={0}
                y2={PLOT_HEIGHT}
                className="stroke-warning/75"
                strokeDasharray="4 3"
                strokeWidth={1}
                vectorEffect="non-scaling-stroke"
              />
            ))}
            {segments.map((seg, idx) => (
              <g key={idx}>
                <path d={seg.area} fill={`url(#${gradId})`} />
                <path
                  d={seg.line}
                  fill="none"
                  stroke="currentColor"
                  strokeWidth={1.75}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  vectorEffect="non-scaling-stroke"
                />
              </g>
            ))}
            {hovered ? (
              <g>
                <line
                  x1={0}
                  x2={PLOT_WIDTH}
                  y1={hovered.y}
                  y2={hovered.y}
                  stroke="currentColor"
                  strokeOpacity={0.22}
                  strokeDasharray="2 3"
                  strokeWidth={1}
                  vectorEffect="non-scaling-stroke"
                />
                <line
                  x1={hovered.x}
                  x2={hovered.x}
                  y1={0}
                  y2={PLOT_HEIGHT}
                  stroke="currentColor"
                  strokeOpacity={0.45}
                  strokeDasharray="3 3"
                  strokeWidth={1}
                  vectorEffect="non-scaling-stroke"
                />
              </g>
            ) : null}
          </svg>

          <div className="pointer-events-none absolute inset-0" aria-hidden="true">
            {changePoints.map((p, idx) => (
              <span
                key={`${p.time}:${idx}`}
                className={`absolute -translate-x-1/2 -translate-y-1/2 rounded-full ${
                  p.isReset ? "h-[7px] w-[7px] bg-warning" : "h-[5px] w-[5px] bg-primary"
                }`}
                style={pct(p.x, p.y)}
              />
            ))}
            {hovered ? (
              <span
                className="absolute h-[9px] w-[9px] -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-primary bg-well"
                style={pct(hovered.x, hovered.y)}
              />
            ) : null}
          </div>

          {hovered && tooltipStyle ? (
            <div
              role="status"
              aria-live="polite"
              className="pointer-events-none absolute z-10 min-w-[148px] rounded-lg bg-popover px-2.5 py-2 text-[11px] text-popover-foreground shadow-panel"
              style={tooltipStyle}
            >
              <div className="num text-muted-foreground">{fmtFullTime(hovered.time)}</div>
              <dl className="num mt-1 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5">
                <dt className="text-muted-foreground">剩余</dt>
                <dd className="text-right font-semibold text-foreground">
                  {quotaPercent(hovered.remaining)}
                </dd>
                <dt className="text-muted-foreground">已用</dt>
                <dd className="text-right text-foreground">{quotaPercent(hovered.used)}</dd>
              </dl>
              {hovered.isReset ? (
                <div className="mt-1 font-medium text-success">窗口已重置</div>
              ) : hovered.delta != null && hovered.delta > 0 ? (
                <div className="num mt-1 font-medium text-warning">本次消耗 +{quotaPercent(hovered.delta)}</div>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>

      <div className="num relative ml-9 h-3 text-[10px] leading-3 text-muted-foreground" aria-hidden="true">
        {xTicks.map((t, i) => (
          <span
            key={t}
            className="absolute top-0 whitespace-nowrap"
            style={{
              left: `${(i / (X_TICK_COUNT - 1)) * 100}%`,
              transform:
                i === 0 ? "none" : i === X_TICK_COUNT - 1 ? "translateX(-100%)" : "translateX(-50%)",
            }}
          >
            {i === X_TICK_COUNT - 1 ? "现在" : fmtAxisTime(t, hours)}
          </span>
        ))}
      </div>
    </figure>
  );
}
