import type { ReactNode } from "react";

interface EmptyStateProps {
  size?: "page" | "card" | "row";
  icon?: ReactNode;
  title: string;
  description?: string;
  action?: ReactNode;
  secondaryAction?: ReactNode;
  className?: string;
}

export function EmptyState({
  size = "page",
  icon,
  title,
  description,
  action,
  secondaryAction,
  className = "",
}: EmptyStateProps) {
  if (size === "row") {
    return (
      <div className={`flex items-center justify-between gap-3 px-4 py-3 text-xs text-muted-foreground ${className}`}>
        <span className="truncate">{title}</span>
        {action ? <div className="shrink-0">{action}</div> : null}
      </div>
    );
  }

  if (size === "card") {
    return (
      <div className={`tp-well flex items-center justify-between gap-3 px-4 py-3.5 ${className}`}>
        <div className="flex min-w-0 items-center gap-3">
          {icon ? (
            <div
              aria-hidden="true"
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-foreground/[0.04] text-muted-foreground ring-1 ring-border/40"
            >
              {icon}
            </div>
          ) : null}
          <span className="truncate text-xs font-medium text-foreground">{title}</span>
        </div>
        {action ? <div className="shrink-0">{action}</div> : null}
      </div>
    );
  }

  return (
    <section
      className={`tp-well flex flex-col items-center justify-center gap-2.5 px-6 py-12 text-center ${className}`}
    >
      {icon ? (
        <div
          aria-hidden="true"
          className="flex h-11 w-11 items-center justify-center rounded-xl bg-foreground/[0.04] text-muted-foreground ring-1 ring-border/40"
        >
          {icon}
        </div>
      ) : null}
      <h2 className="text-sm font-semibold text-foreground">{title}</h2>
      {description ? (
        <p className="max-w-sm text-xs leading-relaxed text-muted-foreground">{description}</p>
      ) : null}
      {action || secondaryAction ? (
        <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
          {action}
          {secondaryAction}
        </div>
      ) : null}
    </section>
  );
}
