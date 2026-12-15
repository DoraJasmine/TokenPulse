import { useMemo } from "react";
import type { QuotaConsumptionItem } from "../lib/quota";
import { PlanTierBadge } from "../components/PlanTierBadge";
import { ProviderMark } from "../components/ProviderMark";
import { IconChevronDown } from "../components/Icons";

const formatWindow = (tool: string, win: string) => {
  const lower = win.toLowerCase();
  if (tool === "antigravity") {
    if (lower === "session" || lower === "5h") return "Gemini · 5小时";
    if (lower === "weekly" || lower === "7d") return "Gemini · 每周";
    if (lower === "bucket:3p-5h") return "Claude · 5小时";
    if (lower === "bucket:3p-weekly") return "Claude · 每周";
  }
  if (lower === "session" || lower === "5h") return "5 小时";
  if (lower === "weekly" || lower === "7d") return "每周";
  return win.replace(/^bucket:/i, "");
};

function ConsumptionWindow({ item }: { item: QuotaConsumptionItem }) {
  const pct = item.deltaPercent;
  const metaTags: string[] = [];
  if (item.status === "no_samples") {
    metaTags.push("未运行 / 无采样");
  } else {
    if (item.crossedReset && item.resetCount > 0) {
      metaTags.push(`跨重置 ×${item.resetCount}`);
    }
    if (item.sampleCoverage === "partial") {
      metaTags.push("含离线空白");
    }
    if (item.sampleCount > 0) {
      metaTags.push(`${item.sampleCount} 次采样`);
    }
  }
  const rowTitle =
    item.status === "no_samples"
      ? "所选区间内软件未运行或未采集到额度采样点"
      : item.status === "insufficient"
        ? "所选区间内仅有 1 次采样，暂无法计算消耗差值"
        : item.sampleCoverage === "partial"
          ? "所选区间内存在软件未运行空白或跨窗口重置，当前数值为已观测到的消耗下限"
          : "所选区间内全程连续采样观测";
  return (
    <div title={rowTitle} className="min-w-0">
      <div className="flex items-baseline justify-between gap-2 text-xs">
        <span>{formatWindow(item.tool, item.window)}</span>
        <span className="num font-semibold">
          {pct != null
            ? `${pct > 100 || item.crossedReset ? "累计 " : ""}${pct.toFixed(1)}%`
            : item.status === "no_samples" ? "无采样" : "采样不足"}
        </span>
      </div>
      <div className="num mt-1 text-[11px] text-muted-foreground">
        {metaTags.join(" · ") || "实时观测"}
      </div>
    </div>
  );
}

