"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dora-review-reg-"));
process.env.DORAMONITOR_DB = path.join(tmp, "review.db");
process.env.DORAMONITOR_BUCKETS_DIR = path.join(tmp, "buckets");

const store = require("../src/store");
const { applyAssumedCacheToAggregate, collectAssumedDeltaByTool } = require("../src/assumed-cache");
const { mergePeerUsage, mergePeerRequestDetail, mergeRecordsPage } = require("../src/usage-merge");
const { aggregate, aggregateByTool, aggregateFromBuckets, dayKey } = require("../src/aggregate");
const { bucketFromRecords } = require("../src/buckets");
const { toolMeta } = require("../src/tools/base");
const { costForUsage, priceForCell } = require("../src/pricing");
const { resolveDeviceScope } = require("../src/list-filter");
const { fetchQuota } = require("../src/quota");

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
    session: "s1",
    ...overrides,
  };
}

test("regression: store usageQuery credits are not double-counted on models[]", () => {
  assert.ok(store.open());
  const now = Date.now();
  const res = store.ingestTool({
    tool: "omp",
    home: path.join(tmp, "omp-credits"),
    records: [
      rec({ tool: "omp", time: now - 1000, model: "omp-pro", modelResolved: "omp-pro", inputOther: 0, output: 0, inputCacheRead: 0, inputCacheCreation: 0, credits: 2.5, session: "o1" }),
      rec({ tool: "omp", time: now - 2000, model: "omp-pro", modelResolved: "omp-pro", inputOther: 0, output: 0, inputCacheRead: 0, inputCacheCreation: 0, credits: 1.5, session: "o2" }),
    ],
    events: [],
    force: true,
  });
  assert.ok(res.ok);
  const q = store.usageQuery({ startDay: null, endDay: null, tool: "omp", workspace: "all", model: "all" });
  assert.equal(q.totals.credits, 4);
  assert.equal(q.models.length, 1);
  assert.equal(q.models[0].credits, 4, "models[].credits must equal sum of record credits, not 2x");
});

test("regression: store perRange single-scan matches separate range queries incl. cacheSavedCny", () => {
  assert.ok(store.open());
  const now = Date.now();
  const res = store.ingestTool({
    tool: "kimi-code",
    home: path.join(tmp, "kimi-perrange"),
    records: [
      rec({ time: now - 1000, inputOther: 1000, output: 200, inputCacheRead: 5000, session: "pr1" }),
      rec({ time: now - 3 * 86400_000, inputOther: 2000, output: 300, inputCacheRead: 8000, session: "pr2" }),
      rec({ time: now - 15 * 86400_000, inputOther: 3000, output: 400, inputCacheRead: 12000, session: "pr3" }),
      rec({ time: now - 60 * 86400_000, inputOther: 4000, output: 500, inputCacheRead: 16000, session: "pr4" }),
    ],
    events: [],
    force: true,
  });
  assert.ok(res.ok);
  const full = store.usageQuery({ startDay: null, endDay: null, tool: "kimi-code", workspace: "all", model: "all", perRange: true });
  const dayStart = (days) => (days ? dayKey(now - (days - 1) * 86400_000) : null);
  for (const [key, start] of [["today", dayKey(now)], ["7d", dayStart(7)], ["30d", dayStart(30)], ["all", null]]) {
    const single = store.usageQuery({ startDay: start, endDay: null, tool: "kimi-code", workspace: "all", model: "all" });
    assert.equal(full.perRange[key].totalTokens, single.totals.totalTokens, `${key} totalTokens`);
    assert.ok(Math.abs(full.perRange[key].costCny - single.totals.costCny) < 1e-9, `${key} costCny`);
    assert.ok(Math.abs(full.perRange[key].cacheSavedCny - single.totals.cacheSavedCny) < 1e-9, `${key} cacheSavedCny`);
  }
});

