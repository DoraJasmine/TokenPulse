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
}: {
  value: T | null;
  onChange: (next: T) => void;
  options: readonly { value: T; label: string }[];
}) {
  return (
    <div className="inline-flex flex-wrap items-center gap-0.5 rounded-lg bg-secondary/75 p-0.5">
      {options.map((opt) => {
        const active = value === opt.value;
        return (
          <button
            key={opt.value}
            type="button"
            onClick={() => onChange(opt.value)}
            className={
              active
                ? "rounded-md bg-card px-2.5 py-1 text-xs font-medium text-foreground shadow-sm transition-colors"
                : "rounded-md px-2.5 py-1 text-xs text-muted-foreground transition-colors hover:text-foreground"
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

export function NativeSelect({
  ariaLabel,
  value,
  onChange,
  options,
}: {
  ariaLabel: string;
  value: string;
  onChange: (next: string) => void;
  options: { value: string; label: string }[];
}) {
  return (
    <select
      aria-label={ariaLabel}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      className="h-8 max-w-[200px] rounded-md border border-border/80 bg-card px-2.5 text-xs text-foreground outline-none transition-colors hover:border-primary/50 focus:border-primary"
    >
      {options.map((opt) => (
        <option key={opt.value} value={opt.value}>
          {opt.label}
        </option>
      ))}
    </select>
  );
}
