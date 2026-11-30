"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { transformSync } = require("esbuild");

const WEB_SRC = path.join(__dirname, "..", "web", "src");
const moduleCache = new Map();

function loadWebModule(relPath) {
  const abs = path.resolve(WEB_SRC, relPath);
  if (moduleCache.has(abs)) return moduleCache.get(abs).exports;
  const code = fs.readFileSync(abs, "utf8");
  const { code: cjs } = transformSync(code, { loader: "js", format: "cjs" });
  const mod = { exports: {} };
  moduleCache.set(abs, mod);
  const localRequire = (spec) => {
    if (spec.startsWith("@/")) return loadWebModule(spec.slice(2).endsWith(".js") ? spec.slice(2) : `${spec.slice(2)}.js`);
    if (spec.startsWith(".")) {
      const target = path.resolve(path.dirname(abs), spec.endsWith(".js") ? spec : `${spec}.js`);
      return loadWebModule(path.relative(WEB_SRC, target));
    }
    return require(spec);
  };
  const fn = new Function("require", "module", "exports", cjs);
  fn(localRequire, mod, mod.exports);
  return mod.exports;
}

test("frontend lib: heatmapFromDaily aligns weeks without DST drift", () => {
  const { heatmapFromDaily } = loadWebModule("lib/heatmap-from-daily.js");
  const now = new Date(2026, 2, 20, 12, 0, 0).getTime();
  const hm = heatmapFromDaily([{ date: "2026-03-20", totalTokens: 1000, requests: 2, costCny: 0.1 }], 30, now);
  assert.ok(hm.cells.length >= 30);
  for (let i = 0; i < hm.cells.length; i++) {
    assert.equal(hm.cells[i].weekIndex, Math.floor(i / 7), `cell ${i} (${hm.cells[i].date}) weekIndex`);
    assert.equal(hm.cells[i].dow, i % 7, `cell ${i} dow`);
  }
  const todayCell = hm.cells.find((c) => c.date === "2026-03-20");
  assert.equal(todayCell.level, 4);
  assert.equal(todayCell.totalTokens, 1000);
});

test("frontend lib: time-range normalizeRange, chartDaysForRange, sliceChartBundle, rangeBounds", () => {
  const { normalizeRange, chartDaysForRange, responsiveHeatmapDays, sliceChartBundle, sliceDailyRows, rangeBounds } = loadWebModule("lib/time-range.js");
  assert.equal(responsiveHeatmapDays(1440), 90);
  assert.equal(responsiveHeatmapDays(1024), 30);
  assert.equal(responsiveHeatmapDays(390), 7);
  assert.equal(normalizeRange("90d"), "all");
  assert.equal(normalizeRange("invalid", "7d"), "7d");
  assert.equal(chartDaysForRange("today"), 7);
  assert.equal(chartDaysForRange("30d"), 30);
  assert.equal(chartDaysForRange("all"), 90);

  const bundle = {
    dates: ["2026-11-01", "2026-11-02", "2026-11-03", "2026-11-04"],
    totals: [1, 2, 3, 4],
    series: [{ key: "codex", values: [1, 2, 3, 4], valuesCost: [0.1, 0.2, 0.3, 0.4] }],
  };
  const sliced = sliceChartBundle(bundle, 2);
  assert.deepEqual(sliced.dates, ["2026-11-03", "2026-11-04"]);
  assert.deepEqual(sliced.series[0].valuesCost, [0.3, 0.4]);

  const now = new Date(2026, 10, 10, 15, 0, 0).getTime();
  const rows = sliceDailyRows([{ date: "2026-11-01" }, { date: "2026-11-08" }, { date: "2026-11-10" }], 7, now);
  assert.deepEqual(rows.map((r) => r.date), ["2026-11-08", "2026-11-10"]);

  const bounds = rangeBounds("30d", now, "2026-11-09");
  assert.equal(bounds.from, new Date(2026, 10, 9, 0, 0, 0, 0).getTime());
  assert.equal(bounds.to, new Date(2026, 10, 10, 0, 0, 0, 0).getTime());
});

