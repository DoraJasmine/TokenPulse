"use strict";

/**
 * Regression guard for /api/usage/records pagination.
 *
 * Two bugs lived here undetected because mergeRecordsPage() had no test:
 *
 *   #1 offset was swallowed. With `device=all` and an empty peer cache (sync
 *      off, or nothing synced yet) the server fetched local rows from rank 0
 *      and mergeRecordsPage's no-peer branch returned `localRows.slice(0, lim)`
 *      — page 2, 3, 4… all re-served page 1.
 *   #2 deep pages went blank. The local window was capped at 500 rows while the
 *      merged slice still used the absolute offset, so rows past rank 500 could
 *      never appear no matter how many existed.
 *
 * The invariant: page N is always the slice `[offset, offset+limit)` of the
 * single global time-ordered row set, independent of how those rows split
 * between local and peer, and independent of whether a peer cache exists.
 *
 * `localStart` is the absolute rank of `localPage.rows[0]`; a peer merge
 * fetches from rank 0 (localStart 0), a local-only query pushes the offset
 * into SQL (localStart === offset). Both must land on the same page.
 */

const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// Isolated DB for the store-level test below (run-tests.js disables the store
// globally; this file opts back in with explicit tmp paths).
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dora-records-page-"));
process.env.DORAMONITOR_DB = path.join(tmp, "test.db");
process.env.DORAMONITOR_BUCKETS_DIR = path.join(tmp, "buckets");

const { mergeRecordsPage } = require("../src/usage-merge");
const store = require("../src/store");

const BASE = Date.parse("2026-12-01T00:00:00Z");

/** Local row as store.recordsPage() returns it. */
const localRow = (i) => ({
  time: BASE + i * 60_000,
  tool: "claude",
  model: "m",
  modelDisplay: "M",
  modelResolved: "m",
  workspaceKey: "ws",
  workspaceName: "ws",
  inputOther: 10,
  output: 1,
  inputCacheRead: 0,
  inputCacheCreation: 0,
  totalTokens: 11,
  requests: 1,
  credits: 0,
  costCny: 0.01,
  session: `s${i}`,
  device: "local",
  peer: false,
});

/** Peer request row as the sync cache exposes it. */
const peerRow = (i) => ({
  peerRequest: true,
  device: "box",
  tool: "claude",
  model: "m",
  modelDisplay: "M",
  modelResolved: "m",
  time: BASE + i * 60_000,
  workspaceKey: "peer:ws",
  workspaceName: "ws",
  inputOther: 10,
  output: 1,
  inputCacheRead: 0,
  inputCacheCreation: 0,
  costCny: 0.01,
  credits: 0,
  session: `p${i}`,
});

/** A local page as the store would return it for [start, start+lim). */
const localPageOf = (all, start, lim) => ({
  rows: all.slice(start, start + lim),
  total: all.length,
  limit: lim,
  offset: start,
  start,
});

/** Rows newest-first, the order store.recordsPage()'s ORDER BY produces. */
const newestFirst = (n) => Array.from({ length: n }, (_, i) => localRow(n - 1 - i));

test("mergeRecordsPage: device=all with an empty peer cache respects offset (bug #1)", () => {
  // The exact old failure path: no peer rows, so merge took the no-peer branch.
  // The server fetched the whole [0, offset+limit) window from rank 0.
  const all = newestFirst(50);
  const lim = 10;

  for (const page of [1, 2, 3, 4, 5]) {
    const off = (page - 1) * lim;
    const merged = mergeRecordsPage({
      localPage: localPageOf(all, 0, off + lim),
      localStart: 0,
      peerRecords: [],
      device: "all",
      limit: lim,
      offset: off,
    });
    assert.deepStrictEqual(
      merged.rows.map((r) => r.session),
      all.slice(off, off + lim).map((r) => r.session),
      `page ${page} must serve rows [${off}, ${off + lim}), not page 1`
    );
    assert.strictEqual(merged.total, all.length);
  }
});

