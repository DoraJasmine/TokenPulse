import { useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Button, FilterTrigger } from "./Button";
import { useDropdownMenu } from "./useDropdownMenu";
import type { RangePreset } from "../types";
import { RANGE_OPTIONS, SegmentedTabs } from "./SegmentedControl";
import { Switch } from "./Switch";
import {
  IconCalendar,
  IconChevronLeft,
  IconChevronRight,
  IconClock,
} from "./Icons";

export interface CustomRangeBounds {
  from: number;
  to: number | null;
  liveEnd: boolean;
}

interface RangePickerProps {
  range: RangePreset;
  customFrom: number | null;
  customTo: number | null;
  liveEnd: boolean;
  companionPresets?: readonly Exclude<RangePreset, "custom">[];
  onSelectPreset: (next: Exclude<RangePreset, "custom">) => void;
  onApplyCustom: (bounds: CustomRangeBounds) => void;
}

const DOW_ZH = ["日", "一", "二", "三", "四", "五", "六"];
const MIN_YEAR = 2000;
const MIN_DAY = midnightOf(MIN_YEAR, 0, 1);
const daySteps: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };

const pad2 = (n: number) => String(n).padStart(2, "0");

function midnightOf(y: number, m: number, d: number): number {
  return new Date(y, m, d, 0, 0, 0, 0).getTime();
}

function startOfDayMs(ms: number): number {
  const dt = new Date(ms);
  return midnightOf(dt.getFullYear(), dt.getMonth(), dt.getDate());
}

function fmtDateStr(ms: number): string {
  const dt = new Date(ms);
  return `${dt.getFullYear()}/${pad2(dt.getMonth() + 1)}/${pad2(dt.getDate())}`;
}

function fmtTimeStr(ms: number): string {
  const dt = new Date(ms);
  return `${pad2(dt.getHours())}:${pad2(dt.getMinutes())}`;
}

function parseDateStr(str: string): { y: number; m: number; d: number } | null {
  const match = str.trim().match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})$/);
  if (!match) return null;
  const y = Number(match[1]);
  const m = Number(match[2]) - 1;
  const d = Number(match[3]);
  if (y < MIN_YEAR || m < 0 || m > 11 || d < 1 || d > 31) return null;
  const check = new Date(y, m, d);
  if (check.getFullYear() !== y || check.getMonth() !== m || check.getDate() !== d) return null;
  return { y, m, d };
}

function parseTimeStr(str: string): { h: number; min: number } | null {
  const match = str.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return null;
  const h = Number(match[1]);
  const min = Number(match[2]);
  if (h > 23 || min > 59) return null;
  return { h, min };
}

function presetBounds(preset: Exclude<RangePreset, "custom">, nowMs: number): { from: number; to: number } {
  if (preset === "24h") return { from: nowMs - 86_400_000, to: nowMs + 1 };
  const today = new Date(nowMs);
  const daysBack =
    preset === "today" ? 0 : preset === "7d" ? 6 : preset === "14d" ? 13 : 29;
  const from = midnightOf(today.getFullYear(), today.getMonth(), today.getDate() - daysBack);
  return { from, to: nowMs + 1 };
}

export function fmtCustomRangeLabel(
  from: number | null,
  to: number | null,
  liveEnd: boolean,
): string {
  if (from == null) return "自定义";
  const a = new Date(from);
  const aDate = `${pad2(a.getMonth() + 1)}/${pad2(a.getDate())}`;
  const aTime = `${pad2(a.getHours())}:${pad2(a.getMinutes())}`;
  const aText = aTime === "00:00" ? aDate : `${aDate} ${aTime}`;
  if (liveEnd || to == null) return `${aText} → 现在`;
  const b = new Date(Math.max(from, to - 1));
  const bDate = `${pad2(b.getMonth() + 1)}/${pad2(b.getDate())}`;
  const bTime = `${pad2(b.getHours())}:${pad2(b.getMinutes())}`;
  if (aDate === bDate && aTime === "00:00" && bTime === "23:59") return aDate;
  const bText = bTime === "23:59" ? bDate : `${bDate} ${bTime}`;
  return `${aText} → ${bText}`;
}

interface DraftState {
  fromDate: string;
  fromTime: string;
  toDate: string;
  toTime: string;
  liveEnd: boolean;
}

