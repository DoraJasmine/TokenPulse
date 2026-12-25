import assert from "node:assert/strict";
import test from "node:test";
import type { SessionListItem } from "../types.ts";
import {
  buildThreadedSessionEntries,
  childGroupLabel,
  groupOrphanThreadedEntries,
  isSubSessionRow,
  originTagClass,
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
    { label: "子会话", tone: "soft", isSub: true },
  );
  assert.deepEqual(
    sessionOriginMeta({ sessionOrigin: "subagent", threadSource: "swarm" }),
    { label: "Swarm", tone: "swarm", isSub: true },
  );
  assert.deepEqual(
    sessionOriginMeta({ sessionOrigin: "swarm" }),
    { label: "Swarm", tone: "swarm", isSub: true },
  );
  assert.deepEqual(
    sessionOriginMeta({ sessionOrigin: "subagent", threadSource: "swarm_worker" }),
    { label: "Swarm", tone: "swarm", isSub: true },
  );
  assert.equal(originTagClass("swarm"), "tp-tag-swarm");
  assert.equal(originTagClass("primary"), "tp-tag-primary");
  assert.equal(originTagClass("amber"), "tp-tag-amber");
  assert.equal(originTagClass("soft"), "tp-tag-soft");

  // Swarm, subagent, guardian, and subsession must remain visually distinct.
  const swarmMeta = sessionOriginMeta({ sessionOrigin: "swarm" })!;
  const subagentMeta = sessionOriginMeta({ sessionOrigin: "subagent" })!;
  const guardianMeta = sessionOriginMeta({ sessionOrigin: "guardian" })!;
  const subsessionMeta = sessionOriginMeta({ parentSessionId: "parent-1" })!;
  assert.equal(
    new Set([swarmMeta.tone, subagentMeta.tone, guardianMeta.tone, subsessionMeta.tone]).size,
    4,
  );
  assert.equal(
    childGroupLabel(
      [
        { sessionOrigin: "subagent", threadSource: "swarm" },
        { sessionOrigin: "swarm" },
      ],
      2,
    ),
    "2 Swarm",
  );
  assert.equal(
    childGroupLabel(
      [
        { parentSessionId: "p-1" },
        { sessionOrigin: "subagent" },
        { sessionOrigin: "swarm" },
      ],
      3,
    ),
    "1 子会话 · 1 子代理 · 1 Swarm",
  );
  assert.equal(
    childGroupLabel([{ sessionOrigin: "swarm" }], 5),
    "5 子项",
  );
  assert.equal(isSubSessionRow({ sessionOrigin: "routine" }), false);
  assert.equal(isSubSessionRow({ sessionOrigin: "subagent" }), true);
  assert.equal(isSubSessionRow({ sessionOrigin: "swarm" }), true);
});

test("buildThreadedSessionEntries preserves recursive depth, cross-tool host links, and peer isolation", () => {
  const parent = makeSession({
    tool: "antigravity",
    sessionId: "p-1",
    hostLinked: true,
    title: "Root",
  });
  const child = makeSession({
    tool: "antigravity",
    sessionId: "c-1",
    parentSessionId: "p-1",
    parentTool: "antigravity",
    hostLinked: true,
    sessionOrigin: "subsession",
    title: "Design Child",
  });
  const crossToolChild = makeSession({
    tool: "omp",
    sessionId: "c-omp",
    parentSessionId: "p-1",
    parentTool: "antigravity",
    hostLinked: true,
    sessionOrigin: "subsession",
    title: "OMP Review",
  });
  const grandchild = makeSession({
    tool: "antigravity",
    sessionId: "gc-1",
    parentSessionId: "c-1",
    parentTool: "antigravity",
    hostLinked: true,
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
    tool: "antigravity",
    sessionId: "c-peer",
    peerDevice: "wsl",
    parentSessionId: "p-1",
    sessionOrigin: "subagent",
    title: "Different device child",
  });

  const tree = buildThreadedSessionEntries([
    parent,
    child,
    crossToolChild,
    grandchild,
    orphan,
    peerChild,
  ]);
  assert.equal(tree.length, 3);
  assert.equal(tree[0]!.row.sessionId, "p-1");
  assert.deepEqual(
    tree[0]!.children.map((c) => c.sessionId),
    ["c-1", "c-omp"],
  );
  assert.deepEqual(
    tree[0]!.childNodes[0]!.children.map((c) => c.sessionId),
    ["gc-1"],
  );
  assert.equal(childGroupLabel(tree[0]!.children, 2), "2 子会话");
  assert.equal(
    childGroupLabel(
      [
        child,
        makeSession({ sessionId: "sa-1", parentSessionId: "p-1", sessionOrigin: "subagent" }),
      ],
      2,
    ),
    "1 子会话 · 1 子代理",
  );
  assert.equal(tree[1]!.row.sessionId, "orph-1");
  assert.equal(tree[2]!.row.sessionId, "c-peer");
});

