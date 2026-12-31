import type {
  OmpReadingStatus,
  ProviderQuota,
  QuotaConsumptionItem,
  QuotaWindow,
  ResetCredits,
  ToolUsageShare,
} from "./quota.ts";
import { hasQuotaIdentity } from "./quotaIdentity.ts";

/** The first card identifies the account. Only the usage observation dates the count. */
export function selectFresherResetCredits(candidates: readonly ProviderQuota[]): ResetCredits | null {
  const account = candidates[0];
  if (!account || !hasQuotaIdentity(account.accountKey)) return null;

  let best: ResetCredits | null = null;
  let latest = -Infinity;
  for (const candidate of candidates) {
    if (
      !candidate.available ||
      candidate.provider !== account.provider ||
      candidate.tool !== account.tool ||
      candidate.accountKey !== account.accountKey
    ) continue;
    const credits = candidate.resetCredits;
    if (
      !credits ||
      !Number.isSafeInteger(credits.availableCount) ||
      credits.availableCount < 0 ||
      credits.availableCount > 0xffff_ffff
    ) continue;
    const observed = Date.parse(credits.observedAt);
    if (!Number.isFinite(observed)) continue;
    const moreDetail = credits.detailState === "available" && best?.detailState !== "available";
    if (observed > latest || (observed === latest && moreDetail)) {
      best = credits;
      latest = observed;
    }
  }
  return best;
}

const unavailableStatuses = {
  unconfigured: ["未配置", "muted", "尚未配置该工具的额度凭证。"],
  no_credentials: ["未配置", "muted", "未找到登录凭据，请先登录。"],
  no_auth: ["未登录", "muted", "请先登录，再刷新额度。"],
  hub_not_running: ["未运行", "muted", "请启动 Antigravity 后刷新额度。"],
  not_signed_in: ["未登录", "muted", "请先登录，再刷新额度。"],
  credentials_expired: ["凭证过期", "warning", "登录凭据已过期，请重新登录。"],
  credentials_corrupted: ["凭证损坏", "warning", "无法读取登录凭据，请重新登录。"],
  credentials_read_failed: ["读取失败", "warning", "无法读取登录凭据，请检查文件权限。"],
  refresh_request_failed: ["刷新失败", "warning", "登录凭据刷新失败，请检查网络后重试。"],
  refresh_http_error: ["刷新失败", "warning", "登录服务未能刷新凭据，请稍后重试。"],
  refresh_persist_failed: ["保存失败", "warning", "无法保存更新后的登录凭据，请检查文件权限。"],
  unauthorized: ["登录失效", "warning", "登录验证失败，请重新登录。"],
  timeout: ["查询超时", "warning", "额度查询超时，请检查网络后重试。"],
  cli_not_installed: ["未安装", "muted", "请安装对应的 CLI 并登录。"],
  agy_cli_unavailable: ["CLI 不可用", "warning", "请确认已安装并登录 agy CLI，稍后重试。"],
  hub_quota_unavailable: ["额度不可用", "warning", "Antigravity 服务没有返回可用额度。"],
  oauth_disabled_no_rollout: ["无本地记录", "muted", "未启用 OAuth 查询，也未找到 Codex 会话记录。"],
  no_rollout: ["无本地记录", "muted", "未找到 Codex 会话记录。"],
  rollout_empty: ["无额度记录", "muted", "现有 Codex 会话中没有额度信息。"],
  rollout_read_failed: ["读取失败", "warning", "无法读取 Codex 会话记录。"],
  no_recent_record: ["无近期记录", "muted", "最近一天没有这个工具的额度记录，打开对应工具后会自动更新。"],
  log_read_failed: ["读取失败", "warning", "无法读取该工具的本地额度日志，请检查文件权限。"],
  no_active_plan: ["无生效套餐", "muted", "ZCode 当前没有生效中的套餐。"],
  plan_unrecognised: ["套餐无法识别", "warning", "ZCode 返回了套餐，但本版本无法识别它的额度周期。"],
  http_401: ["登录失效", "warning", "登录验证失败，请重新登录。"],
  http_403: ["无权限", "warning", "当前账号无权访问额度接口。"],
  http_429: ["请求过于频繁", "warning", "额度查询受到限流，请稍后重试。"],
  empty: ["暂无数据", "muted", "官方接口没有返回额度窗口。"],
  balance_unavailable: ["余额不可用", "warning", "账号余额当前不可用，请检查账号或凭据状态。"],
  aliyun_not_authorized: [
    "RAM 权限不足",
    "warning",
    "请为只读 RAM 子用户授予 bss:DescribeAcccount 与 bss:DescribeCoupons（或 AliyunBSSReadOnlyAccess）。",
  ],
  aliyun_invalid_key: ["AccessKey 无效", "warning", "AccessKey ID 不存在或已禁用，请在额度配置中检查。"],
  aliyun_signature_mismatch: ["签名失败", "warning", "AccessKey Secret 校验未通过，请重新填写并保存。"],
  aliyun_site_mismatch: ["站点不匹配", "warning", "当前仅支持阿里云中国站（business.aliyuncs.com）。"],
  fetch_failed: ["查询失败", "warning", "无法获取官方额度，请稍后重试。"],
} as const;

