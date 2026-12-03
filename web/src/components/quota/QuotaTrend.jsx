import React, { useEffect, useId, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { fetchQuotaSampleHistory } from "@/lib/backend";
import { fill } from "@/i18n";
import { cn } from "@/lib/utils";

const WINDOWS = [["session", "quota5h"], ["weekly", "quotaWeekly"]];
const GAP_MS = 5 * 60_000;
const WIDTH = 1000;
const TOP = 8;
const BOTTOM = 112;
const HEIGHT = 120;

function buildSeries(samples, window, start, end) {
  const byTime = new Map();
  for (const sample of samples) {
    if (sample.window === window) byTime.set(Date.parse(sample.sampledAt), sample);
  }
  let previous;
  const marks = [];
  const segments = [];
  let segment = null;
  const points = Array.from(byTime, ([time, sample]) => {
    const used = Math.max(0, Math.min(100, sample.usedPercent));
    const remaining = 100 - used;
    const x = Math.round((time - start) * WIDTH * 100 / (end - start)) / 100;
    // Y axis = remaining: 100% at the top (TOP), 0% at the bottom (BOTTOM).
    const y = TOP + used * (BOTTOM - TOP) / 100;
    const gap = !previous || time - previous.time > GAP_MS;
    const resetTime = Date.parse(previous?.resetsAt);
    const reset = previous && used < previous.used && resetTime > previous.time &&
      resetTime <= time && Date.parse(sample.resetsAt) > resetTime;
    if (reset) marks.push((resetTime - start) * WIDTH / (end - start));
    if (gap || !segment) {
      if (segment) segments.push(segment);
      segment = { line: `M${x} ${y}`, area: `M${x} ${BOTTOM}V${y}` };
    } else {
      segment.line += `H${x}V${y}`;
      segment.area += `H${x}V${y}`;
    }
    segment.endX = x;
    const point = {
      time, x, y, used, remaining,
      delta: gap || reset ? null : remaining - previous.remaining,
      reset,
      resetsAt: sample.resetsAt,
    };
    previous = point;
    return point;
  });
  if (segment) {
    segment.area += `V${BOTTOM}Z`;
    segments.push(segment);
  }
  return { points, marks, segments };
}

function toneClass(remaining) {
  if (remaining <= 20) return "text-destructive";
  if (remaining <= 50) return "text-warning";
  return "text-success";
}

function QuotaTrendPlot({ title, series, formatTime, formatTick, formatNumber, empty, ticks, t }) {
  const titleId = useId();
  const [selected, setSelected] = useState(null);
  const { points, marks, segments } = series;
  const index = Math.min(selected ?? points.length - 1, points.length - 1);
  const point = points[index];
  const detail = point && [
    formatTime(point.time),
    point.reset ? t("quotaTrendReset") : point.delta !== null
      ? fill(t("quotaTrendDelta"), { delta: `${point.delta > 0 ? "+" : ""}${formatNumber(point.delta)}` })
      : null,
  ].filter(Boolean).join(" · ");
  // Readout is the remaining percentage; the trend line is drawn the same way.
  const tone = toneClass(point?.remaining);

  function selectAt(event) {
    const box = event.currentTarget.getBoundingClientRect();
    const x = (event.clientX - box.left) * WIDTH / box.width;
    let low = 0;
    let high = points.length - 1;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (points[mid].x < x) low = mid + 1;
      else high = mid;
    }
    setSelected(low > 0 && x - points[low - 1].x < points[low].x - x ? low - 1 : low);
  }

  function onKeyDown(event) {
    const target = { ArrowLeft: index - 1, ArrowDown: index - 1, ArrowRight: index + 1,
      ArrowUp: index + 1, Home: 0, End: points.length - 1 }[event.key];
    if (target === undefined) return;
    event.preventDefault();
    setSelected(Math.max(0, Math.min(points.length - 1, target)));
  }

  return (
    <figure className="min-w-0 rounded-md border border-border/50 px-3 py-2.5">
      <figcaption id={titleId} className="mb-2 flex items-baseline justify-between gap-2">
        <span className="text-xs font-medium text-foreground">{title}</span>
        {point ? (
          <span className={cn("num text-sm font-semibold tabular-nums", tone)}>
            {formatNumber(point.remaining)}%
            <span className="ms-1 text-[11px] font-normal text-muted-foreground">{t("quotaRemaining")}</span>
          </span>
        ) : null}
      </figcaption>
      <div className="flex gap-2">
        <div aria-hidden="true" className="flex h-32 w-7 shrink-0 flex-col justify-between py-0.5 text-right text-[10px] tabular-nums text-muted-foreground">
          <span>100</span><span>50</span><span>0</span>
        </div>
        <div
          className="relative min-w-0 flex-1 rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          role={point ? "slider" : undefined}
          tabIndex={point ? 0 : undefined}
          aria-labelledby={titleId}
          aria-valuemin={point ? 0 : undefined}
          aria-valuemax={point ? points.length - 1 : undefined}
          aria-valuenow={point ? index : undefined}
          aria-valuetext={point ? `${formatNumber(point.remaining)}% ${t("quotaRemaining")}. ${detail}` : undefined}
          onKeyDown={point ? onKeyDown : undefined}
        >
          <svg aria-hidden="true" viewBox={`0 0 ${WIDTH} ${HEIGHT}`} preserveAspectRatio="none" className="block h-32 w-full text-primary"
            onPointerMove={point ? selectAt : undefined} onPointerDown={point ? selectAt : undefined}>
            <path d={`M0 ${TOP}H${WIDTH} M0 ${(TOP + BOTTOM) / 2}H${WIDTH} M0 ${BOTTOM}H${WIDTH}`} className="stroke-border" strokeWidth="1" vectorEffect="non-scaling-stroke" />
            {marks.map((x) => (
              <path key={x} d={`M${x} ${TOP}V${BOTTOM}`} className="stroke-muted-foreground" strokeDasharray="3 3" vectorEffect="non-scaling-stroke" />
            ))}
            {segments.map((segment) => (
              <path key={segment.line} d={segment.area} className="fill-current opacity-[0.14]" />
            ))}
            {segments.map((segment) => (
              <path key={`${segment.line}-line`} d={segment.line} fill="none" className="stroke-current" strokeWidth="1.75" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
            ))}
          </svg>
          {point ? (
            <>
              <span aria-hidden="true" className="pointer-events-none absolute inset-y-1 w-px bg-current opacity-40" style={{ left: `${point.x / WIDTH * 100}%` }} />
              <span aria-hidden="true" className="pointer-events-none absolute size-2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-current ring-2 ring-background" style={{ left: `${point.x / WIDTH * 100}%`, top: `${point.y / HEIGHT * 100}%` }} />
            </>
          ) : (
            <div className="absolute inset-0 grid place-items-center px-3 text-center text-xs text-muted-foreground">{empty}</div>
          )}
        </div>
      </div>
      <div aria-hidden="true" className="ms-9 mt-1.5 flex justify-between gap-2 text-[10px] tabular-nums text-muted-foreground">
        {ticks.map((label, i) => <span key={i}>{label}</span>)}
      </div>
      <div className="ms-9 mt-1 min-h-4 truncate text-[11px] tabular-nums text-muted-foreground">{detail}</div>
    </figure>
  );
}

