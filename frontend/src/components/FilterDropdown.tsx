import { useEffect, useMemo, useState, type ReactNode } from "react";
import { fmtTokensCompact } from "../lib/format";
import { IconSearch } from "./Icons";
import { FilterTrigger } from "./Button";
import { useDropdownMenu } from "./useDropdownMenu";

export interface FilterOption {
  value: string;
  label: string;
  meta?: string;
  badge?: string;
  icon?: ReactNode;
  tokens?: number;
  rightText?: string;
}

interface FilterDropdownProps {
  options: FilterOption[];
  value: string[];
  onChange: (next: string[]) => void;
  allLabel: string;
  allRightText?: string;
  ariaLabel?: string;
  searchable?: boolean;
  searchPlaceholder?: string;
  triggerClassName?: string;
  triggerIcon?: ReactNode;
}

const SEARCH_THRESHOLD = 8;

export function FilterDropdown({
  options,
  value,
  onChange,
  allLabel,
  allRightText,
  ariaLabel,
  searchable = false,
  searchPlaceholder = "搜索...",
  triggerClassName = "min-w-[104px] max-w-[168px] flex-1",
  triggerIcon,
}: FilterDropdownProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const { containerRef, menuRef } = useDropdownMenu(open, setOpen);
  useEffect(() => { if (!open) setQuery(""); }, [open]);

  const optionIds = useMemo(() => options.map((o) => o.value), [options]);
  const selected = useMemo(() => new Set(value), [value]);
  const allSelected = value.length === 0 || (optionIds.length > 0 && value.length >= optionIds.length);
  const showSearch = searchable && options.length > SEARCH_THRESHOLD;

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return options;
    return options.filter(
      (o) =>
        o.label.toLowerCase().includes(q) ||
        (o.meta ?? "").toLowerCase().includes(q) ||
        o.value.toLowerCase().includes(q),
    );
  }, [options, query]);

  const toggle = (id: string) => {
    const next = new Set(value);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    if (next.size === 0 || (optionIds.length > 0 && next.size >= optionIds.length)) {
      onChange([]);
    } else {
      onChange(Array.from(next));
    }
  };

  const summary = allSelected ? allLabel : options.find((o) => o.value === value[0])?.label ?? value[0];
  const activeSingleIcon =
    !allSelected && value.length === 1
      ? options.find((o) => o.value === value[0])?.icon
      : undefined;

  return (
    <div ref={containerRef} className={`relative ${triggerClassName}`}>
      <FilterTrigger
        aria-label={ariaLabel ?? allLabel}
        open={open}
        active={!allSelected}
        onClick={() => setOpen((prev) => !prev)}
        className="w-full"
        suffix={
          !allSelected ? (
            <span className="num ml-auto rounded bg-primary/10 px-1 text-[11px]">{value.length}</span>
          ) : allRightText ? (
            <span className="num ml-auto text-[11px] text-muted-foreground">{allRightText}</span>
          ) : null
        }
      >
        {activeSingleIcon || triggerIcon ? (
          <span className="shrink-0">{activeSingleIcon ?? triggerIcon}</span>
        ) : null}
        <span className="truncate">{summary}</span>
      </FilterTrigger>

      {open ? (
        <div
          ref={menuRef}
          role="listbox"
          aria-label={ariaLabel ?? allLabel}
          aria-multiselectable="true"
          className="absolute left-0 top-full z-50 mt-1 w-[min(310px,90vw)] overflow-hidden rounded-lg border border-border bg-card py-1 shadow-panel"
        >
          <button
            type="button"
            role="option"
            aria-selected={allSelected}
            onClick={() => onChange([])}
            className={`flex h-7 w-full items-center gap-2 border-b border-border/60 px-2.5 text-left text-xs hover:bg-secondary/60 ${
              allSelected ? "font-medium text-accent-foreground" : "text-foreground"
            }`}
          >
            <span className="flex-1 truncate">{allLabel}</span>
            {allRightText ? <span className="num text-[11px] text-muted-foreground">{allRightText}</span> : null}
            <span aria-hidden className="w-3.5 text-center text-primary">{allSelected ? "✓" : ""}</span>
          </button>

          {showSearch ? (
            <div className="border-b border-border/60 p-2">
              <div className="relative">
                <IconSearch
                  size={12}
                  className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-muted-foreground"
                />
                <input
                  type="text"
                  autoFocus
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={searchPlaceholder}
                  className="h-7 w-full rounded-md border border-border/80 bg-input pl-7 pr-2 text-xs text-foreground outline-none focus:border-primary"
                />
              </div>
            </div>
          ) : null}

          <div className="max-h-64 overflow-y-auto py-1">
            {filtered.length === 0 ? (
              <div className="px-3 py-4 text-center text-xs text-muted-foreground">无匹配项</div>
            ) : (
              filtered.map((opt) => {
                const checked = selected.has(opt.value);
                return (
                  <button
                    key={opt.value}
                    type="button"
                    role="option"
                    aria-selected={checked}
                    onClick={() => toggle(opt.value)}
                    className={`flex h-[30px] w-full items-center gap-2 px-2.5 text-left text-xs transition-colors hover:bg-secondary/60 ${
                      checked ? "bg-accent/45" : ""
                    }`}
                  >
                    <span
                      className={`flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-sm border text-[10px] leading-none ${
                        checked
                          ? "border-primary bg-primary text-primary-foreground"
                          : "border-muted-foreground/60 bg-input"
                      }`}
                      aria-hidden
                    >
                      {checked ? "✓" : ""}
                    </span>
                    {opt.icon ? <span className="shrink-0">{opt.icon}</span> : null}
                    <span className="flex min-w-0 flex-1 items-center gap-2 truncate">
                      <span className="flex min-w-0 shrink-0 max-w-full items-center gap-1.5 truncate">
                        <span className="truncate text-foreground">{opt.label}</span>
                        {opt.badge ? (
                          <span className="shrink-0 rounded bg-secondary px-1 py-0.5 text-[10px] font-normal text-muted-foreground">
                            {opt.badge}
                          </span>
                        ) : null}
                      </span>
                      {opt.meta ? (
                        <span className="truncate font-mono text-[10px] text-muted-foreground">
                          {opt.meta}
                        </span>
                      ) : null}
                    </span>
                    {opt.rightText != null ? (
                      <span className="num ml-auto shrink-0 pl-2 text-right text-[11px] text-muted-foreground">
                        {opt.rightText}
                      </span>
                    ) : opt.tokens != null ? (
                      <span className="num ml-auto shrink-0 pl-2 text-right text-[11px] text-muted-foreground">
                        {fmtTokensCompact(opt.tokens)}
                      </span>
                    ) : null}
                  </button>
                );
              })
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** Crisp custom single-select dropdown replacing native OS `<select>`. */
export function SingleSelect({
  ariaLabel,
  value,
  onChange,
  options,
  placeholder,
  className = "min-w-[100px]",
  menuClassName = "min-w-full max-w-[280px]",
  align = "left",
  disabled = false,
  searchable = false,
}: {
  ariaLabel: string;
  value: string;
  onChange: (next: string) => void;
  options: { value: string; label: string; meta?: string; icon?: ReactNode; badge?: string }[];
  placeholder?: string;
  className?: string;
  menuClassName?: string;
  align?: "left" | "right";
  disabled?: boolean;
  searchable?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const { containerRef, menuRef } = useDropdownMenu(open && !disabled, setOpen);
  useEffect(() => { if (!open) setQuery(""); }, [open]);

  const active = options.find((o) => o.value === value) ?? (placeholder ? undefined : options[0]);
  const showSearch = searchable && options.length > SEARCH_THRESHOLD;
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return options;
    return options.filter(
      (o) =>
        o.label.toLowerCase().includes(q) ||
        (o.meta ?? "").toLowerCase().includes(q) ||
        (o.badge ?? "").toLowerCase().includes(q) ||
        o.value.toLowerCase().includes(q),
    );
  }, [options, query]);

  return (
    <div ref={containerRef} className="relative min-w-0">
      <FilterTrigger
        disabled={disabled}
        aria-label={ariaLabel}
        open={open && !disabled}
        onClick={() => setOpen((p) => !p)}
        className={`${active ? "text-foreground" : "text-muted-foreground"} ${className}`}
      >
        {active?.icon ? <span className="shrink-0">{active.icon}</span> : null}
        <span className="truncate">{active ? active.label : (placeholder ?? value)}</span>
        {active?.meta ? (
          <span className="truncate font-mono text-[11px] font-normal text-muted-foreground">
            {active.meta}
          </span>
        ) : null}
        {active?.badge ? (
          <span className="shrink-0 rounded bg-secondary px-1 py-0.5 text-[10px] font-medium text-muted-foreground">
            {active.badge}
          </span>
        ) : null}
      </FilterTrigger>

      {open && !disabled ? (
        <div
          ref={menuRef}
          role="listbox"
          aria-label={ariaLabel}
          className={`absolute top-full z-50 mt-1 overflow-hidden rounded-lg border border-border bg-card shadow-panel ${menuClassName} ${
            align === "right" ? "right-0" : "left-0"
          }`}
        >
          {showSearch ? (
            <div className="border-b border-border/60 p-2">
              <div className="relative">
                <IconSearch
                  size={12}
                  className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-muted-foreground"
                />
                <input
                  type="text"
                  autoFocus
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="搜索..."
                  className="h-7 w-full rounded-md border border-border/80 bg-input pl-7 pr-2 text-xs text-foreground outline-none focus:border-primary"
                />
              </div>
            </div>
          ) : null}
          <div className="max-h-64 overflow-y-auto py-1">
            {filtered.length === 0 ? (
              <div className="px-3 py-3 text-center text-xs text-muted-foreground">无匹配项</div>
            ) : (
              filtered.map((opt) => {
                const selected = opt.value === value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    onClick={() => {
                      onChange(opt.value);
                      setOpen(false);
                    }}
                    className={`flex h-7 w-full items-center justify-between gap-3 px-3 text-left text-xs transition-colors hover:bg-secondary/60 ${
                      selected ? "bg-accent/55 font-medium text-accent-foreground" : "text-foreground"
                    }`}
                  >
                    <span className="flex min-w-0 items-center gap-1.5 truncate">
                      {opt.icon ? <span className="shrink-0">{opt.icon}</span> : null}
                      <span className="truncate">{opt.label}</span>
                      {opt.badge ? (
                        <span className="shrink-0 rounded bg-secondary/90 px-1.5 py-0.5 text-[10px] font-normal text-muted-foreground">
                          {opt.badge}
                        </span>
                      ) : null}
                    </span>
                    <span className="flex shrink-0 items-center gap-2">
                      {opt.meta ? (
                        <span className="num font-mono text-[11px] font-normal text-muted-foreground">
                          {opt.meta}
                        </span>
                      ) : null}
                      {selected ? <span className="text-[11px] text-primary">✓</span> : null}
                    </span>
                  </button>
                );
              })
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}
