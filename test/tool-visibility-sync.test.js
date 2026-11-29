"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { sanitizeSettings } = require("../src/settings");
const { quotasFromSummary, mergeQuotaEntriesByAccount } = (() => {
  const sync = require("../src/sync");
  // Frontend merge helper duplicated lightly for Node smoke (no Vite).
  function mergeQuotaEntriesByAccount(entries) {
    const map = new Map();
    for (const entry of entries || []) {
      if (!entry?.tool || !entry.quota) continue;
      const key = `${entry.tool}::${entry.accountKey || "default"}`;
      const prev = map.get(key);
      if (!prev) {
        map.set(key, entry);
        continue;
      }
      if (entry.sourceDevice === "local" && prev.sourceDevice !== "local") map.set(key, entry);
      else if (!(prev.sourceDevice === "local" && entry.sourceDevice !== "local")) {
        const ta = Date.parse(entry?.quota?.fetchedAt || "") || 0;
        const tb = Date.parse(prev?.quota?.fetchedAt || "") || 0;
        if (ta >= tb) map.set(key, entry);
      }
    }
    return [...map.values()];
  }
  return { quotasFromSummary: sync.quotasFromSummary, mergeQuotaEntriesByAccount };
})();

test("hiddenTools sanitize keeps peer keys", () => {
  const s = sanitizeSettings({ dashboard: { hiddenTools: ["local:zcode", "peer-a:codex", "nope"] } });
  assert.deepEqual(s.dashboard.hiddenTools, ["local:zcode", "peer-a:codex"]);
});

test("quotasFromSummary falls back to codexQuota", () => {
  const rows = quotasFromSummary({
    device: "GPU",
    codexQuota: {
      available: true,
      fetchedAt: "2026-11-29T00:00:00.000Z",
      accountKey: "openai:default",
      windows: [],
    },
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].tool, "codex");
  assert.equal(rows[0].device, "GPU");
});

test("same accountKey merges to one entry preferring local", () => {
  const merged = mergeQuotaEntriesByAccount([
    {
      tool: "codex",
      accountKey: "openai:default",
      quota: { available: true, fetchedAt: "2026-11-29T01:00:00.000Z" },
      sourceDevice: "peer-a",
    },
    {
      tool: "codex",
      accountKey: "openai:default",
      quota: { available: true, fetchedAt: "2026-11-29T00:00:00.000Z" },
      sourceDevice: "local",
    },
  ]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].sourceDevice, "local");
});
