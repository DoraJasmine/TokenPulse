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

const ACCESSIBLE_NAME_SELECTOR = "button, a, [role='button'], input, textarea, select";
const synthesizedAriaEls = new WeakSet<Element>();

function syncAccessibleName(el: Element, text: string | null) {
  if (el.closest("[aria-hidden='true']")) return;
  if (text) {
    if (synthesizedAriaEls.has(el)) {
      el.setAttribute("aria-label", text);
      return;
    }
    if (el.hasAttribute("aria-label") || el.hasAttribute("aria-labelledby")) return;
    const isIconSvg = el instanceof SVGElement && el.getAttribute("role") === "img";
    const needsName =
      (isIconSvg || el.matches(ACCESSIBLE_NAME_SELECTOR)) && !(el.textContent ?? "").trim();
    if (needsName) {
      el.setAttribute("aria-label", text);
      synthesizedAriaEls.add(el);
    }
    return;
  }
  if (synthesizedAriaEls.has(el)) {
    el.removeAttribute("aria-label");
    synthesizedAriaEls.delete(el);
  }
}

function migrateTitleAttr(el: Element): { changed: boolean; text: string | null } {
  const nativeTitle = el.getAttribute("title");
  if (nativeTitle === null) {
    return { changed: false, text: el.getAttribute("data-tooltip")?.trim() || null };
  }
  const trimmed = nativeTitle.trim();
  if (trimmed) {
    el.setAttribute("data-tooltip", trimmed);
    syncAccessibleName(el, trimmed);
  } else {
    el.removeAttribute("data-tooltip");
    syncAccessibleName(el, null);
  }
  el.removeAttribute("title");
  return { changed: true, text: trimmed || null };
}

function migrateSvgTitle(svg: SVGElement): { changed: boolean; text: string | null } {
  const svgTitle = svg.querySelector(":scope > title");
  if (!svgTitle) {
    return { changed: false, text: svg.getAttribute("data-tooltip")?.trim() || null };
  }
  const trimmed = svgTitle.textContent?.trim() ?? "";
  if (trimmed && !svg.getAttribute("data-tooltip")) {
    svg.setAttribute("data-tooltip", trimmed);
    syncAccessibleName(svg, trimmed);
  }
  svgTitle.remove();
  return { changed: true, text: svg.getAttribute("data-tooltip")?.trim() || null };
}

function migrateSubtree(root: Element, onMigrated?: (el: Element, text: string | null) => void) {
  const first = migrateTitleAttr(root);
  if (first.changed) onMigrated?.(root, first.text);
  if (root instanceof SVGElement && root.tagName.toLowerCase() === "svg") {
    const svgRes = migrateSvgTitle(root);
    if (svgRes.changed) onMigrated?.(root, svgRes.text);
  }
  if (!root.firstElementChild) return;
  const matches = root.querySelectorAll("[title], svg > title");
  for (const node of matches) {
    if (node.hasAttribute("title")) {
      const res = migrateTitleAttr(node);
      if (res.changed) onMigrated?.(node, res.text);
    }
    if (
      node.tagName.toLowerCase() === "title" &&
      node.parentElement instanceof SVGElement &&
      node.parentElement.tagName.toLowerCase() === "svg"
    ) {
      const res = migrateSvgTitle(node.parentElement);
      if (res.changed) onMigrated?.(node.parentElement, res.text);
    }
  }
}

function findTooltipHost(start: EventTarget | null): { el: Element; text: string } | null {
  let node: Node | null = start instanceof Node ? start : null;
  let found: { el: Element; text: string } | null = null;
  while (node) {
    if (node instanceof Element) {
      migrateTitleAttr(node);
      if (node instanceof SVGElement && node.tagName.toLowerCase() === "svg") {
        migrateSvgTitle(node);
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
 * Proactively migrates native HTML/SVG `title` attributes to `data-tooltip` via a lightweight
 * `MutationObserver` on `document.body` (plus capture-phase listeners as a fallback) so React
 * re-renders that rewrite dynamic `title` props while the pointer stays stationary never leak
 * unstyled OS default tooltips. Preserves accessible names on icon-only controls without labels.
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
  const activeTextRef = useRef("");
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
      activeTextRef.current = "";
      setState(null);
    };

    const syncActiveTooltip = (el: Element, nextText: string | null) => {
      if (activeElRef.current !== el) return;
      if (!nextText) {
        hide();
        return;
      }
      activeTextRef.current = nextText;
      setState((prev) => {
        if (!prev || !prev.visible || activeElRef.current !== el) return prev;
        if (prev.text === nextText) return prev;
        const rect = el.isConnected ? el.getBoundingClientRect() : prev.anchorRect;
        return { ...prev, text: nextText, anchorRect: rect };
      });
    };

    const scheduleShow = (el: Element, text: string) => {
      if (activeElRef.current === el) {
        syncActiveTooltip(el, text);
        return;
      }
      clearTimer();
      activeElRef.current = el;
      activeTextRef.current = text;
      timerRef.current = window.setTimeout(() => {
        if (activeElRef.current !== el || !el.isConnected) return;
        const latestText = el.getAttribute("data-tooltip")?.trim() || activeTextRef.current;
        if (!latestText) {
          hide();
          return;
        }
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) return;
        setState({ text: latestText, anchorRect: rect, visible: true });
      }, SHOW_DELAY_MS);
    };

    const isInsideSelf = (node: Node | null) =>
      Boolean(node && tipRef.current && (node === tipRef.current || tipRef.current.contains(node)));

    let observer: MutationObserver | null = null;
    if (typeof MutationObserver !== "undefined" && document.body) {
      migrateSubtree(document.body);
      observer = new MutationObserver((records) => {
        for (const record of records) {
          if (record.type === "attributes") {
            const target = record.target;
            if (!(target instanceof Element) || isInsideSelf(target)) continue;
            if (!target.hasAttribute("title")) continue;
            const res = migrateTitleAttr(target);
            if (res.changed) syncActiveTooltip(target, res.text);
            continue;
          }
          if (isInsideSelf(record.target)) continue;
          for (const added of record.addedNodes) {
            if (!(added instanceof Element) || isInsideSelf(added)) continue;
            if (
              added.tagName.toLowerCase() === "title" &&
              added.parentElement instanceof SVGElement &&
              added.parentElement.tagName.toLowerCase() === "svg"
            ) {
              const res = migrateSvgTitle(added.parentElement);
              if (res.changed) syncActiveTooltip(added.parentElement, res.text);
            } else {
              migrateSubtree(added, syncActiveTooltip);
            }
          }
        }
      });
      observer.observe(document.body, {
        attributes: true,
        attributeFilter: ["title"],
        childList: true,
        subtree: true,
      });
    }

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
      if (!(e.target instanceof Element)) return;
      let focusVisible = false;
      try {
        focusVisible = e.target.matches(":focus-visible");
      } catch {
        focusVisible = false;
      }
      if (!focusVisible) return;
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
      observer?.disconnect();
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
