import assert from "node:assert/strict";
import test from "node:test";
import {
  computeConsumptionScaleMax,
  groupQuotaConsumption,
  normalizeDeviceLabels,
  partitionProviderWindows,
  quotaCardGridClass,
  quotaPrimaryLayout,
  resolveQuotaLevel,
  resolveWindowFreshness,
} from "./quotaPresentation.ts";
import type { QuotaConsumptionItem, QuotaWindow } from "./quota.ts";

test("resolveQuotaLevel uses unified 70/90 thresholds", () => {
  assert.equal(resolveQuotaLevel(0), "ok");
  assert.equal(resolveQuotaLevel(69.9), "ok");
  assert.equal(resolveQuotaLevel(70), "warn");
  assert.equal(resolveQuotaLevel(89.9), "warn");
  assert.equal(resolveQuotaLevel(90), "bad");
  assert.equal(resolveQuotaLevel(100), "bad");
  assert.equal(resolveQuotaLevel(15, true), "warn");
});

test("resolveWindowFreshness isolates expired 5h window from valid weekly window", () => {
  const now = Date.parse("2026-12-15T10:00:00Z");
  const fiveHour: QuotaWindow = {
    kind: "session",
    label: "5-hour",
    usedPercent: 40,
    resetsAt: "2026-12-15T09:00:00Z",
  };
  const weekly: QuotaWindow = {
    kind: "weekly",
    label: "Weekly",
    usedPercent: 25,
    resetsAt: "2026-12-20T09:00:00Z",
  };
  assert.equal(resolveWindowFreshness(fiveHour, { reason: null }, now).expired, true);
  assert.equal(resolveWindowFreshness(weekly, { reason: null }, now).expired, false);
});

test("partitionProviderWindows collapses zero-usage 3p buckets", () => {
  const windows: QuotaWindow[] = [
    { kind: "session", label: "Gemini · 5小时", usedPercent: 30, resetsAt: null },
    { kind: "weekly", label: "Gemini · 每周", usedPercent: 18, resetsAt: null },
    { kind: "bucket:3p-5h", label: "Claude · 5小时", usedPercent: 0, resetsAt: null },
    { kind: "bucket:3p-weekly", label: "Claude · 每周", usedPercent: 0, resetsAt: null },
  ];
  const { primary, secondary } = partitionProviderWindows(windows);
  assert.equal(primary.length, 2);
  assert.equal(secondary.length, 2);
});

test("groupQuotaConsumption respects hiddenQuotaCards and computes comparable scale", () => {
  const mk = (
    tool: string,
    provider: string,
    accountKey: string,
    window: string,
    deltaPercent: number,
    devices: string[],
  ): QuotaConsumptionItem => ({
    provider,
    tool,
    label: tool,
    accountKey,
    window,
    status: deltaPercent > 100 ? "reset" : "available",
    attributionStatus: "attributed",
    deltaPercent,
    startUsedPercent: 0,
    endUsedPercent: deltaPercent % 100,
    observedStart: null,
    observedEnd: null,
    resetCount: deltaPercent > 100 ? 2 : 0,
    crossedReset: deltaPercent > 100,
    sampleCount: 10,
    inRangeSampleCount: 9,
    hasOfflineGap: false,
    sampleCoverage: deltaPercent > 100 ? "partial" : "full",
    usageTokens: 1000,
    usageCostCny: 1,
    devices,
    planType: "Google AI Ultra 5x",
  });

  const res = groupQuotaConsumption(
    [
      mk("codex", "openai", "openai:a1", "session", 228.3, ["local", "wsl", "本机"]),
      mk("antigravity", "antigravity", "antigravity:a2", "session", 142.0, ["wsl"]),
      mk("kimi-code", "kimi", "kimi:hidden", "session", 50.0, ["本机"]),
    ],
    ["kimi:hidden"],
  );
  assert.equal(res.groups.length, 2);
  assert.deepEqual(res.groups[0]?.devices, ["本机", "wsl"]);
  assert.equal(res.scaleByFamily["5h"], 300);
  assert.equal(computeConsumptionScaleMax([4, 98]), 100);
  assert.deepEqual(normalizeDeviceLabels(["wsl", "local", "本机", "wsl"]), ["本机", "wsl"]);
});

test("should place the timeline beside one account when the quota container reaches 960px", () => {
  const { layoutClass, cardsClass } = quotaPrimaryLayout(1, true);
  assert.ok(layoutClass.includes("[@container_quota_(min-width:960px)]:grid-cols-[minmax(0,1fr)_316px]"));
  assert.ok(!cardsClass.includes("grid-cols-2"));
});

test("should keep two account columns when a timeline shares the grid at 1040px", () => {
  for (const count of [2, 3, 4, 5]) {
    const { layoutClass, cardsClass } = quotaPrimaryLayout(count, true);
    assert.ok(layoutClass.includes("[@container_quota_(min-width:1040px)]:grid-cols-[minmax(0,1fr)_316px]"));
    assert.ok(cardsClass.includes("[@container_quota_(min-width:620px)]:grid-cols-2"));
    assert.ok(!cardsClass.includes("grid-cols-3"));
  }
});

test("should reclaim the timeline column when no resets are due and keep four cards balanced", () => {
  const { layoutClass, cardsClass } = quotaPrimaryLayout(4, false);
  assert.ok(!layoutClass.includes("316px"));
  assert.equal(cardsClass, quotaCardGridClass(4));
  assert.ok(cardsClass.includes("[@container_quota_(min-width:620px)]:grid-cols-2"));
  assert.ok(!cardsClass.includes("grid-cols-3"));
  assert.ok(quotaPrimaryLayout(3, false).cardsClass.includes("[@container_quota_(min-width:960px)]:grid-cols-3"));
});