test("regression: store singleDay hourly applies assumed-cache rewrite consistently with totals", () => {
  assert.ok(store.open());
  const now = new Date();
  now.setHours(12, 0, 0, 0);
  const d = dayKey(now.getTime());
  const r = store.ingestTool({
    tool: "dsh",
    home: path.join(tmp, "dsh-single"),
    records: [
      rec({
        tool: "dsh",
        time: now.getTime() - 3600_000,
        model: "kimi-k3",
        modelResolved: "kimi-k3",
        inputOther: 4_000_000,
        output: 10_000,
        inputCacheRead: 0,
        inputCacheCreation: 0,
        session: "sd1",
      }),
      rec({
        tool: "dsh",
        time: now.getTime(),
        model: "kimi-k3",
        modelResolved: "kimi-k3",
        inputOther: 2_000_000,
        output: 5_000,
        inputCacheRead: 0,
        inputCacheCreation: 0,
        session: "sd2",
      }),
    ],
    events: [],
    force: true,
  });
  assert.ok(r.ok);
  const q = store.usageQuery({ startDay: d, endDay: d, singleDay: d, tool: "dsh", workspace: "all", model: "all" });
  assert.equal(q.models[0].cacheAssumed, true);
  assert.equal(q.hourly.length, 2);
  const hourlyCost = q.hourly.reduce((s, h) => s + h.costCny, 0);
  const hourlySaved = q.hourly.reduce((s, h) => s + h.cacheSavedCny, 0);
  assert.ok(Math.abs(hourlyCost - q.totals.costCny) < 1e-9, `hourly cost ${hourlyCost} === totals ${q.totals.costCny}`);
  assert.ok(Math.abs(hourlySaved - q.totals.cacheSavedCny) < 1e-9, `hourly saved ${hourlySaved} === totals ${q.totals.cacheSavedCny}`);
});

