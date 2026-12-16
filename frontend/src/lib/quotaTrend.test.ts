import assert from "node:assert/strict";
import test from "node:test";
import { buildTrendGeometry, deriveChangeEvents, summarizeQuotaSamples } from "./quotaTrend.ts";
import type { QuotaSample } from "./quota.ts";

function sample(iso: string, usedPercent: number, resetsAt: string | null = "2026-12-16T18:00:00Z"): QuotaSample {
  return {
    sampledAt: iso,
    usedPercent,
    resetsAt,
    source: "auto",
  };
}

test("deriveChangeEvents and summarizeQuotaSamples track resets and cumulative consumption above 100%", () => {
  const rows: QuotaSample[] = [
    sample("2026-12-16T10:00:00Z", 40, "2026-12-16T12:00:00Z"),
    sample("2026-12-16T10:05:00Z", 40, "2026-12-16T12:00:00Z"),
    sample("2026-12-16T10:10:00Z", 85, "2026-12-16T12:00:00Z"),
    // Reset to a new window with 30% already used
    sample("2026-12-16T12:02:00Z", 30, "2026-12-16T17:00:00Z"),
    sample("2026-12-16T12:08:00Z", 90, "2026-12-16T17:00:00Z"),
  ];

  const events = deriveChangeEvents(rows);
  assert.equal(events.length, 4);
  assert.equal(events[2]!.isReset, true);
  assert.equal(events[2]!.delta, 30);

  const summary = summarizeQuotaSamples(rows, events);
  assert.ok(summary);
  assert.equal(summary.latestRemaining, 10);
  assert.equal(summary.latestUsed, 90);
  // 45 from pre-reset (85 - 40) + 90 post-reset = 135%
  assert.equal(summary.totalConsumed, 135);
  assert.equal(summary.resets, 1);
  assert.equal(summary.changes, 3);
  assert.equal(summary.sampleCount, 5);
});

test("buildTrendGeometry splits segments on reset and sampling gaps", () => {
  const rows: QuotaSample[] = [
    sample("2026-12-16T10:00:00Z", 10, "2026-12-16T15:00:00Z"),
    sample("2026-12-16T10:02:00Z", 25, "2026-12-16T15:00:00Z"),
    // Large gap > 15m -> breaks polyline segment
    sample("2026-12-16T10:40:00Z", 30, "2026-12-16T15:00:00Z"),
    // Window reset -> breaks polyline segment and records resetXs
    sample("2026-12-16T10:42:00Z", 5, "2026-12-16T20:00:00Z"),
  ];
  const start = Date.parse("2026-12-16T09:50:00Z");
  const end = Date.parse("2026-12-16T10:50:00Z");
  const geo = buildTrendGeometry(rows, start, end, "remaining");

  assert.equal(geo.points.length, 4);
  assert.equal(geo.resetXs.length, 1);
  assert.equal(geo.segments.length, 3);
  assert.equal(geo.points[0]!.remaining, 90);
  assert.equal(geo.points[3]!.isReset, true);
});
