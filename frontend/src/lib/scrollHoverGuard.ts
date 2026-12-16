/**
 * Lightweight global scroll-active hover suppression for WebView2 / desktop shells.
 *
 * Captures `scroll` events across both `window` and nested scroll containers (e.g. DesktopShell `<main>`)
 * without triggering page-level React re-renders. While scrolling, pointer hover calculations and tooltips
 * are suppressed; after scroll settles (~110ms), hover re-enables only on the next genuine `pointermove`.
 */

type ScrollStartListener = () => void;

const listeners = new Set<ScrollStartListener>();
let installed = false;
let scrolling = false;
let waitingForPointerMove = false;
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

function handlePointerMove() {
  if (!scrolling && waitingForPointerMove) {
    waitingForPointerMove = false;
  }
}

export function ensureScrollHoverGuard(): void {
  if (installed || typeof window === "undefined") return;
  installed = true;
  window.addEventListener("scroll", handleScrollCapture, { capture: true, passive: true });
  window.addEventListener("pointermove", handlePointerMove, { capture: true, passive: true });
}

/** True while scrolling or before the user intentionally moves the pointer after scrolling stops. */
export function isScrollHoverSuppressed(): boolean {
  ensureScrollHoverGuard();
  return scrolling || waitingForPointerMove;
}

/** Subscribe to the start of a scroll burst (e.g. to close an open tooltip or HoverCard immediately). */
export function subscribeScrollStart(listener: ScrollStartListener): () => void {
  ensureScrollHoverGuard();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
