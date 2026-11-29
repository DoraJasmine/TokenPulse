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

/** Minimum output tokens to display per-request tok/s (matches CC Switch noise floor). */
export const MIN_SPEED_OUTPUT_TOKENS = 200;

/** Session-log TTFT is inferred (show ≈); native timings show =. */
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

export function rowSpeedApprox(row) {
  return row?.speedApprox !== false;
}

/** Per-request speed + approx flag; uses durationMs or total latencyMs (never latency - ttft),
 *  and hides sub-200-token rows whose timing overhead dominates generation speed. */
export function requestSpeedInfo(r) {
  if (!r || r.output == null || r.output < MIN_SPEED_OUTPUT_TOKENS) {
    return { speed: null, approx: true };
  }
  const durMs = r.durationMs ?? r.latencyMs;
  if (durMs == null || durMs <= 0) return { speed: null, approx: true };
  return { speed: r.output / (durMs / 1000), approx: rowSpeedApprox(r) };
}
