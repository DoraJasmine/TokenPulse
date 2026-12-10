"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");

/**
 * Local SQLite row store (node:sqlite) — see docs/architecture.md.
 *
 * One row per usage request (append-only, replaced per tool on rescan), plus
 * event counters and a one-time import of day-bucket cells for history whose
 * source files no longer exist (deleted/archived sessions).
 *
 * Invariants:
 *   - Token counts are integers; costs are computed at QUERY time from the
 *     current price table (same policy as buckets.js — a price update
 *     retroactively applies to all history with zero invalidation).
 *   - `bucketView()` reproduces the bucket shape so aggregateFromBuckets()
 *     consumes the store unchanged (equivalence guarded by test/store.test.js).
 *   - Legacy import skips any bucket whose source file still exists — those
 *     days come from the fresh scan, so the two sources never double count.
 *
 * Any failure (module missing, DB unreadable) disables the store; callers
 * fall back to the day-bucket path unchanged.
 */

const { DatabaseSync } = tryRequireSqlite();
const { rateKeyFor, priceForCell, RATE_KEYS, cellCostCny } = require("./pricing");
const { dayKey, timingAverages } = require("./aggregate");
const { normalizeWorkspace } = require("./workspaces");
const { validateRecord } = require("./record-schema");
const { assumedCacheModelKeys, rewriteCellAssumedCache } = require("./assumed-cache");

/**
 * Hard ceiling for one `recordsPage` scan. A page is 500 rows at most, but the
 * peer merge needs the whole `[0, offset + limit)` window in one query, and an
 * unbounded offset would let one request materialise the entire table. 20000
 * rows is far past any page a UI can show while keeping the query bounded.
 */
const MAX_SCAN_LIMIT = 20000;

function tryRequireSqlite() {
  try {
    return require("node:sqlite");
  } catch {
    return {};
  }
}

/**
 * Ordered schema migrations, guarded by PRAGMA user_version. Every future
 * schema change (new columns, indexes, backfills) appends ONE entry here;
 * open() applies pending migrations once, inside a transaction. Never edit
 * an already-shipped migration — always append.
 */
const MIGRATIONS = [
  {
    version: 1,
    name: "initial-schema",
    sql: `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS usage_records (
  id INTEGER PRIMARY KEY,
  tool TEXT NOT NULL,
  time INTEGER NOT NULL,
  day TEXT NOT NULL,
  hour INTEGER NOT NULL,
  device TEXT,
  workspace_key TEXT NOT NULL DEFAULT '__unknown__',
  workspace_name TEXT,
  model TEXT,
  model_display TEXT,
  model_resolved TEXT,
  model_provider TEXT,
  rate_key TEXT NOT NULL DEFAULT 'std',
  i INTEGER NOT NULL DEFAULT 0,
  o INTEGER NOT NULL DEFAULT 0,
  cr INTEGER NOT NULL DEFAULT 0,
  cc INTEGER NOT NULL DEFAULT 0,
  cs INTEGER,
  cl INTEGER,
  req INTEGER NOT NULL DEFAULT 1,
  est_req INTEGER NOT NULL DEFAULT 0,
  credits REAL NOT NULL DEFAULT 0,
  price_id TEXT,
  cost_estimated INTEGER NOT NULL DEFAULT 0,
  session TEXT,
  sig TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rec_tool_day ON usage_records(tool, day);
CREATE INDEX IF NOT EXISTS idx_rec_tool_model ON usage_records(tool, model);
CREATE INDEX IF NOT EXISTS idx_rec_tool_time ON usage_records(tool, time);
CREATE INDEX IF NOT EXISTS idx_rec_ws ON usage_records(workspace_key, day);
CREATE TABLE IF NOT EXISTS event_counts (
  tool TEXT NOT NULL,
  day TEXT NOT NULL,
  name TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (tool, day, name)
);
CREATE TABLE IF NOT EXISTS usage_daily_legacy (
  day TEXT NOT NULL,
  tool TEXT NOT NULL,
  model TEXT NOT NULL,
  rate_key TEXT NOT NULL,
  display TEXT,
  pricing_key TEXT,
  i INTEGER NOT NULL DEFAULT 0,
  o INTEGER NOT NULL DEFAULT 0,
  cr INTEGER NOT NULL DEFAULT 0,
  cc INTEGER NOT NULL DEFAULT 0,
  cs INTEGER,
  cl INTEGER,
  req INTEGER NOT NULL DEFAULT 0,
  est_req INTEGER NOT NULL DEFAULT 0,
  credits REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (day, tool, model, rate_key)
);
`,
  },
  {
    version: 2,
    name: "request-timing",
    // Column-adding migrations must be guarded: real databases can carry a
    // HIGHER user_version than MIGRATIONS.length (older builds bumped it
    // further), which would otherwise skip these with a version gate.
    run(db) {
      addColumnIfMissing(db, "usage_records", "latency_ms", "ALTER TABLE usage_records ADD COLUMN latency_ms INTEGER");
      addColumnIfMissing(db, "usage_records", "first_token_ms", "ALTER TABLE usage_records ADD COLUMN first_token_ms INTEGER");
      addColumnIfMissing(db, "usage_records", "duration_ms", "ALTER TABLE usage_records ADD COLUMN duration_ms INTEGER");
    },
  },
  {
    version: 3,
    name: "native-request-id",
    run(db) {
      addColumnIfMissing(db, "usage_records", "native_id", "ALTER TABLE usage_records ADD COLUMN native_id TEXT");
    },
  },
  {
    version: 4,
    name: "orca-bot-display-names",
    sql: `
UPDATE usage_records
SET workspace_name = workspace_name || ' (Orca)'
WHERE REPLACE(workspace_key, '\\', '/') GLOB '*.orca/bots/*'
  AND workspace_name IS NOT NULL
  AND workspace_name NOT LIKE '% (Orca)';
`,
  },
  {
    version: 5,
    name: "decode-legacy-kimi-wd-names",
    // Old kimi-code rows ingested before wd_* name resolution carry the raw
    // dir id ("wd_c_82179da17054") as display name — decode the human part.
    run(db) {
      const rows = db
        .prepare("SELECT id, workspace_name FROM usage_records WHERE workspace_name GLOB 'wd_*'")
        .all();
      const upd = db.prepare("UPDATE usage_records SET workspace_name = ? WHERE id = ?");
      for (const r of rows) {
        const m = String(r.workspace_name || "").match(/^wd_(.+)_[0-9a-f]+$/);
        if (!m) continue;
        let decoded = m[1];
        try {
          decoded = decodeURIComponent(decoded);
        } catch {
          /* 非法百分号序列按原样使用 */
        }
        const name = decoded.replace(/_/g, " ").trim();
        if (name && name !== r.workspace_name) upd.run(name, r.id);
      }
    },
  },
  {
    version: 6,
    name: "session-token-index",
    sql: `
CREATE INDEX IF NOT EXISTS idx_rec_tool_session ON usage_records(tool, session);
`,
  },
];

/** Guarded ALTER for idempotent column migrations. */
function addColumnIfMissing(db, table, column, ddl) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!cols.some((c) => c.name === column)) db.exec(ddl);
}

/** Apply migrations. Every migration is idempotent, so ALL of them run on
 *  every open — a version gate alone is unsafe because databases created by
 *  older builds can carry a HIGHER user_version than MIGRATIONS.length, which
 *  would silently skip late-added migrations. */
function applyMigrations() {
  for (const migration of MIGRATIONS) {
    try {
      db.exec("BEGIN");
      if (migration.sql) db.exec(migration.sql);
      if (typeof migration.run === "function") migration.run(db);
      db.exec("COMMIT");
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
        /* ignore */
      }
      throw err;
    }
  }
  db.exec(`PRAGMA user_version = ${MIGRATIONS.length}`);
}

