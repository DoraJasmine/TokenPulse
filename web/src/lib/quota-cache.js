/** In-memory quota cache so 额度总览 → 工具页切换可秒开。 */
const quotaByKey = new Map();
const accountsByTool = new Map();

function keyOf(tool, accountKey, lite) {
  return `${tool}\0${accountKey || "default"}\0${lite ? "1" : "0"}`;
}

export function getCachedQuota(tool, accountKey, lite = true) {
  return quotaByKey.get(keyOf(tool, accountKey, lite)) || null;
}

export function setCachedQuota(tool, accountKey, lite, quota) {
  if (!quota) return;
  quotaByKey.set(keyOf(tool, accountKey, lite), quota);
  // Full payload also satisfies lite readers for windows.
  if (!lite && quota.available) quotaByKey.set(keyOf(tool, accountKey, true), quota);
}

export function getCachedAccounts(tool) {
  return accountsByTool.has(tool) ? accountsByTool.get(tool) : null;
}

export function setCachedAccounts(tool, accounts) {
  accountsByTool.set(tool, Array.isArray(accounts) ? accounts : []);
}