test("regression: store migration v5 deduplicates legacy (tool, sig) and enforces uniqueness while keeping distinct nativeId rows", () => {
  const migDbPath = path.join(tmp, "mig-v5.db");
  const raw = new DatabaseSync(migDbPath);
  raw.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE usage_records (
      id INTEGER PRIMARY KEY, tool TEXT NOT NULL, time INTEGER NOT NULL, day TEXT NOT NULL, hour INTEGER NOT NULL,
      device TEXT, workspace_key TEXT NOT NULL DEFAULT '__unknown__', workspace_name TEXT,
      model TEXT, model_display TEXT, model_resolved TEXT, model_provider TEXT, rate_key TEXT NOT NULL DEFAULT 'std',
      i INTEGER NOT NULL DEFAULT 0, o INTEGER NOT NULL DEFAULT 0, cr INTEGER NOT NULL DEFAULT 0, cc INTEGER NOT NULL DEFAULT 0,
      cs INTEGER, cl INTEGER, req INTEGER NOT NULL DEFAULT 1, est_req INTEGER NOT NULL DEFAULT 0,
      credits REAL NOT NULL DEFAULT 0, price_id TEXT, cost_estimated INTEGER NOT NULL DEFAULT 0,
      session TEXT, sig TEXT NOT NULL, latency_ms INTEGER, first_token_ms INTEGER, duration_ms INTEGER, native_id TEXT
    );
    CREATE TABLE event_counts (tool TEXT NOT NULL, day TEXT NOT NULL, name TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (tool, day, name));
    CREATE TABLE usage_daily_legacy (day TEXT NOT NULL, tool TEXT NOT NULL, model TEXT NOT NULL, rate_key TEXT NOT NULL, display TEXT, pricing_key TEXT, i INTEGER NOT NULL DEFAULT 0, o INTEGER NOT NULL DEFAULT 0, cr INTEGER NOT NULL DEFAULT 0, cc INTEGER NOT NULL DEFAULT 0, cs INTEGER, cl INTEGER, req INTEGER NOT NULL DEFAULT 0, est_req INTEGER NOT NULL DEFAULT 0, credits REAL NOT NULL DEFAULT 0, PRIMARY KEY (day, tool, model, rate_key));
    INSERT INTO usage_records (tool, time, day, hour, model, i, o, sig) VALUES ('zcode', 1000, '2026-11-28', 10, 'm1', 10, 5, 'dup-sig');
    INSERT INTO usage_records (tool, time, day, hour, model, i, o, sig) VALUES ('zcode', 1000, '2026-11-28', 10, 'm1', 10, 5, 'dup-sig');
    PRAGMA user_version = 4;
  `);
  raw.close();

  // Open via isolated migration check using a fresh subprocess or direct SQL replay of v5
  const prevDb = process.env.DORAMONITOR_DB;
  store.close();
  process.env.DORAMONITOR_DB = migDbPath;
  assert.ok(store.open(migDbPath));
  assert.equal(store.schemaVersion(), store.MIGRATIONS.length);
  assert.equal(store.toolRowCount("zcode"), 1, "duplicate (tool, sig) collapsed by migration v5");

  // Same-second records: identical without nativeId dedupes, distinct nativeId preserves both
  const ts = Date.now() - 5000;
  const ing = store.ingestTool({
    tool: "zcode",
    home: path.join(tmp, "zcode-sig"),
    records: [
      rec({ tool: "zcode", time: ts, inputOther: 50, output: 10, inputCacheRead: 0, inputCacheCreation: 0, nativeId: "zcode:1" }),
      rec({ tool: "zcode", time: ts, inputOther: 50, output: 10, inputCacheRead: 0, inputCacheCreation: 0, nativeId: "zcode:2" }),
      rec({ tool: "zcode", time: ts, inputOther: 50, output: 10, inputCacheRead: 0, inputCacheCreation: 0, nativeId: "zcode:2" }),
    ],
    events: [],
    force: true,
  });
  assert.ok(ing.ok);
  assert.equal(store.toolRowCount("zcode"), 2, "distinct nativeId kept; duplicate nativeId ignored by idx_rec_sig");

  store.close();
  process.env.DORAMONITOR_DB = prevDb;
  assert.ok(store.open(prevDb));
});

test("regression: collectAssumedDeltaByTool aligns byTool cost and cacheSavedCny with totals", () => {
  const records = [
    rec({
      tool: "dsh",
      time: Date.now() - 1000,
      model: "kimi-k3",
      modelResolved: "kimi-k3",
      inputOther: 10_000_000,
      output: 100_000,
      inputCacheRead: 0,
      inputCacheCreation: 0,
    }),
  ];
  const priceBefore = costForUsage("kimi-k3", records[0], { skipSettings: true });
  records[0].costCny = priceBefore.total;
  const bucket = bucketFromRecords(records, [], "dsh-test", null);
  const agg = aggregateFromBuckets([bucket], { range: "all", tool: "all", fxRate: 6.67, customPrices: [] });
  assert.equal(agg.models[0].cacheAssumed, true);
  assert.ok(agg.totals.cacheSavedCny > 0, "assumed cache populates totals.cacheSavedCny");

  const deltas = collectAssumedDeltaByTool(agg.models);
  const d = deltas.get("dsh");
  assert.ok(d && d.dCost < 0 && d.dSaved > 0);
  const byTool = aggregateByTool(records, "all", toolMeta);
  const adjustedCost = byTool[0].costCny + d.dCost;
  assert.ok(Math.abs(adjustedCost - agg.totals.costCny) < 1e-7, "adjusted byTool cost matches totals.costCny");
});

test("regression: mergeRecordsPage handles local-only offset slicing and peer names containing 'local'", () => {
  const localPage = {
    rows: [
      { time: 500, tool: "kimi-code" },
      { time: 400, tool: "kimi-code" },
      { time: 300, tool: "kimi-code" },
      { time: 200, tool: "kimi-code" },
    ],
    total: 4,
  };
  const page2 = mergeRecordsPage({ localPage, peerRecords: [], device: "all", limit: 2, offset: 2, localPageOffset: 0 });
  assert.deepEqual(page2.rows.map((r) => r.time), [300, 200], "device=all without peers must slice offset 2");

  const peerRows = [
    { peerRequest: true, device: "localhost-mac", tool: "codex", model: "gpt-5", modelResolved: "gpt-5", time: 900, inputOther: 10, output: 5 },
  ];
  assert.deepEqual(resolveDeviceScope("localhost-mac"), { includeLocal: false, peerDevice: "localhost-mac" });
  assert.deepEqual(resolveDeviceScope("   "), { includeLocal: true, peerDevice: null });
  const peerPage = mergeRecordsPage({ localPage: null, peerRecords: peerRows, device: "localhost-mac", limit: 10, offset: 0 });
  assert.equal(peerPage.total, 1, "peer device name containing 'local' must not be treated as local");
  assert.equal(peerPage.rows[0].device, "localhost-mac");
});

test("regression: mergePeerRequestDetail fills dailyByTool.valuesCost and lowercases mixed-case model keys", () => {
  const empty = {
    totals: { requests: 0, inputOther: 0, output: 0, inputCacheRead: 0, inputCacheCreation: 0, costCny: 0, credits: 0, totalTokens: 0, cacheHitRate: 0, cacheSavedCny: 0 },
    daily: [],
    dailyByTool: { dates: [], totals: [], series: [] },
    dailyByModel: { dates: [], totals: [], series: [] },
    tools: [],
    models: [],
  };
  const t = new Date(2026, 10, 28, 12).getTime();
  mergePeerRequestDetail(empty, [
    {
      peerRequest: true,
      device: "box",
      tool: "codex",
      model: "DeepSeek-V4.1",
      modelDisplay: "DeepSeek-V4.1",
      modelResolved: "DeepSeek-V4.1",
      time: t,
      workspaceKey: "peer:ws1",
      inputOther: 100,
      output: 50,
      inputCacheRead: 0,
      inputCacheCreation: 0,
      costCny: 1.25,
    },
  ], { workspace: "peer:ws1" });
  assert.deepEqual(empty.dailyByTool.series[0].valuesCost, [1.25]);
  const modelSeries = empty.dailyByModel.series.find((s) => s.key === "deepseek-v4.1");
  assert.ok(modelSeries, "lowercased key present in dailyByModel");
  assert.deepEqual(modelSeries.values, [150]);
});

test("regression: mergePeerUsage recomputes totals timing averages when peer records arrive", () => {
  const result = {
    totals: {
      requests: 1, inputOther: 100, output: 100, inputCacheRead: 0, inputCacheCreation: 0,
      costCny: 1, credits: 0, totalTokens: 200, cacheHitRate: 0, cacheSavedCny: 0,
      durMs: 1000, ftMs: 200, latMs: 1200, avgSpeed: 100, avgTtft: 200, avgLatency: 1200,
    },
    models: [],
    daily: [],
    hourly: [],
    workspaces: [],
  };
  mergePeerUsage(result, [{
    device: "wsl",
    tool: "codex",
    model: "gpt-6",
    modelResolved: "gpt-6",
    time: new Date(2026, 10, 28, 12).getTime(),
    requests: 1,
    inputOther: 100,
    output: 300,
    inputCacheRead: 0,
    inputCacheCreation: 0,
    costCny: 1,
    latencyMs: 2000,
    firstTokenMs: 400,
    durationMs: 1000,
  }], { device: "all", tool: "all", workspace: "all", model: "all", resolved: "all" });
  assert.equal(result.totals.requests, 2);
  assert.equal(result.totals.avgTtft, 300);
  assert.equal(result.totals.avgLatency, 1600);
  assert.equal(result.totals.avgSpeed, 200);
});

test("regression: peerRecordsCached memoizes and invalidates on savePeersToCache", () => {
  const prevHome = process.env.USERPROFILE;
  const prevUnixHome = process.env.HOME;
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "dora-peer-memo-"));
  process.env.USERPROFILE = tmpHome;
  process.env.HOME = tmpHome;
  try {
    const sync = require("../src/sync");
    sync.savePeersToCache([{
      version: 4,
      device: "peer-a",
      days: { "2026-11-28": { codex: { "gpt-6": { i: 100, o: 50, cr: 0, cc: 0, req: 1 } } } },
    }]);
    const r1 = sync.peerRecordsCached();
    assert.equal(r1.length, 1);
    r1.push({ fake: true });
    const r2 = sync.peerRecordsCached();
    assert.equal(r2.length, 1, "caller array mutation must not pollute memo");

    // Overwrite same file within the same ms — savePeersToCache must invalidate memo
    sync.savePeersToCache([{
      version: 4,
      device: "peer-a",
      days: { "2026-11-28": { codex: { "gpt-6": { i: 200, o: 50, cr: 0, cc: 0, req: 1 } } } },
    }]);
    const r3 = sync.peerRecordsCached();
    assert.equal(r3[0].inputOther, 200);
  } finally {
    if (prevHome === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevHome;
    if (prevUnixHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevUnixHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("regression: Kimi quota 401 triggers single token refresh and retries", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "dora-kimi-401-"));
  fs.mkdirSync(path.join(home, "credentials"), { recursive: true });
  // No expires_at — simulates missing expiry or server-side early revocation
  fs.writeFileSync(path.join(home, "credentials", "kimi-code.json"), JSON.stringify({
    access_token: "stale-tok",
    refresh_token: "rt-1",
  }));
  const prevFetch = global.fetch;
  t.after(() => { global.fetch = prevFetch; });
  const calls = [];
  global.fetch = async (url, opts) => {
    calls.push([String(url), opts?.headers?.Authorization || "refresh"]);
    if (String(url).includes("/oauth/token")) {
      return { ok: true, status: 200, json: async () => ({ access_token: "fresh-tok", refresh_token: "rt-2", expires_in: 900 }) };
    }
    if (opts?.headers?.Authorization === "Bearer stale-tok") {
      return { ok: false, status: 401, json: async () => ({}) };
    }
    return { ok: true, status: 200, json: async () => ({ data: { usage: { percentage: 15, reset_at: 1787210351998 } } }) };
  };

  const quota = await fetchQuota(home, { force: true, accountKey: "kimi:default" });
  assert.equal(quota.available, true);
  assert.equal(quota.windows[0].usedPercent, 15);
  assert.equal(calls.length, 3);
  const creds = JSON.parse(fs.readFileSync(path.join(home, "credentials", "kimi-code.json"), "utf8"));
  assert.equal(creds.access_token, "fresh-tok");
  assert.equal(creds.refresh_token, "rt-2");
});

test("regression: Kimi quota concurrent 401 refreshes share a single OAuth refresh call", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "dora-kimi-401-conc-"));
  fs.mkdirSync(path.join(home, "credentials"), { recursive: true });
  fs.writeFileSync(path.join(home, "credentials", "kimi-code.json"), JSON.stringify({
    access_token: "stale-tok",
    refresh_token: "rt-1",
    expires_at: 1, // expired
  }));
  const prevFetch = global.fetch;
  t.after(() => { global.fetch = prevFetch; });
  let refreshCount = 0;
  global.fetch = async (url) => {
    if (String(url).includes("/oauth/token")) {
      refreshCount += 1;
      await new Promise((r) => setTimeout(r, 20));
      return { ok: true, status: 200, json: async () => ({ access_token: "fresh-conc", refresh_token: "rt-2", expires_in: 900 }) };
    }
    return { ok: true, status: 200, json: async () => ({ data: { usage: { percentage: 22, reset_at: 1787210351998 } } }) };
  };
  const [q1, q2] = await Promise.all([
    fetchQuota(home, { force: true, accountKey: "kimi:default" }),
    fetchQuota(home, { force: true, accountKey: "kimi:work" }),
  ]);
  assert.equal(q1.available, true);
  assert.equal(q2.available, true);
  assert.equal(refreshCount, 1, "concurrent refreshes for same home coalesce to one token exchange");
});

test("regression: /api/summary byTool aligns with totals for assumed-cache models and POST /api/settings invalidates", async (t) => {
  const prevHome = process.env.USERPROFILE;
  const prevUnixHome = process.env.HOME;
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "dora-srv-summary-"));
  process.env.USERPROFILE = tmpHome;
  process.env.HOME = tmpHome;
  fs.mkdirSync(path.join(tmpHome, ".doramonitor"), { recursive: true });
  fs.writeFileSync(path.join(tmpHome, ".doramonitor", "config.json"), JSON.stringify({
    sync: { enabled: false },
  }));

  const { getTool } = require("../src/tools");
  const collectMod = require("../src/collect");
  const dsh = getTool("dsh");
  const origHome = dsh.defaultHome;
  const origAvail = dsh.isAvailable;
  const origScan = dsh.scan;
  const fakeDshHome = path.join(tmpHome, ".dsh");
  fs.mkdirSync(fakeDshHome, { recursive: true });

  const now = Date.now();
  dsh.defaultHome = () => fakeDshHome;
  dsh.isAvailable = () => true;
  dsh.scan = () => ({
    records: [
      rec({
        tool: "dsh",
        time: now - 1000,
        model: "kimi-k3",
        modelResolved: "kimi-k3",
        inputOther: 10_000_000,
        output: 100_000,
        inputCacheRead: 0,
        inputCacheCreation: 0,
        costCny: costForUsage("kimi-k3", { inputOther: 10_000_000, output: 100_000, inputCacheRead: 0, inputCacheCreation: 0 }, { skipSettings: true }).total,
      }),
    ],
    events: [],
    buckets: [],
    meta: { filesScanned: 1, linesSeen: 1, recordCount: 1, errors: [] },
  });
  collectMod.invalidate();

  const { createServer } = require("../src/server");
  const server = createServer(null);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    dsh.defaultHome = origHome;
    dsh.isAvailable = origAvail;
    dsh.scan = origScan;
    collectMod.invalidate();
    server.close();
    if (prevHome === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevHome;
    if (prevUnixHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevUnixHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const res = await fetch(`${base}/api/summary?range=30d&device=local&refresh=1`);
  assert.equal(res.status, 200);
  const summary = await res.json();
  assert.equal(summary.valid, true);
  assert.equal(summary.stats.models[0].cacheAssumed, true);
  const sumByTool = (summary.byTool || []).reduce((s, r) => s + (r.cost || 0), 0);
  assert.ok(Math.abs(sumByTool - (summary.stats?.totals?.cost || 0)) < 1e-6, `sum(byTool.cost)=${sumByTool} === totals.cost=${summary.stats?.totals?.cost}`);

  const post = await fetch(`${base}/api/settings`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ fxRate: 7.1 }),
  });
  assert.equal(post.status, 200);
  const updated = await post.json();
  assert.equal(updated.fxRate, 7.1);
});

test("regression: collect surfaces scan error in meta.errors even when prior cache exists", (t) => {
  const { getTool } = require("../src/tools");
  const collectMod = require("../src/collect");
  const zcode = getTool("zcode");
  const origHome = zcode.defaultHome;
  const origAvail = zcode.isAvailable;
  const origScan = zcode.scan;
  const fakeHome = path.join(tmp, "zcode-err");
  fs.mkdirSync(fakeHome, { recursive: true });
  t.after(() => {
    zcode.defaultHome = origHome;
    zcode.isAvailable = origAvail;
    zcode.scan = origScan;
    collectMod.invalidate();
  });

  zcode.defaultHome = () => fakeHome;
  zcode.isAvailable = () => true;
  zcode.scan = () => ({ records: [], events: [], meta: { filesScanned: 1, linesSeen: 0, recordCount: 0, errors: [] } });
  collectMod.invalidate();

  const first = collectMod.collect({ force: true });
  assert.ok(first.tools.find((x) => x.id === "zcode"));

  zcode.scan = () => { throw new Error("boom-db-corrupt"); };
  const second = collectMod.collect({ force: true });
  const secondEntry = second.tools.find((x) => x.id === "zcode");
  assert.ok(secondEntry, "zcode entry retained");
  assert.ok(secondEntry.meta.errors.some((e) => String(e.message || "").includes("boom-db-corrupt")));
});

test("regression: hiddenTools with historical DB tool preserves non-registry tools on /api/usage/query", async (t) => {
  assert.ok(store.open());
  const d = dayKey(Date.now());
  store.ingestTool({
    tool: "qoder",
    home: path.join(tmp, "qoder-hist"),
    records: [rec({ tool: "qoder", model: "qoder-1", modelResolved: "qoder-1", session: "q1" })],
    events: [],
    force: true,
  });

  const prevHome = process.env.USERPROFILE;
  const prevUnixHome = process.env.HOME;
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "dora-srv-hidden-"));
  process.env.USERPROFILE = tmpHome;
  process.env.HOME = tmpHome;
  fs.mkdirSync(path.join(tmpHome, ".doramonitor"), { recursive: true });
  fs.writeFileSync(path.join(tmpHome, ".doramonitor", "config.json"), JSON.stringify({
    dashboard: { hiddenTools: ["local:codex"] },
  }));

  const { createServer } = require("../src/server");
  const server = createServer(null);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.close();
    if (prevHome === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevHome;
    if (prevUnixHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevUnixHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  const { port } = server.address();
  const res = await fetch(`http://127.0.0.1:${port}/api/usage/query?range=all&device=local&tool=all`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.ok((body.tools || []).some((row) => row.tool === "qoder"), `historical DB tool qoder must stay visible even when hiddenTools hides local:codex (${d})`);
});

