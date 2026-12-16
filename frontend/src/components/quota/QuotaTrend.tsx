import { useId, useMemo, useState } from "react";
import { fmtFullTime, fmtShortTime } from "../../lib/format";
import { quotaPercent, type QuotaHours, type QuotaSample } from "../../lib/quota";
import { buildTrendGeometry, PLOT_HEIGHT, PLOT_WIDTH } from "../../lib/quotaTrend";

export function QuotaTrend({
  samples,
  hours,
  now,
  metric,
}: {
  samples: QuotaSample[];
  hours: QuotaHours;
  now: number;
  metric: "remaining" | "used";
}) {
  const gradId = useId();
  const start = now - hours * 3_600_000;
  const { points, resetXs, segments } = useMemo(
    () => buildTrendGeometry(samples, start, now, metric),
    [samples, start, now, metric],
  );
  const changePoints = useMemo(() => points.filter((p) => p.isChange).slice(-80), [points]);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  if (points.length === 0) {
    return (
      <div className="py-10 text-center text-xs text-muted-foreground">
        所选 {hours === 720 ? "30 天" : hours === 168 ? "7 天" : `${hours} 小时`} 内暂无额度采样点。后台每分钟自动采样，也可点击右上角「刷新额度」立即记录一点。
      </div>
    );
  }

  const clampedHoverIdx = hoverIdx != null && hoverIdx < points.length ? hoverIdx : null;
  const hovered = clampedHoverIdx != null ? points[clampedHoverIdx] ?? null : null;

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

  const midTime = Math.round((start + now) / 2);

  return (
    <figure className="space-y-2">
      <div className="flex min-h-6 flex-wrap items-center justify-between gap-2">
        <figcaption className="text-[11px] text-muted-foreground">
          {metric === "remaining" ? "剩余比例曲线（实点为真实变动，橙虚线为重置）" : "已用比例曲线（实点为真实变动，橙虚线为重置）"}
        </figcaption>
        {hovered ? (
          <span className="inline-flex flex-wrap items-center gap-1.5 text-[11px] text-foreground num">
            <span className="text-muted-foreground">{fmtFullTime(hovered.time)}</span>
            <span>
              剩余 <strong>{quotaPercent(hovered.remaining)}</strong> / 已用 {quotaPercent(hovered.used)}
            </span>
            {hovered.isReset ? (
              <span className="font-medium text-success">· 重置</span>
            ) : hovered.delta != null && hovered.delta > 0 ? (
              <span className="font-medium text-warning">· +{quotaPercent(hovered.delta)}</span>
            ) : null}
          </span>
        ) : (
          <span className="t-micro">悬停或方向键查看单点详情</span>
        )}
      </div>

      <div className="flex items-stretch gap-2">
        <div
          aria-hidden
          className="flex h-44 flex-col justify-between text-right text-[10px] leading-none text-muted-foreground num sm:h-48"
        >
          <span>100%</span>
          <span>75%</span>
          <span>50%</span>
          <span>25%</span>
          <span>0%</span>
        </div>
        <svg
          role="img"
          tabIndex={0}
          aria-label={`过去 ${hours} 小时官方额度变化趋势`}
          viewBox={`-2 -4 ${PLOT_WIDTH + 4} ${PLOT_HEIGHT + 8}`}
          preserveAspectRatio="none"
          onMouseMove={handleMove}
          onMouseLeave={() => setHoverIdx(null)}
          onKeyDown={handleKeyDown}
          className="h-44 min-w-0 flex-1 cursor-crosshair overflow-visible text-primary outline-none focus-visible:ring-1 focus-visible:ring-primary sm:h-48"
        >
          <defs>
            <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="currentColor" stopOpacity="0.16" />
              <stop offset="100%" stopColor="currentColor" stopOpacity="0.01" />
            </linearGradient>
          </defs>
          {[0, PLOT_HEIGHT * 0.25, PLOT_HEIGHT * 0.5, PLOT_HEIGHT * 0.75, PLOT_HEIGHT].map((y) => (
            <path
              key={y}
              d={`M0,${y}H${PLOT_WIDTH}`}
              className="stroke-border/55"
              strokeDasharray={y === 0 || y === PLOT_HEIGHT ? undefined : "3 3"}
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
              className="stroke-warning/80"
              strokeDasharray="4 3"
              strokeWidth={1.25}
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
                strokeWidth={2}
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
            </g>
          ))}
          {changePoints.map((p, idx) => (
            <circle
              key={`${p.time}:${idx}`}
              cx={p.x}
              cy={p.y}
              r={p.isReset ? 3.2 : 2.4}
              className={p.isReset ? "fill-warning" : "fill-primary"}
              vectorEffect="non-scaling-stroke"
            />
          ))}
          {hovered && (
            <g>
              <line
                x1={hovered.x}
                x2={hovered.x}
                y1={0}
                y2={PLOT_HEIGHT}
                stroke="currentColor"
                strokeOpacity={0.5}
                strokeDasharray="3 3"
                strokeWidth={1}
                vectorEffect="non-scaling-stroke"
              />
              <circle
                cx={hovered.x}
                cy={hovered.y}
                r={4.2}
                className="fill-card stroke-primary"
                strokeWidth={2}
                vectorEffect="non-scaling-stroke"
              />
            </g>
          )}
        </svg>
      </div>
      <div className="flex justify-between pl-9 text-[10px] text-muted-foreground num">
        <span>{fmtShortTime(start)}</span>
        <span>{fmtShortTime(midTime)}</span>
        <span>{fmtShortTime(now)}</span>
      </div>
    </figure>
  );
}
