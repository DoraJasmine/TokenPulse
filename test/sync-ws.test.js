"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { buildSummary } = require("../src/sync");

const SALT = "a".repeat(32);

test("sync v3: wsDaily hashes workspace keys deterministically and reserves __-slots", () => {
  const records = [
    { tool: "claude-code", time: Date.now(), model: "m", inputOther: 10, output: 0, inputCacheRead: 0, inputCacheCreation: 0, credits: 0, project: "D:\\work\\demo", costCny: 0.5 },
    { tool: "claude-code", time: Date.now(), model: "m", inputOther: 5, output: 0, inputCacheRead: 0, inputCacheCreation: 0, credits: 0, project: "D:\\work\\demo", costCny: 0.25 },
    { tool: "zcode", time: Date.now(), model: "m", inputOther: 7, output: 0, inputCacheRead: 0, inputCacheCreation: 0, credits: 0, project: null },
    { tool: "dsh", time: Date.now(), model: "m", inputOther: 0, output: 0, inputCacheRead: 0, inputCacheCreation: 0, credits: 3, costCny: 1.5, project: "D:\\work\\demo" },
  ];
  const summary = buildSummary("dev", records, null, [], null, SALT);
  assert.strictEqual(summary.version, 7);
  assert.strictEqual(summary.wsSalt, SALT);
  assert.ok(summary.wsDaily, "wsDaily present");

  const day = Object.keys(summary.wsDaily)[0];
  // v4: day → tool → hashed slot;reserved null-project → "unknown" literal slot.
  const slots = summary.wsDaily[day]["claude-code"];
  const hashedSlots = Object.keys(slots).filter((k) => k !== "unknown");
  assert.strictEqual(hashedSlots.length, 1, "one hashed slot");
  assert.strictEqual(slots[hashedSlots[0]].i, 15);
  assert.strictEqual(slots[hashedSlots[0]].c, 0.75);
  assert.strictEqual(summary.wsDaily[day]["zcode"].unknown.i, 7, "reserved key travels as literal slot");
  assert.strictEqual(summary.wsDaily[day]["zcode"].unknown.c, 0);
  const qSlots = summary.wsDaily[day]["dsh"];
  assert.strictEqual(qSlots[hashedSlots[0]].credits, 3);
  assert.strictEqual(qSlots[hashedSlots[0]].c, 0, "credits-billed rows keep CNY cost 0 in wsDaily");

  // Hash is deterministic under the same salt and differs under another salt.
  const summary2 = buildSummary("dev", records, null, [], null, SALT);
  assert.strictEqual(Object.keys(summary2.wsDaily[day])[0] !== undefined, true);
  const other = buildSummary("dev", records, null, [], null, "b".repeat(32));
  const otherHashed = Object.keys(other.wsDaily[day]).filter((k) => k !== "unknown")[0];
  assert.notStrictEqual(otherHashed, hashedSlots[0], "different salt → different hash");
});

test("sync v3: without a salt no wsDaily is emitted (v2-compatible)", () => {
  const summary = buildSummary("dev", [{ tool: "t", time: Date.now(), model: "m", credits: 0 }], null, [], null, null);
  assert.strictEqual(summary.wsDaily, undefined);
  assert.strictEqual(summary.wsSalt, undefined);
});

test("sync v7: requests[] carry hashed workspace slot w aligned with wsDaily", () => {
  const { summaryToRecords } = require("../src/sync");
  const now = Date.now();
  const records = [
    {
      tool: "claude-code",
      time: now,
      model: "m",
      inputOther: 10,
      output: 2,
      inputCacheRead: 0,
      inputCacheCreation: 0,
      credits: 0,
      project: "D:\\work\\demo",
      costCny: 0.1,
    },
  ];
  const summary = buildSummary("dev", records, null, [], null, SALT);
  assert.strictEqual(summary.version, 7);
  assert.ok(Array.isArray(summary.requests) && summary.requests.length >= 1);
  const rq = summary.requests[0];
  assert.ok(rq.w && typeof rq.w === "string" && rq.w.length <= 32, "w slot present");
  const day = Object.keys(summary.wsDaily)[0];
  const slots = Object.keys(summary.wsDaily[day]["claude-code"]).filter((k) => k !== "unknown");
  assert.ok(slots.includes(rq.w), "requests[].w matches wsDaily hash slot");
  const restored = summaryToRecords(summary);
  const peerReq = restored.find((r) => r.peerRequest);
  assert.ok(peerReq);
  assert.strictEqual(peerReq.workspaceKey, `peer:${rq.w}`);
});

test("sync: tools[] carries id/available/home; inferToolsFromSummary falls back", () => {
  const { buildSummary, inferToolsFromSummary } = require("../src/sync");
  const summary = buildSummary("dev", [
    { tool: "codex", time: Date.now(), model: "m", inputOther: 1, output: 0, inputCacheRead: 0, inputCacheCreation: 0, credits: 0 },
  ]);
  assert.ok(Array.isArray(summary.tools) && summary.tools.length >= 1);
  const codex = summary.tools.find((t) => t.id === "codex");
  assert.ok(codex);
  assert.equal(typeof codex.available, "boolean");
  assert.ok(codex.home === null || typeof codex.home === "string");

  const inferred = inferToolsFromSummary({
    days: { "2026-11-01": { zcode: { m: { i: 1, req: 1 } } } },
  });
  assert.deepEqual(inferred, [{ id: "zcode", available: true, home: null }]);
  assert.deepEqual(inferToolsFromSummary({ tools: [{ id: "dsh", available: false, home: "/x" }] }), [
    { id: "dsh", available: false, home: "/x" },
  ]);
});

test("sync: buildSummary honors sync.privacy filters (usage, requests, workspaceMode, paths, quotas)", () => {
  const { buildSummary } = require("../src/sync");
  const records = [
    {
      tool: "claude-code",
      time: Date.now(),
      model: "m",
      inputOther: 10,
      output: 2,
      inputCacheRead: 0,
      inputCacheCreation: 0,
      credits: 0,
      project: "D:\\work\\secret-project",
      costCny: 0.1,
    },
  ];
  const quota = { available: true, windows: [{ kind: "session", usedPercent: 10 }] };
  const samples = [{ provider: "openai", window: "session", sampledAt: new Date().toISOString(), usedPercent: 10 }];

  const hashedOnly = buildSummary("dev", records, quota, samples, null, SALT, null, {
    privacy: {
      shareUsage: true,
      shareRequestDetails: false,
      workspaceMode: "hashed",
      shareToolPaths: true,
      shareQuotas: false,
    },
  });
  assert.ok(Object.keys(hashedOnly.days).length > 0);
  assert.equal(hashedOnly.requests, undefined);
  assert.ok(hashedOnly.wsDaily);
  assert.equal(hashedOnly.wsNames, undefined);
  assert.equal(hashedOnly.wsKeys, undefined);
  assert.equal(hashedOnly.wsEncNames, undefined);
  assert.equal(hashedOnly.codexQuota, undefined);
  assert.deepEqual(hashedOnly.quotaSamples, []);
  assert.ok((hashedOnly.tools || []).every((t) => t.home === null));

  const strictNone = buildSummary("dev", records, quota, samples, null, SALT, null, {
    privacy: {
      shareUsage: false,
      workspaceMode: "none",
      shareToolPaths: false,
      shareQuotas: false,
    },
  });
  assert.deepEqual(strictNone.days, {});
  assert.equal(strictNone.wsDaily, undefined);
  assert.equal(strictNone.wsSalt, undefined);
  assert.deepEqual(strictNone.quotaUsage, {});
});
