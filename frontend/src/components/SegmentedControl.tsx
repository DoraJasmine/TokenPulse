import { useLayoutEffect, useRef, type ReactNode } from "react";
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
  const trayRef = useRef<HTMLDivElement>(null);
  const indicatorRef = useRef<HTMLSpanElement>(null);
  const readyRef = useRef(false);

  useLayoutEffect(() => {
    const tray = trayRef.current;
    const indicator = indicatorRef.current;
    if (!tray || !indicator) return;
    let rafId: number | null = null;
    const measure = () => {
      const active = tray.querySelector<HTMLButtonElement>('button[aria-pressed="true"]');
      if (!active || !active.offsetWidth) {
        indicator.hidden = true;
        readyRef.current = false;
        delete indicator.dataset.ready;
        return;
      }
      const { offsetLeft, offsetTop, offsetWidth, offsetHeight } = active;
      indicator.style.transform = `translateX(${offsetLeft}px) translateY(${offsetTop - 2}px)`;
      indicator.style.width = `${offsetWidth}px`;
      indicator.style.height = `${offsetHeight}px`;
      indicator.hidden = false;
      if (!readyRef.current) {
        readyRef.current = true;
        rafId = window.requestAnimationFrame(() => {
          indicator.dataset.ready = "true";
        });
      }
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(tray);
    for (const button of tray.querySelectorAll("button")) observer.observe(button);
    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      observer.disconnect();
    };
  }, [value, options]);

  return (
    <div ref={trayRef} role="group" aria-label={ariaLabel} className="tp-tray num relative inline-flex min-h-7 max-w-full flex-wrap items-center gap-0.5">
      <span ref={indicatorRef} className="tp-segmented-indicator" aria-hidden="true" hidden />
      {options.map((opt) => {
        const active = value === opt.value;
        return (
          <button
            key={opt.value}
            type="button"
            aria-pressed={active}
            onClick={() => onChange(opt.value)}
            className={`relative inline-grid h-6 max-w-full touch-manipulation place-items-center whitespace-nowrap px-2.5 text-xs motion-safe:transition-[color,transform] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 motion-safe:active:scale-[0.98] ${
              active ? "font-medium text-foreground" : "text-muted-foreground hover:text-foreground"
            }`}
          >
            {/* Reserve medium-weight width in both states so selecting a tab never shifts neighbors. */}
            <span
              aria-hidden="true"
              className="pointer-events-none invisible col-start-1 row-start-1 inline-flex select-none items-center gap-1.5 font-medium"
            >
              {opt.label}
            </span>
            <span className="col-start-1 row-start-1 inline-flex items-center gap-1.5">
              {opt.label}
            </span>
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
