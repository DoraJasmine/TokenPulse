import type { ComponentPropsWithRef, ReactNode } from "react";
import { IconChevronDown } from "./Icons";

const sizes = {
  sm: "h-6 px-2",
  md: "h-7 px-2.5",
  lg: "h-8 px-3",
};

type ButtonProps = ComponentPropsWithRef<"button"> & {
  variant?: "ghost" | "surface" | "primary" | "amber" | "danger";
  size?: keyof typeof sizes;
  active?: boolean;
};

export function Button({
  variant = "ghost",
  size = "md",
  active = false,
  className = "",
  type = "button",
  ...props
}: ButtonProps) {
  return (
    <button
      {...props}
      type={type}
      data-variant={variant}
      data-active={active || undefined}
      className={`tp-tool-btn inline-flex touch-manipulation items-center gap-1.5 whitespace-nowrap text-xs transition-[color,background-color,border-color,box-shadow,transform] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50 disabled:active:scale-100 ${sizes[size]} ${className}`}
    />
  );
}

type FilterTriggerProps = Omit<ButtonProps, "aria-expanded"> & {
  open: boolean;
  suffix?: ReactNode;
};

export function FilterTrigger({ open, suffix, children, className = "", ...props }: FilterTriggerProps) {
  return (
    <Button
      variant="surface"
      aria-haspopup="listbox"
      {...props}
      aria-expanded={open}
      className={`justify-between ${className}`}
    >
      <span className="flex min-w-0 items-center gap-1.5 truncate">{children}</span>
      {suffix}
      <IconChevronDown
        size={13}
        className={`shrink-0 opacity-60 transition-transform duration-150 ${open ? "rotate-180" : ""}`}
      />
    </Button>
  );
}
