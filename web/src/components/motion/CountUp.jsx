import { useEffect, useRef, useState } from "react";

/**
 * Tweens a number when `value` changes (e.g. after a filter switch), then
 * renders `format(current)`.
 *
 * Motion's engine is loaded with a dynamic import on the first real change, so
 * it stays out of the main bundle (static import added ~27kB gzip to first
 * paint). Until it loads, the new value is shown immediately.
 *
 * - No animation on mount: the first value is shown as-is.
 * - Skipped entirely when the OS asks for reduced motion.
 */
export function CountUp({ value, format = (v) => String(Math.round(v)), duration = 0.45, className }) {
  const [display, setDisplay] = useState(() => (Number.isFinite(value) ? value : 0));
  const lastRef = useRef(Number.isFinite(value) ? value : 0);

  useEffect(() => {
    if (!Number.isFinite(value)) return undefined;
    const from = lastRef.current;
    lastRef.current = value;
    const reduced =
      typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (from === value || reduced) {
      setDisplay(value);
      return undefined;
    }

    let cancelled = false;
    let controls = null;
    import("motion")
      .then(({ animate }) => {
        if (cancelled) return;
        controls = animate(from, value, {
          duration,
          ease: [0.16, 1, 0.3, 1],
          onUpdate: (v) => setDisplay(v),
        });
      })
      .catch(() => {
        if (!cancelled) setDisplay(value);
      });
    return () => {
      cancelled = true;
      controls?.stop();
    };
  }, [value, duration]);

  return <span className={className}>{format(display)}</span>;
}
