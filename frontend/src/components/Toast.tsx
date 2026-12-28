import { useEffect, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { IconCheck, IconClose, IconInfo } from "./Icons";

export type ToastTone = "default" | "success" | "warning" | "error";

export interface ToastAction {
  label: string;
  onClick: () => void;
}

export interface ToastOptions {
  id?: string;
  tone?: ToastTone;
  description?: string;
  durationMs?: number;
  action?: ToastAction;
}

interface ToastRecord {
  id: string;
  message: string;
  description?: string;
  tone: ToastTone;
  durationMs: number;
  action?: ToastAction;
  closing: boolean;
  seq: number;
}

interface ToastSnapshot {
  items: readonly ToastRecord[];
  announcement: string;
}

const MAX_VISIBLE = 3;
const EXIT_MS = 170;

let nextId = 1;
let nextSeq = 1;
let items: ToastRecord[] = [];
let announcement = "";
let announcementToggle = false;
let snapshot: ToastSnapshot = { items, announcement };

const listeners = new Set<() => void>();
const dismissTimers = new Map<string, number>();
const removeTimers = new Map<string, number>();
const pausedAt = new Map<string, number>();
const remainingMs = new Map<string, number>();
const startedAt = new Map<string, number>();

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches)
  );
}

function emit() {
  snapshot = { items, announcement };
  for (const listener of listeners) listener();
}

function clearTimersFor(id: string) {
  const dt = dismissTimers.get(id);
  if (dt !== undefined) {
    window.clearTimeout(dt);
    dismissTimers.delete(id);
  }
  const rt = removeTimers.get(id);
  if (rt !== undefined) {
    window.clearTimeout(rt);
    removeTimers.delete(id);
  }
}

function removeNow(id: string) {
  clearTimersFor(id);
  pausedAt.delete(id);
  remainingMs.delete(id);
  startedAt.delete(id);
  const next = items.filter((item) => item.id !== id);
  if (next.length !== items.length) {
    items = next;
    emit();
  }
}

function scheduleAutoDismiss(id: string, delayMs: number) {
  if (typeof window === "undefined" || delayMs <= 0) return;
  const existing = dismissTimers.get(id);
  if (existing !== undefined) window.clearTimeout(existing);
  remainingMs.set(id, delayMs);
  startedAt.set(id, Date.now());
  pausedAt.delete(id);
  dismissTimers.set(
    id,
    window.setTimeout(() => {
      dismissTimers.delete(id);
      dismissToast(id);
    }, delayMs),
  );
}

function pauseToast(id: string) {
  if (pausedAt.has(id)) return;
  const dt = dismissTimers.get(id);
  if (dt !== undefined) {
    window.clearTimeout(dt);
    dismissTimers.delete(id);
  }
  const start = startedAt.get(id);
  const rem = remainingMs.get(id);
  if (start !== undefined && rem !== undefined) {
    const elapsed = Date.now() - start;
    remainingMs.set(id, Math.max(400, rem - elapsed));
  }
  pausedAt.set(id, Date.now());
}

function resumeToast(id: string) {
  if (!pausedAt.has(id)) return;
  pausedAt.delete(id);
  const item = items.find((entry) => entry.id === id && !entry.closing);
  if (!item) return;
  const rem = remainingMs.get(id) ?? item.durationMs;
  scheduleAutoDismiss(id, rem);
}

export function dismissToast(id?: string): void {
  if (id === undefined) {
    for (const entry of items) {
      clearTimersFor(entry.id);
    }
    if (prefersReducedMotion() || typeof window === "undefined") {
      items = [];
      emit();
      return;
    }
    if (!items.length) return;
    items = items.map((entry) => (entry.closing ? entry : { ...entry, closing: true }));
    emit();
    for (const entry of items) {
      removeTimers.set(
        entry.id,
        window.setTimeout(() => removeNow(entry.id), EXIT_MS),
      );
    }
    return;
  }

  const target = items.find((entry) => entry.id === id);
  if (!target || target.closing) return;
  clearTimersFor(id);

  if (prefersReducedMotion() || typeof window === "undefined") {
    removeNow(id);
    return;
  }

  items = items.map((entry) => (entry.id === id ? { ...entry, closing: true } : entry));
  emit();
  removeTimers.set(
    id,
    window.setTimeout(() => removeNow(id), EXIT_MS),
  );
}