test("regression: /api/usage/records paginates local, merged all/comma, peer-only, and peer workspace without fetchOffset errors", async (t) => {
  assert.ok(store.open());
  const baseTime = Date.now() - 10_000;
  store.ingestTool({
    tool: "dsh",
    home: path.join(tmp, "records-http"),
    records: [
      rec({ tool: "dsh", time: baseTime + 4000, model: "m-local-4", modelResolved: "m-local-4", session: "rs4", nativeId: "rec-http-4" }),
      rec({ tool: "dsh", time: baseTime + 3000, model: "m-local-3", modelResolved: "m-local-3", session: "rs3", nativeId: "rec-http-3" }),
      rec({ tool: "dsh", time: baseTime + 2000, model: "m-local-2", modelResolved: "m-local-2", session: "rs2", nativeId: "rec-http-2" }),
      rec({ tool: "dsh", time: baseTime + 1000, model: "m-local-1", modelResolved: "m-local-1", session: "rs1", nativeId: "rec-http-1" }),
    ],
    events: [],
    force: true,
  });

  const prevHome = process.env.USERPROFILE;
  const prevUnixHome = process.env.HOME;
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "dora-srv-records-"));
  process.env.USERPROFILE = tmpHome;
  process.env.HOME = tmpHome;
  fs.mkdirSync(path.join(tmpHome, ".doramonitor"), { recursive: true });
  fs.writeFileSync(path.join(tmpHome, ".doramonitor", "config.json"), JSON.stringify({
    sync: { enabled: true, backend: "local", dir: tmpHome, deviceName: "win" },
    dashboard: { hiddenTools: [] },
  }));

  const sync = require("../src/sync");
  sync.savePeersToCache([{
    version: 7,
    device: "wsl",
    days: {},
    requests: [
      { i: "p1", t: baseTime + 3500, l: "codex", m: "m-peer-top", w: "ws1", iv: 10, o: 5, cr: 0, cc: 0 },
      { i: "p2", t: baseTime + 500, l: "codex", m: "m-peer-old", w: "ws1", iv: 10, o: 5, cr: 0, cc: 0 },
    ],
  }]);

  const { createServer } = require("../src/server");
  const server = createServer(null);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.close();
    sync.invalidatePeerRecordsCache();
    if (prevHome === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevHome;
    if (prevUnixHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevUnixHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  // 1. device=local page 2
  const rLocal2 = await fetch(`${base}/api/usage/records?device=local&tool=dsh&limit=2&offset=2`);
  assert.equal(rLocal2.status, 200);
  const bLocal2 = await rLocal2.json();
  assert.equal(bLocal2.offset, 2);
  assert.deepEqual(bLocal2.rows.map((r) => r.model), ["m-local-2", "m-local-1"]);

  // 2. device=all page 1 & page 2 (local + peer interleaved)
  const rAll1 = await fetch(`${base}/api/usage/records?device=all&tool=dsh,codex&limit=2&offset=0`);
  assert.equal(rAll1.status, 200);
  const bAll1 = await rAll1.json();
  assert.deepEqual(bAll1.rows.map((r) => r.model), ["m-local-4", "m-peer-top"]);

  // 3. comma device list (local,wsl) page 2
  const rComma2 = await fetch(`${base}/api/usage/records?device=local,wsl&tool=dsh,codex&limit=2&offset=2`);
  assert.equal(rComma2.status, 200);
  const bComma2 = await rComma2.json();
  assert.equal(bComma2.offset, 2);
  assert.deepEqual(bComma2.rows.map((r) => r.model), ["m-local-3", "m-local-2"]);

  // 4. peer-only device (includeLocal=false)
  const rPeer = await fetch(`${base}/api/usage/records?device=wsl&tool=all&limit=1&offset=1`);
  assert.equal(rPeer.status, 200);
  const bPeer = await rPeer.json();
  assert.equal(bPeer.offset, 1);
  assert.deepEqual(bPeer.rows.map((r) => r.model), ["m-peer-old"]);

  // 5. peer-only workspace without matching request rows (includeLocal=false, peerWorkspaceNoRequestDetail)
  const rPeerWs = await fetch(`${base}/api/usage/records?device=all&workspace=peer:missing&limit=10&offset=0`);
  assert.equal(rPeerWs.status, 200);
  const bPeerWs = await rPeerWs.json();
  assert.equal(bPeerWs.peerWorkspaceNoRequestDetail, true);
  assert.deepEqual(bPeerWs.rows, []);
});

