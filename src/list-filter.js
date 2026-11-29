/**
 * Comma-separated / array filter helpers for usage query & records.
 * Empty, missing, or "all" → null (no constraint).
 */

function parseListParam(value) {
  if (value == null || value === "" || value === "all") return null;
  const parts = Array.isArray(value)
    ? value.map((v) => String(v).trim()).filter(Boolean)
    : String(value)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
  if (!parts.length || parts.includes("all")) return null;
  return [...new Set(parts)];
}

/** Push `col = ?` or `col IN (?,?,?)` onto where/params. */
function sqlIn(column, values, where, params) {
  if (!values || !values.length) return;
  if (values.length === 1) {
    where.push(`${column} = ?`);
    params.push(values[0]);
    return;
  }
  where.push(`${column} IN (${values.map(() => "?").join(",")})`);
  params.push(...values);
}

function matchesList(list, value) {
  if (!list) return true;
  return list.includes(value);
}

/**
 * device query param → local inclusion + peer filter for mergePeerUsage.
 * @returns {{ includeLocal: boolean, peerDevice: "all"|string|string[]|null }}
 *   peerDevice null = do not merge peers; "all" = all peers; string|string[] = filter.
 */
function resolveDeviceScope(deviceParam) {
  const raw = deviceParam == null ? "" : String(deviceParam).trim();
  if (!raw || raw === "local") return { includeLocal: true, peerDevice: null };
  if (raw === "all") return { includeLocal: true, peerDevice: "all" };
  const list = parseListParam(raw);
  if (!list) return { includeLocal: true, peerDevice: "all" };
  const hasLocal = list.includes("local");
  const peers = list.filter((d) => d !== "local");
  if (hasLocal && !peers.length) return { includeLocal: true, peerDevice: null };
  if (!hasLocal && peers.length === 1) return { includeLocal: false, peerDevice: peers[0] };
  if (!hasLocal) return { includeLocal: false, peerDevice: peers };
  return { includeLocal: true, peerDevice: peers.length === 1 ? peers[0] : peers };
}

module.exports = {
  parseListParam,
  sqlIn,
  matchesList,
  resolveDeviceScope,
};
