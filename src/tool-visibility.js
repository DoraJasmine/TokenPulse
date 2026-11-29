/**
 * Shared tool visibility / default-exclude helpers (UI-only; collectors ignore).
 * Keys: "local:<toolId>" | "<peerDevice>:<toolId>".
 *
 * Merged / multi-device queries cannot use a single tool= list for per-device
 * hides — apply filterHiddenUsageRecords / peer merge filters instead.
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
 * Device scope for single-device visibility checks.
 * Single peer → that peer; otherwise local.
 */
function visibilityDeviceId(devicesSel = []) {
  const list = (devicesSel || []).filter((d) => d && d !== "all");
  if (list.length === 1 && list[0] !== "local") return list[0];
  return "local";
}

/** True when the usage query covers more than one device (or "all"). */
function isMultiDeviceParam(deviceParam) {
  if (deviceParam == null || deviceParam === "" || deviceParam === "all") return true;
  const list = parseListParam(deviceParam);
  if (!list) return true;
  return list.length !== 1;
}

/** Map usage `device` query param → visibility device id (single-device only). */
function visibilityDeviceIdFromParam(deviceParam) {
  if (deviceParam == null || deviceParam === "" || deviceParam === "all") return "local";
  const list = parseListParam(deviceParam);
  if (!list) return "local";
  return visibilityDeviceId(list);
}

/**
 * Build usage/summary `tool` param that excludes UI-hidden tools for ONE device.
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
 * - Single-device + tool=all → exclude that device's hidden tools via tool=.
 * - Multi/all + tool=all → keep tool=all; caller must filter records per device
 *   (applyDeviceHidden: true).
 */
function resolveRequestToolParam(toolParam, { knownTools, hiddenTools = [], deviceParam = "local" } = {}) {
  const known = knownTools instanceof Set ? knownTools : new Set(knownTools || []);
  const raw = toolParam == null || toolParam === "" ? "all" : String(toolParam).trim();
  if (raw === EMPTY_TOOL_SENTINEL) {
    return { tool: EMPTY_TOOL_SENTINEL, empty: true, applyDeviceHidden: false };
  }

  const parts = parseListParam(raw);
  if (parts) {
    const cleaned = parts.filter((id) => id && id !== EMPTY_TOOL_SENTINEL && known.has(id));
    if (!cleaned.length) return { tool: EMPTY_TOOL_SENTINEL, empty: true, applyDeviceHidden: false };
    return {
      tool: cleaned.length === 1 ? cleaned[0] : cleaned.join(","),
      empty: false,
      applyDeviceHidden: false,
    };
  }

  const registry = [...known];
  if (!registry.length) return { tool: "all", empty: false, applyDeviceHidden: Boolean((hiddenTools || []).length) };

  // Multi-device / all: do not collapse hides into a global tool list.
  if (isMultiDeviceParam(deviceParam)) {
    if (!(hiddenTools || []).length) return { tool: "all", empty: false, applyDeviceHidden: false };
    return { tool: "all", empty: false, applyDeviceHidden: true };
  }

  const deviceId = visibilityDeviceIdFromParam(deviceParam);
  const visible = registry.filter((id) => !isToolHidden(hiddenTools, deviceId, id));
  if (!visible.length) return { tool: EMPTY_TOOL_SENTINEL, empty: true, applyDeviceHidden: false };
  if (visible.length === registry.length) return { tool: "all", empty: false, applyDeviceHidden: false };
  return { tool: visible.join(","), empty: false, applyDeviceHidden: false };
}

/** Local-store tool= when multi-device query still needs local-only hides. */
function resolveLocalToolParam(hiddenTools, knownTools) {
  const known = knownTools instanceof Set ? knownTools : new Set(knownTools || []);
  return resolveVisibleToolParam([], hiddenTools, "local", [...known]);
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

/** Drop usage records whose (device, tool) is in hiddenTools. */
function filterHiddenUsageRecords(records, hiddenTools) {
  if (!Array.isArray(records) || !records.length) return records || [];
  if (!(hiddenTools || []).length) return records;
  return records.filter((r) => !isToolHidden(hiddenTools, r?.device || "local", r?.tool));
}

/**
 * Strip hidden tool ids from a day-bucket for one device (usageDays + eventDays).
 * Returns a shallow copy when anything changes; original bucket is not modified.
 */
function stripHiddenToolsFromBucket(bucket, hiddenTools, deviceId) {
  if (!bucket || !(hiddenTools || []).length) return bucket;

  function stripDayMap(dayMap) {
    if (!dayMap || typeof dayMap !== "object") return { next: dayMap, changed: false };
    const nextDays = {};
    let changed = false;
    for (const [day, tools] of Object.entries(dayMap)) {
      if (!tools || typeof tools !== "object") {
        nextDays[day] = tools;
        continue;
      }
      const nextTools = {};
      for (const [toolId, payload] of Object.entries(tools)) {
        if (isToolHidden(hiddenTools, deviceId, toolId)) {
          changed = true;
          continue;
        }
        nextTools[toolId] = payload;
      }
      nextDays[day] = nextTools;
    }
    return { next: nextDays, changed };
  }

  const usage = stripDayMap(bucket.usageDays);
  const events = stripDayMap(bucket.eventDays);
  if (!usage.changed && !events.changed) return bucket;
  return {
    ...bucket,
    usageDays: usage.changed ? usage.next : bucket.usageDays,
    eventDays: events.changed ? events.next : bucket.eventDays,
  };
}

module.exports = {
  EMPTY_TOOL_SENTINEL,
  toolVisibilityKey,
  isToolHidden,
  visibilityDeviceId,
  visibilityDeviceIdFromParam,
  isMultiDeviceParam,
  resolveVisibleToolParam,
  resolveRequestToolParam,
  resolveLocalToolParam,
  matchesToolFilter,
  filterHiddenUsageRecords,
  stripHiddenToolsFromBucket,
};
