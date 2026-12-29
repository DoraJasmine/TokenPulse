import assert from "node:assert/strict";
import test from "node:test";
import {
  computeConsumptionScaleMax,
  formatCompactConsumptionWindowLabel,
  formatConsumptionWindowLabel,
  groupProviderWindows,
  groupQuotaConsumption,
  hasQuotaReading,
  isBurnFasterThanPace,
  isOneTimeWindow,
  isPrimaryQuotaWindow,
  isSameQuotaResetWindow,
  normalizeDeviceLabels,
  ompReadingSummary,
  partitionProviderWindows,
  planQuotaGrid,
  quotaCardGridClass,
  quotaGridUnitsForWidth,
  quotaPrimaryLayout,
  resolveQuotaLevel,
  resolveUnavailableStatus,
  resolveWindowFreshness,
  selectFresherResetCredits,
  splitGroupedOverflowRow,
  unavailableUrgencyRank,
  windowPaceRemaining,
} from "./quotaPresentation.ts";
import type {
  OmpReadingStatus,
  ProviderQuota,
  QuotaConsumptionItem,
  QuotaWindow,
  ResetCredits,
} from "./quota.ts";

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

test("partitionProviderWindows keeps both 3p windows primary when either family window is active", () => {
  const { primary, secondary } = partitionProviderWindows([
    { kind: "session", label: "Gemini · 5小时", usedPercent: 30, resetsAt: null },
    { kind: "weekly", label: "Gemini · 每周", usedPercent: 18, resetsAt: null },
    { kind: "bucket:3p-5h", label: "Claude · 5小时", usedPercent: 0, resetsAt: null },
    { kind: "bucket:3p-weekly", label: "Claude · 每周", usedPercent: 100, resetsAt: null },
  ]);
  assert.deepEqual(
    primary.map((w) => w.kind),
    ["session", "weekly", "bucket:3p-5h", "bucket:3p-weekly"],
  );
  assert.equal(secondary.length, 0);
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

  // Defense-in-depth: duplicate (accountKey, window) rows from multiple devices collapse into one row,
  // retired Kimi weekly samples are dropped, and `bucket:month-code` folds into secondary detail when
  // `monthly` is present.
  const deduped = groupQuotaConsumption([
    mk("kimi-code", "kimi", "kimi:default:419e", "session", 141, ["本机"]),
    mk("kimi-code", "kimi", "kimi:default:419e", "session", 141, ["wsl"]),
    mk("kimi-code", "kimi", "kimi:default:419e", "weekly", 0, ["本机"]),
    mk("kimi-code", "kimi", "kimi:default:419e", "monthly", 2.2, ["本机"]),
    mk("kimi-code", "kimi", "kimi:default:419e", "monthly", 2.2, ["wsl"]),
    mk("kimi-code", "kimi", "kimi:default:419e", "bucket:month-code", 2.2, ["本机"]),
  ]);
  assert.equal(deduped.groups.length, 1);
  assert.deepEqual(deduped.groups[0]?.devices, ["本机", "wsl"]);
  assert.deepEqual(deduped.groups[0]?.windows.map((w) => w.window), ["session", "monthly"]);
  assert.deepEqual(deduped.groups[0]?.secondaryWindows.map((w) => w.window), ["bucket:month-code"]);

  // If only `bucket:month-code` exists without `monthly`, keep it visible as fallback.
  const codeOnly = groupQuotaConsumption([
    mk("kimi-code", "kimi", "kimi:default:419e", "bucket:month-code", 2.2, ["本机"]),
  ]);
  assert.deepEqual(codeOnly.groups[0]?.windows.map((w) => w.window), ["bucket:month-code"]);
  assert.deepEqual(codeOnly.groups[0]?.secondaryWindows, []);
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
  // Holiday/event reset to 0% with unchanged `resetsAt` starts a new cycle.
  assert.equal(
    isSameQuotaResetWindow(
      { usedPercent: 87.26, resetsAt: "2026-12-25T12:19:26Z" },
      { usedPercent: 0, resetsAt: "2026-12-25T12:19:26Z" },
    ),
    false,
  );
  // Reset caught after modest usage (100% -> 15%) also starts a new cycle.
  assert.equal(
    isSameQuotaResetWindow(
      { usedPercent: 100, resetsAt: "2026-12-25T12:19:26Z" },
      { usedPercent: 15, resetsAt: "2026-12-25T12:19:26Z" },
    ),
    false,
  );
  // Partial refund (70.98% -> 46%) stays in the same cycle.
  assert.equal(
    isSameQuotaResetWindow(
      { usedPercent: 70.98, resetsAt: "2027-01-01T00:00:00Z" },
      { usedPercent: 46, resetsAt: "2027-01-01T00:00:00Z" },
    ),
    true,
  );
  // Silent reset from light usage back near 0% starts a new cycle, while small jitter does not.
  assert.equal(
    isSameQuotaResetWindow(
      { usedPercent: 8.56, resetsAt: "2027-01-01T12:19:26Z" },
      { usedPercent: 0, resetsAt: "2027-01-01T12:19:26Z" },
    ),
    false,
  );
  assert.equal(
    isSameQuotaResetWindow(
      { usedPercent: 14.99, resetsAt: "2027-01-01T12:19:26Z" },
      { usedPercent: 0.06, resetsAt: "2027-01-01T12:19:26Z" },
    ),
    false,
  );
  assert.equal(
    isSameQuotaResetWindow(
      { usedPercent: 2.0, resetsAt: "2027-01-01T12:19:26Z" },
      { usedPercent: 0, resetsAt: "2027-01-01T12:19:26Z" },
    ),
    true,
  );
  assert.equal(
    isSameQuotaResetWindow(
      { usedPercent: 8.0, resetsAt: "2027-01-01T12:19:26Z" },
      { usedPercent: 2.0, resetsAt: "2027-01-01T12:19:26Z" },
    ),
    true,
  );
  // Upstream backward `resetsAt` adjustment without a reset drop stays in the same cycle,
  // while a genuine reset drop still starts a new cycle.
  assert.equal(
    isSameQuotaResetWindow(
      { usedPercent: 74.35, resetsAt: "2027-01-01T00:00:00Z" },
      { usedPercent: 74.35, resetsAt: "2026-12-31T03:34:42Z" },
    ),
    true,
  );
  assert.equal(
    isSameQuotaResetWindow(
      { usedPercent: 74.35, resetsAt: "2027-01-01T00:00:00Z" },
      { usedPercent: 0, resetsAt: "2026-12-31T03:34:42Z" },
    ),
    false,
  );
});

