"use strict";

/**
 * When a (tool, model) aggregate reports 0% cache hit but huge volume,
 * the upstream likely omitted cache fields (e.g. dsh/trae). Re-split input
 * at ASSUMED_CACHE_HIT so cost/hit-rate match Cursor's assumed-90% rule.
 */

const ASSUMED_CACHE_HIT = 0.9;
const ASSUME_CACHE_MIN_TOKENS = 2_000_000;

function hitRateOf(row) {
  const denom = (row.inputOther || 0) + (row.inputCacheRead || 0) + (row.inputCacheCreation || 0);
  return denom > 0 ? (row.inputCacheRead || 0) / denom : 0;
}

function totalTokensOf(row) {
  if (Number.isFinite(row.totalTokens) && row.totalTokens > 0) return row.totalTokens;
  return (row.inputOther || 0) + (row.output || 0) + (row.inputCacheRead || 0) + (row.inputCacheCreation || 0);
}

/** True when this aggregate should get the assumed-90% treatment. */
function needsAssumedCache(row) {
  if (!row) return false;
  if (totalTokensOf(row) <= ASSUME_CACHE_MIN_TOKENS) return false;
  if ((row.inputCacheRead || 0) > 0 || (row.inputCacheCreation || 0) > 0) return false;
  return hitRateOf(row) <= 0;
}

/**
 * Re-split inputOther into cache-read / uncached at ASSUMED_CACHE_HIT.
 * Output and cache-write unchanged. Returns a new object; marks cacheAssumed.
 */
function applyAssumedCacheSplit(row) {
  const inputOther = Math.max(0, Math.floor(Number(row.inputOther) || 0));
  const inputCacheRead = Math.round(inputOther * ASSUMED_CACHE_HIT);
  const nextOther = inputOther - inputCacheRead;
  return {
    ...row,
    inputOther: nextOther,
    inputCacheRead,
    inputCacheCreation: row.inputCacheCreation || 0,
    totalTokens:
      nextOther +
      (row.output || 0) +
      inputCacheRead +
      (row.inputCacheCreation || 0),
    cacheAssumed: true,
    costEstimated: true,
  };
}

/**
 * Rewrite a store cell ({i,o,cr,cc,...}) the same way before pricing.
 */
function rewriteCellAssumedCache(cell) {
  const i = cell.i || 0;
  const cr = cell.cr || 0;
  const cc = cell.cc || 0;
  if (cr > 0 || cc > 0) return cell;
  const inputCacheRead = Math.round(i * ASSUMED_CACHE_HIT);
  return {
    ...cell,
    i: i - inputCacheRead,
    cr: inputCacheRead,
    cacheAssumed: true,
  };
}

/**
 * Pass-1 helper: accumulate raw cell tokens into model buckets, return Set of
 * `${tool}\0${model}` keys that need assumed cache.
 */
function assumedCacheModelKeys(cells) {
  const byModel = new Map();
  for (const cell of cells || []) {
    const mk = `${cell.tool}\u0000${cell.model}`;
    if (!byModel.has(mk)) {
      byModel.set(mk, { inputOther: 0, output: 0, inputCacheRead: 0, inputCacheCreation: 0, totalTokens: 0 });
    }
    const m = byModel.get(mk);
    m.inputOther += cell.i || 0;
    m.output += cell.o || 0;
    m.inputCacheRead += cell.cr || 0;
    m.inputCacheCreation += cell.cc || 0;
    m.totalTokens += (cell.i || 0) + (cell.o || 0) + (cell.cr || 0) + (cell.cc || 0);
  }
  const keys = new Set();
  for (const [mk, row] of byModel) {
    if (needsAssumedCache(row)) keys.add(mk);
  }
  return keys;
}

/**
 * After classic aggregate models are built, rewrite any that need assumed
 * cache and fold cost/token deltas into totals (+ optional byTool map).
 * `reprice(modelRow)` must return { total, priceId? }.
 */
function applyAssumedCacheToAggregate({ models, totals, byTool, reprice }) {
  if (!Array.isArray(models) || typeof reprice !== "function") return models;
  for (const m of models) {
    if (!needsAssumedCache(m)) continue;
    const before = {
      inputOther: m.inputOther || 0,
      inputCacheRead: m.inputCacheRead || 0,
      inputCacheCreation: m.inputCacheCreation || 0,
      costCny: m.costCny || 0,
      totalTokens: totalTokensOf(m),
    };
    Object.assign(m, applyAssumedCacheSplit(m));
    // Credits-billed rows carry no CNY cost — the credit count IS the price.
    // Repricing them would show a credit charge AND a yuan charge for the same
    // tokens (the double-billing store.js avoids with `credits > 0 ? 0 : …`).
    if ((m.credits || 0) > 0) {
      m.cacheHitRate = hitRateOf(m);
      m.costEstimated = true;
      const dIO = (m.inputOther || 0) - before.inputOther;
      const dCR = (m.inputCacheRead || 0) - before.inputCacheRead;
      if (totals) {
        totals.inputOther = (totals.inputOther || 0) + dIO;
        totals.inputCacheRead = (totals.inputCacheRead || 0) + dCR;
        totals.totalTokens =
          (totals.inputOther || 0) +
          (totals.output || 0) +
          (totals.inputCacheRead || 0) +
          (totals.inputCacheCreation || 0);
        totals.cacheHitRate = hitRateOf(totals);
      }
      if (byTool && m.tool && byTool.has(m.tool)) {
        const t = byTool.get(m.tool);
        t.inputOther = (t.inputOther || 0) + dIO;
        t.inputCacheRead = (t.inputCacheRead || 0) + dCR;
        t.totalTokens =
          (t.inputOther || 0) + (t.output || 0) + (t.inputCacheRead || 0) + (t.inputCacheCreation || 0);
        t.cacheHitRate = hitRateOf(t);
      }
      continue;
    }
    const priced = reprice(m) || { total: m.costCny || 0 };
    m.costCny = priced.total;
    if (priced.priceId) m.priceId = priced.priceId;
    m.cacheHitRate = hitRateOf(m);
    m.costEstimated = true;

    const dIO = (m.inputOther || 0) - before.inputOther;
    const dCR = (m.inputCacheRead || 0) - before.inputCacheRead;
    const dCost = (m.costCny || 0) - before.costCny;
    if (totals) {
      totals.inputOther = (totals.inputOther || 0) + dIO;
      totals.inputCacheRead = (totals.inputCacheRead || 0) + dCR;
      totals.costCny = (totals.costCny || 0) + dCost;
      totals.totalTokens =
        (totals.inputOther || 0) +
        (totals.output || 0) +
        (totals.inputCacheRead || 0) +
        (totals.inputCacheCreation || 0);
      totals.cacheHitRate = hitRateOf(totals);
    }
    if (byTool && m.tool && byTool.has(m.tool)) {
      const t = byTool.get(m.tool);
      t.inputOther = (t.inputOther || 0) + dIO;
      t.inputCacheRead = (t.inputCacheRead || 0) + dCR;
      t.costCny = (t.costCny || 0) + dCost;
      t.totalTokens =
        (t.inputOther || 0) + (t.output || 0) + (t.inputCacheRead || 0) + (t.inputCacheCreation || 0);
      t.cacheHitRate = hitRateOf(t);
    }
  }
  return models;
}

module.exports = {
  ASSUMED_CACHE_HIT,
  ASSUME_CACHE_MIN_TOKENS,
  needsAssumedCache,
  applyAssumedCacheSplit,
  rewriteCellAssumedCache,
  assumedCacheModelKeys,
  applyAssumedCacheToAggregate,
  hitRateOf,
};
