import React, { useState, useEffect, useMemo } from "react";
import { Calendar as CalendarIcon, ChevronLeft, ChevronRight, Clock } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { RANGE_PRESETS, rangeBounds } from "@/lib/time-range";

function ymd(ms) {
  if (!ms) return { y: 0, m: 0, d: 0 };
  const dt = new Date(ms);
  return { y: dt.getFullYear(), m: dt.getMonth(), d: dt.getDate() };
}

function midnight(y, m, d) {
  return new Date(y, m, d, 0, 0, 0, 0).getTime();
}

function fmtDate(ms) {
  if (!ms) return "";
  const dt = new Date(ms);
  return `${dt.getFullYear()}/${String(dt.getMonth() + 1).padStart(2, "0")}/${String(dt.getDate()).padStart(2, "0")}`;
}

function fmtTime(ms) {
  if (!ms) return "";
  const dt = new Date(ms);
  return `${String(dt.getHours()).padStart(2, "0")}:${String(dt.getMinutes()).padStart(2, "0")}`;
}

function parseDate(str) {
  if (!str) return null;
  const m = String(str).trim().match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})$/);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]) - 1;
  const d = Number(m[3]);
  if (mo < 0 || mo > 11 || d < 1 || d > 31) return null;
  const check = new Date(y, mo, d);
  if (check.getFullYear() !== y || check.getMonth() !== mo || check.getDate() !== d) return null;
  return { y, m: mo, d };
}

function parseTime(str) {
  if (!str) return null;
  const m = String(str).trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return { h, min };
}

const DOW_ZH = ["日", "一", "二", "三", "四", "五", "六"];
const DOW_EN = ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"];

function buildMonthGrid(year, month) {
  const firstDow = new Date(year, month, 1).getDay();
  const days = new Date(year, month + 1, 0).getDate();
  const totalCells = Math.ceil((firstDow + days) / 7) * 7;
  const cells = [];
  for (let i = 0; i < totalCells; i++) {
    const dt = new Date(year, month, 1 - firstDow + i);
    cells.push({
      y: dt.getFullYear(),
      m: dt.getMonth(),
      d: dt.getDate(),
      ms: midnight(dt.getFullYear(), dt.getMonth(), dt.getDate()),
      inMonth: dt.getMonth() === month,
    });
  }
  return cells;
}

