/**
 * UI-only tool visibility. Keys: "local:<toolId>" | "<peerDevice>:<toolId>".
 * Collection / sync are unaffected.
 */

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
 * Device scope for visibility checks.
 * Single peer → that peer; otherwise local (also used for merged "all").
 */
export function visibilityDeviceId(devicesSel = []) {
  const list = (devicesSel || []).filter((d) => d && d !== "all");
  if (list.length === 1 && list[0] !== "local") return list[0];
  return "local";
}

/** Filter tool meta rows for a device segment. */
export function filterVisibleTools(tools, hiddenTools, deviceId = "local") {
  const list = Array.isArray(tools) ? tools : [];
  return list.filter((t) => t?.id && !isToolHidden(hiddenTools, deviceId, t.id));
}

/**
 * Drop hidden tools from usage aggregates that carry a `tool` / `id` / `key` field.
 */
export function filterVisibleToolRows(rows, hiddenTools, { deviceId = "local", idFields = ["tool", "id", "key"] } = {}) {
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
  if (!visible.length) return "__hidden__";
  if (!selected.length && visible.length === registry.length) return "all";
  return visible.join(",");
}

/** Filter chart series keyed by tool id. */
export function filterVisibleSeries(series, hiddenTools, deviceId = "local") {
  return filterVisibleToolRows(series, hiddenTools, { deviceId, idFields: ["key", "tool", "id"] });
}
