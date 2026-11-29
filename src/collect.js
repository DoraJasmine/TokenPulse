"use strict";

const { listTools, getTool, sourceFiles, fileStamp } = require("./tools");
const { loadModelMap } = require("./model-map");
const { bucketFromRecords } = require("./buckets");
const store = require("./store");

/**
 * Incremental, cached collector.
 *
 * - In-memory cache with a short TTL avoids rescanning on every request.
 * - Between TTLs, each tool's source files are probed with stat only;
 *   unchanged file sets reuse cached records instead of re-reading.
 * - force=true bypasses both layers (Refresh button).
 * - Phase 3: the snapshot also carries per-file DAY BUCKETS (day × tool ×
 *   model × rateKey token counts). Raw records are trimmed to a 30-day
 *   window (see RECORD_WINDOW_DAYS) plus a hard cap — everything older is
 *   represented by its buckets only, so resident memory stays bounded.
 */

const COLLECT_TTL_MS = 15_000;
/** Recent-records window: buckets cover all history; raw records (the
 *  "recent requests" table) only keep this many days (+1 day margin). */
const RECORD_WINDOW_DAYS = 30;
/** Hard cap on resident raw records — a single pathological day must not
 *  break the memory bound on its own. */
const RECORD_CAP = 20_000;
/** Heavy tools whose scan() accepts the incremental-bucket opts. */
const BUCKET_TOOLS = new Set(["kimi-code", "codex", "dsh"]);

/** SQLite row store (docs/architecture.md): when enabled,
 *  heavy tools scan their FULL history once per generation so the store sees
 *  complete records; the in-memory snapshot then trims to the recent window
 *  exactly as before. Any store failure silently degrades to bucket-only. */
const STORE_ENABLED = process.env.DORAMONITOR_DISABLE_STORE !== "1";
let legacyImported = false;

function recordSince(now) {
  return now - (RECORD_WINDOW_DAYS + 1) * 24 * 60 * 60 * 1000;
}

const cache = {
  scannedAt: 0,
  /** tool id -> { records, meta, home, buckets } */
  byTool: new Map(),
  /** tool id -> { files: [{path, mtimeMs, size, exists}] } */
  stamps: new Map(),
  /** snapshot built for the current scannedAt generation (records sorted once) */
  snapshot: null,
  storeComplete: false,
};

function stampsEqual(prev, files) {
  if (!prev || prev.length !== files.length) return false;
  for (let i = 0; i < files.length; i++) {
    const a = prev[i];
    const b = files[i];
    if (a.path !== b.path) return false;
    if (b.exists) {
      if (!a.exists || a.mtimeMs !== b.mtimeMs || a.size !== b.size) return false;
    } else if (a.exists) {
      return false;
    }
  }
  return true;
}

