import { resolveQuotaLevel, type QuotaSeverity } from "../../lib/quotaPresentation";

interface QuotaRemainingBarProps {
  usedPercent: number;
  expired?: boolean;
  ariaLabel: string;
}

/** Refined 4px linear meter showing remaining capacity (used on `/quota` account cards). */
export function QuotaRemainingBar({
  usedPercent,
  expired = false,
  ariaLabel,
}: QuotaRemainingBarProps) {
  const clampedUsed = Math.max(0, Math.min(100, usedPercent));
  const remaining = Math.max(0, 100 - clampedUsed);
  const level: QuotaSeverity = resolveQuotaLevel(clampedUsed, expired);
  const fillTone = expired
    ? "bg-muted-foreground/45"
    : level === "bad"
      ? "bg-destructive"
      : level === "warn"
        ? "bg-warning"
        : "bg-success";

  return (
    <div
      className="tp-well-sub relative h-1 w-full overflow-hidden rounded-full"
      role="progressbar"
      aria-label={ariaLabel}
      aria-valuenow={Math.round(remaining)}
      aria-valuemin={0}
      aria-valuemax={100}
    >
      <div
        className={`h-full rounded-full transition-all duration-300 ${fillTone}`}
        style={{ width: `${remaining}%` }}
      />
    </div>
  );
}

interface QuotaConsumptionBarProps {
  deltaPercent: number | null;
  scaleMax: number;
  crossedReset?: boolean;
  ariaLabel: string;
}

/**
 * Comparable linear consumption meter for Overview and Insights.
 * Uses a shared window-family scale (`scaleMax` in multiples of 100%) with subtle 100% tick marks
 * so multi-reset bars (e.g. 228.3% vs 142.0% vs 4.0%) are directly comparable without false danger red.
 */
export function QuotaConsumptionBar({
  deltaPercent,
  scaleMax,
  crossedReset = false,
  ariaLabel,
}: QuotaConsumptionBarProps) {
  const effectiveMax = Math.max(100, scaleMax);
  const value = deltaPercent != null && Number.isFinite(deltaPercent) ? Math.max(0, deltaPercent) : 0;
  const pctWidth = value > 0 ? Math.max(2, Math.min(100, (value / effectiveMax) * 100)) : 0;
  const ticks: number[] = [];
  if (effectiveMax > 100) {
    for (let step = 100; step < effectiveMax; step += 100) {
      ticks.push((step / effectiveMax) * 100);
    }
  }

  return (
    <div
      className="tp-well-sub relative h-1 w-full overflow-hidden rounded-full"
      role="progressbar"
      aria-label={ariaLabel}
      aria-valuenow={Math.round(value)}
      aria-valuemin={0}
      aria-valuemax={effectiveMax}
    >
      <div
        className={`h-full rounded-full transition-all duration-300 ${
          crossedReset || value > 100 ? "bg-primary" : "bg-primary/80"
        }`}
        style={{ width: `${pctWidth}%` }}
      />
      {ticks.map((left) => (
        <span
          key={left}
          aria-hidden="true"
          className="pointer-events-none absolute top-0 bottom-0 w-px bg-card/85"
          style={{ left: `${left}%` }}
        />
      ))}
    </div>
  );
}
