/**
 * Shared tool visibility / default-exclude helpers (UI-only; collectors ignore).
 * Keys: "local:<toolId>" | "<peerDevice>:<toolId>".
 */

const { parseListParam } = require("./list-filter");

const EMPTY_TOOL_SENTINEL = "__hidden__";

function toolVisibilityKey(deviceId, toolId) {
  const device = String(deviceId || "local").trim() || "local";
  const tool = String(toolId || "").trim();
  return `${device}:${tool}`;
}

function isToolHidden(hiddenTools, deviceId, toolId) {
  if (!toolId) return false;
  const set = hiddenTools instanceof Set ? hiddenTools : new Set(hiddenTools || []);
  return set.has(toolVisibilityKey(deviceId, toolId));
}

/**
 * Device scope for visibility / default excludes.
 * Single peer → that peer; otherwise local (also used for merged "all").
 */
function visibilityDeviceId(devicesSel = []) {
  const list = (devicesSel || []).filter((d) => d && d !== "all");
  if (list.length === 1 && list[0] !== "local") return list[0];
  return "local";
}

/** Map usage `device` query param → visibility device id. */
function visibilityDeviceIdFromParam(deviceParam) {
  if (deviceParam == null || deviceParam === "" || deviceParam === "all") return "local";
  const list = parseListParam(deviceParam);
  if (!list) return "local";
  return visibilityDeviceId(list);
}

/**
 * Build usage/summary `tool` param that excludes UI-hidden tools.
 * Empty selection = all visible registry tools; none remain → EMPTY_TOOL_SENTINEL.
 */
function resolveVisibleToolParam(selectedTools, hiddenTools, deviceId, registryToolIds) {
  const selected = (selectedTools || []).filter((id) => id && id !== "all");
  const registry = (registryToolIds || []).filter(Boolean);
  const source = selected.length ? selected : registry;
  if (!source.length) return "all";
  const visible = source.filter((id) => !isToolHidden(hiddenTools, deviceId, id));
  if (!visible.length) return EMPTY_TOOL_SENTINEL;
  if (!selected.length && visible.length === registry.length) return "all";
  return visible.join(",");
}

/**
 * Resolve request `tool` for usage/summary/records.
 * - Explicit tool list overrides default excludes (debug path).
 * - `tool=all` / omit → apply settings.dashboard.hiddenTools for the request device.
 * - Empty / unknown-only / sentinel → { empty: true }.
 */
function resolveRequestToolParam(toolParam, { knownTools, hiddenTools = [], deviceParam = "local" } = {}) {
  const known = knownTools instanceof Set ? knownTools : new Set(knownTools || []);
  const raw = toolParam == null || toolParam === "" ? "all" : String(toolParam).trim();
  if (raw === EMPTY_TOOL_SENTINEL) {
    return { tool: EMPTY_TOOL_SENTINEL, empty: true };
  }

  const parts = parseListParam(raw);
  if (parts) {
    const cleaned = parts.filter((id) => id && id !== EMPTY_TOOL_SENTINEL && known.has(id));
    if (!cleaned.length) return { tool: EMPTY_TOOL_SENTINEL, empty: true };
    return { tool: cleaned.length === 1 ? cleaned[0] : cleaned.join(","), empty: false };
  }

  // tool=all: apply persistent default excludes for the active visibility device.
  const deviceId = visibilityDeviceIdFromParam(deviceParam);
  const registry = [...known];
  if (!registry.length) return { tool: "all", empty: false };
  const visible = registry.filter((id) => !isToolHidden(hiddenTools, deviceId, id));
  if (!visible.length) return { tool: EMPTY_TOOL_SENTINEL, empty: true };
  if (visible.length === registry.length) return { tool: "all", empty: false };
  return { tool: visible.join(","), empty: false };
}

/** Whether a tool id passes a resolved tool filter ("all" | id | "a,b" | sentinel). */
function matchesToolFilter(toolFilter, toolId) {
  if (!toolId) return false;
  if (toolFilter == null || toolFilter === "" || toolFilter === "all") return true;
  if (toolFilter === EMPTY_TOOL_SENTINEL) return false;
  const list = parseListParam(toolFilter);
  if (!list) return true;
  if (list.includes(EMPTY_TOOL_SENTINEL)) return false;
  return list.includes(toolId);
}

module.exports = {
  EMPTY_TOOL_SENTINEL,
  toolVisibilityKey,
  isToolHidden,
  visibilityDeviceId,
  visibilityDeviceIdFromParam,
  resolveVisibleToolParam,
  resolveRequestToolParam,
  matchesToolFilter,
};