test("mergeRecordsPage: local-only query pushes offset into SQL and still pages", () => {
  const all = newestFirst(30);
  const lim = 10;
  for (const page of [1, 2, 3]) {
    const off = (page - 1) * lim;
    const merged = mergeRecordsPage({
      localPage: localPageOf(all, off, lim),
      localStart: off,
      peerRecords: [],
      device: "local",
      limit: lim,
      offset: off,
    });
    assert.deepStrictEqual(merged.rows.map((r) => r.session), all.slice(off, off + lim).map((r) => r.session));
  }
});

test("mergeRecordsPage: peer-merged page keeps global time ordering past rank 500 (bug #2)", () => {
  // 800 local + 400 peer rows interleaved by time. The local window is fetched
  // from rank 0 with scanLimit = offset + limit, exactly as the server now
  // does, so a page deep past 500 still resolves.
  const local = newestFirst(800);
  const peer = Array.from({ length: 400 }, (_, i) => peerRow(799 - i * 2));
  const global = [...local, ...peer].sort((a, b) => b.time - a.time);

  const lim = 25;
  for (const page of [1, 2, 21, 40, 48]) {
    const off = (page - 1) * lim;
    const merged = mergeRecordsPage({
      localPage: localPageOf(local, 0, Math.min(off + lim, 20000)),
      localStart: 0,
      peerRecords: peer,
      device: "all",
      limit: lim,
      offset: off,
    });
    assert.deepStrictEqual(
      merged.rows.map((r) => `${r.device}:${r.session}`),
      global.slice(off, off + lim).map((r) => `${r.device}:${r.session}`),
      `page ${page} (offset ${off}) must interleave local and peer rows by time`
    );
    assert.strictEqual(merged.total, 1200);
  }
});

test("mergeRecordsPage: a page past the end is empty, not a stale page", () => {
  const all = newestFirst(12);
  const last = mergeRecordsPage({
    localPage: localPageOf(all, 10, 10),
    localStart: 10,
    peerRecords: [],
    device: "local",
    limit: 10,
    offset: 10,
  });
  assert.strictEqual(last.rows.length, 2);
  assert.strictEqual(last.total, 12);

  const beyond = mergeRecordsPage({
    localPage: localPageOf(all, 20, 10),
    localStart: 20,
    peerRecords: [],
    device: "local",
    limit: 10,
    offset: 20,
  });
  assert.strictEqual(beyond.rows.length, 0);
});

test("mergeRecordsPage: peer-only device pages without any local rows", () => {
  const peer = Array.from({ length: 60 }, (_, i) => peerRow(59 - i));
  const merged = mergeRecordsPage({
    localPage: null,
    peerRecords: peer,
    device: "box",
    limit: 20,
    offset: 40,
  });
  assert.deepStrictEqual(
    merged.rows.map((r) => r.session),
    peer.slice(40, 60).map((r) => r.session)
  );
  assert.strictEqual(merged.total, 60);
});

test("mergeRecordsPage: localStart falls back to localPage.start", () => {
  // Callers that omit localStart still line up, because recordsPage() reports
  // the absolute rank of its first row.
  const all = newestFirst(30);
  const merged = mergeRecordsPage({
    localPage: localPageOf(all, 20, 10),
    peerRecords: [],
    device: "local",
    limit: 10,
    offset: 20,
  });
  assert.deepStrictEqual(merged.rows.map((r) => r.session), all.slice(20, 30).map((r) => r.session));
});

