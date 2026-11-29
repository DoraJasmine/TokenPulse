"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

// Isolated DB + bucket dir for this test file (run-tests.js disables the
// store globally; here we opt back in with explicit tmp paths).
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dora-usage-home-"));
process.env.DORAMONITOR_DB = path.join(tmp, "test.db");
process.env.DORAMONITOR_BUCKETS_DIR = path.join(tmp, "buckets");

const store = require("../src/store");
const { priceForCell } = require("../src/pricing");

function rec(tool, overrides = {}) {
  return {
    tool,
    time: Date.now() - 3600_000,
    model: "k2",
    modelDisplay: "Kimi K2",
    modelResolved: "kimi-k2",
    inputOther: 100,
    output: 50,
    inputCacheRead: 200,
    inputCacheCreation: 25,
    credits: 0,
    session: "s1",
    ...overrides,
  };
}

const NOW = Date.now();
const KIMI_RECORDS = [
  rec("kimi-code", { session: "s1", time: NOW - 3600_000 }),
  rec("kimi-code", { session: "s1", time: NOW - 7200_000, model: "k2" }), // 同会话去重
  rec("kimi-code", { session: "s2", time: NOW - 3 * 86400_000 }),
  rec("kimi-code", { session: null, time: NOW - 3 * 86400_000, model: "gpt-x", modelResolved: "gpt-x" }),
];
const CODEX_RECORDS = [
  rec("codex", { session: "c1", time: NOW - 5400_000, model: "gpt-6", modelResolved: "gpt-6", inputOther: 10, output: 5 }),
];

test("usage-home: usageQuery exposes per-tool rows, sessions and cache savings", () => {
  assert.ok(store.open(), "store should open on node:sqlite-capable runtime");
  const r1 = store.ingestTool({ tool: "kimi-code", home: path.join(tmp, "kimi"), records: KIMI_RECORDS, events: [], force: true });
  const r2 = store.ingestTool({ tool: "codex", home: path.join(tmp, "codex"), records: CODEX_RECORDS, events: [], force: true });
  assert.ok(r1.ok && r2.ok, `ingest ok: ${r1.error || ""} / ${r2.error || ""}`);

  const q = store.usageQuery({ startDay: null, endDay: null, tool: "all", workspace: "all", model: "all" });

  // tools: id + aggregation, sorted by tokens desc
  const tools = q.tools || [];
  assert.ok(tools.length >= 2, "two tools present");
  const kimi = tools.find((t) => t.tool === "kimi-code");
  const codex = tools.find((t) => t.tool === "codex");
  assert.ok(kimi && codex, "tool ids attached to rows");
  assert.strictEqual(kimi.totalTokens > codex.totalTokens, true, "sorted by tokens desc");
  assert.strictEqual(kimi.totalTokens, KIMI_RECORDS.reduce((a, r) => a + r.inputOther + r.output + r.inputCacheRead + r.inputCacheCreation, 0));
  assert.strictEqual(codex.cacheSavedCny >= 0, true, "savings field present on tool rows");

  // sessions: distinct ids per tool, null sessions skipped
  assert.deepStrictEqual(q.sessions, { total: 3, byTool: { "kimi-code": 2, codex: 1 } });

  // cache savings = Σ cr × (input − cacheHit)/1e6 on the resolved price
  const price = priceForCell("kimi-k2", "std", { fxRate: 6.67 });
  const kimiCr = KIMI_RECORDS.reduce((a, r) => a + (r.inputCacheRead || 0), 0);
  const expectedKimiSaved = (kimiCr * (price.input - price.cacheHit)) / 1e6;
  assert.ok(
    Math.abs(kimi.cacheSavedCny - expectedKimiSaved) < 0.01,
    `kimi savings ${kimi.cacheSavedCny} ≈ ${expectedKimiSaved}`
  );
  assert.strictEqual(q.totals.cacheSavedCny > 0, true, "totals carry savings");

  // dailyByTool: continuous zero-filled dates aligned across series
  const dbt = q.dailyByTool;
  assert.ok(dbt.dates.length >= 4, "dates span first record day..today");
  assert.strictEqual(dbt.totals.length, dbt.dates.length, "totals aligned");
  for (const s of dbt.series) {
    assert.strictEqual(s.values.length, dbt.dates.length, `series ${s.key} aligned`);
    assert.strictEqual(s.valuesCost.length, dbt.dates.length, `series ${s.key} cost aligned`);
  }
  const sumSeries = dbt.series.reduce((a, s) => a + s.values.reduce((x, y) => x + y, 0), 0);
  assert.strictEqual(sumSeries, q.totals.totalTokens, "series sum equals totalTokens");
});

