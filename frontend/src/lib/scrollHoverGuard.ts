/**
 * Lightweight global hover suppression for WebView2 / desktop shells.
 *
 * Captures `scroll` events across both `window` and nested scroll containers (e.g. DesktopShell `<main>`)
 * without triggering page-level React re-renders. While scrolling, pointer hover calculations and tooltips
 * are suppressed; after scroll settles (~110ms), hover re-enables only on the next genuine `pointermove`.
 * Also supports post-click/press hover suppression until the pointer moves by at least 2px, without
 * notifying scroll-start listeners.
 */

type ScrollStartListener = () => void;
export type PointerOrigin = { clientX: number; clientY: number };

const POINTER_MOVE_THRESHOLD_PX = 2;
const listeners = new Set<ScrollStartListener>();
let installed = false;
let scrolling = false;
let waitingForPointerMove = false;
let pointerActionSuppressed = false;
let suppressOrigin: PointerOrigin | null = null;
let lastPointer: PointerOrigin | null = null;
let idleTimer: number | null = null;

function notifyScrollStart() {
  for (const fn of listeners) {
    try {
      fn();
    } catch {
      /* ignore listener errors */
    }
  }
}

function handleScrollCapture() {
  const wasActive = scrolling || waitingForPointerMove;
  scrolling = true;
  waitingForPointerMove = true;
  if (!wasActive) {
    notifyScrollStart();
  }
  if (idleTimer != null) {
    window.clearTimeout(idleTimer);
  }
  idleTimer = window.setTimeout(() => {
    scrolling = false;
    idleTimer = null;
  }, 110);
}

function handlePointerMove(event: PointerEvent) {
  const point = { clientX: event.clientX, clientY: event.clientY };
  lastPointer = point;
  if (!scrolling && waitingForPointerMove) {
    waitingForPointerMove = false;
  }
  if (pointerActionSuppressed) {
    if (!suppressOrigin) {
      suppressOrigin = point;
    } else {
      const dx = point.clientX - suppressOrigin.clientX;
      const dy = point.clientY - suppressOrigin.clientY;
      if (dx * dx + dy * dy >= POINTER_MOVE_THRESHOLD_PX * POINTER_MOVE_THRESHOLD_PX) {
        pointerActionSuppressed = false;
        suppressOrigin = null;
      }
    }
  }
}

export function ensureScrollHoverGuard(): void {
  if (installed || typeof window === "undefined") return;
  installed = true;
  window.addEventListener("scroll", handleScrollCapture, { capture: true, passive: true });
  window.addEventListener("pointermove", handlePointerMove, { capture: true, passive: true });
}

/**
 * Suppress pointer-driven hover tooltips after a press/click until the user genuinely moves
 * the pointer (>= 2px). Does not set `scrolling = true` or notify scroll-start listeners.
 */
export function suppressHoverUntilPointerMove(origin?: PointerOrigin | null): void {
  ensureScrollHoverGuard();
  pointerActionSuppressed = true;
  if (origin && Number.isFinite(origin.clientX) && Number.isFinite(origin.clientY)) {
    suppressOrigin = { clientX: origin.clientX, clientY: origin.clientY };
  } else {
    suppressOrigin = lastPointer;
  }
}

/** True while scrolling, waiting for post-scroll pointer movement, or after a recent click/press. */
export function isScrollHoverSuppressed(): boolean {
  ensureScrollHoverGuard();
  return scrolling || waitingForPointerMove || pointerActionSuppressed;
}

/** Subscribe to the start of a scroll burst (e.g. to close an open tooltip or HoverCard immediately). */
export function subscribeScrollStart(listener: ScrollStartListener): () => void {
  ensureScrollHoverGuard();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
