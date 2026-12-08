import { normalizeRange } from "@/lib/time-range";

/**
 * 把顶栏筛选（时间 / 工具 / 设备 / 工作区 / 模型）映射到 URL 查询串：
 * 刷新或分享链接即可复现同一视图。localStorage 仍是跨会话的默认值来源，
 * URL 参数只在存在时覆盖它。
 */
const LIST_KEYS = [
  ["tools", "tools"],
  ["devices", "devices"],
  ["ws", "workspaces"],
  ["models", "models"],
];

function isFilterPath(pathname) {
  return pathname === "/" || pathname.startsWith("/usage");
}

function splitList(value) {
  return String(value || "")
    .split(",")
    .map((x) => x.trim())
    .filter((x) => x && x !== "all");
}

function epoch(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/** 读取 URL 里的筛选；没有任何筛选参数时返回 null（保留 localStorage 的值）。 */
export function readFilterParams(search) {
  if (typeof window === "undefined") return null;
  const qs = new URLSearchParams(search ?? window.location.search);
  const partial = {};
  let found = false;

  const range = qs.get("range");
  if (range != null) {
    const normalized = normalizeRange(range, null);
    if (normalized) {
      partial.range = normalized;
      found = true;
    }
  }
  const from = epoch(qs.get("from"));
  if (from != null) {
    partial.customFrom = from;
    found = true;
  }
  const to = epoch(qs.get("to"));
  if (to != null) {
    partial.customTo = to;
    found = true;
  }
  if (qs.get("live") === "1") {
    partial.customLiveEnd = true;
    found = true;
  } else if (to != null) {
    // 写了固定终点就等于关闭「跟随当前」，否则会沿用 localStorage 里的旧开关。
    partial.customLiveEnd = false;
  }
  for (const [param, key] of LIST_KEYS) {
    if (!qs.has(param)) continue;
    partial[key] = splitList(qs.get(param));
    found = true;
  }
  return found ? partial : null;
}

/** 把当前筛选写回 URL（replaceState，不产生历史记录）；非筛选页不动 URL。 */
export function syncFilterParamsToUrl(prefs) {
  if (typeof window === "undefined") return;
  const { pathname, search, hash } = window.location;
  if (!isFilterPath(pathname)) return;
  const qs = new URLSearchParams(search);
  const setOrDelete = (key, value) => {
    if (value == null || value === "") qs.delete(key);
    else qs.set(key, value);
  };

  setOrDelete("range", prefs.range || "");
  const custom = prefs.range === "custom";
  setOrDelete("from", custom ? String(prefs.customFrom ?? "") : "");
  setOrDelete("to", custom && !prefs.customLiveEnd ? String(prefs.customTo ?? "") : "");
  setOrDelete("live", custom && prefs.customLiveEnd ? "1" : "");
  for (const [param, key] of LIST_KEYS) {
    const list = prefs[key] || [];
    setOrDelete(param, list.length ? list.join(",") : "");
  }

  const nextSearch = qs.toString();
  const next = `${pathname}${nextSearch ? `?${nextSearch}` : ""}${hash || ""}`;
  if (next === `${pathname}${search}${hash || ""}`) return;
  window.history.replaceState({}, "", next);
}
