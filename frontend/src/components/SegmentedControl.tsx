import type { ReactNode } from "react";
import type { RangePreset } from "../types";
import { toolColor } from "../lib/format";

export const RANGE_OPTIONS: { value: Exclude<RangePreset, "custom">; label: string }[] = [
  { value: "today", label: "今天" },
  { value: "24h", label: "近 24h" },
  { value: "7d", label: "近 7 天" },
  { value: "14d", label: "近 14 天" },
  { value: "30d", label: "近 30 天" },
  { value: "all", label: "全部" },
];

export function SegmentedTabs<T extends string>({
  value,
  onChange,
  options,
  ariaLabel,
}: {
  ariaLabel?: string;
  value: T | null;
  onChange: (next: T) => void;
  options: readonly { value: T; label: ReactNode }[];
}) {
  return (
    <div role="group" aria-label={ariaLabel} className="tp-tray num inline-flex min-h-7 max-w-full flex-wrap items-center gap-0.5">
      {options.map((opt) => {
        const active = value === opt.value;
        return (
          <button
            key={opt.value}
            type="button"
            aria-pressed={active}
            onClick={() => onChange(opt.value)}
            className={
              active
                ? "tp-tray-thumb inline-flex h-6 max-w-full items-center gap-1.5 whitespace-nowrap rounded-md px-2.5 text-xs font-medium text-foreground transition-colors"
                : "inline-flex h-6 max-w-full items-center gap-1.5 whitespace-nowrap rounded-md px-2.5 text-xs text-muted-foreground transition-colors hover:text-foreground"
            }
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

export function ToolDot({ toolId, label, size = 8 }: { toolId: string; label?: string; size?: number }) {
  return (
    <span
      className="inline-block shrink-0 rounded-full"
      style={{ width: size, height: size, backgroundColor: toolColor(toolId) }}
      title={label ?? toolId}
    />
  );
}