function resolveDraft(
  draft: DraftState,
  nowMs: number,
): { ok: true; from: number; to: number } | { ok: false; reason: "incomplete" | "future" | "order" } {
  const fd = parseDateStr(draft.fromDate);
  if (!fd) return { ok: false, reason: "incomplete" };
  let ft = { h: 0, min: 0 };
  if (draft.fromTime.trim() !== "") {
    const parsed = parseTimeStr(draft.fromTime);
    if (!parsed) return { ok: false, reason: "incomplete" };
    ft = parsed;
  }
  const from = new Date(fd.y, fd.m, fd.d, ft.h, ft.min, 0, 0).getTime();

  let to: number;
  if (draft.liveEnd) {
    to = nowMs + 1;
  } else {
    const td = parseDateStr(draft.toDate);
    if (!td) return { ok: false, reason: "incomplete" };
    let tt = { h: 23, min: 59 };
    if (draft.toTime.trim() !== "") {
      const parsed = parseTimeStr(draft.toTime);
      if (!parsed) return { ok: false, reason: "incomplete" };
      tt = parsed;
    }
    to = new Date(td.y, td.m, td.d, tt.h, tt.min, 59, 999).getTime() + 1;
    if (to > nowMs + 1) to = nowMs + 1;
  }
  if (from > nowMs) return { ok: false, reason: "future" };
  if (from >= to) return { ok: false, reason: "order" };
  return { ok: true, from, to };
}

function buildMonthGrid(year: number, month: number) {
  const firstDow = new Date(year, month, 1).getDay();
  const days = new Date(year, month + 1, 0).getDate();
  const total = Math.ceil((firstDow + days) / 7) * 7;
  const cells: { d: number; label: string; ms: number; inMonth: boolean }[] = [];
  for (let i = 0; i < total; i++) {
    const dt = new Date(year, month, 1 - firstDow + i);
    cells.push({
      d: dt.getDate(),
      label: `${dt.getFullYear()}年${dt.getMonth() + 1}月${dt.getDate()}日`,
      ms: midnightOf(dt.getFullYear(), dt.getMonth(), dt.getDate()),
      inMonth: dt.getMonth() === month,
    });
  }
  return cells;
}

export function RangePicker({
  range,
  customFrom,
  customTo,
  liveEnd,
  companionPresets,
  onSelectPreset,
  onApplyCustom,
}: RangePickerProps) {
  const [open, setOpen] = useState(false);
  const { containerRef, triggerRef, menuRef, onKeyDown, close } = useDropdownMenu(open, setOpen, "dialog");

  const isCustom = range === "custom" && customFrom != null;
  const label = isCustom
    ? fmtCustomRangeLabel(customFrom, customTo, liveEnd)
    : RANGE_OPTIONS.find((r) => r.value === range)?.label ?? "近 30 天";
  const inCompanion = Boolean(
    companionPresets && range !== "custom" && companionPresets.includes(range),
  );
  const isTriggerActive = isCustom || (Boolean(companionPresets) && !inCompanion);

  return (
    <div ref={containerRef} onKeyDown={onKeyDown} className="relative shrink-0">
      <FilterTrigger
        ref={triggerRef}
        aria-label={`时间范围，${label}`}
        aria-haspopup="dialog"
        open={open}
        active={isTriggerActive}
        onClick={() => setOpen((p) => !p)}
        className="max-w-[172px]"
      >
        <IconCalendar size={13} className="shrink-0 opacity-70" />
        {inCompanion ? (
          <span className="num min-w-0 truncate">
            <span className="tp-range-when-presets-visible">自定义</span>
            <span className="tp-range-when-presets-hidden">{label}</span>
          </span>
        ) : (
          <span className="num min-w-0 truncate">{label}</span>
        )}
      </FilterTrigger>

      {open ? (
        <div
          role="dialog"
          aria-label="时间范围"
          ref={menuRef}
          className="tp-well absolute z-50 max-h-[min(75vh,var(--menu-height,75vh))] w-[580px] max-w-[var(--menu-available)] overflow-auto overscroll-contain p-4 shadow-panel"
        >
          <RangeForm
            range={range}
            customFrom={customFrom}
            customTo={customTo}
            savedLive={liveEnd}
            onPreset={(preset) => {
              onSelectPreset(preset);
              close();
            }}
            onApply={(bounds) => {
              onApplyCustom(bounds);
              close();
            }}
            onCancel={close}
          />
        </div>
      ) : null}
    </div>
  );
}

