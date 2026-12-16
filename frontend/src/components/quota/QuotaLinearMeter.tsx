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
        aria-hidden="true"
        className="h-[2px] w-full rounded-full"
        style={{
          backgroundImage:
            "repeating-linear-gradient(90deg, hsl(var(--border)) 0 4px, transparent 4px 7px)",
        }}
      />
    );
  }

  const effectiveMax = Math.max(100, scaleMax);
  const value = Math.max(0, deltaPercent);
  const pctWidth = value > 0 ? Math.max(2, Math.min(100, (value / effectiveMax) * 100)) : 0;
  const isOver = value > 100;
  const splitPct = isOver ? (100 / value) * 100 : 100;
  const tickLeft = effectiveMax > 100 ? (100 / effectiveMax) * 100 : null;

  return (
    <div
      className="tp-well-sub relative h-1 w-full rounded-full"
      role="progressbar"
      aria-label={ariaLabel}
      aria-valuenow={Math.round(value)}
      aria-valuemin={0}
      aria-valuemax={effectiveMax}
    >
      <div
        className={`absolute inset-y-0 left-0 rounded-full transition-all duration-300 ${
          isOver ? "" : "bg-primary"
        }`}
        style={{
          width: `${pctWidth}%`,
          ...(isOver
            ? {
                backgroundImage: `linear-gradient(90deg, hsl(var(--primary)) 0, hsl(var(--primary)) ${splitPct}%, hsl(var(--warning)) ${splitPct}%)`,
              }
            : null),
        }}
      />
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
