"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { aggregate, recentFromRecords, dayKey } = require("../src/aggregate");

function rec(partial) {
  return {
    time: Date.now(),
    model: "m",
    modelDisplay: "m",
    modelResolved: "m",
    inputOther: 100,
    output: 50,
    inputCacheRead: 200,
    inputCacheCreation: 0,
    costCny: 0.01,
    costEstimated: false,
    priceId: "kimi-k2.6",
    ...partial,
  };
}

describe("aggregate", () => {
  it("sums tokens and hit rate", () => {
    const now = Date.parse("2026-07-26T12:00:00Z");
    const records = [
      rec({
        time: now - 1000,
        inputOther: 100,
        inputCacheRead: 300,
        inputCacheCreation: 0,
        output: 10,
      }),
      rec({
        time: now - 2000,
        inputOther: 100,
        inputCacheRead: 100,
        inputCacheCreation: 0,
        output: 10,
      }),
    ];
    const s = aggregate(records, "all", now);
    assert.equal(s.totals.requests, 2);
    assert.equal(s.totals.inputOther, 200);
    assert.equal(s.totals.inputCacheRead, 400);
    // hit = 400 / (200+400+0) = 2/3
    assert.ok(Math.abs(s.totals.cacheHitRate - 400 / 600) < 1e-9);
  });

  it("filters today", () => {
    const now = Date.parse("2026-07-26T15:00:00+08:00");
    const records = [
      rec({ time: now - 60_000 }),
      rec({ time: now - 3 * 24 * 3600_000 }),
    ];
    const s = aggregate(records, "today", now);
    assert.equal(s.totals.requests, 1);
  });

  it("7d uses local calendar days (not rolling 7×24h)", () => {
    const now = new Date(2026, 10, 27, 0, 15, 0).getTime();
    const dayOut = new Date(2026, 10, 20, 12, 0, 0).getTime();
    const dayIn = new Date(2026, 10, 21, 12, 0, 0).getTime();
    const s = aggregate(
      [rec({ time: dayIn, model: "in" }), rec({ time: dayOut, model: "out" })],
      "7d",
      now
    );
    assert.equal(s.totals.requests, 1);
    assert.equal(s.models[0].model, "in");
  });

  it("24h is a rolling window", () => {
    const now = Date.parse("2026-07-26T15:00:00+08:00");
    const s = aggregate(
      [
        rec({ time: now - 2 * 3600_000, model: "near" }),
        rec({ time: now - 30 * 3600_000, model: "far" }),
      ],
      "24h",
      now
    );
    assert.equal(s.totals.requests, 1);
    assert.equal(s.models[0].model, "near");
  });

  it("dayKey formats local date", () => {
    const k = dayKey(Date.parse("2026-07-26T01:00:00Z"));
    assert.match(k, /^\d{4}-\d{2}-\d{2}$/);
  });

  it("builds continuous dailyByModel series", () => {
    const day1 = Date.parse("2026-07-20T12:00:00+08:00");
    const day2 = Date.parse("2026-07-22T12:00:00+08:00");
    const records = [
      rec({
        time: day1,
        model: "a/model-1",
        modelDisplay: "a/model-1",
        modelResolved: "a/model-1",
        inputOther: 1000,
        output: 0,
        inputCacheRead: 0,
      }),
      rec({
        time: day2,
        model: "b/model-2",
        modelDisplay: "b/model-2",
        modelResolved: "b/model-2",
        inputOther: 500,
        output: 0,
        inputCacheRead: 0,
      }),
      rec({
        time: day2,
        model: "a/model-1",
        modelDisplay: "a/model-1",
        modelResolved: "a/model-1",
        inputOther: 200,
        output: 0,
        inputCacheRead: 0,
      }),
    ];
    const s = aggregate(records, "all", day2);
    assert.ok(s.dailyByModel);
    assert.deepEqual(s.dailyByModel.dates, [
      "2026-07-20",
      "2026-07-21",
      "2026-07-22",
    ]);
    // gap day filled with zero total
    assert.equal(s.dailyByModel.totals[1].totalTokens, 0);
    const keys = s.dailyByModel.series.map((x) => x.key);
    assert.ok(keys.includes("a/model-1"));
    assert.ok(keys.includes("b/model-2"));
  });

  it("merges the same pricing identity across tools into one row with tools[]", () => {
    const now = Date.parse("2026-07-26T12:00:00Z");
    const s = aggregate([
      rec({ time: now, tool: "kimi-code", model: "deepseek-flash", modelResolved: "deepseek-flash" }),
      rec({ time: now, tool: "codex", model: "deepseek-flash", modelResolved: "deepseek-flash" }),
    ], "all", now);
    assert.equal(s.models.length, 1);
    assert.equal(s.models[0].requests, 2);
    assert.deepEqual([...s.models[0].tools].sort(), ["codex", "kimi-code"]);
    assert.ok(["codex", "kimi-code"].includes(s.models[0].tool));
  });

  it("uses the preserved request count in a synced daily record", () => {
    const now = Date.parse("2026-07-26T12:00:00Z");
    const s = aggregate([rec({ time: now, requests: 37 })], "all", now);
    assert.equal(s.totals.requests, 37);
    assert.equal(s.models[0].requests, 37);
  });

  it("recentFromRecords calendar mode aligns 7d cutoff with calendarStartDay", () => {
    const now = new Date(2026, 10, 27, 0, 15, 0).getTime();
    // 2026-11-20 12:00 is within rolling 7*24h, but outside the 7 calendar days [11-21..11-27].
    const dayOut = new Date(2026, 10, 20, 12, 0, 0).getTime();
    const dayIn = new Date(2026, 10, 21, 12, 0, 0).getTime();
    const records = [rec({ time: dayIn, model: "in" }), rec({ time: dayOut, model: "out" })];
    const cal = recentFromRecords(records, "7d", now, "all", 500, { calendar: true });
    assert.equal(cal.recent.length, 1);
    assert.equal(cal.recent[0].model, "in");
  });

  it("reprices an assumed-cache model at the caller's fxRate", () => {
    // Regression: the reprice used `skipSettings`, so it billed at the default
    // 6.67 rate no matter what the caller passed.
    const now = Date.parse("2026-10-20T02:00:00Z");
    const big = rec({ time: now, model: "gpt-6-sol", modelResolved: "gpt-6-sol", inputOther: 3_000_000, inputCacheRead: 0, output: 0, costCny: 43.2 });
    const atDefault = aggregate([big], "all", now, "all", { fxRate: 6.67, customPrices: [] });
    const at72 = aggregate([big], "all", now, "all", { fxRate: 7.2, customPrices: [] });
    assert.equal(atDefault.models[0].cacheAssumed, true);
    assert.ok(Math.abs(at72.totals.costCny - 16.416) < 1e-6, `got ${at72.totals.costCny}`);
    assert.ok(at72.totals.costCny > atDefault.totals.costCny, "a higher fxRate must cost more");
  });

  it("never bills credits rows in yuan after assuming a cache split", () => {
    const now = Date.parse("2026-10-20T02:00:00Z");
    const credit = rec({ time: now, model: "gpt-6-sol", modelResolved: "gpt-6-sol", inputOther: 3_000_000, inputCacheRead: 0, output: 0, costCny: 0, credits: 500 });
    const s = aggregate([credit], "all", now, "all", { fxRate: 7.2, customPrices: [] });
    assert.equal(s.totals.costCny, 0);
    assert.equal(s.totals.credits, 500);
    assert.equal(s.models[0].costCny, 0);
    assert.equal(s.models[0].cacheHitRate, 0.9);
  });
});
