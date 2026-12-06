"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

// Isolated DB + bucket dir for this test file (run-tests.js disables the
// store globally; here we opt back in with explicit tmp paths).
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dora-store-"));
process.env.DORAMONITOR_DB = path.join(tmp, "test.db");
process.env.DORAMONITOR_BUCKETS_DIR = path.join(tmp, "buckets");

const store = require("../src/store");
const { foldRecordInto, newBucket } = require("../src/buckets");
const { aggregateFromBuckets, aggregate } = require("../src/aggregate");

const HOME = path.join(tmp, "kimi-home");

function rec(overrides = {}) {
  return {
    tool: "kimi-code",
    time: Date.now() - 3600_000,
    model: "k2",
    modelDisplay: "Kimi K2",
    modelResolved: "kimi-k2",
    inputOther: 100,
    output: 50,
    inputCacheRead: 200,
    inputCacheCreation: 25,
    credits: 0,
    project: "D:\\code\\demo",
    session: "s1",
    ...overrides,
  };
}

const RECORDS = [
  rec(),
  rec({ time: Date.now() - 7200_000, model: "gpt-x", modelDisplay: "GPT X", modelResolved: "gpt-x", inputOther: 10, output: 5, project: "" }),
  rec({ time: Date.now() - 2 * 86400_000, inputCacheCreationShort: 30, inputCacheCreationLong: 70, project: "D:\\code\\demo" }),
  rec({ time: Date.now() - 2 * 86400_000, requests: 5, model: "gpt-x", modelResolved: "gpt-x", project: "" }),
];
const EVENTS = [
  { time: Date.now() - 3600_000, eventName: "WebSearch", tool: "kimi-code" },
  { time: Date.now() - 3600_000, eventName: "WebSearch", tool: "kimi-code" },
];

test("store: ingest + bucketView reproduces bucket-fold aggregation", () => {
  assert.ok(store.open(), "store should open on node:sqlite-capable runtime");
  const res = store.ingestTool({ tool: "kimi-code", home: HOME, records: RECORDS, events: EVENTS, force: true });
  assert.ok(res.ok, `ingest ok: ${res.error || ""}`);
  assert.strictEqual(res.rows, 4);

  // Reference: the same records folded the pre-store way.
  const ref = newBucket("(ref)", null);
  for (const r of RECORDS) foldRecordInto(ref, r);

  const viaStore = aggregateFromBuckets([store.bucketView()]);
  const viaFold = aggregateFromBuckets([ref]);
  for (const key of ["requests", "inputOther", "output", "inputCacheRead", "inputCacheCreation", "credits"]) {
    assert.strictEqual(viaStore.totals[key], viaFold.totals[key], `totals.${key}`);
  }
  // Priced equivalently (query-time priceForCell on both paths).
  assert.ok(Math.abs(viaStore.totals.costCny - viaFold.totals.costCny) < 1e-9, "costCny equivalence");
  assert.strictEqual(viaStore.models.length, viaFold.models.length);
  const storeModels = new Map(viaStore.models.map((m) => [m.model, m]));
  for (const m of viaFold.models) {
    const sm = storeModels.get(m.model);
    assert.ok(sm, `model ${m.model} present`);
    assert.strictEqual(sm.totalTokens, m.totalTokens, `model ${m.model} tokens`);
    assert.strictEqual(sm.costCny.toFixed(6), m.costCny.toFixed(6), `model ${m.model} cost`);
  }
});

test("store: unchanged fingerprint skips re-ingestion", () => {
  const first = store.ingestTool({ tool: "kimi-code", home: HOME, records: RECORDS, events: EVENTS });
  assert.strictEqual(first.skipped, true);
  const stats1 = store.stats();
  const changed = [...RECORDS, rec({ time: Date.now() - 60_000, inputOther: 7 })];
  const second = store.ingestTool({ tool: "kimi-code", home: HOME, records: changed, events: EVENTS });
  assert.ok(second.ok && !second.skipped);
  assert.strictEqual(second.rows, 5);
  assert.strictEqual(store.stats().records, stats1.records + 1);
});

