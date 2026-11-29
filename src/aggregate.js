"use strict";

const { costForUsage } = require("./pricing");
const { applyAssumedCacheToAggregate } = require("./assumed-cache");
const { matchesToolFilter } = require("./tool-visibility");

/**
 * Build dashboard stats for a period.
 * ranges: today | 7d | 30d | all
 * tool: "all", a tool id, or comma-separated ids.
 */

function aggregate(records, range = "30d", nowMs = Date.now(), tool = "all") {
  const scoped = tool === "all" || !tool ? records : records.filter((r) => matchesToolFilter(tool, r.tool));
  const filtered = filterByRange(scoped, range, nowMs);
  const totals = emptyTotals();
  const byDay = new Map();
  const byModel = new Map();
  /** @type {Map<string, Map<string, number>>} day -> modelKey -> tokens */
  const byDayModel = new Map();

  for (const r of filtered) {
    addTo(totals, r);
    const day = dayKey(r.time);
    if (!byDay.has(day)) byDay.set(day, emptyTotals());
    addTo(byDay.get(day), r);

    // Merge across tools by pricing identity; UI shows tools[] for multi-client use.
    const mk = modelKey(r);
    if (!byModel.has(mk)) {
      byModel.set(mk, {
        model: r.model,
        modelDisplay: r.modelDisplay || r.model,
        modelResolved: r.modelResolved || r.model,
        priceId: r.priceId,
        costEstimated: r.costEstimated,
        tool: r.tool,
        tools: [],
        _toolTokens: Object.create(null),
        credits: 0,
        ...emptyTotals(),
      });
    }
    const m = byModel.get(mk);
    addTo(m, r);
    const tok =
      (r.inputOther || 0) +
      (r.output || 0) +
      (r.inputCacheRead || 0) +
      (r.inputCacheCreation || 0);
    if (r.tool) {
      m._toolTokens[r.tool] = (m._toolTokens[r.tool] || 0) + tok;
      if (!m.tools.includes(r.tool)) m.tools.push(r.tool);
    }
    if (r.costEstimated) m.costEstimated = true;

    if (!byDayModel.has(day)) byDayModel.set(day, new Map());
    const dayModels = byDayModel.get(day);
    if (!dayModels.has(mk)) dayModels.set(mk, 0);
    dayModels.set(
      mk,
      dayModels.get(mk) +
        (r.inputOther || 0) +
        (r.output || 0) +
        (r.inputCacheRead || 0) +
        (r.inputCacheCreation || 0)
    );
  }

  const daily = [...byDay.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([date, t]) => ({ date, ...t, cacheHitRate: hitRate(t), ...timingAverages(t) }));

  for (const m of byModel.values()) {
    const ranked = Object.entries(m._toolTokens || {}).sort((a, b) => b[1] - a[1]);
    m.tools = ranked.map(([id]) => id);
    m.tool = m.tools[0] || m.tool;
    delete m._toolTokens;
  }

  const models = [...byModel.values()]
    .map((m) => ({ ...m, cacheHitRate: hitRate(m), ...timingAverages(m) }))
    .sort((a, b) => b.totalTokens - a.totalTokens);

  // 零命中且总量 >2M：假定 90% 缓存命中并重计价（与 /api/usage/query 一致）。
  applyAssumedCacheToAggregate({
    models,
    totals,
    reprice: (m) => costForUsage(m.modelResolved || m.model, m, { skipSettings: true }),
    savedRateFor: (m) => {
      const p = priceForCell(m.modelResolved || m.model, "std", { skipSettings: true });
      return p && Number.isFinite(p.input) && Number.isFinite(p.cacheHit) ? p.input - p.cacheHit : 0;
    },
  });
  for (const m of models) {
    if (m.cacheAssumed) m.cacheHitRate = hitRate(m);
  }

  const totalInput = totals.inputOther + totals.inputCacheRead + totals.inputCacheCreation;
  const cacheHitRate = totalInput > 0 ? totals.inputCacheRead / totalInput : 0;

  const dailyByModel = buildDailyByModel(daily, models, byDayModel);

  // Keep a generous recent window for UI pagination/scroll (not just top 50).
  // RECENT_LIMIT hoisted to module level below.
  const recent = filtered.slice(0, RECENT_LIMIT).map((r) => ({
    time: r.time,
    tool: r.tool,
    model: r.model,
    modelDisplay: r.modelDisplay,
    modelResolved: r.modelResolved,
    inputOther: r.inputOther,
    output: r.output,
    inputCacheRead: r.inputCacheRead,
    inputCacheCreation: r.inputCacheCreation,
    totalTokens:
      r.inputOther + r.output + r.inputCacheRead + r.inputCacheCreation,
    costCny: r.costCny,
    credits: r.credits,
    costEstimated: r.costEstimated,
    priceId: r.priceId,
    latencyMs: r.latencyMs,
    firstTokenMs: r.firstTokenMs,
    durationMs: r.durationMs,
    project: r.project,
    session: r.session,
    sessionHint: r.sessionHint,
    fromEnv: r.fromEnv,
  }));

  return {
    range,
    tool,
    totals: {
      ...totals,
      cacheHitRate,
      totalTokens: totals.inputOther + totals.output + totals.inputCacheRead + totals.inputCacheCreation,
      ...timingAverages(totals),
    },
    daily,
    dailyByModel,
    models,
    recent,
    recentTotal: filtered.length,
    recentLimit: RECENT_LIMIT,
  };
}