export type UnavailableReason = keyof typeof unavailableStatuses;

/** Whether a card carries a reading: usage windows, or money the account still holds. */
export function hasQuotaReading(
  provider: Pick<ProviderQuota, "available" | "windows" | "balances">,
): boolean {
  if (!provider.available) return false;
  return provider.windows.length > 0 || (provider.balances?.length ?? 0) > 0;
}

export function resolveUnavailableStatus(
  reason: string | null | undefined,
  options?: { tool?: string },
) {
  const raw = reason || "unconfigured";
  const key = raw.startsWith("cached_") ? raw.slice("cached_".length) : raw;
  const code: UnavailableReason = Object.hasOwn(unavailableStatuses, key)
    ? key as UnavailableReason
    : "fetch_failed";
  const [label, tone, hint] = unavailableStatuses[code];
  if (options?.tool === "codex" && code === "not_signed_in") {
    return { code, label, tone, hint: "请先登录 Codex，再刷新额度。" };
  }
  return { code, label, tone, hint };
}

function clampPercent(value: number): number {
  return Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : 0;
}

function isAccountHidden(
  hidden: readonly string[],
  provider: string,
  tool: string,
  accountKey: string,
): boolean {
  if (hidden.length === 0) return false;
  if (
    hidden.includes(tool) ||
    hidden.includes(`${provider}::${accountKey}`) ||
    hidden.includes(accountKey) ||
    hidden.includes(`${tool}:${accountKey}`)
  ) {
    return true;
  }
  return accountKey.endsWith(":default") && (hidden.includes(`${tool}:default`) || hidden.includes(`${provider}:default`));
}

export type QuotaSeverity = "ok" | "warn" | "bad";

export interface WindowFreshness {
  expired: boolean;
  label: string;
}

export interface ConsumptionAccountGroup {
  key: string;
  tool: string;
  label: string;
  accountKey: string;
  planType: string | null;
  devices: string[];
  windows: QuotaConsumptionItem[];
  secondaryWindows: QuotaConsumptionItem[];
  maxDelta: number;
  hasActivity: boolean;
  selectedUsageShare: number | null;
  selectedUsageTokens: number | null;
  totalUsageTokens: number | null;
  contributingTools: ToolUsageShare[];
}

/**
 * Single unified warning/danger threshold across Overview, Insights, Quota cards, and Reset timeline:
 * - >= 90% used -> "bad" (danger)
 * - >= 70% used -> "warn" (warning)
 * - <  70% used -> "ok"
 */
export function resolveQuotaLevel(usedPercent: number, expired = false): QuotaSeverity {
  if (expired) return "warn";
  const clamped = clampPercent(usedPercent);
  if (clamped >= 90) return "bad";
  if (clamped >= 70) return "warn";
  return "ok";
}

export function resolveWindowFreshness(
  window: QuotaWindow,
  provider: Pick<ProviderQuota, "reason">,
  nowMs: number,
): WindowFreshness {
  const resetMs = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
  if (Number.isFinite(resetMs) && resetMs <= nowMs) {
    return { expired: true, label: isOneTimeWindow(window.kind) ? "已到期" : "已过重置时间" };
  }
  if (provider.reason === "stale" || provider.reason?.startsWith("cached")) {
    return { expired: false, label: "缓存" };
  }
  return { expired: false, label: "有效" };
}

function isOutOfBandReset(prevUsed: number, currUsed: number): boolean {
  const drop = prevUsed - currUsed;
  // Detect holiday/event quota resets back to ~100% remaining even when upstream
  // preserves `resetsAt` (including silent drops from light usage back near 0%,
  // while staying well above ~1% reservation jitter).
  return (
    (drop >= 5 && currUsed <= 0.5) ||
    (drop >= 15 && currUsed <= 1) ||
    (drop >= 30 && currUsed <= 10) ||
    (drop >= 50 && currUsed <= 20)
  );
}