test("groupOrphanThreadedEntries groups sibling orphans sharing a missing parent while leaving singletons flat", () => {
  const s1 = makeSession({
    tool: "antigravity",
    sessionId: "c-1",
    parentSessionId: "missing-root",
    parentTool: "antigravity",
    parentTitle: "Host Parent",
    sessionOrigin: "subsession",
  });
  const s2 = makeSession({
    tool: "omp",
    sessionId: "c-2",
    parentSessionId: "missing-root",
    parentTool: "antigravity",
    sessionOrigin: "subagent",
  });
  const single = makeSession({
    sessionId: "solo",
    parentSessionId: "other-missing",
    sessionOrigin: "subagent",
  });

  const grouped = groupOrphanThreadedEntries(buildThreadedSessionEntries([s1, s2, single]));
  assert.equal(grouped.length, 2);
  assert.equal(grouped[0]!.kind, "orphan-group");
  if (grouped[0]!.kind === "orphan-group") {
    assert.equal(grouped[0]!.parentTool, "antigravity");
    assert.equal(grouped[0]!.parentTitle, "Host Parent");
    assert.equal(grouped[0]!.entries.length, 2);
  }
  assert.equal(grouped[1]!.kind, "thread");
});

test("groupOrphanThreadedEntries groups Kettu sandbox orphans with plain antigravity siblings under one missing parent", () => {
  const plain = makeSession({
    tool: "antigravity",
    sessionId: "c-plain",
    parentSessionId: "missing-root",
    parentTool: "antigravity",
    sessionOrigin: "subsession",
  });
  const sandbox = makeSession({
    tool: "antigravity@kettu:x",
    sessionId: "c-kettu",
    parentSessionId: "missing-root",
    parentTool: "antigravity",
    sessionOrigin: "subsession",
  });

  const grouped = groupOrphanThreadedEntries(buildThreadedSessionEntries([plain, sandbox]));
  assert.equal(grouped.length, 1);
  assert.equal(grouped[0]!.kind, "orphan-group");
  if (grouped[0]!.kind === "orphan-group") {
    assert.equal(grouped[0]!.parentTool, "antigravity");
    assert.deepEqual(
      grouped[0]!.entries.map((e) => e.row.sessionId).sort(),
      ["c-kettu", "c-plain"],
    );
  }
});

test("buildThreadedSessionEntries links cross-tool child when parent is a Kettu sandbox tool key", () => {
  const sandboxParent = makeSession({
    tool: "antigravity@kettu:antigravity~agent",
    toolLabel: "学生号",
    sessionId: "p-sandbox",
    sessionScope: "C:\\Users\\u\\.kettu\\agents\\antigravity~agent\\.gemini\\antigravity-cli",
    title: "Sandbox Root",
  });
  const childWithBaseParentTool = makeSession({
    tool: "omp",
    sessionId: "c-omp-1",
    parentSessionId: "p-sandbox",
    parentTool: "antigravity",
    hostLinked: true,
    sessionOrigin: "subsession",
    title: "Cross-tool Child",
  });
  const tree = buildThreadedSessionEntries([sandboxParent, childWithBaseParentTool]);
  assert.equal(tree.length, 1);
  assert.equal(tree[0]!.row.sessionId, "p-sandbox");
  assert.deepEqual(
    tree[0]!.children.map((c) => c.sessionId),
    ["c-omp-1"],
  );
});
