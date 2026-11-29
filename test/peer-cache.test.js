"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createTempHome } = require("./helpers/env");

test("peer records memo expires after an idle period and refreshes on access", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  createTempHome(t, {
    prefix: "dora-peer-idle-",
    peers: [{
      version: 4,
      device: "peer-a",
      days: { "2026-11-28": { codex: { "gpt-6": { i: 100, o: 50, cr: 0, cc: 0, req: 1 } } } },
    }],
  });
  const sync = require("../src/sync");
  t.after(() => sync.invalidatePeerRecordsCache());

  assert.equal(sync.peerRecordsCached().length, 1);
  assert.equal(sync.peerRecordsCacheInfo().cached, true);
  t.mock.timers.tick(30_000);
  assert.equal(sync.peerRecordsCached().length, 1);
  t.mock.timers.tick(30_000);
  assert.equal(sync.peerRecordsCacheInfo().cached, true, "recent access refreshes the idle timer");
  t.mock.timers.tick(60_000);
  assert.equal(sync.peerRecordsCacheInfo().cached, false);
});
