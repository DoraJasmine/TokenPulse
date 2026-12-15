import { useMemo } from "react";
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

interface QuotaConsumptionStripProps {
  items: QuotaConsumptionItem[];
  hiddenQuotaCards?: string[];
  onOpenQuota?: () => void;
}

/** Compact non-ring linear quota consumption strip displayed on the Overview page. */
export function QuotaConsumptionStrip({
  items,
  hiddenQuotaCards = [],
  onOpenQuota,
}: QuotaConsumptionStripProps) {
  const { activeGroups, idleCount, scaleByFamily } = useMemo(
    () => groupQuotaConsumption(items, hiddenQuotaCards),
    [items, hiddenQuotaCards],
  );

  if (activeGroups.length === 0) return null;

  return (
    <section className="tp-well p-4" aria-label="官方额度消耗">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-baseline gap-2">
          <h2 className="t-label">官方额度消耗</h2>
          <span className="t-caption num">
            {activeGroups.length} 个活跃账号
            {idleCount > 0 ? ` · ${idleCount} 个无消耗` : ""}
          </span>
        </div>
        {onOpenQuota ? (
          <button
            type="button"
            onClick={onOpenQuota}
            className="text-xs font-medium text-primary transition-opacity hover:opacity-80"
          >
            查看额度详情 →
          </button>
        ) : null}
      </div>

      <div className="grid grid-cols-1 gap-x-6 gap-y-3 md:grid-cols-2 xl:grid-cols-3">
        {activeGroups.map((grp) => {
          const deviceSummary = formatShortDeviceSummary(grp.devices);
          const hoverContent = (
            <div className="space-y-1.5 text-[11px]">
              <div className="flex items-center justify-between gap-2 border-b border-border/60 pb-1">
                <span className="inline-flex items-center gap-1.5 font-semibold text-foreground">
                  <ProviderMark tool={grp.tool} label={grp.label} size={13} />
                  <span>{grp.label}</span>
                </span>
                <PlanTierBadge tool={grp.tool} planType={grp.planType} />
              </div>
              <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 num">
                <dt className="text-muted-foreground">账号</dt>
                <dd className="truncate text-right font-mono text-foreground">{grp.accountKey}</dd>
                {deviceSummary ? (
                  <>
                    <dt className="text-muted-foreground">设备</dt>
                    <dd className="truncate text-right text-foreground">{deviceSummary}</dd>
                  </>
                ) : null}
                {grp.windows.map((w) => {
                  const inRange = w.inRangeSampleCount ?? w.sampleCount;
                  const tags: string[] = [];
                  if (w.crossedReset && w.resetCount > 0) tags.push(`跨重置 ×${w.resetCount}`);
                  if (w.hasOfflineGap) tags.push("含离线空白");
                  tags.push(`${inRange} 次采样`);
                  return (
                    <div key={w.window} className="contents">
                      <dt className="text-muted-foreground">
                        {formatConsumptionWindowLabel(w.tool, w.window)}
                      </dt>
                      <dd className="text-right text-foreground">
                        {w.deltaPercent != null ? `${w.deltaPercent.toFixed(1)}%` : "—"} ·{" "}
                        <span className="text-muted-foreground">{tags.join(" · ")}</span>
                      </dd>
                    </div>
                  );
                })}
              </dl>
            </div>
          );

          return (
            <HoverCard
              key={grp.key}
              className="min-w-0"
              widthClassName="w-[300px] max-w-[92vw]"
              content={hoverContent}
              trigger={
                <div className="min-w-0 space-y-2 py-0.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex min-w-0 items-center gap-1.5">
                      <ProviderMark tool={grp.tool} label={grp.label} size={14} />
                      <span className="truncate text-xs font-semibold text-foreground">
                        {grp.label}
                      </span>
                      <PlanTierBadge tool={grp.tool} planType={grp.planType} />
                    </span>
                    {deviceSummary ? (
                      <span className="max-w-[44%] shrink-0 truncate text-[11px] text-muted-foreground">
                        {deviceSummary}
                      </span>
                    ) : null}
                  </div>
                  <div className="space-y-1.5">
                    {grp.windows.map((w) => {
                      const winLabel = formatConsumptionWindowLabel(w.tool, w.window);
                      const scaleMax = scaleByFamily[windowScaleFamily(w.window)];
                      const pct = w.deltaPercent;
                      return (
                        <div key={w.window} className="space-y-1">
                          <div className="flex items-baseline justify-between gap-2 text-[11px]">
                            <span className="truncate text-muted-foreground">{winLabel}</span>
                            <span className="num shrink-0 font-medium text-foreground">
                              {pct != null
                                ? `${pct > 100 || w.crossedReset ? "累计 " : ""}${pct.toFixed(1)}%`
                                : "—"}
                            </span>
                          </div>
                          <QuotaConsumptionBar
                            deltaPercent={pct}
                            scaleMax={scaleMax}
                            crossedReset={w.crossedReset}
                            ariaLabel={`${grp.label} ${winLabel} 消耗`}
                          />
                        </div>
                      );
                    })}
                  </div>
                </div>
              }
            />
          );
        })}
      </div>
    </section>
  );
}