test("frontend lib: quota-device merge prefers local over newer peer and groups by tool", () => {
  const { flattenLiveOverview, flattenPeerQuotas, mergeQuotaEntriesByAccount, groupQuotaEntriesByTool } = loadWebModule("lib/quota-device.js");
  const { QUOTA_TOOLS } = loadWebModule("lib/quota-shared.js");

  const localEntries = flattenLiveOverview([
    { tool: "codex", titleKey: "codexQuotaTitle", quotas: [{ accountKey: "openai:a", quota: { available: true, fetchedAt: "2026-11-29T01:00:00Z", windows: [] } }] },
  ]);
  const peerEntries = flattenPeerQuotas({
    device: "box",
    quotas: [
      { tool: "codex", accountKey: "openai:a", snapshot: { available: true, fetchedAt: "2026-11-29T05:00:00Z", windows: [] } },
      { tool: "kimi-code", accountKey: "kimi:default", snapshot: { available: true, fetchedAt: "2026-11-29T05:00:00Z", windows: [] } },
    ],
  });
  const merged = mergeQuotaEntriesByAccount([...localEntries, ...peerEntries]);
  assert.equal(merged.length, 2);
  const codex = merged.find((e) => e.tool === "codex");
  assert.equal(codex.sourceDevice, "local");
  const grouped = groupQuotaEntriesByTool(merged, QUOTA_TOOLS);
  assert.deepEqual(grouped.map((g) => g.tool), ["kimi-code", "codex"]);
});

test("frontend lib: quota-cache isolates usage scope and overwrites lite slot on full error", () => {
  const { getCachedQuota, setCachedQuota } = loadWebModule("lib/quota-cache.js");
  const allCap = { available: true, capacity: { usageScope: "all-clients" } };
  const toolCap = { available: true, capacity: { usageScope: "kimi-code-only" } };
  setCachedQuota("kimi-code", "kimi:default", false, allCap, "all", "all-clients");
  setCachedQuota("kimi-code", "kimi:default", false, toolCap, "all", "kimi-code-only");
  assert.equal(getCachedQuota("kimi-code", "kimi:default", false, "all", "all-clients").capacity.usageScope, "all-clients");
  assert.equal(getCachedQuota("kimi-code", "kimi:default", false, "all", "kimi-code-only").capacity.usageScope, "kimi-code-only");

  setCachedQuota("kimi-code", "kimi:default", false, { available: false, reason: "http_401" }, "all", "all-clients");
  assert.equal(getCachedQuota("kimi-code", "kimi:default", true).available, false);
});

test("frontend lib: filter-prefs tolerates throwing localStorage and tool-visibility projects QuerySpec", (t) => {
  const prevStorage = global.localStorage;
  const prevWindow = global.window;
  t.after(() => {
    if (prevStorage === undefined) delete global.localStorage;
    else global.localStorage = prevStorage;
    if (prevWindow === undefined) delete global.window;
    else global.window = prevWindow;
  });

  // Simulate Safari private mode where localStorage throws
  global.localStorage = {
    getItem() { throw new Error("SecurityError"); },
    setItem() { throw new Error("SecurityError"); },
    removeItem() { throw new Error("SecurityError"); },
  };
  global.window = { dispatchEvent() {} };

  const { loadFilterPrefs, patchFilterPrefs } = loadWebModule("lib/filter-prefs.js");
  const prefs = loadFilterPrefs();
  assert.equal(prefs.range, "7d");
  assert.deepEqual(prefs.tools, []);
  const patched = patchFilterPrefs({ range: "30d", tools: ["codex"] });
  assert.equal(patched.range, "30d");
  assert.deepEqual(patched.tools, ["codex"]);

  const { buildUsageQueryParams, EMPTY_TOOL_SENTINEL } = loadWebModule("lib/tool-visibility.js");
  const single = buildUsageQueryParams({
    range: "7d",
    devices: ["local"],
    hiddenTools: ["local:codex"],
    registryToolIds: ["kimi-code", "codex"],
  });
  assert.equal(single.tool, "kimi-code");
  const allHidden = buildUsageQueryParams({
    range: "7d",
    devices: ["local"],
    hiddenTools: ["local:kimi-code", "local:codex"],
    registryToolIds: ["kimi-code", "codex"],
  });
  assert.equal(allHidden.tool, EMPTY_TOOL_SENTINEL);
  const multi = buildUsageQueryParams({
    range: "7d",
    devices: [],
    hiddenTools: ["wsl:codex"],
    registryToolIds: ["kimi-code", "codex"],
  });
  assert.equal(multi.tool, "all");
  assert.equal(multi.multiDevice, true);
});

