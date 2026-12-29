import { useEffect, useId, useMemo, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { fmtTokensCompact } from "../lib/format";
import { activeOption, coversOptions, toggleOption } from "./dropdown";
import { IconCheck, IconSearch } from "./Icons";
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
  triggerButtonClassName?: string;
  triggerIcon?: ReactNode;
  variant?: "surface" | "filter";
}

const SEARCH_THRESHOLD = 8;

function useFilteredOptions(options: FilterOption[], query: string) {
  return useMemo(() => {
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
}

function SearchBox({ query, onChange, placeholder = "搜索…" }: {
  query: string;
  onChange: (next: string) => void;
  placeholder?: string;
}) {
  return (
    <div className="relative shrink-0 border-b border-border/60 p-1.5">
      <IconSearch
        size={13}
        className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground"
      />
      <input
        type="text"
        size={10}
        aria-label={placeholder}
        autoComplete="off"
        spellCheck={false}
        value={query}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        className="h-7 w-full min-w-0 rounded-[var(--control-inner-radius)] bg-muted pl-6 pr-2 text-xs text-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring"
      />
    </div>
  );
}

function CheckMark({ checked }: { checked: boolean }) {
  return (
    <span
      aria-hidden
      className={`flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-[var(--control-checkbox-radius)] border transition-[border-color,background-color] duration-150 ${
        checked ? "border-primary bg-primary text-primary-foreground" : "border-muted-foreground/60 bg-input"
      }`}
    >
      {checked ? <IconCheck size={12} strokeWidth={2.2} className="tp-check-pop" /> : null}
    </span>
  );
}

export function FilterDropdown({
  options,
  value,
  onChange,
  allLabel,
  allRightText,
  ariaLabel,
  searchable = false,
  searchPlaceholder = "搜索…",
  triggerClassName = "max-w-[152px] shrink-0",
  triggerButtonClassName = "",
  triggerIcon,
  variant = "filter",
}: FilterDropdownProps) {
  const listId = useId();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const { containerRef, triggerRef, menuRef, onKeyDown } = useDropdownMenu(open, setOpen);
  useEffect(() => { if (!open) setQuery(""); }, [open]);

  const optionIds = useMemo(() => new Set(options.map((o) => o.value)), [options]);
  const selected = useMemo(() => new Set(value), [value]);
  const allSelected = coversOptions(optionIds, selected);
  const showSearch = searchable && options.length > SEARCH_THRESHOLD;

  const filtered = useFilteredOptions(options, query);

  const valid = [...selected].filter((id) => optionIds.has(id));
  const first = options.find((option) => option.value === valid[0]);
  const summary = allSelected ? allLabel : first?.label ?? value[0];
  const count = valid.length || selected.size;
  const selection = allSelected ? allLabel : `${summary}，已选 ${count} 项`;
  const activeSingleIcon = !allSelected && valid.length === 1 ? first?.icon : undefined;

  return (
    <div ref={containerRef} onKeyDown={onKeyDown} className={`relative ${triggerClassName}`}>
      <FilterTrigger
        ref={triggerRef}
        variant={variant}
        aria-label={ariaLabel ? `${ariaLabel}：${selection}` : selection}
        aria-controls={open ? listId : undefined}
        open={open}
        active={!allSelected}
        onClick={() => setOpen((prev) => !prev)}
        className={`w-full ${triggerButtonClassName}`}
        suffix={
          !allSelected ? (
            <span className="num rounded-full bg-primary/14 px-1.5 text-[10.5px] font-semibold text-accent-foreground">
              {count}
            </span>
          ) : allRightText ? (
            <span className="num text-[11px] text-muted-foreground">{allRightText}</span>
          ) : null
        }
      >
        {activeSingleIcon || triggerIcon ? (
          <span className="shrink-0">{activeSingleIcon ?? triggerIcon}</span>
        ) : null}
        <span className="num truncate">{summary}</span>
      </FilterTrigger>

      {open && typeof document !== "undefined"
        ? createPortal(
            <div ref={menuRef} className="tp-dropdown">
              {showSearch ? <SearchBox query={query} onChange={setQuery} placeholder={searchPlaceholder} /> : null}
              <div
                id={listId}
                role="listbox"
                aria-label={ariaLabel ?? allLabel}
                aria-multiselectable="true"
                className="flex min-h-0 flex-col"
              >
                <button
                  type="button"
                  role="option"
                  tabIndex={-1}
                  aria-selected={allSelected}
                  onClick={() => onChange([])}
                  className="tp-option shrink-0 border-b border-border/60"
                >
                  <CheckMark checked={allSelected} />
                  <span className="flex-1 truncate">{allLabel}</span>
                  {allRightText ? <span className="num text-[11px] text-muted-foreground">{allRightText}</span> : null}
                </button>
                <div data-options className="tp-options overscroll-contain">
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
                        tabIndex={-1}
                        aria-selected={checked}
                        onClick={() => onChange(toggleOption(optionIds, selected, opt.value))}
                        className="tp-option"
                      >
                        <CheckMark checked={checked} />
                        {opt.icon ? <span className="shrink-0">{opt.icon}</span> : null}
                        <span className="flex min-w-0 flex-1 items-center gap-2 truncate">
                          <span className="flex min-w-0 shrink-0 max-w-full items-center gap-1.5 truncate">
                            <span className="truncate">{opt.label}</span>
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
            </div>,
            document.body,
          )
        : null}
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
  className = "",
  align = "left",
  disabled = false,
  searchable = false,
  variant = "surface",
}: {
  ariaLabel: string;
  value: string;
  onChange: (next: string) => void;
  options: { value: string; label: string; meta?: string; icon?: ReactNode; badge?: string }[];
  placeholder?: string;
  className?: string;
  align?: "left" | "right";
  disabled?: boolean;
  searchable?: boolean;
  variant?: "surface" | "filter";
}) {
  const listId = useId();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const { containerRef, triggerRef, menuRef, onKeyDown, close } = useDropdownMenu(open && !disabled, setOpen, align);
  useEffect(() => { if (disabled) setOpen(false); }, [disabled]);
  useEffect(() => { if (!open) setQuery(""); }, [open]);

  const active = activeOption(options, value, placeholder);
  const label = active?.label ?? placeholder ?? value;
  const showSearch = searchable && options.length > SEARCH_THRESHOLD;
  const filtered = useFilteredOptions(options, query);

  return (
    <div ref={containerRef} onKeyDown={onKeyDown} className="relative min-w-0">
      <FilterTrigger
        ref={triggerRef}
        variant={variant}
        disabled={disabled}
        aria-label={`${ariaLabel}：${label}`}
        aria-controls={open && !disabled ? listId : undefined}
        open={open && !disabled}
        onClick={() => setOpen((p) => !p)}
        className={`${active ? "text-foreground" : "text-muted-foreground"} ${className}`}
      >
        {active?.icon ? <span className="shrink-0">{active.icon}</span> : null}
        <span className="num truncate">{label}</span>
        {active?.meta ? (
          <span className="num truncate font-mono text-[11px] font-normal text-muted-foreground">
            {active.meta}
          </span>
        ) : null}
        {active?.badge ? (
          <span className="shrink-0 rounded bg-secondary px-1 py-0.5 text-[10px] font-medium text-muted-foreground">
            {active.badge}
          </span>
        ) : null}
      </FilterTrigger>

      {open && !disabled && typeof document !== "undefined"
        ? createPortal(
            <div ref={menuRef} className="tp-dropdown">
              {showSearch ? <SearchBox query={query} onChange={setQuery} /> : null}
              <div data-options id={listId} role="listbox" aria-label={ariaLabel} className="tp-options overscroll-contain">
                {filtered.length === 0 ? (
                  <div className="px-3 py-3 text-center text-xs text-muted-foreground">无匹配项</div>
                ) : (
                  filtered.map((opt) => {
                    const selected = opt.value === active?.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        role="option"
                        tabIndex={-1}
                        aria-selected={selected}
                        onClick={() => {
                          onChange(opt.value);
                          close();
                        }}
                        className="tp-option justify-between"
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
                        <span className="flex min-w-0 max-w-[55%] items-center gap-2">
                          {opt.meta ? (
                            <span className="num truncate font-mono text-[11px] font-normal text-muted-foreground">
                              {opt.meta}
                            </span>
                          ) : null}
                          {selected ? <IconCheck size={14} className="tp-check-pop shrink-0 text-primary" /> : null}
                        </span>
                      </button>
                    );
                  })
                )}
              </div>
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
