import React, { useEffect, useMemo, useState } from "react";
import { Command } from "cmdk";
import { ChevronDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import { fmtTokens } from "@/format";
import { isAllSelected, selectionSummary, toggleSelection } from "@/components/filter-selection.mjs";

/** Search box appears only when there are enough options to need it. */
const SEARCH_THRESHOLD = 8;

/**
 * Multi-select filter built on cmdk (keyboard + search) inside a Radix popover.
 * Same props and semantics as the previous FilterMultiSelect:
 * - empty selection = all; selecting every option collapses to []
 * - the panel stays open while toggling; Escape or an outside click closes it
 *
 * cmdk handles ↑/↓/Home/End/Enter and filtering. Items are matched by label
 * and meta via `keywords`. `aria-checked` carries the selection state, since
 * cmdk's `aria-selected` only marks the keyboard-highlighted row.
 */
export function FilterCombobox({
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

  const optionIds = useMemo(
    () => (options || []).map((o) => o.value).filter((v) => v != null && v !== ""),
    [options]
  );
  const selected = useMemo(() => new Set(value || []), [value]);
  const allSelected = isAllSelected(value, optionIds);
  const showSearch = searchable && options.length > SEARCH_THRESHOLD;

  // Persist "all options checked" as empty (= all) so API/labels stay consistent.
  const valueKey = (value || []).join("\0");
  const optionsKey = optionIds.join("\0");
  useEffect(() => {
    if (!optionIds.length || !value?.length) return;
    if (isAllSelected(value, optionIds)) onChange([]);
    // Intentionally omit onChange — parents often pass inline lambdas.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [optionsKey, valueKey]);

  // Reset the search each time the panel opens.
  useEffect(() => {
    if (open) setQ("");
  }, [open]);

  const toggle = (id) => onChange(toggleSelection(value, id, optionIds));
  const clearAll = () => onChange([]);

  return (
    <div className={cn("relative", className)}>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-label={ariaLabel || allLabel}
            aria-haspopup="listbox"
            className={cn("h-8 justify-between gap-1.5 px-2.5 text-xs font-normal", triggerClassName)}
          >
            <span className="truncate">{selectionSummary(value, options, allLabel)}</span>
            <ChevronDown
              className={cn(
                "h-3.5 w-3.5 shrink-0 opacity-60 transition-transform duration-150 ease-out",
                open && "rotate-180"
              )}
              aria-hidden
            />
          </Button>
        </PopoverTrigger>
        <PopoverContent className="w-[min(320px,90vw)] p-0">
          <Command loop label={ariaLabel || allLabel} className="flex flex-col">
            <div className="flex items-center justify-between gap-2 border-b border-border/60 px-2 py-1.5">
              <Command.Item
                value="__all__"
                forceMount
                onSelect={clearAll}
                aria-checked={allSelected}
                className={cn(
                  "cursor-pointer select-none rounded px-2 py-1 text-xs outline-none",
                  "data-[selected=true]:bg-muted/60",
                  allSelected ? "bg-accent text-accent-foreground" : "text-muted-foreground"
                )}
              >
                {allLabel}
                {allSelected ? " ✓" : ""}
              </Command.Item>
              {!allSelected ? (
                <button
                  type="button"
                  className="px-2 text-[11px] text-muted-foreground hover:underline"
                  onClick={clearAll}
                >
                  {clearLabel}
                </button>
              ) : null}
            </div>

            {/* Always mounted so keyboard focus can enter the list; visually hidden when not searchable. */}
            <div className={cn("border-b border-border/60 p-2", !showSearch && "sr-only")}>
              <Command.Input
                value={q}
                onValueChange={setQ}
                placeholder={searchPlaceholder}
                aria-label={searchPlaceholder}
                className="h-7 w-full rounded-md border border-input bg-background px-2 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
              />
            </div>

            <Command.List className="max-h-64 overflow-auto thin-scroll py-1">
              <Command.Empty className="px-3 py-4 text-center text-xs text-muted-foreground">—</Command.Empty>
              {options.map((o) => {
                const checked = selected.has(o.value);
                return (
                  <Command.Item
                    key={o.value}
                    value={String(o.value)}
                    keywords={[o.label, o.meta].filter(Boolean).map(String)}
                    aria-checked={checked}
                    onSelect={() => toggle(o.value)}
                    className={cn(
                      "flex w-full cursor-pointer select-none items-center gap-2 px-2.5 py-1.5 text-left text-xs outline-none",
                      "data-[selected=true]:bg-muted/50",
                      checked && "bg-accent/40"
                    )}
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
                  </Command.Item>
                );
              })}
            </Command.List>
          </Command>
        </PopoverContent>
      </Popover>
    </div>
  );
}
