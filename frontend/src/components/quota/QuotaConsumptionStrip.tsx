import { useMemo } from "react";
import { fmtInt, fmtPct } from "../../lib/format";
import type { QuotaConsumptionItem } from "../../lib/quota";
import {
  type ConsumptionAccountGroup,
  formatConsumptionWindowLabel,
  formatShortDeviceSummary,
  groupQuotaConsumption,
  windowScaleFamily,
} from "../../lib/quotaPresentation";
import { Button } from "../Button";
import { HoverCard } from "../HoverCard";
import { PlanTierBadge } from "../PlanTierBadge";
import { ProviderMark } from "../ProviderMark";
import { QuotaConsumptionBar } from "./QuotaLinearMeter";

interface QuotaConsumptionStripProps {
  items: QuotaConsumptionItem[];
  hiddenQuotaCards?: string[];
  onOpenQuota?: () => void;
}

export function QuotaConsumptionStrip({
  items,
  hiddenQuotaCards,
  onOpenQuota,
}: QuotaConsumptionStripProps) {
  const { activeGroups, idleCount, scaleByFamily } = useMemo(
    () => groupQuotaConsumption(items, hiddenQuotaCards),
    [items, hiddenQuotaCards],
  );

  if (activeGroups.length === 0) return null;

  return (
    <section className="space-y-3" aria-label="官方额度消耗">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-baseline gap-2">
          <h2 className="text-sm font-semibold text-foreground">官方额度消耗</h2>
          <span className="t-caption num">
            {fmtInt(activeGroups.length)} 个活跃账号 · {fmtInt(idleCount)} 个无消耗
          </span>
        </div>
        {onOpenQuota ? (
          <Button size="sm" onClick={onOpenQuota} className="font-medium text-primary">
            查看额度详情 →
          </Button>
        ) : null}
      </div>
      <QuotaConsumptionGrid groups={activeGroups} scaleByFamily={scaleByFamily} />
    </section>
  );
}

interface QuotaConsumptionGridProps {
  groups: ConsumptionAccountGroup[];
  scaleByFamily: ReturnType<typeof groupQuotaConsumption>["scaleByFamily"];
  detailed?: boolean;
}

// Both pages name their inline-size container "usage". Keep ranges disjoint so
// Tailwind's ordering of arbitrary variants cannot override wider layouts.
function gridColumns(count: number, detailed: boolean) {
  if (count === 1) return "max-w-xl";
  if (count === 2) return "[@container_usage_(min-width:560px)]:grid-cols-2";
  if (count === 4) {
    return "[@container_usage_(560px_<=_width_<_1040px)]:grid-cols-2 [@container_usage_(min-width:1040px)]:grid-cols-4";
  }
  if (detailed && count >= 7 && count % 4 !== 1) {
    return "[@container_usage_(560px_<=_width_<_860px)]:grid-cols-2 [@container_usage_(860px_<=_width_<_1040px)]:grid-cols-3 [@container_usage_(min-width:1040px)]:grid-cols-4";
  }
  return "[@container_usage_(560px_<=_width_<_860px)]:grid-cols-2 [@container_usage_(min-width:860px)]:grid-cols-3";
}

function consumptionValue(item: QuotaConsumptionItem) {
  const pct = item.deltaPercent;
  if (pct == null) return item.status === "no_samples" ? "无采样" : "采样不足";
  // fmtPct caps ratios at 100%, but consumption can span multiple resets.
  const value = pct > 100 ? `${pct.toFixed(1)}%` : fmtPct(pct / 100);
  return pct > 100 || item.crossedReset ? `累计 ${value}` : value;
}

function windowStatus(item: QuotaConsumptionItem) {
  const tags: string[] = [];
  if (item.crossedReset) {
    tags.push(item.resetCount > 0 ? `跨重置 ×${fmtInt(item.resetCount)}` : "跨重置");
  }
  if (item.hasOfflineGap) tags.push("含离线空白");
  if (item.status === "insufficient" && item.deltaPercent != null) tags.push("采样不足");
  return tags.join(" · ");
}

export function QuotaConsumptionGrid({
  groups,
  scaleByFamily,
  detailed = false,
}: QuotaConsumptionGridProps) {
  return (
    <div className={`grid grid-cols-1 gap-4 ${gridColumns(groups.length, detailed)}`}>
      {groups.map((group) => {
        const devices = formatShortDeviceSummary(group.devices);
        const windows = group.windows.map((item) => ({
          item,
          label: formatConsumptionWindowLabel(item.tool, item.window),
          value: consumptionValue(item),
          status: windowStatus(item),
          scaleMax: scaleByFamily[windowScaleFamily(item.window)],
        }));

        return (
          <HoverCard
            key={group.key}
            className="tp-well min-w-0 p-3.5"
            content={
              <div className="space-y-2 text-[11px]">
                <div className="flex items-center gap-1.5 font-semibold">
                  <ProviderMark tool={group.tool} label={group.label} size={15} />
                  {group.label}
                  <PlanTierBadge tool={group.tool} planType={group.planType} />
                </div>
                <dl className="num grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
                  <dt className="text-muted-foreground">账号</dt>
                  <dd className="break-all text-right font-mono">{group.accountKey}</dd>
                  {devices ? (
                    <>
                      <dt className="text-muted-foreground">设备</dt>
                      <dd className="break-all text-right">{devices}</dd>
                    </>
                  ) : null}
                  {windows.map(({ item, label, value, status, scaleMax }) => (
                    <div key={item.window} className="contents">
                      <dt className="text-muted-foreground">{label}</dt>
                      <dd className="text-right">
                        {value}
                        <span className="text-muted-foreground">
                          {" · "}{fmtInt(item.inRangeSampleCount ?? item.sampleCount)} 次采样
                          {status && ` · ${status}`}
                          {scaleMax > 100 && ` · 量程 ${fmtInt(scaleMax)}%`}
                        </span>
                      </dd>
                    </div>
                  ))}
                </dl>
              </div>
            }
            trigger={
              <div className="space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <ProviderMark tool={group.tool} label={group.label} size={15} />
                    <span className="truncate text-xs font-semibold text-foreground">
                      {group.label}
                    </span>
                    <PlanTierBadge tool={group.tool} planType={group.planType} />
                  </div>
                  {devices ? (
                    <span className="max-w-[40%] truncate text-[11px] text-muted-foreground">
                      {devices}
                    </span>
                  ) : null}
                </div>
                {windows.map(({ item, label, value, status, scaleMax }) => (
                  <div key={item.window} className="space-y-1">
                    <div className="num flex items-baseline justify-between gap-2 text-xs">
                      <div className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 text-muted-foreground">
                        <span className="truncate">{label}</span>
                        {detailed && status ? <span className="text-[10px]">{status}</span> : null}
                      </div>
                      <span className="shrink-0 font-bold text-foreground">{value}</span>
                    </div>
                    <QuotaConsumptionBar
                      deltaPercent={item.deltaPercent}
                      scaleMax={scaleMax}
                      crossedReset={item.crossedReset}
                      ariaLabel={`${group.label} ${label} 消耗`}
                    />
                  </div>
                ))}
              </div>
            }
          />
        );
      })}
    </div>
  );
}
