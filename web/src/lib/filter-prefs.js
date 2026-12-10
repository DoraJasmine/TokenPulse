import { normalizeRange } from "@/lib/time-range";

export const FILTER_PREFS_KEY = "doramonitor_filters_v1";
export const FILTER_PREFS_EVENT = "doramonitor:filters";

/** Bump when a one-shot prefs reset is required. */
const PREFS_VERSION = 2;

const DEFAULTS = {
  version: PREFS_VERSION,
  range: "7d",
  tools: [],
  devices: [],
  workspaces: [], // 空 = 全部工作区
  models: [],
  day: null,
  homeMetric: "tokens",
  customFrom: null, // epoch ms，自定义区间起点（含）
  customTo: null, // epoch ms，自定义区间终点（不含）
  customLiveEnd: false, // 终点跟随当前时刻
};

function asEpoch(v) {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
}

function asStringArray(v) {
  if (Array.isArray(v)) {
    return [...new Set(v.map(String).filter((x) => x && x !== "all"))];
  }
  if (typeof v === "string" && v && v !== "all") return [v];
  return [];
}

function clearLegacyFilterKeys() {
  try {
    localStorage.removeItem("kcd_ws");
    localStorage.removeItem("kcd_range");
    localStorage.removeItem("aum_tool");
    localStorage.removeItem("aum_device");
    localStorage.removeItem("kcd_usagehome_prefs");
  } catch {
    /* ignore */
  }
}

/** Join for API query params; empty → omit / "all". */
export function toApiList(values) {
  const list = asStringArray(values);
  return list.length ? list.join(",") : "all";
}

export function loadFilterPrefs() {
  let raw = {};
  try {
    raw = JSON.parse(localStorage.getItem(FILTER_PREFS_KEY) || "{}");
  } catch {
    raw = {};
  }

  // One-shot migrate from legacy keys (only when prefs file absent).
  let home = {};
  try {
    home = JSON.parse(localStorage.getItem("kcd_usagehome_prefs") || "{}");
  } catch {
    home = {};
  }
  const legacyTool = localStorage.getItem("aum_tool");
  const legacyDevice = localStorage.getItem("aum_device");
  const legacyRange = localStorage.getItem("kcd_range");
  // 刻意不再迁移 kcd_ws：默认必须是「全部工作区」；旧键曾把 compare 写死成默认。

  const rawVersion = Number(raw.version) || 0;
  const tools = Array.isArray(raw.tools)
    ? raw.tools
    : rawVersion
      ? []
      : home.tool || legacyTool;
  const devices = Array.isArray(raw.devices)
    ? raw.devices
    : rawVersion
      ? []
      : home.device || legacyDevice;
  const models = Array.isArray(raw.models) ? raw.models : [];

  // v2：强制工作区回到「全部」（修复 v1 把 legacy/误选 compare 持久化的问题）
  const workspaces = rawVersion >= PREFS_VERSION && Array.isArray(raw.workspaces)
    ? raw.workspaces
    : [];

  const merged = {
    ...DEFAULTS,
    ...raw,
    range: normalizeRange(raw.range || home.range || legacyRange || DEFAULTS.range, DEFAULTS.range),
    tools: asStringArray(tools),
    devices: asStringArray(devices),
    workspaces: asStringArray(workspaces),
    models: asStringArray(models),
    day: typeof raw.day === "string" ? raw.day : null,
    customFrom: asEpoch(raw.customFrom),
    customTo: asEpoch(raw.customTo),
    customLiveEnd: Boolean(raw.customLiveEnd),
    homeMetric: ["cost", "tokens", "limits"].includes(raw.homeMetric || home.metric)
      ? raw.homeMetric || home.metric
      : DEFAULTS.homeMetric,
    version: PREFS_VERSION,
  };
  if (merged.range === "custom" && merged.customFrom == null) merged.range = DEFAULTS.range;

  if (rawVersion < PREFS_VERSION) {
    try {
      localStorage.setItem(FILTER_PREFS_KEY, JSON.stringify(merged));
      clearLegacyFilterKeys();
    } catch {
      /* ignore */
    }
  } else {
    clearLegacyFilterKeys();
  }
  return merged;
}

/**
 * Pure merge: apply `partial` over `base` and normalise, WITHOUT touching
 * localStorage or dispatching the change event. Callers that only need the
 * resulting value (e.g. deriving initial state from URL params during render)
 * must use this instead of patchFilterPrefs().
 */
export function mergeFilterPrefs(partial, base = loadFilterPrefs()) {
  const next = { ...base, ...partial, version: PREFS_VERSION };
  if (partial.range != null) next.range = normalizeRange(partial.range, next.range);
  if (partial.tools != null) next.tools = asStringArray(partial.tools);
  if (partial.devices != null) next.devices = asStringArray(partial.devices);
  if (partial.workspaces != null) next.workspaces = asStringArray(partial.workspaces);
  if (partial.models != null) next.models = asStringArray(partial.models);
  if (partial.homeMetric != null) {
    next.homeMetric = ["cost", "tokens", "limits"].includes(partial.homeMetric)
      ? partial.homeMetric
      : DEFAULTS.homeMetric;
  }
  if (partial.day !== undefined) {
    next.day = typeof partial.day === "string" ? partial.day : null;
  }
  if (partial.customFrom !== undefined) next.customFrom = asEpoch(partial.customFrom);
  if (partial.customTo !== undefined) next.customTo = asEpoch(partial.customTo);
  if (partial.customLiveEnd !== undefined) next.customLiveEnd = Boolean(partial.customLiveEnd);
  // 没有有效起点的 custom 不成立：回落到 7d，避免出现「自定义」但无区间的状态。
  if (next.range === "custom" && next.customFrom == null) next.range = DEFAULTS.range;
  return next;
}

export function patchFilterPrefs(partial) {
  const next = mergeFilterPrefs(partial);
  try {
    localStorage.setItem(FILTER_PREFS_KEY, JSON.stringify(next));
  } catch {
    /* ignore */
  }
  try {
    window.dispatchEvent(new CustomEvent(FILTER_PREFS_EVENT, { detail: next }));
  } catch {
    /* ignore */
  }
  return next;
}

/** Subscribe to same-tab + cross-tab filter changes. */
export function subscribeFilterPrefs(onChange) {
  const onCustom = () => onChange(loadFilterPrefs());
  const onStorage = (e) => {
    if (e.key === FILTER_PREFS_KEY) onChange(loadFilterPrefs());
  };
  window.addEventListener(FILTER_PREFS_EVENT, onCustom);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(FILTER_PREFS_EVENT, onCustom);
    window.removeEventListener("storage", onStorage);
  };
}
