import assert from "node:assert/strict";
import test from "node:test";
import {
  computeConsumptionScaleMax,
  groupQuotaConsumption,
  isSameQuotaResetWindow,
  normalizeDeviceLabels,
  partitionProviderWindows,
  quotaCardGridClass,
  quotaPrimaryLayout,
  resolveQuotaLevel,
  resolveUnavailableStatus,
  resolveWindowFreshness,
  selectFresherResetCredits,
} from "./quotaPresentation.ts";
import type { ProviderQuota, QuotaConsumptionItem, QuotaWindow, ResetCredits } from "./quota.ts";

function codex(device: string, resetCredits: ResetCredits | null): ProviderQuota {
  return {
    provider: "openai", tool: "codex", label: "Codex", available: true,
    reason: null, source: "wham", planType: null, creditsBalance: null,
    accountKey: "openai:1111222233334444", fetchedAt: null, windows: [],
    device, resetCredits,
  };
}

test("selectFresherResetCredits takes one usage count even if the newest detail failed", () => {
  const local = codex("local", {
    availableCount: 5, observedAt: "2026-12-15T10:00:00Z", detailState: "available",
  });
  local.fetchedAt = "2026-12-15T12:00:00Z";
  const peer = codex("wsl", {
    availableCount: 2, observedAt: "2026-12-15T11:00:00Z", detailState: "partial",
  });
  assert.equal(selectFresherResetCredits([local, peer]), peer.resetCredits);
  assert.equal(selectFresherResetCredits([peer, local, codex("old", null)])?.availableCount, 2);
  const zero = codex("remote", {
    availableCount: 0, observedAt: "2026-12-15T12:00:00Z", detailState: "available",
  });
  assert.equal(selectFresherResetCredits([local, peer, zero])?.availableCount, 0);
});

test("selectFresherResetCredits isolates accounts and ignores untrustworthy observations", () => {
  const credits: ResetCredits = {
    availableCount: 1, observedAt: "2026-12-15T10:00:00Z", detailState: "available",
  };
  const local = codex("local", null);
  const peer = codex("wsl", credits);
  assert.equal(selectFresherResetCredits([]), null);
  assert.equal(selectFresherResetCredits([{ ...peer, accountKey: "openai:default" }]), null);
  assert.equal(selectFresherResetCredits([
    local, { ...peer, accountKey: "openai:5555666677778888" }, { ...peer, available: false },
    codex("broken", { ...credits, observedAt: "bad" }),
    codex("negative", { ...credits, availableCount: -1 }),
    codex("fractional", { ...credits, availableCount: 1.5 }),
  ]), null);
  const partial = codex("other", { ...credits, detailState: "unavailable" });
  assert.equal(selectFresherResetCredits([local, partial, peer]), credits);
  assert.equal(selectFresherResetCredits([peer, partial]), credits);
});

test("resolveUnavailableStatus distinguishes setup, sign-in, service, and HTTP failures", () => {
  for (const code of [
    "hub_not_running", "not_signed_in", "credentials_expired", "credentials_corrupted",
    "timeout", "cli_not_installed", "agy_cli_unavailable", "hub_quota_unavailable",
    "oauth_disabled_no_rollout", "rollout_empty", "http_401", "http_403", "http_429",
    "empty", "fetch_failed",
  ]) {
    const status = resolveUnavailableStatus(code);
    assert.equal(status.code, code);
    assert.ok(status.label && status.hint);
  }
  assert.equal(resolveUnavailableStatus(null).tone, "muted");
  assert.equal(resolveUnavailableStatus("hub_not_running").label, "未运行");
  assert.match(resolveUnavailableStatus("not_signed_in", { tool: "codex" }).hint, /Codex/);
  assert.match(resolveUnavailableStatus("http_401").hint, /重新登录/);
  assert.equal(resolveUnavailableStatus("http_403").label, "无权限");
  assert.equal(resolveUnavailableStatus("http_429").tone, "warning");
  assert.deepEqual(resolveUnavailableStatus("private upstream error"), resolveUnavailableStatus("fetch_failed"));
});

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
  assert.equal(res.scaleByFamily["5h"], 250);
  assert.equal(computeConsumptionScaleMax([142]), 150);
  assert.equal(computeConsumptionScaleMax([4, 98]), 100);
  assert.deepEqual(normalizeDeviceLabels(["wsl", "local", "本机", "wsl"]), ["本机", "wsl"]);
});

test("resolveUnavailableStatus unwraps cached fallback codes cleanly", () => {
  assert.equal(resolveUnavailableStatus("cached_hub_not_running").label, "未运行");
  assert.equal(resolveUnavailableStatus("cached_timeout").label, "查询超时");
  assert.equal(resolveUnavailableStatus("cached_credentials_expired").label, "凭证过期");
});

test("isSameQuotaResetWindow aligns with backend same_reset_chain and rejects false dip resets", () => {
  assert.equal(
    isSameQuotaResetWindow(
      { usedPercent: 62.755, resetsAt: "2026-12-18T12:19:26Z" },
      { usedPercent: 60.755, resetsAt: "2026-12-18T12:19:26Z" },
    ),
    true,
  );
  assert.equal(
    isSameQuotaResetWindow(
      { usedPercent: 60, resetsAt: "2026-12-18T12:19:26Z" },
      { usedPercent: 1, resetsAt: "2026-12-25T12:19:26Z" },
    ),
    false,
  );
});

test("quotaPrimaryLayout balances bento grid without orphan gaps", () => {
  assert.ok(quotaPrimaryLayout(1, true).layoutClass.includes("grid-cols-2"));
  const threeWithResets = quotaPrimaryLayout(3, true);
  assert.ok(threeWithResets.layoutClass.includes("grid-cols-2"));
  assert.ok(threeWithResets.layoutClass.includes("grid-cols-4"));
  assert.equal(threeWithResets.timelineClass, "");
  assert.ok(quotaPrimaryLayout(2, true).timelineClass.includes("col-span-2"));
});

test("quotaCardGridClass adapts gracefully without timeline", () => {
  const { layoutClass, cardsClass } = quotaPrimaryLayout(4, false);
  assert.equal(layoutClass, quotaCardGridClass(4));
  assert.ok(cardsClass.includes("grid-cols-2"));
  assert.ok(quotaPrimaryLayout(3, false).cardsClass.includes("grid-cols-3"));
});
