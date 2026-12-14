import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

interface TooltipState {
  text: string;
  anchorRect: DOMRect;
  visible: boolean;
}

const SHOW_DELAY_MS = 180;
const EDGE_MARGIN = 10;
const GAP = 8;

function findTooltipHost(start: EventTarget | null): { el: Element; text: string } | null {
  let node: Node | null = start instanceof Node ? start : null;
  let found: { el: Element; text: string } | null = null;
  while (node) {
    if (node instanceof Element) {
      const nativeTitle = node.getAttribute("title");
      if (nativeTitle !== null) {
        const trimmed = nativeTitle.trim();
        if (trimmed) {
          node.setAttribute("data-tooltip", trimmed);
        } else {
          node.removeAttribute("data-tooltip");
        }
        node.removeAttribute("title");
      }
      if (node instanceof SVGElement && node.tagName.toLowerCase() === "svg") {
        const svgTitle = node.querySelector(":scope > title");
        if (svgTitle) {
          const text = svgTitle.textContent?.trim() ?? "";
          if (text && !node.getAttribute("data-tooltip")) {
            node.setAttribute("data-tooltip", text);
          }
          svgTitle.remove();
        }
      }
      if (!found) {
        const tip = node.getAttribute("data-tooltip")?.trim();
        if (tip) {
          found = { el: node, text: tip };
        }
      }
    }
    node = node.parentNode;
  }
  return found;
}

/**
 * Application-wide themed tooltip portal.
 *
 * Promotes any native HTML/SVG `title` attribute to `data-tooltip` on pointer/focus
 * entry (before WebView2 schedules an unstyled OS white-box tooltip) and renders a
 * unified, viewport-clamped floating tooltip using TokenPulse semantic theme tokens.
 */
export function GlobalTooltip() {
  const [state, setState] = useState<TooltipState | null>(null);
  const [pos, setPos] = useState<{ top: number; left: number; ready: boolean }>({
    top: 0,
    left: 0,
    ready: false,
  });
  const tipRef = useRef<HTMLDivElement | null>(null);
  const activeElRef = useRef<Element | null>(null);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    const clearTimer = () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };

    const hide = () => {
      clearTimer();
      activeElRef.current = null;
      setState(null);
    };

    const scheduleShow = (el: Element, text: string) => {
      if (activeElRef.current === el) return;
      clearTimer();
      activeElRef.current = el;
      timerRef.current = window.setTimeout(() => {
        if (activeElRef.current !== el || !el.isConnected) return;
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) return;
        setState({ text, anchorRect: rect, visible: true });
      }, SHOW_DELAY_MS);
    };

    const onPointerOver = (e: Event) => {
      const match = findTooltipHost(e.target);
      if (!match) {
        if (activeElRef.current) hide();
        return;
      }
      scheduleShow(match.el, match.text);
    };

    const onPointerOut = (e: MouseEvent) => {
      const current = activeElRef.current;
      if (!current) return;
      const related = e.relatedTarget;
      if (related instanceof Node && current.contains(related)) return;
      const next = findTooltipHost(related);
      if (next && next.el === current) return;
      hide();
    };

    const onFocusIn = (e: FocusEvent) => {
      const match = findTooltipHost(e.target);
      if (match) scheduleShow(match.el, match.text);
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") hide();
    };

    document.addEventListener("mouseover", onPointerOver, true);
    document.addEventListener("mouseout", onPointerOut, true);
    document.addEventListener("focusin", onFocusIn, true);
    document.addEventListener("focusout", hide, true);
    document.addEventListener("pointerdown", hide, true);
    document.addEventListener("scroll", hide, true);
    document.addEventListener("wheel", hide, true);
    window.addEventListener("blur", hide);
    window.addEventListener("resize", hide);
    window.addEventListener("keydown", onKeyDown, true);

    return () => {
      clearTimer();
      document.removeEventListener("mouseover", onPointerOver, true);
      document.removeEventListener("mouseout", onPointerOut, true);
      document.removeEventListener("focusin", onFocusIn, true);
      document.removeEventListener("focusout", hide, true);
      document.removeEventListener("pointerdown", hide, true);
      document.removeEventListener("scroll", hide, true);
      document.removeEventListener("wheel", hide, true);
      window.removeEventListener("blur", hide);
      window.removeEventListener("resize", hide);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, []);

  useEffect(() => {
    if (!state?.visible) {
      setPos((prev) => (prev.ready ? { ...prev, ready: false } : prev));
      return;
    }
    const compute = () => {
      const el = tipRef.current;
      const rect = state.anchorRect;
      const tipW = el?.offsetWidth ?? 220;
      const tipH = el?.offsetHeight ?? 32;
      let left = rect.left + rect.width / 2 - tipW / 2;
      if (left + tipW > window.innerWidth - EDGE_MARGIN) {
        left = window.innerWidth - tipW - EDGE_MARGIN;
      }
      if (left < EDGE_MARGIN) left = EDGE_MARGIN;

      const spaceAbove = rect.top - EDGE_MARGIN;
      const spaceBelow = window.innerHeight - rect.bottom - EDGE_MARGIN;
      let top: number;
      if (spaceAbove >= tipH + GAP) {
        top = rect.top - tipH - GAP;
      } else if (spaceBelow >= tipH + GAP) {
        top = rect.bottom + GAP;
      } else {
        top = Math.max(EDGE_MARGIN, Math.min(rect.bottom + GAP, window.innerHeight - tipH - EDGE_MARGIN));
      }
      setPos({ top, left, ready: true });
    };
    compute();
    const raf = window.requestAnimationFrame(compute);
    return () => window.cancelAnimationFrame(raf);
  }, [state]);

  if (!state?.visible || typeof document === "undefined") return null;

  return createPortal(
    <div
      ref={tipRef}
      role="tooltip"
      style={{
        position: "fixed",
        top: `${pos.top}px`,
        left: `${pos.left}px`,
        opacity: pos.ready ? 1 : 0,
      }}
      className="pointer-events-none z-[120] max-w-[320px] break-words whitespace-pre-line rounded-lg border border-border/90 bg-popover/95 px-2.5 py-1.5 text-[11px] leading-snug text-popover-foreground shadow-panel backdrop-blur-md transition-opacity duration-100"
    >
      {state.text}
    </div>,
    document.body,
  );
}