export function QuotaTrend({ tool, accountKey, refreshSignal, locale, t, children }) {
  const headingId = useId();
  const [range, setRange] = useState("24h");
  const [result, setResult] = useState(null);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    fetchQuotaSampleHistory({ tool, accountKey, range, signal: controller.signal })
      .then((data) => {
        if (!Array.isArray(data.samples)) throw new Error("Invalid quota trend response");
        if (!controller.signal.aborted) setResult({ range, retry, refreshSignal, data });
      })
      .catch(() => {
        if (!controller.signal.aborted) setResult({ range, retry, refreshSignal, failed: true });
      });
    return () => controller.abort();
  }, [tool, accountKey, range, retry, refreshSignal]);

  const active = result?.range === range && result.retry === retry && result.refreshSignal === refreshSignal ? result : null;
  const data = active?.data;
  const plots = useMemo(() => WINDOWS.map(([window]) => data
    ? buildSeries(data.samples, window, data.start, data.end)
    : { points: [], marks: [], segments: [] }), [data]);
  const language = locale === "zh" ? "zh-CN" : "en-US";
  const formatTime = new Intl.DateTimeFormat(language, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" }).format;
  const formatTick = new Intl.DateTimeFormat(language, range === "7d"
    ? { month: "numeric", day: "numeric" }
    : { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }).format;
  const formatNumber = new Intl.NumberFormat(language, { maximumFractionDigits: 2 }).format;
  const empty = active?.failed ? t("capacityHistoryFailed") : data ? t("quotaTrendNoSamples") : t("loading");
  const ticks = data ? [data.start, (data.start + data.end) / 2, data.end].map((time) => formatTick(time)) : ["", "", ""];

  return (
    <section className="mt-3 space-y-3 border-t border-border/70 pt-3" aria-labelledby={headingId}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id={headingId} className="text-sm font-semibold">{t("quotaTrend")}</h3>
        <div role="group" aria-label={t("quotaTrendRange")} className="inline-flex rounded-md bg-secondary p-0.5">
          {[["24h", "range24h"], ["7d", "range7d"]].map(([id, label]) => (
            <Button
              key={id}
              type="button"
              size="sm"
              variant="ghost"
              aria-pressed={id === range}
              className={cn("h-7 px-2.5 text-xs", id === range ? "bg-background text-foreground shadow-sm" : "text-muted-foreground")}
              onClick={() => setRange(id)}
            >
              {t(label)}
            </Button>
          ))}
        </div>
      </div>
      <div aria-busy={!active} className="grid gap-2 sm:grid-cols-2">
        {WINDOWS.map(([window, label], i) => (
          <QuotaTrendPlot
            key={`${window}:${range}`}
            title={t(label)}
            series={plots[i]}
            formatTime={formatTime}
            formatTick={formatTick}
            formatNumber={formatNumber}
            empty={empty}
            ticks={ticks}
            t={t}
          />
        ))}
      </div>
      {plots.some((plot) => plot.marks.length > 0) ? (
        <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
          <span className="w-3 border-t border-dashed border-current" aria-hidden="true" />
          {t("quotaTrendReset")}
        </div>
      ) : null}
      {active?.failed ? (
        <Button type="button" size="sm" variant="outline" onClick={() => setRetry(retry + 1)}>{t("retry")}</Button>
      ) : null}
      {children}
    </section>
  );
}