export function InsightsQuotaSummary({
  quotaConsumption,
  onOpenQuota,
}: {
  quotaConsumption: QuotaConsumptionItem[];
  onOpenQuota?: () => void;
}) {
  const { displayGroups, hiddenIdleTools } = useMemo(() => {
    const windowOrder = (win: string) => {
      const lower = win.toLowerCase();
      if (lower === "session" || lower === "5h") return 0;
      if (lower === "weekly" || lower === "7d") return 1;
      if (lower === "bucket:3p-5h") return 2;
      if (lower === "bucket:3p-weekly") return 3;
      return 4;
    };
    const isPrimaryWindow = (win: string) => {
      const lower = win.toLowerCase();
      return lower === "session" || lower === "5h" || lower === "weekly" || lower === "7d";
    };

    const groupMap = new Map<
      string,
      {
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
    >();
    for (const item of quotaConsumption) {
      const gKey = `${item.tool}::${item.accountKey}`;
      let grp = groupMap.get(gKey);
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
        groupMap.set(gKey, grp);
      }
      if (!grp.planType && item.planType) {
        grp.planType = item.planType;
      }
      for (const dev of item.devices ?? []) {
        if (dev && !grp.devices.includes(dev)) {
          if (dev === "本机") grp.devices.unshift(dev);
          else grp.devices.push(dev);
        }
      }
      grp.windows.push(item);
      const d = item.deltaPercent ?? -1;
      if (d > grp.maxDelta) grp.maxDelta = d;
      if ((item.deltaPercent ?? 0) > 0.05) grp.hasActivity = true;
    }

    const allGroups = [...groupMap.values()]
      .map((grp) => {
        const sortedWins = [...grp.windows].sort(
          (a, b) => windowOrder(a.window) - windowOrder(b.window),
        );
        // Always display 5h & weekly together; include extra 3p buckets if they have consumption
        const visibleWins = sortedWins.filter(
          (w) => isPrimaryWindow(w.window) || (w.deltaPercent ?? 0) > 0.05,
        );
        return {
          ...grp,
          windows: visibleWins.length > 0 ? visibleWins : sortedWins,
        };
      })
      .sort(
        (a, b) =>
          Number(b.hasActivity) - Number(a.hasActivity) ||
          b.maxDelta - a.maxDelta ||
          a.label.localeCompare(b.label),
      );

    const activeGroups = allGroups.filter((g) => g.hasActivity);
    const displayGroups = activeGroups.length > 0 ? activeGroups : allGroups;
    const hiddenIdleTools =
      activeGroups.length > 0 ? allGroups.length - activeGroups.length : 0;

    return { displayGroups, hiddenIdleTools };
  }, [quotaConsumption]);

  if (!displayGroups.length) return null;
  return (
    <details className="group tp-well px-4">
      <summary className="flex cursor-pointer list-none items-center justify-between gap-2 py-3 [&::-webkit-details-marker]:hidden">
        <span className="t-label">本区间官方额度消耗</span>
        <span className="t-caption num ml-auto">
          {displayGroups.length} 个账号{hiddenIdleTools > 0 ? ` · 已折叠 ${hiddenIdleTools} 个无消耗账号` : ""}
        </span>
        <IconChevronDown className="text-muted-foreground transition-transform group-open:rotate-180" />
      </summary>
      <div className="divide-y divide-border/60">
        {displayGroups.map((grp) => (
          <div
            key={grp.key}
            className="grid min-w-0 gap-4 py-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]"
          >
            <div className="min-w-0 space-y-1">
              <div className="flex items-center justify-between gap-2">
                <span className="flex min-w-0 items-center gap-1.5">
                  <ProviderMark tool={grp.tool} label={grp.label} size={15} />
                  <span className="truncate text-xs font-semibold text-foreground">
                    {grp.label}
                  </span>
                  <PlanTierBadge tool={grp.tool} planType={grp.planType} />
                </span>
                {grp.devices.length > 1 ? (
                  <span
                    title={`已识别为同一官方账号，共享于：${grp.devices.join("、")}`}
                    className="max-w-[50%] truncate text-[11px] text-muted-foreground"
                  >
                    同账号 · {grp.devices.join(" / ")}
                  </span>
                ) : grp.devices.length === 1 ? (
                  <span className="max-w-[50%] truncate text-[11px] text-muted-foreground">
                    {grp.devices[0]}
                  </span>
                ) : (
                  <span className="shrink-0 text-[10px] text-muted-foreground">
                    {grp.windows.length} 个窗口
                  </span>
                )}
              </div>
              <p
                className="truncate font-mono text-[11px] text-muted-foreground"
                title={grp.accountKey}
              >
                {grp.accountKey}
              </p>
            </div>

            <div className="grid grid-cols-[repeat(auto-fit,minmax(min(180px,100%),1fr))] gap-x-6 gap-y-2">
              {grp.windows.map((item) => <ConsumptionWindow key={item.window} item={item} />)}
            </div>
          </div>
        ))}
      </div>
      {onOpenQuota ? (
        <button
          type="button"
          onClick={onOpenQuota}
          className="mb-3 h-6 text-xs text-primary hover:underline"
        >
          查看完整额度趋势与测算 →
        </button>
      ) : null}
    </details>
  );
}
