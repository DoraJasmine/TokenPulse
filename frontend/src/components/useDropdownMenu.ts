import { useLayoutEffect, useRef, type KeyboardEvent } from "react";
import { dropdownPosition, dropdownSpace, dropdownTransformOrigin, isWithinMenuTree } from "./dropdown";

type MenuKind = "left" | "right" | "dialog";

// Maps each open portaled menu element to its logical owning container so nested menus stay linked.
const openMenuOwners = new WeakMap<Node, Node>();
const openMenuStack: HTMLElement[] = [];

function scrollOptionIntoMenu(menu: HTMLElement, option: HTMLElement) {
  const list = option.closest<HTMLElement>("[data-options]") ?? menu;
  if (list.scrollHeight <= list.clientHeight) return;
  const listRect = list.getBoundingClientRect();
  const optRect = option.getBoundingClientRect();
  if (optRect.top < listRect.top) {
    list.scrollTop -= listRect.top - optRect.top + 4;
  } else if (optRect.bottom > listRect.bottom) {
    list.scrollTop += optRect.bottom - listRect.bottom + 4;
  }
}

export function useDropdownMenu(
  open: boolean,
  onOpenChange: (value: boolean) => void,
  kind: MenuKind = "left",
) {
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const openDirection = useRef<"ArrowUp" | "ArrowDown" | null>(null);

  const close = () => {
    onOpenChange(false);
    triggerRef.current?.focus({ preventScroll: true });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (open && event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (kind === "dialog") return;
    const key = event.key;
    const menu = menuRef.current;
    if (key === "Enter" && menu && event.target instanceof HTMLInputElement) {
      event.preventDefault();
      menu.querySelector<HTMLButtonElement>("[data-options] [role=option]")?.click();
      return;
    }
    if (key !== "ArrowDown" && key !== "ArrowUp") return;
    event.preventDefault();
    if (!menu) {
      openDirection.current = key;
      onOpenChange(true);
      return;
    }
    const items = Array.from(menu.querySelectorAll<HTMLElement>("[role=option]"));
    if (!items.length) return;
    if (key === "ArrowDown" && event.target instanceof HTMLInputElement && event.target.value.trim()) {
      const firstMatch = menu.querySelector<HTMLElement>("[data-options] [role=option]");
      if (firstMatch) {
        firstMatch.focus({ preventScroll: true });
        scrollOptionIntoMenu(menu, firstMatch);
      }
      return;
    }
    const current = items.findIndex((item) => item === event.target);
    const next = key === "ArrowDown" ? current + 1 : current <= 0 ? items.length - 1 : current - 1;
    const nextItem = items[next % items.length];
    if (nextItem) {
      nextItem.focus({ preventScroll: true });
      scrollOptionIntoMenu(menu, nextItem);
    }
  };

  useLayoutEffect(() => {
    const container = containerRef.current;
    const trigger = triggerRef.current;
    const menu = menuRef.current;
    if (!open || !container || !trigger || !menu) return;

    const openedAt = performance.now();
    const isPortaled = !container.contains(menu);
    // Register owner and stack BEFORE focusing inside the menu so parent popovers see nested focusin as internal.
    openMenuOwners.set(menu, container);
    openMenuStack.push(menu);

    const limits: Element[] = [];
    if (!isPortaled) {
      for (let node = container.parentElement; node && node !== document.body; node = node.parentElement) {
        if (node.tagName === "MAIN" || getComputedStyle(node).overflow !== "visible") limits.push(node);
      }
    }

    const reposition = () => {
      const rect = trigger.getBoundingClientRect();
      const vw = document.documentElement.clientWidth;
      const vh = window.innerHeight;
      const bounds = { left: 4, top: 4, right: vw - 4, bottom: vh - 4 };
      for (const limit of limits) {
        const box = limit.getBoundingClientRect();
        bounds.left = Math.max(bounds.left, box.left);
        bounds.right = Math.min(bounds.right, box.right);
        bounds.top = Math.max(bounds.top, box.top);
        bounds.bottom = Math.min(bounds.bottom, box.bottom);
      }
      const space = dropdownSpace(rect, bounds);
      menu.style.setProperty("--menu-min-width", `${space.minWidth}px`);
      menu.style.setProperty("--menu-available", `${space.available}px`);
      // Measure unconstrained height so a previous flip cannot bias the next one.
      menu.style.removeProperty("--menu-height");
      const { width, height } = menu.getBoundingClientRect();
      const anchor = kind === "right" ? rect.right - width : rect.left;
      const position = dropdownPosition(space, width, height, anchor);
      const gap = 6;

      if (isPortaled) {
        menu.style.position = "fixed";
        menu.style.left = `${position.left}px`;
        if (position.upward) {
          menu.style.top = "auto";
          menu.style.bottom = `${Math.max(8, vh - rect.top + gap)}px`;
        } else {
          menu.style.bottom = "auto";
          menu.style.top = `${Math.max(8, rect.bottom + gap)}px`;
        }
      } else {
        const parent = container.getBoundingClientRect();
        menu.style.left = `${position.left - parent.left}px`;
        menu.style.top = position.upward ? "auto" : `${rect.bottom - parent.top + gap}px`;
        menu.style.bottom = position.upward ? `${parent.bottom - rect.top + gap}px` : "auto";
      }

      menu.style.setProperty("--menu-height", `${position.maxHeight}px`);
      menu.dataset.side = position.upward ? "top" : "bottom";
      menu.style.transformOrigin = dropdownTransformOrigin(rect, position.left, width, position.upward, kind);
    };

    reposition();
    if (kind !== "dialog") {
      const options = menu.querySelectorAll<HTMLElement>("[role=option]");
      const first = openDirection.current === "ArrowUp" ? options[options.length - 1] : options[0];
      const target = openDirection.current
        ? first
        : menu.querySelector<HTMLElement>("input") ?? menu.querySelector<HTMLElement>("[aria-selected=true]") ?? first;
      if (target) {
        target.focus({ preventScroll: true });
        if (target.matches("[role=option]")) scrollOptionIntoMenu(menu, target);
      }
      openDirection.current = null;
    }

    const observer = new ResizeObserver(reposition);
    for (const element of [...limits, trigger, container, menu]) observer.observe(element);

    const dismiss = (event: Event) => {
      if (!(event.target instanceof Node)) return;
      if (isWithinMenuTree(event.target, container, menu, openMenuOwners)) return;
      // Clicking non-focusable areas inside a menu inside <main tabIndex={-1}> focuses <main>;
      // pointerdown handles real outside clicks.
      if (event.type === "focusin" && event.target.contains(container)) return;
      onOpenChange(false);
    };

    const onCaptureKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape" && !event.isComposing && openMenuStack.at(-1) === menu) {
        event.preventDefault();
        event.stopPropagation();
        close();
      }
    };

    const onScroll = (event: Event) => {
      if (event.target instanceof Node && isWithinMenuTree(event.target, container, menu, openMenuOwners)) return;
      if (performance.now() - openedAt < 80) return;
      if (kind !== "dialog") {
        // Close non-dialog dropdown menus when outer page scrolls so they never detach or cross sticky headers.
        onOpenChange(false);
        return;
      }
      const rect = trigger.getBoundingClientRect();
      if (rect.bottom < 0 || rect.top > window.innerHeight) {
        onOpenChange(false);
        return;
      }
      reposition();
    };

    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("focusin", dismiss);
    document.addEventListener("keydown", onCaptureKeyDown, true);
    window.addEventListener("resize", reposition);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      openMenuOwners.delete(menu);
      const stackIdx = openMenuStack.lastIndexOf(menu);
      if (stackIdx >= 0) openMenuStack.splice(stackIdx, 1);
      observer.disconnect();
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("focusin", dismiss);
      document.removeEventListener("keydown", onCaptureKeyDown, true);
      window.removeEventListener("resize", reposition);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [open, onOpenChange, kind]);

  return { containerRef, triggerRef, menuRef, onKeyDown, close };
}
