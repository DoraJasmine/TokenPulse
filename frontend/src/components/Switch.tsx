import type { ButtonHTMLAttributes } from "react";

interface SwitchProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "onChange"> {
  checked?: boolean;
  onCheckedChange?: (checked: boolean) => void;
}

export function Switch({
  checked = false,
  onCheckedChange,
  disabled,
  className = "",
  onClick,
  ...rest
}: SwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      data-state={checked ? "checked" : "unchecked"}
      {...rest}
      onClick={(e) => {
        onClick?.(e);
        if (disabled || e.defaultPrevented) return;
        onCheckedChange?.(!checked);
      }}
      className={`peer relative inline-flex h-5 w-9 shrink-0 cursor-pointer touch-manipulation items-center rounded-full border p-[2px] transition-colors before:absolute before:-inset-x-1.5 before:-inset-y-2.5 before:content-[''] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:cursor-not-allowed disabled:opacity-45 ${
        checked
          ? "border-primary bg-primary"
          : "border-[hsl(var(--switch-off-border))] bg-[hsl(var(--switch-off))] hover:bg-[hsl(var(--switch-off-hover))]"
      } ${className}`}
    >
      <span
        className={`pointer-events-none block h-3.5 w-3.5 rounded-full bg-[var(--switch-thumb)] shadow-sm ring-1 ring-[var(--switch-thumb-ring)] transition-transform ${
          checked ? "translate-x-4" : "translate-x-0"
        }`}
      />
    </button>
  );
}
