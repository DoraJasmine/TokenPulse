"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { sanitizeSettings } = require("../src/settings");
const {
  EMPTY_TOOL_SENTINEL,
  resolveVisibleToolParam,
  resolveRequestToolParam,
  matchesToolFilter,
  visibilityDeviceIdFromParam,
  filterHiddenUsageRecords,
  isMultiDeviceParam,
} = require("../src/tool-visibility");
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

test("resolveVisibleToolParam excludes hidden tools from all-tools queries", () => {
  const registry = ["kimi-code", "codex", "cursor"];
  assert.equal(
    resolveVisibleToolParam([], ["local:codex"], "local", registry),
    "kimi-code,cursor"
  );
  assert.equal(
    resolveVisibleToolParam(["codex", "cursor"], ["local:codex"], "local", registry),
    "cursor"
  );
  assert.equal(resolveVisibleToolParam([], [], "local", registry), "all");
  assert.equal(
    resolveVisibleToolParam([], ["local:kimi-code", "local:codex", "local:cursor"], "local", registry),
    EMPTY_TOOL_SENTINEL
  );
});

test("resolveRequestToolParam: empty/sentinel never falls back to all", () => {
  const known = ["kimi-code", "codex", "cursor"];
  assert.equal(
    resolveRequestToolParam(EMPTY_TOOL_SENTINEL, { knownTools: known }).empty,
    true
  );
  assert.equal(
    resolveRequestToolParam("not-a-tool", { knownTools: known }).empty,
    true
  );
  assert.equal(
    resolveRequestToolParam("codex,cursor", { knownTools: known }).tool,
    "codex,cursor"
  );
});

test("resolveRequestToolParam: tool=all applies default excludes", () => {
  const known = ["kimi-code", "codex", "cursor"];
  const hidden = ["local:codex"];
  const resolved = resolveRequestToolParam("all", {
    knownTools: known,
    hiddenTools: hidden,
    deviceParam: "local",
  });
  assert.equal(resolved.empty, false);
  assert.equal(resolved.tool, "kimi-code,cursor");

  const allHidden = resolveRequestToolParam("all", {
    knownTools: known,
    hiddenTools: ["local:kimi-code", "local:codex", "local:cursor"],
    deviceParam: "local",
  });
  assert.equal(allHidden.empty, true);

  // Explicit tool overrides default excludes (debug path).
  const override = resolveRequestToolParam("codex", {
    knownTools: known,
    hiddenTools: hidden,
    deviceParam: "local",
  });
  assert.equal(override.empty, false);
  assert.equal(override.tool, "codex");
});

test("resolveRequestToolParam: peer device uses peer: keys", () => {
  const known = ["kimi-code", "codex"];
  const resolved = resolveRequestToolParam("all", {
    knownTools: known,
    hiddenTools: ["wsl:codex", "local:kimi-code"],
    deviceParam: "wsl",
  });
  assert.equal(resolved.tool, "kimi-code");
  assert.equal(visibilityDeviceIdFromParam("wsl"), "wsl");
  assert.equal(visibilityDeviceIdFromParam("all"), "local");
});

test("resolveRequestToolParam: device=all keeps tool=all and flags per-device hide", () => {
  const known = ["kimi-code", "codex", "cursor"];
  const resolved = resolveRequestToolParam("all", {
    knownTools: known,
    hiddenTools: ["wsl:codex"],
    deviceParam: "all",
  });
  assert.equal(resolved.empty, false);
  assert.equal(resolved.tool, "all");
  assert.equal(resolved.applyDeviceHidden, true);
  assert.equal(isMultiDeviceParam("all"), true);
  assert.equal(isMultiDeviceParam("wsl"), false);
});

test("filterHiddenUsageRecords drops wsl:codex only", () => {
  const rows = [
    { device: "local", tool: "codex", totalTokens: 10 },
    { device: "wsl", tool: "codex", totalTokens: 20 },
    { device: "wsl", tool: "kimi-code", totalTokens: 5 },
  ];
  const filtered = filterHiddenUsageRecords(rows, ["wsl:codex"]);
  assert.deepEqual(
    filtered.map((r) => `${r.device}:${r.tool}`),
    ["local:codex", "wsl:kimi-code"]
  );
});

test("stripHiddenToolsFromBucket clears usageDays and eventDays", () => {
  const { stripHiddenToolsFromBucket } = require("../src/tool-visibility");
  const bucket = {
    usageDays: {
      "2026-11-29": { codex: { m: {} }, "kimi-code": { m: {} } },
    },
    eventDays: {
      "2026-11-29": { codex: { WebSearch: 2 }, "kimi-code": { FetchURL: 1 } },
    },
  };
  const next = stripHiddenToolsFromBucket(bucket, ["wsl:codex"], "wsl");
  assert.equal(next.usageDays["2026-11-29"].codex, undefined);
  assert.ok(next.usageDays["2026-11-29"]["kimi-code"]);
  assert.equal(next.eventDays["2026-11-29"].codex, undefined);
  assert.equal(next.eventDays["2026-11-29"]["kimi-code"].FetchURL, 1);
  assert.notEqual(next, bucket);
});

test("matchesToolFilter accepts byTool id field", () => {
  assert.equal(matchesToolFilter("all", "codex"), true);
  assert.equal(matchesToolFilter("kimi-code,cursor", undefined), false);
});

test("matchesToolFilter supports comma lists and sentinel", () => {
  assert.equal(matchesToolFilter("all", "codex"), true);
  assert.equal(matchesToolFilter("codex,cursor", "codex"), true);
  assert.equal(matchesToolFilter("codex,cursor", "kimi-code"), false);
  assert.equal(matchesToolFilter(EMPTY_TOOL_SENTINEL, "codex"), false);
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
