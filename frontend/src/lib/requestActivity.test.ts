import assert from "node:assert/strict";
import test from "node:test";
import { createRequestActivity, recordRowKeys } from "./requestActivity.ts";

function record(time: number, nativeId: string | null = null) {
  return {
    time, nativeId, tool: "codex", model: "model", workspaceKey: "a", session: null,
    inputOther: 5, inputCacheRead: 2, inputCacheCreation: 0, output: 8,
  };
}

test("identical anonymous rows get unique stable keys when other rows arrive", () => {
  const row = record(100);
  const rows = [row, row, { ...row, session: "b" }, { ...row, device: "remote" }];
  const keys = recordRowKeys(rows);
  assert.equal(new Set(keys).size, rows.length);
  assert.deepEqual(recordRowKeys([record(101), ...rows]).slice(1), keys);
  const named = record(101, "native");
  assert.deepEqual(recordRowKeys([named]), recordRowKeys([{ ...named, output: 10 }]));
});

test("first visit accepts only recent requests corroborated by a usage event after startup", () => {
  const tracker = createRequestActivity(10_000);
  const rows = [record(30_000), record(29_000), record(15_000), record(14_999), record(9_000)];
  assert.equal(tracker.observePage("a", rows, true, 30_000).pending.size, 0);
  tracker.noteUsageUpdate(29_500);
  const { pending, keys } = tracker.observePage("b", rows, true, 30_000);
  assert.deepEqual([...pending], [keys[1], keys[2]]);
  const next = createRequestActivity(10_000);
  next.noteUsageUpdate(12_000);
  assert.equal(next.observePage("a", [record(9_999)], true, 12_000).pending.size, 0);
  assert.equal(next.observePage("b", [record(11_000)], true, 30_000).pending.size, 0);
});

test("offscreen arrivals survive a refresh and paging, while played rows never reflash", () => {
  const tracker = createRequestActivity(100);
  tracker.observePage("20", [record(90)], true, 100);
  const rows = [record(120), record(90), record(50)];
  const { keys, pending } = tracker.observePage("20", rows, true, 130);
  assert.deepEqual([...pending], [keys[0]]);
  assert.equal(tracker.observePage("20", rows, false, 140).pending.size, 0);
  assert.deepEqual(tracker.observePage("20", rows, true, 20_000).pending, pending);
  assert.deepEqual(tracker.observePage("50", rows, true, 20_001).pending, pending);
  tracker.markHighlighted(keys[0]);
  assert.equal(tracker.observePage("20", rows, true, 20_002).pending.size, 0);
  tracker.noteUsageUpdate(20_003);
  const recent = record(20_003);
  const entry = tracker.observePage("new", [recent], true, 20_004);
  tracker.markHighlighted(entry.keys[0]);
  assert.equal(tracker.observePage("new-filter", [recent], true, 20_005).pending.size, 0);
});