test("regression: timing averages exclude untimed outputs (zcode+dsh) and track explicit (=) vs approx (~)", () => {
  const day = new Date(2026, 10, 29, 12).getTime();
  // zcode has output tokens but NO timing; dsh has 200 output over 2s total duration (estimated).
  const mixedRecords = [
    rec({
      tool: "zcode",
      time: day,
      model: "GLM-5.3-Flash",
      modelResolved: "glm-5.3-flash",
      output: 500,
    }),
    rec({
      tool: "dsh",
      time: day + 1000,
      model: "GLM-5.3-Flash",
      modelResolved: "glm-5.3-flash",
      output: 200,
      latencyMs: 2000,
      firstTokenMs: 400,
      durationMs: 2000,
      ttftApprox: true,
      speedApprox: true,
    }),
  ];
  const now = day + 10_000;
  const fromRecs = aggregate(mixedRecords, "all", now, "all");
  assert.equal(fromRecs.totals.avgSpeed, 100, "zcode untimed output must not inflate dsh speed");
  assert.equal(fromRecs.totals.avgTtft, 400, "zcode untimed request must not dilute dsh TTFT");
  assert.equal(fromRecs.totals.speedApprox, true);
  assert.equal(fromRecs.totals.ttftApprox, true);

  const bucket = bucketFromRecords(mixedRecords);
  const fromBuckets = aggregateFromBuckets([bucket], { range: "all", nowMs: now });
  assert.equal(fromBuckets.totals.avgSpeed, 100);
  assert.equal(fromBuckets.totals.avgTtft, 400);
  assert.equal(fromBuckets.totals.speedApprox, true);
  assert.equal(fromBuckets.totals.ttftApprox, true);

  // Pure explicit native telemetry (kimi-code) preserves speedApprox:false / ttftApprox:false
  const exactOnly = aggregate([
    rec({
      tool: "kimi-code",
      time: day,
      output: 300,
      latencyMs: 2300,
      firstTokenMs: 300,
      durationMs: 2000,
      ttftApprox: false,
      speedApprox: false,
    }),
  ], "all", now, "all");
  assert.equal(exactOnly.totals.avgSpeed, 150);
  assert.equal(exactOnly.totals.avgTtft, 300);
  assert.equal(exactOnly.totals.speedApprox, false);
  assert.equal(exactOnly.totals.ttftApprox, false);

  // Mixing explicit + estimated flips aggregate speedApprox back to true
  const mixedPrecision = aggregate([
    rec({
      tool: "kimi-code",
      time: day,
      output: 300,
      latencyMs: 2300,
      firstTokenMs: 300,
      durationMs: 2000,
      ttftApprox: false,
      speedApprox: false,
    }),
    rec({
      tool: "antigravity",
      time: day + 500,
      output: 300,
      latencyMs: 3000,
      firstTokenMs: 1000,
      durationMs: 3000,
      ttftApprox: false,
      speedApprox: true,
    }),
  ], "all", now, "all");
  assert.equal(mixedPrecision.totals.ttftApprox, false);
  assert.equal(mixedPrecision.totals.speedApprox, true);
  assert.equal(Math.round(mixedPrecision.totals.avgSpeed), 120);
});