test("quotaPrimaryLayout decouples reset sidebar and eliminates col-span stretching", () => {
  for (const n of [1, 2, 3, 4, 5, 6]) {
    const withResets = quotaPrimaryLayout(n, true);
    assert.ok(withResets.layoutClass.includes("items-start"));
    assert.ok(withResets.layoutClass.includes("clamp(300px,28%,340px)"));
    assert.ok(!withResets.timelineClass.includes("col-span"));
    assert.ok(!withResets.timelineClass.includes("sticky"));
    assert.equal(withResets.timelineClass, "self-start");
    assert.ok(!withResets.cardsClass.includes("items-stretch"));
  }
  assert.ok(quotaCardGridClass(1).includes("max-w-[760px]"));
  assert.ok(quotaCardGridClass(2).includes("[@container_accounts_(min-width:600px)]:grid-cols-2"));
  assert.ok(quotaCardGridClass(3).includes("[@container_accounts_(min-width:600px)]:grid-cols-2"));
  assert.ok(!quotaCardGridClass(3).includes("grid-cols-3"));
  assert.ok(quotaCardGridClass(4).includes("[@container_accounts_(600px_<=_width_<_1632px)]:grid-cols-2"));
  assert.ok(quotaCardGridClass(4).includes("[@container_accounts_(min-width:1632px)]:grid-cols-4"));
  assert.ok(quotaCardGridClass(5).includes("[@container_accounts_(600px_<=_width_<_1560px)]:grid-cols-2"));
  assert.ok(quotaCardGridClass(5).includes("[@container_accounts_(min-width:1560px)]:grid-cols-3"));
  assert.equal(quotaPrimaryLayout(4, false).timelineClass, "");

  const split3 = splitGroupedOverflowRow(
    [
      { id: "codex", grouped: false },
      { id: "kimi", grouped: false },
      { id: "ag", grouped: true },
    ],
    (item) => item.grouped,
  );
  assert.deepEqual(
    split3.gridEntries.map((item) => item.id),
    ["codex", "kimi"],
  );
  assert.equal(split3.fullWidthEntry?.id, "ag");

  const split4 = splitGroupedOverflowRow(
    [
      { id: "codex", grouped: false },
      { id: "kimi", grouped: false },
      { id: "ag-ultra", grouped: true },
      { id: "ag-pro", grouped: false },
    ],
    (item) => item.grouped,
  );
  assert.equal(split4.gridEntries.length, 4);
  assert.equal(split4.fullWidthEntry, null);

  assert.equal(quotaGridUnitsForWidth(390), 2);
  assert.equal(quotaGridUnitsForWidth(820), 4);
  assert.equal(quotaGridUnitsForWidth(1280), 6);
  assert.equal(quotaGridUnitsForWidth(1800), 8);

  const fourCards = [
    { id: "codex", units: 2 as const },
    { id: "kimi", units: 2 as const },
    { id: "ultra", units: 4 as const },
    { id: "pro", units: 2 as const },
  ];
  // 1440px (4 units/row): [codex, kimi], [ultra], [pro + filler 2]
  const plan4 = planQuotaGrid(fourCards, 4, (c) => c.units);
  assert.deepEqual(
    plan4.items.map((x) => `${x.card.id}:${x.span}`),
    ["codex:2", "kimi:2", "ultra:4", "pro:2"],
  );
  assert.equal(plan4.fillerSpan, 2);

  // 1920px (6 units/row): [codex, kimi, pro], [ultra + filler 2]
  const plan6 = planQuotaGrid(fourCards, 6, (c) => c.units);
  assert.deepEqual(
    plan6.items.map((x) => `${x.card.id}:${x.span}`),
    ["codex:2", "kimi:2", "pro:2", "ultra:4"],
  );
  assert.equal(plan6.fillerSpan, 2);
});

