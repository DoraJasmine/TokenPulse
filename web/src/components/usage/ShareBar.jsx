import React from "react";
import { fmtPct } from "@/format";

/**
 * T3Code 式分段条(学习 UsageShareBar):按占比设 width%,
 * 条本体 aria-hidden,图例在下方承载全部数字。
 */

export function ShareBar({ label, segments, format, aside }) {
  const visible = (segments || []).filter((s) => s.value > 0);
  const total = visible.reduce((a, s) => a + s.value, 0);
  if (!visible.length || total <= 0) return null;

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-3">
        <span className="t-label">{label}</span>
        {aside}
      </div>
      <div
        aria-hidden
        className="flex h-2.5 w-full overflow-hidden rounded-full bg-secondary/60"
      >
        {visible.map((s, i) => (
          <div
            key={s.label}
            className={i === 0 ? "rounded-l-full" : i === visible.length - 1 ? "rounded-r-full" : undefined}
            style={{
              width: `${(s.value / total) * 100}%`,
              backgroundColor: s.color,
              minWidth: s.value / total > 0 ? 2 : 0,
            }}
            title={`${s.label} · ${format(s.value)} · ${fmtPct(s.value / total)}`}
          />
        ))}
      </div>
      <ul aria-label={label} className="flex flex-wrap justify-end gap-x-5 gap-y-1 sm:gap-x-6">
        {visible.map((s) => (
          <li key={s.label} className="flex items-center gap-1.5">
            <span className="inline-block h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: s.color }} />
            <span className="t-body text-muted-foreground">{s.label}</span>
            <span className="num t-body tabular-nums">{format(s.value)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
