import assert from "node:assert/strict";
import test from "node:test";
import {
  buildKpiSparklines,
  collectResetsAhead,
  computeCardPaceMetrics,
  computeComparison,
  computeTrendFooterStats,
  computeWeekendSpans,
  formatCompactCountdown,
  isWeekendYmd,
  rankUsageRows,
  topRoundedBarPath,
} from "./visualStats.ts";
import type { ProviderQuota } from "./quota.ts";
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
  assert.equal(res.caption, "");
  assert.equal(res.labels.length, 7);
  assert.equal(res.labels[6], "今天");
  assert.deepEqual(res.tokens, [100, 0, 300, 400, 500, 600, 250]);
});

test("buildKpiSparklines should hide the caption when 24h spans two dates", () => {
  const daily = [makeDay("2026-12-14", 100), makeDay("2026-12-15", 250)];
  const res = buildKpiSparklines({ range: "24h", daily, now: new Date(2026, 11, 15, 10) });
  assert.equal(res.caption, "");
  assert.deepEqual(res.tokens, [100, 250]);
});

test("buildKpiSparklines should count calendar days when a multi-day preset is selected", () => {
  const now = new Date(2026, 11, 15, 10);
  const daily = [makeDay("2026-12-15", 250)];
  for (const [range, days] of [["7d", 7], ["14d", 14], ["30d", 30]] as const) {
    const res = buildKpiSparklines({ range, daily, now });
    assert.equal(res.caption, `${days} 天`);
    assert.equal(res.labels.length, days);
  }
});

test("buildKpiSparklines should omit captions when there is no data", () => {
  for (const range of ["7d", "14d", "30d", "custom", "all"] as const) {
    assert.equal(buildKpiSparklines({ range, daily: [] }).caption, "", range);
  }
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
  assert.equal(res.tokens.length, 7);
  assert.equal(res.caption, "7 周");
});