test("groupProviderWindows groups Antigravity Gemini+Claude windows cleanly without inventing missing slots", () => {
  const four = groupProviderWindows("antigravity", [
    { kind: "session", label: "Gemini · 5 小时", usedPercent: 4, resetsAt: null },
    { kind: "weekly", label: "Gemini · 每周", usedPercent: 61.7, resetsAt: null },
    { kind: "bucket:3p-5h", label: "Claude · 5 小时", usedPercent: 100, resetsAt: null },
    { kind: "bucket:3p-weekly", label: "Claude · 每周", usedPercent: 50, resetsAt: null },
  ]);
  assert.equal(four.mode, "grouped");
  if (four.mode === "grouped") {
    assert.equal(four.groups.length, 2);
    assert.equal(four.groups[0]!.slot5h?.usedPercent, 4);
    assert.equal(four.groups[0]!.slotWeekly?.usedPercent, 61.7);
    assert.equal(four.groups[1]!.slot5h?.usedPercent, 100);
    assert.equal(four.groups[1]!.slotWeekly?.usedPercent, 50);
    assert.equal(four.extraWindows.length, 0);
  }

  const three = groupProviderWindows("antigravity", [
    { kind: "session", label: "", usedPercent: 10, resetsAt: null },
    { kind: "weekly", label: "", usedPercent: 20, resetsAt: null },
    { kind: "bucket:3p-5h", label: "", usedPercent: 30, resetsAt: null },
  ]);
  assert.equal(three.mode, "grouped");
  if (three.mode === "grouped") {
    assert.equal(three.groups[1]!.slotWeekly, null);
  }

  const geminiOnly = groupProviderWindows("antigravity", [
    { kind: "session", label: "", usedPercent: 10, resetsAt: null },
    { kind: "weekly", label: "", usedPercent: 20, resetsAt: null },
  ]);
  assert.equal(geminiOnly.mode, "grid");

  const nonAntigravity = groupProviderWindows("codex", [
    { kind: "session", label: "", usedPercent: 10, resetsAt: null },
    { kind: "weekly", label: "", usedPercent: 20, resetsAt: null },
    { kind: "bucket:3p-5h", label: "", usedPercent: 30, resetsAt: null },
  ]);
  assert.equal(nonAntigravity.mode, "grid");
});

