/**
 * UI-only tool visibility. Keys: "local:<toolId>" | "<peerDevice>:<toolId>".
 * Collection / sync are unaffected.
 * Persistent default excludes fold into QuerySpec via buildUsageQueryParams /
 * resolveVisibleToolParam (same rules as src/tool-visibility.js).
 *
 * Multi-device / "all" views must NOT collapse peer hides into a global tool=
 * list — the server filters (device, tool) pairs. Single-device views still
 * project tool= for that device.
 */

import { toApiList } from "@/lib/filter-prefs";

export const EMPTY_TOOL_SENTINEL = "__hidden__";

export function toolVisibilityKey(deviceId, toolId) {
  const device = String(deviceId || "local").trim() || "local";
  const tool = String(toolId || "").trim();
  return `${device}:${tool}`;
}

export function isToolHidden(hiddenTools, deviceId, toolId) {
  if (!toolId) return false;
  const set = hiddenTools instanceof Set ? hiddenTools : new Set(hiddenTools || []);
  return set.has(toolVisibilityKey(deviceId, toolId));
}

/**
 * Device scope for single-device visibility checks.
 * Single peer → that peer; otherwise local.
 */
export function visibilityDeviceId(devicesSel = []) {
  const list = (devicesSel || []).filter((d) => d && d !== "all");
  if (list.length === 1 && list[0] !== "local") return list[0];
  return "local";
}

/** True when the selection is empty ("all") or covers more than one device. */
export function isMultiDeviceSelection(devicesSel = []) {
  const list = (devicesSel || []).filter((d) => d && d !== "all");
  return list.length !== 1;
}

/** Filter tool meta rows for a device segment. */
export function filterVisibleTools(tools, hiddenTools, deviceId = "local") {
  const list = Array.isArray(tools) ? tools : [];
  return list.filter((t) => t?.id && !isToolHidden(hiddenTools, deviceId, t.id));
}

/**
 * Drop hidden tools from usage aggregates that carry a `tool` / `id` / `key` field.
 * For multi-device views, skip client filtering — server already applied per-device hides.
 */
export function filterVisibleToolRows(rows, hiddenTools, { deviceId = "local", idFields = ["tool", "id", "key"], multiDevice = false } = {}) {
  if (multiDevice) return rows || [];
  const set = new Set(hiddenTools || []);
  if (!set.size) return rows || [];
  return (rows || []).filter((row) => {
    let tool = null;
    for (const field of idFields) {
      if (row?.[field]) {
        tool = row[field];
        break;
      }
    }
    if (!tool) return true;
    return !set.has(toolVisibilityKey(deviceId, tool));
  });
}

/** Keep tool option ids that are still visible on the active device. */
export function filterToolOptionIds(toolIds, hiddenTools, deviceId = "local") {
  return (toolIds || []).filter((id) => id && !isToolHidden(hiddenTools, deviceId, id));
}

/**
 * Build `/api/usage/query` `tool` param that excludes UI-hidden tools.
 * Empty selection = "all visible registry tools"; if none remain, use a
 * sentinel that matches nothing so totals/charts stay empty instead of leaking.
 */
export function resolveVisibleToolParam(selectedTools, hiddenTools, deviceId, registryToolIds) {
  const selected = (selectedTools || []).filter((id) => id && id !== "all");
  const registry = (registryToolIds || []).filter(Boolean);
  const source = selected.length ? selected : registry;
  if (!source.length) return "all";
  const visible = source.filter((id) => !isToolHidden(hiddenTools, deviceId, id));
  if (!visible.length) return EMPTY_TOOL_SENTINEL;
  if (!selected.length && visible.length === registry.length) return "all";
  return visible.join(",");
}

/** Drop hidden ids from a persisted tools multi-select (single-device scope). */
export function pruneHiddenToolSelection(selectedTools, hiddenTools, deviceId) {
  const selected = selectedTools || [];
  if (!selected.length || !(hiddenTools || []).length) return selected;
  return selected.filter((id) => id && !isToolHidden(hiddenTools, deviceId, id));
}

/**
 * Single QuerySpec → usage API params (range / tool / device / workspace / model).
 * Multi-device: tool=all (or explicit selection) and let the server apply
 * per-device hiddenTools. Single-device: project tool= for that device.
 */
export function buildUsageQueryParams({
  range,
  tools = [],
  devices = [],
  workspaces = [],
  models = [],
  hiddenTools = [],
  registryToolIds = [],
  day = null,
  perRange = false,
  workspaceOverride = undefined,
  modelOverride = undefined,
  extra = {},
} = {}) {
  const multiDevice = isMultiDeviceSelection(devices);
  const visibilityDevice = visibilityDeviceId(devices);
  const selected = (tools || []).filter((id) => id && id !== "all");
  let tool;
  if (multiDevice) {
    // Do not collapse wsl:codex (etc.) into a global tool omit — server filters pairs.
    tool = selected.length ? selected.join(",") : "all";
  } else {
    tool = resolveVisibleToolParam(tools, hiddenTools, visibilityDevice, registryToolIds);
  }
  const params = {
    range,
    tool,
    device: toApiList(devices),
    workspace: workspaceOverride !== undefined ? workspaceOverride : toApiList(workspaces),
    model: modelOverride !== undefined ? modelOverride : toApiList(models),
    ...extra,
  };
  if (day) params.day = day;
  if (perRange) params.perRange = 1;
  return { params, tool, visibilityDevice, multiDevice };
}

/** Filter chart series keyed by tool id. */
export function filterVisibleSeries(series, hiddenTools, deviceId = "local", multiDevice = false) {
  return filterVisibleToolRows(series, hiddenTools, { deviceId, idFields: ["key", "tool", "id"], multiDevice });
}