function RangeForm({
  range,
  customFrom,
  customTo,
  savedLive,
  onPreset,
  onApply,
  onCancel,
}: {
  range: RangePreset;
  customFrom: number | null;
  customTo: number | null;
  savedLive: boolean;
  onPreset: (v: Exclude<RangePreset, "custom">) => void;
  onApply: (b: CustomRangeBounds) => void;
  onCancel: () => void;
}) {
  const nowMs = Date.now();
  const todayMs = startOfDayMs(nowMs);

  const [draft, setDraft] = useState<DraftState>(() => {
    if (range === "custom" && customFrom != null) {
      const endMs = savedLive ? nowMs : Math.max(customFrom, (customTo ?? nowMs + 1) - 1);
      return {
        fromDate: fmtDateStr(customFrom),
        fromTime: fmtTimeStr(customFrom),
        toDate: fmtDateStr(endMs),
        toTime: fmtTimeStr(endMs),
        liveEnd: savedLive,
      };
    }
    const preset: Exclude<RangePreset, "custom"> =
      range === "all" || range === "custom" ? "30d" : range;
    const b = presetBounds(preset, nowMs);
    const endMs = Math.max(b.from, b.to - 1);
    return {
      fromDate: fmtDateStr(b.from),
      fromTime: fmtTimeStr(b.from),
      toDate: fmtDateStr(endMs),
      toTime: fmtTimeStr(endMs),
      liveEnd: false,
    };
  });
  const [activeField, setActiveField] = useState<"from" | "to">("from");
  const [edited, setEdited] = useState(range === "custom");
  const [touched, setTouched] = useState(false);
  const [hoverDay, setHoverDay] = useState<number | null>(null);
  const dayRef = useRef<HTMLButtonElement>(null);
  const [cal, setCal] = useState<{ y: number; m: number; focusDay?: number }>(() => {
    const parsed = parseDateStr(draft.toDate) ?? parseDateStr(draft.fromDate);
    const base = parsed ? new Date(parsed.y, parsed.m, 1) : new Date();
    return { y: base.getFullYear(), m: base.getMonth() };
  });

  const resolved = useMemo(() => resolveDraft(draft, Date.now()), [draft]);
  const fromDay = (() => {
    const d = parseDateStr(draft.fromDate);
    return d ? midnightOf(d.y, d.m, d.d) : null;
  })();
  const toDay = draft.liveEnd
    ? todayMs
    : (() => {
        const d = parseDateStr(draft.toDate);
        return d ? midnightOf(d.y, d.m, d.d) : null;
      })();

  const patch = (p: Partial<DraftState>) => {
    setDraft((d) => ({ ...d, ...p }));
    setEdited(true);
    setTouched(true);
  };

  const onPickDay = (dayMs: number) => {
    if (dayMs > todayMs) return;
    const dayStr = fmtDateStr(dayMs);
    setTouched(true);
    setEdited(true);
    const dt = new Date(dayMs);
    setCal({ y: dt.getFullYear(), m: dt.getMonth(), focusDay: dayMs });
    if (draft.liveEnd) {
      setDraft((d) => ({ ...d, fromDate: dayStr }));
      return;
    }
    if (activeField === "from") {
      setDraft((d) => {
        const collapse = !edited || (fromDay != null && fromDay === toDay) || toDay == null || dayMs > toDay;
        return {
          ...d,
          fromDate: dayStr,
          fromTime: "00:00",
          toDate: collapse ? dayStr : d.toDate,
          toTime: collapse ? "23:59" : d.toTime,
        };
      });
      setActiveField("to");
      return;
    }
    if (fromDay != null && dayMs < fromDay) {
      setDraft((d) => ({
        ...d,
        fromDate: dayStr,
        fromTime: "00:00",
        toDate: dayStr,
        toTime: "23:59",
      }));
    } else {
      setDraft((d) => ({ ...d, toDate: dayStr, toTime: "23:59" }));
    }
  };

  const cells = useMemo(() => buildMonthGrid(cal.y, cal.m), [cal.y, cal.m]);
  const tabDay = cal.focusDay ?? cells.find((cell) =>
    cell.inMonth && (cell.ms === fromDay || cell.ms === toDay || cell.ms === todayMs),
  )?.ms ?? midnightOf(cal.y, cal.m, 1);

  useLayoutEffect(() => {
    if (cal.focusDay != null) dayRef.current?.focus();
  }, [cal]);

  const moveDay = (event: KeyboardEvent<HTMLButtonElement>, ms: number) => {
    const step = daySteps[event.key];
    if (!step) return;
    event.preventDefault();
    event.stopPropagation();
    const next = new Date(ms);
    next.setDate(next.getDate() + step);
    if (next.getTime() > todayMs || next.getFullYear() < MIN_YEAR) return;
    setHoverDay(null);
    setCal({ y: next.getFullYear(), m: next.getMonth(), focusDay: next.getTime() });
  };
  const atCurrentMonth = (() => {
    const n = new Date(todayMs);
    return cal.y > n.getFullYear() || (cal.y === n.getFullYear() && cal.m >= n.getMonth());
  })();
  const activeHover = activeField === "to" && !draft.liveEnd ? hoverDay : null;
  const spanLo = fromDay != null && activeHover != null ? Math.min(fromDay, activeHover) : fromDay;
  const spanHi = activeHover != null ? Math.max(fromDay ?? activeHover, activeHover) : toDay;

  const errorText =
    touched && !resolved.ok
      ? resolved.reason === "order"
        ? "开始时间必须早于结束时间"
        : resolved.reason === "future"
          ? "开始时间不能晚于当前时刻"
          : "请输入完整的日期（YYYY/MM/DD）与时间（HH:MM）"
      : null;

  return (
    <div className="flex flex-col gap-3">
      <div className="self-start max-w-full">
        <SegmentedTabs
          ariaLabel="时间预设"
          value={range === "custom" ? null : range}
          options={RANGE_OPTIONS}
          onChange={onPreset}
        />
      </div>

      <div className="flex flex-wrap gap-4">
        <div className="flex flex-1 basis-[235px] flex-col justify-between gap-3">
          <div className="flex flex-col gap-2.5">
            <p className="t-caption">支持精确到分钟的自定义时间区间</p>

            <DateTimeInputCard
              label="开始时间"
              dateVal={draft.fromDate}
              timeVal={draft.fromTime}
              active={activeField === "from"}
              onActivate={() => setActiveField("from")}
              onDate={(val) => {
                patch({ fromDate: val });
                const parsed = parseDateStr(val);
                if (parsed) setCal({ y: parsed.y, m: parsed.m });
              }}
              onTime={(val) => patch({ fromTime: val })}
            />

            <DateTimeInputCard
              label="结束时间"
              dateVal={draft.toDate}
              timeVal={draft.toTime}
              active={activeField === "to"}
              disabled={draft.liveEnd}
              onActivate={() => setActiveField("to")}
              onDate={(val) => {
                patch({ toDate: val });
                const parsed = parseDateStr(val);
                if (parsed) setCal({ y: parsed.y, m: parsed.m });
              }}
              onTime={(val) => patch({ toTime: val })}
            />

            <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
              <span>结束时间跟随当前时刻</span>
              <Switch
                aria-label="结束时间跟随当前时刻"
                checked={draft.liveEnd}
                onCheckedChange={(checked) => {
                  if (checked) {
                    const now = Date.now();
                    patch({ liveEnd: true, toDate: fmtDateStr(now), toTime: fmtTimeStr(now) });
                    setActiveField("from");
                  } else {
                    patch({ liveEnd: false });
                  }
                }}
              />
            </div>

            {errorText ? (
              <p role="alert" className="text-xs text-destructive">
                {errorText}
              </p>
            ) : null}
          </div>

          <div className="flex items-center justify-between gap-2 pt-1">
            <Button size="lg" onClick={onCancel}>取消</Button>
            <Button
              variant="primary"
              size="lg"
              disabled={!resolved.ok}
              onClick={() =>
                resolved.ok &&
                onApply({
                  from: resolved.from,
                  to: draft.liveEnd ? null : resolved.to,
                  liveEnd: draft.liveEnd,
                })
              }
            >
              确定
            </Button>
          </div>
        </div>

        {/* Month calendar */}
        <div className="min-w-0 flex-1 basis-[244px] select-none py-2">
          <div className="mb-2 flex items-center justify-between px-1">
            <button
              type="button"
              aria-label="上个月"
              disabled={cal.y === MIN_YEAR && cal.m === 0}
              onClick={() =>
                setCal((c) => {
                  const dt = new Date(c.y, c.m - 1, 1);
                  return { y: dt.getFullYear(), m: dt.getMonth() };
                })
              }
              className="rounded p-1 text-muted-foreground hover:bg-secondary hover:text-foreground"
            >
              <IconChevronLeft size={14} />
            </button>
            <span className="text-xs font-medium text-foreground num">
              {cal.y}年{cal.m + 1}月
            </span>
            <button
              type="button"
              aria-label="下个月"
              disabled={atCurrentMonth}
              onClick={() =>
                setCal((c) => {
                  const dt = new Date(c.y, c.m + 1, 1);
                  return { y: dt.getFullYear(), m: dt.getMonth() };
                })
              }
              className="rounded p-1 text-muted-foreground hover:bg-secondary hover:text-foreground disabled:opacity-35"
            >
              <IconChevronRight size={14} />
            </button>
          </div>

          <div className="grid grid-cols-7 gap-y-0.5">
            {DOW_ZH.map((d) => (
              <div key={d} className="py-1 text-center text-[11px] font-medium text-muted-foreground">
                {d}
              </div>
            ))}
            {cells.map((cell) => {
              const future = cell.ms > todayMs;
              const isFrom = fromDay === cell.ms;
              const isTo = toDay === cell.ms;
              const selected = isFrom || isTo;
              const isEndpoint = selected || (activeHover === cell.ms && !future);
              const inSpan =
                spanLo != null &&
                spanHi != null &&
                cell.ms >= spanLo &&
                cell.ms <= spanHi &&
                !isEndpoint;
              const isToday = cell.ms === todayMs;
              return (
                <button
                  key={cell.ms}
                  type="button"
                  ref={cell.ms === tabDay ? dayRef : undefined}
                  tabIndex={cell.ms === tabDay ? 0 : -1}
                  aria-label={cell.label}
                  aria-pressed={selected}
                  aria-current={isToday ? "date" : undefined}
                  disabled={future || cell.ms < MIN_DAY}
                  onKeyDown={(event) => moveDay(event, cell.ms)}
                  onClick={() => onPickDay(cell.ms)}
                  onMouseEnter={() => !future && setHoverDay(cell.ms)}
                  onMouseLeave={() => setHoverDay(null)}
                  className={`num h-8 w-full rounded-md text-center text-xs transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/40 ${
                    isEndpoint
                      ? "bg-primary font-semibold text-primary-foreground"
                      : inSpan
                        ? "bg-accent text-accent-foreground"
                        : cell.inMonth
                          ? "text-foreground hover:bg-secondary"
                          : "text-muted-foreground/45 hover:bg-secondary/60"
                  } ${!isEndpoint && isToday ? "font-semibold text-primary" : ""} ${
                    future ? "cursor-not-allowed opacity-35 hover:bg-transparent" : ""
                  }`}
                >
                  {cell.d}
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}

function DateTimeInputCard({
  label,
  dateVal,
  timeVal,
  active,
  disabled,
  onActivate,
  onDate,
  onTime,
}: {
  label: string;
  dateVal: string;
  timeVal: string;
  active: boolean;
  disabled?: boolean;
  onActivate: () => void;
  onDate: (v: string) => void;
  onTime: (v: string) => void;
}) {
  return (
    <fieldset disabled={disabled} className="min-w-0 border-b border-border/60 py-2 disabled:opacity-60">
      <legend className={`text-[11px] ${active ? "font-medium text-primary" : "text-muted-foreground"}`}>
        {label}
      </legend>
      <div className="flex items-center justify-between gap-2">
        <label className="flex items-center gap-1.5">
          <input
            aria-label={`${label} 日期`}
            value={dateVal}
            disabled={disabled}
            inputMode="numeric"
            placeholder="YYYY/MM/DD"
            onFocus={onActivate}
            onChange={(e) => onDate(e.target.value)}
            className="num w-[5.5rem] rounded bg-transparent text-xs text-foreground focus-visible:ring-2 focus-visible:ring-primary/40 disabled:cursor-not-allowed"
          />
          <IconCalendar size={12} className="shrink-0 text-muted-foreground" />
        </label>
        <label className="flex items-center gap-1">
          <input
            aria-label={`${label} 时间`}
            value={timeVal}
            disabled={disabled}
            inputMode="numeric"
            placeholder="HH:MM"
            onFocus={onActivate}
            onChange={(e) => onTime(e.target.value)}
            className="num w-[2.8rem] rounded bg-transparent text-xs text-foreground focus-visible:ring-2 focus-visible:ring-primary/40 disabled:cursor-not-allowed"
          />
          <IconClock size={12} className="shrink-0 text-muted-foreground" />
        </label>
      </div>
    </fieldset>
  );
}