test("windowPaceRemaining and urgency rank behave deterministically", () => {
  const now = Date.parse("2026-12-16T09:00:00Z");
  // 1h 44m remaining in 5h window = 104 / 300 = 34.7%
  const fiveHourReset = new Date(now + (60 + 44) * 60_000).toISOString();
  assert.equal(windowPaceRemaining("5h", fiveHourReset, now), 34.7);
  // 6d 6h remaining in 7d window = 150 / 168 = 89.3%
  const weeklyReset = new Date(now + (6 * 24 + 6) * 3_600_000).toISOString();
  assert.equal(windowPaceRemaining("weekly", weeklyReset, now), 89.3);
  assert.equal(windowPaceRemaining("monthly", weeklyReset, now), null);
  assert.equal(windowPaceRemaining("5h", new Date(now - 1000).toISOString(), now), null);

  assert.equal(isBurnFasterThanPace(69, 89.3), true);
  assert.equal(isBurnFasterThanPace(88.5, 94.7), false);
  assert.equal(isBurnFasterThanPace(20, null), false);

  assert.ok(unavailableUrgencyRank("credentials_expired") < unavailableUrgencyRank("timeout"));
  assert.ok(unavailableUrgencyRank("timeout") < unavailableUrgencyRank("hub_not_running"));
  assert.ok(unavailableUrgencyRank("hub_not_running") < unavailableUrgencyRank("unconfigured"));
});
test("monthly windows get a Chinese label and omp readings say which reading is used", () => {
  assert.equal(formatConsumptionWindowLabel("google", "monthly"), "每月");
  assert.equal(formatCompactConsumptionWindowLabel("openai", "monthly", false), "每月");
  assert.equal(formatConsumptionWindowLabel("kimi-code", "bucket:month-code"), "月度 · Code");
  assert.equal(formatCompactConsumptionWindowLabel("kimi-code", "bucket:month-code", false), "月度 Code");
  assert.equal(formatConsumptionWindowLabel("openai", "weekly"), "每周");

  // Kimi's modern 5h + monthly card keeps `bucket:month-code` folded under `+1 窗`
  // so standard 2-slot card height stays balanced while preserving full detail.
  const kimiModern = partitionProviderWindows([
    { kind: "bucket:month-code", label: "Monthly code", usedPercent: 69, resetsAt: "2027-01-01T00:00:00Z" },
    { kind: "monthly", label: "Monthly", usedPercent: 70.98, resetsAt: "2027-01-01T00:00:00Z" },
    { kind: "session", label: "5-hour", usedPercent: 0, resetsAt: "2026-12-23T15:34:41Z" },
  ]);
  assert.deepEqual(
    kimiModern.primary.map((w) => w.kind),
    ["session", "monthly"],
  );
  assert.deepEqual(
    kimiModern.secondary.map((w) => w.kind),
    ["bucket:month-code"],
  );

  const statuses: OmpReadingStatus[] = [
    "merged",
    "stored_newer",
    "in_use",
    "standalone",
    "expired",
  ];
  // Every status is described, and each says when omp recorded the reading.
  const summaries = statuses.map((status) => ompReadingSummary(status, "12-19 13:01"));
  assert.equal(new Set(summaries).size, statuses.length);
  for (const summary of summaries) assert.ok(summary.includes("12-19 13:01"), summary);
  assert.match(summaries[0], /官方额度较新/);
  assert.match(summaries[2], /官方额度当前不可用/);
  assert.match(summaries[4], /都已重置/);
});

