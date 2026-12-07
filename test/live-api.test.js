"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dora-live-api-"));
process.env.DORAMONITOR_DB = path.join(tmp, "test.db");
process.env.DORAMONITOR_BUCKETS_DIR = path.join(tmp, "buckets");
delete process.env.DORAMONITOR_DISABLE_STORE;

const { createServer, emitLiveEvent, collectSingleFlight, syncSingleFlight } = require("../src/server");
const store = require("../src/store");

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

test("usageQuery LRU hits, ignores caller mutation, and drops after a local write", () => {
  assert.equal(store.open(), true);
  const now = Date.now();
  const record = {
    tool: "kimi-code",
    time: now - 3600_000,
    model: "k2",
    modelDisplay: "Kimi K2",
    modelResolved: "kimi-k2",
    inputOther: 100,
    output: 40,
    inputCacheRead: 10,
    inputCacheCreation: 0,
    credits: 0,
    session: "s-cache",
  };
  const ingested = store.ingestTool({ tool: "kimi-code", home: tmp, records: [record], events: [], force: true });
  assert.equal(ingested.ok, true);

  const params = { startDay: null, tool: "kimi-code" };
  const first = store.usageQuery(params);
  const before = store.usageCacheStats();
  first.totals.totalTokens = -1;
  const second = store.usageQuery(params);
  const afterHit = store.usageCacheStats();
  assert.notEqual(second.totals.totalTokens, -1);
  assert.equal(afterHit.hits, before.hits + 1);

  const minute = Math.floor(now / 60_000) * 60_000;
  store.usageQuery({ startDay: "2020-01-01", sinceMs: minute, untilMs: null });
  const rollingBefore = store.usageCacheStats();
  store.usageQuery({ startDay: "2020-01-01", sinceMs: minute + 1000, untilMs: null });
  assert.equal(store.usageCacheStats().hits, rollingBefore.hits + 1);
  store.usageQuery({ startDay: "2020-01-01", sinceMs: minute - 120_000, untilMs: null });
  assert.equal(store.usageCacheStats().hits, rollingBefore.hits + 1);

  const preciseBefore = store.usageCacheStats();
  store.usageQuery({ startDay: "2020-01-01", sinceMs: minute, untilMs: minute + 1000, singleDay: null });
  store.usageQuery({ startDay: "2020-01-01", sinceMs: minute, untilMs: minute + 1000, singleDay: null });
  assert.equal(store.usageCacheStats().hits, preciseBefore.hits);

  store.ingestTool({
    tool: "kimi-code",
    home: tmp,
    records: [{ ...record, output: 80 }],
    events: [],
    force: true,
  });
  const third = store.usageQuery(params);
  assert.ok(third.totals.output >= 80);
  assert.ok(store.usageCacheStats().misses > afterHit.misses);
});

test("usageQuery cache misses after another connection writes", () => {
  const { DatabaseSync } = require("node:sqlite");
  const params = { startDay: null, tool: "kimi-code" };
  store.usageQuery(params);
  const before = store.usageCacheStats();
  const other = new DatabaseSync(process.env.DORAMONITOR_DB);
  other.exec("CREATE TABLE IF NOT EXISTS cache_probe (n INTEGER)");
  other.exec("INSERT INTO cache_probe (n) VALUES (1)");
  other.close();
  store.usageQuery(params);
  assert.ok(store.usageCacheStats().misses > before.misses);
});

test("health, usage meta, etag and sse", async (t) => {
  const server = createServer(null);
  const port = await listen(server);
  t.after(() => {
    if (typeof server.closeAllConnections === "function") server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${port}`;

  const health = await fetch(`${base}/api/health`);
  assert.equal(health.status, 200);
  const healthBody = await health.json();
  assert.equal(healthBody.ok, true);
  assert.equal(healthBody.mode, "single-process");
  assert.equal(typeof healthBody.pid, "number");
  assert.equal(typeof healthBody.workerAlive, "boolean");
  assert.equal(typeof healthBody.sseClients, "number");
  assert.ok(healthBody.usageCache);

  const meta = await fetch(`${base}/api/usage/meta`);
  assert.equal(meta.status, 200);
  const metaBody = await meta.json();
  assert.equal(typeof metaBody.storeEnabled, "boolean");
  assert.ok(Array.isArray(metaBody.tools));
  assert.ok(Array.isArray(metaBody.devices));
  assert.equal(typeof metaBody.allModelCount, "number");
  assert.equal(typeof metaBody.revision, "string");
  assert.ok(metaBody.sync);

  const tools = await fetch(`${base}/api/tools`);
  const etag = tools.headers.get("etag");
  assert.ok(etag);
  assert.equal(tools.status, 200);
  await tools.arrayBuffer();
  const cached = await fetch(`${base}/api/tools`, { headers: { "if-none-match": etag } });
  assert.equal(cached.status, 304);
  assert.equal(cached.headers.get("etag"), etag);

  // Content-hashed ETag for /api/mcp must update after hub writes and never return stale 304.
  const mcp1 = await fetch(`${base}/api/mcp`);
  assert.equal(mcp1.status, 200);
  const mcpEtag1 = mcp1.headers.get("etag");
  assert.ok(mcpEtag1);
  await mcp1.arrayBuffer();
  const mcpCached = await fetch(`${base}/api/mcp`, { headers: { "if-none-match": mcpEtag1 } });
  assert.equal(mcpCached.status, 304);
  const mcpHub = require("../src/mcp-hub");
  const prevMcp = mcpHub.list();
  const origList = mcpHub.list;
  mcpHub.list = () => ({ ...prevMcp, servers: [...(prevMcp.servers || []), { id: "__probe_mcp__", name: "Probe", apps: {} }] });
  try {
    const mcp2 = await fetch(`${base}/api/mcp`, { headers: { "if-none-match": mcpEtag1 } });
    assert.equal(mcp2.status, 200);
    assert.notEqual(mcp2.headers.get("etag"), mcpEtag1);
  } finally {
    mcpHub.list = origList;
  }

  const events = await fetch(`${base}/api/events`);
  assert.equal(events.headers.get("content-type"), "text/event-stream; charset=utf-8");
  const reader = events.body.getReader();
  const first = await reader.read();
  const hello = Buffer.from(first.value).toString("utf8");
  assert.match(hello, /event: hello/);
  emitLiveEvent("usage-updated", { kind: "test" });
  const second = await reader.read();
  assert.match(Buffer.from(second.value).toString("utf8"), /event: usage-updated/);
  await reader.cancel();
});

test("collect and sync single-flight share one promise", async () => {
  const first = collectSingleFlight();
  const second = collectSingleFlight();
  assert.equal(first, second);
  await first;
  const syncA = syncSingleFlight([], { sync: { enabled: false } }, null);
  const syncB = syncSingleFlight([], { sync: { enabled: false } }, null);
  assert.equal(syncA, syncB);
  const syncResult = await syncA;
  assert.equal(syncResult.enabled, false);
});