test("regression: custom [from, to) bounds filter /api/usage/query and /api/usage/records to the minute", async (t) => {
  assert.ok(store.open());
  const d0 = new Date(2026, 10, 23, 10, 0, 0, 0).getTime();
  const dMid = new Date(2026, 10, 25, 14, 30, 0, 0).getTime();
  const dLate = new Date(2026, 10, 25, 18, 0, 0, 0).getTime();
  store.ingestTool({
    tool: "codex",
    home: path.join(tmp, "custom-bounds-home"),
    records: [
      rec({ tool: "codex", time: d0, model: "m-custom-1", modelResolved: "m-custom-1", inputOther: 100, output: 10, session: "cs1", nativeId: "cb1" }),
      rec({ tool: "codex", time: dMid, model: "m-custom-2", modelResolved: "m-custom-2", inputOther: 200, output: 20, session: "cs2", nativeId: "cb2" }),
      rec({ tool: "codex", time: dLate, model: "m-custom-3", modelResolved: "m-custom-3", inputOther: 400, output: 40, session: "cs3", nativeId: "cb3" }),
    ],
    events: [],
    force: true,
  });

  const { createServer } = require("../src/server");
  const server = createServer(null);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  // Include dMid (14:30), exclude d0 (earlier) and dLate (18:00)
  const fromMs = new Date(2026, 10, 25, 0, 0, 0, 0).getTime();
  const toMs = new Date(2026, 10, 25, 16, 0, 0, 0).getTime();
  const qRes = await fetch(`${base}/api/usage/query?tool=codex&device=local&from=${fromMs}&to=${toMs}`);
  assert.equal(qRes.status, 200);
  const qBody = await qRes.json();
  assert.equal(qBody.totals.requests, 1);
  assert.equal(qBody.totals.inputOther, 200);
  assert.equal(qBody.models.length, 1);
  assert.equal(qBody.models[0].model, "m-custom-2");

  const rRes = await fetch(`${base}/api/usage/records?tool=codex&device=local&from=${fromMs}&to=${toMs}`);
  assert.equal(rRes.status, 200);
  const rBody = await rRes.json();
  assert.deepEqual(rBody.rows.map((r) => r.model), ["m-custom-2"]);
});