/**
 * Shared reset transition check aligned with backend `same_reset_chain`:
 * unchanged `resetsAt` (within 2-minute drift) stays in the same reset cycle across normal
 * reservation jitter or partial refunds; differing timestamps or out-of-band cliff drops back
 * near 0% used mark a reset boundary.
 */
export function isSameQuotaResetWindow(
  prev: { usedPercent: number; resetsAt: string | null },
  curr: { usedPercent: number; resetsAt: string | null },
): boolean {
  if (!Number.isFinite(prev.usedPercent) || !Number.isFinite(curr.usedPercent)) {
    return !Number.isFinite(prev.usedPercent) && !Number.isFinite(curr.usedPercent);
  }
  const prevUsed = clampPercent(prev.usedPercent);
  if (prevUsed <= 0.05) return true;
  const currUsed = clampPercent(curr.usedPercent);
  if (isOutOfBandReset(prevUsed, currUsed)) return false;
  if (prev.resetsAt && curr.resetsAt) {
    const ta = Date.parse(prev.resetsAt);
    const tb = Date.parse(curr.resetsAt);
    if (Number.isFinite(ta) && Number.isFinite(tb)) {
      return tb - ta <= 120_000;
    }
    return prev.resetsAt === curr.resetsAt;
  }
  if (!prev.resetsAt && !curr.resetsAt) {
    return !(prevUsed - currUsed >= 20 && currUsed <= 10);
  }
  return true;
}

/** A one-time balance does not reset; it runs out at the end of the plan's period. */
export function isOneTimeWindow(kind: string): boolean {
  const lower = kind.toLowerCase();
  return lower === "one_time" || lower.startsWith("one_time:");
}

export function isPrimaryQuotaWindow(kind: string): boolean {
  const lower = kind.toLowerCase();
  return (
    lower === "session" ||
    lower === "5h" ||
    lower === "weekly" ||
    lower === "7d" ||
    lower === "monthly" ||
    isOneTimeWindow(kind)
  );
}

function isThirdPartyQuotaWindow(kind: string): boolean {
  const lower = kind.toLowerCase();
  return (
    lower === "bucket:3p-5h" ||
    lower === "bucket:3p_5h" ||
    lower === "bucket:3p-weekly" ||
    lower === "bucket:3p_weekly"
  );
}

function isKimiMonthlyCodeBucket(kind: string): boolean {
  const lower = kind.toLowerCase();
  return lower === "bucket:month-code" || lower === "bucket:month_code";
}

function isRetiredConsumptionWindow(provider: string, kind: string): boolean {
  if (provider.toLowerCase() !== "kimi") return false;
  const lower = kind.toLowerCase();
  return lower === "weekly" || lower === "7d";
}

export function quotaWindowSortRank(kind: string): number {
  const lower = kind.toLowerCase();
  if (lower === "session" || lower === "5h") return 0;
  if (lower === "weekly" || lower === "7d") return 1;
  if (lower === "monthly") return 2;
  if (isKimiMonthlyCodeBucket(lower)) return 3;
  if (lower === "bucket:3p-5h" || lower === "bucket:3p_5h") return 4;
  if (lower === "bucket:3p-weekly" || lower === "bucket:3p_weekly") return 5;
  return 6;
}

export function formatConsumptionWindowLabel(tool: string, win: string): string {
  const lower = win.toLowerCase();
  if (tool === "antigravity") {
    if (lower === "session" || lower === "5h") return "Gemini · 5小时";
    if (lower === "weekly" || lower === "7d") return "Gemini · 每周";
    if (lower === "bucket:3p-5h" || lower === "bucket:3p_5h") return "Claude · 5小时";
    if (lower === "bucket:3p-weekly" || lower === "bucket:3p_weekly") return "Claude · 每周";
  }
  if (lower === "session" || lower === "5h") return "5 小时";
  if (lower === "weekly" || lower === "7d") return "每周";
  if (lower === "monthly") return "每月";
  if (isKimiMonthlyCodeBucket(lower)) return "月度 · Code";
  if (isOneTimeWindow(win)) return "一次性额度";
  return win.replace(/^bucket:/i, "");
}

/** Deduplicate device labels cleanly while keeping `本机` first and avoiding duplicates. */
export function normalizeDeviceLabels(devices: readonly string[]): string[] {
  const out: string[] = [];
  for (const raw of devices) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const normalized = trimmed === "local" ? "本机" : trimmed;
    if (!out.includes(normalized)) {
      if (normalized === "本机") out.unshift(normalized);
      else out.push(normalized);
    }
  }
  return out;
}

