import type { ModelRow, ToolRow } from "../types";
import { computeCacheHitRate } from "./format.ts";

export type SortField = "name" | "requests" | "cost" | "tokens" | "cache" | "ttft" | "speed";
export interface TableSort {
  field: SortField;
  dir: "asc" | "desc";
}

export function nextTableSort(prev: TableSort, field: SortField): TableSort {
  if (prev.field === field) return { field, dir: prev.dir === "desc" ? "asc" : "desc" };
  return { field, dir: field === "ttft" ? "asc" : "desc" };
}

function rowName(row: ToolRow | ModelRow): string {
  return "tool" in row ? row.label || row.tool : row.modelDisplay || row.model;
}

function positiveMetric(value: number | null | undefined): number | null {
  return value != null && Number.isFinite(value) && value > 0 ? value : null;
}

export function sortInsightRows<T extends ToolRow | ModelRow>(
  rows: readonly T[],
  { field, dir }: TableSort,
): T[] {
  const mul = dir === "desc" ? -1 : 1;
  return [...rows].sort((a, b) => {
    if (field === "name") return mul * rowName(a).localeCompare(rowName(b));
    if (field === "requests") return mul * (a.requests - b.requests);
    if (field === "cost") return mul * (a.costCny - b.costCny);
    if (field === "cache") return mul * (computeCacheHitRate(a) - computeCacheHitRate(b));
    if (field === "tokens") return mul * (a.totalTokens - b.totalTokens);

    const key = field === "ttft" ? "avgTtftMs" : "avgSpeed";
    const av = positiveMetric(a[key]);
    const bv = positiveMetric(b[key]);
    if (av === bv) return b.totalTokens - a.totalTokens;
    if (av === null) return 1;
    if (bv === null) return -1;
    return mul * (av - bv);
  });
}
