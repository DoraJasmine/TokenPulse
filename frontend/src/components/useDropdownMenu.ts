import { useLayoutEffect, useRef, type KeyboardEvent } from "react";
import { dropdownPosition, dropdownSpace } from "./dropdown";

type MenuKind = "left" | "right" | "dialog";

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
      menu.querySelector<HTMLElement>("[data-options] [role=option]")?.focus();
      return;
    }
    const current = items.findIndex((item) => item === event.target);
    const next = key === "ArrowDown" ? current + 1 : current <= 0 ? items.length - 1 : current - 1;
    items[next % items.length]?.focus();
  };

  useLayoutEffect(() => {
    const container = containerRef.current;
    const trigger = triggerRef.current;
    const menu = menuRef.current;
    if (!open || !container || !trigger || !menu) return;

    // Inline menus also have to fit scrollable tables and modal bodies.
    const limits: Element[] = [];
    for (let node = container.parentElement; node && node !== document.body; node = node.parentElement) {
      if (node.tagName === "MAIN" || getComputedStyle(node).overflow !== "visible") limits.push(node);
    }
    const reposition = () => {
      const rect = trigger.getBoundingClientRect();
      const bounds = { left: 0, top: 0, right: document.documentElement.clientWidth, bottom: window.innerHeight };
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
      const parent = container.getBoundingClientRect();
      menu.style.left = `${position.left - parent.left}px`;
      menu.style.setProperty("--menu-height", `${position.maxHeight}px`);
      menu.style.top = position.upward ? "auto" : `${rect.bottom - parent.top + 4}px`;
      menu.style.bottom = position.upward ? `${parent.bottom - rect.top + 4}px` : "auto";
    };
    reposition();
    if (kind !== "dialog") {
      const options = menu.querySelectorAll<HTMLElement>("[role=option]");
      const first = openDirection.current === "ArrowUp" ? options[options.length - 1] : options[0];
      const target = openDirection.current
        ? first
        : menu.querySelector<HTMLElement>("input") ?? menu.querySelector<HTMLElement>("[aria-selected=true]") ?? first;
      target?.focus();
      openDirection.current = null;
    }

    const observer = new ResizeObserver(reposition);
    for (const element of [...limits, trigger, container, menu]) observer.observe(element);
    const dismiss = (event: Event) => {
      if (!(event.target instanceof Node) || container.contains(event.target)) return;
      // Clicking non-focusable areas (e.g., SVG icons or padding) inside a menu inside
      // <main tabIndex={-1}> focuses the ancestor <main>; pointerdown handles real outside clicks.
      if (event.type === "focusin" && event.target.contains(container)) return;
      onOpenChange(false);
    };
    const onScroll = (event: Event) => {
      if (event.target instanceof Node && menu.contains(event.target)) return;
      reposition();
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("focusin", dismiss);
    window.addEventListener("resize", reposition);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      observer.disconnect();
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("focusin", dismiss);
      window.removeEventListener("resize", reposition);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [open, onOpenChange, kind]);

  return { containerRef, triggerRef, menuRef, onKeyDown, close };
}
