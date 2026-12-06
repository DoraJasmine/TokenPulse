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
      "peer inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border-2 shadow-sm transition-colors",
      "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background",
      "disabled:cursor-not-allowed disabled:opacity-45",
      checked
        ? "border-primary bg-primary"
        : "border-slate-300 bg-slate-200 hover:bg-slate-300/80 dark:border-slate-600 dark:bg-slate-700 dark:hover:bg-slate-600",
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
        "pointer-events-none block h-4 w-4 rounded-full bg-white shadow-sm ring-1 ring-black/10 transition-transform",
        checked ? "translate-x-4" : "translate-x-0"
      )}
    />
  </button>
));
Switch.displayName = "Switch";

export { Switch };
