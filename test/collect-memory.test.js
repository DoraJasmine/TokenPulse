"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

delete process.env.DORAMONITOR_DISABLE_STORE;
const { createTempHome, createTempStore, isolateTools, makeRecord } = require("./helpers/env");
const collect = require("../src/collect");
const { buildSummary } = require("../src/sync");
const { dayKey } = require("../src/aggregate");

test("collect trims light-tool records after ingest without truncating sync history", (t) => {
  createTempHome(t, { prefix: "dora-collect-memory-" });
  createTempStore(t, { prefix: "dora-collect-memory-store-" });
  const now = Date.now();
  const oldTime = now - 40 * 86400_000;
  isolateTools(t, {
    zcode: [
      makeRecord({
        tool: "zcode",
        time: oldTime,
        model: "old-model",
        modelResolved: "old-model",
        project: "D:\\proj\\alpha",
        inputCacheCreationShort: 15,
        inputCacheCreationLong: 10,
        session: "old-session",
      }),
      makeRecord({
        tool: "zcode",
        time: now,
        model: "new-model",
        modelResolved: "new-model",
        project: "D:\\proj\\alpha",
        session: "new-session",
      }),
    ],
  });

  const snapshot = collect.collect({ force: true });
  assert.deepEqual(snapshot.records.map((r) => r.model), ["new-model"]);
  assert.deepEqual(snapshot.byTool.get("zcode").records.map((r) => r.model), ["new-model"]);

  const syncRecords = collect.recordsForSync(snapshot);
  assert.equal(syncRecords.length, 2);
  const oldRecord = syncRecords.find((r) => r.model === "old-model");
  assert.equal(oldRecord.project, "D:\\proj\\alpha");
  assert.equal(oldRecord.inputCacheCreationShort, 15);
  assert.equal(oldRecord.inputCacheCreationLong, 10);

  const summary = buildSummary("test-device", syncRecords);
  const oldDay = summary.days[dayKey(oldTime)];
  assert.equal(oldDay.zcode["old-model"].i, 100);
  assert.equal(oldDay.zcode["old-model"].cs, 15);
  assert.equal(oldDay.zcode["old-model"].cl, 10);
});