/** Current applied schema version (0 when the store is closed). */
function schemaVersion() {
  if (!db) return 0;
  const row = db.prepare("PRAGMA user_version").get();
  return Number(row && row.user_version) || 0;
}

function defaultDbPath() {
  return path.join(os.homedir(), ".doramonitor", "doramonitor.db");
}

let db = null;
let dbPath = null;
let sessionTokenCache = null; // { dbPath, dataVersion, byExact, bySuffix }
// PRAGMA data_version ignores writes on this connection, so usageQuery's LRU
// also keys off an in-process counter bumped on every local commit.
let localWriteSeq = 0;
const usageQueryCache = new Map();
let usageCacheHits = 0;
let usageCacheMisses = 0;

function bumpLocalWrite() {
  localWriteSeq += 1;
  usageQueryCache.clear();
  sessionTokenCache = null;
}

function dataVersion() {
  if (!db) return 0;
  try {
    const row = db.prepare("PRAGMA data_version").get();
    return row ? Number(row.data_version) || 0 : 0;
  } catch {
    return 0;
  }
}

function dbRevision() {
  return db ? `${dbPath}|${localWriteSeq}|${dataVersion()}` : "closed";
}

function usageCacheStats() {
  return { hits: usageCacheHits, misses: usageCacheMisses, size: usageQueryCache.size };
}

/** Open (or reuse) the store. Returns false when unavailable.
 *  First successful open wins — later calls reuse it (tests pass an
 *  explicit tmpdir path; production resolves DORAMONITOR_DB or the default). */
function open(dbPathOverride) {
  if (!DatabaseSync) return false;
  if (db) return true;
  const p = dbPathOverride || process.env.DORAMONITOR_DB || defaultDbPath();
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    db = new DatabaseSync(p);
    db.exec("PRAGMA journal_mode = WAL");
    // daemon 与 web 两个进程并发写同一库;无 busy_timeout 时并发写会立即
    // SQLITE_BUSY,表现为偶发"刷新无效"。
    db.exec("PRAGMA busy_timeout = 5000");
    applyMigrations();
    dbPath = p;
    return true;
  } catch (err) {
    console.warn(`[doramonitor] row store unavailable (${p}):`, err && err.message ? err.message : err);
    if (process.env.DORAMONITOR_STORE_DEBUG) console.warn(err && err.stack ? err.stack : err);
    db = null;
    dbPath = null;
    return false;
  }
}

function isAvailable() {
  return !!db;
}

function close() {
  if (db) {
    try {
      db.close();
    } catch {
      /* ignore */
    }
  }
  db = null;
  dbPath = null;
  bumpLocalWrite();
}

function getMeta(key) {
  const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(key);
  return row ? row.value : null;
}

function setMeta(key, value) {
  db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, String(value));
}

/** Cheap per-tool fingerprint so unchanged light tools skip re-ingestion.
 *
 * Includes the DERIVED pricing fields (modelResolved / costEstimated /
 * priceId), not just the raw token counts: an identity-mapping or price-table
 * fix changes those without touching any source record, and a token-only
 * fingerprint would keep the stale rows forever. Bumping a version prefix by
 * hand (fp6 → fp7 …) only papers over that for one release. */
function fingerprintOf(records, events) {
  let sumTime = 0;
  let sumTokens = 0;
  let sumReq = 0;
  let sumTiming = 0;
  let derived = 0;
  for (const r of records || []) {
    sumTime += r.time || 0;
    sumTokens += (r.inputOther || 0) + (r.output || 0) + (r.inputCacheRead || 0) + (r.inputCacheCreation || 0);
    const n = Number(r.requests);
    sumReq += Number.isFinite(n) && n >= 0 ? n : 1;
    // Timing fields participate too: a parser upgrade that starts deriving
    // latency/TTFT for unchanged sessions must re-ingest, or the store keeps
    // NULL timing forever.
    sumTiming += (r.latencyMs || 0) + (r.firstTokenMs || 0) + (r.durationMs || 0);
    // Cheap order-sensitive mix of the model identity and derived fields;
    // collisions are harmless (a rare needless re-ingest), misses are not.
    derived = (derived * 31 + hash32(String(r.model || "")) + hash32(String(r.modelDisplay || "")) + hash32(String(r.modelResolved || "")) + hash32(String(r.priceId || "")) + hash32(String(r.project || "")) + hash32(String(r.nativeId || "")) + (r.costEstimated ? 7 : 0)) | 0;
  }
  let evCount = 0;
  for (const e of events || []) evCount += 1;
  return `${(records || []).length}|${sumTime}|${sumTokens}|${sumReq}|${sumTiming}|${evCount}|${derived}`;
}

/** 32-bit FNV-1a; only used to mix strings into the fingerprint. */
function hash32(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h | 0;
}

function recordSig(rec) {
  return crypto
    .createHash("sha1")
    .update(
      [
        rec.tool || "",
        rec.time || 0,
        rec.model || "",
        rec.inputOther || 0,
        rec.output || 0,
        rec.inputCacheRead || 0,
        rec.inputCacheCreation || 0,
        rec.credits || 0,
        rec.session || "",
      ].join("\u0000")
    )
    .digest("hex");
}

/** Timing guard: keep only finite non-negative millisecond integers.
 *  null/undefined stay null (Number(null) is 0 — never store fake zeros). */
function nonNegMs(value) {
  if (value == null) return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}

/**
 * Replace one tool's rows with its current scan output. No-op when the
 * fingerprint is unchanged (light tools rescan on every collect tick).
 * `home` is the tool data home (needed for kimi wd_* → workDir mapping).
 */
function toolRowCount(tool) {
  if (!open()) return 0;
  return db.prepare("SELECT COUNT(*) AS n FROM usage_records WHERE tool = ?").get(tool).n;
}