export function formatShortDeviceSummary(devices: readonly string[]): string {
  const list = normalizeDeviceLabels(devices);
  return list.join(" / ");
}

export interface GroupedWindowPair {
  key: "gemini" | "claude";
  label: "Gemini" | "Claude";
  slot5h: QuotaWindow | null;
  slotWeekly: QuotaWindow | null;
}

export type ProviderWindowLayout =
  | {
      mode: "grouped";
      groups: GroupedWindowPair[];
      extraWindows: QuotaWindow[];
    }
  | {
      mode: "grid";
      windows: QuotaWindow[];
    };

/**
 * Group Antigravity primary windows by model family (Gemini vs Claude) when both families
 * appear together in visible windows. Never invents missing windows or alters collapse rules.
 */
export function groupProviderWindows(
  tool: string,
  windows: readonly QuotaWindow[],
): ProviderWindowLayout {
  if (tool !== "antigravity" || windows.length < 3) {
    return { mode: "grid", windows: [...windows] };
  }

  let gemini5h: QuotaWindow | null = null;
  let geminiWeekly: QuotaWindow | null = null;
  let claude5h: QuotaWindow | null = null;
  let claudeWeekly: QuotaWindow | null = null;
  const extraWindows: QuotaWindow[] = [];

  for (const w of windows) {
    const k = w.kind.toLowerCase();
    if ((k === "session" || k === "5h") && !gemini5h) {
      gemini5h = w;
    } else if ((k === "weekly" || k === "7d") && !geminiWeekly) {
      geminiWeekly = w;
    } else if ((k === "bucket:3p-5h" || k === "bucket:3p_5h") && !claude5h) {
      claude5h = w;
    } else if ((k === "bucket:3p-weekly" || k === "bucket:3p_weekly") && !claudeWeekly) {
      claudeWeekly = w;
    } else {
      extraWindows.push(w);
    }
  }

  const hasGemini = Boolean(gemini5h || geminiWeekly);
  const hasClaude = Boolean(claude5h || claudeWeekly);
  if (!hasGemini || !hasClaude) {
    return { mode: "grid", windows: [...windows] };
  }

  return {
    mode: "grouped",
    groups: [
      { key: "gemini", label: "Gemini", slot5h: gemini5h, slotWeekly: geminiWeekly },
      { key: "claude", label: "Claude", slot5h: claude5h, slotWeekly: claudeWeekly },
    ],
    extraWindows,
  };
}

/**
 * Partition provider windows into always-visible primary windows and collapsible secondary windows.
 * Claude 3p windows collapse as one family: activity in either window keeps both visible, including
 * a freshly reset 0% 5h window, so the grouped four-slot card never develops a one-sided hole.
 */
export function partitionProviderWindows(windows: readonly QuotaWindow[]): {
  primary: QuotaWindow[];
  secondary: QuotaWindow[];
} {
  const sorted = [...windows].sort(
    (a, b) => quotaWindowSortRank(a.kind) - quotaWindowSortRank(b.kind),
  );
  const thirdPartyFamilyActive = sorted.some(
    (w) => isThirdPartyQuotaWindow(w.kind) && clampPercent(w.usedPercent) > 0.05,
  );
  const primary: QuotaWindow[] = [];
  const secondary: QuotaWindow[] = [];
  for (const w of sorted) {
    const visible = isThirdPartyQuotaWindow(w.kind)
      ? thirdPartyFamilyActive
      : isKimiMonthlyCodeBucket(w.kind)
        ? false
        : isPrimaryQuotaWindow(w.kind) || clampPercent(w.usedPercent) > 0.05;
    if (visible) {
      primary.push(w);
    } else {
      secondary.push(w);
    }
  }
  if (primary.length === 0) {
    return { primary: sorted, secondary: [] };
  }
  return { primary, secondary };
}

/**
 * Compute comparable linear scale upper bound for a group of consumption items sharing the same
 * window family (5h vs weekly). Returns `100` when all deltas <= 100%, or rounds up cleanly to
 * the next 50% step (e.g. 142% -> 150%, 228.3% -> 250%) so bars stay proportionally comparable
 * without excessive trailing track whitespace.
 */
export function computeConsumptionScaleMax(deltas: readonly (number | null | undefined)[]): number {
  let max = 0;
  for (const d of deltas) {
    if (typeof d === "number" && Number.isFinite(d) && d > max) {
      max = d;
    }
  }
  if (max <= 100) return 100;
  return Math.ceil(max / 50) * 50;
}

