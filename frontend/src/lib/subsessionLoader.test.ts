import assert from "node:assert/strict";
import test from "node:test";
import type { SessionListItem } from "../types.ts";
import {
  SubsessionCache,
  fetchChildSessionsBatch,
  type ChildSessionFetcher,
} from "./subsessionLoader.ts";

function makeChild(index: number, parentId = "parent-1"): SessionListItem {
  return {
    tool: "codex",
    toolLabel: "Codex",
    sessionId: `child-${String(index).padStart(3, "0")}`,
    workspaceKey: "/repo",
    workspaceName: "repo",
    title: `Subagent #${index}`,
    createdAt: 1000 + index,
    updatedAt: 2000 + index,
    archived: false,
    inputOther: 10,
    output: 5,
    inputCacheRead: 0,
    inputCacheCreation: 0,
    totalTokens: 15,
    cacheHitRate: 0,
    requests: 1,
    costCny: 0.1,
    primaryModel: "gpt-5",
    parentSessionId: parentId,
    sessionOrigin: "subagent",
  };
}

test("fetchChildSessionsBatch paginates beyond 100 sub-sessions using total", async () => {
  const all = Array.from({ length: 150 }, (_, idx) => makeChild(idx + 1));
  const calls: { offset: number; limit: number }[] = [];
  const fetcher: ChildSessionFetcher = async ({ offset, limit }) => {
    calls.push({ offset, limit });
    return {
      items: all.slice(offset, offset + limit),
      total: all.length,
      toolCounts: { codex: all.length },
      limit,
      offset,
    };
  };

  const bucket = await fetchChildSessionsBatch({
    parentSessionId: "parent-1",
    pageSize: 100,
    maxPages: 5,
    fetcher,
  });

  assert.deepEqual(calls, [
    { offset: 0, limit: 100 },
    { offset: 100, limit: 100 },
  ]);
  assert.equal(bucket.total, 150);
  assert.equal(bucket.items.length, 150);
  assert.equal(bucket.hasMore, false);
  assert.equal(bucket.nextOffset, 150);
});

test("fetchChildSessionsBatch exposes hasMore when total exceeds batch cap and continues on load-more", async () => {
  const all = Array.from({ length: 250 }, (_, idx) => makeChild(idx + 1));
  const fetcher: ChildSessionFetcher = async ({ offset, limit }) => ({
    items: all.slice(offset, offset + limit),
    total: all.length,
    toolCounts: { codex: all.length },
    limit,
    offset,
  });

  const first = await fetchChildSessionsBatch({
    parentSessionId: "parent-1",
    pageSize: 100,
    maxPages: 2,
    fetcher,
  });
  assert.equal(first.items.length, 200);
  assert.equal(first.total, 250);
  assert.equal(first.hasMore, true);
  assert.equal(first.nextOffset, 200);

  const second = await fetchChildSessionsBatch({
    parentSessionId: "parent-1",
    startOffset: first.nextOffset,
    existingItems: first.items,
    pageSize: 100,
    maxPages: 2,
    fetcher,
  });
  assert.equal(second.items.length, 250);
  assert.equal(second.total, 250);
  assert.equal(second.hasMore, false);
  assert.equal(second.nextOffset, 250);
});

test("SubsessionCache invalidates stale sub-sessions when auto-refresh revision advances", async () => {
  const cache = new SubsessionCache();
  let remoteList = [makeChild(1)];
  const fetcher: ChildSessionFetcher = async ({ offset, limit }) => ({
    items: remoteList.slice(offset, offset + limit),
    total: remoteList.length,
    toolCounts: { codex: remoteList.length },
    limit,
    offset,
  });

  cache.syncVersion("rev-1:0");
  const initial = await fetchChildSessionsBatch({
    parentSessionId: "parent-1",
    fetcher,
  });
  cache.set("local:parent-1", initial);
  assert.equal(cache.get("local:parent-1")?.items.length, 1);

  // Same revision reuses warm cache.
  assert.equal(cache.syncVersion("rev-1:0"), false);
  assert.equal(cache.get("local:parent-1")?.items.length, 1);

  // New sub-agent arrives and live revision advances -> cache must invalidate.
  remoteList = [makeChild(1), makeChild(2)];
  assert.equal(cache.syncVersion("rev-2:0"), true);
  assert.equal(cache.get("local:parent-1"), undefined);

  const refreshed = await fetchChildSessionsBatch({
    parentSessionId: "parent-1",
    fetcher,
  });
  cache.set("local:parent-1", refreshed);
  assert.equal(cache.get("local:parent-1")?.items.length, 2);
});

test("fetchChildSessionsBatch propagates network failure without poisoning cache", async () => {
  const cache = new SubsessionCache();
  cache.syncVersion("rev-1:0");

  let shouldFail = true;
  const fetcher: ChildSessionFetcher = async () => {
    if (shouldFail) throw new Error("remote peer offline");
    return {
      items: [makeChild(1)],
      total: 1,
      toolCounts: { codex: 1 },
      limit: 100,
      offset: 0,
    };
  };

  await assert.rejects(
    () => fetchChildSessionsBatch({ parentSessionId: "parent-1", fetcher }),
    /remote peer offline/,
  );
  assert.equal(cache.get("local:parent-1"), undefined);

  shouldFail = false;
  const recovered = await fetchChildSessionsBatch({ parentSessionId: "parent-1", fetcher });
  cache.set("local:parent-1", recovered);
  assert.equal(cache.get("local:parent-1")?.items.length, 1);
});