function ingestTool({ tool, home, records, events, force = false }) {
  if (!open()) return { ok: false, skipped: true };
  const fp = fingerprintOf(records, events);
  // fp12: native_id column + timing backfill — the bump forces one re-ingest
  // per tool so existing history gains native ids and timing.
  if (!force && getMeta(`fp12:${tool}`) === fp) return { ok: true, skipped: true };

  // 空扫描守卫:一次瞬态扫描失败(如对端 WAL 库短暂不可读)不应删光该工具
  // 的全部历史;真实的"数据清零"在源文件恢复可读后由下一次正常扫描完成。
  const beforeCount = db.prepare("SELECT COUNT(*) AS n FROM usage_records WHERE tool = ?").get(tool).n;
  if (!(records || []).length && beforeCount > 0 && !force) {
    return { ok: true, skipped: true, emptyGuard: true, rows: 0 };
  }
  const insert = db.prepare(`
    INSERT OR IGNORE INTO usage_records
      (tool, time, day, hour, device, workspace_key, workspace_name, model, model_display,
       model_resolved, model_provider, rate_key, i, o, cr, cc, cs, cl, req, est_req,
       credits, price_id, cost_estimated, session, sig, latency_ms, first_token_ms, duration_ms, native_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertEvent = db.prepare(`
    INSERT INTO event_counts (tool, day, name, count) VALUES (?, ?, ?, ?)
    ON CONFLICT (tool, day, name) DO UPDATE SET count = count + excluded.count
  `);

  try {
    db.exec("BEGIN IMMEDIATE");
    db.prepare("DELETE FROM usage_records WHERE tool = ?").run(tool);
    let rows = 0;
    let invalid = 0;
    for (const raw of records || []) {
      if (!raw || raw.kind === "event") continue;
      // Normalize then validate at the contract boundary (M3.5 ②): malformed
      // records are skipped and counted, never silently folded.
      const rec = raw.time == null ? { ...raw, time: 0 } : raw;
      const check = validateRecord(rec);
      if (!check.ok) {
        invalid += 1;
        continue;
      }
      const rate = rateKeyFor(rec.modelResolved || rec.model, rec, rec.time);
      const reqs = Number.isFinite(Number(rec.requests)) && Number(rec.requests) >= 0 ? Number(rec.requests) : 1;
      const ws = normalizeWorkspace(tool, rec, home);
      const short = rec.inputCacheCreationShort;
      const long = rec.inputCacheCreationLong;
      insert.run(
        tool,
        rec.time || 0,
        dayKey(rec.time || 0),
        new Date(rec.time || 0).getHours(),
        rec.device || null,
        ws.workspaceKey,
        ws.workspaceName || null,
        rec.model || "unknown",
        rec.modelDisplay || null,
        rec.modelResolved || null,
        rec.modelProvider || null,
        rate.key,
        rec.inputOther || 0,
        rec.output || 0,
        rec.inputCacheRead || 0,
        rec.inputCacheCreation || 0,
        short == null ? null : short,
        long == null ? null : long,
        reqs,
        rate.estimated ? reqs : 0,
        rec.credits || 0,
        rec.priceId || null,
        rec.costEstimated ? 1 : 0,
        rec.session || null,
        recordSig(rec),
        nonNegMs(rec.latencyMs),
        nonNegMs(rec.firstTokenMs),
        nonNegMs(rec.durationMs),
        rec.nativeId ? String(rec.nativeId).slice(0, 200) : null
      );
      rows += 1;
    }
    db.prepare("DELETE FROM event_counts WHERE tool = ?").run(tool);
    for (const ev of events || []) {
      if (!ev || !ev.eventName) continue;
      insertEvent.run(tool, dayKey(ev.time || 0), ev.eventName, 1);
    }
    setMeta(`fp12:${tool}`, fp);
    db.exec("COMMIT");
    bumpLocalWrite();
    return { ok: true, rows, invalid };
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* ignore */
    }
    return { ok: false, error: String(err && err.message) };
  }
}

/** Cell totals for one grouped row set, priced at query time. */
function priceRows({ fxRate, customPrices }) {
  const priceCache = new Map();
  const priceFor = (model, key) => {
    const k = `${model}\u0000${key}`;
    if (!priceCache.has(k)) priceCache.set(k, priceForCell(model, key, { fxRate, customPrices }));
    return priceCache.get(k);
  };
  return { priceFor, cellCost: cellCostCny };
}

/** Cell totals for one grouped row set, priced at query time.
 *  Timing sums stay 0 when no request carried timing — consumers treat a
 *  zero sum as "unknown" and render "—" rather than a bogus zero average. */
function cellTotals(cell) {
  return {
    requests: cell.req || 0,
    inputOther: cell.i || 0,
    output: cell.o || 0,
    inputCacheRead: cell.cr || 0,
    inputCacheCreation: cell.cc || 0,
    credits: cell.credits || 0,
    costCny: 0,
    cacheSavedCny: 0,
    totalTokens: (cell.i || 0) + (cell.o || 0) + (cell.cr || 0) + (cell.cc || 0),
    durMs: cell.dur || 0,
    ftMs: cell.ft || 0,
    latMs: cell.lat || 0,
    // Matched timing denominators (CC Switch population filtering at cell
    // granularity): a non-null SUM means the cell carried timing, so every
    // request in the cell counts; the speed numerator is the cell's output.
    timedOut: cell.dur != null && cell.dur > 0 ? cell.o || 0 : 0,
    durReqs: cell.dur != null && cell.dur > 0 ? cell.req || 0 : 0,
    ftReqs: cell.ft != null && cell.ft > 0 ? cell.req || 0 : 0,
    latReqs: cell.lat != null && cell.lat > 0 ? cell.req || 0 : 0,
  };
}

function addTotals(target, src) {
  target.requests += src.requests;
  target.inputOther += src.inputOther;
  target.output += src.output;
  target.inputCacheRead += src.inputCacheRead;
  target.inputCacheCreation += src.inputCacheCreation;
  target.credits += src.credits;
  target.costCny += src.costCny;
  target.cacheSavedCny = (target.cacheSavedCny || 0) + (src.cacheSavedCny || 0);
  target.totalTokens += src.totalTokens;
  target.durMs = (target.durMs || 0) + (src.durMs || 0);
  target.ftMs = (target.ftMs || 0) + (src.ftMs || 0);
  target.latMs = (target.latMs || 0) + (src.latMs || 0);
  target.timedOut = (target.timedOut || 0) + (src.timedOut || 0);
  target.durReqs = (target.durReqs || 0) + (src.durReqs || 0);
  target.ftReqs = (target.ftReqs || 0) + (src.ftReqs || 0);
  target.latReqs = (target.latReqs || 0) + (src.latReqs || 0);
}

/** Cache-read savings for one cell in CNY: cached tokens are billed at the
 *  cache-hit rate instead of the plain input rate. Unknown price → 0. */
function cacheSavedCny(cell, price) {
  if (!price || !Number.isFinite(price.input) || !Number.isFinite(price.cacheHit)) return 0;
  const saved = ((cell.cr || 0) * (price.input - price.cacheHit)) / 1e6;
  return saved > 0 ? saved : 0;
}

/** Zero-padded continuous YYYY-MM-DD list from..to (inclusive). Pure string
 *  math on day keys — no timezone drift since both ends come from dayKey(). */
function continuousDays(fromDay, toDay) {
  if (!fromDay || !toDay || fromDay > toDay) return [];
  const start = Date.parse(`${fromDay}T00:00:00Z`);
  const end = Date.parse(`${toDay}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return [];
  const out = [];
  for (let ms = start; ms <= end; ms += 86400000) {
    out.push(new Date(ms).toISOString().slice(0, 10));
  }
  return out;
}

/** Distinct session ids for the shared filters (usage_records only — legacy
 *  day rows carry no session identity). Sessions span models/rate keys, so
 *  this runs as its own grouped COUNT(DISTINCT) beside the cell aggregation. */
function sessionCounts(filters) {
  const { where, params } = filterSql(filters);
  const rows = db
    .prepare(
      `SELECT tool, COUNT(DISTINCT session) AS n FROM usage_records ${
        where.length ? "WHERE " + where.join(" AND ") : ""
      } GROUP BY tool`
    )
    .all(...params);
  const byTool = {};
  let total = 0;
  for (const r of rows) {
    byTool[r.tool] = r.n || 0;
    total += r.n || 0;
  }
  return { total, byTool };
}

function hitRateOf(t) {
  const denom = t.inputOther + t.inputCacheRead + t.inputCacheCreation;
  return denom > 0 ? t.inputCacheRead / denom : 0;
}

/** WHERE fragment for the shared filters. `resolvedColumn` selects which
 *  column the resolved filter matches — "pricing_key" for the legacy table.
 *  `sinceMs` filters record time (epoch ms) for rolling windows (e.g. 24h);
 *  only valid against usage_records — legacy rows must be skipped. */
const { parseListParam, sqlIn, sqlModelMatch } = require("./list-filter");

function filterSql({ tool, workspace, model, resolved, startDay, endDay, sinceMs, untilMs, resolvedColumn = "model_resolved" }) {
  const where = [];
  const params = [];
  sqlIn("tool", parseListParam(tool), where, params);
  if (startDay) {
    where.push("day >= ?");
    params.push(startDay);
  }
  if (endDay) {
    where.push("day <= ?");
    params.push(endDay);
  }
  if (sinceMs) {
    where.push("time >= ?");
    params.push(sinceMs);
  }
  if (untilMs) {
    where.push("time < ?");
    params.push(untilMs);
  }
  sqlIn("workspace_key", parseListParam(workspace), where, params);
  // Model filter matches routing name OR pricing identity so merged multi-tool
  // rows stay complete when the UI stores either model or modelResolved.
  sqlModelMatch("model", resolvedColumn, parseListParam(model), where, params);
  sqlIn(resolvedColumn, parseListParam(resolved), where, params);
  return { where, params };
}

/** Cells grouped per (day, tool, model, rate_key) — the shared aggregate base.
 *  Legacy imported rows are included when no workspace filter is set (they
 *  carry no workspace identity), keeping /api/usage/query totals consistent
 *  with the bucketView path that /api/summary consumes.
 *  `byHour` additionally groups per hour-of-day (usage_records only — legacy
 *  day rows carry no hour), used for single-day and rolling-24h windows. */
function groupedCells(filters, { byHour = false } = {}) {
  const { where, params } = filterSql(filters);
  const select = `SELECT day${byHour ? ", hour" : ""}, tool, model, MAX(model_display) AS model_display, MAX(model_resolved) AS model_resolved,
              rate_key, SUM(i) AS i, SUM(o) AS o, SUM(cr) AS cr, SUM(cc) AS cc,
              SUM(cs) AS cs, SUM(cl) AS cl, SUM(req) AS req, SUM(est_req) AS est_req, SUM(credits) AS credits,
              SUM(CASE WHEN req = 0 THEN 1 ELSE 0 END) AS zero_req_rows,
              SUM(latency_ms) AS lat, SUM(first_token_ms) AS ft, SUM(duration_ms) AS dur`;
  const group = byHour ? `GROUP BY day, hour, tool, model, rate_key` : `GROUP BY day, tool, model, rate_key`;
  const rows = db
    .prepare(`${select} FROM usage_records ${where.length ? "WHERE " + where.join(" AND ") : ""} ${group}`)
    .all(...params);
  const legacyOk = (!filters.workspace || filters.workspace === "all") && !filters.sinceMs && !filters.untilMs;
  if (legacyOk) {
    const legacyFilter = filterSql({ ...filters, resolvedColumn: "pricing_key" });
    const legacyRows = db
      .prepare(
        `SELECT day, tool, model, MAX(display) AS model_display, MAX(pricing_key) AS model_resolved,
              rate_key, SUM(i) AS i, SUM(o) AS o, SUM(cr) AS cr, SUM(cc) AS cc,
              SUM(cs) AS cs, SUM(cl) AS cl, SUM(req) AS req, SUM(est_req) AS est_req, SUM(credits) AS credits,
              SUM(CASE WHEN req = 0 THEN 1 ELSE 0 END) AS zero_req_rows
       FROM usage_daily_legacy ${legacyFilter.where.length ? "WHERE " + legacyFilter.where.join(" AND ") : ""} ${group}`
      )
      .all(...legacyFilter.params);
    rows.push(...legacyRows);
  }
  return rows;
}

/**
 * Full aggregate for /api/usage/query — same pricing semantics as
 * aggregateFromBuckets (query-time priceForCell on the resolved key).
 * `singleDay` fills the hourly distribution (FR-11).
 * `sinceMs` turns the window into a rolling one (e.g. last 24h): cells are
 * grouped day+hour and filtered on record time; hourly is always filled.
 */
function usageQueryCacheKey(params) {
  const sinceMs = params.sinceMs == null ? null : Math.floor(Number(params.sinceMs) / 60_000);
  return JSON.stringify([
    dbRevision(),
    dayKey(Date.now()),
    params.startDay ?? null,
    params.endDay ?? null,
    params.tool ?? "all",
    params.workspace ?? "all",
    params.model ?? "all",
    params.resolved ?? "all",
    params.singleDay ?? null,
    sinceMs,
    null,
    Boolean(params.perRange),
    Number(params.fxRate) || 0,
    params.customPrices || null,
  ]);
}

/** Rolling millisecond windows and intra-day slices stay uncached. */
function usageQueryCacheable(params) {
  if (params.untilMs != null) return false;
  if (params.singleDay != null && params.sinceMs != null) return false;
  return true;
}

function usageQuery({ startDay, endDay = null, tool = "all", workspace = "all", model = "all", resolved = "all", singleDay = null, sinceMs = null, untilMs = null, perRange = false, fxRate, customPrices }) {
  if (!open()) return null;
  const cacheParams = { startDay, endDay, tool, workspace, model, resolved, singleDay, sinceMs, untilMs, perRange, fxRate, customPrices };
  const cacheKey = usageQueryCacheable(cacheParams) ? usageQueryCacheKey(cacheParams) : null;
  if (cacheKey && usageQueryCache.has(cacheKey)) {
    usageCacheHits += 1;
    const hit = usageQueryCache.get(cacheKey);
    usageQueryCache.delete(cacheKey);
    usageQueryCache.set(cacheKey, hit);
    return structuredClone(hit);
  }
  const { priceFor, cellCost } = priceRows({ fxRate, customPrices });
  const filters = { tool, workspace, model, resolved, startDay, endDay, sinceMs, untilMs };

  // Fill hourly series only for rolling 24h / today / short (<=48h) windows so
  // multi-week custom ranges stay day-granular instead of generating thousands of hours.
  const hourlyWindow = Boolean(sinceMs && (!untilMs || untilMs - sinceMs <= 48 * 3600_000));

  const totals = { requests: 0, inputOther: 0, output: 0, inputCacheRead: 0, inputCacheCreation: 0, costCny: 0, credits: 0, totalTokens: 0, cacheSavedCny: 0 };
  const byDay = new Map();
  const byModel = new Map();
  const byWorkspace = new Map();
  const byTool = new Map();
  const byToolDay = new Map();
  const byToolHour = new Map();
  const byModelDay = new Map();
  const byModelHour = new Map();
  const byHour = singleDay || hourlyWindow ? new Map() : null;

  const accCell = (groupMap, key, cell, price) => {
    if (!groupMap.has(key)) {
      groupMap.set(key, { requests: 0, inputOther: 0, output: 0, inputCacheRead: 0, inputCacheCreation: 0, costCny: 0, credits: 0, totalTokens: 0, cacheSavedCny: 0, cacheAssumed: false });
    }
    const row = groupMap.get(key);
    const priced = cellTotals(cell);
    priced.costCny = cellCost(cell, price);
    priced.cacheSavedCny = cacheSavedCny(cell, price);
    addTotals(row, priced);
    return row;
  };

  const cellsRaw = groupedCells(filters, { byHour: hourlyWindow });
  // 零命中且总量 >2M 的 (tool,model)：按假定 90% 命中改写 cell 后再计价，保证总览/明细/图表一致。
  const assumeKeys = assumedCacheModelKeys(cellsRaw);
  const cells = assumeKeys.size
    ? cellsRaw.map((cell) => {
        const mk = `${cell.tool}\u0000${cell.model}`;
        return assumeKeys.has(mk) ? rewriteCellAssumedCache(cell) : cell;
      })
    : cellsRaw;
  for (const cell of cells) {
    const price = priceFor(cell.model_resolved || cell.model, cell.rate_key);
    const priced = cellTotals(cell);
    priced.costCny = cellCost(cell, price);
    priced.cacheSavedCny = cacheSavedCny(cell, price);
    addTotals(totals, priced);
    accCell(byDay, cell.day, cell, price);
    const cellToolKey = `${cell.tool}\u0000${cell.model}`;
    const cellIsAssumed = Boolean(
      cell.cacheAssumed ||
        assumeKeys.has(cellToolKey) ||
        (cell.tool === "cursor" && (cell.zero_req_rows ?? ((cell.req || 0) === 0 ? 1 : 0)) > 0)
    );
    const toolRow = accCell(byTool, cell.tool, cell, price);
    if (cellIsAssumed) toolRow.cacheAssumed = true;
    accCell(byToolDay, `${cell.tool}\u0000${cell.day}`, cell, price);
    // Case-fold pricing identity so GLM-5.3-Flash / glm-5.3-flash merge.
    const mk = String(cell.model_resolved || cell.model || "").toLowerCase();
    accCell(byModelDay, `${mk}\u0000${cell.day}`, cell, price);
    if (hourlyWindow && byHour) accCell(byHour, `${cell.day}\u0000${String(cell.hour).padStart(2, "0")}`, cell, price);
    if (hourlyWindow) {
      const hh = String(cell.hour).padStart(2, "0");
      accCell(byToolHour, `${cell.tool}\u0000${cell.day}\u0000${hh}`, cell, price);
      const modelHourKey = `${String(cell.model_resolved || cell.model || "").toLowerCase()}\u0000${cell.day}\u0000${hh}`;
      accCell(byModelHour, modelHourKey, cell, price);
    }

    // Merge across tools by pricing identity so overview/insights show one row
    // with tools[] when the same model is used via multiple clients.
    if (!byModel.has(mk)) {
      byModel.set(mk, {
        model: cell.model,
        modelDisplay: cell.model_display || cell.model,
        modelResolved: cell.model_resolved || cell.model,
        tool: cell.tool,
        tools: [],
        _toolTokens: Object.create(null),
        priceId: null,
        costEstimated: false,
        cacheAssumed: false,
        estReq: 0,
        credits: 0,
        requests: 0, inputOther: 0, output: 0, inputCacheRead: 0, inputCacheCreation: 0, costCny: 0, totalTokens: 0, cacheSavedCny: 0,
      });
    }
    const m = byModel.get(mk);
    const mp = cellTotals(cell);
    mp.costCny = cellCost(cell, price);
    mp.cacheSavedCny = priced.cacheSavedCny;
    addTotals(m, mp);
    m.credits += cell.credits || 0;
    m.estReq += cell.est_req || 0;
    m._toolTokens[cell.tool] = (m._toolTokens[cell.tool] || 0) + (mp.totalTokens || 0);
    if ((cell.model_display || cell.model) && (!m.modelDisplay || m.modelDisplay === m.model)) {
      m.modelDisplay = cell.model_display || cell.model;
      m.model = cell.model;
    }
    const p = priceFor(cell.model_resolved || cell.model, cell.rate_key);
    if (!m.priceId && p.id) m.priceId = p.id;
    if (p.estimated || (cell.est_req || 0) > 0) m.costEstimated = true;
    if (cellIsAssumed) {
      m.cacheAssumed = true;
      m.costEstimated = true;
    }
  }

  for (const m of byModel.values()) {
    const ranked = Object.entries(m._toolTokens).sort((a, b) => b[1] - a[1]);
    m.tools = ranked.map(([id]) => id);
    m.tool = m.tools[0] || m.tool;
    delete m._toolTokens;
  }

  // Hourly for a single day (no rolling window): per-hour rows — separate
  // cheap grouped query. The sinceMs path already produced hour-level cells.
  let hourly = [];
  if (byHour && hourlyWindow) {
    hourly = [...byHour.entries()]
      .sort((a, b) => (a[0] < b[0] ? -1 : 1))
      .map(([key, t]) => {
        const [day, hh] = key.split("\u0000");
        const hour = Number(hh);
        return { hour, day, label: `${day.slice(5)} ${hh}:00`, ...t, cacheHitRate: hitRateOf(t), ...timingAverages(t) };
      });
  } else if (singleDay) {
    const { where, params } = filterSql({ ...filters, startDay: singleDay, endDay: singleDay });
    const rows = db
      .prepare(
        `SELECT hour, tool, model, MAX(model_resolved) AS model_resolved, rate_key,
                SUM(i) AS i, SUM(o) AS o, SUM(cr) AS cr, SUM(cc) AS cc,
                SUM(cs) AS cs, SUM(cl) AS cl, SUM(req) AS req, SUM(credits) AS credits
         FROM usage_records ${where.length ? "WHERE " + where.join(" AND ") : ""}
         GROUP BY hour, tool, model, rate_key`
      )
      .all(...params);
    const hourMap = new Map();
    for (const cell of rows) {
      const price = priceFor(cell.model_resolved || cell.model, cell.rate_key);
      const t = cellTotals(cell);
      t.costCny = cellCost(cell, price);
      if (!hourMap.has(cell.hour)) {
        hourMap.set(cell.hour, { hour: cell.hour, requests: 0, inputOther: 0, output: 0, inputCacheRead: 0, inputCacheCreation: 0, costCny: 0, credits: 0, totalTokens: 0, cacheSavedCny: 0 });
      }
      addTotals(hourMap.get(cell.hour), t);
    }
    hourly = [...hourMap.values()].sort((a, b) => a.hour - b.hour).map((t) => ({ label: `${String(t.hour).padStart(2, "0")}:00`, ...t }));
  }

  // Workspace breakdown (records only — legacy rows carry no workspace).
  if (!workspace || workspace === "all") {
    const wf = { tool, model, resolved, startDay, endDay, sinceMs, untilMs };
    const { where, params } = filterSql(wf);
    const rows = db
      .prepare(
        `SELECT workspace_key, MAX(workspace_name) AS workspace_name, tool,
                SUM(i) AS i, SUM(o) AS o, SUM(cr) AS cr, SUM(cc) AS cc, SUM(req) AS req, SUM(credits) AS credits
         FROM usage_records ${where.length ? "WHERE " + where.join(" AND ") : ""}
         GROUP BY workspace_key, tool`
      )
      .all(...params);
    for (const row of rows) {
      let w = byWorkspace.get(row.workspace_key);
      if (!w) {
        w = {
          workspaceKey: row.workspace_key,
          workspaceName: row.workspace_name || row.workspace_key,
          requests: 0,
          totalTokens: 0,
          inputOther: 0,
          output: 0,
          inputCacheRead: 0,
          inputCacheCreation: 0,
          credits: 0,
          tools: [],
        };
        byWorkspace.set(row.workspace_key, w);
      }
      const toolTokens = (row.i || 0) + (row.o || 0) + (row.cr || 0) + (row.cc || 0);
      w.tools.push({ tool: row.tool, totalTokens: toolTokens, requests: row.req || 0 });
      w.requests += row.req || 0;
      w.inputOther += row.i || 0;
      w.output += row.o || 0;
      w.inputCacheRead += row.cr || 0;
      w.inputCacheCreation += row.cc || 0;
      w.totalTokens += toolTokens;
      w.credits += row.credits || 0;
    }
  }

  const daily = [...byDay.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([date, t]) => ({ date, ...t, cacheHitRate: hitRateOf(t), ...timingAverages(t) }));
  for (const t of [totals, ...byWorkspace.values(), ...byTool.values()]) {
    t.cacheHitRate = hitRateOf(t);
  }
  Object.assign(totals, timingAverages(totals));

  // perRange: unfiltered-by-range totals for today/7d/30d/all so the UI can
  // keep its range switcher working while workspace/model filters stay active.
  let perRangeOut = null;
  if (perRange) {
    const nowMs = Date.now();
    const startFor = (days) => (days ? dayKey(nowMs - (days - 1) * 86400_000) : null);
    perRangeOut = {};
    for (const [name, rangeStart] of [
      ["today", dayKey(nowMs)],
      ["7d", startFor(7)],
      ["30d", startFor(30)],
      ["all", null],
    ]) {
      const acc = { requests: 0, inputOther: 0, output: 0, inputCacheRead: 0, inputCacheCreation: 0, costCny: 0, credits: 0, totalTokens: 0 };
      for (const cell of groupedCells({ tool, workspace, model, resolved, startDay: rangeStart, endDay: null })) {
        const t = cellTotals(cell);
        t.costCny = cellCost(cell, priceFor(cell.model_resolved || cell.model, cell.rate_key));
        addTotals(acc, t);
      }
      acc.cacheHitRate = hitRateOf(acc);
      perRangeOut[name] = acc;
    }
  }

  // Per-provider / per-model daily series for charts only.
  // 热力/趋势最多 90 个本地日历日；`daily`/totals/三表在 range=all 时仍是全历史。
  const CHART_MAX_DAYS = 90;
  const dayKeys = [...byDay.keys()].filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && d >= "2000-01-01").sort();
  const tools = [...byTool.entries()]
    .map(([id, row]) => ({ tool: id, ...row }))
    .sort((a, b) => b.totalTokens - a.totalTokens);
  const lastDay = endDay || dayKey(Date.now());
  const firstDay = startDay || dayKeys[0] || null;
  let dates = continuousDays(firstDay, lastDay);
  if (dates.length > CHART_MAX_DAYS) dates = dates.slice(-CHART_MAX_DAYS);
  const dailyByTool = {
    dates,
    totals: dates.map((date) => {
      const row = byDay.get(date);
      return { date, totalTokens: row ? row.totalTokens : 0, costCny: row ? row.costCny : 0, requests: row ? row.requests : 0 };
    }),
    series: tools.map((t) => ({
      key: t.tool,
      values: dates.map((date) => {
        const row = byToolDay.get(`${t.tool}\u0000${date}`);
        return row ? row.totalTokens : 0;
      }),
      valuesCost: dates.map((date) => {
        const row = byToolDay.get(`${t.tool}\u0000${date}`);
        return row ? row.costCny : 0;
      }),
    })),
  };
  // Top models for insight trend (same date axis as dailyByTool).
  const modelRows = [...byModel.values()].sort((a, b) => b.totalTokens - a.totalTokens);
  const TOP_MODELS = 8;
  const topModels = modelRows.slice(0, TOP_MODELS);
  const modelDayKey = (m) => String(m.modelResolved || m.model || "").toLowerCase();
  const topModelKeys = new Set(topModels.map(modelDayKey));
  const dailyByModel = {
    dates,
    totals: dailyByTool.totals,
    series: [
      ...topModels.map((m) => {
        const mk = modelDayKey(m);
        return {
          key: mk,
          label: m.modelDisplay || m.model,
          modelDisplay: m.modelDisplay || m.model,
          values: dates.map((date) => {
            const row = byModelDay.get(`${mk}\u0000${date}`);
            return row ? row.totalTokens : 0;
          }),
          valuesCost: dates.map((date) => {
            const row = byModelDay.get(`${mk}\u0000${date}`);
            return row ? row.costCny : 0;
          }),
        };
      }),
      ...(modelRows.length > TOP_MODELS
        ? [
            {
              key: "__others__",
              label: "others",
              modelDisplay: "others",
              isOthers: true,
              values: dates.map((date) => {
                let sum = 0;
                for (const m of modelRows) {
                  const mk = modelDayKey(m);
                  if (topModelKeys.has(mk)) continue;
                  const row = byModelDay.get(`${mk}\u0000${date}`);
                  if (row) sum += row.totalTokens;
                }
                return sum;
              }),
            },
          ]
        : []),
    ],
  };
  // Rolling / today window: zero-fill hour labels from sinceMs → now, then
  // align per-tool and per-model series (same axis as hourly).
  let hourlyByTool = null;
  let hourlyByModel = null;
  if (hourlyWindow) {
    const labelOf = (day, hh) => `${day.slice(5)} ${hh}:00`;
    const labels = [];
    const startHour = new Date(sinceMs);
    startHour.setMinutes(0, 0, 0);
    const endHour = new Date(untilMs ? Math.max(sinceMs, untilMs - 1) : Date.now());
    endHour.setMinutes(0, 0, 0);
    for (let t = startHour.getTime(); t <= endHour.getTime(); t += 3600_000) {
      const d = new Date(t);
      const y = d.getFullYear();
      const m = String(d.getMonth() + 1).padStart(2, "0");
      const dd = String(d.getDate()).padStart(2, "0");
      const hh = String(d.getHours()).padStart(2, "0");
      labels.push(labelOf(`${y}-${m}-${dd}`, hh));
    }
    // Rebuild hourly rows on the filled axis (zero for quiet hours).
    const hourLookup = new Map(hourly.map((h) => [h.label, h]));
    // labels look like "MM-DD HH:00"; recover YYYY-MM-DD from the filled timeline.
    const dayByLabel = new Map();
    {
      for (let t = startHour.getTime(); t <= endHour.getTime(); t += 3600_000) {
        const d = new Date(t);
        const y = d.getFullYear();
        const mo = String(d.getMonth() + 1).padStart(2, "0");
        const dd = String(d.getDate()).padStart(2, "0");
        const hh = String(d.getHours()).padStart(2, "0");
        dayByLabel.set(labelOf(`${y}-${mo}-${dd}`, hh), `${y}-${mo}-${dd}`);
      }
    }
    hourly = labels.map((label) => {
      const existing = hourLookup.get(label);
      if (existing) return existing;
      const hh = Number(label.slice(-5, -3));
      return {
        hour: hh,
        day: dayByLabel.get(label) || null,
        label,
        requests: 0,
        inputOther: 0,
        output: 0,
        inputCacheRead: 0,
        inputCacheCreation: 0,
        costCny: 0,
        credits: 0,
        totalTokens: 0,
        cacheHitRate: 0,
      };
    });
    const packSeries = (map) => {
      const tokens = new Map();
      const cost = new Map();
      for (const [key, row] of map) {
        const [id, day, hh] = key.split("\u0000");
        const label = labelOf(day, hh);
        if (!tokens.has(id)) tokens.set(id, new Map());
        if (!cost.has(id)) cost.set(id, new Map());
        tokens.get(id).set(label, row.totalTokens);
        cost.get(id).set(label, row.costCny);
      }
      return [...tokens.entries()].map(([key, m]) => ({
        key,
        values: labels.map((label) => m.get(label) || 0),
        valuesCost: labels.map((label) => (cost.get(key) || new Map()).get(label) || 0),
      }));
    };
    hourlyByTool = { labels, series: packSeries(byToolHour) };
    const modelSeries = packSeries(byModelHour);
    const modelMeta = new Map(modelRows.map((m) => [modelDayKey(m), m]));
    hourlyByModel = {
      labels,
      series: modelSeries
        .map((s) => {
          const meta = modelMeta.get(s.key);
          return {
            ...s,
            label: meta?.modelDisplay || meta?.model || s.key,
            modelDisplay: meta?.modelDisplay || meta?.model || s.key,
          };
        })
        .sort((a, b) => {
          const sum = (s) => s.values.reduce((n, v) => n + v, 0);
          return sum(b) - sum(a);
        })
        .slice(0, 9),
    };
  }

  const result = {
    range: { startDay, endDay, singleDay },
    tool,
    workspace,
    model,
    totals,
    perRange: perRangeOut,
    daily,
    hourly,
    dailyByTool,
    dailyByModel,
    hourlyByTool,
    hourlyByModel,
    tools,
    sessions: sessionCounts(filters),
    models: [...byModel.values()].map((m) => ({ ...m, cacheHitRate: hitRateOf(m), ...timingAverages(m) })).sort((a, b) => b.totalTokens - a.totalTokens),
    workspaces: [...byWorkspace.values()].sort((a, b) => b.totalTokens - a.totalTokens),
  };
  if (cacheKey) {
    usageCacheMisses += 1;
    usageQueryCache.set(cacheKey, result);
    while (usageQueryCache.size > 32) usageQueryCache.delete(usageQueryCache.keys().next().value);
    return structuredClone(result);
  }
  return result;
}

