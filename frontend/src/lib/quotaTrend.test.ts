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

test("buildTrendGeometry honours windowKind to detect a session reset across a long unlabeled gap", () => {
  const rows: QuotaSample[] = [
    sample("2026-12-16T10:00:00Z", 30, null),
    sample("2026-12-16T15:30:00Z", 32, null),
  ];
  const start = Date.parse("2026-12-16T09:00:00Z");
  const end = Date.parse("2026-12-16T16:00:00Z");

  const withKind = buildTrendGeometry(rows, start, end, "used", "session");
  assert.equal(withKind.points.length, 2);
  assert.equal(withKind.resetXs.length, 1);
  assert.equal(withKind.segments.length, 2);
  assert.equal(withKind.points[1]!.isReset, true);

  const withoutKind = buildTrendGeometry(rows, start, end, "used");
  assert.equal(withoutKind.resetXs.length, 0);
});

test("pre-filters NaN, non-finite, negative usedPercent, and invalid timestamps", () => {
  const rows: QuotaSample[] = [
    sample("not-a-date", 10),
    sample("2026-12-16T10:00:00Z", Number.NaN),
    sample("2026-12-16T10:02:00Z", -5),
    sample("2026-12-16T10:04:00Z", Number.POSITIVE_INFINITY),
    sample("2026-12-16T10:05:00Z", 20),
    sample("2026-12-16T10:10:00Z", 35),
  ];

  const events = deriveChangeEvents(rows);
  assert.equal(events.length, 2);
  assert.equal(events[0]!.usedPercent, 20);
  assert.equal(events[1]!.isReset, false);
  assert.equal(events[1]!.delta, 15);

  const summary = summarizeQuotaSamples(rows, events);
  assert.ok(summary);
  assert.equal(summary.sampleCount, 2);
  assert.equal(summary.resets, 0);
  assert.equal(summary.totalConsumed, 15);

  const start = Date.parse("2026-12-16T09:50:00Z");
  const end = Date.parse("2026-12-16T10:20:00Z");
  const geo = buildTrendGeometry(rows, start, end, "used");
  assert.equal(geo.points.length, 2);
  assert.equal(geo.resetXs.length, 0);
});

test("nets out small reservation jitter while preserving larger confirmed corrections", () => {
  const jitterRows: QuotaSample[] = [
    sample("2026-12-16T10:00:00Z", 20),
    sample("2026-12-16T10:01:00Z", 20.8),
    sample("2026-12-16T10:02:00Z", 20),
  ];
  const jitterEvents = deriveChangeEvents(jitterRows);
  const jitterSummary = summarizeQuotaSamples(jitterRows, jitterEvents);
  assert.ok(jitterSummary);
  assert.equal(jitterSummary.totalConsumed, 0);
  assert.equal(jitterSummary.resets, 0);

  const confirmedDropRows: QuotaSample[] = [
    sample("2026-12-16T10:00:00Z", 20),
    sample("2026-12-16T10:01:00Z", 25),
    sample("2026-12-16T10:02:00Z", 22),
    sample("2026-12-16T10:03:00Z", 23),
  ];
  const confirmedSummary = summarizeQuotaSamples(
    confirmedDropRows,
    deriveChangeEvents(confirmedDropRows),
  );
  assert.ok(confirmedSummary);
  assert.equal(confirmedSummary.totalConsumed, 5);
  assert.equal(confirmedSummary.resets, 0);
});

test("ignores backward resetsAt adjustment without a reset drop", () => {
  const rows: QuotaSample[] = [
    sample("2026-12-28T09:05:39Z", 67.81, "2027-01-01T00:00:00Z"),
    sample("2026-12-29T07:58:46Z", 74.35, "2027-01-01T00:00:00Z"),
    sample("2026-12-29T08:08:46Z", 74.35, "2026-12-31T03:34:42Z"),
    sample("2026-12-29T09:04:46Z", 75.32, "2026-12-31T03:34:42Z"),
  ];
  const events = deriveChangeEvents(rows, "monthly");
  assert.equal(events.some((ev) => ev.isReset), false);

  const summary = summarizeQuotaSamples(rows, events, "monthly");
  assert.ok(summary);
  assert.equal(summary.resets, 0);
  assert.equal(summary.totalConsumed, 7.51);
});