test("one-time balances run out instead of resetting", () => {
  const now = Date.parse("2026-12-19T05:00:00Z");
  const live: QuotaWindow = {
    kind: "one_time",
    label: "GLM-5.4",
    usedPercent: 0,
    resetsAt: "2026-12-21T00:00:00Z",
    amounts: { used: 0, total: 100_000_000, unit: "token" },
  };
  const expired: QuotaWindow = { ...live, resetsAt: "2026-12-18T00:00:00Z" };
  const weekly: QuotaWindow = {
    kind: "weekly",
    label: "Weekly",
    usedPercent: 10,
    resetsAt: expired.resetsAt,
  };
  assert.equal(isOneTimeWindow("one_time"), true);
  assert.equal(isOneTimeWindow("one_time:glm-5-4"), true);
  assert.equal(isOneTimeWindow("weekly"), false);
  assert.equal(resolveWindowFreshness(expired, { reason: null }, now).label, "已到期");
  assert.equal(resolveWindowFreshness(weekly, { reason: null }, now).label, "已过重置时间");
  // A balance that is still full is shown, not folded away.
  assert.equal(isPrimaryQuotaWindow("one_time"), true);
  assert.deepEqual(partitionProviderWindows([weekly, live]).secondary, []);
  assert.equal(formatConsumptionWindowLabel("zcode", "one_time"), "一次性额度");
  assert.equal(
    formatCompactConsumptionWindowLabel("zcode", "one_time:glm-5-4", true),
    "一次性",
  );

  // A card without a recent reading or an active plan says which.
  assert.equal(resolveUnavailableStatus("no_recent_record").label, "无近期记录");
  assert.equal(resolveUnavailableStatus("no_active_plan").code, "no_active_plan");
  assert.equal(resolveUnavailableStatus("plan_unrecognised").tone, "warning");
});

test("a card is a reading when it has windows or money the account still holds", () => {
  const base: Pick<ProviderQuota, "available" | "windows" | "balances"> = {
    available: true,
    windows: [],
    balances: [{ currency: "CNY", total: 4.08, granted: 0, toppedUp: 4.08 }],
  };
  assert.equal(hasQuotaReading(base), true);
  assert.equal(hasQuotaReading({ ...base, balances: null, windows: [window()] }), true);
  // No windows and no balance is not a reading, and neither is an unavailable card.
  assert.equal(hasQuotaReading({ ...base, balances: [] }), false);
  assert.equal(hasQuotaReading({ ...base, balances: undefined }), false);
  assert.equal(hasQuotaReading({ ...base, available: false }), false);

  // An account that cannot be asked for its balance says so.
  assert.equal(resolveUnavailableStatus("balance_unavailable").label, "余额不可用");
  assert.equal(resolveUnavailableStatus("balance_unavailable").tone, "warning");
  assert.equal(resolveUnavailableStatus("log_read_failed").label, "读取失败");
});

test("groupQuotaConsumption honours provider-prefixed and legacy hiddenQuotaCards keys", () => {
  const item = (provider: string, tool: string, accountKey: string) => ({
    provider,
    tool,
    label: provider,
    accountKey,
    window: "weekly",
    status: "available" as const,
    attributionStatus: "no_attribution" as const,
    deltaPercent: 10,
    startUsedPercent: 10,
    endUsedPercent: 20,
    observedStart: null,
    observedEnd: null,
    resetCount: 0,
    crossedReset: false,
    sampleCount: 2,
    hasOfflineGap: false,
    sampleCoverage: "full" as const,
    usageTokens: null,
    usageCostCny: null,
  });
  const result = groupQuotaConsumption(
    [
      item("openai", "codex", "openai:1111222233334444"),
      item("kimi", "kimi-code", "kimi:work"),
      item("google", "google", "google:aaaabbbbccccdddd"),
    ],
    ["openai::openai:1111222233334444", "kimi-code:kimi:work"],
  );
  assert.deepEqual(
    result.groups.map((g) => g.accountKey),
    ["google:aaaabbbbccccdddd"],
  );
});

