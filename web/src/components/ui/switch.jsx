import * as React from "react";
import { cn } from "@/lib/utils";

/**
 * Lightweight switch (no @radix-ui/react-switch dependency).
 * Mirrors the shadcn Switch API used by settings pages.
 */
const Switch = React.forwardRef(({ className, checked = false, onCheckedChange, disabled, id, ...props }, ref) => (
  <button
    type="button"
    role="switch"
    id={id}
    aria-checked={checked}
    disabled={disabled}
    ref={ref}
    data-state={checked ? "checked" : "unchecked"}
    className={cn(
      "peer relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border p-[2px] transition-colors",
      // 视觉尺寸保持 36×20，用伪元素把可点区域撑到约 48×44，满足触屏最小点击目标
      "before:absolute before:-inset-x-1.5 before:-inset-y-3 before:content-['']",
      "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background",
      "disabled:cursor-not-allowed disabled:opacity-45",
      checked
        ? "border-primary bg-primary"
        : "border-[hsl(var(--switch-off-border))] bg-[hsl(var(--switch-off))] hover:bg-[hsl(var(--switch-off-hover))]",
      className
    )}
    onClick={() => {
      if (disabled) return;
      onCheckedChange?.(!checked);
    }}
    {...props}
  >
    <span
      className={cn(
        "pointer-events-none block h-3.5 w-3.5 rounded-full bg-white shadow-sm ring-1 ring-black/5 transition-transform",
        checked ? "translate-x-4" : "translate-x-0"
      )}
    />
  </button>
));
Switch.displayName = "Switch";

export { Switch };
