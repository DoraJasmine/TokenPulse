import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type FocusEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import {
  isScrollHoverSuppressed,
  subscribeScrollStart,
  suppressHoverUntilPointerMove,
} from "../lib/scrollHoverGuard";

interface HoverCardProps {
  trigger: ReactNode;
  content: ReactNode;
  widthClassName?: string;
  openDelayMs?: number;
  closeDelayMs?: number;
  className?: string;
  disabled?: boolean;
}

// Global single-instance coordinator so only one HoverCard is open at a time.
let activeHoverCard: { id: string; close: () => void } | null = null;

/**
 * Portal-rendered hover detail card with smart viewport clamping, flip,
 * invisible hover bridge across the trigger gap, and single-instance coordination.
 */
export function HoverCard({
  trigger,
  content,
  widthClassName = "w-[360px] max-w-[92vw]",
  openDelayMs = 360,
  closeDelayMs = 260,
  className = "",
  disabled = false,
}: HoverCardProps) {
  const id = useId();
  const triggerRef = useRef<HTMLDivElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const openTimerRef = useRef<number | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const pointerDownRef = useRef(false);
  const pointerUpCleanupRef = useRef<(() => void) | null>(null);

  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState<{
    top: number;
    left: number;
    side: "top" | "bottom";
    originX: number;
    ready: boolean;
  }>({
    top: 0,
    left: 0,
    side: "bottom",
    originX: 0,
    ready: false,
  });

  const clearTimers = useCallback(() => {
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const updatePosition = useCallback(() => {
    const el = triggerRef.current;
    if (!el) return;
    let rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      // A display: contents trigger has no box of its own.
      const boxes = Array.from(el.children, (child) => child.getBoundingClientRect())
        .filter((box) => box.width > 0 && box.height > 0);
      if (boxes.length === 0) {
        setOpen(false);
        return;
      }
      const left = Math.min(...boxes.map((box) => box.left));
      const top = Math.min(...boxes.map((box) => box.top));
      const right = Math.max(...boxes.map((box) => box.right));
      const bottom = Math.max(...boxes.map((box) => box.bottom));
      rect = new DOMRect(left, top, right - left, bottom - top);
    }
    const cardW = cardRef.current?.offsetWidth || 360;
    const cardH = cardRef.current?.offsetHeight || 220;
    const margin = 12;
    const gap = 6;

    let left = rect.left;
    if (left + cardW > window.innerWidth - margin) {
      left = window.innerWidth - cardW - margin;
    }
    if (left < margin) left = margin;

    const spaceBelow = window.innerHeight - rect.bottom - margin;
    const spaceAbove = rect.top - margin;
    let top: number;
    let side: "top" | "bottom";
    if (spaceBelow >= cardH + gap || spaceBelow >= spaceAbove) {
      top = Math.min(rect.bottom + gap, window.innerHeight - cardH - margin);
      side = "bottom";
    } else {
      top = Math.max(margin, rect.top - cardH - gap);
      side = "top";
    }
    const originX = Math.round(Math.max(0, Math.min(cardW, rect.left + rect.width / 2 - left)));
    setCoords({ top, left, side, originX, ready: true });
  }, []);

  const closeCard = useCallback(() => {
    clearTimers();
    if (activeHoverCard?.id === id) activeHoverCard = null;
    setOpen(false);
  }, [clearTimers, id]);

  const scheduleOpen = (pointerTriggered = false) => {
    if (disabled || (pointerTriggered && isScrollHoverSuppressed())) return;
    clearTimers();
    const delay = pointerTriggered && activeHoverCard && activeHoverCard.id !== id
      ? Math.min(openDelayMs, 140)
      : openDelayMs;
    openTimerRef.current = window.setTimeout(() => {
      if (activeHoverCard && activeHoverCard.id !== id) {
        activeHoverCard.close();
      }
      activeHoverCard = { id, close: closeCard };
      setOpen(true);
    }, delay);
  };

  const scheduleClose = () => {
    clearTimers();
    closeTimerRef.current = window.setTimeout(() => {
      if (activeHoverCard?.id === id) activeHoverCard = null;
      setOpen(false);
    }, closeDelayMs);
  };

  const clearPointerListeners = useCallback(() => {
    if (pointerUpCleanupRef.current) {
      pointerUpCleanupRef.current();
      pointerUpCleanupRef.current = null;
    }
  }, []);

  const isInsideCard = (target: EventTarget | null) =>
    Boolean(cardRef.current && target instanceof Node && cardRef.current.contains(target));

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (isInsideCard(event.target)) return;
    pointerDownRef.current = true;
    clearPointerListeners();
    const release = () => {
      pointerDownRef.current = false;
      clearPointerListeners();
    };
    window.addEventListener("pointerup", release, { once: true });
    window.addEventListener("pointercancel", release, { once: true });
    pointerUpCleanupRef.current = () => {
      window.removeEventListener("pointerup", release);
      window.removeEventListener("pointercancel", release);
    };
    closeCard();
    suppressHoverUntilPointerMove(event);
  };

  const handleClick = (event: MouseEvent<HTMLDivElement>) => {
    if (isInsideCard(event.target)) return;
    closeCard();
    if (event.detail > 0 || event.clientX !== 0 || event.clientY !== 0) {
      suppressHoverUntilPointerMove(event);
    }
  };

  const handleFocus = (event: FocusEvent<HTMLDivElement>) => {
    if (pointerDownRef.current) return;
    if (!(event.target instanceof Element)) return;
    let focusVisible = false;
    try {
      focusVisible = event.target.matches(":focus-visible");
    } catch {
      focusVisible = false;
    }
    if (!focusVisible) return;
    scheduleOpen(false);
  };

  useEffect(() => {
    if (!open) {
      setCoords((prev) => (prev.ready ? { ...prev, ready: false } : prev));
      return undefined;
    }
    updatePosition();
    const raf = window.requestAnimationFrame(updatePosition);
    const onScrollOrResize = (event: Event) => {
      if (cardRef.current && event.target instanceof Node && cardRef.current.contains(event.target)) return;
      closeCard();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        closeCard();
      }
    };
    window.addEventListener("scroll", onScrollOrResize, { capture: true, passive: true });
    window.addEventListener("resize", onScrollOrResize);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener("scroll", onScrollOrResize, true);
      window.removeEventListener("resize", onScrollOrResize);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open, updatePosition, closeCard]);

  useEffect(() => subscribeScrollStart(closeCard), [closeCard]);

  useEffect(
    () => () => {
      clearTimers();
      clearPointerListeners();
      if (activeHoverCard?.id === id) activeHoverCard = null;
    },
    [clearTimers, clearPointerListeners, id],
  );

  return (
    <div
      ref={triggerRef}
      aria-describedby={open ? id : undefined}
      onMouseEnter={() => scheduleOpen(true)}
      onMouseLeave={scheduleClose}
      onPointerDown={handlePointerDown}
      onClick={handleClick}
      onFocus={handleFocus}
      onBlur={scheduleClose}
      className={className}
    >
      {trigger}
      {open && !disabled && typeof document !== "undefined"
        ? createPortal(
            <div
              ref={cardRef}
              id={id}
              role="tooltip"
              data-side={coords.side}
              onMouseEnter={() => {
                if (closeTimerRef.current !== null) {
                  window.clearTimeout(closeTimerRef.current);
                  closeTimerRef.current = null;
                }
              }}
              onMouseLeave={scheduleClose}
              style={{
                position: "fixed",
                top: `${coords.top}px`,
                left: `${coords.left}px`,
                opacity: coords.ready ? 1 : 0,
                transformOrigin: `${coords.originX}px ${coords.side === "bottom" ? "0%" : "100%"}`,
              }}
              className={`tp-hovercard-bridge z-[70] ${coords.ready ? "tp-hovercard-enter" : ""} ${widthClassName}`}
            >
              <div className="tp-well max-h-[70dvh] overflow-y-auto overscroll-contain px-3.5 py-3 text-left text-xs text-foreground shadow-panel select-text">
                {content}
              </div>
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
