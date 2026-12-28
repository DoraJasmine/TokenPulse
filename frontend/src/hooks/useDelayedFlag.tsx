import { useEffect, useRef, useState } from "react";

/**
 * Delays showing a loading indicator until `active` stays true for `delayMs`
 * (avoiding flashes on fast local requests), then keeps it visible for at least
 * `minVisibleMs` so it never flickers off on the next frame.
 */
export function useDelayedFlag(active: boolean, delayMs = 300, minVisibleMs = 500): boolean {
  const [visible, setVisible] = useState(false);
  const shownAtRef = useRef<number | null>(null);

  useEffect(() => {
    if (active) {
      if (visible) return;
      const timer = window.setTimeout(() => {
        shownAtRef.current = performance.now();
        setVisible(true);
      }, delayMs);
      return () => window.clearTimeout(timer);
    }
    if (!visible) return;
    const elapsed = shownAtRef.current != null ? performance.now() - shownAtRef.current : minVisibleMs;
    const remaining = Math.max(0, minVisibleMs - elapsed);
    if (remaining === 0) {
      shownAtRef.current = null;
      setVisible(false);
      return;
    }
    const timer = window.setTimeout(() => {
      shownAtRef.current = null;
      setVisible(false);
    }, remaining);
    return () => window.clearTimeout(timer);
  }, [active, delayMs, minVisibleMs, visible]);

  return visible;
}

export function DelayedFallback({
  label = "加载中…",
  delayMs = 300,
}: {
  label?: string;
  delayMs?: number;
}) {
  const show = useDelayedFlag(true, delayMs, 0);
  if (!show) return null;
  return (
    <div role="status" className="p-4 text-xs text-muted-foreground">
      {label}
    </div>
  );
}
