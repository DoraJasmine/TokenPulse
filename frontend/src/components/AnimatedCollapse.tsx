import { useEffect, useState, type ReactNode, type TransitionEvent } from "react";

export interface AnimatedCollapseProps {
  open: boolean;
  children: ReactNode;
  className?: string;
  innerClassName?: string;
  id?: string;
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches)
  );
}

/**
 * Smooth CSS-grid (`0fr -> 1fr`) accordion/disclosure container.
 * Uses compositor-friendly content reveal while keeping closed controls `inert`
 * so keyboard navigation never enters collapsed regions. Drops motion cleanly
 * under `prefers-reduced-motion`.
 */
export function AnimatedCollapse({
  open,
  children,
  className = "",
  innerClassName = "",
  id,
}: AnimatedCollapseProps) {
  const [settled, setSettled] = useState(open);

  useEffect(() => {
    if (!open) {
      setSettled(false);
      return undefined;
    }
    if (prefersReducedMotion()) {
      setSettled(true);
      return undefined;
    }
    const timer = window.setTimeout(() => setSettled(true), 280);
    return () => window.clearTimeout(timer);
  }, [open]);

  const handleTransitionEnd = (event: TransitionEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget) return;
    if (event.propertyName === "grid-template-rows" && open) {
      setSettled(true);
    }
  };

  return (
    <div
      id={id}
      data-open={open ? "true" : "false"}
      data-settled={settled ? "true" : "false"}
      onTransitionEnd={handleTransitionEnd}
      className={`tp-collapse ${className}`}
    >
      <div
        inert={!open}
        aria-hidden={!open || undefined}
        className={`tp-collapse-inner ${innerClassName}`}
      >
        {children}
      </div>
    </div>
  );
}