test("store: usageQuery totals, workspace split and single-day hourly", () => {
  const q = store.usageQuery({ startDay: null, endDay: null, tool: "all", workspace: "all", model: "all" });
  // 3 local singles + 1 peer-style (requests:5) + 1 changed-row from test 2
  assert.strictEqual(q.totals.requests, 1 + 1 + 1 + 5 + 1);
  // rec() defaults: i+o+cr+cc = 100+50+200+25 = 375
  // RECORDS: 375 + (10+5+200+25=240) + 375 + 375 = 1365; 5th row: 7+50+200+25 = 282
  assert.strictEqual(q.totals.totalTokens, 1365 + 282);
  // Workspace split: D:\code\demo vs unknown
  const ws = new Map(q.workspaces.map((w) => [w.workspaceKey, w]));
  assert.ok(ws.has("D:\\code\\demo"), "cwd workspace present");
  assert.ok(ws.has("__unknown__"), "unknown workspace present");
  const demo = ws.get("D:\\code\\demo");
  assert.strictEqual(demo.totalTokens, 375 + 375 + 282); // r1 + r3 + 5th row (default project)
  assert.strictEqual(ws.get("__unknown__").totalTokens, 240 + 375); // r2 + r4 (empty project)

  // Single-day drill-down fills hourly
  const dayKeyToday = new Date(Date.now() - 3600_000);
  const yyyy = dayKeyToday.getFullYear();
  const mm = String(dayKeyToday.getMonth() + 1).padStart(2, "0");
  const dd = String(dayKeyToday.getDate()).padStart(2, "0");
  const single = store.usageQuery({
    startDay: `${yyyy}-${mm}-${dd}`,
    endDay: `${yyyy}-${mm}-${dd}`,
    singleDay: `${yyyy}-${mm}-${dd}`,
    tool: "all",
    workspace: "all",
    model: "all",
  });
  assert.ok(single.hourly.length > 0, "hourly filled for single day");
  assert.ok(single.hourly.every((h) => h.hour >= 0 && h.hour <= 23));
});

test("store: recordsPage filters and paginates", () => {
  const all = store.recordsPage({ limit: 2, offset: 0, tool: "all", workspace: "all", model: "all" });
  assert.strictEqual(all.rows.length, 2);
  assert.ok(all.total >= 5);
  assert.ok(all.rows[0].time >= all.rows[1].time, "newest first");
  const kimiOnly = store.recordsPage({ tool: "kimi-code", limit: 500, offset: 0, workspace: "all", model: "all" });
  assert.ok(kimiOnly.rows.every((r) => r.tool === "kimi-code"));
  const filtered = store.recordsPage({ tool: "kimi-code", workspace: "D:\\code\\demo", limit: 500, offset: 0, model: "all" });
  assert.ok(filtered.rows.every((r) => r.workspaceKey === "D:\\code\\demo"));
});

test("store: legacy import skips buckets whose source still exists", () => {
  const bucketsDir = process.env.DORAMONITOR_BUCKETS_DIR;
  const toolDir = path.join(bucketsDir, "dsh");
  fs.mkdirSync(toolDir, { recursive: true });

  const mkBucket = (source, day, tokens) => ({
    version: 3,
    tzOffset: new Date().getTimezoneOffset(),
    source,
    stamp: { mtimeMs: 1, size: 1 },
    usageDays: {
      [day]: {
        dsh: {
          "legacy-model": {
            display: "Legacy Model",
            pricingKey: "legacy-model",
            std: { i: tokens, o: 0, cr: 0, cc: 0, req: 2, estReq: 0, credits: 0 },
          },
        },
      },
    },
    eventDays: {},
  });

  // Source that no longer exists → imported.
  const goneDay = "2020-01-01";
  fs.writeFileSync(path.join(toolDir, "aaa.json"), JSON.stringify(mkBucket("sessions/gone/session/wire.jsonl", goneDay, 1000)));
  // Source that still exists → skipped (fresh scan covers it).
  const liveRel = path.join("sessions", "live", "wire.jsonl");
  const liveAbs = path.join(HOME, liveRel);
  fs.mkdirSync(path.dirname(liveAbs), { recursive: true });
  fs.writeFileSync(liveAbs, "{}");
  fs.writeFileSync(path.join(toolDir, "bbb.json"), JSON.stringify(mkBucket(liveRel, "2020-01-02", 5000)));

  const res = store.importLegacyBuckets([{ toolId: "dsh", home: HOME }]);
  assert.ok(res.ok, `legacy import ok: ${res.error || ""}`);
  assert.strictEqual(res.skippedExisting, 1);
  assert.strictEqual(res.missing, 1);

  const view = store.bucketView();
  const days = Object.keys(view.usageDays);
  assert.ok(days.includes(goneDay), "legacy day present in bucketView");
  assert.ok(!days.includes("2020-01-02"), "live-source bucket NOT imported");
  const legacyCell = view.usageDays[goneDay].dsh["legacy-model"].std;
  assert.strictEqual(legacyCell.i, 1000);

  // And the pre-store aggregate path consumes the view unchanged ("all":
  // the legacy day is 2020 — outside the default 30d calendar window).
  const agg = aggregateFromBuckets([view], { range: "all" });
  assert.ok(agg.totals.inputOther >= 1000);
  // aggregate() raw-records path is oblivious to legacy history by design.
  const raw = aggregate([], "all");
  assert.strictEqual(raw.totals.requests, 0);
});

