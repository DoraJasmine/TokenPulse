import React from "react";
import { fill } from "@/i18n";
import { cn } from "@/lib/utils";
import {
  countdown,
  remainingBarClass,
  remainingPercent,
  windowKey,
  windowLabel,
} from "@/lib/quota-shared";

/**
 * Unified quota window progress.
 * - `card`: detail card with threshold colors + reset line
 * - `home`: 3-column grid row (label+%, tool-color bar, reset)
 * - `compact`: inline micro bar for overview strips
 */
export function QuotaWindowBar({
  window: w,
  t,
  variant = "card",
  color,
  className,
  index = 0,
}) {
  const pct = remainingPercent(w);
  const label = windowLabel(w, t);
  const remaining = countdown(w.resetsAt, Date.now());
  const resetText = w.resetsAt ? fill(t("quotaResetsIn"), { t: remaining || "—" }) : "";
  const key = windowKey(w, index);

  if (variant === "compact") {
    return (
      <span key={key} className={cn("inline-flex items-center gap-1.5 text-xs", className)}>
        <span className="text-muted-foreground whitespace-nowrap">{label}</span>
        <span className="num font-medium tabular-nums">{pct}%</span>
        <span className="inline-block h-1.5 w-12 overflow-hidden rounded-full bg-muted sm:w-14" aria-hidden>
          <span
            className="block h-full rounded-full"
            style={{ width: `${pct}%`, background: color }}
          />
        </span>
      </span>
    );
  }

  if (variant === "home") {
    return (
      <>
        <span className="flex min-w-0 items-center gap-2 text-xs">
          <span className="truncate text-muted-foreground">{label}</span>
          <span className="num ms-auto shrink-0 font-medium text-foreground">
            {pct}% {t("quotaRemaining")}
          </span>
        </span>
        <div
          className="relative h-5 w-full"
          role="img"
          aria-label={`${label} ${pct}% ${t("quotaRemaining")}`}
        >
          <div className="absolute inset-x-0 inset-y-1 rounded-full bg-muted" />
          <div
            className="absolute inset-y-1 left-0 rounded-full transition-[width] duration-200"
            style={{ width: `${pct}%`, background: color }}
          />
        </div>
        <span className="num flex items-center whitespace-nowrap text-xs text-muted-foreground">
          <span className="ms-auto">{resetText}</span>
        </span>
      </>
    );
  }

  const barColor = remainingBarClass(pct);
  return (
    <div
      key={key}
      className={cn("space-y-1.5 rounded-md border border-border/50 px-3 py-2.5", className)}
    >
      <div className="flex items-baseline justify-between gap-2">
        <span className="truncate text-sm font-medium tracking-tight">{label}</span>
        <span className="num text-lg font-semibold tabular-nums tracking-tight">
          {pct}%
          <span className="ml-1 text-xs font-normal text-muted-foreground">{t("quotaRemaining")}</span>
        </span>
      </div>
      <div
        className="h-2.5 overflow-hidden rounded-full bg-muted"
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct}
      >
        <div className={cn("h-full rounded-full transition-[width] duration-300", barColor)} style={{ width: `${pct}%` }} />
      </div>
      <div className="text-[11px] text-muted-foreground">{resetText || "\u00a0"}</div>
    </div>
  );
}
