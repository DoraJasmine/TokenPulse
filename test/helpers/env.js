"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

/**
 * Shared test harness for DoraMonitor tests.
 * Isolates HOME/USERPROFILE/XDG/APPDATA, store DB, bucket cache, and HTTP
 * servers into per-test temporary directories cleaned up automatically on `t.after`.
 */
function createTempHome(t, { prefix = "doramonitor-test-", config = null, peers = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const doraDir = path.join(root, ".doramonitor");
  fs.mkdirSync(path.join(doraDir, "buckets"), { recursive: true });

  const keys = ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME", "XDG_DATA_HOME"];
  const prev = new Map(keys.map((k) => [k, process.env[k]]));
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  process.env.APPDATA = path.join(root, "appdata");
  process.env.LOCALAPPDATA = path.join(root, "localappdata");
  process.env.XDG_CONFIG_HOME = path.join(root, ".config");
  process.env.XDG_DATA_HOME = path.join(root, ".local", "share");

  if (config !== null) {
    fs.writeFileSync(path.join(doraDir, "config.json"), JSON.stringify(config, null, 2), "utf8");
  }
  if (Array.isArray(peers)) {
    const sync = require("../../src/sync");
    sync.savePeersToCache(peers);
  }

  t.after(() => {
    try {
      require("../../src/sync").invalidatePeerRecordsCache();
    } catch {
      /* optional */
    }
    try {
      require("../../src/collect").invalidate();
    } catch {
      /* optional */
    }
    for (const [k, v] of prev.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  return { root, doraDir };
}

function createTempStore(t, { prefix = "doramonitor-db-" } = {}) {
  const store = require("../../src/store");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dbPath = path.join(root, "test.db");
  const bucketsDir = path.join(root, "buckets");
  fs.mkdirSync(bucketsDir, { recursive: true });

  const prevDb = process.env.DORAMONITOR_DB;
  const prevBuckets = process.env.DORAMONITOR_BUCKETS_DIR;
  store.close();
  process.env.DORAMONITOR_DB = dbPath;
  process.env.DORAMONITOR_BUCKETS_DIR = bucketsDir;
  if (!store.open(dbPath)) {
    throw new Error(`Failed to open isolated store at ${dbPath}`);
  }

  t.after(() => {
    store.close();
    if (prevDb === undefined) delete process.env.DORAMONITOR_DB;
    else process.env.DORAMONITOR_DB = prevDb;
    if (prevBuckets === undefined) delete process.env.DORAMONITOR_BUCKETS_DIR;
    else process.env.DORAMONITOR_BUCKETS_DIR = prevBuckets;
    fs.rmSync(root, { recursive: true, force: true });
  });

  return { store, root, dbPath, bucketsDir };
}

async function startTestServer(t, { cliHome = null } = {}) {
  const { createServer } = require("../../src/server");
  const server = createServer(cliHome);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(
    () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      })
  );
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  return { server, port, baseUrl };
}

function seedFakeTool(t, toolId, records = [], { home = null } = {}) {
  const { getTool } = require("../../src/tools");
  const collect = require("../../src/collect");
  const tool = getTool(toolId);
  if (!tool) throw new Error(`Unknown tool: ${toolId}`);
  const origHome = tool.defaultHome;
  const origAvail = tool.isAvailable;
  const origScan = tool.scan;
  const fakeHome = home || fs.mkdtempSync(path.join(os.tmpdir(), `doramonitor-tool-${toolId}-`));
  fs.mkdirSync(fakeHome, { recursive: true });

  tool.defaultHome = () => fakeHome;
  tool.isAvailable = () => true;
  tool.scan = () => ({
    records,
    events: [],
    buckets: [],
    meta: { filesScanned: 1, linesSeen: records.length, recordCount: records.length, errors: [] },
  });
  collect.invalidate();

  t.after(() => {
    tool.defaultHome = origHome;
    tool.isAvailable = origAvail;
    tool.scan = origScan;
    collect.invalidate();
    if (!home) fs.rmSync(fakeHome, { recursive: true, force: true });
  });

  return { tool, fakeHome };
}

function isolateTools(t, recordsByTool = {}) {
  const { listTools } = require("../../src/tools");
  const collect = require("../../src/collect");
  const restores = [];
  const fakeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "doramonitor-tools-"));

  for (const meta of listTools()) {
    const tool = require("../../src/tools").getTool(meta.id);
    if (!tool) continue;
    const origHome = tool.defaultHome;
    const origAvail = tool.isAvailable;
    const origScan = tool.scan;
    restores.push(() => {
      tool.defaultHome = origHome;
      tool.isAvailable = origAvail;
      tool.scan = origScan;
    });

    if (Object.prototype.hasOwnProperty.call(recordsByTool, meta.id)) {
      const fakeHome = path.join(fakeRoot, meta.id);
      fs.mkdirSync(fakeHome, { recursive: true });
      const recs = recordsByTool[meta.id] || [];
      tool.defaultHome = () => fakeHome;
      tool.isAvailable = () => true;
      tool.scan = () => ({
        records: recs,
        events: [],
        buckets: [],
        meta: { filesScanned: 1, linesSeen: recs.length, recordCount: recs.length, errors: [] },
      });
    } else {
      const missingHome = path.join(fakeRoot, `missing-${meta.id}`);
      tool.defaultHome = () => missingHome;
      tool.isAvailable = () => false;
      tool.scan = () => ({
        records: [],
        events: [],
        buckets: [],
        meta: { filesScanned: 0, linesSeen: 0, recordCount: 0, errors: [] },
      });
    }
  }
  collect.invalidate();

  t.after(() => {
    for (const fn of restores.reverse()) fn();
    collect.invalidate();
    fs.rmSync(fakeRoot, { recursive: true, force: true });
  });

  return { fakeRoot };
}

function makeRecord(overrides = {}) {
  return {
    tool: "kimi-code",
    time: Date.now() - 3600_000,
    model: "kimi-k2",
    modelDisplay: "Kimi K2",
    modelResolved: "kimi-k2",
    inputOther: 100,
    output: 50,
    inputCacheRead: 200,
    inputCacheCreation: 25,
    costCny: 0,
    credits: 0,
    session: "sess-1",
    ...overrides,
  };
}

module.exports = {
  createTempHome,
  createTempStore,
  startTestServer,
  seedFakeTool,
  isolateTools,
  makeRecord,
};
