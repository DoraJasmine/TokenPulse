/**
 * DoraMonitor 前端配色单一入口（与 docs/design-colors.md 同步）。
 *
 * - 工具色：与后端 src/tools/base.js TOOL_META.color 同值（后端色只作兜底）
 * - 图表色：与工具色相同，未知系列走 MODEL_FALLBACK
 * - Token 类型条：固定对比色，避免 ink 灰阶在浅底上不可见
 *
 * 取值一律走 CSS 变量（styles.css 的 :root / :root.light），
 * 这样两套主题可以各自满足 3:1 图形对比度，切换主题不需要重渲染。
 */

/** @type {Record<string, string>} */
export const TOOL_COLORS = {
  "kimi-code": "var(--tool-kimi-code)",
  zcode: "var(--tool-zcode)",
  codex: "var(--tool-codex)",
  "claude-code": "var(--tool-claude-code)",
  dsh: "var(--tool-dsh)",
  antigravity: "var(--tool-antigravity)",
  omp: "var(--tool-omp)",
  cursor: "var(--tool-cursor)",
  gemini: "var(--tool-gemini)",
};

/** 图表系列回退（模型名等非工具 id）— Cornflower chart-1..5 派生 + 辅助色 */
export const MODEL_FALLBACK = [
  "var(--chart-1)", // cornflower primary
  "var(--chart-2)",
  "var(--chart-3)",
  "var(--chart-4)",
  "var(--chart-5)",
  "var(--chart-6)",
  "var(--chart-7)",
  "var(--chart-8)",
];

export const TOKEN_TYPE_COLORS = {
  input: "var(--token-input)",
  cacheRead: "var(--token-cache-read)",
  cacheWrite: "var(--token-cache-write)",
  output: "var(--token-output)",
};

export function toolColor(id, fallback = "var(--tool-fallback)") {
  return TOOL_COLORS[id] || fallback;
}

export function chartColor(key, fallback, index = 0) {
  return TOOL_COLORS[key] || fallback || MODEL_FALLBACK[index % MODEL_FALLBACK.length];
}