test("frontend lib: speed and TTFT formatters distinguish explicit (=) vs estimated (≈) and enforce output floor", () => {
  const { fmtSpeedParts, fmtSpeed, fmtTtft } = loadWebModule("format.js");
  const { MIN_SPEED_OUTPUT_TOKENS, requestSpeedInfo, rowSpeedApprox, rowTtftApprox } = loadWebModule("lib/cursor-notes.js");

  assert.equal(MIN_SPEED_OUTPUT_TOKENS, 200);
  assert.equal(fmtSpeed(null), "—");
  assert.equal(fmtSpeed(0), "—");
  assert.equal(fmtSpeed(167.2), "≈167 tok/s");
  assert.equal(fmtSpeed(167.2, { approx: false }), "=167 tok/s");
  assert.equal(fmtSpeed(36.44, { approx: true }), "≈36.4 tok/s");
  assert.deepEqual(fmtSpeedParts(75.1, { approx: false }), { prefix: "=", value: "75.1", unit: "tok/s" });

  assert.equal(fmtTtft(null), "—");
  assert.equal(fmtTtft(3590, { approx: true }), "≈3.6s");
  assert.equal(fmtTtft(420, { approx: false }), "=420ms");

  // Sub-200 output token rows suppress noisy per-request speed (matching CC Switch)
  assert.equal(requestSpeedInfo({ tool: "antigravity", output: 168, latencyMs: 4000, durationMs: 4000, speedApprox: true }).speed, null);
  assert.equal(requestSpeedInfo({ tool: "antigravity", output: 144, latencyMs: 4300, durationMs: 4300, speedApprox: true }).speed, null);

  // Above threshold: uses durationMs or total latencyMs (never latency - firstTokenMs)
  const agy = requestSpeedInfo({
    tool: "antigravity",
    output: 420,
    latencyMs: 11702,
    firstTokenMs: 10300,
    speedApprox: true,
  });
  assert.ok(Math.abs(agy.speed - 420 / 11.702) < 1e-6);
  assert.equal(agy.approx, true);

  const kimiNative = requestSpeedInfo({
    tool: "kimi-code",
    output: 300,
    latencyMs: 2500,
    durationMs: 2000,
    speedApprox: false,
  });
  assert.equal(kimiNative.speed, 150);
  assert.equal(kimiNative.approx, false);

  assert.equal(rowSpeedApprox({ speedApprox: false }), false);
  assert.equal(rowSpeedApprox({ speedApprox: true }), true);
  assert.equal(rowSpeedApprox({}), true);
  assert.equal(rowTtftApprox({ tool: "antigravity", ttftApprox: false }), false);
  assert.equal(rowTtftApprox({ tool: "antigravity" }), false);
  assert.equal(rowTtftApprox({ tool: "codex" }), true);
});

test("frontend lib: time-range supports 14d preset and custom date+time bounds", () => {
  const { normalizeRange, chartDaysForRange, rangeBounds, fmtCustomDate, fmtCustomRangeLabel } =
    loadWebModule("lib/time-range.js");

  assert.equal(normalizeRange("14d"), "14d");
  assert.equal(normalizeRange("custom"), "custom");
  assert.equal(chartDaysForRange("14d"), 14);

  const customFrom = new Date(2026, 10, 23, 0, 0, 0, 0).getTime();
  const customTo = new Date(2026, 10, 29, 15, 52, 0, 0).getTime(); // exclusive: up through 15:51:59.999
  assert.equal(fmtCustomDate(customFrom), "2026/11/23");
  assert.equal(fmtCustomRangeLabel(customFrom, customTo), "11/23 00:00 – 11/29 15:51");
  assert.equal(chartDaysForRange("custom", { from: customFrom, to: customTo }), 7);

  const now = new Date(2026, 10, 29, 17, 0, 0, 0).getTime();
  const bounds14 = rangeBounds("14d", now);
  assert.equal(bounds14.from, new Date(2026, 10, 16, 0, 0, 0, 0).getTime());

  const boundsCustom = rangeBounds("custom", now, null, { from: customFrom, to: customTo, liveEnd: false });
  assert.equal(boundsCustom.from, customFrom);
  assert.equal(boundsCustom.to, customTo);

  const boundsLive = rangeBounds("custom", now, null, { from: customFrom, to: customTo, liveEnd: true });
  assert.equal(boundsLive.to, now + 1);

  // dayFilter intersects custom bounds cleanly
  const boundsDay = rangeBounds("custom", now, "2026-11-29", { from: customFrom, to: customTo, liveEnd: false });
  assert.equal(boundsDay.from, new Date(2026, 10, 29, 0, 0, 0, 0).getTime());
  assert.equal(boundsDay.to, customTo);
});
