"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  ensureAggregates,
  cachedStoreBucketView,
  clearAggregateCache,
} = require("../src/summary-service");

test("store bucket view is reused per scan generation and released with the store", (t) => {
  t.after(() => clearAggregateCache());
  let available = true;
  let builds = 0;
  const store = {
    isAvailable: () => available,
    bucketView: () => ({ usageDays: {}, eventDays: {}, build: ++builds }),
  };
  const first = cachedStoreBucketView(store, 100);
  assert.equal(cachedStoreBucketView(store, 100), first);
  assert.equal(builds, 1);
  const second = cachedStoreBucketView(store, 200);
  assert.equal(second.build, 2);
  available = false;
  assert.equal(cachedStoreBucketView(store, 200), null);
  assert.equal(cachedStoreBucketView(null), null);
});

test("aggregate cache evicts the oldest entry beyond its LRU bound", (t) => {
  t.after(() => clearAggregateCache());
  clearAggregateCache();
  const collected = { scannedAt: 100 };
  const record = (value) => ({
    tool: "zcode",
    time: Date.now(),
    model: "m",
    inputOther: value,
    output: 0,
    inputCacheRead: 0,
    inputCacheCreation: 0,
    costCny: 0,
  });
  ensureAggregates(collected, "first", [record(100)], "all", [], {});
  for (let i = 0; i < 9; i += 1) {
    ensureAggregates(collected, `other-${i}`, [record(1)], "all", [], {});
  }
  const rebuilt = ensureAggregates(collected, "first", [record(200)], "all", [], {});
  assert.equal(rebuilt.perRange.all.totals.totalTokens, 200);
});
