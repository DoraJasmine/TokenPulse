import { resolveQuotaLevel, type QuotaSeverity } from "../../lib/quotaPresentation";

interface QuotaRemainingBarProps {
  usedPercent: number;
  expired?: boolean;
  empty?: boolean;
  paceRemaining?: number | null;
  ariaLabel: string;
}

/** Crisp 4px linear meter showing remaining capacity with a 1.5×8px expected-pace tick. */
export function QuotaRemainingBar({
  usedPercent,
  expired = false,
  empty = false,
  paceRemaining = null,
  ariaLabel,
}: QuotaRemainingBarProps) {
  if (empty) {
    return (
      <div
        role="img"
        aria-label={`${ariaLabel}：已过重置，待切回刷新`}
        className="flex h-1.5 w-full items-center"
      >
        <div
          aria-hidden="true"
          className="h-[2px] w-full rounded-full"
          style={{
            backgroundImage:
              "repeating-linear-gradient(90deg, hsl(var(--border)) 0 5px, transparent 5px 9px)",
          }}
        />
      </div>
    );
  }

  const clampedUsed = Math.max(0, Math.min(100, Number.isNaN(usedPercent) ? 0 : usedPercent));
  const remaining = Math.max(0, 100 - clampedUsed);
  const level: QuotaSeverity = resolveQuotaLevel(clampedUsed, expired);
  const semanticColor = expired
    ? "hsl(var(--muted-foreground) / 0.55)"
    : level === "bad"
      ? "hsl(var(--destructive))"
      : level === "warn"
        ? "hsl(var(--warning))"
        : "hsl(var(--success))";
  const showPace =
    !expired && paceRemaining != null && Number.isFinite(paceRemaining);
  const paceLeft = showPace ? Math.max(0, Math.min(100, paceRemaining)) : 0;

  const paceHint = showPace ? `按时间均匀消耗，此刻应剩余 ${paceLeft.toFixed(1)}%` : null;
  const accessibleLabel = paceHint ? `${ariaLabel}（${paceHint}）` : ariaLabel;

  return (
    <div
      className="tp-meter-luminous"
      role="progressbar"
      aria-label={accessibleLabel}
      aria-valuenow={Math.round(remaining)}
      aria-valuemin={0}
      aria-valuemax={100}
    >
      <div className="tp-meter-luminous-clip">
        <div
          className="tp-meter-luminous-fill"
          style={{
            transform: `scaleX(${Math.max(0, Math.min(1, remaining / 100))})`,
            backgroundColor: semanticColor,
          }}
        />
      </div>
      {showPace ? (
        <span
          aria-hidden="true"
          title={paceHint ?? undefined}
          className="tp-meter-pace-tick"
          style={{ left: `${paceLeft}%` }}
        />
      ) : null}
    </div>
  );
}

interface QuotaConsumptionBarProps {
  deltaPercent: number | null;
  scaleMax: number;
  ariaLabel: string;
}

/**
 * Comparable linear consumption meter for Overview and Insights.
 * - `deltaPercent == null` renders a 2px dashed guide track so missing samples never look like 0%.
 * - `deltaPercent > 100` renders a 100% tick mark and colors the overflow segment with `--warning`.
 */
export function QuotaConsumptionBar({
  deltaPercent,
  scaleMax,
  ariaLabel,
}: QuotaConsumptionBarProps) {
  if (deltaPercent == null || !Number.isFinite(deltaPercent)) {
    return (
      <div
        role="img"
        aria-label={`${ariaLabel}：暂无采样数据`}
        className="flex h-1 w-full items-center"
      >
        <div
          aria-hidden="true"
          className="h-[2px] w-full rounded-full"
          style={{
            backgroundImage:
              "repeating-linear-gradient(90deg, hsl(var(--border)) 0 4px, transparent 4px 7px)",
          }}
        />
      </div>
    );
  }

  const effectiveMax = Number.isFinite(scaleMax) ? Math.max(100, scaleMax) : 100;
  const value = Math.max(0, deltaPercent);
  const clampedValue = Math.min(effectiveMax, value);
  const isOver = value > 100 && effectiveMax > 100;
  const tickLeft = effectiveMax > 100 ? (100 / effectiveMax) * 100 : null;
  const baseFraction =
    clampedValue > 0
      ? Math.max(0.02, Math.min(1, Math.min(clampedValue, 100) / effectiveMax))
      : 0;
  const overflowFraction = isOver
    ? Math.max(0, Math.min(1, (clampedValue - 100) / (effectiveMax - 100)))
    : 0;

  return (
    <div
      className="tp-well-sub relative h-1 w-full rounded-full"
      role="progressbar"
      aria-label={ariaLabel}
      aria-valuenow={Math.min(effectiveMax, Math.round(value))}
      aria-valuemin={0}
      aria-valuemax={effectiveMax}
    >
      <div className="absolute inset-0 overflow-hidden rounded-full">
        <div
          className="tp-bar-scale absolute inset-y-0 left-0 w-full bg-primary"
          style={{ transform: `scaleX(${baseFraction})` }}
        />
        {isOver && tickLeft != null ? (
          <div
            className="tp-bar-scale absolute inset-y-0 bg-warning"
            style={{
              left: `${tickLeft}%`,
              right: 0,
              transform: `scaleX(${overflowFraction})`,
            }}
          />
        ) : null}
      </div>
      {tickLeft != null ? (
        <span
          aria-hidden="true"
          title="100%"
          className="pointer-events-none absolute -top-0.5 -bottom-0.5 w-px bg-foreground/45"
          style={{ left: `${tickLeft}%` }}
        />
      ) : null}
    </div>
  );
}