/** Totals for a single window — the period-over-period (环比) base. */
function usageTotals({ startDay = null, endDay = null, sinceMs = null, untilMs = null, tool = "all", workspace = "all", model = "all", resolved = "all", fxRate, customPrices }) {
  if (!open()) return null;
  const { priceFor, cellCost } = priceRows({ fxRate, customPrices });
  const cellsRaw = groupedCells({ tool, workspace, model, resolved, startDay, endDay, sinceMs, untilMs });
  const assumeKeys = assumedCacheModelKeys(cellsRaw);
  const acc = { requests: 0, inputOther: 0, output: 0, inputCacheRead: 0, inputCacheCreation: 0, costCny: 0, credits: 0, totalTokens: 0 };
  for (const cell of cellsRaw) {
    const c = assumeKeys.has(`${cell.tool}\u0000${cell.model}`) ? rewriteCellAssumedCache(cell) : cell;
    const t = cellTotals(c);
    t.costCny = cellCost(c, priceFor(c.model_resolved || c.model, c.rate_key));
    addTotals(acc, t);
  }
  acc.cacheHitRate = hitRateOf(acc);
  return acc;
}

/** Paginated per-request rows (FR-11/FR-12 detail lists).
 *
 *  `limit` is the page size and stays clamped to 500. `scanLimit` is an
 *  internal widening used by the peer merge, which needs the whole window
 *  `[0, offset + limit)` in one shot to interleave two sorted sources
 *  correctly; it is never reachable from a query parameter. */
