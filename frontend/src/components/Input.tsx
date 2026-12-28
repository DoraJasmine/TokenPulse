import { forwardRef, type InputHTMLAttributes, type ReactNode } from "react";

export type InputSize = "sm" | "md" | "lg";

const SIZE_CLASSES: Record<InputSize, string> = {
  sm: "h-6 text-xs",
  md: "h-7 text-xs",
  lg: "h-8 text-xs",
};

const PADDING_CLASSES: Record<InputSize, { plain: string; withIcon: string }> = {
  sm: { plain: "px-2", withIcon: "pl-7 pr-2" },
  md: { plain: "px-2.5", withIcon: "pl-8 pr-2.5" },
  lg: { plain: "px-3", withIcon: "pl-8 pr-3" },
};

export interface InputProps extends InputHTMLAttributes<HTMLInputElement> {
  inputSize?: InputSize;
  mono?: boolean;
  invalid?: boolean;
  leadingIcon?: ReactNode;
  wrapperClassName?: string;
}

/** Shared single-line text/number/password input matching Button height tokens (24 / 28 / 32px). */
export const Input = forwardRef<HTMLInputElement, InputProps>(function Input(
  {
    inputSize = "lg",
    mono = false,
    invalid = false,
    spellCheck,
    leadingIcon,
    wrapperClassName = "",
    className = "",
    ...props
  },
  ref,
) {
  const pad = leadingIcon ? PADDING_CLASSES[inputSize].withIcon : PADDING_CLASSES[inputSize].plain;
  const numCls = props.type === "number" ? "num" : "";
  const monoCls = mono ? "font-mono" : "";
  const toneCls = invalid
    ? "border-destructive focus-visible:border-destructive focus-visible:ring-1 focus-visible:ring-destructive/30"
    : "border-border/85 hover:border-border focus-visible:border-primary focus-visible:ring-1 focus-visible:ring-primary/30";

  const control = (
    <input
      ref={ref}
      aria-invalid={invalid || undefined}
      {...props}
      spellCheck={mono ? false : spellCheck}
      className={`tp-input min-w-0 rounded-[var(--control-radius)] border bg-input text-foreground outline-none placeholder:text-muted-foreground/70 disabled:cursor-not-allowed disabled:opacity-50 ${SIZE_CLASSES[inputSize]} ${pad} ${numCls} ${monoCls} ${toneCls} ${leadingIcon ? "w-full" : ""} ${className}`}
    />
  );

  if (!leadingIcon) return control;

  return (
    <div className={`relative ${wrapperClassName}`}>
      <span
        aria-hidden="true"
        className="pointer-events-none absolute left-2.5 top-1/2 flex -translate-y-1/2 items-center text-muted-foreground"
      >
        {leadingIcon}
      </span>
      {control}
    </div>
  );
});