test("detects silent reset to zero from light usage with unchanged resetsAt", () => {
  const rows: QuotaSample[] = [
    sample("2026-12-28T15:57:39Z", 9.49, "2027-01-01T12:19:26Z"),
    sample("2026-12-28T21:27:39Z", 8.56, "2027-01-01T12:19:26Z"),
    sample("2026-12-28T21:35:39Z", 0, "2027-01-01T12:19:26Z"),
    sample("2026-12-29T08:54:46Z", 32.3, "2027-01-01T12:19:26Z"),
  ];
  const events = deriveChangeEvents(rows, "weekly");
  const resetEvent = events.find((ev) => ev.sampledAt === "2026-12-28T21:35:39Z");
  assert.ok(resetEvent);
  assert.equal(resetEvent.isReset, true);

  const summary = summarizeQuotaSamples(rows, events, "weekly");
  assert.ok(summary);
  assert.equal(summary.resets, 1);
  assert.equal(summary.totalConsumed, 32.3);
});

test("detects multi-step out-of-band resets using running segment peak", () => {
  const rows: QuotaSample[] = [
    sample("2026-12-16T10:00:00Z", 30, "2026-12-16T18:00:00Z"),
    sample("2026-12-16T10:05:00Z", 20, "2026-12-16T18:00:00Z"),
    sample("2026-12-16T10:10:00Z", 10, "2026-12-16T18:00:00Z"),
    sample("2026-12-16T10:15:00Z", 0, "2026-12-16T18:00:00Z"),
    sample("2026-12-16T10:20:00Z", 12, "2026-12-16T18:00:00Z"),
  ];
  const events = deriveChangeEvents(rows);
  const resetEvent = events.find((ev) => ev.sampledAt === "2026-12-16T10:15:00Z");
  assert.ok(resetEvent);
  assert.equal(resetEvent.isReset, true);

  const summary = summarizeQuotaSamples(rows, events);
  assert.ok(summary);
  assert.equal(summary.resets, 1);
  assert.equal(summary.totalConsumed, 12);
});

test("splits cycles on exceeded_cycle when resetsAt is missing and gap >= cycleMs", () => {
  const rows: QuotaSample[] = [
    sample("2026-12-16T10:00:00Z", 40, null),
    sample("2026-12-16T10:30:00Z", 60, null),
    // 5h30m gap >= 5h session cycle -> split even though usedPercent stayed 60%
    sample("2026-12-16T16:00:00Z", 60, null),
    sample("2026-12-16T16:20:00Z", 75, null),
  ];

  const sessionEvents = deriveChangeEvents(rows, "session");
  assert.equal(sessionEvents.length, 4);
  assert.equal(sessionEvents[2]!.isReset, true);
  assert.equal(sessionEvents[2]!.delta, 60);

  const sessionSummary = summarizeQuotaSamples(rows, sessionEvents, "session");
  assert.ok(sessionSummary);
  assert.equal(sessionSummary.resets, 1);
  // Pre-reset: 60 - 40 = 20; post-reset: 75 => 95%
  assert.equal(sessionSummary.totalConsumed, 95);

  // Weekly window does NOT split on a 5h30m gap
  const weeklyEvents = deriveChangeEvents(rows, "weekly");
  const weeklySummary = summarizeQuotaSamples(rows, weeklyEvents, "weekly");
  assert.ok(weeklySummary);
  assert.equal(weeklySummary.resets, 0);
  assert.equal(weeklySummary.totalConsumed, 35);
});
