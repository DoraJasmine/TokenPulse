import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";

interface ModalProps {
  open?: boolean;
  onClose: () => void;
  closeDisabled?: boolean;
  labelledBy?: string;
  describedBy?: string;
  ariaLabel?: string;
  widthClassName?: string;
  align?: "center" | "top";
  initialFocusRef?: RefObject<HTMLElement | null>;
  panelClassName?: string;
  children: ReactNode;
}

const stack: { id: string; panel: HTMLElement; opener: Element | null }[] = [];

export function hasOpenModal(): boolean {
  return stack.length > 0;
}

function tabStops(panel: HTMLElement) {
  const candidates = panel.querySelectorAll<HTMLElement>(
    'a[href], button, input, select, textarea, [tabindex], [contenteditable="true"], summary',
  );
  return Array.from(candidates).filter((el) =>
    el.tabIndex >= 0 && !el.matches(":disabled") && !el.closest("[inert]") &&
    el.getClientRects().length > 0 && getComputedStyle(el).visibility === "visible",
  );
}

export function Modal({
  open = true,
  onClose,
  closeDisabled = false,
  labelledBy,
  describedBy,
  ariaLabel,
  widthClassName = "max-w-lg",
  align = "center",
  initialFocusRef,
  panelClassName = "",
  children,
}: ModalProps) {
  const id = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const backdropDown = useRef(false);
  const [rendered, setRendered] = useState(open);

  if (open && !rendered) {
    setRendered(true);
  }

  useEffect(() => {
    if (open) return;
    if (!rendered) return;
    const reduced =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (reduced) {
      setRendered(false);
      return;
    }
    const timer = window.setTimeout(() => setRendered(false), 135);
    return () => window.clearTimeout(timer);
  }, [open, rendered]);

  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (!open || !rendered || !panel) return;
    const entry = { id, panel, opener: document.activeElement };
    const background = stack.at(-1)?.panel ?? document.getElementById("root");
    if (background) background.inert = true;
    stack.push(entry);
    const initial = initialFocusRef?.current;
    if (initial && panel.contains(initial)) initial.focus({ preventScroll: true });
    if (!panel.contains(document.activeElement)) {
      (tabStops(panel)[0] ?? panel).focus({ preventScroll: true });
    }

    return () => {
      const index = stack.indexOf(entry);
      stack.splice(index, 1);
      const above = stack[index];
      if (above) {
        // A lower dialog can disappear while another one is still open.
        if (panel.contains(above.opener)) above.opener = entry.opener;
        return;
      }
      const previous = stack.at(-1)?.panel ?? document.getElementById("root");
      if (previous) previous.inert = false;
      if (entry.opener instanceof HTMLElement && entry.opener.isConnected) {
        entry.opener.focus({ preventScroll: true });
      }
    };
  }, [open, rendered, id, initialFocusRef]);

  useLayoutEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const top = stack.at(-1);
      if (top?.id !== id || event.isComposing) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        if (!closeDisabled) onClose();
        return;
      }
      if (event.key !== "Tab") return;
      const stops = tabStops(top.panel);
      const first = stops[0] ?? top.panel;
      const last = stops.at(-1) ?? top.panel;
      const active = document.activeElement;
      if (!stops.length || active === (event.shiftKey ? first : last) || active === top.panel || !top.panel.contains(active)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [open, id, closeDisabled, onClose]);

  if (!rendered) return null;
  const stateAttr = open ? "open" : "closing";
  return createPortal(
    <div
      data-state={stateAttr}
      className={`tp-modal-backdrop fixed inset-0 z-[70] flex justify-center bg-[var(--overlay-scrim)] px-4 ${
        align === "top" ? "items-start pt-[10dvh]" : "items-center"
      }`}
      onMouseDown={(event) => {
        backdropDown.current = event.target === event.currentTarget && !closeDisabled;
      }}
      onClick={(event) => {
        event.stopPropagation();
        const dismiss = backdropDown.current && event.target === event.currentTarget;
        backdropDown.current = false;
        if (dismiss && !closeDisabled && stack.at(-1)?.id === id) onClose();
      }}
    >
      <div
        ref={panelRef}
        data-state={stateAttr}
        role="dialog"
        aria-modal="true"
        aria-labelledby={labelledBy}
        aria-describedby={describedBy}
        aria-label={ariaLabel}
        tabIndex={-1}
        className={`tp-well tp-modal-panel max-h-[90dvh] w-full overflow-y-auto overscroll-contain shadow-[var(--shadow-panel)] ${widthClassName} ${panelClassName}`}
      >
        {children}
      </div>
    </div>,
    document.body,
  );
}