test("store: workspaceOptions lists distinct keys", () => {
  const opts = store.workspaceOptions();
  const keys = new Set(opts.map((o) => o.workspaceKey));
  assert.ok(keys.has("D:\\code\\demo"));
  assert.ok(keys.has("__unknown__"));
});

test("store: migrations apply to the latest version and are idempotent", () => {
  assert.ok(store.open());
  assert.strictEqual(store.schemaVersion(), store.MIGRATIONS.length);
  // Reopen (same process) must not re-run or corrupt anything.
  assert.ok(store.open());
  assert.strictEqual(store.schemaVersion(), store.MIGRATIONS.length);
  assert.strictEqual(store.stats().records > 0, true);
});

test("record-schema: emptyRecord satisfies the declared contract", () => {
  const { validateRecord, emptyRecord } = require("../src/record-schema");
  const empty = emptyRecord("kimi-code");
  assert.strictEqual(empty.tool, "kimi-code");
  assert.strictEqual(empty.device, "local");
  const check = validateRecord(empty);
  assert.ok(check.ok, check.errors.join("; "));
});

test("store: malformed records are skipped and counted at the ingest boundary", () => {
  const bad = [rec({ time: Date.now(), inputOther: "oops" })];
  const res = store.ingestTool({ tool: "kimi-code", home: HOME, records: bad, events: [], force: true });
  assert.ok(res.ok);
  assert.strictEqual(res.rows, 0);
  assert.strictEqual(res.invalid, 1);
  // Restore the canonical set so other tests see consistent state.
  store.ingestTool({ tool: "kimi-code", home: HOME, records: RECORDS, events: EVENTS, force: true });
});

test("workspaces: Windows drive paths merge across casing and slash variants while preserving POSIX", () => {
  const { normalizeWorkspace } = require("../src/workspaces");
  assert.deepStrictEqual(normalizeWorkspace("antigravity", { project: "d:/DoraMonitor" }), {
    workspaceKey: "D:\\DoraMonitor",
    workspaceName: "DoraMonitor",
  });
  assert.deepStrictEqual(normalizeWorkspace("antigravity", { project: "D:/DoraMonitor/" }), {
    workspaceKey: "D:\\DoraMonitor",
    workspaceName: "DoraMonitor",
  });
  assert.deepStrictEqual(normalizeWorkspace("kimi-code", { project: "D:\\DoraMonitor" }), {
    workspaceKey: "D:\\DoraMonitor",
    workspaceName: "DoraMonitor",
  });
  assert.deepStrictEqual(normalizeWorkspace("antigravity", { project: "/home/alice/repos/demo-app" }), {
    workspaceKey: "/home/alice/repos/demo-app",
    workspaceName: "demo-app",
  });
});

test("workspaces: .orca/bots dirs get an (Orca) display suffix", () => {
  const { normalizeWorkspace } = require("../src/workspaces");
  assert.deepStrictEqual(normalizeWorkspace("antigravity", { project: "/home/dora/.orca/bots/carbon" }), {
    workspaceKey: "/home/dora/.orca/bots/carbon",
    workspaceName: "carbon (Orca)",
  });
  // Windows-style separators match too.
  assert.deepStrictEqual(normalizeWorkspace("codex", { project: "C:\\Users\\dora\\.orca\\bots\\a" }), {
    workspaceKey: "C:\\Users\\dora\\.orca\\bots\\a",
    workspaceName: "a (Orca)",
  });
  // Plain project dirs are untouched, and the suffix never doubles up.
  assert.deepStrictEqual(normalizeWorkspace("antigravity", { project: "/home/dora/carbon" }), {
    workspaceKey: "/home/dora/carbon",
    workspaceName: "carbon",
  });
  assert.deepStrictEqual(normalizeWorkspace("antigravity", { project: "/home/dora/.orca/bots/carbon (Orca)" }), {
    workspaceKey: "/home/dora/.orca/bots/carbon (Orca)",
    workspaceName: "carbon (Orca)",
  });
});

