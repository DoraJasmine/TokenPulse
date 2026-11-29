/** In-memory quota cache so 额度总览 → 工具页切换可秒开。 */
const quotaByKey = new Map();
const accountsByTool = new Map();

function keyOf(tool, accountKey, lite, deviceScope = "all", scope = "") {
  // lite windows are account-level; deviceScope & usage scope only isolate capacity caches.
  const scopePart = lite ? "all" : `${deviceScope || "all"}|${scope || ""}`;
  return `${tool}\0${accountKey || "default"}\0${lite ? "1" : "0"}\0${scopePart}`;
}

export function getCachedQuota(tool, accountKey, lite = true, deviceScope = "all", scope = "") {
  return quotaByKey.get(keyOf(tool, accountKey, lite, deviceScope, scope)) || null;
}

export function setCachedQuota(tool, accountKey, lite, quota, deviceScope = "all", scope = "") {
  if (!quota) return;
  quotaByKey.set(keyOf(tool, accountKey, lite, deviceScope, scope), quota);
  // Full payload also satisfies lite readers for windows (including updated error states).
  if (!lite) quotaByKey.set(keyOf(tool, accountKey, true), quota);
}

export function getCachedAccounts(tool) {
  return accountsByTool.has(tool) ? accountsByTool.get(tool) : null;
}

export function setCachedAccounts(tool, accounts) {
  accountsByTool.set(tool, Array.isArray(accounts) ? accounts : []);
}
