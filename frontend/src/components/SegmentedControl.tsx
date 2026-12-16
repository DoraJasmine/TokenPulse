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
            className={`inline-flex h-6 max-w-full touch-manipulation items-center gap-1.5 whitespace-nowrap px-2.5 text-xs transition-[color,background-color,box-shadow,transform] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 active:scale-[0.98] ${
              active ? "tp-tray-thumb font-medium text-foreground" : "text-muted-foreground hover:text-foreground"
            }`}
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
