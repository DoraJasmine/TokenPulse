"use strict";

/**
 * Summary aggregation service (middle layer).
 * Builds per-range aggregates + heatmaps for /api/summary.
 * server.js should only orchestrate collect → this module → display currency.
 */

const {
  summaryAllRanges,
  buildHeatmap,
  sliceHeatmap,
  aggregateFromBuckets,
  buildHeatmapFromDaily,
  recentFromRecords,
} = require("./aggregate");
const { mergeBuckets } = require("./buckets");

const aggCache = new Map();
const BUCKETS_DISABLED = process.env.DORAMONITOR_DISABLE_BUCKETS === "1";

function pricingCacheKey(settings) {
  const fx = Number(settings?.fxRate) > 0 ? Number(settings.fxRate) : 0;
  const custom = settings?.customPrices && typeof settings.customPrices === "object"
    ? JSON.stringify(settings.customPrices)
    : "";
  return `${fx}|${custom}`;
}

/**
 * Aggregated dashboard data for all ranges + heatmap, cached per scan generation.
 * Bucket path (default): aggregates from day-buckets with query-time pricing;
 * recent rows are injected from the raw-record window.
 * Fallback path (DORAMONITOR_DISABLE_BUCKETS=1): per-record aggregation.
 */
function ensureAggregates(collected, key, records, tool, buckets, settings) {
  const cacheKey = `${collected.scannedAt}|${key}|${tool}|${pricingCacheKey(settings)}`;
  const hit = aggCache.get(cacheKey);
  if (hit) return hit;
  let data;
  if (BUCKETS_DISABLED || !Array.isArray(buckets) || buckets.length === 0) {
    const pricing = { fxRate: settings?.fxRate, customPrices: settings?.customPrices };
    data = {
      perRange: summaryAllRanges(records, Date.now(), tool, { settings: pricing }),
      heatmap: buildHeatmap(records, Date.now(), 53, tool),
      toolEvents: null,
    };
    for (const r of Object.values(data.perRange)) {
      Object.assign(r, recentFromRecords(records, r.range, Date.now(), tool));
    }
  } else {
    const now = Date.now();
    const perRange = {};
    for (const range of ["today", "7d", "30d", "all"]) {
      const agg = aggregateFromBuckets(buckets, {
        range,
        nowMs: now,
        tool,
        fxRate: settings?.fxRate,
        customPrices: settings?.customPrices,
      });
      Object.assign(agg, recentFromRecords(records, range, now, tool, undefined, { calendar: true }));
      perRange[range] = agg;
    }
    const allDayMap = new Map(perRange.all.daily.map((d) => [d.date, d]));
    const mergedEvents = mergeBuckets(buckets).eventDays;
    data = {
      perRange,
      heatmap: buildHeatmapFromDaily(allDayMap, now, 53),
      toolEvents: mergedEvents,
    };
  }
  data.heatmaps = {
    "7d": sliceHeatmap(data.heatmap, 7),
    "30d": sliceHeatmap(data.heatmap, 30),
    "1y": data.heatmap,
  };
  if (aggCache.size > 32) aggCache.clear();
  aggCache.set(cacheKey, data);
  return data;
}

function clearAggregateCache() {
  aggCache.clear();
}

module.exports = {
  BUCKETS_DISABLED,
  pricingCacheKey,
  ensureAggregates,
  clearAggregateCache,
};
