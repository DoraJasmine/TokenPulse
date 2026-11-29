/**
 * Quota-by-device helpers: peer snapshots + accountKey merge.
 */

/** @typedef {{ tool: string, accountKey: string, label?: string, quota: object, sourceDevice?: string|null }} QuotaEntry */

export function deviceTabsFromToolsMeta(meta, t) {
  const localLabel = (meta?.devices || []).find((d) => d.id === "local")?.label;
  const peers = (meta?.peers || []).map((p) => ({
    id: p.device,
    label: p.device,
    peer: true,
  }));
  return [
    { id: "local", label: localLabel || t?.("deviceLocal") || "Local" },
    ...peers,
    { id: "merged", label: t?.("deviceMerged") || "Merged" },
  ];
}

/** Live overview rows → flat entries with sourceDevice=local. */
export function flattenLiveOverview(overviewRows) {
  const out = [];
  for (const row of overviewRows || []) {
    for (const q of row.quotas || []) {
      if (!q?.quota) continue;
      out.push({
        tool: row.tool,
        titleKey: row.titleKey,
        title: row.title,
        hintKey: row.hintKey,
        accountKey: q.accountKey || `${row.tool}:default`,
        label: q.label || null,
        quota: q.quota,
        sourceDevice: "local",
      });
    }
  }
  return out;
}

/** Peer summary quotas → flat entries. */
export function flattenPeerQuotas(peer) {
  const device = peer?.device || null;
  return (peer?.quotas || [])
    .filter((q) => q?.snapshot)
    .map((q) => ({
      tool: q.tool,
      accountKey: q.accountKey || `${q.tool}:default`,
      label: q.label || null,
      quota: q.snapshot,
      sourceDevice: device,
    }));
}

/**
 * Same tool+accountKey → one card.
 * Prefer local live; else newest fetchedAt among peers.
 */
export function mergeQuotaEntriesByAccount(entries) {
  const map = new Map();
  for (const entry of entries || []) {
    if (!entry?.tool || !entry.quota) continue;
    const key = `${entry.tool}::${entry.accountKey || "default"}`;
    const prev = map.get(key);
    if (!prev) {
      map.set(key, entry);
      continue;
    }
    const prefer =
      entry.sourceDevice === "local" && prev.sourceDevice !== "local"
        ? entry
        : prev.sourceDevice === "local" && entry.sourceDevice !== "local"
          ? prev
          : newerFetched(entry, prev);
    map.set(key, prefer);
  }
  return [...map.values()];
}

function newerFetched(a, b) {
  const ta = Date.parse(a?.quota?.fetchedAt || "") || 0;
  const tb = Date.parse(b?.quota?.fetchedAt || "") || 0;
  return ta >= tb ? a : b;
}

/** Group flat entries back into tool rows for Limits / overview UI. */
export function groupQuotaEntriesByTool(entries, quotaTools) {
  const order = (quotaTools || []).map((x) => x.tool);
  const byTool = new Map();
  for (const e of entries || []) {
    if (!byTool.has(e.tool)) {
      const meta = (quotaTools || []).find((x) => x.tool === e.tool);
      byTool.set(e.tool, {
        tool: e.tool,
        titleKey: e.titleKey || meta?.titleKey,
        hintKey: e.hintKey || meta?.hintKey,
        title: e.title,
        quotas: [],
      });
    }
    byTool.get(e.tool).quotas.push({
      accountKey: e.accountKey,
      label: e.label,
      quota: e.quota,
      sourceDevice: e.sourceDevice,
    });
  }
  const rows = [...byTool.values()];
  rows.sort((a, b) => {
    const ia = order.indexOf(a.tool);
    const ib = order.indexOf(b.tool);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
  });
  return rows;
}
