import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { fmtTokensCompact } from "../lib/format";
import { IconChevronDown, IconSearch } from "./Icons";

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
  triggerClassName = "min-w-[140px] max-w-[200px]",
  triggerIcon,
}: FilterDropdownProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return undefined;
    setQuery("");
    const onPointerDown = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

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

  const summary = useMemo(() => {
    if (allSelected) return allLabel;
    if (value.length === 1) {
      return options.find((o) => o.value === value[0])?.label ?? value[0]!;
    }
    const first = options.find((o) => o.value === value[0])?.label ?? value[0]!;
    return `${first} +${value.length - 1}`;
  }, [allSelected, allLabel, value, options]);

  const activeSingleIcon =
    !allSelected && value.length === 1
      ? options.find((o) => o.value === value[0])?.icon
      : undefined;

  return (
    <div ref={containerRef} className="relative">
      <button
        type="button"
        aria-label={ariaLabel ?? allLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
        className={`inline-flex h-8 items-center justify-between gap-2 rounded-md border px-2.5 text-xs transition-colors ${triggerClassName} ${
          !allSelected
            ? "border-primary/60 bg-accent font-medium text-accent-foreground hover:bg-accent/80"
            : "border-border/80 bg-card text-foreground hover:bg-secondary/60"
        }`}
      >
        <span className="flex min-w-0 items-center gap-1.5 truncate">
          {activeSingleIcon ? (
            <span className="shrink-0">{activeSingleIcon}</span>
          ) : triggerIcon ? (
            <span className="shrink-0">{triggerIcon}</span>
          ) : null}
          <span className="truncate">{summary}</span>
        </span>
        <span className="flex shrink-0 items-center gap-1.5">
          {allSelected && allRightText ? (
            <span className="num text-[11px] font-normal text-muted-foreground">
              {allRightText}
            </span>
          ) : null}
          <IconChevronDown
            size={13}
            className={`shrink-0 opacity-60 transition-transform duration-150 ${open ? "rotate-180" : ""}`}
          />
        </span>
      </button>

      {open ? (
        <div
          role="listbox"
          aria-multiselectable="true"
          className="absolute left-0 top-9 z-50 w-[min(310px,90vw)] overflow-hidden rounded-lg border border-border bg-card shadow-panel"
        >
          <div className="flex items-center justify-between gap-2 border-b border-border/60 px-2 py-1.5">
            <button
              type="button"
              onClick={() => onChange([])}
              className={`inline-flex items-center gap-1.5 rounded px-2 py-1 text-xs transition-colors ${
                allSelected
                  ? "bg-accent font-medium text-accent-foreground"
                  : "text-muted-foreground hover:bg-secondary/60 hover:text-foreground"
              }`}
            >
              <span>
                {allLabel}
                {allSelected ? " ✓" : ""}
              </span>
            </button>
            <div className="flex items-center gap-2 pr-1">
              {allRightText ? (
                <span className="num text-[11px] text-muted-foreground">{allRightText}</span>
              ) : null}
              {!allSelected ? (
                <button
                  type="button"
                  onClick={() => onChange([])}
                  className="px-1 text-[11px] text-muted-foreground hover:text-foreground hover:underline"
                >
                  清除
                </button>
              ) : null}
            </div>
          </div>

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
                  className="h-7 w-full rounded-md border border-border/80 bg-background pl-7 pr-2 text-xs text-foreground outline-none focus:border-primary"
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
                    className={`flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-xs transition-colors hover:bg-secondary/60 ${
                      checked ? "bg-accent/45" : ""
                    }`}
                  >
                    <span
                      className={`flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-sm border text-[10px] leading-none ${
                        checked
                          ? "border-primary bg-primary text-primary-foreground"
                          : "border-border/90 bg-background/40"
                      }`}
                      aria-hidden
                    >
                      {checked ? "✓" : ""}
                    </span>
                    {opt.icon ? <span className="shrink-0">{opt.icon}</span> : null}
                    <span className="min-w-0 flex-1 truncate">
                      <span className="flex items-center gap-1.5 truncate">
                        <span className="truncate text-foreground">{opt.label}</span>
                        {opt.badge ? (
                          <span className="shrink-0 rounded bg-secondary px-1 py-0.5 text-[10px] font-normal text-muted-foreground">
                            {opt.badge}
                          </span>
                        ) : null}
                      </span>
                      {opt.meta ? (
                        <span className="mt-0.5 block truncate font-mono text-[10px] text-muted-foreground">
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
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return undefined;
    setQuery("");
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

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
    <div ref={ref} className="relative">
      <button
        type="button"
        disabled={disabled}
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open && !disabled}
        onClick={() => {
          if (!disabled) setOpen((p) => !p);
        }}
        className={`inline-flex h-8 items-center justify-between gap-2 rounded-md border border-border/80 bg-card px-2.5 text-xs transition-colors hover:bg-secondary/60 disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:bg-card ${
          active ? "text-foreground" : "text-muted-foreground"
        } ${className}`}
      >
        <span className="flex min-w-0 items-center gap-1.5 truncate">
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
        </span>
        <IconChevronDown
          size={13}
          className={`shrink-0 opacity-60 transition-transform duration-150 ${open && !disabled ? "rotate-180" : ""}`}
        />
      </button>

      {open && !disabled ? (
        <div
          role="listbox"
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
                  className="h-7 w-full rounded-md border border-border/80 bg-background pl-7 pr-2 text-xs text-foreground outline-none focus:border-primary"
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
                    className={`flex w-full items-center justify-between gap-3 px-3 py-1.5 text-left text-xs transition-colors hover:bg-secondary/60 ${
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
                        <span className="font-mono text-[11px] font-normal text-muted-foreground">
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