test("groupQuotaConsumption aggregates tool usage shares without double-counting overlapping windows", () => {
  const base = {
    status: "available" as const,
    attributionStatus: "attributed" as const,
    deltaPercent: 40,
    startUsedPercent: 10,
    endUsedPercent: 50,
    observedStart: null,
    observedEnd: null,
    resetCount: 0,
    crossedReset: false,
    sampleCount: 4,
    hasOfflineGap: false,
    sampleCoverage: "full" as const,
    usageTokens: 1000,
    usageCostCny: 10,
  };

  // Single-pool provider (Kimi 5h + weekly): should NOT double-count tokens/tools across windows.
  const kimiRes = groupQuotaConsumption([
    {
      ...base,
      provider: "kimi",
      tool: "kimi-code",
      label: "Kimi Code",
      accountKey: "kimi:default:1111222233334444",
      window: "session",
      selectedUsageTokens: 400,
      selectedUsageCostCny: 4,
      selectedUsageShare: 0.4,
      totalUsageTokens: 1000,
      totalUsageCostCny: 10,
      contributingTools: [
        { tool: "kimi-code", label: "Kimi Code", tokens: 600, costCny: 6, share: 0.6 },
        { tool: "omp", label: "Oh My Pi", tokens: 400, costCny: 4, share: 0.4 },
      ],
    },
    {
      ...base,
      provider: "kimi",
      tool: "kimi-code",
      label: "Kimi Code",
      accountKey: "kimi:default:1111222233334444",
      window: "weekly",
      selectedUsageTokens: 400,
      selectedUsageCostCny: 4,
      selectedUsageShare: 0.4,
      totalUsageTokens: 1000,
      totalUsageCostCny: 10,
      contributingTools: [
        { tool: "kimi-code", label: "Kimi Code", tokens: 600, costCny: 6, share: 0.6 },
        { tool: "omp", label: "Oh My Pi", tokens: 400, costCny: 4, share: 0.4 },
      ],
    },
  ]);
  assert.equal(kimiRes.groups.length, 1);
  assert.equal(kimiRes.groups[0]?.totalUsageTokens, 1000);
  assert.equal(kimiRes.groups[0]?.selectedUsageTokens, 400);
  assert.equal(kimiRes.groups[0]?.selectedUsageShare, 0.4);
  assert.equal(kimiRes.groups[0]?.contributingTools.length, 2);

  // Antigravity disjoint pools (Gemini 5h/weekly + Claude 3p-5h): combine Gemini + 3p once each.
  const agRes = groupQuotaConsumption([
    {
      ...base,
      provider: "antigravity",
      tool: "antigravity",
      label: "Antigravity",
      accountKey: "antigravity:aaaa1111aaaa1111",
      window: "session",
      selectedUsageTokens: 700,
      selectedUsageCostCny: 7,
      selectedUsageShare: 1,
      totalUsageTokens: 700,
      totalUsageCostCny: 7,
      contributingTools: [
        { tool: "antigravity", label: "Antigravity", tokens: 700, costCny: 7, share: 1 },
      ],
    },
    {
      ...base,
      provider: "antigravity",
      tool: "antigravity",
      label: "Antigravity",
      accountKey: "antigravity:aaaa1111aaaa1111",
      window: "weekly",
      selectedUsageTokens: 700,
      selectedUsageCostCny: 7,
      selectedUsageShare: 1,
      totalUsageTokens: 700,
      totalUsageCostCny: 7,
      contributingTools: [
        { tool: "antigravity", label: "Antigravity", tokens: 700, costCny: 7, share: 1 },
      ],
    },
    {
      ...base,
      provider: "antigravity",
      tool: "antigravity",
      label: "Antigravity",
      accountKey: "antigravity:aaaa1111aaaa1111",
      window: "bucket:3p-5h",
      selectedUsageTokens: 300,
      selectedUsageCostCny: 3,
      selectedUsageShare: 1,
      totalUsageTokens: 300,
      totalUsageCostCny: 3,
      contributingTools: [
        { tool: "antigravity", label: "Antigravity", tokens: 300, costCny: 3, share: 1 },
      ],
    },
  ]);
  assert.equal(agRes.groups[0]?.totalUsageTokens, 1000);
  assert.equal(agRes.groups[0]?.selectedUsageTokens, 1000);
  assert.equal(agRes.groups[0]?.selectedUsageShare, 1);
  assert.equal(agRes.groups[0]?.contributingTools[0]?.tokens, 1000);
});

function window(): QuotaWindow {
  return { kind: "weekly", label: "Weekly", usedPercent: 10, resetsAt: null };
}
