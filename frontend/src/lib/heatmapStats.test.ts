import assert from "node:assert/strict";
import test from "node:test";
import {
  buildHeatGrid,
  computeHeatSummary,
  currentStreak,
  formatLocalDate,
  isHeatHighlighted,
  resolveHeatHighlight,
} from "./heatmapStats.ts";

test("buildHeatGrid aligns Monday-first rows and classifies void/day/future cells", () => {
  // 2026-12-16 is a Wednesday (dow = 2), so Thu..Sun (rows 3..6) in the last week are future cells.
  const today = new Date(2026, 11, 16);
  const grid = buildHeatGrid(
    [
      { date: "2026-12-14", totalTokens: 1000, requests: 2, costCny: 1 },
      { date: "2026-12-15", totalTokens: 5000, requests: 4, costCny: 2 },
      { date: "2026-12-16", totalTokens: 9000, requests: 6, costCny: 3 },
    ],
    90,
    today,
  );

  assert.equal(grid.daysList.length, 90);
  assert.equal(grid.todayDate, "2026-12-16");
  assert.equal(grid.cols, 14);
  assert.equal(grid.cells.length, 14 * 7);

  const dayCells = grid.cells.filter((c) => c.kind === "day");
  const futureCells = grid.cells.filter((c) => c.kind === "future");
  const voidCells = grid.cells.filter((c) => c.kind === "void");

  assert.equal(dayCells.length, 90);
  assert.equal(futureCells.length, 4); // Thu, Fri, Sat, Sun after Wed
  assert.equal(voidCells.length, 14 * 7 - 90 - 4);
  assert.equal(grid.summary.activeDays, 3);
  assert.equal(grid.summary.streakDays, 3);
  assert.equal(grid.summary.avgActiveTokens, 5000);
});

test("buildHeatGrid handles Monday and Sunday boundary weeks without trailing empty columns", () => {
  // 2026-12-14 is Monday (dow = 0): 6 future cells in last column
  const mon = buildHeatGrid([], 90, new Date(2026, 11, 14));
  assert.equal(mon.cells.filter((c) => c.kind === "future").length, 6);
  assert.equal(mon.cells.filter((c) => c.kind === "day").length, 90);

  // 2026-12-20 is Sunday (dow = 6): 0 future cells in last column
  const sun = buildHeatGrid([], 90, new Date(2026, 11, 20));
  assert.equal(sun.cells.filter((c) => c.kind === "future").length, 0);
  assert.equal(sun.cells.filter((c) => c.kind === "day").length, 90);
});

test("buildHeatGrid prevents overlapping month labels across month and year transitions", () => {
  const yearEnd = buildHeatGrid([], 90, new Date(2027, 0, 15));
  assert.ok(yearEnd.monthLabels.length >= 3);
  for (let i = 1; i < yearEnd.monthLabels.length; i++) {
    assert.ok(
      yearEnd.monthLabels[i]!.col - yearEnd.monthLabels[i - 1]!.col >= 2,
      "adjacent month labels should be spaced at least 2 columns apart",
    );
  }
  assert.ok(
    yearEnd.monthLabels.some((m) => m.label === "1月"),
    "January transition label should be present",
  );
});

test("currentStreak and computeHeatSummary handle zero today and broken streaks", () => {
  assert.equal(
    currentStreak([
      { totalTokens: 100 },
      { totalTokens: 200 },
      { totalTokens: 0 },
    ]),
    0,
  );
  assert.equal(
    currentStreak([
      { totalTokens: 100 },
      { totalTokens: 0 },
      { totalTokens: 300 },
      { totalTokens: 400 },
    ]),
    2,
  );
  const emptySummary = computeHeatSummary([{ totalTokens: 0 }, { totalTokens: 0 }]);
  assert.deepEqual(emptySummary, { activeDays: 0, streakDays: 0, avgActiveTokens: 0 });
  assert.equal(formatLocalDate(new Date(2026, 0, 5)), "2026-01-05");
});

// 2026-12-16 19:24 local time
const NOW = new Date(2026, 11, 16, 19, 24);

