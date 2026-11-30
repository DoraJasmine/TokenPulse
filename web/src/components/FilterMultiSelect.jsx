import React, { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { fmtTokens } from "@/format";
import { ChevronDown } from "lucide-react";

/**
 * Checkbox multi-select dropdown. Empty selection = "all".
 * Stays open while toggling; closes on outside click / Escape.
 *
 * Keyboard model (ARIA listbox practices):
 * - opening moves focus to the first option; ↑/↓/Home/End move a roving
 *   focus across options; Enter/Space toggles the focused option natively.
 * - Escape closes the list and returns focus to the trigger button.
 */
export function FilterMultiSelect({
  options = [],
  value = [],
  onChange,
  allLabel,
  ariaLabel,
  className,
  triggerClassName,
  searchable = false,
  searchPlaceholder = "Search…",
  clearLabel = "Clear",
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const rootRef = useRef(null);
  const triggerRef = useRef(null);
  const optionRefs = useRef([]);
  const selected = useMemo(() => new Set(value || []), [value]);
  const optionIds = useMemo(
    () => (options || []).map((o) => o.value).filter((v) => v != null && v !== ""),
    [options]
  );
  // Empty selection = all. Selecting every option is equivalent — collapse to [].
  const isAllSelected =
    !value?.length ||
    (optionIds.length > 0 &&
      value.length === optionIds.length &&
      optionIds.every((id) => selected.has(id)));

  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase();
    if (!needle) return options;
    return options.filter((o) => {
      const hay = `${o.label || ""} ${o.value || ""} ${o.meta || ""}`.toLowerCase();
      return hay.includes(needle);
    });
  }, [options, q]);

  // Roving focus always starts at the top of the (filtered) list.
  useEffect(() => {
    if (open) setActiveIndex(0);
  }, [open, q]);

  // Opening the list moves focus to the first option (AP listbox pattern).
  useEffect(() => {
    if (!open) return undefined;
    const id = requestAnimationFrame(() => optionRefs.current[0]?.focus());
    return () => cancelAnimationFrame(id);
  }, [open]);

  useEffect(() => {
    if (!open) return undefined;
    const onDoc = (e) => {
      if (rootRef.current && !rootRef.current.contains(e.target)) setOpen(false);
    };
    const onKey = (e) => {
      if (e.key === "Escape") {
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  // Persist "all options checked" as empty (= all) so API/labels stay consistent.
  const valueKey = (value || []).join("\0");
  const optionsKey = optionIds.join("\0");
  useEffect(() => {
    if (!optionIds.length || !value?.length) return;
    if (value.length === optionIds.length && optionIds.every((id) => value.includes(id))) {
      onChange([]);
    }
    // Intentionally omit onChange — parents often pass inline lambdas.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [optionsKey, valueKey]);

  const triggerText = () => {
    if (isAllSelected) return allLabel;
    if (value.length === 1) {
      const hit = options.find((o) => o.value === value[0]);
      return hit?.label || value[0];
    }
    return `${allLabel.replace(/^全部|^All\s*/i, "").trim() || allLabel} · ${value.length}`;
  };

  const toggle = (id) => {
    const next = new Set(selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    if (optionIds.length > 0 && next.size === optionIds.length) {
      onChange([]);
      return;
    }
    onChange([...next]);
  };

  const clearAll = () => onChange([]);

  const onListKeyDown = (e) => {
    const count = filtered.length;
    if (!count) return;
    let next = null;
    if (e.key === "ArrowDown") next = (activeIndex + 1) % count;
    else if (e.key === "ArrowUp") next = (activeIndex - 1 + count) % count;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = count - 1;
    if (next != null) {
      e.preventDefault();
      setActiveIndex(next);
      optionRefs.current[next]?.focus();
    }
  };

  return (
    <div ref={rootRef} className={cn("relative", className)}>
      <Button
        ref={triggerRef}
        type="button"
        variant="outline"
        size="sm"
        aria-label={ariaLabel || allLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        className={cn("h-8 justify-between gap-1.5 px-2.5 text-xs font-normal", triggerClassName)}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="truncate">{triggerText()}</span>
        <ChevronDown className="h-3.5 w-3.5 shrink-0 opacity-60" aria-hidden />
      </Button>
      {open ? (
        <div className="absolute left-0 top-[calc(100%+4px)] z-50 w-[min(320px,90vw)] rounded-md border border-border bg-card shadow-panel">
          <div className="flex items-center justify-between gap-2 border-b border-border/60 px-2 py-1.5">
            <button
              type="button"
              className={cn(
                "rounded px-2 py-1 text-xs",
                isAllSelected ? "bg-accent text-accent-foreground" : "text-muted-foreground hover:bg-muted/60"
              )}
              onClick={clearAll}
            >
              {allLabel}
              {isAllSelected ? " ✓" : ""}
            </button>
            {!isAllSelected ? (
              <button type="button" className="px-2 text-[11px] text-muted-foreground hover:underline" onClick={clearAll}>
                {clearLabel}
              </button>
            ) : null}
          </div>
          {searchable && options.length > 8 ? (
            <div className="border-b border-border/60 p-2">
              <Input
                value={q}
                onChange={(e) => setQ(e.target.value)}
                placeholder={searchPlaceholder}
                aria-label={searchPlaceholder}
                className="h-7 text-xs"
              />
            </div>
          ) : null}
          <ul
            className="max-h-64 overflow-auto thin-scroll py-1"
            role="listbox"
            aria-multiselectable="true"
            aria-label={ariaLabel || allLabel}
            onKeyDown={onListKeyDown}
          >
            {filtered.map((o, i) => {
              const checked = selected.has(o.value);
              return (
                <li key={o.value}>
                  <button
                    type="button"
                    ref={(el) => {
                      optionRefs.current[i] = el;
                    }}
                    role="option"
                    aria-selected={checked}
                    tabIndex={i === activeIndex ? 0 : -1}
                    className={cn(
                      "flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-xs hover:bg-muted/50",
                      checked && "bg-accent/40"
                    )}
                    onClick={() => toggle(o.value)}
                    onFocus={() => setActiveIndex(i)}
                  >
                    <span
                      className={cn(
                        "flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-sm border border-border text-[10px]",
                        checked && "border-primary bg-primary text-primary-foreground"
                      )}
                      aria-hidden
                    >
                      {checked ? "✓" : ""}
                    </span>
                    {o.icon ? <span className="shrink-0">{o.icon}</span> : null}
                    <span className="min-w-0 flex-1 truncate">
                      <span className="text-foreground">{o.label}</span>
                      {o.meta ? (
                        <span className="mt-0.5 block truncate text-[10px] text-muted-foreground">{o.meta}</span>
                      ) : null}
                    </span>
                    {o.tokens != null ? (
                      <span className="shrink-0 tabular-nums text-[11px] text-muted-foreground">
                        {fmtTokens(o.tokens)}
                      </span>
                    ) : null}
                  </button>
                </li>
              );
            })}
            {!filtered.length ? (
              <li className="px-3 py-4 text-center text-xs text-muted-foreground">—</li>
            ) : null}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
