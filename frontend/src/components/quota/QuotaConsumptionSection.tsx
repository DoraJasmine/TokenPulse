import { memo, useMemo, useState } from "react";
import { fmtInt, fmtPct, fmtTokensCompact } from "../../lib/format";
import type { QuotaConsumptionItem } from "../../lib/quota";
import {
  type ConsumptionAccountGroup,
  formatCompactConsumptionWindowLabel,
  formatConsumptionWindowLabel,
  formatShortDeviceSummary,
  groupQuotaConsumption,
  windowScaleFamily,
} from "../../lib/quotaPresentation";
import { Button } from "../Button";
import { HoverCard } from "../HoverCard";
import { PlanTierBadge } from "../PlanTierBadge";
import { ProviderMark } from "../ProviderMark";
import { QuotaIdleTile } from "./QuotaIdleTile";
import { QuotaConsumptionBar } from "./QuotaLinearMeter";
import { DeviceChipList } from "./quotaShared";

interface QuotaConsumptionSectionProps {
  animate: boolean;
  updating: boolean;
  items: QuotaConsumptionItem[];
  filteredByTools?: boolean;
  hiddenQuotaCards?: string[];
  onOpenQuota?: () => void;
}

export const QuotaConsumptionSection = memo(function QuotaConsumptionSection({
  animate,
  updating,
  items,
  filteredByTools = false,
  hiddenQuotaCards,
  onOpenQuota,
}: QuotaConsumptionSectionProps) {
  const [showIdle, setShowIdle] = useState(false);
  const { groups, activeGroups, idleCount, scaleByFamily } = useMemo(
    () => groupQuotaConsumption(items, hiddenQuotaCards),
    [items, hiddenQuotaCards],
  );

  if (groups.length === 0) {
    if (!filteredByTools) return null;
    return (
      <section className="space-y-2" aria-label="本区间官方额度消耗">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-baseline gap-2">
            <h2 className="text-sm font-semibold text-foreground">本区间官方额度消耗</h2>
            {updating ? (
              <span role="status" className="t-caption">额度更新中…</span>
            ) : (
              <span className="t-caption">
                当前所选工具在此区间暂无可关联的官方额度账号
              </span>
            )}
          </div>
          {onOpenQuota ? (
            <Button size="sm" onClick={onOpenQuota} className="font-medium text-primary">
              查看完整额度 →
            </Button>
          ) : null}
        </div>
      </section>
    );
  }

  const idleGroups = groups.filter((g) => !g.hasActivity);
  const visibleGroups = showIdle || activeGroups.length === 0 ? groups : activeGroups;
  const showIdleTile =
    !showIdle && activeGroups.length > 0 && idleGroups.length > 0 && activeGroups.length % 4 !== 0;

  return (
    <section className="space-y-3" aria-label="本区间官方额度消耗">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-baseline gap-2">
          <h2 className="text-sm font-semibold text-foreground">本区间官方额度消耗</h2>
          {updating ? <span role="status" className="t-caption">额度更新中…</span> : null}
          <span className="t-caption num">
            {fmtInt(activeGroups.length)} 个活跃账号 · {fmtInt(groups.length - activeGroups.length)} 个无消耗
          </span>
          {filteredByTools ? (
            <span className="t-caption">已按所选工具关联筛选 · 展示账号总消耗</span>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          {idleCount > 0 && (showIdle || !showIdleTile) ? (
            <Button
              size="sm"
              aria-expanded={showIdle}
              onClick={() => setShowIdle((prev) => !prev)}
              className="num text-muted-foreground hover:text-foreground"
            >
              {showIdle ? "隐藏无消耗账号" : `显示其余 ${fmtInt(idleCount)} 个无消耗账号`}
            </Button>
          ) : null}
          {onOpenQuota ? (
            <Button size="sm" onClick={onOpenQuota} className="font-medium text-primary">
              查看完整额度 →
            </Button>
          ) : null}
        </div>
      </div>
      <QuotaConsumptionGrid
        animate={animate}
        groups={visibleGroups}
        filteredByTools={filteredByTools}
        scaleByFamily={scaleByFamily}
        idleTile={
          showIdleTile ? (
            <QuotaIdleTile
              idleGroups={idleGroups}
              actionLabel="展开显示 →"
              onAction={() => setShowIdle(true)}
            />
          ) : null
        }
      />
    </section>
  );
});

interface QuotaConsumptionGridProps {
  animate: boolean;
  groups: ConsumptionAccountGroup[];
  filteredByTools?: boolean;
  scaleByFamily: ReturnType<typeof groupQuotaConsumption>["scaleByFamily"];
  idleTile?: React.ReactNode;
}

function consumptionValue(item: QuotaConsumptionItem) {
  const pct = item.deltaPercent;
  if (pct == null || !Number.isFinite(pct)) {
    return {
      text: item.status === "no_samples" ? "无采样" : "采样不足",
      missing: true,
    };
  }
  const text = pct > 100 ? `${pct.toFixed(1)}%` : fmtPct(pct / 100);
  return { text, missing: false };
}

function hoverWindowStatus(item: QuotaConsumptionItem): string {
  const tags: string[] = [];
  if (item.hasOfflineGap) tags.push("含离线空白");
  if (item.status === "insufficient" && item.deltaPercent != null) tags.push("采样不足");
  return tags.join(" · ");
}

function ConsumptionMeter({ delta, scaleMax, label, animate }: {
  delta: number | null;
  scaleMax: number;
  label: string;
  animate: boolean;
}) {
  if (delta == null || !Number.isFinite(delta)) {
    return <QuotaConsumptionBar deltaPercent={null} scaleMax={scaleMax} ariaLabel={label} />;
  }
  const max = Math.max(100, scaleMax);
  const value = Math.max(0, Math.min(delta, max));
  const fraction = value > 0 ? Math.max(0.02, value / max) : 0;
  const split = (100 / max) * 100;
  return (
    <div
      className="tp-well-sub relative h-1 rounded-full"
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={max}
      aria-valuenow={Math.round(value)}
    >
      <div className="absolute inset-0 overflow-hidden rounded-full">
        <div
          className="tp-bar-scale h-full bg-primary"
          style={{
            transform: `scaleX(${fraction})`,
            transition: animate ? undefined : "none",
          }}
        />
        {max > 100 ? (
          <div className="absolute inset-0" style={{ clipPath: `inset(0 0 0 ${split}%)` }}>
            <div
              className="tp-bar-scale h-full bg-warning"
              style={{
                transform: `scaleX(${fraction})`,
                transition: animate ? undefined : "none",
              }}
            />
          </div>
        ) : null}
      </div>
      {max > 100 ? (
        <span
          aria-hidden="true"
          title="100%"
          className="absolute -inset-y-0.5 w-px bg-foreground/45"
          style={{ left: `${split}%` }}
        />
      ) : null}
    </div>
  );
}

export function QuotaConsumptionGrid({
  animate,
  groups,
  filteredByTools = false,
  scaleByFamily,
  idleTile,
}: QuotaConsumptionGridProps) {
  return (
    <div className="grid grid-cols-1 items-start gap-4 [@container_usage_(520px_<=_width_<_1000px)]:grid-cols-2 [@container_usage_(min-width:1000px)]:grid-cols-4">
      {groups.map((group) => {
        const devices = formatShortDeviceSummary(group.devices);
        const hasMultipleBuckets = group.windows.some((w) =>
          w.window.toLowerCase().startsWith("bucket:"),
        );
        const windows = group.windows.map((item) => ({
          item,
          shortLabel: formatCompactConsumptionWindowLabel(
            item.tool,
            item.window,
            hasMultipleBuckets,
          ),
          fullLabel: formatConsumptionWindowLabel(item.tool, item.window),
          val: consumptionValue(item),
          status: hoverWindowStatus(item),
          scaleMax: scaleByFamily[windowScaleFamily(item.window)],
        }));
        const hoverWindows = [
          ...windows,
          ...group.secondaryWindows.map((item) => ({
            item,
            fullLabel: formatConsumptionWindowLabel(item.tool, item.window),
            val: consumptionValue(item),
            status: hoverWindowStatus(item),
            scaleMax: scaleByFamily[windowScaleFamily(item.window)],
          })),
        ];

        const hoverContent = (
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
              {hoverWindows.map(({ item, fullLabel, val, status, scaleMax }) => (
                <div key={item.window} className="contents">
                  <dt className="text-muted-foreground">{fullLabel}</dt>
                  <dd className="text-right">
                    {val.text}
                    <span className="text-muted-foreground">
                      {" · "}
                      {fmtInt(item.inRangeSampleCount ?? item.sampleCount)} 次采样
                      {status ? ` · ${status}` : ""}
                      {scaleMax > 100 ? ` · 量程 ${fmtInt(scaleMax)}%` : ""}
                    </span>
                  </dd>
                </div>
              ))}
            </dl>
            {group.contributingTools.length > 0 ? (
              <div className="space-y-1 border-t border-border/50 pt-2">
                <div className="text-[10.5px] font-medium text-muted-foreground">
                  本区间用量来源
                </div>
                <div className="space-y-1">
                  {group.contributingTools.map((entry) => (
                    <div
                      key={entry.tool}
                      className="flex items-center justify-between gap-3"
                    >
                      <span className="flex min-w-0 items-center gap-1.5">
                        <ProviderMark tool={entry.tool} label={entry.label} size={13} />
                        <span className="truncate text-foreground">{entry.label}</span>
                      </span>
                      <span className="num shrink-0 text-right text-muted-foreground">
                        <span className="font-medium text-foreground">
                          {fmtPct(entry.share)}
                        </span>
                        {" · "}
                        {fmtTokensCompact(entry.tokens)}
                      </span>
                    </div>
                  ))}
                </div>
                {filteredByTools ? (
                  <p className="pt-0.5 text-[10.5px] text-muted-foreground">
                    官方额度百分比为账号总消耗，按工具拆分展示本区间用量占比。
                  </p>
                ) : null}
              </div>
            ) : null}
          </div>
        );

        return (
          <div
            key={group.key}
            className="tp-well min-w-0 px-3.5 pb-[13px] pt-3 [container:qcard/inline-size]"
          >
            <div className="mb-2.5 space-y-1">
              <HoverCard
                className="block min-w-0"
                content={hoverContent}
                trigger={
                  <div
                    tabIndex={0}
                    className="flex min-w-0 items-center justify-between gap-2 rounded outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                  >
                    <span className="flex min-w-0 flex-1 items-center gap-1.5">
                      <ProviderMark tool={group.tool} label={group.label} size={15} />
                      <span className="min-w-0 truncate text-xs font-semibold text-foreground">
                        {group.label}
                      </span>
                    </span>
                    <PlanTierBadge tool={group.tool} planType={group.planType} compact />
                  </div>
                }
              />
              {group.devices.length > 0 ? (
                <div className="flex min-w-0 items-center pl-[21px]">
                  <DeviceChipList devices={group.devices} className="max-w-full" />
                </div>
              ) : null}
            </div>

            <HoverCard
              className="block w-full"
              content={hoverContent}
              trigger={
                <div
                  tabIndex={0}
                  className="rounded outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                >
                  <div className="flex flex-col gap-[7px]">
                    {windows.map(({ item, shortLabel, fullLabel, val, scaleMax }) => (
                      <div
                        key={item.window}
                        className="grid grid-cols-[minmax(52px,auto)_minmax(0,1fr)_auto] items-center gap-x-2.5 [@container_qcard_(max-width:220px)]:grid-cols-[minmax(0,1fr)_auto] [@container_qcard_(max-width:220px)]:gap-y-1"
                      >
                        <span
                          title={fullLabel}
                          className="whitespace-nowrap text-[11.5px] text-muted-foreground"
                        >
                          {shortLabel}
                        </span>
                        <div className="min-w-0 [@container_qcard_(max-width:220px)]:col-span-2 [@container_qcard_(max-width:220px)]:row-start-2">
                          <ConsumptionMeter
                            animate={animate}
                            delta={item.deltaPercent}
                            scaleMax={scaleMax}
                            label={`${group.label} ${fullLabel} 消耗`}
                          />
                        </div>
                        <span
                          className={`num min-w-[46px] whitespace-nowrap text-right ${
                            val.missing
                              ? "text-[11px] font-normal text-muted-foreground"
                              : "text-xs font-semibold text-foreground"
                          }`}
                        >
                          {val.text}
                        </span>
                      </div>
                    ))}
                  </div>
                  {filteredByTools &&
                  group.selectedUsageShare != null &&
                  (group.selectedUsageTokens ?? 0) > 0 ? (
                    <div className="mt-2 flex items-center justify-between gap-2 border-t border-border/50 pt-2 text-[11px] text-muted-foreground">
                      <span className="truncate">所选工具用量占比</span>
                      <span className="num shrink-0 whitespace-nowrap">
                        <span className="font-medium text-foreground">
                          {fmtPct(group.selectedUsageShare)}
                        </span>
                        {" · "}
                        {fmtTokensCompact(group.selectedUsageTokens)}
                      </span>
                    </div>
                  ) : null}
                </div>
              }
            />
          </div>
        );
      })}
      {idleTile}
    </div>
  );
}