function filterByRange(records, range, nowMs) {
  if (range === "all") return records;
  const start = rangeStart(range, nowMs);
  return records.filter((r) => r.time >= start);
}

/** Inclusive local-calendar window start (ms). `24h` is rolling; `all` unused. */
function rangeStart(range, nowMs) {
  if (range === "24h") return nowMs - 24 * 3600_000;
  const d = new Date(nowMs);
  d.setHours(0, 0, 0, 0);
  if (range === "today") return d.getTime();
  const days = range === "7d" ? 7 : range === "30d" ? 30 : range === "90d" ? 90 : 0;
  if (!days) return d.getTime();
  d.setDate(d.getDate() - (days - 1));
  return d.getTime();
}

const EXPLICIT_TTFT_TOOLS = new Set(["antigravity", "kimi-code"]);
const TIMING_SUM_KEYS = [
  "durMs",
  "ftMs",
  "latMs",
  "timedOut",
  "durReqs",
  "speedExactReqs",
  "ftReqs",
  "ttftExactReqs",
  "latReqs",
];

function emptyTotals() {
  return {
    requests: 0,
    inputOther: 0,
    output: 0,
    inputCacheRead: 0,
    inputCacheCreation: 0,
    costCny: 0,
    credits: 0,
    totalTokens: 0,
    // Request-timing sums (ms) + matched denominators/exact counts. Zero =
    // no timing data — averages render as "—" instead of a fake zero.
    durMs: 0,
    ftMs: 0,
    latMs: 0,
    timedOut: 0,
    durReqs: 0,
    speedExactReqs: 0,
    ftReqs: 0,
    ttftExactReqs: 0,
    latReqs: 0,
  };
}

function recordTiming(r) {
  const lat = timingMs(r.latencyMs);
  const ft = timingMs(r.firstTokenMs);
  // Use tool-reported streaming duration when explicitly set, else overall
  // latencyMs (never lat - ft, which collapses near zero on thinking/tool turns).
  const dur = timingMs(r.durationMs) ?? lat;
  const reqs = requestCount(r);
  const hasDur = dur != null && dur > 0;
  const hasFt = ft != null && ft > 0;
  const hasLat = lat != null && lat > 0;
  const timedOut = hasDur ? (r.timedOut != null ? Number(r.timedOut) || 0 : r.output || 0) : 0;
  const durReqs = hasDur ? (r.durReqs != null ? Number(r.durReqs) || 0 : reqs) : 0;
  const ftReqs = hasFt ? (r.ftReqs != null ? Number(r.ftReqs) || 0 : reqs) : 0;
  const latReqs = hasLat ? (r.latReqs != null ? Number(r.latReqs) || 0 : reqs) : 0;
  const speedApprox =
    r.speedApprox != null
      ? Boolean(r.speedApprox)
      : !(r.tool === "kimi-code" && hasDur && hasLat && dur < lat);
  const ttftApprox =
    r.ttftApprox != null
      ? Boolean(r.ttftApprox)
      : !EXPLICIT_TTFT_TOOLS.has(r.tool);
  const speedExactReqs = hasDur
    ? r.speedExactReqs != null
      ? Number(r.speedExactReqs) || 0
      : !speedApprox
        ? durReqs
        : 0
    : 0;
  const ttftExactReqs = hasFt
    ? r.ttftExactReqs != null
      ? Number(r.ttftExactReqs) || 0
      : !ttftApprox
        ? ftReqs
        : 0
    : 0;
  return { lat, ft, dur, timedOut, durReqs, speedExactReqs, ftReqs, ttftExactReqs, latReqs };
}

function foldTiming(target, tm) {
  if (tm.dur != null) target.durMs = (target.durMs || 0) + tm.dur;
  if (tm.ft != null) target.ftMs = (target.ftMs || 0) + tm.ft;
  if (tm.lat != null) target.latMs = (target.latMs || 0) + tm.lat;
  target.timedOut = (target.timedOut || 0) + (tm.timedOut || 0);
  target.durReqs = (target.durReqs || 0) + (tm.durReqs || 0);
  target.speedExactReqs = (target.speedExactReqs || 0) + (tm.speedExactReqs || 0);
  target.ftReqs = (target.ftReqs || 0) + (tm.ftReqs || 0);
  target.ttftExactReqs = (target.ttftExactReqs || 0) + (tm.ttftExactReqs || 0);
  target.latReqs = (target.latReqs || 0) + (tm.latReqs || 0);
}