function pushToast(message: string, options?: ToastOptions): string {
  const tone: ToastTone = options?.tone ?? "default";
  const id = options?.id ?? `tp-toast-${nextId++}`;
  const defaultDuration = options?.action || tone === "error" || tone === "warning" ? 4800 : 3000;
  const durationMs = options?.durationMs ?? defaultDuration;
  const record: ToastRecord = {
    id,
    message,
    description: options?.description,
    tone,
    durationMs,
    action: options?.action,
    closing: false,
    seq: nextSeq++,
  };

  clearTimersFor(id);
  const withoutSame = items.filter((entry) => entry.id !== id);
  const activeCount = withoutSame.filter((entry) => !entry.closing).length;
  let nextItems = withoutSame;
  if (activeCount >= MAX_VISIBLE) {
    const oldestActive = withoutSame.find((entry) => !entry.closing);
    if (oldestActive) {
      clearTimersFor(oldestActive.id);
      nextItems = withoutSame.filter((entry) => entry.id !== oldestActive.id);
    }
  }
  items = [...nextItems, record];

  // Alternate a trailing zero-width space when identical copy repeats so screen readers re-announce.
  const fullAnnouncement = record.description ? `${record.message}：${record.description}` : record.message;
  announcementToggle = !announcementToggle;
  announcement = announcementToggle ? `${fullAnnouncement}\u200B` : fullAnnouncement;

  emit();
  scheduleAutoDismiss(id, durationMs);
  return id;
}

type ToastFn = ((message: string, options?: ToastOptions) => string) & {
  success: (message: string, options?: Omit<ToastOptions, "tone">) => string;
  warning: (message: string, options?: Omit<ToastOptions, "tone">) => string;
  error: (message: string, options?: Omit<ToastOptions, "tone">) => string;
  dismiss: (id?: string) => void;
};

export const toast: ToastFn = Object.assign(pushToast, {
  success: (message: string, options?: Omit<ToastOptions, "tone">) =>
    pushToast(message, { ...options, tone: "success" }),
  warning: (message: string, options?: Omit<ToastOptions, "tone">) =>
    pushToast(message, { ...options, tone: "warning" }),
  error: (message: string, options?: Omit<ToastOptions, "tone">) =>
    pushToast(message, { ...options, tone: "error" }),
  dismiss: dismissToast,
});

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): ToastSnapshot {
  return snapshot;
}

function ToastIcon({ tone }: { tone: ToastTone }) {
  if (tone === "success") {
    return (
      <span className="tp-toast-icon" data-tone="success" aria-hidden="true">
        <IconCheck size={12} strokeWidth={2.2} />
      </span>
    );
  }
  if (tone === "error") {
    return (
      <span className="tp-toast-icon" data-tone="error" aria-hidden="true">
        <IconClose size={12} strokeWidth={2.2} />
      </span>
    );
  }
  if (tone === "warning") {
    return (
      <span className="tp-toast-icon" data-tone="warning" aria-hidden="true">
        <IconInfo size={12} strokeWidth={2} />
      </span>
    );
  }
  return (
    <span className="tp-toast-icon" data-tone="default" aria-hidden="true">
      <IconInfo size={12} strokeWidth={2} />
    </span>
  );
}

/**
 * Global toast portal positioned cleanly above the bottom status bar.
 * Mount once near the app root (`App.tsx`). Keeps a persistent `aria-live="polite"`
 * region mounted so screen readers reliably announce every toast.
 */
export function ToastViewport(): ReactNode {
  const state = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  useEffect(() => {
    const onVisibility = () => {
      if (document.hidden) {
        for (const item of items) {
          if (!item.closing) pauseToast(item.id);
        }
      } else {
        for (const item of items) {
          if (!item.closing) resumeToast(item.id);
        }
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);

  if (typeof document === "undefined") return null;

  return createPortal(
    <div className="tp-toast-viewport" aria-label="通知提示">
      <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {state.announcement}
      </div>
      {state.items.map((item) => (
        <div
          key={`${item.id}-${item.seq}`}
          data-tone={item.tone}
          data-state={item.closing ? "closing" : "open"}
          onMouseEnter={() => pauseToast(item.id)}
          onMouseLeave={() => resumeToast(item.id)}
          onFocus={() => pauseToast(item.id)}
          onBlur={() => resumeToast(item.id)}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.stopPropagation();
              dismissToast(item.id);
            }
          }}
          className="tp-toast"
        >
          <ToastIcon tone={item.tone} />
          <div className="min-w-0 flex-1">
            <div className="text-xs font-medium leading-snug text-popover-foreground">
              {item.message}
            </div>
            {item.description ? (
              <div className="mt-0.5 text-[11px] leading-snug text-muted-foreground">
                {item.description}
              </div>
            ) : null}
          </div>
          {item.action ? (
            <button
              type="button"
              onClick={() => {
                item.action?.onClick();
                dismissToast(item.id);
              }}
              className="tp-toast-action"
            >
              {item.action.label}
            </button>
          ) : null}
          <button
            type="button"
            aria-label="关闭提示"
            onClick={() => dismissToast(item.id)}
            className="tp-toast-close"
          >
            <IconClose size={12} />
          </button>
        </div>
      ))}
    </div>,
    document.body,
  );
}