function recordsPage({
  fromMs = 0,
  toMs = null,
  tool = "all",
  workspace = "all",
  model = "all",
  resolved = "all",
  limit = 50,
  offset = 0,
  scanLimit,
  fxRate,
  customPrices,
}) {
  if (!open()) return null;
  const where = [];
  const params = [];
  sqlIn("tool", parseListParam(tool), where, params);
  if (fromMs) {
    where.push("time >= ?");
    params.push(fromMs);
  }
  if (toMs) {
    where.push("time < ?");
    params.push(toMs);
  }
  sqlIn("workspace_key", parseListParam(workspace), where, params);
  // Same OR semantics as filterSql(): the UI picks `modelResolved || model`, so
  // an AND here would blank the request log for every routed model name.
  sqlModelMatch("model", "model_resolved", parseListParam(model), where, params);
  sqlIn("model_resolved", parseListParam(resolved), where, params);
  const whereSql = where.length ? "WHERE " + where.join(" AND ") : "";
  const total = db.prepare(`SELECT COUNT(*) AS n FROM usage_records ${whereSql}`).get(...params).n;
  const rows = db
    .prepare(
      `SELECT time, tool, model, model_display, model_resolved, workspace_key, workspace_name, rate_key,
              i, o, cr, cc, cs, cl, req, credits, cost_estimated, session, latency_ms, first_token_ms, duration_ms, native_id
       FROM usage_records ${whereSql}
       ORDER BY time DESC LIMIT ? OFFSET ?`
    )
    .all(
      ...params,
      scanLimit == null
        ? Math.min(Math.max(1, limit | 0), 500)
        : Math.max(1, Math.min(scanLimit | 0, MAX_SCAN_LIMIT)),
      Math.max(0, offset | 0)
    );
  const { priceFor, cellCost } = priceRows({ fxRate, customPrices });
  return {
    rows: rows.map((r) => {
      const price = priceFor(r.model_resolved || r.model, r.rate_key || "std");
      const costCny = r.credits > 0 ? 0 : cellCost(r, price);
      return {
        time: r.time,
        tool: r.tool,
        model: r.model,
        modelDisplay: r.model_display,
        modelResolved: r.model_resolved,
        workspaceKey: r.workspace_key,
        workspaceName: r.workspace_name,
        inputOther: r.i,
        output: r.o,
        inputCacheRead: r.cr,
        inputCacheCreation: r.cc,
        totalTokens: (r.i || 0) + (r.o || 0) + (r.cr || 0) + (r.cc || 0),
        requests: r.req,
        credits: r.credits,
        costCny,
        costEstimated: !!r.cost_estimated || !!(price && price.estimated),
        cacheAssumed: r.tool === "cursor" && (r.req || 0) === 0,
        session: r.session,
        latencyMs: r.latency_ms,
        firstTokenMs: r.first_token_ms,
        durationMs: r.duration_ms,
        nativeId: r.native_id,
        device: "local",
        peer: false,
      };
    }),
    total,
    limit: Math.min(Math.max(1, limit | 0), 500),
    offset: Math.max(0, offset | 0),
    /** Absolute rank of `rows[0]` — the merge needs it to line the window up. */
    start: Math.max(0, offset | 0),
  };
}