export function formatCompactPlanLabel(planType: string): string {
  return planType.trim().replace(/^Google AI\s+/i, "");
}

export function formatCompactConsumptionWindowLabel(
  tool: string,
  win: string,
  hasMultipleBuckets: boolean,
): string {
  const lower = win.toLowerCase();
  if (tool === "antigravity" && hasMultipleBuckets) {
    if (lower === "session" || lower === "5h") return "Gemini 5h";
    if (lower === "weekly" || lower === "7d") return "Gemini 周";
    if (lower === "bucket:3p-5h" || lower === "bucket:3p_5h") return "Claude 5h";
    if (lower === "bucket:3p-weekly" || lower === "bucket:3p_weekly") return "Claude 周";
  }
  if (lower === "session" || lower === "5h") return "5 小时";
  if (lower === "weekly" || lower === "7d") return "每周";
  if (lower === "monthly") return "每月";
  if (isKimiMonthlyCodeBucket(lower)) return "月度 Code";
  if (isOneTimeWindow(win)) return "一次性";
  if (lower === "bucket:3p-5h" || lower === "bucket:3p_5h") return "Claude 5h";
  if (lower === "bucket:3p-weekly" || lower === "bucket:3p_weekly") return "Claude 周";
  return win.replace(/^bucket:/i, "");
}

const OMP_READING_SUMMARY: Record<OmpReadingStatus, (at: string) => string> = {
  merged: (at) => `本机官方额度较新，额度页显示官方读数。omp 最近记录：${at}。`,
  stored_newer: (at) => `已有更新的额度读数，未使用 omp 的记录（${at}）。`,
  in_use: (at) => `本机官方额度当前不可用，额度页使用 omp 的记录（${at}）。`,
  standalone: (at) => `只在 omp 中记录到这个账号，额度页使用 omp 的记录（${at}）。`,
  expired: (at) => `omp 的记录（${at}）中的额度窗口都已重置，额度页暂不显示这个账号。`,
};

/** Say which reading an account's card uses and why, for the omp settings list. */
export function ompReadingSummary(status: OmpReadingStatus, recordedLabel: string): string {
  return OMP_READING_SUMMARY[status](recordedLabel);
}

export function windowScaleFamily(win: string): "5h" | "weekly" | "other" {
  const lower = win.toLowerCase();
  if (lower === "session" || lower.includes("5h")) return "5h";
  if (lower.includes("week") || lower.includes("7d")) return "weekly";
  return "other";
}

