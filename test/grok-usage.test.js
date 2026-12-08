"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const cursor = require("../src/tools/cursor");
const {
  readGrokSessionsUsage,
  splitOpenAiStyleUsage,
  invalidateGrokCache,
} = require("../src/grok-usage");
const {
  readGrokAuth,
  readCursorAuth,
  shouldFetchCursorCloud,
} = require("../src/cursor-usage");
const { peerMeasuredTokensByDayModel } = require("../src/wsl-peer");

function tmpDir(prefix = "doramonitor-grok-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeJwt(payload) {
  const h = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const b = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${h}.${b}.sig`;
}

test("grok-usage: splitOpenAiStyleUsage treats inputTokens as total input (inclusive of cachedRead)", () => {
  const s = splitOpenAiStyleUsage({
    inputTokens: 50054,
    outputTokens: 816,
    cachedReadTokens: 25728,
    cacheCreationTokens: 0,
    reasoningTokens: 552,
  });
  assert.deepEqual(s, {
    inputOther: 24326,
    output: 816,
    inputCacheRead: 25728,
    inputCacheCreation: 0,
  });
  assert.equal(s.inputOther + s.output + s.inputCacheRead + s.inputCacheCreation, 50870);

  // Clamps malformed cachedReadTokens > inputTokens without negative inputOther.
  const clamped = splitOpenAiStyleUsage({ inputTokens: 100, outputTokens: 20, cachedReadTokens: 500 });
  assert.deepEqual(clamped, { inputOther: 0, output: 20, inputCacheRead: 100, inputCacheCreation: 0 });
});

test("grok-usage: readGrokSessionsUsage parses turns, meta workspacePaths, and caches unchanged files", () => {
  invalidateGrokCache();
  const root = tmpDir();
  const sessId = "519f3be6-529e-4e8c-b00a-f434b6e3b7b5";
  const sessDir = path.join(root, "agent-host", "sessions", sessId);
  fs.mkdirSync(sessDir, { recursive: true });
  fs.writeFileSync(
    path.join(sessDir, "meta.json"),
    JSON.stringify({
      sessionId: sessId,
      workspacePaths: ["/home/dora/proj"],
      updatedAtMs: Date.parse("2026-12-07T08:37:26.755Z"),
    })
  );
  fs.writeFileSync(
    path.join(sessDir, "usage.json"),
    JSON.stringify({
      sessionId: sessId,
      updatedAt: "2026-12-07T08:37:26.761Z",
      session: {
        inputTokens: 50054,
        outputTokens: 816,
        cachedReadTokens: 25728,
        cacheCreationTokens: 0,
        totalTokens: 50870,
        modelCalls: 2,
        primaryModelId: "grok-4.7",
      },
      turns: [
        { turnNumber: 1, totalTokens: 0, inputTokens: 0, outputTokens: 0 },
        {
          turnNumber: 2,
          endedAt: "2026-12-07T08:37:26.761Z",
          turnId: "usage:turn-2",
          modelCalls: 2,
          modelUsage: {
            "grok-4.7": {
              inputTokens: 50054,
              outputTokens: 816,
              cachedReadTokens: 25728,
              cacheCreationTokens: 0,
            },
          },
        },
      ],
    })
  );

  // Fallback-to-session test when turns[] is empty.
  const sess2 = "619f3be6-0000-0000-0000-000000000002";
  const sess2Dir = path.join(root, "agent-host", "sessions", sess2);
  fs.mkdirSync(sess2Dir, { recursive: true });
  fs.writeFileSync(
    path.join(sess2Dir, "usage.json"),
    JSON.stringify({
      sessionId: sess2,
      updatedAt: "2026-12-07T09:00:00.000Z",
      session: {
        primaryModelId: "composer-2.5",
        modelCalls: 3,
        modelUsage: {
          "composer-2.5": { inputTokens: 1000, outputTokens: 200, cachedReadTokens: 400, cacheCreationTokens: 0 },
        },
      },
      turns: [],
    })
  );

  const first = readGrokSessionsUsage({ grokHomes: [root], settings: { fxRate: 7, customPrices: [] } });
  assert.equal(first.filesScanned, 2);
  assert.equal(first.filesReread, 2);
  assert.equal(first.records.length, 2);
  const r1 = first.records.find((r) => r.model === "grok-4.7");
  assert.equal(r1.tool, "cursor");
  assert.equal(r1.inputOther, 24326);
  assert.equal(r1.inputCacheRead, 25728);
  assert.equal(r1.output, 816);
  assert.equal(r1.requests, 2);
  assert.equal(r1.project, "/home/dora/proj");
  assert.equal(r1.costEstimated, false);
  assert.equal(r1.priceId, "grok-4.7");

  const r2 = first.records.find((r) => r.model === "composer-2.5");
  assert.equal(r2.inputOther, 600);
  assert.equal(r2.inputCacheRead, 400);
  assert.equal(r2.requests, 3);

  // Re-scan unchanged files uses stat cache (filesReread === 0).
  const second = readGrokSessionsUsage({ grokHomes: [root], settings: { fxRate: 7, customPrices: [] } });
  assert.equal(second.filesReread, 0);
  assert.equal(second.records.length, 2);
});

test("cursor.scan reconciles local usage.json + synced peer CLI tokens against cloud daily totals without double counting", () => {
  invalidateGrokCache();
  const root = tmpDir();
  const grokHomeDir = path.join(root, ".grok");
  const cacheDir = path.join(root, "remote-cache");
  const sessDir = path.join(grokHomeDir, "agent-host", "sessions", "s1");
  fs.mkdirSync(sessDir, { recursive: true });
  fs.mkdirSync(cacheDir, { recursive: true });

  // Local CLI recorded 50,870 tokens for grok-4.7 on 2026-12-07.
  fs.writeFileSync(
    path.join(sessDir, "usage.json"),
    JSON.stringify({
      sessionId: "s1",
      turns: [
        {
          turnNumber: 1,
          endedAt: "2026-12-07T08:37:26.000Z",
          modelCalls: 2,
          modelUsage: {
            "grok-4.7": { inputTokens: 50054, outputTokens: 816, cachedReadTokens: 25728 },
          },
        },
      ],
    })
  );

  // Peer WSL CLI reported 100,000 tokens (req: 4) for grok-4.7 and 50,000 (req: 0 cloud-only) for auto.
  fs.writeFileSync(
    path.join(cacheDir, "peer-wsl.json"),
    JSON.stringify({
      device: "peer-wsl",
      days: {
        "2026-12-07": {
          cursor: {
            "grok-4.7": { i: 40000, o: 10000, cr: 50000, cc: 0, req: 4 },
            auto: { i: 5000, o: 0, cr: 45000, cc: 0, req: 0 },
          },
        },
      },
    })
  );

  const peerMap = peerMeasuredTokensByDayModel("cursor", {
    remoteCacheDir: cacheDir,
    settings: { sync: { enabled: true, deviceName: "test-host" } },
  });
  assert.equal(peerMap.get("2026-12-07\u0000grok-4.7"), 100000);
  // Cloud-only peer entries (req: 0) are not treated as local measured CLI tokens.
  assert.equal(peerMap.get("2026-12-07\u0000auto"), undefined);

  const cacheFile = path.join(root, "cursor-usage.json");
  fs.writeFileSync(
    cacheFile,
    JSON.stringify({
      available: true,
      reason: null,
      fetchedAt: new Date().toISOString(),
      cells: [
        // 730,634 total -> deduct 50,870 local + 100,000 peer CLI = 579,764 residual
        { day: "2026-12-07", model: "grok-4.7", tokens: 730634 },
        // 40,000 total -> deduct 50,870 if it had been exceeded; test full deduction clamping -> residual 0 omitted
        { day: "2026-12-07", model: "composer-2.5", tokens: 2000 },
      ],
    })
  );

  const out = cursor.scan(path.join(root, "Cursor"), {
    cacheFile,
    grokHomes: [grokHomeDir],
    remoteCacheDir: cacheDir,
  });
  const grokRows = out.records.filter((r) => r.model === "grok-4.7");
  assert.equal(grokRows.length, 2);
  const exactRow = grokRows.find((r) => r.requests > 0);
  const residualRow = grokRows.find((r) => r.requests === 0);
  assert.equal(exactRow.inputOther + exactRow.output + exactRow.inputCacheRead, 50870);
  assert.equal(residualRow.inputOther + residualRow.inputCacheRead, 579764);
  assert.equal(out.records.filter((r) => r.model === "composer-2.5").length, 1);
});

test("cursor-usage: readGrokAuth & readCursorAuth fall back to ~/.grok/auth.json and enforce WSL cloud guard", () => {
  const root = tmpDir();
  const validJwt = makeFakeJwt({ sub: "grok|user_12345", exp: Math.floor(Date.now() / 1000) + 3600 });
  fs.writeFileSync(
    path.join(root, "auth.json"),
    JSON.stringify({
      "cursor::session": {
        key: validJwt,
        user_id: "grok|user_12345",
      },
    })
  );
  const auth = readGrokAuth(root);
  assert.equal(auth.jwt, validJwt);
  assert.equal(auth.userId, "user_12345");

  const fallbackAuth = readCursorAuth(path.join(root, "no-desktop"), { grokDir: root });
  assert.equal(fallbackAuth.userId, "user_12345");

  // Expired token rejects cleanly
  const expiredJwt = makeFakeJwt({ sub: "grok|user_12345", exp: Math.floor(Date.now() / 1000) - 60 });
  fs.writeFileSync(
    path.join(root, "auth.json"),
    JSON.stringify({ "cursor::session": { key: expiredJwt, user_id: "user_12345" } })
  );
  assert.throws(() => readGrokAuth(root), /expired/i);

  if (process.platform === "win32") {
    assert.equal(shouldFetchCursorCloud({ isWsl: true }), true);
  } else {
    assert.equal(shouldFetchCursorCloud({ isWsl: false }), true);
    assert.equal(shouldFetchCursorCloud({ isWsl: true }), false);
  }
});

test("store: cursor cacheAssumed distinguishes exact usage.json rows from cloud residual rows", () => {
  const dir = tmpDir();
  const dbPath = path.join(dir, "test.db");
  const store = require("../src/store");
  assert.equal(store.open(dbPath), true);

  store.ingestTool({
    tool: "cursor",
    home: dir,
    force: true,
    records: [
      {
        tool: "cursor",
        time: Date.parse("2026-12-07T10:00:00.000Z"),
        model: "grok-4.7",
        modelDisplay: "grok-4.7",
        modelResolved: "grok-4.7",
        inputOther: 24326,
        output: 816,
        inputCacheRead: 25728,
        inputCacheCreation: 0,
        requests: 2,
        costCny: 0.5,
        costEstimated: false,
      },
      {
        tool: "cursor",
        time: new Date(2026, 11, 7, 0, 0, 0, 0).getTime(),
        model: "auto",
        modelDisplay: "auto",
        modelResolved: "auto",
        inputOther: 100,
        output: 0,
        inputCacheRead: 900,
        inputCacheCreation: 0,
        requests: 0,
        costCny: 0.01,
        costEstimated: true,
      },
    ],
    events: [],
  });

  const q = store.usageQuery({ startDay: "2026-12-07", endDay: "2026-12-07" });
  const grokModel = q.models.find((m) => m.model === "grok-4.7");
  const autoModel = q.models.find((m) => m.model === "auto");
  assert.equal(grokModel.cacheAssumed, false);
  assert.equal(autoModel.cacheAssumed, true);
  assert.equal(q.tools.find((t) => t.tool === "cursor").cacheAssumed, true);

  // When only exact CLI rows remain, tool row is also cacheAssumed=false
  store.ingestTool({
    tool: "cursor",
    home: dir,
    force: true,
    records: [
      {
        tool: "cursor",
        time: Date.parse("2026-12-07T10:00:00.000Z"),
        model: "grok-4.7",
        modelDisplay: "grok-4.7",
        modelResolved: "grok-4.7",
        inputOther: 24326,
        output: 816,
        inputCacheRead: 25728,
        inputCacheCreation: 0,
        requests: 2,
        costCny: 0.5,
        costEstimated: false,
      },
    ],
    events: [],
  });
  const qExactOnly = store.usageQuery({ startDay: "2026-12-07", endDay: "2026-12-07" });
  assert.equal(qExactOnly.tools.find((t) => t.tool === "cursor").cacheAssumed, false);
  assert.equal(qExactOnly.models.find((m) => m.model === "grok-4.7").cacheAssumed, false);

  const recs = store.recordsPage({ tool: "cursor", limit: 10 });
  assert.equal(recs.rows[0].cacheAssumed, false);
  store.close();
});