test("workspaces: kimi wm_<uuid> session dirs resolve like wd_* ids", () => {
  const { normalizeWorkspace } = require("../src/workspaces");
  const wmId = "wm_b3e7b7bc-c3d3-42c5-bed8-1a01df213555";
  // Without a kimi home the raw id falls through unchanged.
  assert.deepStrictEqual(normalizeWorkspace("kimi-code", { project: wmId }), {
    workspaceKey: wmId,
    workspaceName: wmId,
  });
  // With a home, the session state.json cwd becomes the real workspace.
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "dora-wmhome-"));
  const sessDir = path.join(fakeHome, "sessions", wmId, "session_x1");
  fs.mkdirSync(sessDir, { recursive: true });
  fs.writeFileSync(path.join(sessDir, "state.json"), JSON.stringify({ cwd: "/home/dora/lyfLearn/3dGS/compareExp" }));
  assert.deepStrictEqual(normalizeWorkspace("kimi-code", { project: wmId }, fakeHome), {
    workspaceKey: "/home/dora/lyfLearn/3dGS/compareExp",
    workspaceName: "compareExp",
  });
});

test("usageQuery: custom [sinceMs, untilMs) window is exact to the minute and stays day-granular when long", () => {
  assert.ok(store.open());
  const cHome = path.join(tmp, "custom-window-home");
  const at = (d, h, m) => new Date(2026, 10, d, h, m, 0, 0).getTime();
  const mk = (time, model, inputOther, nativeId) =>
    rec({ tool: "codex", time, model, modelResolved: model, inputOther, output: 1, session: `s-${nativeId}`, nativeId });
  const ingest = (records) => store.ingestTool({ tool: "codex", home: cHome, records, events: [], force: true });
  assert.ok(ingest([mk(at(23, 10, 0), "cw-early", 100, "a"), mk(at(25, 14, 30), "cw-mid", 200, "b"), mk(at(25, 18, 0), "cw-late", 400, "c")]).ok);
  try {
    const sinceMs = at(25, 0, 0);
    const untilMs = at(25, 16, 0);
    const q = store.usageQuery({ startDay: "2026-11-25", endDay: "2026-11-25", tool: "codex", sinceMs, untilMs });
    assert.strictEqual(q.totals.requests, 1);
    assert.strictEqual(q.totals.inputOther, 200);
    assert.deepStrictEqual(q.models.map((m) => m.model), ["cw-mid"]);
    // 短窗口(<=48h)按小时补零：00:00..15:00 共 16 个小时点
    assert.strictEqual(q.hourly.length, 16);

    // 长窗口(>48h)保持按天，不展开成成百上千个小时点
    const long = store.usageQuery({
      startDay: "2026-11-20", endDay: "2026-11-26", tool: "codex", sinceMs: at(20, 0, 0), untilMs: at(27, 0, 0),
    });
    assert.strictEqual(long.totals.requests, 3);
    assert.strictEqual(long.hourly.length, 0);
    assert.deepStrictEqual(long.daily.map((d) => d.date), ["2026-11-23", "2026-11-25"]);
  } finally {
    ingest([]); // 清理，避免影响同文件后续用例
  }
});

test("store: sessionTokenLookup aggregates per session with suffix match and invalidates on ingest", () => {
  assert.ok(store.open());
  const sHome = path.join(tmp, "session-tok-home");
  const uuid = "11112222-3333-4444-8555-666677778888";
  const ingest = (records) =>
    store.ingestTool({ tool: "codex", home: sHome, records, events: [], force: true });
  assert.ok(
    ingest([
      rec({ tool: "codex", time: Date.now() - 1000, model: "gpt-5", modelResolved: "gpt-5", inputOther: 120, output: 30, inputCacheRead: 50, inputCacheCreation: 0, session: uuid, nativeId: "t1" }),
      rec({ tool: "codex", time: Date.now(), model: "gpt-5", modelResolved: "gpt-5", inputOther: 80, output: 20, inputCacheRead: 0, inputCacheCreation: 10, session: uuid, nativeId: "t2" }),
    ]).ok
  );
  try {
    const lookup1 = store.sessionTokenLookup();
    assert.ok(lookup1);
    const exact = lookup1("codex", uuid);
    assert.deepStrictEqual(exact, {
      input: 200,
      output: 50,
      cacheRead: 50,
      cacheWrite: 10,
      total: 310,
      requests: 2,
    });
    const suffix = lookup1("codex", `rollout-2026-12-06T12-00-00-${uuid}`);
    assert.strictEqual(suffix.total, 310);

    // Re-ingest updates cache automatically
    assert.ok(
      ingest([
        rec({ tool: "codex", time: Date.now(), model: "gpt-5", modelResolved: "gpt-5", inputOther: 500, output: 100, inputCacheRead: 0, inputCacheCreation: 0, session: uuid, nativeId: "t3" }),
      ]).ok
    );
    const lookup2 = store.sessionTokenLookup();
    assert.strictEqual(lookup2("codex", uuid).total, 600);
  } finally {
    ingest([]);
  }
});