/** Group raw consumption items by account while obeying `hiddenQuotaCards` and sorting by activity. */
export function groupQuotaConsumption(
  items: readonly QuotaConsumptionItem[],
  hiddenQuotaCards: readonly string[] = [],
): {
  groups: ConsumptionAccountGroup[];
  activeGroups: ConsumptionAccountGroup[];
  idleCount: number;
  scaleByFamily: Record<"5h" | "weekly" | "other", number>;
} {
  const map = new Map<string, ConsumptionAccountGroup>();
  for (const item of items) {
    if (
      isRetiredConsumptionWindow(item.provider, item.window) ||
      isAccountHidden(hiddenQuotaCards, item.provider, item.tool, item.accountKey)
    ) {
      continue;
    }
    const gKey = `${item.provider}::${item.accountKey}`;
    let grp = map.get(gKey);
    if (!grp) {
      grp = {
        key: gKey,
        tool: item.tool,
        label: item.label,
        accountKey: item.accountKey,
        planType: item.planType ?? null,
        devices: [],
        windows: [],
        secondaryWindows: [],
        maxDelta: -1,
        hasActivity: false,
        selectedUsageShare: null,
        selectedUsageTokens: null,
        totalUsageTokens: null,
        contributingTools: [],
      };
      map.set(gKey, grp);
    }
    if (!grp.planType && item.planType) {
      grp.planType = item.planType;
    }
    grp.devices = normalizeDeviceLabels([...grp.devices, ...(item.devices ?? [])]);
    const existingIdx = grp.windows.findIndex((w) => w.window === item.window);
    if (existingIdx >= 0) {
      const prev = grp.windows[existingIdx]!;
      const mergedDevices = normalizeDeviceLabels([
        ...(prev.devices ?? []),
        ...(item.devices ?? []),
      ]);
      const prevScore =
        (prev.deltaPercent != null ? 1000 : 0) + (prev.inRangeSampleCount ?? prev.sampleCount ?? 0);
      const nextScore =
        (item.deltaPercent != null ? 1000 : 0) + (item.inRangeSampleCount ?? item.sampleCount ?? 0);
      const winner = nextScore > prevScore ? item : prev;
      grp.windows[existingIdx] = { ...winner, devices: mergedDevices };
    } else {
      grp.windows.push(item);
    }
  }

  const groups = [...map.values()]
    .map((grp) => {
      const sorted = [...grp.windows].sort(
        (a, b) => quotaWindowSortRank(a.window) - quotaWindowSortRank(b.window),
      );
      const hasMonthly = sorted.some((w) => w.window.toLowerCase() === "monthly");
      const visible = sorted.filter(
        (w) =>
          !(hasMonthly && isKimiMonthlyCodeBucket(w.window)) &&
          (isPrimaryQuotaWindow(w.window) || (w.deltaPercent ?? 0) > 0.05),
      );
      const secondaryWindows =
        visible.length > 0
          ? sorted.filter((w) => hasMonthly && isKimiMonthlyCodeBucket(w.window))
          : [];
      let maxDelta = -1;
      let hasActivity = false;
      for (const w of sorted) {
        const d = w.deltaPercent ?? -1;
        if (d > maxDelta) maxDelta = d;
        if ((w.deltaPercent ?? 0) > 0.05) hasActivity = true;
      }
      // Aggregate per-tool usage shares once per independent quota pool so overlapping
      // windows (e.g. 5h + weekly of the same pool) are never double-counted, while
      // Antigravity's disjoint Gemini and 3P Claude pools combine cleanly.
      const poolRepresentatives = new Map<string, QuotaConsumptionItem>();
      for (const w of sorted) {
        const hasPoolUsage =
          (w.totalUsageTokens ?? 0) > 0 || (w.contributingTools?.length ?? 0) > 0;
        if (!hasPoolUsage) continue;
        const poolKey =
          grp.tool === "antigravity"
            ? isThirdPartyQuotaWindow(w.window)
              ? "3p"
              : "gemini"
            : "all";
        if (!poolRepresentatives.has(poolKey)) {
          poolRepresentatives.set(poolKey, w);
        }
      }
      let totalTok = 0;
      let totalCost = 0;
      let selTok = 0;
      let selCost = 0;
      let hasSelected = false;
      const toolTotals = new Map<string, { tool: string; label: string; tokens: number; costCny: number }>();
      for (const rep of poolRepresentatives.values()) {
        totalTok += rep.totalUsageTokens ?? 0;
        totalCost += rep.totalUsageCostCny ?? 0;
        if (rep.selectedUsageTokens != null || rep.selectedUsageShare != null) {
          hasSelected = true;
          selTok += rep.selectedUsageTokens ?? 0;
          selCost += rep.selectedUsageCostCny ?? 0;
        }
        for (const entry of rep.contributingTools ?? []) {
          const prev = toolTotals.get(entry.tool);
          if (prev) {
            prev.tokens += entry.tokens;
            prev.costCny += entry.costCny;
          } else {
            toolTotals.set(entry.tool, {
              tool: entry.tool,
              label: entry.label,
              tokens: entry.tokens,
              costCny: entry.costCny,
            });
          }
        }
      }
      const shareOf = (tokens: number, cost: number): number => {
        if (totalCost > 1e-9) return Math.min(1, Math.max(0, cost / totalCost));
        if (totalTok > 0) return Math.min(1, Math.max(0, tokens / totalTok));
        return 0;
      };
      const contributingTools: ToolUsageShare[] = [...toolTotals.values()]
        .filter((entry) => entry.tokens > 0)
        .map((entry) => ({
          ...entry,
          share: Number(shareOf(entry.tokens, entry.costCny).toFixed(4)),
        }))
        .sort(
          (a, b) =>
            b.share - a.share ||
            b.tokens - a.tokens ||
            a.tool.localeCompare(b.tool),
        );
      const selectedUsageShare =
        hasSelected && totalTok > 0
          ? Number(shareOf(selTok, selCost).toFixed(4))
          : null;
      return {
        ...grp,
        maxDelta,
        hasActivity,
        selectedUsageShare,
        selectedUsageTokens: hasSelected && totalTok > 0 ? Math.round(selTok) : null,
        totalUsageTokens: totalTok > 0 ? Math.round(totalTok) : null,
        contributingTools,
        windows: visible.length > 0 ? visible : sorted,
        secondaryWindows,
      };
    })
    .sort(
      (a, b) =>
        Number(b.hasActivity) - Number(a.hasActivity) ||
        b.maxDelta - a.maxDelta ||
        a.label.localeCompare(b.label),
    );

  const activeGroups = groups.filter((g) => g.hasActivity);
  const byFamily: Record<"5h" | "weekly" | "other", (number | null)[]> = {
    "5h": [],
    weekly: [],
    other: [],
  };
  for (const grp of groups) {
    for (const w of grp.windows) {
      byFamily[windowScaleFamily(w.window)].push(w.deltaPercent);
    }
  }
  return {
    groups,
    activeGroups,
    idleCount: activeGroups.length > 0 ? groups.length - activeGroups.length : 0,
    scaleByFamily: {
      "5h": computeConsumptionScaleMax(byFamily["5h"]),
      weekly: computeConsumptionScaleMax(byFamily.weekly),
      other: computeConsumptionScaleMax(byFamily.other),
    },
  };
}