test("store.recordsPage: scanLimit reaches past rank 500 while limit stays clamped (bug #2)", () => {
  assert.ok(store.open(), "store should open on node-sqlite-capable runtime");
  const now = Date.now();
  const records = Array.from({ length: 620 }, (_, i) => ({
    tool: "claude",
    time: now - (620 - i) * 60_000,
    model: "m",
    modelDisplay: "M",
    modelResolved: "m",
    inputOther: 1,
    output: 1,
    inputCacheRead: 0,
    inputCacheCreation: 0,
    credits: 0,
    project: "D:\\code\\demo",
    session: `s${i}`,
  }));
  const ingested = store.ingestTool({ tool: "claude", home: tmp, records, events: [], force: true });
  assert.ok(ingested.ok, `ingest ok: ${ingested.error || ""}`);

  const base = { tool: "all", workspace: "all", model: "all", resolved: "all" };

  // The public page size is still capped at 500.
  const clamped = store.recordsPage({ ...base, limit: 1000, offset: 0 });
  assert.strictEqual(clamped.limit, 500);
  assert.strictEqual(clamped.rows.length, 500);

  // The internal scan window is what lets a deep page resolve: ask for the
  // whole [0, offset+limit) window, then take the tail the caller wants.
  const off = 600;
  const lim = 10;
  const deep = store.recordsPage({ ...base, limit: lim, offset: 0, scanLimit: off + lim });
  assert.strictEqual(deep.rows.length, 610, "scanLimit widens the fetch past the 500 cap");
  assert.strictEqual(deep.start, 0);

  const merged = mergeRecordsPage({
    localPage: deep,
    localStart: deep.start,
    peerRecords: [],
    device: "all",
    limit: lim,
    offset: off,
  });
  assert.strictEqual(merged.rows.length, 10, "page past rank 500 is no longer blank");
  assert.strictEqual(merged.total, 620);
  // Newest-first: rank 600 is the 601st newest row.
  assert.deepStrictEqual(
    merged.rows.map((r) => r.session),
    deep.rows.slice(off, off + lim).map((r) => r.session)
  );
  // And it is genuinely a different page than rank 0.
  assert.notDeepStrictEqual(merged.rows.map((r) => r.session), deep.rows.slice(0, lim).map((r) => r.session));
});

test("store.recordsPage: reports start so callers can align a merged window", () => {
  assert.ok(store.open(), "store should open on node-sqlite-capable runtime");
  const page = store.recordsPage({ tool: "all", workspace: "all", model: "all", resolved: "all", limit: 5, offset: 15 });
  assert.strictEqual(page.start, 15);
  assert.strictEqual(page.offset, 15);
});

test("store.recordsPage: model filter matches the routing name OR the pricing identity (bug #5)", () => {
  assert.ok(store.open(), "store should open on node-sqlite-capable runtime");
  const now = Date.now();
  const ok = store.ingestTool({
    tool: "dsh",
    home: tmp,
    records: [
      {
        tool: "dsh",
        time: now - 60_000,
        model: "kimi-k2.5-20260127",
        modelDisplay: "Kimi K2.5",
        modelResolved: "kimi-k2.5",
        inputOther: 100,
        output: 10,
        inputCacheRead: 0,
        inputCacheCreation: 0,
        credits: 0,
        project: "w",
        session: "s-routed",
      },
    ],
    events: [],
    force: true,
  });
  assert.ok(ok.ok, `ingest ok: ${ok.error || ""}`);
  const base = { tool: "dsh", limit: 50, offset: 0 };
  // The UI builds its dropdown from `modelResolved || model`, so both spellings
  // must find the row — this used to be an AND against `model` alone and
  // returned an empty table for every routed model name.
  assert.strictEqual(store.recordsPage({ ...base, model: "kimi-k2.5" }).total, 1, "resolved name");
  assert.strictEqual(store.recordsPage({ ...base, model: "kimi-k2.5-20260127" }).total, 1, "routing name");
  assert.strictEqual(store.recordsPage({ ...base, resolved: "kimi-k2.5" }).total, 1, "explicit resolved filter");
  assert.strictEqual(store.recordsPage({ ...base, model: "no-such-model" }).total, 0);
});