test("usage-home: today window fills hourly labels from local midnight", () => {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  const sinceMs = start.getTime();
  const q = store.usageQuery({
    startDay: null,
    endDay: null,
    tool: "all",
    workspace: "all",
    model: "all",
    sinceMs,
  });
  assert.ok(q.hourlyByTool?.labels?.length >= 1, "today hourly labels present");
  assert.ok(q.hourlyByModel?.labels?.length === q.hourlyByTool.labels.length, "model hourly shares axis");
  const first = q.hourlyByTool.labels[0];
  assert.ok(/\d{2}-\d{2} 00:00/.test(first) || q.hourlyByTool.labels.length === 1, "axis starts near midnight or single current hour");
});

test("usage-home: rolling 24h window filters by record time and fills hourly series", () => {
  const sinceMs = NOW - 24 * 3600_000;
  const q = store.usageQuery({ startDay: null, endDay: null, tool: "all", workspace: "all", model: "all", sinceMs });

  // 只含 24h 内的记录:kimi 2 条 + codex 1 条;3 天前的两条被排除
  assert.strictEqual(q.totals.requests, 3, "only in-window records counted");
  assert.strictEqual(q.sessions.total, 2, "in-window sessions only");

  // hourly:带 day/label,按时间升序
  assert.ok(q.hourly.length >= 1, "hourly rows filled for rolling window");
  for (const h of q.hourly) {
    assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(h.day), "hourly row carries day");
    assert.ok(/\d{2}-\d{2} \d{2}:00/.test(h.label), "hourly row carries MM-DD HH:00 label");
  }

  // hourlyByTool 与 hourly label 对齐
  const hbt = q.hourlyByTool;
  assert.ok(hbt && hbt.labels.length === q.hourly.length, "labels aligned");
  const sumHourly = hbt.series.reduce((a, s) => a + s.values.reduce((x, y) => x + y, 0), 0);
  assert.strictEqual(sumHourly, q.totals.totalTokens, "hourly series sum equals window tokens");
});

test("usage-home: tool filter narrows tools/sessions/dailyByTool consistently", () => {
  const q = store.usageQuery({ startDay: null, endDay: null, tool: "codex", workspace: "all", model: "all" });
  assert.strictEqual(q.tools.length, 1);
  assert.strictEqual(q.tools[0].tool, "codex");
  assert.deepStrictEqual(q.sessions.byTool, { codex: 1 });
  assert.ok(q.dailyByTool.series.every((s) => s.key === "codex"), "series only codex");
  const sumSeries = q.dailyByTool.series.reduce((a, s) => a + s.values.reduce((x, y) => x + y, 0), 0);
  assert.strictEqual(sumSeries, q.totals.totalTokens, "filtered series sum equals totals");
});

test("usage-home: same modelResolved across tools merges into one models[] row with tools[]", () => {
  const shared = "shared-model-x";
  store.ingestTool({
    tool: "kimi-code",
    home: path.join(tmp, "kimi-shared"),
    records: [rec("kimi-code", { model: shared, modelResolved: shared, modelDisplay: "Shared X", session: "ms1", time: NOW - 1000 })],
    events: [],
    force: true,
  });
  store.ingestTool({
    tool: "codex",
    home: path.join(tmp, "codex-shared"),
    records: [rec("codex", { model: shared, modelResolved: shared, modelDisplay: "Shared X", session: "ms2", time: NOW - 2000, inputOther: 10, output: 5, inputCacheRead: 0, inputCacheCreation: 0 })],
    events: [],
    force: true,
  });
  const q = store.usageQuery({ startDay: null, endDay: null, tool: "all", workspace: "all", model: "all" });
  const row = (q.models || []).find((m) => m.modelResolved === shared || m.model === shared);
  assert.ok(row, "merged model row present");
  assert.deepStrictEqual([...row.tools].sort(), ["codex", "kimi-code"]);
  assert.ok(row.tools.includes(row.tool), "primary tool is one of tools[]");
  assert.ok(row.requests >= 2, "requests summed across tools");
});

test("usage-home: modelResolved merge is case-insensitive", () => {
  store.ingestTool({
    tool: "zcode",
    home: path.join(tmp, "zcode-case"),
    records: [rec("zcode", { model: "GLM-5.3-Flash", modelResolved: "GLM-5.3-Flash", modelDisplay: "GLM-5.3-Flash", session: "zc1", time: NOW - 3000 })],
    events: [],
    force: true,
  });
  store.ingestTool({
    tool: "dsh",
    home: path.join(tmp, "dsh-case"),
    records: [rec("dsh", { model: "gfmodel", modelResolved: "glm-5.3-flash", modelDisplay: "GLM-5.3-Flash", session: "dsh1", time: NOW - 4000, inputOther: 10, output: 5, inputCacheRead: 0, inputCacheCreation: 0 })],
    events: [],
    force: true,
  });
  const q = store.usageQuery({ startDay: null, endDay: null, tool: "all", workspace: "all", model: "all" });
  const matches = (q.models || []).filter(
    (m) => String(m.modelResolved || "").toLowerCase() === "glm-5.3-flash"
  );
  assert.strictEqual(matches.length, 1, "case variants merge to one row");
  assert.deepStrictEqual([...matches[0].tools].sort(), ["dsh", "zcode"]);
});
