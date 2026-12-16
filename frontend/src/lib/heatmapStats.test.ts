import assert from "node:assert/strict";
import test from "node:test";
import { buildHeatGrid, computeHeatSummary, currentStreak, formatLocalDate } from "./heatmapStats.ts";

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
