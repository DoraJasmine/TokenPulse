/**
 * DoraMonitor 前端配色单一入口（与 docs/design-colors.md 同步）。
 *
 * - 工具色：与后端 src/tools/base.js TOOL_META.color 一致
 * - 图表色：与工具色相同，未知系列走 MODEL_FALLBACK
 * - Token 类型条：固定对比色，避免 ink 灰阶在浅底上不可见
 */

/** @type {Record<string, string>} */
export const TOOL_COLORS = {
  "kimi-code": "#00A0E9",
  zcode: "#3B82F6",
  codex: "#10A37F",
  "claude-code": "#D97757",
  dsh: "#4D6BFE",
  antigravity: "#1A73E8",
  omp: "#D946EF",
  cursor: "#E8710A",
  "minimax-code": "#E2167F",
  gemini: "#4285F4",
};

/** 图表系列回退（模型名等非工具 id）— Cornflower chart-1..5 派生 + 辅助色 */
export const MODEL_FALLBACK = [
  "#366AE5", // cornflower primary
  "#2753BF",
  "#5D8DF7",
  "#0284C7",
  "#7C3AED",
  "#DB2777",
  "#EA580C",
  "#64748B",
];

export const TOKEN_TYPE_COLORS = {
  input: "#64748B",
  cacheRead: "#366AE5",
  cacheWrite: "#E19B1B",
  output: "#F97316",
};

export function toolColor(id, fallback = "#94a3b8") {
  return TOOL_COLORS[id] || fallback;
}

export function chartColor(key, fallback, index = 0) {
  return TOOL_COLORS[key] || fallback || MODEL_FALLBACK[index % MODEL_FALLBACK.length];
}
