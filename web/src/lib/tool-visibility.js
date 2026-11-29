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

/** Filter tool meta rows for a device segment. */
export function filterVisibleTools(tools, hiddenTools, deviceId = "local") {
  const list = Array.isArray(tools) ? tools : [];
  return list.filter((t) => t?.id && !isToolHidden(hiddenTools, deviceId, t.id));
}

/**
 * Drop hidden tools from usage aggregates that carry a `tool` / `id` field.
 * When device is "all", hide if the tool is hidden on every known device —
 * practically: hide when `local:<id>` is set (global local preference) OR
 * when the row's own `device` matches a hidden key.
 */
export function filterVisibleToolRows(rows, hiddenTools, { deviceId = "local", deviceField = "device" } = {}) {
  const set = new Set(hiddenTools || []);
  if (!set.size) return rows || [];
  return (rows || []).filter((row) => {
    const tool = row?.tool || row?.id;
    if (!tool) return true;
    const rowDevice = row?.[deviceField];
    if (rowDevice && rowDevice !== "local" && row.peer) {
      return !set.has(toolVisibilityKey(rowDevice, tool));
    }
    if (deviceId && deviceId !== "all") {
      return !set.has(toolVisibilityKey(deviceId, tool));
    }
    // "all" / unspecified: hide when local key is hidden (primary UX)
    return !set.has(toolVisibilityKey("local", tool));
  });
}

/** Keep tool option ids that are still visible on the active device. */
export function filterToolOptionIds(toolIds, hiddenTools, deviceId = "local") {
  return (toolIds || []).filter((id) => !isToolHidden(hiddenTools, deviceId, id));
}