const ACCOUNT_GRID = "grid min-w-0 grid-cols-1 items-start gap-4";
const TWO_COLUMN_ACCOUNTS = `${ACCOUNT_GRID} [@container_accounts_(min-width:600px)]:grid-cols-2`;

/**
 * Duration in milliseconds for known rolling/periodic quota windows.
 * Unknown window kinds return `null` so pace markers are omitted rather than guessed.
 */
export function windowDurationMs(kind: string): number | null {
  const lower = kind.toLowerCase();
  if (lower === "session" || lower.includes("5h")) return 5 * 3_600_000;
  if (lower.includes("week") || lower.includes("7d")) return 7 * 86_400_000;
  return null;
}

/**
 * Expected remaining percentage (0..100) assuming linear consumption across the window.
 * Returns `null` when duration is unknown, reset timestamp is missing/expired, or reset is
 * implausibly far beyond the nominal window duration.
 */
export function windowPaceRemaining(
  kind: string,
  resetsAtIso: string | null | undefined,
  nowMs: number,
): number | null {
  const duration = windowDurationMs(kind);
  if (duration == null || !resetsAtIso) return null;
  const resetMs = Date.parse(resetsAtIso);
  if (!Number.isFinite(resetMs) || resetMs <= nowMs) return null;
  const pct = ((resetMs - nowMs) / duration) * 100;
  if (pct > 105) return null;
  return Math.max(0, Math.min(100, Number(pct.toFixed(1))));
}

export function isBurnFasterThanPace(
  remainingPercent: number,
  paceRemaining: number | null,
  threshold = 10,
): boolean {
  return paceRemaining != null && remainingPercent < paceRemaining - threshold;
}

/** Urgency sort rank for unavailable/unconfigured quota diagnostics (lower = more urgent). */
export function unavailableUrgencyRank(code: UnavailableReason): number {
  switch (code) {
    case "credentials_expired":
    case "credentials_corrupted":
    case "unauthorized":
    case "http_401":
    case "http_403":
      return 0;
    case "timeout":
    case "fetch_failed":
    case "http_429":
    case "credentials_read_failed":
    case "refresh_request_failed":
    case "refresh_http_error":
    case "refresh_persist_failed":
    case "rollout_read_failed":
    case "agy_cli_unavailable":
    case "hub_quota_unavailable":
    case "empty":
      return 1;
    case "hub_not_running":
    case "not_signed_in":
    case "no_auth":
    case "cli_not_installed":
    case "oauth_disabled_no_rollout":
    case "no_rollout":
    case "rollout_empty":
      return 2;
    case "unconfigured":
    case "no_credentials":
    default:
      return 3;
  }
}

/**
 * Unit-based account grid capacity by `accounts` container width (strictly disjoint tiers):
 * - `< 600px`: 2 units (single column)
 * - `600px <= width < 1180px`: 4 units (2 standard cards OR 1 four-window card)
 * - `1180px <= width < 1760px`: 6 units (3 standard cards OR 1 four-window + 1 standard)
 * - `>= 1760px`: 8 units (4 standard cards OR 2 four-window cards)
 */
export function quotaGridUnitsForWidth(width: number): 2 | 4 | 6 | 8 {
  if (!Number.isFinite(width) || width < 600) return 2;
  if (width < 1180) return 4;
  if (width < 1760) return 6;
  return 8;
}

export interface PlannedQuotaGrid<T> {
  items: { card: T; span: 2 | 4 }[];
  fillerSpan: number;
}