test("resolveHeatHighlight follows range presets with calendar-day semantics", () => {
  const today = resolveHeatHighlight({ range: "today" }, 90, NOW);
  assert.deepEqual([today.from, today.to, today.dayCount], ["2026-12-16", "2026-12-16", 1]);
  assert.equal(today.subtitle, "近 90 天 · 按日活跃度着色，点击日期筛选");

  const rolling = resolveHeatHighlight({ range: "24h" }, 90, NOW);
  assert.deepEqual([rolling.from, rolling.to, rolling.dayCount], ["2026-12-15", "2026-12-16", 2]);
  assert.equal(rolling.subtitle, "近 90 天 · 按日活跃度着色，点击日期筛选");

  const week = resolveHeatHighlight({ range: "7d" }, 90, NOW);
  assert.deepEqual([week.from, week.to, week.dayCount], ["2026-12-10", "2026-12-16", 7]);
  assert.equal(week.subtitle, "近 90 天 · 当前范围：近 7 天，点击日期筛选");
  assert.ok(isHeatHighlighted("2026-12-10", week));
  assert.ok(!isHeatHighlighted("2026-12-09", week));

  const month = resolveHeatHighlight({ range: "30d" }, 90, NOW);
  assert.deepEqual([month.from, month.dayCount], ["2026-11-17", 30]);

  const all = resolveHeatHighlight({ range: "all" }, 90, NOW);
  assert.equal(all.dayCount, 90);
  assert.equal(all.from, "2026-09-18");
});

test("resolveHeatHighlight prefers the selected day over the range preset", () => {
  const picked = resolveHeatHighlight({ range: "30d", selectedDate: "2026-12-01" }, 90, NOW);
  assert.equal(picked.kind, "selected");
  assert.deepEqual([picked.from, picked.to, picked.dayCount], ["2026-12-01", "2026-12-01", 1]);
  assert.equal(picked.subtitle, "近 90 天 · 已选单日，点击再次取消");
});

test("resolveHeatHighlight maps custom bounds with an exclusive end and clamps to the window", () => {
  const custom = resolveHeatHighlight(
    {
      range: "custom",
      customFrom: new Date(2026, 11, 1).getTime(),
      customTo: new Date(2026, 11, 5).getTime(), // exclusive midnight -> ends on 12-04
    },
    90,
    NOW,
  );
  assert.deepEqual([custom.from, custom.to, custom.dayCount], ["2026-12-01", "2026-12-04", 4]);
  assert.equal(custom.subtitle, "近 90 天 · 当前范围：所选区间，点击日期筛选");

  const live = resolveHeatHighlight(
    { range: "custom", customFrom: new Date(2026, 11, 14, 9).getTime(), liveEnd: true },
    90,
    NOW,
  );
  assert.deepEqual([live.from, live.to], ["2026-12-14", "2026-12-16"]);

  const clipped = resolveHeatHighlight(
    { range: "custom", customFrom: new Date(2026, 0, 1).getTime(), liveEnd: true },
    90,
    NOW,
  );
  assert.equal(clipped.from, "2026-09-18");
  assert.equal(clipped.dayCount, 90);

  const outside = resolveHeatHighlight(
    {
      range: "custom",
      customFrom: new Date(2026, 0, 1).getTime(),
      customTo: new Date(2026, 1, 1).getTime(),
    },
    90,
    NOW,
  );
  assert.equal(outside.from, null);
  assert.equal(outside.dayCount, 0);
  assert.ok(!isHeatHighlighted("2026-12-16", outside));
});

test("buildHeatGrid protects single active day and tied distributions from collapsing to level 4", () => {
  const single = buildHeatGrid(
    [{ date: "2026-12-16", totalTokens: 50_000, requests: 3, costCny: 0.5 }],
    90,
    NOW,
  );
  const singleDay = single.daysList.find((d) => d.date === "2026-12-16");
  assert.equal(singleDay?.level, 2);

  const uniform = buildHeatGrid(
    [
      { date: "2026-12-14", totalTokens: 100_000, requests: 2, costCny: 1 },
      { date: "2026-12-15", totalTokens: 100_000, requests: 2, costCny: 1 },
      { date: "2026-12-16", totalTokens: 100_000, requests: 2, costCny: 1 },
    ],
    90,
    NOW,
  );
  for (const dt of ["2026-12-14", "2026-12-15", "2026-12-16"]) {
    assert.equal(uniform.daysList.find((d) => d.date === dt)?.level, 2);
  }

  const tiedHeavy = buildHeatGrid(
    [
      { date: "2026-12-12", totalTokens: 10_000, requests: 1, costCny: 0.1 },
      { date: "2026-12-13", totalTokens: 10_000, requests: 1, costCny: 0.1 },
      { date: "2026-12-14", totalTokens: 10_000, requests: 1, costCny: 0.1 },
      { date: "2026-12-15", totalTokens: 10_000, requests: 1, costCny: 0.1 },
      { date: "2026-12-16", totalTokens: 500_000, requests: 10, costCny: 5 },
    ],
    90,
    NOW,
  );
  assert.equal(tiedHeavy.daysList.find((d) => d.date === "2026-12-12")?.level, 2);
  assert.equal(tiedHeavy.daysList.find((d) => d.date === "2026-12-16")?.level, 4);
});
