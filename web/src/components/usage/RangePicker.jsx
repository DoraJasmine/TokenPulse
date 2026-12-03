import React, { useMemo, useState } from "react";
import { Calendar as CalendarIcon, ChevronDown, ChevronLeft, ChevronRight, Clock } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import { RANGE_PRESETS, fmtCustomRangeLabel, rangeBounds } from "@/lib/time-range";
import {
  buildMonthGrid,
  draftFromBounds,
  fmtDateStr,
  fmtTimeStr,
  parseDateStr,
  pickDay,
  resolveDraft,
  startOfDayMs,
} from "./range-draft.mjs";

const DOW_ZH = ["日", "一", "二", "三", "四", "五", "六"];
const DOW_EN = ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"];

function dayMsOf(str) {
  const d = parseDateStr(str);
  return d ? new Date(d.y, d.m, d.d).getTime() : null;
}

function MonthCalendar({ t, locale, year, month, fromDay, toDay, hoverDay, todayMs, onPrev, onNext, onPick, onHover }) {
  const cells = useMemo(() => buildMonthGrid(year, month), [year, month]);
  const dow = locale === "zh" ? DOW_ZH : DOW_EN;
  const monthLabel =
    locale === "zh"
      ? `${year}年${month + 1}月`
      : new Date(year, month, 1).toLocaleDateString("en-US", { year: "numeric", month: "long" });
  const atCurrentMonth = (() => {
    const n = new Date(todayMs);
    return year > n.getFullYear() || (year === n.getFullYear() && month >= n.getMonth());
  })();

  // 悬停预览：正在选终点时，起点到悬停日之间高亮
  const spanLo = fromDay != null && hoverDay != null ? Math.min(fromDay, hoverDay) : fromDay;
  const spanHi = hoverDay != null ? Math.max(fromDay ?? hoverDay, hoverDay) : toDay;

  return (
    <div className="select-none rounded-lg border border-border/60 bg-secondary/40 p-3">
      <div className="mb-2 flex items-center justify-between px-1">
        <button
          type="button"
          className="rounded p-1 text-muted-foreground hover:bg-secondary hover:text-foreground"
          onClick={onPrev}
          aria-label={t("customRangePrevMonth")}
        >
          <ChevronLeft className="h-4 w-4" />
        </button>
        <span className="text-xs font-medium text-foreground">{monthLabel}</span>
        <button
          type="button"
          className="rounded p-1 text-muted-foreground hover:bg-secondary hover:text-foreground disabled:cursor-not-allowed disabled:opacity-35 disabled:hover:bg-transparent"
          onClick={onNext}
          disabled={atCurrentMonth}
          aria-label={t("customRangeNextMonth")}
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
          const isEndpoint = isFrom || isTo || (hoverDay === cell.ms && !future);
          const inSpan =
            spanLo != null && spanHi != null && cell.ms >= spanLo && cell.ms <= spanHi && !isEndpoint;
          const isToday = cell.ms === todayMs;
          return (
            <button
              type="button"
              key={cell.ms}
              disabled={future}
              aria-label={fmtDateStr(cell.ms)}
              aria-pressed={isFrom || isTo}
              aria-current={isToday ? "date" : undefined}
              onClick={() => onPick(cell.ms)}
              onMouseEnter={() => !future && onHover(cell.ms)}
              onMouseLeave={() => onHover(null)}
              className={cn(
                "num h-8 w-full rounded-md text-center text-xs transition-colors",
                isEndpoint && "bg-primary font-semibold text-primary-foreground",
                inSpan && "bg-accent text-accent-foreground",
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

function DateTimeField({ label, dateVal, timeVal, active, disabled, onActivate, onDate, onTime }) {
  return (
    <div
      onClick={() => !disabled && onActivate()}
      className={cn(
        "w-full rounded-md border px-3 py-2 text-left text-xs transition-colors",
        disabled
          ? "cursor-not-allowed border-border bg-secondary/30 opacity-60"
          : active
            ? "cursor-text border-primary bg-accent/30 ring-1 ring-ring"
            : "cursor-text border-border hover:border-muted-foreground/60"
      )}
    >
      <div className="mb-1 text-xs text-muted-foreground">{label}</div>
      <div className="flex items-center justify-between gap-2">
        <label className="flex items-center gap-1.5">
          <input
            aria-label={`${label} date`}
            className="num w-[5.75rem] bg-transparent text-sm outline-none disabled:cursor-not-allowed"
            value={dateVal}
            disabled={disabled}
            inputMode="numeric"
            placeholder="YYYY/MM/DD"
            onFocus={onActivate}
            onChange={(e) => onDate(e.target.value)}
          />
          <CalendarIcon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
        </label>
        <label className="flex items-center gap-1.5">
          <input
            aria-label={`${label} time`}
            className="num w-[3rem] bg-transparent text-sm outline-none disabled:cursor-not-allowed"
            value={timeVal}
            disabled={disabled}
            inputMode="numeric"
            placeholder="HH:MM"
            onFocus={onActivate}
            onChange={(e) => onTime(e.target.value)}
          />
          <Clock className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
        </label>
      </div>
    </div>
  );
}

/** 弹层内容：打开时才挂载，因此初始草稿总是取自当前已生效的区间。 */
function RangeForm({ t, locale, range, customFrom, customTo, liveEnd: savedLive, onPreset, onApply, onCancel }) {
  const nowMs = Date.now();
  const todayMs = startOfDayMs(nowMs);

  const [draft, setDraft] = useState(() => {
    if (range === "custom" && customFrom != null) {
      return draftFromBounds({ from: customFrom, to: customTo, liveEnd: savedLive }, nowMs);
    }
    // 预设 → 展开成具体起止；「全部」没有起点，日历草稿取最近 30 天
    const preset = range === "all" || range === "custom" ? "30d" : range;
    const b = rangeBounds(preset, nowMs);
    return draftFromBounds({ from: b.from, to: b.to, liveEnd: false }, nowMs);
  });
  const [activeField, setActiveField] = useState("from");
  const [edited, setEdited] = useState(range === "custom");
  const [touched, setTouched] = useState(false);
  const [hoverDay, setHoverDay] = useState(null);
  const [cal, setCal] = useState(() => {
    const d = parseDateStr(draft.toDate) || parseDateStr(draft.fromDate);
    const base = d ? new Date(d.y, d.m, 1) : new Date();
    return { y: base.getFullYear(), m: base.getMonth() };
  });

  const resolved = useMemo(() => resolveDraft(draft, Date.now()), [draft]);
  const fromDay = dayMsOf(draft.fromDate);
  const toDay = draft.liveEnd ? todayMs : dayMsOf(draft.toDate);

  const patch = (p) => {
    setDraft((d) => ({ ...d, ...p }));
    setEdited(true);
    setTouched(true);
  };

  const showMonthOf = (ms) => {
    const dt = new Date(ms);
    setCal({ y: dt.getFullYear(), m: dt.getMonth() });
  };

  const onPickDay = (ms) => {
    if (ms > todayMs) return;
    const next = pickDay({ draft, activeField, edited }, ms);
    setDraft(next.draft);
    setActiveField(next.activeField);
    setEdited(next.edited);
    setTouched(true);
    showMonthOf(ms);
  };

  // 手输日期：完整合法时顺带让月历跳到对应月份
  const onDateInput = (field) => (value) => {
    patch({ [field === "from" ? "fromDate" : "toDate"]: value });
    const d = parseDateStr(value);
    if (d) setCal({ y: d.y, m: d.m });
  };

  const setLive = (checked) => {
    if (checked) {
      const now = Date.now();
      patch({ liveEnd: true, toDate: fmtDateStr(now), toTime: fmtTimeStr(now) });
      setActiveField("from");
    } else {
      patch({ liveEnd: false });
    }
  };

  const shiftMonth = (delta) => {
    setCal((c) => {
      const dt = new Date(c.y, c.m + delta, 1);
      return { y: dt.getFullYear(), m: dt.getMonth() };
    });
  };

  const errorText =
    touched && !resolved.ok
      ? resolved.reason === "order"
        ? t("customRangeErrOrder")
        : resolved.reason === "future"
          ? t("customRangeErrFuture")
          : t("customRangeErrIncomplete")
      : null;

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap gap-1.5">
        {RANGE_PRESETS.map((p) => (
          <button
            type="button"
            key={p.value}
            aria-pressed={range === p.value}
            className={cn(
              "rounded-md border px-2.5 py-1 text-xs transition-colors",
              range === p.value
                ? "border-primary/60 bg-accent font-medium text-accent-foreground"
                : "border-border text-foreground hover:bg-secondary"
            )}
            onClick={() => onPreset(p.value)}
          >
            {t(p.labelKey)}
          </button>
        ))}
      </div>

      <div className="flex flex-col gap-4 sm:flex-row">
        <div className="flex w-full shrink-0 flex-col justify-between gap-3 sm:w-[240px]">
          <div className="flex flex-col gap-2.5">
            <p className="t-caption">{t("customRangeSupportsDatetime")}</p>
            <DateTimeField
              label={t("customRangeStart")}
              dateVal={draft.fromDate}
              timeVal={draft.fromTime}
              active={activeField === "from"}
              onActivate={() => setActiveField("from")}
              onDate={onDateInput("from")}
              onTime={(v) => patch({ fromTime: v })}
            />
            <DateTimeField
              label={t("customRangeEnd")}
              dateVal={draft.toDate}
              timeVal={draft.toTime}
              active={activeField === "to"}
              disabled={draft.liveEnd}
              onActivate={() => setActiveField("to")}
              onDate={onDateInput("to")}
              onTime={(v) => patch({ toTime: v })}
            />
            <label className="flex cursor-pointer select-none items-center gap-2 text-xs text-muted-foreground">
              <input
                type="checkbox"
                className="h-3.5 w-3.5 accent-[hsl(var(--primary))]"
                checked={draft.liveEnd}
                onChange={(e) => setLive(e.target.checked)}
              />
              {t("customRangeLiveEnd")}
            </label>
            {errorText ? (
              <p role="alert" className="text-xs text-destructive">
                {errorText}
              </p>
            ) : null}
          </div>

          <div className="flex items-center justify-between gap-2 pt-1">
            <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
              {t("cancel")}
            </Button>
            <Button
              type="button"
              size="sm"
              className="min-w-[96px]"
              disabled={!resolved.ok}
              onClick={() => resolved.ok && onApply({ from: resolved.from, to: resolved.to, liveEnd: draft.liveEnd })}
            >
              {t("confirm")}
            </Button>
          </div>
        </div>

        <div className="min-w-0 flex-1">
          <MonthCalendar
            t={t}
            locale={locale}
            year={cal.y}
            month={cal.m}
            fromDay={fromDay}
            toDay={toDay}
            hoverDay={activeField === "to" && !draft.liveEnd ? hoverDay : null}
            todayMs={todayMs}
            onPrev={() => shiftMonth(-1)}
            onNext={() => shiftMonth(1)}
            onPick={onPickDay}
            onHover={setHoverDay}
          />
        </div>
      </div>
    </div>
  );
}

/**
 * 时间范围筛选：触发按钮（与其他筛选同高同风格）+ 弹层
 * （预设按钮 / 起止日期时间 / 跟随当前时刻 / 月历）。
 */
export function RangePicker({ t, locale = "zh", range, customFrom, customTo, liveEnd, setRange, setCustomRange }) {
  const [open, setOpen] = useState(false);

  const isCustom = range === "custom" && customFrom != null;
  const label = isCustom
    ? fmtCustomRangeLabel(customFrom, customTo, { liveEnd, nowLabel: t("customRangeNow") }) || t("rangeCustom")
    : t(RANGE_PRESETS.find((r) => r.value === range)?.labelKey || "range7d");

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          size="sm"
          aria-label={t("filterRange")}
          title={`${t("filterRange")}: ${label}`}
          className={cn(
            "h-8 max-w-[260px] shrink-0 justify-between gap-1.5 px-2.5 text-xs font-normal",
            isCustom && "border-primary/60 bg-accent font-medium text-accent-foreground hover:bg-accent/80 hover:text-accent-foreground"
          )}
        >
          <CalendarIcon className="h-3.5 w-3.5 shrink-0 opacity-70" aria-hidden />
          <span className="num min-w-0 truncate">{label}</span>
          <ChevronDown className="h-3.5 w-3.5 shrink-0 opacity-60" aria-hidden />
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-[calc(100vw-2rem)] max-w-[580px] p-4 sm:w-[580px]" aria-label={t("filterRange")}>
        <RangeForm
          t={t}
          locale={locale}
          range={range}
          customFrom={customFrom}
          customTo={customTo}
          liveEnd={liveEnd}
          onPreset={(v) => {
            setRange?.(v);
            setOpen(false);
          }}
          onApply={(bounds) => {
            setCustomRange?.(bounds);
            setOpen(false);
          }}
          onCancel={() => setOpen(false)}
        />
      </PopoverContent>
    </Popover>
  );
}