/**
 * Pure greedy row-packing planner for unit-based quota cards (2 units = standard 1-2 window card,
 * 4 units = Antigravity 4-window grouped card). Packs rows cleanly without ragged empty holes
 * and returns trailing `fillerSpan` (>= 2) when a sibling `.tp-well` filler tile can balance the last row.
 */
export function planQuotaGrid<T>(
  cards: readonly T[],
  unitsPerRow: 2 | 4 | 6 | 8,
  getUnits: (card: T) => 2 | 4,
): PlannedQuotaGrid<T> {
  if (cards.length === 0) return { items: [], fillerSpan: 0 };
  if (unitsPerRow <= 2) {
    return {
      items: cards.map((card) => ({ card, span: 2 })),
      fillerSpan: 0,
    };
  }

  const remaining = cards.map((card) => ({
    card,
    span: Math.min(unitsPerRow, getUnits(card)) as 2 | 4,
  }));
  const items: { card: T; span: 2 | 4 }[] = [];
  let usedInRow = 0;

  while (remaining.length > 0) {
    const space = unitsPerRow - usedInRow;
    const fitIdx = remaining.findIndex((entry) => entry.span <= space);
    if (fitIdx === -1) {
      // Start a fresh row when the next cards need more space than remains.
      usedInRow = 0;
      continue;
    }
    const [picked] = remaining.splice(fitIdx, 1);
    items.push(picked!);
    usedInRow += picked!.span;
    if (usedInRow >= unitsPerRow) {
      usedInRow = 0;
    }
  }

  const singleRowTotal = items.reduce((sum, item) => sum + item.span, 0);
  const trailingSpace = usedInRow > 0 && usedInRow < unitsPerRow ? unitsPerRow - usedInRow : 0;
  // Don't append a filler tile when there's only 1 card total (capped at max-w-[760px]).
  const fillerSpan = items.length > 1 && singleRowTotal > unitsPerRow - 2 ? trailingSpace : 0;
  return { items, fillerSpan };
}

/**
 * Account grid sized solely by its own `accounts` container width, keeping 2/3/4 cards
 * in comfortable 2-column rhythm across 600px..1560px instead of squashing 3 cards into 1x3.
 */
export function quotaCardGridClass(count: number): string {
  if (count <= 1) return `${ACCOUNT_GRID} max-w-[760px]`;
  if (count === 2 || count === 3) return TWO_COLUMN_ACCOUNTS;
  if (count === 4) {
    return `${ACCOUNT_GRID} [@container_accounts_(600px_<=_width_<_1632px)]:grid-cols-2 [@container_accounts_(min-width:1632px)]:grid-cols-4`;
  }
  return `${ACCOUNT_GRID} [@container_accounts_(600px_<=_width_<_1560px)]:grid-cols-2 [@container_accounts_(min-width:1560px)]:grid-cols-3`;
}

/**
 * Semantic layout helper for 3-card grids containing exactly one grouped 4-window card
 * (e.g. Antigravity Gemini + Claude): renders the 2 standard cards in row 1 (2-col) and
 * gives the 4-window matrix full row width below so all 4 windows breathe side-by-side.
 */
export function splitGroupedOverflowRow<T>(
  entries: readonly T[],
  isGrouped: (entry: T) => boolean,
): { gridEntries: T[]; fullWidthEntry: T | null } {
  if (entries.length === 3) {
    const groupedIndices: number[] = [];
    entries.forEach((entry, idx) => {
      if (isGrouped(entry)) groupedIndices.push(idx);
    });
    if (groupedIndices.length === 1) {
      const idx = groupedIndices[0]!;
      return {
        gridEntries: entries.filter((_, i) => i !== idx),
        fullWidthEntry: entries[idx] ?? null,
      };
    }
  }
  return { gridEntries: [...entries], fullWidthEntry: null };
}

/** Decoupled layout: independent account grid on the left + fixed-width static timeline sidebar on the right. */
export function quotaPrimaryLayout(count: number, hasResets: boolean): {
  layoutClass: string;
  cardsClass: string;
  timelineClass: string;
} {
  const cardsClass = quotaCardGridClass(count);
  if (count === 0 || !hasResets) {
    return {
      layoutClass: ACCOUNT_GRID,
      cardsClass,
      timelineClass: "",
    };
  }
  return {
    layoutClass: `${ACCOUNT_GRID} [@container_quota_(min-width:920px)]:grid-cols-[minmax(0,1fr)_clamp(300px,28%,340px)]`,
    cardsClass,
    timelineClass: "self-start",
  };
}