test("buildKpiSparklines should count months when a custom range exceeds 28 weeks", () => {
  const daily = Array.from({ length: 197 }, (_, i) =>
    makeDay(new Date(Date.UTC(2026, 0, i + 1)).toISOString().slice(0, 10), 500),
  );
  const res = buildKpiSparklines({ range: "custom", daily });
  assert.equal(res.caption, "7 个月");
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
    prefix: "较昨日此刻",
    deltaText: "-82.0%",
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

test("should retain decimal changes when the same-time comparison exceeds 10%", () => {
  assert.equal(computeComparison({
    current: 358, previous: 1000, range: "today", compareMode: "sameTime",
  })?.deltaText, "-64.2%");
});

test("should rank and calculate shares in the chosen unit when switching metrics", () => {
  const a = { totalTokens: 300, costCny: 0.1 };
  const b = { totalTokens: 100, costCny: 0.4 };
  const total = { totalTokens: 400, costCny: 0.5 };
  assert.deepEqual(rankUsageRows([a, b], total, "cost"), [
    { row: b, share: 0.8, relativeToPeak: 1 },
    { row: a, share: 0.2, relativeToPeak: 0.25 },
  ]);
  assert.deepEqual(rankUsageRows([a, b], total, "tokens"), [
    { row: a, share: 0.75, relativeToPeak: 1 },
    { row: b, share: 0.25, relativeToPeak: 1 / 3 },
  ]);
});

test("should show zero shares when prices are unavailable", () => {
  const free = { totalTokens: 100, costCny: 0 };
  assert.deepEqual(rankUsageRows([free], free, "cost"), [
    { row: free, share: 0, relativeToPeak: 0 },
  ]);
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

test("computeWeekendSpans and computeTrendFooterStats compute weekend bands and hour stats", () => {
  const rawDates = ["2026-12-11", "2026-12-12", "2026-12-13", "2026-12-14"];
  assert.deepEqual(computeWeekendSpans(rawDates), [{ fromIdx: 1, toIdx: 2 }]);
  const dailyStats = computeTrendFooterStats({
    columnTotals: [100, 300, 50, 400],
    labels: ["12-11", "12-12", "12-13", "12-14"],
    rawDates,
    granularity: "1d",
    todayStr: "2026-12-15",
  });
  assert.equal(dailyStats.peakLabel, "12月14日");
  assert.equal(dailyStats.peakValue, 400);
  assert.equal(dailyStats.hasWeekends, true);
  assert.equal(dailyStats.dailyAverageLine, 212.5);

  const hourlyTotals = new Array<number>(24).fill(0);
  hourlyTotals[9] = 800;
  hourlyTotals[10] = 1600;
  const baseline = new Array<number>(24).fill(400);
  const hourStats = computeTrendFooterStats({
    columnTotals: hourlyTotals,
    labels: Array.from({ length: 24 }, (_, h) => `${String(h).padStart(2, "0")}:00`),
    granularity: "1h",
    begunHours: 12,
    hourBaseline: baseline,
  });
  assert.equal(hourStats.peakLabel, "10时");
  assert.equal(hourStats.activeBuckets, 2);
  assert.equal(hourStats.totalBuckets, 12);
  assert.equal(hourStats.aboveBaselineCount, 2);
});

test("collectResetsAhead filters 7d window, sorts ascending, caps at 5, and flags ambiguous hosts", () => {
  const now = Date.UTC(2026, 11, 15, 10, 0, 0);
  const iso = (deltaMs: number) => new Date(now + deltaMs).toISOString();
  const mk = (
    tool: string,
    label: string,
    device: string,
    accountKey: string,
    windows: ProviderQuota["windows"],
  ): { provider: ProviderQuota; sharedDevices: string[] } => ({
    provider: {
      provider: tool,
      tool,
      label,
      available: true,
      reason: null,
      source: "oauth",
      planType: null,
      creditsBalance: null,
      accountKey,
      fetchedAt: iso(-60_000),
      windows,
      device,
      deviceLabel: device,
    },
    sharedDevices: [],
  });

  const entries = [
    mk("codex", "Codex", "local", "acc-1", [
      { kind: "session", label: "5-hour", usedPercent: 84, resetsAt: iso(60_000) },
      { kind: "weekly", label: "Weekly", usedPercent: 21, resetsAt: iso(4 * 86_400_000) },
    ]),
    mk("kimi-code", "Kimi Code", "desktop-a", "k1", [
      { kind: "session", label: "5-hour", usedPercent: 100, resetsAt: iso(4 * 3_600_000) },
    ]),
    mk("kimi-code", "Kimi Code", "desktop-b", "k2", [
      { kind: "session", label: "5-hour", usedPercent: 50, resetsAt: iso(8 * 86_400_000) }, // > 7d, filtered out
    ]),
    mk("antigravity", "Antigravity", "local", "ag1", [
      { kind: "session", label: "5-hour", usedPercent: 87, resetsAt: iso(2 * 3_600_000) },
      { kind: "weekly", label: "Weekly", usedPercent: 43, resetsAt: iso(3 * 86_400_000) },
      { kind: "expired", label: "Old", usedPercent: 99, resetsAt: iso(-5_000) }, // expired
      { kind: "later", label: "Six", usedPercent: 70, resetsAt: iso(6 * 86_400_000) }, // clipped by top 5
    ]),
  ];

  const items = collectResetsAhead(entries, now, 5);
  assert.equal(items.length, 5);
  assert.equal(items[0]?.tool, "codex");
  assert.equal(items[0]?.level, "warn");
  assert.equal(formatCompactCountdown(items[0]!.resetAtMs, now), "1 分钟");
  assert.equal(items[2]?.tool, "kimi-code");
  assert.equal(items[2]?.level, "bad");
  assert.equal(items[2]?.showDevice, false); // only 1 qualifying kimi 5h window within 7d
  assert.equal(formatCompactCountdown(items[4]!.resetAtMs, now), "4 天");
});
