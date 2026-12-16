import { isSameQuotaResetWindow } from "./quotaPresentation.ts";
import type { QuotaSample } from "./quota.ts";

export const PLOT_WIDTH = 720;
export const PLOT_HEIGHT = 176;
export const PLOT_GAP_MS = 15 * 60_000;

export interface TrendPoint {
  time: number;
  used: number;
  remaining: number;
  delta: number | null;
  resetsAt: string | null;
  source: string;
  isReset: boolean;
  isChange: boolean;
  x: number;
  y: number;
}

export interface ChangeEventRow {
  sampledAt: string;
  prevUsed: number | null;
  usedPercent: number;
  delta: number | null;
  isReset: boolean;
  resetsAt: string | null;
  source: string;
  device?: string;
}

export interface QuotaSampleSummary {
  latestRemaining: number;
  latestUsed: number;
  totalConsumed: number;
  resets: number;
  changes: number;
  sampleCount: number;
}

function clampPct(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : 0;
}

export function deriveChangeEvents(samples: readonly QuotaSample[]): ChangeEventRow[] {
  const rows: ChangeEventRow[] = [];
  let prev: QuotaSample | null = null;
  for (const s of samples) {
    const used = clampPct(s.usedPercent);
    const prevUsed = prev ? clampPct(prev.usedPercent) : null;
    const isReset = Boolean(
      prev &&
        !isSameQuotaResetWindow(
          { usedPercent: prev.usedPercent, resetsAt: prev.resetsAt },
          { usedPercent: used, resetsAt: s.resetsAt },
        ),
    );
    const changed = !prev || isReset || (prevUsed !== null && Math.abs(used - prevUsed) >= 0.05);
    if (changed) {
      rows.push({
        sampledAt: s.sampledAt,
        prevUsed,
        usedPercent: used,
        delta: prevUsed !== null ? (isReset ? used : used - prevUsed) : null,
        isReset,
        resetsAt: s.resetsAt,
        source: s.source,
        device: s.device,
      });
    }
    prev = s;
  }
  return rows;
}

export function summarizeQuotaSamples(
  samples: readonly QuotaSample[],
  changeEvents: readonly ChangeEventRow[],
): QuotaSampleSummary | null {
  if (samples.length === 0) return null;
  const latest = samples[samples.length - 1]!;
  const latestUsed = clampPct(latest.usedPercent);
  let totalConsumed = 0;
  let resets = 0;
  let changes = 0;
  let segStart = clampPct(samples[0]!.usedPercent);
  let segEnd = segStart;

  for (let i = 1; i < samples.length; i += 1) {
    const prev = samples[i - 1]!;
    const curr = samples[i]!;
    const currUsed = clampPct(curr.usedPercent);
    const isReset = !isSameQuotaResetWindow(
      { usedPercent: prev.usedPercent, resetsAt: prev.resetsAt },
      { usedPercent: currUsed, resetsAt: curr.resetsAt },
    );
    if (isReset) {
      totalConsumed += Math.max(0, segEnd - segStart);
      resets += 1;
      segStart = 0;
      segEnd = currUsed;
    } else if (currUsed > segEnd) {
      segEnd = currUsed;
    }
  }
  totalConsumed += Math.max(0, segEnd - segStart);

  for (const ev of changeEvents) {
    if (ev.delta != null && ev.delta > 0) {
      changes += 1;
    }
  }

  return {
    latestRemaining: 100 - latestUsed,
    latestUsed,
    totalConsumed,
    resets,
    changes,
    sampleCount: samples.length,
  };
}

export function buildTrendGeometry(
  samples: readonly QuotaSample[],
  start: number,
  end: number,
  metric: "remaining" | "used",
) {
  const points: TrendPoint[] = [];
  const resetXs: number[] = [];
  const segments: { line: string; area: string }[] = [];
  let segLine = "";
  let segStartX = 0;
  let segLastX = 0;

  const span = Math.max(1, end - start);
  let prev: { time: number; used: number; resetsAt: string | null; x: number; y: number } | undefined;

  const flushSeg = () => {
    if (segLine) {
      segments.push({
        line: segLine,
        area: `${segLine}L${segLastX.toFixed(1)},${PLOT_HEIGHT}L${segStartX.toFixed(1)},${PLOT_HEIGHT}Z`,
      });
      segLine = "";
    }
  };

  for (const sample of samples) {
    const time = Date.parse(sample.sampledAt);
    if (!Number.isFinite(time) || time < start || time > end) continue;
    const used = clampPct(sample.usedPercent);
    const remaining = 100 - used;
    const x = ((time - start) / span) * PLOT_WIDTH;
    const valuePct = metric === "remaining" ? remaining : used;
    const y = ((100 - valuePct) / 100) * PLOT_HEIGHT;

    const isReset = Boolean(
      prev &&
        !isSameQuotaResetWindow(
          { usedPercent: prev.used, resetsAt: prev.resetsAt },
          { usedPercent: used, resetsAt: sample.resetsAt },
        ),
    );
    const isChange = !prev || isReset || Math.abs(used - prev.used) >= 0.05;
    const delta = prev ? (isReset ? used : used - prev.used) : null;

    if (isReset) resetXs.push(x);

    const broken = !prev || time - prev.time > Math.max(PLOT_GAP_MS, span / 24) || isReset;
    if (broken || !prev) {
      flushSeg();
      segStartX = x;
      segLastX = x;
      segLine = `M${x.toFixed(1)},${y.toFixed(1)}h0.1`;
    } else if (Math.abs(y - prev.y) > 0.05) {
      segLine += `H${x.toFixed(1)}V${y.toFixed(1)}`;
      segLastX = x;
    } else if (Math.abs(x - prev.x) > 0.05) {
      segLine += `H${x.toFixed(1)}`;
      segLastX = x;
    }

    points.push({
      time,
      used,
      remaining,
      delta,
      resetsAt: sample.resetsAt,
      source: sample.source,
      isReset,
      isChange,
      x,
      y,
    });
    prev = { time, used, resetsAt: sample.resetsAt, x, y };
  }
  flushSeg();

  return { points, resetXs, segments };
}
