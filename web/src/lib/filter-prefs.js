import { normalizeRange } from "@/lib/time-range";

export const FILTER_PREFS_KEY = "doramonitor_filters_v1";
export const FILTER_PREFS_EVENT = "doramonitor:filters";

const DEFAULTS = {
  version: 1,
  range: "7d",
  tools: [],
  devices: [],
  workspaces: [],
  models: [],
  day: null,
  homeMetric: "tokens",
};

function asStringArray(v) {
  if (Array.isArray(v)) return [...new Set(v.map(String).filter(Boolean))];
  if (typeof v === "string" && v && v !== "all") return [v];
  return [];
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

  // One-shot migrate from legacy keys.
  let home = {};
  try {
    home = JSON.parse(localStorage.getItem("kcd_usagehome_prefs") || "{}");
  } catch {
    home = {};
  }
  const legacyTool = localStorage.getItem("aum_tool");
  const legacyDevice = localStorage.getItem("aum_device");
  const legacyRange = localStorage.getItem("kcd_range");
  const legacyWs = localStorage.getItem("kcd_ws");

  const merged = {
    ...DEFAULTS,
    ...raw,
    range: normalizeRange(raw.range || home.range || legacyRange || DEFAULTS.range, DEFAULTS.range),
    tools: asStringArray(raw.tools?.length ? raw.tools : home.tool || legacyTool),
    devices: asStringArray(raw.devices?.length ? raw.devices : home.device || legacyDevice),
    workspaces: asStringArray(raw.workspaces?.length ? raw.workspaces : legacyWs),
    models: asStringArray(raw.models),
    day: typeof raw.day === "string" ? raw.day : null,
    homeMetric: ["cost", "tokens", "limits"].includes(raw.homeMetric || home.metric)
      ? raw.homeMetric || home.metric
      : DEFAULTS.homeMetric,
    version: 1,
  };

  if (!raw.version) {
    try {
      localStorage.setItem(FILTER_PREFS_KEY, JSON.stringify(merged));
    } catch {
      /* ignore */
    }
  }
  return merged;
}

export function patchFilterPrefs(partial) {
  const next = { ...loadFilterPrefs(), ...partial, version: 1 };
  if (partial.range != null) next.range = normalizeRange(partial.range, next.range);
  if (partial.tools != null) next.tools = asStringArray(partial.tools);
  if (partial.devices != null) next.devices = asStringArray(partial.devices);
  if (partial.workspaces != null) next.workspaces = asStringArray(partial.workspaces);
  if (partial.models != null) next.models = asStringArray(partial.models);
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
  const onCustom = (e) => onChange(e.detail || loadFilterPrefs());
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
