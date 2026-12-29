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
  return Math.max(0, Math.min(100, value));
}

interface ValidQuotaSample {
  sample: QuotaSample;
  time: number;
  used: number;
}

function parseValidSamples(samples: readonly QuotaSample[]): ValidQuotaSample[] {
  const valid: ValidQuotaSample[] = [];
  for (const sample of samples) {
    const time = Date.parse(sample.sampledAt);
    if (!Number.isFinite(time) || time <= 0) continue;
    if (!Number.isFinite(sample.usedPercent) || sample.usedPercent < 0) continue;
    valid.push({ sample, time, used: clampPct(sample.usedPercent) });
  }
  return valid;
}

function windowCycleMs(windowKind?: string | null): number | null {
  if (!windowKind) return null;
  const lower = windowKind.toLowerCase();
  if (lower.includes("week") || lower.includes("7d")) {
    return 7 * 24 * 3_600_000;
  }
  if (lower.includes("month") || lower.includes("30d")) {
    return 31 * 24 * 3_600_000;
  }
  if (lower === "session" || lower.includes("5h")) {
    return 5 * 3_600_000;
  }
  return null;
}

function isOutOfBandReset(prevUsed: number, currUsed: number): boolean {
  const drop = prevUsed - currUsed;
  return (
    (drop >= 5 && currUsed <= 0.5) ||
    (drop >= 15 && currUsed <= 1) ||
    (drop >= 30 && currUsed <= 10) ||
    (drop >= 50 && currUsed <= 20)
  );
}

function isCycleReset(
  prev: { used: number; resetsAt: string | null },
  curr: { used: number; resetsAt: string | null },
  prevTime: number,
  currTime: number,
  segPeak: number,
  cycleMs: number | null,
): boolean {
  if (prev.used <= 0.05) return false;
  const gap = Math.max(0, currTime - prevTime);
  const exceededCycle =
    (!prev.resetsAt || !curr.resetsAt) && cycleMs !== null && gap >= cycleMs;
  if (exceededCycle) return true;
  // Check out-of-band resets against running segment peak so multi-step drops (30 -> 20 -> 10 -> 0) break the cycle.
  const cliffReset =
    isOutOfBandReset(segPeak, curr.used) ||
    (!prev.resetsAt && !curr.resetsAt && segPeak - curr.used >= 20 && curr.used <= 10);
  if (cliffReset) return true;
  return !isSameQuotaResetWindow(
    { usedPercent: prev.used, resetsAt: prev.resetsAt },
    { usedPercent: curr.used, resetsAt: curr.resetsAt },
  );
}

export function deriveChangeEvents(
  samples: readonly QuotaSample[],
  windowKind?: string | null,
): ChangeEventRow[] {
  const valid = parseValidSamples(samples);
  const cycleMs = windowCycleMs(windowKind);
  const rows: ChangeEventRow[] = [];
  let prev: ValidQuotaSample | null = null;
  let segPeak = 0;

  for (const curr of valid) {
    const isReset = prev
      ? isCycleReset(
          { used: prev.used, resetsAt: prev.sample.resetsAt },
          { used: curr.used, resetsAt: curr.sample.resetsAt },
          prev.time,
          curr.time,
          segPeak,
          cycleMs,
        )
      : false;
    segPeak = !prev || isReset ? curr.used : Math.max(segPeak, curr.used);
    const changed = !prev || isReset || Math.abs(curr.used - prev.used) >= 0.05;
    if (changed) {
      rows.push({
        sampledAt: curr.sample.sampledAt,
        prevUsed: prev ? prev.used : null,
        usedPercent: curr.used,
        delta: prev ? (isReset ? curr.used : curr.used - prev.used) : null,
        isReset,
        resetsAt: curr.sample.resetsAt,
        source: curr.sample.source,
        device: curr.sample.device,
      });
    }
    prev = curr;
  }
  return rows;
}

export function summarizeQuotaSamples(
  samples: readonly QuotaSample[],
  changeEvents: readonly ChangeEventRow[],
  windowKind?: string | null,
): QuotaSampleSummary | null {
  const valid = parseValidSamples(samples);
  if (valid.length === 0) return null;
  const latestUsed = valid[valid.length - 1]!.used;
  const cycleMs = windowCycleMs(windowKind);
  let totalConsumed = 0;
  let resets = 0;
  let changes = 0;
  let segStart = valid[0]!.used;
  let segEnd = segStart;
  let confirmedUsed = segStart;
  let segPeak = segStart;

  for (let i = 1; i < valid.length; i += 1) {
    const prev = valid[i - 1]!;
    const curr = valid[i]!;
    const isReset = isCycleReset(
      { used: prev.used, resetsAt: prev.sample.resetsAt },
      { used: curr.used, resetsAt: curr.sample.resetsAt },
      prev.time,
      curr.time,
      segPeak,
      cycleMs,
    );
    if (isReset) {
      totalConsumed += Math.max(0, segEnd - segStart);
      resets += 1;
      segStart = 0;
      confirmedUsed = 0;
      segPeak = curr.used;
      segEnd = curr.used;
    } else {
      if (prev.used - curr.used > 1.0) {
        confirmedUsed = Math.max(confirmedUsed, prev.used);
      }
      segPeak = Math.max(segPeak, curr.used);
      segEnd = Math.max(confirmedUsed, curr.used);
    }
  }
  totalConsumed += Math.max(0, segEnd - segStart);
  totalConsumed = Math.round(totalConsumed * 100) / 100;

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
    sampleCount: valid.length,
  };
}

export function buildTrendGeometry(
  samples: readonly QuotaSample[],
  start: number,
  end: number,
  metric: "remaining" | "used",
  windowKind?: string | null,
) {
  const valid = parseValidSamples(samples);
  const cycleMs = windowCycleMs(windowKind);
  const points: TrendPoint[] = [];
  const resetXs: number[] = [];
  const segments: { line: string; area: string }[] = [];
  let segLine = "";
  let segStartX = 0;
  let segLastX = 0;
  let segPeak = 0;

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

  for (const { sample, time, used } of valid) {
    if (time < start || time > end) continue;
    const remaining = 100 - used;
    const x = ((time - start) / span) * PLOT_WIDTH;
    const valuePct = metric === "remaining" ? remaining : used;
    const y = ((100 - valuePct) / 100) * PLOT_HEIGHT;

    const isReset = prev
      ? isCycleReset(
          { used: prev.used, resetsAt: prev.resetsAt },
          { used, resetsAt: sample.resetsAt },
          prev.time,
          time,
          segPeak,
          cycleMs,
        )
      : false;
    segPeak = !prev || isReset ? used : Math.max(segPeak, used);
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
