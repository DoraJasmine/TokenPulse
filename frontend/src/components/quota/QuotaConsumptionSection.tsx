import { useMemo, useState } from "react";
import type { QuotaConsumptionItem } from "../../lib/quota";
import {
  formatConsumptionWindowLabel,
  formatShortDeviceSummary,
  groupQuotaConsumption,
  windowScaleFamily,
} from "../../lib/quotaPresentation";
import { HoverCard } from "../HoverCard";
import { PlanTierBadge } from "../PlanTierBadge";
import { ProviderMark } from "../ProviderMark";
import { QuotaConsumptionBar } from "./QuotaLinearMeter";

interface QuotaConsumptionSectionProps {
  items: QuotaConsumptionItem[];
  hiddenQuotaCards?: string[];
  onOpenQuota?: () => void;
}

function WindowMetaTags({ item }: { item: QuotaConsumptionItem }) {
  const tags: string[] = [];
  if (item.status === "no_samples") {
    tags.push("未运行 / 无采样");
  } else if (item.status === "insufficient") {
    tags.push("采样不足（仅 1 个采样点）");
  } else {
    if (item.crossedReset && item.resetCount > 0) {
      tags.push(`跨重置 ×${item.resetCount}`);
    }
    if (item.hasOfflineGap) {
      tags.push("含离线空白");
    }
    const inRange = item.inRangeSampleCount ?? item.sampleCount;
    if (inRange > 0) {
      tags.push(`${inRange} 次采样`);
    }
  }
  return (
    <span className="num text-[11px] text-muted-foreground">
      {tags.join(" · ") || "连续采样"}
    </span>
  );
}

/**
 * Detailed inline quota consumption block rendered at the bottom of Insights' `用量概况` well.
 * Separated by a hairline divider (no nested `.tp-well`), expanded by default.
 */
export function QuotaConsumptionSection({
  items,
  hiddenQuotaCards = [],
  onOpenQuota,
}: QuotaConsumptionSectionProps) {
  const [showIdle, setShowIdle] = useState(false);
  const { groups, activeGroups, idleCount, scaleByFamily } = useMemo(
    () => groupQuotaConsumption(items, hiddenQuotaCards),
    [items, hiddenQuotaCards],
  );

  if (groups.length === 0) return null;

  const visibleGroups =
    showIdle || activeGroups.length === 0 ? groups : activeGroups;

  return (
    <div className="mt-4 border-t border-border/60 pt-3.5" aria-label="本区间官方额度消耗">
      <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-baseline gap-2">
          <h3 className="t-label">本区间官方额度消耗</h3>
          <span className="t-caption num">
            {activeGroups.length > 0
              ? `${activeGroups.length} 个活跃账号`
              : `${groups.length} 个账号（本区间暂无消耗）`}
          </span>
        </div>
        <div className="flex items-center gap-3">
          {idleCount > 0 ? (
            <button
              type="button"
              onClick={() => setShowIdle((prev) => !prev)}
              className="text-[11px] text-muted-foreground transition-colors hover:text-foreground"
            >
              {showIdle ? "隐藏无消耗账号" : `显示其余 ${idleCount} 个无消耗账号`}
            </button>
          ) : null}
          {onOpenQuota ? (
            <button
              type="button"
              onClick={onOpenQuota}
              className="text-xs font-medium text-primary transition-opacity hover:opacity-80"
            >
              查看完整额度 →
            </button>
          ) : null}
        </div>
      </div>

      <div className="divide-y divide-border/50">
        {visibleGroups.map((grp) => {
          const deviceSummary = formatShortDeviceSummary(grp.devices);
          return (
            <div
              key={grp.key}
              className="grid min-w-0 gap-x-6 gap-y-2.5 py-2.5 sm:grid-cols-[minmax(0,220px)_minmax(0,1fr)]"
            >
              <HoverCard
                className="min-w-0 self-start"
                widthClassName="w-[280px] max-w-[90vw]"
                content={
                  <div className="space-y-1.5 text-[11px]">
                    <div className="font-semibold text-foreground">{grp.label}</div>
                    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 num">
                      <dt className="text-muted-foreground">账号 ID</dt>
                      <dd className="break-all text-right font-mono text-[10px] text-foreground">
                        {grp.accountKey}
                      </dd>
                      {grp.planType ? (
                        <>
                          <dt className="text-muted-foreground">会员等级</dt>
                          <dd className="text-right text-foreground">{grp.planType}</dd>
                        </>
                      ) : null}
                      {deviceSummary ? (
                        <>
                          <dt className="text-muted-foreground">设备来源</dt>
                          <dd className="text-right text-foreground">{deviceSummary}</dd>
                        </>
                      ) : null}
                    </dl>
                  </div>
                }
                trigger={
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <ProviderMark tool={grp.tool} label={grp.label} size={15} />
                      <span className="truncate text-xs font-semibold text-foreground">
                        {grp.label}
                      </span>
                      <PlanTierBadge tool={grp.tool} planType={grp.planType} />
                    </div>
                    {deviceSummary ? (
                      <div className="truncate pl-[21px] text-[11px] text-muted-foreground">
                        {grp.devices.length > 1 ? `同账号 · ${deviceSummary}` : deviceSummary}
                      </div>
                    ) : null}
                  </div>
                }
              />

              <div className="grid min-w-0 gap-x-6 gap-y-2 sm:grid-cols-2">
                {grp.windows.map((item) => {
                  const winLabel = formatConsumptionWindowLabel(item.tool, item.window);
                  const scaleMax = scaleByFamily[windowScaleFamily(item.window)];
                  const pct = item.deltaPercent;
                  return (
                    <div key={item.window} className="min-w-0 space-y-1">
                      <div className="flex items-baseline justify-between gap-2 text-xs">
                        <span className="truncate text-foreground/90">{winLabel}</span>
                        <span className="num shrink-0 font-semibold text-foreground">
                          {pct != null
                            ? `${pct > 100 || item.crossedReset ? "累计 " : ""}${pct.toFixed(1)}%`
                            : item.status === "no_samples"
                              ? "无采样"
                              : "采样不足"}
                        </span>
                      </div>
                      <QuotaConsumptionBar
                        deltaPercent={pct}
                        scaleMax={scaleMax}
                        crossedReset={item.crossedReset}
                        ariaLabel={`${grp.label} ${winLabel} 消耗`}
                      />
                      <div className="flex items-center justify-between gap-2">
                        <WindowMetaTags item={item} />
                        {scaleMax > 100 && pct != null ? (
                          <span className="num text-[10px] text-muted-foreground/80">
                            量程 {scaleMax}%
                          </span>
                        ) : null}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
