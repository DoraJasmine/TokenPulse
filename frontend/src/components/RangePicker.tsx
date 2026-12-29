import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { Button, FilterTrigger } from "./Button";
import { useDropdownMenu } from "./useDropdownMenu";
import type { RangePreset } from "../types";
import { SegmentedTabs } from "./SegmentedControl";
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
  onApplyCustom: (bounds: CustomRangeBounds) => void;
}

type ActiveField = "from" | "to";
type PickerMode = "date" | "time";

const DOW_ZH = ["日", "一", "二", "三", "四", "五", "六"];
const HOURS = Array.from({ length: 24 }, (_, i) => i);
const MINUTES = Array.from({ length: 60 }, (_, i) => i);
const MIN_YEAR = 2000;
const MIN_DAY = midnightOf(MIN_YEAR, 0, 1);
const daySteps: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };
const PICKER_MODE_OPTIONS: readonly { value: PickerMode; label: string }[] = [
  { value: "date", label: "日期" },
  { value: "time", label: "时间" },
];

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
  onApplyCustom,
}: RangePickerProps) {
  const [open, setOpen] = useState(false);
  const { containerRef, triggerRef, menuRef, onKeyDown, close } = useDropdownMenu(open, setOpen, "dialog");

  const isCustom = range === "custom" && customFrom != null;
  const label = isCustom ? fmtCustomRangeLabel(customFrom, customTo, liveEnd) : "自定义";

  return (
    <div ref={containerRef} onKeyDown={onKeyDown} className="relative shrink-0">
      <FilterTrigger
        ref={triggerRef}
        variant="filter"
        aria-label={isCustom ? `自定义时间范围，${label}` : "自定义时间范围"}
        aria-haspopup="dialog"
        open={open}
        active={isCustom}
        onClick={() => setOpen((p) => !p)}
        className="max-w-[186px]"
      >
        <IconCalendar size={13} className="shrink-0 opacity-70" />
        <span className="num min-w-0 truncate">{label}</span>
      </FilterTrigger>

      {open && typeof document !== "undefined"
        ? createPortal(
            <div
              role="dialog"
              aria-label="自定义时间范围"
              ref={menuRef}
              tabIndex={-1}
              className="tp-well tp-popover-panel fixed z-[80] max-h-[min(78vh,var(--menu-height,78vh))] w-[564px] max-w-[var(--menu-available)] overflow-auto overscroll-contain p-4 shadow-panel focus:outline-none"
            >
              <RangeForm
                range={range}
                customFrom={customFrom}
                customTo={customTo}
                savedLive={liveEnd}
                onApply={(bounds) => {
                  onApplyCustom(bounds);
                  close();
                }}
                onCancel={close}
              />
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}

function RangeForm({
  range,
  customFrom,
  customTo,
  savedLive,
  onApply,
  onCancel,
}: {
  range: RangePreset;
  customFrom: number | null;
  customTo: number | null;
  savedLive: boolean;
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

  const [activeField, setActiveField] = useState<ActiveField>("from");
  const [pickerMode, setPickerMode] = useState<PickerMode>("date");
  const [edited, setEdited] = useState(range === "custom");
  const [touched, setTouched] = useState(false);
  const [hoverDay, setHoverDay] = useState<number | null>(null);
  const dayRef = useRef<HTMLButtonElement>(null);
  const [cal, setCal] = useState<{ y: number; m: number; focusDay?: number }>(() => {
    const parsed = parseDateStr(draft.fromDate) ?? parseDateStr(draft.toDate);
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

  const activateTarget = (field: ActiveField, mode: PickerMode) => {
    if (field === "to" && draft.liveEnd) return;
    setActiveField(field);
    setPickerMode(mode);
    if (mode === "date") {
      const targetStr = field === "from" ? draft.fromDate : draft.toDate;
      const parsed = parseDateStr(targetStr);
      if (parsed) setCal({ y: parsed.y, m: parsed.m });
    }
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
          fromTime: collapse ? "00:00" : d.fromTime,
          toDate: collapse ? dayStr : d.toDate,
          toTime: collapse ? (dayMs === todayMs ? fmtTimeStr(Date.now()) : "23:59") : d.toTime,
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
        toTime: dayMs === todayMs ? fmtTimeStr(Date.now()) : "23:59",
      }));
    } else {
      setDraft((d) => ({
        ...d,
        toDate: dayStr,
        toTime: dayMs === todayMs && d.toTime === "23:59" ? fmtTimeStr(Date.now()) : d.toTime || "23:59",
      }));
    }
  };

  const activeTimeVal = activeField === "from" ? draft.fromTime : draft.toTime;
  const activeDayMs = activeField === "from" ? fromDay : toDay;
  const activeParsedTime = parseTimeStr(activeTimeVal) ?? (activeField === "from" ? { h: 0, min: 0 } : { h: 23, min: 59 });

  const setActiveTime = (h: number, min: number) => {
    const formatted = `${pad2(h)}:${pad2(min)}`;
    if (activeField === "from") {
      patch({ fromTime: formatted });
    } else {
      patch({ toTime: formatted });
    }
  };

  const cells = useMemo(() => buildMonthGrid(cal.y, cal.m), [cal.y, cal.m]);
  const tabDay = cal.focusDay ?? cells.find((cell) =>
    cell.inMonth && (cell.ms === fromDay || cell.ms === toDay || cell.ms === todayMs),
  )?.ms ?? midnightOf(cal.y, cal.m, 1);

  useLayoutEffect(() => {
    if (pickerMode === "date" && cal.focusDay != null) dayRef.current?.focus({ preventScroll: true });
  }, [cal, pickerMode]);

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
  const activeHover = pickerMode === "date" && activeField === "to" && !draft.liveEnd ? hoverDay : null;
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

  const activeTargetLabel =
    activeField === "from"
      ? pickerMode === "date"
        ? "开始日期"
        : "开始时间"
      : pickerMode === "date"
        ? "结束日期"
        : "结束时间";

  return (
    <div className="flex flex-wrap gap-4">
      {/* Left column: Start/End inputs + live switch + actions */}
      <div className="flex flex-1 basis-[236px] flex-col justify-between gap-3">
        <div className="flex flex-col gap-3">
          <div className="space-y-0.5">
            <h3 className="text-[13px] font-semibold text-foreground">自定义时间区间</h3>
            <p className="t-caption">点击日期或时间项可在右侧快速选择</p>
          </div>

          <DateTimeInputRow
            label="开始时间"
            dateVal={draft.fromDate}
            timeVal={draft.fromTime}
            dateActive={activeField === "from" && pickerMode === "date"}
            timeActive={activeField === "from" && pickerMode === "time"}
            onFocusDate={() => activateTarget("from", "date")}
            onFocusTime={() => activateTarget("from", "time")}
            onDate={(val) => {
              patch({ fromDate: val });
              const parsed = parseDateStr(val);
              if (parsed) setCal({ y: parsed.y, m: parsed.m });
            }}
            onTime={(val) => patch({ fromTime: val })}
          />

          <DateTimeInputRow
            label="结束时间"
            dateVal={draft.toDate}
            timeVal={draft.toTime}
            dateActive={activeField === "to" && pickerMode === "date" && !draft.liveEnd}
            timeActive={activeField === "to" && pickerMode === "time" && !draft.liveEnd}
            disabled={draft.liveEnd}
            onFocusDate={() => activateTarget("to", "date")}
            onFocusTime={() => activateTarget("to", "time")}
            onDate={(val) => {
              patch({ toDate: val });
              const parsed = parseDateStr(val);
              if (parsed) setCal({ y: parsed.y, m: parsed.m });
            }}
            onTime={(val) => patch({ toTime: val })}
          />

          <div className="flex items-center justify-between gap-2 pt-0.5 text-xs text-muted-foreground">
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

        <div className="flex items-center justify-between gap-2 border-t border-border/50 pt-3">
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

      {/* Right column: Interactive Calendar OR Hour/Minute Time Picker */}
      <div className="min-w-0 flex-1 basis-[262px] select-none border-t border-border/50 pt-3 sm:border-l sm:border-t-0 sm:pl-4 sm:pt-0">
        <div className="mb-2.5 flex items-center justify-between gap-2">
          <span className="text-xs font-medium text-primary">{activeTargetLabel}</span>
          <SegmentedTabs
            ariaLabel="切换日期或时间面板"
            value={pickerMode}
            options={PICKER_MODE_OPTIONS}
            onChange={(next) => activateTarget(activeField, next)}
          />
        </div>

        {pickerMode === "date" ? (
          <div>
            <div className="mb-2 flex items-center justify-between px-0.5">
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
                className="rounded-[var(--control-inner-radius)] p-1 text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:opacity-35"
              >
                <IconChevronLeft size={14} />
              </button>
              <div className="flex items-center gap-2">
                <span className="num text-xs font-medium text-foreground">
                  {cal.y}年{cal.m + 1}月
                </span>
                {!atCurrentMonth ? (
                  <button
                    type="button"
                    onClick={() => {
                      const n = new Date(todayMs);
                      setCal({ y: n.getFullYear(), m: n.getMonth() });
                    }}
                    className="rounded-[var(--control-inner-radius)] px-1.5 py-0.5 text-[11px] font-medium text-primary transition-colors hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                  >
                    回到本月
                  </button>
                ) : null}
              </div>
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
                className="rounded-[var(--control-inner-radius)] p-1 text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:opacity-35"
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
                    className={`num h-8 w-full rounded-[var(--control-inner-radius)] text-center text-xs transition-[background-color,color,transform] duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/40 motion-safe:active:scale-[0.94] ${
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
        ) : (
          <TimeColumnPicker
            activeField={activeField}
            hour={activeParsedTime.h}
            minute={activeParsedTime.min}
            isToday={activeDayMs === todayMs}
            onChange={setActiveTime}
          />
        )}
      </div>
    </div>
  );
}

function TimeColumnPicker({
  activeField,
  hour,
  minute,
  isToday,
  onChange,
}: {
  activeField: ActiveField;
  hour: number;
  minute: number;
  isToday: boolean;
  onChange: (h: number, min: number) => void;
}) {
  const hourListRef = useRef<HTMLDivElement>(null);
  const minListRef = useRef<HTMLDivElement>(null);
  const now = new Date();
  const maxH = isToday ? now.getHours() : 23;
  const maxM = isToday && hour >= maxH ? now.getMinutes() : 59;

  useEffect(() => {
    const scrollToSelected = (container: HTMLDivElement | null, value: number) => {
      if (!container) return;
      const btn = container.querySelector<HTMLButtonElement>(`[data-time-val="${value}"]`);
      if (!btn) return;
      container.scrollTop = Math.max(0, btn.offsetTop - container.clientHeight / 2 + btn.clientHeight / 2);
    };
    scrollToSelected(hourListRef.current, hour);
    scrollToSelected(minListRef.current, minute);
  }, [activeField, hour, minute]);

  const pickNow = () => {
    const dt = new Date();
    onChange(dt.getHours(), dt.getMinutes());
  };

  return (
    <div className="flex flex-col gap-2.5">
      <div className="grid grid-cols-2 divide-x divide-border/50 rounded-[var(--control-radius)] bg-[hsl(var(--well-sub)/0.75)] p-1">
        <div className="flex flex-col px-1">
          <div className="py-1 text-center text-[11px] font-medium text-muted-foreground">小时</div>
          <div
            ref={hourListRef}
            role="listbox"
            aria-label={activeField === "from" ? "开始小时" : "结束小时"}
            className="h-[196px] space-y-0.5 overflow-y-auto overscroll-contain pr-0.5"
          >
            {HOURS.map((h) => {
              const disabled = isToday && h > maxH;
              const selected = h === hour;
              return (
                <button
                  key={h}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  data-time-val={h}
                  disabled={disabled}
                  onClick={() => {
                    const nextMin = isToday && h === maxH && minute > now.getMinutes() ? now.getMinutes() : minute;
                    onChange(h, nextMin);
                  }}
                  className={`num flex h-7 w-full items-center justify-center rounded-[4px] text-xs transition-[background-color,color,transform] duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 motion-safe:active:scale-[0.94] ${
                    selected
                      ? "bg-primary font-semibold text-primary-foreground"
                      : "text-foreground hover:bg-secondary"
                  } ${disabled ? "cursor-not-allowed opacity-35 hover:bg-transparent" : ""}`}
                >
                  {pad2(h)}
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex flex-col px-1">
          <div className="py-1 text-center text-[11px] font-medium text-muted-foreground">分钟</div>
          <div
            ref={minListRef}
            role="listbox"
            aria-label={activeField === "from" ? "开始分钟" : "结束分钟"}
            className="h-[196px] space-y-0.5 overflow-y-auto overscroll-contain pr-0.5"
          >
            {MINUTES.map((m) => {
              const disabled = isToday && (hour > maxH || (hour === maxH && m > maxM));
              const selected = m === minute;
              return (
                <button
                  key={m}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  data-time-val={m}
                  disabled={disabled}
                  onClick={() => onChange(hour, m)}
                  className={`num flex h-7 w-full items-center justify-center rounded-[4px] text-xs transition-[background-color,color,transform] duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 motion-safe:active:scale-[0.94] ${
                    selected
                      ? "bg-primary font-semibold text-primary-foreground"
                      : "text-foreground hover:bg-secondary"
                  } ${disabled ? "cursor-not-allowed opacity-35 hover:bg-transparent" : ""}`}
                >
                  {pad2(m)}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-1.5 pt-0.5">
        <div className="flex flex-wrap items-center gap-1">
          <button
            type="button"
            onClick={() => onChange(0, 0)}
            className="num rounded-[var(--control-inner-radius)] px-2 py-1 text-[11px] text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
          >
            00:00
          </button>
          <button
            type="button"
            disabled={isToday && maxH < 12}
            onClick={() => onChange(12, 0)}
            className="num rounded-[var(--control-inner-radius)] px-2 py-1 text-[11px] text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:cursor-not-allowed disabled:opacity-35"
          >
            12:00
          </button>
          <button
            type="button"
            disabled={isToday}
            onClick={() => onChange(23, 59)}
            className="num rounded-[var(--control-inner-radius)] px-2 py-1 text-[11px] text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:cursor-not-allowed disabled:opacity-35"
          >
            23:59
          </button>
        </div>
        <button
          type="button"
          onClick={pickNow}
          className="rounded-[var(--control-inner-radius)] px-2 py-1 text-[11px] font-medium text-primary transition-colors hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
        >
          此刻
        </button>
      </div>
    </div>
  );
}

function DateTimeInputRow({
  label,
  dateVal,
  timeVal,
  dateActive,
  timeActive,
  disabled,
  onFocusDate,
  onFocusTime,
  onDate,
  onTime,
}: {
  label: string;
  dateVal: string;
  timeVal: string;
  dateActive: boolean;
  timeActive: boolean;
  disabled?: boolean;
  onFocusDate: () => void;
  onFocusTime: () => void;
  onDate: (v: string) => void;
  onTime: (v: string) => void;
}) {
  const rowActive = dateActive || timeActive;
  return (
    <fieldset disabled={disabled} className="min-w-0 space-y-1.5 disabled:opacity-55">
      <legend className={`text-[11px] ${rowActive ? "font-medium text-primary" : "text-muted-foreground"}`}>
        {label}
      </legend>
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-1.5">
        <label
          onClick={onFocusDate}
          className={`flex h-8 cursor-pointer items-center justify-between gap-1.5 rounded-[var(--control-radius)] px-2.5 transition-colors ${
            dateActive
              ? "bg-primary/[0.08] ring-1 ring-primary/50"
              : "bg-[hsl(var(--well-sub)/0.85)] hover:bg-secondary"
          }`}
        >
          <input
            aria-label={`${label} 日期`}
            value={dateVal}
            disabled={disabled}
            inputMode="numeric"
            placeholder="YYYY/MM/DD"
            onFocus={onFocusDate}
            onChange={(e) => onDate(e.target.value)}
            className="num min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none disabled:cursor-not-allowed"
          />
          <IconCalendar
            size={13}
            className={`shrink-0 transition-colors ${dateActive ? "text-primary" : "text-muted-foreground"}`}
          />
        </label>

        <label
          onClick={onFocusTime}
          className={`flex h-8 cursor-pointer items-center justify-between gap-1.5 rounded-[var(--control-radius)] px-2.5 transition-colors ${
            timeActive
              ? "bg-primary/[0.08] ring-1 ring-primary/50"
              : "bg-[hsl(var(--well-sub)/0.85)] hover:bg-secondary"
          }`}
        >
          <input
            aria-label={`${label} 时间`}
            value={timeVal}
            disabled={disabled}
            inputMode="numeric"
            placeholder="HH:MM"
            onFocus={onFocusTime}
            onChange={(e) => onTime(e.target.value)}
            className="num w-[2.9rem] bg-transparent text-xs text-foreground outline-none disabled:cursor-not-allowed"
          />
          <IconClock
            size={13}
            className={`shrink-0 transition-colors ${timeActive ? "text-primary" : "text-muted-foreground"}`}
          />
        </label>
      </div>
    </fieldset>
  );
}