/** Distinct workspace rows for the filter dropdown. */
function workspaceOptions() {
  if (!open()) return [];
  const rows = db
    .prepare(
      `SELECT workspace_key AS workspaceKey, MAX(workspace_name) AS workspaceName, COUNT(*) AS n
       FROM usage_records GROUP BY workspace_key ORDER BY n DESC`
    )
    .all();
  return rows;
}

// ---------------------------------------------------------------------------
// bucketView adapter — reproduces buckets.js shape from SQL so
// aggregateFromBuckets/mergeBuckets/byToolFromBuckets consume it unchanged.
// ---------------------------------------------------------------------------

/** Build one tool's view (records + legacy) into a single pseudo-bucket. */
function bucketView({ tool = "all" } = {}) {
  if (!open()) return null;
  const usageDays = {};
  const ensure = (day, toolId, model, display, pricingKey) => {
    usageDays[day] ||= {};
    usageDays[day][toolId] ||= {};
    const models = usageDays[day][toolId];
    if (!models[model]) {
      models[model] = { display: display || model, pricingKey: pricingKey || model };
    }
    return models[model];
  };
  const ensureCell = (entry, rateKey) => {
    if (!entry[rateKey]) entry[rateKey] = { i: 0, o: 0, cr: 0, cc: 0, req: 0, estReq: 0, credits: 0 };
    return entry[rateKey];
  };
  const mergeCell = (cell, row) => {
    cell.i += row.i || 0;
    cell.o += row.o || 0;
    cell.cr += row.cr || 0;
    cell.cc += row.cc || 0;
    if (row.cs != null) cell.cs = (cell.cs || 0) + row.cs;
    if (row.cl != null) cell.cl = (cell.cl || 0) + row.cl;
    if (row.lat != null) cell.lat = (cell.lat || 0) + row.lat;
    if (row.ft != null) cell.ft = (cell.ft || 0) + row.ft;
    if (row.dur != null) cell.dur = (cell.dur || 0) + row.dur;
    cell.req += row.req || 0;
    cell.estReq += row.est_req || 0;
    cell.credits += row.credits || 0;
  };

  const where = tool && tool !== "all" ? "WHERE tool = ?" : "";
  const params = tool && tool !== "all" ? [tool] : [];
  const rows = db
    .prepare(
      `SELECT day, tool, model, MAX(model_display) AS model_display, MAX(model_resolved) AS model_resolved,
              rate_key, SUM(i) AS i, SUM(o) AS o, SUM(cr) AS cr, SUM(cc) AS cc,
              SUM(cs) AS cs, SUM(cl) AS cl, SUM(req) AS req, SUM(est_req) AS est_req, SUM(credits) AS credits,
              SUM(latency_ms) AS lat, SUM(first_token_ms) AS ft, SUM(duration_ms) AS dur
       FROM usage_records ${where} GROUP BY day, tool, model, rate_key`
    )
    .all(...params);
  for (const row of rows) {
    const entry = ensure(row.day, row.tool, row.model, row.model_display, row.model_resolved);
    mergeCell(ensureCell(entry, row.rate_key), row);
  }
  const legacyRows = db
    .prepare(
      `SELECT day, tool, model, MAX(display) AS display, MAX(pricing_key) AS pricing_key,
              rate_key, SUM(i) AS i, SUM(o) AS o, SUM(cr) AS cr, SUM(cc) AS cc,
              SUM(cs) AS cs, SUM(cl) AS cl, SUM(req) AS req, SUM(est_req) AS est_req, SUM(credits) AS credits
       FROM usage_daily_legacy ${where} GROUP BY day, tool, model, rate_key`
    )
    .all(...params);
  for (const row of legacyRows) {
    const entry = ensure(row.day, row.tool, row.model, row.display, row.pricing_key);
    mergeCell(ensureCell(entry, row.rate_key), row);
  }

  const eventDays = {};
  const evRows = db
    .prepare(`SELECT day, tool, name, count FROM event_counts ${where}`)
    .all(...params);
  for (const row of evRows) {
    eventDays[row.day] ||= {};
    eventDays[row.day][row.tool] ||= {};
    eventDays[row.day][row.tool][row.name] = (eventDays[row.day][row.tool][row.name] || 0) + row.count;
  }
  return { usageDays, eventDays };
}

