"use strict";

const { emptyRecord } = require("./base");
const {
  cursorHome,
  isCursorInstalled,
  readCursorUsageCache,
  wakeCursorRefresh,
  stateDbPath,
} = require("../cursor-usage");

/**
 * Cursor tool adapter.
 *
 * Cursor keeps no token counts locally — usage lives in the account
 * dashboard (api/dashboard/v2/query-daily-usage, see ../cursor-usage.js).
 * Collection is synchronous, so `scan()` never blocks on the network: it
 * returns the persisted daily cells immediately and wakes a background
 * refresh, which the next collect tick picks up.
 *
 * One record per (day, model):
 *   time = local midnight of that day (API only labels days; midnight keeps
 *            "today" / rolling-24h hourly charts from dropping future-noon cells)
 *   tokens = API total only (no input/output/cache split) — we assume a
 *            90% cache-hit mix for pricing / hit-rate (see ASSUMED_CACHE_HIT)
 *   requests = 0 — the API exposes no request count
 *   costCny = CNY from the price table (never API contractedCost USD)
 */

const { costForUsage } = require("../pricing");
const { loadSettings } = require("../settings");

const SYNTH_SESSION = "cursor";
const NOTE_KEY = "toolCursorNote";
/** Cursor API gives no cache split; assume this hit rate for billing & stats. */
const ASSUMED_CACHE_HIT = 0.9;

/** YYYY-MM-DD → local midnight epoch ms (avoids DST edges / UTC day shifting). */
function dayMs(day) {
  const [y, m, d] = String(day).split("-").map(Number);
  return new Date(y, m - 1, d, 0, 0, 0, 0).getTime();
}

/**
 * Split an opaque token total into inputOther + cacheRead at ASSUMED_CACHE_HIT.
 * Remainder stays in inputOther so totals never drift from the API count.
 */
function splitAssumedCache(tokens) {
  const total = Math.max(0, Math.floor(Number(tokens) || 0));
  const inputCacheRead = Math.round(total * ASSUMED_CACHE_HIT);
  return { inputOther: total - inputCacheRead, inputCacheRead, inputCacheCreation: 0, output: 0 };
}

/** Persisted daily cells → normalized records. */
function recordsFromCells(cells, settings) {
  let pricingSettings = settings;
  if (pricingSettings === undefined) {
    try {
      pricingSettings = loadSettings();
    } catch {
      pricingSettings = null;
    }
  }
  const out = [];
  for (const cell of cells || []) {
    const tokens = Number(cell.tokens) || 0;
    if (tokens <= 0) continue;
    const time = dayMs(cell.day);
    if (!Number.isFinite(time)) continue;
    const model = String(cell.model || "unknown");
    const split = splitAssumedCache(tokens);
    const cost = costForUsage(model, { ...split, time }, { settings: pricingSettings });
    const rec = emptyRecord("cursor");
    rec.time = time;
    rec.model = model;
    rec.modelDisplay = model;
    rec.modelResolved = model;
    rec.inputOther = split.inputOther;
    rec.output = split.output;
    rec.inputCacheRead = split.inputCacheRead;
    rec.inputCacheCreation = split.inputCacheCreation;
    rec.costCny = cost.total;
    // Always estimated: opaque total + assumed 90% cache hit (ignore API USD).
    rec.costEstimated = true;
    rec.priceId = cost.priceId;
    // The API has no request count — never claim one.
    rec.requests = 0;
    rec.session = SYNTH_SESSION;
    rec.sessionHint = { session: SYNTH_SESSION, project: null };
    out.push(rec);
  }
  out.sort((a, b) => b.time - a.time);
  return out;
}

const tool = {
  id: "cursor",
  label: "Cursor",
  /** No source files describe freshness (the credential DB changes on every
   *  Cursor write), so collect must re-enter scan() every tick; the TTL guard
   *  inside cursor-usage.js decides when to hit the network. */
  alwaysScan: true,
  noteKey: NOTE_KEY,

  defaultHome() {
    return cursorHome();
  },

  isAvailable(home) {
    return isCursorInstalled(home);
  },

  sourceFiles() {
    return [];
  },

  scan(home, { cacheFile } = {}) {
    wakeCursorRefresh({ home, cacheFile });
    const cached = readCursorUsageCache(cacheFile);
    const cells = cached ? cached.cells : [];
    let settings = null;
    try {
      settings = loadSettings();
    } catch {
      settings = null;
    }
    const records = recordsFromCells(cells, settings);
    const errors = [];
    if (!cached) {
      errors.push({ file: stateDbPath(home), message: "Cursor usage not fetched yet" });
    } else if (cached.reason) {
      errors.push({ message: `Cursor usage refresh failed: ${cached.reason}` });
    }
    return {
      records,
      events: [],
      meta: {
        filesScanned: 1,
        filesReread: 0,
        linesSeen: cells.length,
        recordCount: records.length,
        home,
        fetchedAt: cached ? cached.fetchedAt : null,
        assumedCacheHit: ASSUMED_CACHE_HIT,
        errors,
      },
    };
  },
};

module.exports = tool;
module.exports.dayMs = dayMs;
module.exports.recordsFromCells = recordsFromCells;
module.exports.splitAssumedCache = splitAssumedCache;
module.exports.ASSUMED_CACHE_HIT = ASSUMED_CACHE_HIT;