function addTo(t, r) {
  t.requests += requestCount(r);
  t.inputOther += r.inputOther;
  t.output += r.output;
  t.inputCacheRead += r.inputCacheRead;
  t.inputCacheCreation += r.inputCacheCreation;
  t.costCny += r.costCny || 0;
  t.credits += r.credits || 0;
  foldTiming(t, recordTiming(r));
  t.totalTokens =
    t.inputOther + t.output + t.inputCacheRead + t.inputCacheCreation;
}

function timingMs(value) {
  if (value == null) return null;
  const x = Number(value);
  return Number.isFinite(x) && x >= 0 ? Math.round(x) : null;
}

/**
 * Weighted averages from matched timing sums. tok/s = ΣtimedOutput ÷ Σdur
 * (so untimed tools like zcode never inflate timed tools); TTFT = Σft ÷ ΣftReqs.
 */
function timingAverages(t) {
  const genMs = t.durMs || 0;
  const reqs = t.requests || 0;
  const durReqs = t.durReqs != null ? t.durReqs : genMs > 0 ? reqs : 0;
  const speedOut = t.timedOut != null ? t.timedOut : t.output;
  const ftReqs = t.ftReqs != null ? t.ftReqs : reqs;
  const latReqs = t.latReqs != null ? t.latReqs : reqs;
  const hasSpeed = genMs > 0 && speedOut > 0;
  const hasTtft = (t.ftMs || 0) > 0 && ftReqs > 0;
  return {
    avgSpeed: hasSpeed ? speedOut / (genMs / 1000) : null,
    avgTtft: hasTtft ? t.ftMs / ftReqs : null,
    avgLatency: (t.latMs || 0) > 0 && latReqs > 0 ? t.latMs / latReqs : null,
    speedApprox: hasSpeed ? (t.speedExactReqs || 0) < durReqs : null,
    ttftApprox: hasTtft ? (t.ttftExactReqs || 0) < ftReqs : null,
  };
}

/** A synced daily record represents many original requests; local records one. */
function requestCount(r) {
  const n = Number(r && r.requests);
  return Number.isFinite(n) && n >= 0 ? n : 1;
}

function hitRate(t) {
  const denom = t.inputOther + t.inputCacheRead + t.inputCacheCreation;
  return denom > 0 ? t.inputCacheRead / denom : 0;
}

/** Max model series lines on the daily chart (plus optional "others"). */
const DAILY_MODEL_SERIES = 6;

/**
 * Continuous calendar days from first..last activity, with top-N model token series.
 * Fills missing days with zeros so the chart can draw a continuous curve.
 */
function buildDailyByModel(daily, models, byDayModel) {
  if (!daily.length) {
    return { dates: [], series: [], totals: [] };
  }

  const top = models.slice(0, DAILY_MODEL_SERIES);
  const topKeys = new Set(top.map(modelKey));
  const hasOthers = models.length > top.length;

  const start = parseDay(daily[0].date);
  const end = parseDay(daily[daily.length - 1].date);
  const spanDays = Math.round((end - start) / (24 * 3600_000)) + 1;

  let dates;
  if (spanDays <= 93) {
    // Fill calendar gaps so the curve is continuous within ~3 months.
    dates = [];
    const cursor = new Date(start);
    const endDate = new Date(end);
    while (cursor.getTime() <= endDate.getTime()) {
      dates.push(dayKey(cursor.getTime()));
      cursor.setDate(cursor.getDate() + 1);
    }
  } else {
    // Long "all" ranges: keep activity days only (still a smooth polyline).
    dates = daily.map((d) => d.date);
  }

  const dayLookup = new Map(daily.map((d) => [d.date, d]));
  const totals = dates.map((date) => {
    const row = dayLookup.get(date);
    return {
      date,
      totalTokens: row ? row.totalTokens || 0 : 0,
      costCny: row ? row.costCny || 0 : 0,
      requests: row ? row.requests || 0 : 0,
      cacheHitRate: row ? row.cacheHitRate || 0 : 0,
    };
  });

  const series = top.map((m) => {
    const key = modelKey(m);
    return {
      key,
      label: m.model || m.modelDisplay || key,
      modelDisplay: m.modelDisplay || m.model || key,
      values: dates.map((date) => {
        const dm = byDayModel.get(date);
        return dm && dm.has(key) ? dm.get(key) : 0;
      }),
    };
  });

  if (hasOthers) {
    series.push({
      key: "__others__",
      label: "others",
      modelDisplay: "others",
      isOthers: true,
      values: dates.map((date) => {
        const dm = byDayModel.get(date);
        if (!dm) return 0;
        let sum = 0;
        for (const [k, v] of dm.entries()) {
          if (!topKeys.has(k)) sum += v;
        }
        return sum;
      }),
    });
  }

  return { dates, series, totals };
}

