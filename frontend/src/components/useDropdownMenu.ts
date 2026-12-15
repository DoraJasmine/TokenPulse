import { useLayoutEffect, useRef } from "react";

/** Keep inline menus inside the scrollable shell, including after a sidebar resize. */
export function useDropdownMenu(open: boolean, onOpenChange: (value: boolean) => void) {
  const containerRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const container = containerRef.current;
    const menu = menuRef.current;
    if (!open || !container || !menu) return;

    const main = container.closest("main");
    const reposition = () => {
      const bounds = main?.getBoundingClientRect();
      const left = Math.max(0, bounds?.left ?? 0) + 8;
      const right = Math.min(document.documentElement.clientWidth, bounds?.right ?? window.innerWidth) - 12;
      menu.style.maxWidth = "";
      menu.style.transform = "";
      if (menu.offsetWidth > right - left) menu.style.maxWidth = `${right - left}px`;
      const rect = menu.getBoundingClientRect();
      const offset = Math.max(left - rect.left, Math.min(0, right - rect.right));
      menu.style.transform = `translateX(${offset}px)`;
    };
    reposition();
    const observer = new ResizeObserver(reposition);
    observer.observe(main ?? document.documentElement);
    observer.observe(container);
    observer.observe(menu);

    const dismiss = (event: MouseEvent) => {
      if (event.target instanceof Node && !container.contains(event.target)) onOpenChange(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      onOpenChange(false);
      container.querySelector("button")?.focus();
    };
    document.addEventListener("mousedown", dismiss);
    window.addEventListener("keydown", escape);
    window.addEventListener("resize", reposition);
    return () => {
      observer.disconnect();
      document.removeEventListener("mousedown", dismiss);
      window.removeEventListener("keydown", escape);
      window.removeEventListener("resize", reposition);
    };
  }, [open, onOpenChange]);

  return { containerRef, menuRef };
}
