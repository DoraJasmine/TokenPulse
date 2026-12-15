import type { ProviderQuota, QuotaConsumptionItem, QuotaWindow } from "./quota.ts";

function clampPercent(value: number): number {
  return Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : 0;
}

function isAccountHidden(hidden: readonly string[], tool: string, accountKey: string): boolean {
  if (hidden.length === 0) return false;
  if (hidden.includes(tool) || hidden.includes(accountKey) || hidden.includes(`${tool}:${accountKey}`)) {
    return true;
  }
  return accountKey.endsWith(":default") && hidden.includes(`${tool}:default`);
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
  maxDelta: number;
  hasActivity: boolean;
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
    return { expired: true, label: "已过重置时间" };
  }
  if (provider.reason === "stale") {
    return { expired: false, label: "缓存" };
  }
  return { expired: false, label: "有效" };
}

export function isPrimaryQuotaWindow(kind: string): boolean {
  const lower = kind.toLowerCase();
  return lower === "session" || lower === "5h" || lower === "weekly" || lower === "7d";
}

export function quotaWindowSortRank(kind: string): number {
  const lower = kind.toLowerCase();
  if (lower === "session" || lower === "5h") return 0;
  if (lower === "weekly" || lower === "7d") return 1;
  if (lower === "bucket:3p-5h" || lower === "bucket:3p_5h") return 2;
  if (lower === "bucket:3p-weekly" || lower === "bucket:3p_weekly") return 3;
  return 4;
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

/**
 * Partition provider windows into always-visible primary windows and collapsible zero-usage
 * secondary model windows (e.g. 0% Claude buckets) so 2-window and 4-window cards stay balanced.
 */
export function partitionProviderWindows(windows: readonly QuotaWindow[]): {
  primary: QuotaWindow[];
  secondary: QuotaWindow[];
} {
  const sorted = [...windows].sort(
    (a, b) => quotaWindowSortRank(a.kind) - quotaWindowSortRank(b.kind),
  );
  const primary: QuotaWindow[] = [];
  const secondary: QuotaWindow[] = [];
  for (const w of sorted) {
    if (isPrimaryQuotaWindow(w.kind) || clampPercent(w.usedPercent) > 0.05) {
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
 * the next 100% step (e.g. 228.3% -> 300%) so multi-reset bars remain proportionally comparable.
 */
export function computeConsumptionScaleMax(deltas: readonly (number | null | undefined)[]): number {
  let max = 0;
  for (const d of deltas) {
    if (typeof d === "number" && Number.isFinite(d) && d > max) {
      max = d;
    }
  }
  if (max <= 100) return 100;
  return Math.ceil(max / 100) * 100;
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
    if (isAccountHidden(hiddenQuotaCards, item.tool, item.accountKey)) {
      continue;
    }
    const gKey = `${item.tool}::${item.accountKey}`;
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
        maxDelta: -1,
        hasActivity: false,
      };
      map.set(gKey, grp);
    }
    if (!grp.planType && item.planType) {
      grp.planType = item.planType;
    }
    grp.devices = normalizeDeviceLabels([...grp.devices, ...(item.devices ?? [])]);
    grp.windows.push(item);
    const d = item.deltaPercent ?? -1;
    if (d > grp.maxDelta) grp.maxDelta = d;
    if ((item.deltaPercent ?? 0) > 0.05) grp.hasActivity = true;
  }

  const groups = [...map.values()]
    .map((grp) => {
      const sorted = [...grp.windows].sort(
        (a, b) => quotaWindowSortRank(a.window) - quotaWindowSortRank(b.window),
      );
      const visible = sorted.filter(
        (w) => isPrimaryQuotaWindow(w.window) || (w.deltaPercent ?? 0) > 0.05,
      );
      return {
        ...grp,
        windows: visible.length > 0 ? visible : sorted,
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

const ACCOUNT_GRID = "grid min-w-0 grid-cols-1 gap-4";
const TWO_COLUMN_GRID = `${ACCOUNT_GRID} [@container_quota_(min-width:620px)]:grid-cols-2`;

/** Without a timeline, allow a third column unless it would leave the fourth card alone. */
export function quotaCardGridClass(count: number): string {
  if (count <= 1) return `${ACCOUNT_GRID} max-w-2xl`;
  if (count === 2 || count === 4) return TWO_COLUMN_GRID;
  return `${TWO_COLUMN_GRID} [@container_quota_(min-width:960px)]:grid-cols-3`;
}

export function quotaPrimaryLayout(count: number, hasResets: boolean) {
  if (!hasResets || count === 0) {
    return { layoutClass: "", cardsClass: quotaCardGridClass(count) };
  }
  const columns = count === 1
    ? "[@container_quota_(min-width:960px)]:grid-cols-[minmax(0,1fr)_316px] [@container_quota_(min-width:960px)]:max-w-4xl"
    : "[@container_quota_(min-width:1040px)]:grid-cols-[minmax(0,1fr)_316px]";
  return {
    layoutClass: `grid grid-cols-1 items-stretch gap-4 ${columns}`,
    cardsClass: count === 1 ? ACCOUNT_GRID : TWO_COLUMN_GRID,
  };
}