function modelKey(record) {
  if (!record) return "unknown";
  return String(
    record.modelResolved ||
      record.model ||
      record.modelDisplay ||
      "unknown"
  ).toLowerCase();
}

function parseDay(yyyyMmDd) {
  const [y, m, d] = yyyyMmDd.split("-").map(Number);
  return new Date(y, m - 1, d).getTime();
}

function dayKey(ms) {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function summaryAllRanges(records, nowMs = Date.now(), tool = "all") {
  const ranges = ["today", "7d", "30d", "all"];
  const out = {};
  for (const r of ranges) {
    out[r] = aggregate(records, r, nowMs, tool);
  }
  return out;
}

/**
 * Per-tool totals for a range — drives the tool switcher badges.
 * Returns [{id, label, color, requests, totalTokens, costCny, credits}].
 */
function aggregateByTool(records, range, toolMeta, nowMs = Date.now()) {
  const filtered = filterByRange(records, range, nowMs);
  const byTool = new Map();
  for (const r of filtered) {
    const id = r.tool || "unknown";
    if (!byTool.has(id)) {
      const meta = toolMeta(id);
      byTool.set(id, {
        id,
        label: meta.label,
        color: meta.color,
        ...emptyTotals(),
      });
    }
    const t = byTool.get(id);
    t.requests += requestCount(r);
    t.inputOther += r.inputOther;
    t.output += r.output;
    t.inputCacheRead += r.inputCacheRead;
    t.inputCacheCreation += r.inputCacheCreation;
    t.costCny += r.costCny || 0;
    t.credits += r.credits || 0;
    foldTiming(t, recordTiming(r));
    t.totalTokens =
      t.inputOther + t.output + t.inputCacheRead + t.inputCacheCreation;
  }
  return [...byTool.values()].sort((a, b) => b.totalTokens - a.totalTokens);
}

/**
 * GitHub-style contribution heatmap for the last `weeks` weeks (default 53).
 * Cells are local calendar days with totalTokens / cost / requests.
 */
function buildHeatmap(records, nowMs = Date.now(), weeks = 53, tool = "all") {
  const scoped = tool === "all" || !tool ? records : records.filter((r) => matchesToolFilter(tool, r.tool));
  const byDay = new Map();
  for (const r of scoped) {
    if (!r.time) continue;
    const key = dayKey(r.time);
    if (!byDay.has(key)) byDay.set(key, emptyTotals());
    addTo(byDay.get(key), r);
  }

  const end = new Date(nowMs);
  end.setHours(0, 0, 0, 0);
  // Align end to local week end (Saturday) so grid is complete
  // Columns = weeks, rows = Sun..Sat (0..6)
  const endDow = end.getDay(); // 0 Sun
  // start = end - (weeks*7 - 1) days, then snap start to Sunday of that week
  const start = new Date(end);
  start.setDate(start.getDate() - (weeks * 7 - 1));
  start.setDate(start.getDate() - start.getDay());

  const cells = [];
  const cursor = new Date(start);
  const startUtc = Date.UTC(start.getFullYear(), start.getMonth(), start.getDate());
  let maxTokens = 0;
  while (cursor.getTime() <= end.getTime() + 24 * 3600_000 - 1) {
    const key = dayKey(cursor.getTime());
    const t = byDay.get(key) || emptyTotals();
    const totalTokens =
      t.totalTokens ||
      t.inputOther + t.output + t.inputCacheRead + t.inputCacheCreation;
    if (totalTokens > maxTokens) maxTokens = totalTokens;
    const dayDiff = Math.round(
      (Date.UTC(cursor.getFullYear(), cursor.getMonth(), cursor.getDate()) - startUtc) / 86400_000
    );
    cells.push({
      date: key,
      dow: cursor.getDay(),
      weekIndex: Math.floor(dayDiff / 7),
      requests: t.requests || 0,
      totalTokens,
      costCny: t.costCny || 0,
      cacheHitRate: hitRate(t),
    });
    cursor.setDate(cursor.getDate() + 1);
    if (cells.length > weeks * 7 + 7) break;
  }

  // Intensity levels 0-4
  const levels = cells.map((c) => {
    if (!c.totalTokens || maxTokens <= 0) return { ...c, level: 0 };
    const ratio = c.totalTokens / maxTokens;
    let level = 1;
    if (ratio > 0.75) level = 4;
    else if (ratio > 0.5) level = 3;
    else if (ratio > 0.25) level = 2;
    else level = 1;
    return { ...c, level };
  });

  const monthLabels = [];
  let lastMonth = "";
  for (const c of levels) {
    const m = c.date.slice(0, 7);
    if (m !== lastMonth) {
      monthLabels.push({ weekIndex: c.weekIndex, label: c.date.slice(5, 7) });
      lastMonth = m;
    }
  }

  return {
    weeks,
    start: dayKey(start.getTime()),
    end: dayKey(end.getTime()),
    maxTokens,
    cells: levels,
    monthLabels,
  };
}

function sliceHeatmap(heatmap, days) {
  const cells = heatmap?.cells || [];
  if (!cells.length || !Number.isFinite(days) || days < 1 || days >= cells.length) return heatmap;
  const visible = cells.slice(-Math.floor(days));
  const base = visible[0].weekIndex * 7 + visible[0].dow;
  const maxTokens = Math.max(0, ...visible.map((cell) => cell.totalTokens || 0));
  const monthLabels = [];
  let lastMonth = "";
  const mapped = visible.map((cell) => {
    const weekIndex = Math.floor((cell.weekIndex * 7 + cell.dow - base) / 7);
    const ratio = maxTokens > 0 ? (cell.totalTokens || 0) / maxTokens : 0;
    const level = !cell.totalTokens ? 0 : ratio > 0.75 ? 4 : ratio > 0.5 ? 3 : ratio > 0.25 ? 2 : 1;
    const month = cell.date.slice(0, 7);
    if (month !== lastMonth) {
      monthLabels.push({ weekIndex, label: cell.date.slice(5, 7) });
      lastMonth = month;
    }
    return { ...cell, weekIndex, level };
  });
  return {
    ...heatmap,
    weeks: mapped[mapped.length - 1].weekIndex + 1,
    start: mapped[0].date,
    end: mapped[mapped.length - 1].date,
    maxTokens,
    cells: mapped,
    monthLabels,
  };
}

/**
 * Tool-call event counts (WebSearch / FetchURL / ...) for a range.
 * events: [{time, eventName, tool}] emitted by tool adapters.
 * Returns { byName: {WebSearch: n, ...}, total }.
 */
function aggregateToolEvents(events, range, nowMs = Date.now(), tool = "all") {
  // rangeStart() returns ~now for "all"; "all" must not filter at all.
  const start = range === "all" ? 0 : rangeStart(range, nowMs);
  const byName = {};
  let total = 0;
  if (Array.isArray(events)) {
    for (const ev of events) {
      if (!ev || typeof ev !== "object") continue;
      if (!matchesToolFilter(tool, ev.tool)) continue;
      if (start && (!ev.time || ev.time < start)) continue;
      const name = ev.eventName || ev.model || "unknown";
      byName[name] = (byName[name] || 0) + 1;
      total += 1;
    }
  }
  return { byName, total };
}

// ---------------------------------------------------------------------------
// Phase 3: day-bucket aggregation (see docs/plan-phase3-day-bucket.md).
// Buckets carry day×tool×model×rateKey integer token counts; costs are
// computed HERE, at query time, from the current price table — so a price
// update retroactively applies to all history with zero bucket invalidation.
// The 7d/30d ranges are CALENDAR-day windows (last N local days incl.
// today); today/all keep their exact current semantics.
// ---------------------------------------------------------------------------

/** First local day of a calendar range; null for "all" (no filtering). */
function calendarStartDay(range, nowMs) {
  if (range === "all") return null;
  if (range === "24h") return dayKey(nowMs - 24 * 3600_000);
  if (range === "today") return dayKey(nowMs);
  const days = range === "7d" ? 7 : range === "30d" ? 30 : range === "90d" ? 90 : 0;
  if (!days) return null;
  return dayKey(nowMs - (days - 1) * 24 * 3600_000);
}

const { RATE_KEYS, priceForCell, cellCostCny } = require("./pricing");
// Single cost-math source lives in pricing (M3.5 ③) — alias keeps the
// aggregate call sites unchanged.
const cellCost = cellCostCny;

/**
 * Aggregate day-buckets into the same shape aggregate() returns, minus
 * `recent` (the caller injects it from the raw-record window — buckets
 * carry no per-request detail by design).
 *
 * options: { range, nowMs, tool, fxRate, customPrices }
 */
function aggregateFromBuckets(buckets, options = {}) {
  const { range = "30d", nowMs = Date.now(), tool = "all", fxRate, customPrices } = options;
  const startDay = calendarStartDay(range, nowMs);

  // (model, rateKey) → multiplied CNY price, computed once per cell class.
  const priceCache = new Map();
  const priceFor = (model, key) => {
    const k = `${model}\u0000${key}`;
    if (!priceCache.has(k)) {
      priceCache.set(k, priceForCell(model, key, { fxRate, customPrices }));
    }
    return priceCache.get(k);
  };

  const totals = emptyTotals();
  const byDay = new Map();
  const byModel = new Map();
  /** day -> modelResolved -> tokens */
  const byDayModel = new Map();

  const dayIn = (day) => startDay === null || day >= startDay;

  for (const bucket of Array.isArray(buckets) ? buckets : []) {
    if (!bucket || typeof bucket !== "object") continue;
    for (const [day, tools] of Object.entries(bucket.usageDays || {})) {
      if (!dayIn(day)) continue;
      for (const [toolId, models] of Object.entries(tools || {})) {
      if (!matchesToolFilter(tool, toolId)) continue;
        for (const [model, entry] of Object.entries(models || {})) {
          const mk = String(entry.pricingKey || model || "").toLowerCase();
          if (!byModel.has(mk)) {
            byModel.set(mk, {
              model,
              modelDisplay: entry.display || model,
              modelResolved: entry.pricingKey || model,
              priceId: null,
              costEstimated: false,
              tool: toolId,
              tools: [],
              _toolTokens: Object.create(null),
              credits: 0,
              ...emptyTotals(),
            });
          }
          const m = byModel.get(mk);
          if (toolId) {
            if (!m.tools.includes(toolId)) m.tools.push(toolId);
          }
          if (!byDay.has(day)) byDay.set(day, emptyTotals());
          if (!byDayModel.has(day)) byDayModel.set(day, new Map());
          const dayModels = byDayModel.get(day);
          if (!dayModels.has(mk)) dayModels.set(mk, 0);

          let modelEstReq = 0;
          let modelPriceEstimated = false;
          let cellTokens = 0;
          for (const rateKey of RATE_KEYS) {
            const cell = entry[rateKey];
            if (!cell) continue;
            // Price on the PRICING KEY — routing codes like qfmodel have no
            // price row of their own and would hit the fallback estimate.
            const price = priceFor(entry.pricingKey || model, rateKey);
            const cost = cellCost(cell, price);
            if (price.estimated) modelPriceEstimated = true;
            const tok = (cell.i || 0) + (cell.o || 0) + (cell.cr || 0) + (cell.cc || 0);
            cellTokens += tok;

            const cellTiming = {
              dur: cell.dur,
              ft: cell.ft,
              lat: cell.lat,
              timedOut: cell.to != null ? cell.to : cell.dur > 0 ? cell.o || 0 : 0,
              durReqs: cell.dr != null ? cell.dr : cell.dur > 0 ? cell.req || 0 : 0,
              speedExactReqs: cell.se || 0,
              ftReqs: cell.fr != null ? cell.fr : cell.ft > 0 ? cell.req || 0 : 0,
              ttftExactReqs:
                cell.te != null
                  ? cell.te
                  : cell.ft > 0 && EXPLICIT_TTFT_TOOLS.has(toolId)
                    ? cell.req || 0
                    : 0,
              latReqs: cell.lr != null ? cell.lr : cell.lat > 0 ? cell.req || 0 : 0,
            };

            totals.requests += cell.req || 0;
            totals.inputOther += cell.i || 0;
            totals.output += cell.o || 0;
            totals.inputCacheRead += cell.cr || 0;
            totals.inputCacheCreation += cell.cc || 0;
            totals.costCny += cost;
            totals.credits += cell.credits || 0;
            foldTiming(totals, cellTiming);

            const dayRow = byDay.get(day);
            dayRow.requests += cell.req || 0;
            dayRow.inputOther += cell.i || 0;
            dayRow.output += cell.o || 0;
            dayRow.inputCacheRead += cell.cr || 0;
            dayRow.inputCacheCreation += cell.cc || 0;
            dayRow.costCny += cost;
            dayRow.credits += cell.credits || 0;
            foldTiming(dayRow, cellTiming);

            m.requests += cell.req || 0;
            m.inputOther += cell.i || 0;
            m.output += cell.o || 0;
            m.inputCacheRead += cell.cr || 0;
            m.inputCacheCreation += cell.cc || 0;
            m.costCny += cost;
            m.credits += cell.credits || 0;
            foldTiming(m, cellTiming);
            modelEstReq += cell.estReq || 0;
            if (!m.priceId && price.id) m.priceId = price.id;

            dayModels.set(
              mk,
              (dayModels.get(mk) || 0) + tok
            );
          }
          // totalTokens are derived sums; keep every row consistent.
          for (const t of [totals, m, byDay.get(day)]) {
            t.totalTokens =
              t.inputOther + t.output + t.inputCacheRead + t.inputCacheCreation;
          }
          if (toolId) {
            m._toolTokens[toolId] = (m._toolTokens[toolId] || 0) + cellTokens;
          }
          if (modelEstReq > 0 || modelPriceEstimated) m.costEstimated = true;
        }
      }
    }
  }

  totals.totalTokens =
    totals.inputOther + totals.output + totals.inputCacheRead + totals.inputCacheCreation;

  for (const m of byModel.values()) {
    const ranked = Object.entries(m._toolTokens || {}).sort((a, b) => b[1] - a[1]);
    m.tools = ranked.length ? ranked.map(([id]) => id) : m.tools || (m.tool ? [m.tool] : []);
    m.tool = m.tools[0] || m.tool;
    delete m._toolTokens;
  }

  const daily = [...byDay.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([date, t]) => ({ date, ...t, cacheHitRate: hitRate(t), ...timingAverages(t) }));

  const models = [...byModel.values()]
    .map((m) => ({ ...m, cacheHitRate: hitRate(m), ...timingAverages(m) }))
    .sort((a, b) => b.totalTokens - a.totalTokens);

  const hasPricingOpts = fxRate !== undefined || customPrices !== undefined;
  const repriceOpts = hasPricingOpts ? { settings: { fxRate, customPrices } } : { skipSettings: true };
  const savedPriceOpts = hasPricingOpts ? { fxRate, customPrices } : { skipSettings: true };
  applyAssumedCacheToAggregate({
    models,
    totals,
    reprice: (m) => costForUsage(m.modelResolved || m.model, m, repriceOpts),
    savedRateFor: (m) => {
      const p = priceForCell(m.modelResolved || m.model, "std", savedPriceOpts);
      return p && Number.isFinite(p.input) && Number.isFinite(p.cacheHit) ? p.input - p.cacheHit : 0;
    },
  });
  for (const m of models) {
    if (m.cacheAssumed) m.cacheHitRate = hitRate(m);
  }

  const dailyByModel = buildDailyByModel(daily, models, byDayModel);

  return {
    range,
    tool,
    totals: {
      ...totals,
      cacheHitRate: hitRate(totals),
      totalTokens:
        totals.inputOther + totals.output + totals.inputCacheRead + totals.inputCacheCreation,
      ...timingAverages(totals),
    },
    daily,
    dailyByModel,
    models,
    // Buckets carry no per-request rows; the caller injects these from the
    // raw-record window (recentFromRecords).
    recent: [],
    recentTotal: 0,
    recentLimit: RECENT_LIMIT,
  };
}

/**
 * GitHub-style heatmap built from pre-aggregated daily rows (bucket path).
 * Same grid/level semantics as buildHeatmap, but the by-day totals (with
 * query-time costs) come from aggregateFromBuckets instead of raw records.
 */
function buildHeatmapFromDaily(dayTotals, nowMs = Date.now(), weeks = 53) {
  const byDay = dayTotals; // Map(date -> totals-like {requests, totalTokens, costCny, ...})
  const end = new Date(nowMs);
  end.setHours(0, 0, 0, 0);
  const start = new Date(end);
  start.setDate(start.getDate() - (weeks * 7 - 1));
  start.setDate(start.getDate() - start.getDay());

  const cells = [];
  const cursor = new Date(start);
  const startUtc = Date.UTC(start.getFullYear(), start.getMonth(), start.getDate());
  let maxTokens = 0;
  while (cursor.getTime() <= end.getTime() + 24 * 3600_000 - 1) {
    const key = dayKey(cursor.getTime());
    const t = byDay.get(key) || emptyTotals();
    const totalTokens =
      t.totalTokens ||
      t.inputOther + t.output + t.inputCacheRead + t.inputCacheCreation;
    if (totalTokens > maxTokens) maxTokens = totalTokens;
    const dayDiff = Math.round(
      (Date.UTC(cursor.getFullYear(), cursor.getMonth(), cursor.getDate()) - startUtc) / 86400_000
    );
    cells.push({
      date: key,
      dow: cursor.getDay(),
      weekIndex: Math.floor(dayDiff / 7),
      requests: t.requests || 0,
      totalTokens,
      costCny: t.costCny || 0,
      cacheHitRate: hitRate(t),
    });
    cursor.setDate(cursor.getDate() + 1);
    if (cells.length > weeks * 7 + 7) break;
  }

  const levels = cells.map((c) => {
    if (!c.totalTokens || maxTokens <= 0) return { ...c, level: 0 };
    const ratio = c.totalTokens / maxTokens;
    let level = 1;
    if (ratio > 0.75) level = 4;
    else if (ratio > 0.5) level = 3;
    else if (ratio > 0.25) level = 2;
    return { ...c, level };
  });

  const monthLabels = [];
  let lastMonth = "";
  for (const c of levels) {
    const m = c.date.slice(0, 7);
    if (m !== lastMonth) {
      monthLabels.push({ weekIndex: c.weekIndex, label: c.date.slice(5, 7) });
      lastMonth = m;
    }
  }

  return {
    weeks,
    start: dayKey(start.getTime()),
    end: dayKey(end.getTime()),
    maxTokens,
    cells: levels,
    monthLabels,
  };
}

/** Tool-call event counts from merged eventDays (bucket path).
 *  eventDays: day → tool → name → count (see buckets.js). */
function toolEventsFromBuckets(eventDays, range, nowMs = Date.now(), tool = "all") {
  const startDay = calendarStartDay(range, nowMs);
  const byName = {};
  let total = 0;
  for (const [day, tools] of Object.entries(eventDays || {})) {
    if (startDay !== null && day < startDay) continue;
    for (const [toolId, names] of Object.entries(tools || {})) {
      if (!matchesToolFilter(tool, toolId)) continue;
      for (const [name, count] of Object.entries(names || {})) {
        byName[name] = (byName[name] || 0) + (count || 0);
        total += count || 0;
      }
    }
  }
  return { byName, total };
}

/** Per-tool totals from buckets (the bucket twin of aggregateByTool). */
function byToolFromBuckets(buckets, range, toolMeta, nowMs = Date.now(), options = {}) {
  const startDay = calendarStartDay(range, nowMs);
  const { priceForCell: pfc } = require("./pricing");
  const pricingOpts = { fxRate: options.fxRate, customPrices: options.customPrices };
  const byTool = new Map();
  for (const bucket of Array.isArray(buckets) ? buckets : []) {
    if (!bucket || typeof bucket !== "object") continue;
    for (const [day, tools] of Object.entries(bucket.usageDays || {})) {
      if (startDay !== null && day < startDay) continue;
      for (const [toolId, models] of Object.entries(tools || {})) {
        if (!byTool.has(toolId)) {
          const meta = toolMeta(toolId) || {};
          byTool.set(toolId, {
            id: toolId,
            label: meta.label || toolId,
            color: meta.color || "#94a3b8",
            ...emptyTotals(),
          });
        }
        const row = byTool.get(toolId);
        for (const [model, entry] of Object.entries(models || {})) {
          for (const rateKey of RATE_KEYS) {
            const cell = entry[rateKey];
            if (!cell) continue;
            const price = pfc(entry.pricingKey || model, rateKey, pricingOpts);
            row.requests += cell.req || 0;
            row.inputOther += cell.i || 0;
            row.output += cell.o || 0;
            row.inputCacheRead += cell.cr || 0;
            row.inputCacheCreation += cell.cc || 0;
            row.costCny += cellCost(cell, price);
            row.credits += cell.credits || 0;
            if (cell.lat != null) row.latMs += cell.lat;
            if (cell.ft != null) row.ftMs += cell.ft;
            if (cell.dur != null) row.durMs += cell.dur;
          }
        }
      }
    }
  }
  const rows = [...byTool.values()];
  for (const r of rows) {
    r.totalTokens = r.inputOther + r.output + r.inputCacheRead + r.inputCacheCreation;
  }
  return rows.sort((a, b) => b.totalTokens - a.totalTokens);
}

/**
 * Recent-requests rows from the raw-record window (the only consumer of
 * raw records). Same field whitelist as aggregate()'s recent.
 * Pass `calendar: true` on the bucket path so 7d/30d cutoffs match
 * calendarStartDay() instead of straddling an extra partial day.
 */
function recentFromRecords(records, range, nowMs = Date.now(), tool = "all", limit = RECENT_LIMIT, opts = {}) {
  const scoped = tool === "all" || !tool ? records : records.filter((r) => matchesToolFilter(tool, r.tool));
  let filtered;
  if (opts && opts.calendar && range !== "all") {
    const startDay = calendarStartDay(range, nowMs);
    filtered = startDay ? scoped.filter((r) => dayKey(r.time) >= startDay) : scoped;
  } else {
    filtered = filterByRange(scoped, range, nowMs);
  }
  return {
    recent: filtered.slice(0, limit).map((r) => ({
      time: r.time,
      tool: r.tool,
      model: r.model,
      modelDisplay: r.modelDisplay,
      modelResolved: r.modelResolved,
      inputOther: r.inputOther,
      output: r.output,
      inputCacheRead: r.inputCacheRead,
      inputCacheCreation: r.inputCacheCreation,
      totalTokens:
        (r.inputOther || 0) + (r.output || 0) + (r.inputCacheRead || 0) + (r.inputCacheCreation || 0),
      costCny: r.costCny,
      credits: r.credits,
      costEstimated: r.costEstimated,
      priceId: r.priceId,
      latencyMs: r.latencyMs,
      firstTokenMs: r.firstTokenMs,
      durationMs: r.durationMs,
      project: r.project,
      session: r.session,
      sessionHint: r.sessionHint,
      fromEnv: r.fromEnv,
    })),
    recentTotal: filtered.length,
    recentLimit: limit,
  };
}

const RECENT_LIMIT = 500;

module.exports = {
  aggregateFromBuckets,
  buildHeatmapFromDaily,
  toolEventsFromBuckets,
  byToolFromBuckets,
  recentFromRecords,
  aggregate,
  filterByRange,
  summaryAllRanges,
  aggregateByTool,
  aggregateToolEvents,
  buildHeatmap,
  sliceHeatmap,
  timingAverages,
  recordTiming,
  foldTiming,
  EXPLICIT_TTFT_TOOLS,
  TIMING_SUM_KEYS,
  dayKey,
  rangeStart,
};
