import assert from "node:assert/strict";
import { it } from "node:test";
import type { Totals } from "../types.ts";
import { nextTableSort, sortInsightRows } from "./tableSort.ts";

function totals(totalTokens: number): Totals {
  return {
    totalTokens, requests: 1, credits: 0, inputOther: 0, output: totalTokens,
    inputCacheRead: 0, inputCacheCreation: 0, costCny: 0, cost: 0,
  };
}

for (const field of ["ttft", "speed"] as const) {
  const key = field === "ttft" ? "avgTtftMs" : "avgSpeed";
  const rows = [200, null, 100, 0, 100, undefined, -1].map((value, i) => ({
    ...totals(i + 1), model: String(i), [key]: value,
  }));

  for (const dir of ["asc", "desc"] as const) {
    it(`should put invalid values last and break ties by descending tokens when sorting ${field} ${dir}`, () => {
      const sorted = sortInsightRows(rows, { field, dir });
      const valid = dir === "asc" ? [5, 3, 1] : [1, 5, 3];
      assert.deepEqual(sorted.map((row) => row.totalTokens), [...valid, 7, 6, 4, 2]);
    });
  }
}

it("should start with lowest latency and reverse when clicking the active header", () => {
  const first = nextTableSort({ field: "tokens", dir: "desc" }, "ttft");
  assert.deepEqual(first, { field: "ttft", dir: "asc" });
  const second = nextTableSort(first, "ttft");
  assert.deepEqual(second, { field: "ttft", dir: "desc" });
  assert.deepEqual(nextTableSort(second, "ttft"), first);
});

it("should start descending when switching from TTFT to another column", () => {
  for (const field of ["speed", "tokens", "name", "cost", "requests", "cache"] as const) {
    assert.deepEqual(nextTableSort({ field: "ttft", dir: "asc" }, field), { field, dir: "desc" });
  }
});

it("should respect display names and preserve input order when sorting tools", () => {
  const rows = [
    { ...totals(1), tool: "a", label: "Z" },
    { ...totals(2), tool: "b", label: "" },
  ];
  const sorted = sortInsightRows(rows, { field: "name", dir: "asc" });
  assert.deepEqual(sorted.map((row) => row.tool), ["b", "a"]);
  assert.deepEqual(rows.map((row) => row.tool), ["a", "b"]);
});
