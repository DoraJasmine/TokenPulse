import { useLayoutEffect, useRef, useState } from "react";
import {
  classifyNumberTransition,
  DIGIT_DURATION_MS,
  DIGIT_STAGGER_MS,
  MORPH_DURATION_MS,
  type NumberTransitionPlan,
} from "./numberTransition";

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return true;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

interface ActiveTransition {
  gen: number;
  plan: Exclude<NumberTransitionPlan, { kind: "none" }>;
}

interface AnimatedNumberProps {
  /** Exact formatted string rendered at rest and copied by the user. */
  formatted: string;
  /** Numeric value used strictly to determine rise/drop direction. */
  value?: number | null;
  /** Gate animations on intentional user-triggered scope/filter changes (false on first load / warm mount). */
  animate?: boolean;
  className?: string;
}

export function AnimatedNumber({
  formatted,
  value,
  animate = true,
  className = "",
}: AnimatedNumberProps) {
  const prevRef = useRef<{ formatted: string; value: number | null | undefined }>({
    formatted,
    value,
  });
  const genRef = useRef(0);
  const timerRef = useRef<number | null>(null);
  const [transition, setTransition] = useState<ActiveTransition | null>(null);

  useLayoutEffect(() => {
    const prev = prevRef.current;
    prevRef.current = { formatted, value };

    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }

    if (
      !animate ||
      prev.formatted === formatted ||
      typeof document === "undefined" ||
      document.hidden ||
      prefersReducedMotion()
    ) {
      setTransition(null);
      return undefined;
    }

    const plan = classifyNumberTransition(prev.formatted, formatted, prev.value, value);
    if (plan.kind === "none") {
      setTransition(null);
      return undefined;
    }

    const gen = ++genRef.current;
    setTransition({ gen, plan });

    const totalMs =
      plan.kind === "digits"
        ? DIGIT_DURATION_MS + plan.maxDelayIndex * DIGIT_STAGGER_MS + 40
        : MORPH_DURATION_MS + 40;

    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      setTransition((current) => (current?.gen === gen ? null : current));
    }, totalMs);

    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [formatted, value, animate]);

  if (!transition) {
    return <span className={className}>{formatted}</span>;
  }

  const { gen, plan } = transition;

  if (plan.kind === "digits") {
    const outClass = plan.dir === "up" ? "tp-num-out-up" : "tp-num-out-down";
    const inClass = plan.dir === "up" ? "tp-num-in-up" : "tp-num-in-down";
    return (
      <span className={className}>
        {plan.prefix ? <span>{plan.prefix}</span> : null}
        {plan.slots.map((slot, idx) => {
          if (!slot.changed) {
            return <span key={`s-${idx}`}>{slot.next}</span>;
          }
          const delayStyle =
            slot.delayIndex > 0
              ? { animationDelay: `${slot.delayIndex * DIGIT_STAGGER_MS}ms` }
              : undefined;
          return (
            <span key={`d-${gen}-${idx}`} className="tp-num-slot">
              <span
                aria-hidden="true"
                className={`tp-num-digit-out ${outClass}`}
                style={delayStyle}
              >
                {slot.prev}
              </span>
              <span className={`tp-num-digit-in ${inClass}`} style={delayStyle}>
                {slot.next}
              </span>
            </span>
          );
        })}
        {plan.suffix ? <span>{plan.suffix}</span> : null}
      </span>
    );
  }

  const morphOutClass = plan.dir === "up" ? "tp-num-morph-out-up" : "tp-num-morph-out-down";
  const morphInClass = plan.dir === "up" ? "tp-num-morph-in-up" : "tp-num-morph-in-down";
  return (
    <span className={`tp-num-morph ${className}`}>
      <span
        key={`mo-${gen}`}
        aria-hidden="true"
        className={`tp-num-morph-out ${morphOutClass}`}
      >
        {plan.prev}
      </span>
      <span key={`mi-${gen}`} className={`tp-num-morph-in ${morphInClass}`}>
        {plan.next}
      </span>
    </span>
  );
}
