/** In-memory quota cache so 额度总览 → 工具页切换可秒开。 */
const quotaByKey = new Map();
const accountsByTool = new Map();

function keyOf(tool, accountKey, lite, deviceScope = "all") {
  // lite windows are account-level; deviceScope only isolates capacity caches.
  const scopePart = lite ? "all" : (deviceScope || "all");
  return `${tool}\0${accountKey || "default"}\0${lite ? "1" : "0"}\0${scopePart}`;
}

export function getCachedQuota(tool, accountKey, lite = true, deviceScope = "all") {
  return quotaByKey.get(keyOf(tool, accountKey, lite, deviceScope)) || null;
}

export function setCachedQuota(tool, accountKey, lite, quota, deviceScope = "all") {
  if (!quota) return;
  quotaByKey.set(keyOf(tool, accountKey, lite, deviceScope), quota);
  // Full payload also satisfies lite readers for windows.
  if (!lite && quota.available) quotaByKey.set(keyOf(tool, accountKey, true), quota);
}

export function getCachedAccounts(tool) {
  return accountsByTool.has(tool) ? accountsByTool.get(tool) : null;
}

export function setCachedAccounts(tool, accounts) {
  accountsByTool.set(tool, Array.isArray(accounts) ? accounts : []);
}
