/** Cursor-specific UI annotations (assumed cache / no request count). */

export function viaToolsOf(row) {
  if (!row) return [];
  if (Array.isArray(row.tools) && row.tools.length) return row.tools;
  if (row.tool) return [row.tool];
  return [];
}

export function involvesCursor(row, toolId) {
  if (toolId === "cursor") return true;
  if (row?.tool === "cursor") return true;
  return viaToolsOf(row).includes("cursor");
}

/** True when cache-hit % is our assumed 90% split, not measured. */
export function showCacheAssumed(row, toolId) {
  return Boolean(row?.cacheAssumed) || involvesCursor(row, toolId);
}

/** Cursor dashboard API has no request count — UI should explain a 0. */
export function showRequestsUnknown(row, toolId) {
  return involvesCursor(row, toolId);
}

/** Session-log TTFT is inferred (show ≈); native timings stay plain. */
const TTFT_APPROX_TOOLS = new Set(["claude-code", "codex", "dsh", "omp"]);

export function isTtftApprox(tool) {
  return TTFT_APPROX_TOOLS.has(tool);
}

export function rowTtftApprox(row) {
  if (!row) return false;
  if (row.ttftApprox === true) return true;
  if (row.ttftApprox === false) return false;
  const tools = viaToolsOf(row);
  if (tools.length) return tools.every((t) => isTtftApprox(t));
  return isTtftApprox(row.tool);
}