// ---------------------------------------------------------------------------
// Legacy bucket import — history whose source files no longer exist.
// ---------------------------------------------------------------------------

/**
 * Import day-bucket cells for buckets whose source file is gone. Sources
 * that still exist are skipped: their history is re-ingested from the fresh
 * scan, so the two sources never double count.
 * entries: [{ toolId, home }] — home resolves bucket.source (relPath).
 */
function importLegacyBuckets(entries) {
  if (!open()) return { ok: false, imported: 0, skippedExisting: 0, missing: 0 };
  const bucketsDir =
    process.env.DORAMONITOR_BUCKETS_DIR || path.join(os.homedir(), ".doramonitor", "buckets");
  const cellSum = new Map();
  let skippedExisting = 0;
  let missing = 0;
  for (const { toolId, home } of entries || []) {
    if (!home) continue;
    const dir = path.join(bucketsDir, toolId.replace(/[^A-Za-z0-9_-]/g, "_"));
    let files = [];
    try {
      files = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
    } catch {
      continue;
    }
    for (const f of files) {
      let bucket;
      try {
        bucket = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
      } catch {
        continue;
      }
      if (!bucket || typeof bucket !== "object" || !bucket.usageDays) continue;
      const absSource = bucket.source ? path.join(home, bucket.source) : null;
      if (absSource) {
        try {
          if (fs.existsSync(absSource)) {
            skippedExisting += 1;
            continue;
          }
        } catch {
          /* treat as missing */
        }
      }
      missing += 1;
      for (const [day, tools] of Object.entries(bucket.usageDays || {})) {
        for (const [tool, models] of Object.entries(tools || {})) {
          for (const [model, entry] of Object.entries(models || {})) {
            for (const rateKey of RATE_KEYS) {
              const cell = entry[rateKey];
              if (!cell) continue;
              const key = `${day}|${tool}|${model}|${rateKey}`;
              const cur = cellSum.get(key) || {
                day, tool, model, rate_key: rateKey,
                display: entry.display || model,
                pricing_key: entry.pricingKey || model,
                i: 0, o: 0, cr: 0, cc: 0, cs: null, cl: null, req: 0, est_req: 0, credits: 0,
              };
              cur.i += cell.i || 0;
              cur.o += cell.o || 0;
              cur.cr += cell.cr || 0;
              cur.cc += cell.cc || 0;
              if (cell.cs != null) cur.cs = (cur.cs || 0) + cell.cs;
              if (cell.cl != null) cur.cl = (cur.cl || 0) + cell.cl;
              cur.req += cell.req || 0;
              cur.est_req += cell.estReq || 0;
              cur.credits += cell.credits || 0;
              cellSum.set(key, cur);
            }
          }
        }
      }
    }
  }
  try {
    db.exec("BEGIN IMMEDIATE");
    db.prepare("DELETE FROM usage_daily_legacy").run();
    const insert = db.prepare(`
      INSERT OR REPLACE INTO usage_daily_legacy
        (day, tool, model, rate_key, display, pricing_key, i, o, cr, cc, cs, cl, req, est_req, credits)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const row of cellSum.values()) {
      insert.run(row.day, row.tool, row.model, row.rate_key, row.display, row.pricing_key,
        row.i, row.o, row.cr, row.cc, row.cs, row.cl, row.req, row.est_req, row.credits);
    }
    setMeta("legacy_imported_at", String(Date.now()));
    db.exec("COMMIT");
    bumpLocalWrite();
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* ignore */
    }
    return { ok: false, error: String(err && err.message) };
  }
  return { ok: true, imported: cellSum.size, skippedExisting, missing };
}

function stats() {
  if (!open()) return null;
  const records = db.prepare("SELECT COUNT(*) AS n FROM usage_records").get().n;
  const legacy = db.prepare("SELECT COUNT(*) AS n FROM usage_daily_legacy").get().n;
  const events = db.prepare("SELECT COUNT(*) AS n FROM event_counts").get().n;
  return { records, legacyCells: legacy, events, dbPath };
}

const SESSION_UUID_SUFFIX_RE =
  /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

function normalizeSessionSuffix(sessionId) {
  const s = String(sessionId || "").trim();
  if (!s) return "";
  const stripped = s.replace(/^(?:session-|sess_)/i, "");
  const m = SESSION_UUID_SUFFIX_RE.exec(stripped);
  return (m ? m[1] : stripped).toLowerCase();
}

/**
 * Return an O(1) lookup function `(tool, sessionId) -> { input, output, cacheRead, cacheWrite, total, requests } | null`.
 * Guarded by `PRAGMA data_version` so repeated `/api/sessions` calls hit memory unless DB changed.
 * Never calls `open()` by itself so pure unit tests without a store do not bind global paths.
 */
function sessionTokenLookup() {
  if (!isAvailable()) return null;
  let dataVersion = 0;
  try {
    const dv = db.prepare("PRAGMA data_version").get();
    dataVersion = dv ? Number(dv.data_version) || 0 : 0;
  } catch {
    dataVersion = 0;
  }

  if (
    !sessionTokenCache ||
    sessionTokenCache.dbPath !== dbPath ||
    sessionTokenCache.dataVersion !== dataVersion
  ) {
    const byExact = new Map();
    const bySuffix = new Map();
    const rows = db
      .prepare(
        `SELECT tool, session,
                COALESCE(SUM(i), 0) AS input,
                COALESCE(SUM(o), 0) AS output,
                COALESCE(SUM(cr), 0) AS cacheRead,
                COALESCE(SUM(cc), 0) AS cacheWrite,
                COALESCE(SUM(req), 0) AS requests
         FROM usage_records
         WHERE session IS NOT NULL AND session != ''
         GROUP BY tool, session`
      )
      .all();
    for (const r of rows) {
      const input = Number(r.input) || 0;
      const output = Number(r.output) || 0;
      const cacheRead = Number(r.cacheRead) || 0;
      const cacheWrite = Number(r.cacheWrite) || 0;
      const total = input + output + cacheRead + cacheWrite;
      const entry = {
        input,
        output,
        cacheRead,
        cacheWrite,
        total,
        requests: Number(r.requests) || 0,
      };
      byExact.set(`${r.tool}\u0000${r.session}`, entry);
      const suf = normalizeSessionSuffix(r.session);
      if (suf) {
        const sk = `${r.tool}\u0000${suf}`;
        if (!bySuffix.has(sk)) bySuffix.set(sk, entry);
      }
    }
    sessionTokenCache = { dbPath, dataVersion, byExact, bySuffix };
  }

  const cache = sessionTokenCache;
  return (tool, sessionId) => {
    if (!tool || !sessionId) return null;
    const exact = cache.byExact.get(`${tool}\u0000${sessionId}`);
    if (exact) return exact;
    const suf = normalizeSessionSuffix(sessionId);
    return suf ? cache.bySuffix.get(`${tool}\u0000${suf}`) || null : null;
  };
}

module.exports = {
  open,
  close,
  isAvailable,
  schemaVersion,
  MIGRATIONS,
  ingestTool,
  toolRowCount,
  bucketView,
  usageQuery,
  usageTotals,
  recordsPage,
  workspaceOptions,
  importLegacyBuckets,
  sessionTokenLookup,
  stats,
  defaultDbPath,
  dataVersion,
  dbRevision,
  usageCacheStats,
};