function MiniCalendar({
  locale,
  year,
  month,
  fromDay,
  toDay,
  hoverDay,
  onDayClick,
  onDayHover,
  onPrev,
  onNext,
}) {
  const dow = locale === "zh" ? DOW_ZH : DOW_EN;
  const cells = useMemo(() => buildMonthGrid(year, month), [year, month]);
  const todayMs = useMemo(() => {
    const n = new Date();
    return midnight(n.getFullYear(), n.getMonth(), n.getDate());
  }, []);

  const monthLabel =
    locale === "zh"
      ? `${year}年${month + 1}月`
      : new Date(year, month, 1).toLocaleDateString("en-US", { year: "numeric", month: "long" });

  const spanLo = fromDay != null && hoverDay != null ? Math.min(fromDay, hoverDay) : fromDay;
  const spanHi = hoverDay != null ? Math.max(fromDay ?? hoverDay, hoverDay) : toDay;

  return (
    <div className="select-none rounded-lg border border-border/60 bg-secondary/40 p-3">
      <div className="mb-2 flex items-center justify-between px-1">
        <button
          type="button"
          className="rounded p-1 text-muted-foreground hover:bg-secondary hover:text-foreground"
          onClick={onPrev}
          aria-label="prev month"
        >
          <ChevronLeft className="h-4 w-4" />
        </button>
        <span className="text-xs font-medium text-foreground">{monthLabel}</span>
        <button
          type="button"
          className="rounded p-1 text-muted-foreground hover:bg-secondary hover:text-foreground"
          onClick={onNext}
          aria-label="next month"
        >
          <ChevronRight className="h-4 w-4" />
        </button>
      </div>
      <div className="grid grid-cols-7 gap-y-0.5">
        {dow.map((d) => (
          <div key={d} className="py-1 text-center text-[11px] font-medium text-muted-foreground">
            {d}
          </div>
        ))}
        {cells.map((cell) => {
          const future = cell.ms > todayMs;
          const isFrom = fromDay === cell.ms;
          const isTo = toDay === cell.ms;
          const isHover = hoverDay === cell.ms && !future;
          const isEndpoint = isFrom || isTo || isHover;
          const inSpan =
            spanLo != null &&
            spanHi != null &&
            cell.ms >= spanLo &&
            cell.ms <= spanHi &&
            !isEndpoint;
          const isToday = cell.ms === todayMs;
          return (
            <button
              type="button"
              key={cell.ms}
              disabled={future}
              onClick={() => onDayClick(cell.ms)}
              onMouseEnter={() => !future && onDayHover(cell.ms)}
              onMouseLeave={() => onDayHover(null)}
              className={cn(
                "num h-8 w-full text-center text-xs transition-colors",
                isEndpoint && "rounded-md bg-primary font-semibold text-primary-foreground",
                inSpan && "bg-accent text-accent-foreground",
                !isEndpoint && !inSpan && "rounded-md",
                !isEndpoint && !inSpan && cell.inMonth && "text-foreground hover:bg-secondary",
                !isEndpoint && !inSpan && !cell.inMonth && "text-muted-foreground/50 hover:bg-secondary/60",
                !isEndpoint && isToday && "font-semibold text-primary",
                future && "cursor-not-allowed opacity-35 hover:bg-transparent"
              )}
            >
              {cell.d}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function DateTimeInput({ label, dateVal, timeVal, onDateChange, onTimeChange, active, onSelect, disabledTime }) {
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onSelect}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") onSelect();
      }}
      className={cn(
        "w-full cursor-pointer rounded-md border px-3 py-2 text-left text-xs transition-colors",
        active ? "border-primary bg-accent/30 ring-1 ring-ring" : "border-border hover:border-muted-foreground/60"
      )}
    >
      <div className="mb-1 text-xs text-muted-foreground">{label}</div>
      <div className="flex items-center justify-between gap-2">
        <label className="flex items-center gap-1.5">
          <input
            aria-label={`${label} date`}
            className="w-[5.5rem] bg-transparent text-sm tabular-nums outline-none"
            value={dateVal}
            onFocus={onSelect}
            onChange={(e) => onDateChange(e.target.value)}
            placeholder="YYYY/MM/DD"
          />
          <CalendarIcon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
        </label>
        <label className="flex items-center gap-1.5">
          <input
            aria-label={`${label} time`}
            className={cn(
              "w-[3rem] bg-transparent text-sm tabular-nums outline-none",
              disabledTime && "text-muted-foreground"
            )}
            value={timeVal}
            onFocus={onSelect}
            onChange={(e) => onTimeChange(e.target.value)}
            placeholder="HH:MM"
          />
          <Clock className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
        </label>
      </div>
    </div>
  );
}

/**
 * Popover date & time range picker (presets row + start/end datetime inputs + mini calendar).
 */
export function CustomRangePicker({
  t,
  locale = "zh",
  range = "7d",
  customFrom,
  customTo,
  liveEnd: initLiveEnd = false,
  onConfirm,
  onCancel,
  onQuickPreset,
}) {
  const initialBounds = useMemo(() => {
    const nowMs = Date.now();
    if (range === "custom" && customFrom) {
      const endMs = initLiveEnd ? nowMs : Math.max(customFrom + 1, (customTo || nowMs) - 1);
      return { fromMs: customFrom, endMs, live: initLiveEnd };
    }
    const presetRange = range === "all" || range === "custom" ? "7d" : range;
    const b = rangeBounds(presetRange, nowMs);
    return {
      fromMs: b.from || midnight(new Date().getFullYear(), new Date().getMonth(), new Date().getDate() - 6),
      endMs: nowMs,
      live: false,
    };
  }, [range, customFrom, customTo, initLiveEnd]);

  const [editingFrom, setEditingFrom] = useState(true);
  const [fromDateStr, setFromDateStr] = useState(() => fmtDate(initialBounds.fromMs));
  const [fromTimeStr, setFromTimeStr] = useState(() => fmtTime(initialBounds.fromMs));
  const [toDateStr, setToDateStr] = useState(() => fmtDate(initialBounds.endMs));
  const [toTimeStr, setToTimeStr] = useState(() => fmtTime(initialBounds.endMs));
  const [liveEnd, setLiveEnd] = useState(initialBounds.live);

  const initCal = ymd(initialBounds.endMs || initialBounds.fromMs);
  const [calYear, setCalYear] = useState(initCal.y);
  const [calMonth, setCalMonth] = useState(initCal.m);
  const [hoverDay, setHoverDay] = useState(null);

  useEffect(() => {
    if (!liveEnd) return undefined;
    const id = setInterval(() => {
      const now = Date.now();
      setToDateStr(fmtDate(now));
      setToTimeStr(fmtTime(now));
    }, 30_000);
    return () => clearInterval(id);
  }, [liveEnd]);

  const fromMs = useMemo(() => {
    const d = parseDate(fromDateStr);
    const tm = parseTime(fromTimeStr) ?? { h: 0, min: 0 };
    if (!d) return null;
    return new Date(d.y, d.m, d.d, tm.h, tm.min, 0, 0).getTime();
  }, [fromDateStr, fromTimeStr]);

  // Exclusive upper bound [from, to) matching backend `time < toMs`
  const toMs = useMemo(() => {
    if (liveEnd) return Date.now() + 1;
    const d = parseDate(toDateStr);
    const tm = parseTime(toTimeStr) ?? { h: 23, min: 59 };
    if (!d) return null;
    return new Date(d.y, d.m, d.d, tm.h, tm.min, 59, 999).getTime() + 1;
  }, [toDateStr, toTimeStr, liveEnd]);

  const fromDay = useMemo(() => {
    if (fromMs == null) return null;
    const f = ymd(fromMs);
    return midnight(f.y, f.m, f.d);
  }, [fromMs]);

  const toDay = useMemo(() => {
    if (toMs == null) return null;
    const e = ymd(Math.max(0, toMs - 1));
    return midnight(e.y, e.m, e.d);
  }, [toMs]);

  const handleDayClick = (dm) => {
    const now = Date.now();
    if (dm > now) return;
    const clicked = ymd(dm);
    setCalYear(clicked.y);
    setCalMonth(clicked.m);
    if (editingFrom) {
      setFromDateStr(fmtDate(dm));
      setFromTimeStr("00:00");
      setEditingFrom(false);
    } else if (fromDay != null && dm < fromDay) {
      setFromDateStr(fmtDate(dm));
      setFromTimeStr("00:00");
      setEditingFrom(false);
    } else {
      setToDateStr(fmtDate(dm));
      setLiveEnd(false);
      setToTimeStr("23:59");
      setEditingFrom(true);
    }
  };

  const handleLiveEnd = (checked) => {
    setLiveEnd(checked);
    if (checked) {
      const now = Date.now();
      setToDateStr(fmtDate(now));
      setToTimeStr(fmtTime(now));
    }
  };

  const prevMonth = () => {
    if (calMonth === 0) {
      setCalYear((y) => y - 1);
      setCalMonth(11);
    } else {
      setCalMonth((m) => m - 1);
    }
  };

  const nextMonth = () => {
    if (calMonth === 11) {
      setCalYear((y) => y + 1);
      setCalMonth(0);
    } else {
      setCalMonth((m) => m + 1);
    }
  };

  const confirmDisabled = fromMs == null || toMs == null || fromMs >= toMs;

  return (
    <div
      className="flex w-[calc(100vw-2rem)] max-w-[580px] flex-col gap-3 rounded-lg border border-border bg-card p-4 text-card-foreground shadow-panel sm:w-[580px]"
      onClick={(e) => e.stopPropagation()}
    >
      {/* Preset chips row */}
      <div className="flex flex-wrap gap-1.5">
        {RANGE_PRESETS.map((p) => (
          <button
            type="button"
            key={p.value}
            className={cn(
              "rounded-md border px-2.5 py-1 text-xs transition-colors",
              range === p.value
                ? "border-primary/60 bg-accent font-medium text-accent-foreground"
                : "border-border text-foreground hover:bg-secondary"
            )}
            onClick={() => onQuickPreset?.(p.value)}
          >
            {t(p.labelKey)}
          </button>
        ))}
      </div>

      {/* Main split body */}
      <div className="flex flex-col gap-4 sm:flex-row">
        {/* Left column: start/end inputs + live toggle + actions */}
        <div className="flex w-full shrink-0 flex-col justify-between gap-3 sm:w-[240px]">
          <div className="flex flex-col gap-2.5">
            <p className="t-caption">{t("customRangeSupportsDatetime")}</p>

            <DateTimeInput
              label={t("customRangeStart")}
              dateVal={fromDateStr}
              timeVal={fromTimeStr}
              onDateChange={setFromDateStr}
              onTimeChange={setFromTimeStr}
              active={editingFrom}
              onSelect={() => setEditingFrom(true)}
            />

            <DateTimeInput
              label={t("customRangeEnd")}
              dateVal={toDateStr}
              timeVal={toTimeStr}
              onDateChange={(v) => {
                setToDateStr(v);
                setLiveEnd(false);
              }}
              onTimeChange={(v) => {
                setToTimeStr(v);
                setLiveEnd(false);
              }}
              active={!editingFrom}
              onSelect={() => setEditingFrom(false)}
              disabledTime={liveEnd}
            />

            <label className="flex cursor-pointer select-none items-center gap-2 text-xs text-muted-foreground">
              <input
                type="checkbox"
                className="h-3.5 w-3.5 accent-[hsl(var(--primary))]"
                checked={liveEnd}
                onChange={(e) => handleLiveEnd(e.target.checked)}
              />
              {t("customRangeLiveEnd")}
            </label>
          </div>

          <div className="flex items-center justify-between gap-2 pt-1">
            <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
              {t("cancel")}
            </Button>
            <Button
              type="button"
              size="sm"
              className="min-w-[96px]"
              disabled={confirmDisabled}
              onClick={() => {
                if (!confirmDisabled) onConfirm({ from: fromMs, to: toMs, liveEnd });
              }}
            >
              {t("confirm")}
            </Button>
          </div>
        </div>

        {/* Right column: interactive calendar */}
        <div className="min-w-0 flex-1">
          <MiniCalendar
            locale={locale}
            year={calYear}
            month={calMonth}
            fromDay={fromDay}
            toDay={toDay}
            hoverDay={!editingFrom ? hoverDay : null}
            onDayClick={handleDayClick}
            onDayHover={setHoverDay}
            onPrev={prevMonth}
            onNext={nextMonth}
          />
        </div>
      </div>
    </div>
  );
}