function probeStamps(tool, home) {
  // Sorted by path so a readdir-order change cannot read as "something
  // changed" and trigger a pointless full rescan.
  return sourceFiles(tool, home)
    .map((p) => {
      const st = fileStamp(p);
      return st
        ? { path: p, exists: true, mtimeMs: st.mtimeMs, size: st.size }
        : { path: p, exists: false };
    })
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

function scanTool(tool, home, since) {
  if (tool.id === "kimi-code") {
    const modelMap = loadModelMap(home);
    const out = tool.scan(home, modelMap, { recordSince: since });
    return { records: out.records, meta: out.meta, events: out.events, quota: out.quota, buckets: out.buckets || [], home };
  }
  if (BUCKET_TOOLS.has(tool.id)) {
    const out = tool.scan(home, { recordSince: since });
    return { records: out.records, meta: out.meta, events: out.events, quota: out.quota, quotaSamples: out.quotaSamples || [], buckets: out.buckets || [], home };
  }
  // Light tools: whole-scan each time (cheap); fold their output into
  // a single in-memory bucket so aggregation has ONE code path. Wrapped in
  // the same { relPath, bucket } shape the heavy tools emit.
  const out = tool.scan(home);
  return {
    records: out.records,
    meta: out.meta,
    events: out.events,
    quota: out.quota,
    buckets: [{ relPath: ":memory", bucket: bucketFromRecords(out.records || [], out.events || [], `${tool.id}:memory`, null) }],
    home,
  };
}

/**
 * Collect usage from all tools.
 * Returns { tools, byTool, records, scannedAt, fromCache }.
 */
function collect({ force = false } = {}) {
  const now = Date.now();

  if (
    !force &&
    cache.scannedAt &&
    now - cache.scannedAt < COLLECT_TTL_MS &&
    cache.byTool.size > 0
  ) {
    return { ...cachedSnapshot(), fromCache: true };
  }

  const tools = listTools();
  const since = recordSince(now);
  const storeOn = STORE_ENABLED && store.open();
  cache.storeComplete = Boolean(storeOn);
  const scanSince = storeOn ? 0 : since; // full records for the store, trimmed after ingest
  let reused = 0;
  let rescanned = 0;

  for (const tool of tools) {
    const definition = getTool(tool.id);
    if (!tool.available || !definition) {
      cache.byTool.delete(tool.id);
      cache.stamps.delete(tool.id);
      if (storeOn && definition && typeof definition.isPeerCovered === "function" && definition.isPeerCovered(tool.home)) {
        if (store.toolRowCount(tool.id) > 0) {
          store.ingestTool({ tool: tool.id, home: tool.home, records: [], events: [], force: true });
        }
      }
      continue;
    }
    const files = probeStamps(definition, tool.home);
    // Network/TTL-backed tools (cursor) have no meaningful file stamp: their
    // freshness is owned by the adapter, so they re-enter scan() every tick.
    if (!force && !definition.alwaysScan && stampsEqual(cache.stamps.get(tool.id), files)) {
      // Keep cached records; refresh stamp metadata only.
      cache.stamps.set(tool.id, files);
      reused += 1;
      continue;
    }
    try {
      const out = scanTool(definition, tool.home, scanSince);
      if (storeOn) {
        // Only wipe peer-covered WSL leftovers after a clean empty scan.
        // Transient DB/WAL failures (errors[]) must not bypass emptyGuard.
        const forceClearCovered = Boolean(
          out.meta?.peerCoveredWsl &&
          !(out.records || []).length &&
          store.toolRowCount(tool.id) > 0 &&
          !(out.meta?.errors || []).length
        );
        const ingested = store.ingestTool({
          tool: tool.id,
          home: tool.home,
          records: out.records,
          events: out.events,
          force: forceClearCovered,
        });
        if (ingested && ingested.ok === false) {
          // 入库失败(典型:双进程写锁)时删除 stamps,强制下一次 collect 重扫重试。
          cache.storeComplete = false;
          cache.stamps.delete(tool.id);
          console.warn(`[doramonitor] store ingest failed for ${tool.id}: ${ingested.error || "unknown"}`);
        }
        out.records = (out.records || []).filter((r) => (r.time || 0) >= since);
        if (out.records.length > RECORD_CAP) out.records.length = RECORD_CAP;
      }
      cache.byTool.set(tool.id, out);
      cache.stamps.set(tool.id, files);
      rescanned += 1;
    } catch (err) {
      const msg = err && err.message ? err.message : String(err || "scan failed");
      console.warn(`[doramonitor] collect failed for ${tool.id}: ${msg}`);
      // A broken tool must not take down the whole dashboard.
      if (!cache.byTool.has(tool.id)) {
        cache.byTool.set(tool.id, {
          records: [],
          meta: { filesScanned: 0, linesSeen: 0, recordCount: 0, home: tool.home, errors: [{ message: msg }] },
          home: tool.home,
          buckets: [],
        });
      } else {
        const prev = cache.byTool.get(tool.id);
        const prevErrors = Array.isArray(prev.meta?.errors) ? prev.meta.errors : [];
        cache.byTool.set(tool.id, {
          ...prev,
          meta: {
            ...(prev.meta || {}),
            errors: [...prevErrors.filter((e) => !e?._collectFailure), { message: `scan failed: ${msg}`, _collectFailure: true }],
          },
        });
      }
    }
  }

  cache.scannedAt = now;
  cache.snapshot = null; // new scan generation → rebuild the sorted snapshot once
  // One-time per process: import day-bucket cells whose source files are
  // gone (deleted/archived sessions) so full-history aggregates keep them.
  if (storeOn && !legacyImported) {
    legacyImported = true;
    try {
      store.importLegacyBuckets(
        tools
          .filter((t) => t.available && BUCKET_TOOLS.has(t.id))
          .map((t) => ({ toolId: t.id, home: t.home }))
      );
    } catch {
      /* best-effort — the bucket files remain on disk for a re-import */
    }
  }
  return { ...cachedSnapshot(), fromCache: false, reused, rescanned };
}

function cachedSnapshot() {
  if (!cache.snapshot) {
    const byTool = new Map(cache.byTool);
    const records = [];
    const events = [];
    const bucketsByTool = new Map();
    const tools = [];
    for (const [id, entry] of byTool) {
      for (const r of entry.records) records.push(r);
      if (entry.events) events.push(...entry.events);
      if (entry.buckets) bucketsByTool.set(id, entry.buckets.map((b) => b.bucket));
      tools.push({ id, recordCount: entry.records.length, meta: entry.meta });
    }
    // Newest-first, then the hard memory cap.
    records.sort((a, b) => b.time - a.time);
    if (records.length > RECORD_CAP) records.length = RECORD_CAP;
    events.sort((a, b) => b.time - a.time);
    cache.snapshot = { byTool, records, events, bucketsByTool, tools, scannedAt: cache.scannedAt, storeComplete: cache.storeComplete };
  }
  return cache.snapshot;
}

function recordsForSync(collected = collect()) {
  if (!STORE_ENABLED || !store.isAvailable() || collected.storeComplete === false) {
    return collected.records;
  }
  const records = [];
  const limit = 500;
  for (let offset = 0; ; offset += limit) {
    const page = store.recordsPage({ limit, offset, forSync: true });
    if (!page || page.rows.length === 0) break;
    records.push(...page.rows);
    if (records.length >= page.total || page.rows.length < page.limit) break;
  }
  return records;
}

/**
 * Drop all caches: the scan generation, the built snapshot, and every
 * tool's per-file parse cache. Must be called when pricing settings
 * change (cached records carry costCny computed under the old settings) and
 * after session files move or are deleted.
 */
function invalidate() {
  cache.scannedAt = 0;
  cache.snapshot = null;
  cache.stamps.clear();
  for (const tool of listTools()) {
    const definition = getTool(tool.id);
    if (definition && typeof definition.clearCache === "function") definition.clearCache();
  }
}

module.exports = { collect, recordsForSync, invalidate, COLLECT_TTL_MS, RECORD_WINDOW_DAYS, RECORD_CAP };
