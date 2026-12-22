import assert from "node:assert/strict";
import test from "node:test";
import type { SessionListItem } from "../types.ts";
import {
  buildThreadedSessionEntries,
  isSubSessionRow,
  sessionOriginMeta,
  shortSessionId,
} from "./sessionsTree.ts";

function makeSession(overrides: Partial<SessionListItem>): SessionListItem {
  return {
    tool: "codex",
    toolLabel: "Codex",
    sessionId: "sess_default",
    workspaceKey: "/repo/demo",
    workspaceName: "demo",
    title: "Demo",
    createdAt: 1000,
    updatedAt: 2000,
    archived: false,
    requests: 1,
    totalTokens: 1000,
    inputOther: 200,
    output: 100,
    inputCacheRead: 700,
    inputCacheCreation: 0,
    cacheHitRate: 0.77,
    costCny: 1.5,
    primaryModel: "gpt-5.4",
    ...overrides,
  };
}

test("shortSessionId trims common prefixes and caps length cleanly", () => {
  assert.equal(shortSessionId("session_9f4a2c8811"), "#9f4a2c8");
  assert.equal(shortSessionId("agent-a1b2c3d4"), "#a1b2c3d");
  assert.equal(shortSessionId("019ab43c-7f12"), "#019ab43");
});

test("sessionOriginMeta classifies subagent, guardian, fork, routine, and parent-linked rows", () => {
  assert.deepEqual(
    sessionOriginMeta({ sessionOrigin: "subagent", threadSource: "thread_spawn" }),
    { label: "子代理", tone: "primary", isSub: true },
  );
  assert.deepEqual(
    sessionOriginMeta({ sessionOrigin: "guardian", threadSource: "guardian_review" }),
    { label: "复核子线程", tone: "amber", isSub: true },
  );
  assert.deepEqual(
    sessionOriginMeta({ sessionOrigin: "fork" }),
    { label: "分支会话", tone: "soft", isSub: true },
  );
  assert.deepEqual(
    sessionOriginMeta({ parentSessionId: "parent-1" }),
    { label: "子会话", tone: "primary", isSub: true },
  );
  assert.equal(isSubSessionRow({ sessionOrigin: "routine" }), false);
  assert.equal(isSubSessionRow({ sessionOrigin: "subagent" }), true);
});

test("buildThreadedSessionEntries nests children and grandchildren while isolating peers", () => {
  const parent = makeSession({ sessionId: "p-1", title: "Root" });
  const child = makeSession({
    sessionId: "c-1",
    parentSessionId: "p-1",
    sessionOrigin: "subagent",
    title: "Worker 1",
  });
  const grandchild = makeSession({
    sessionId: "gc-1",
    parentSessionId: "c-1",
    sessionOrigin: "subagent",
    title: "Nested helper",
  });
  const orphan = makeSession({
    sessionId: "orph-1",
    parentSessionId: "missing-parent",
    sessionOrigin: "subagent",
    title: "Orphan subagent",
  });
  const peerChild = makeSession({
    sessionId: "c-peer",
    peerDevice: "wsl",
    parentSessionId: "p-1",
    sessionOrigin: "subagent",
    title: "Different device child",
  });

  const tree = buildThreadedSessionEntries([parent, child, grandchild, orphan, peerChild]);
  assert.equal(tree.length, 3);
  assert.equal(tree[0]!.row.sessionId, "p-1");
  assert.deepEqual(
    tree[0]!.children.map((c) => c.sessionId),
    ["c-1", "gc-1"],
  );
  assert.equal(tree[1]!.row.sessionId, "orph-1");
  assert.equal(tree[2]!.row.sessionId, "c-peer");
});
