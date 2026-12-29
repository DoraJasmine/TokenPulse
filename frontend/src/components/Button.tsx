import type { ComponentPropsWithRef, ReactNode } from "react";
import { IconChevronDown } from "./Icons";

const sizes = {
  sm: "h-6 px-2",
  md: "h-7 px-2.5",
  lg: "h-8 px-3",
};

type ButtonProps = ComponentPropsWithRef<"button"> & {
  variant?: "ghost" | "surface" | "filter" | "primary" | "amber" | "danger";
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
      className={`tp-tool-btn inline-flex touch-manipulation items-center gap-1.5 whitespace-nowrap text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:cursor-not-allowed disabled:opacity-50 ${sizes[size]} ${className}`}
    />
  );
}

type FilterTriggerProps = Omit<ButtonProps, "aria-expanded"> & {
  open: boolean;
  suffix?: ReactNode;
};

export function FilterTrigger({
  open,
  suffix,
  children,
  className = "",
  variant = "surface",
  ...props
}: FilterTriggerProps) {
  return (
    <Button
      variant={variant}
      aria-haspopup="listbox"
      {...props}
      aria-expanded={open}
      className={`justify-center ${className}`}
    >
      <span className="flex min-w-0 items-center gap-1.5 truncate">{children}</span>
      {suffix}
      <IconChevronDown
        size={12}
        className={`shrink-0 opacity-50 transition-[transform,opacity] duration-200 ease-[var(--ease-out)] ${open ? "rotate-180 opacity-85" : ""}`}
      />
    </Button>
  );
}
