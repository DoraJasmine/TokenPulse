import assert from "node:assert/strict";
import test from "node:test";
import {
  buildKpiSparklines,
  computeCardPaceMetrics,
  computeComparison,
  isWeekendYmd,
  topRoundedBarPath,
} from "./visualStats.ts";
import type { DailyRow, Totals, TrendBundle } from "../types.ts";

function makeDay(date: string, tokens: number, requests = 2, costCny = 1): DailyRow {
  return {
    date,
    requests,
    totalTokens: tokens,
    credits: 0,
    inputOther: Math.round(tokens * 0.2),
    output: Math.round(tokens * 0.2),
    inputCacheRead: Math.round(tokens * 0.6),
    inputCacheCreation: 0,
    costCny,
    cost: costCny,
    cacheSavedCny: costCny * 0.5,
  };
}

const ZERO_TOTALS: Totals = {
  requests: 0,
  totalTokens: 0,
  credits: 0,
  inputOther: 0,
  output: 0,
  inputCacheRead: 0,
  inputCacheCreation: 0,
  costCny: 0,
  cost: 0,
  cacheSavedCny: 0,
};

test("topRoundedBarPath handles positive and zero dimensions cleanly", () => {
  assert.equal(topRoundedBarPath(0, 0, 10, 0, 3), "");
  assert.equal(topRoundedBarPath(0, 0, 0, 10, 3), "");
  const d = topRoundedBarPath(4, 10, 8, 20, 3);
  assert.ok(d.startsWith("M 4.00 30.00"));
  assert.ok(d.includes("A 3.00 3.00 0 0 1"));
  assert.ok(d.endsWith("Z"));
});

test("isWeekendYmd distinguishes Saturday/Sunday without UTC drift", () => {
  assert.equal(isWeekendYmd("2026-12-12"), true); // Saturday
  assert.equal(isWeekendYmd("2026-12-13"), true); // Sunday
  assert.equal(isWeekendYmd("2026-12-14"), false); // Monday
});

test("buildKpiSparklines prefers 7-day rolling rows for today preset", () => {
  const now = new Date(2026, 11, 15, 10, 0, 0);
  const recentDaily = [
    makeDay("2026-12-09", 100),
    makeDay("2026-12-10", 0, 0, 0),
    makeDay("2026-12-11", 300),
    makeDay("2026-12-12", 400),
    makeDay("2026-12-13", 500),
    makeDay("2026-12-14", 600),
    makeDay("2026-12-15", 250),
  ];
  const res = buildKpiSparklines({
    range: "today",
    daily: [makeDay("2026-12-15", 250)],
    recentDaily,
    now,
  });
  assert.equal(res.caption, "7 天");
  assert.equal(res.labels.length, 7);
  assert.equal(res.labels[6], "今天");
  assert.deepEqual(res.tokens, [100, 0, 300, 400, 500, 600, 250]);
});

test("buildKpiSparklines rolls up >28 day spans cleanly into weekly bars", () => {
  const now = new Date(2026, 11, 15, 10, 0, 0);
  const daily = Array.from({ length: 45 }, (_, i) => {
    const dt = new Date(2026, 10, 1 + i);
    const key = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
    return makeDay(key, 500);
  });
  const res = buildKpiSparklines({
    range: "all",
    daily,
    now,
  });
  assert.ok(res.tokens.length <= 15);
  assert.ok(res.caption.endsWith("周"));
});

test("computeComparison reflects sameTime vs period changes", () => {
  const sameTime = computeComparison({
    current: 180,
    previous: 1000,
    range: "today",
    compareMode: "sameTime",
    compareUntil: "10:15",
  });
  assert.deepEqual(sameTime, {
    prefix: "比昨天同一时间",
    deltaText: "-82%",
    detail: "昨天 00:00 ~ 10:15",
    direction: "down",
  });

  const weekEmpty = computeComparison({
    current: 500,
    previous: 0,
    range: "7d",
  });
  assert.equal(weekEmpty?.direction, "empty");
  assert.equal(weekEmpty?.deltaText, null);
});

test("computeCardPaceMetrics computes active hours from trend for today", () => {
  const values = new Array<number>(24).fill(0);
  values[8] = 1000;
  values[9] = 2000;
  const trend: TrendBundle = {
    granularity: "1h",
    bucketMs: 3_600_000,
    labels: Array.from({ length: 24 }, (_, h) => `${String(h).padStart(2, "0")}:00`),
    begunHours: 11,
    byTool: [{ key: "codex", label: "Codex", values, valuesCost: new Array<number>(24).fill(0) }],
    byModel: [],
  };
  const pace = computeCardPaceMetrics({
    range: "today",
    totals: { ...ZERO_TOTALS, totalTokens: 3000, requests: 6, costCny: 0.6 },
    daily: [],
    trend,
  });
  assert.equal(pace.unitLabel, "每小时");
  assert.equal(pace.activeCount, 2);
  assert.equal(pace.totalCount, 11);
  assert.equal(pace.tokensPerActive, 1500);
  assert.equal(pace.requestsPerActive, 3);
  assert.equal(pace.tokensPerRequest, 500);
});
