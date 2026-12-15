import { useMemo, useState } from "react";
import { fmtInt } from "../../lib/format";
import type { QuotaConsumptionItem } from "../../lib/quota";
import { groupQuotaConsumption } from "../../lib/quotaPresentation";
import { Button } from "../Button";
import { QuotaConsumptionGrid } from "./QuotaConsumptionStrip";

interface QuotaConsumptionSectionProps {
  items: QuotaConsumptionItem[];
  hiddenQuotaCards?: string[];
  onOpenQuota?: () => void;
}

export function QuotaConsumptionSection({
  items,
  hiddenQuotaCards,
  onOpenQuota,
}: QuotaConsumptionSectionProps) {
  const [showIdle, setShowIdle] = useState(false);
  const { groups, activeGroups, idleCount, scaleByFamily } = useMemo(
    () => groupQuotaConsumption(items, hiddenQuotaCards),
    [items, hiddenQuotaCards],
  );

  if (groups.length === 0) return null;

  const visibleGroups = showIdle || activeGroups.length === 0 ? groups : activeGroups;
  const hasExtendedScale = Object.values(scaleByFamily).some((max) => max > 100);

  return (
    <section className="space-y-3" aria-label="本区间官方额度消耗">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-baseline gap-2">
          <h2 className="text-sm font-semibold text-foreground">本区间官方额度消耗</h2>
          <span className="t-caption num">
            {fmtInt(activeGroups.length)} 个活跃账号 · {fmtInt(groups.length - activeGroups.length)} 个无消耗
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          {idleCount > 0 ? (
            <Button
              size="sm"
              aria-expanded={showIdle}
              onClick={() => setShowIdle((prev) => !prev)}
              className="num text-muted-foreground hover:text-foreground"
            >
              {showIdle ? "隐藏无消耗账号" : `显示其余 ${fmtInt(idleCount)} 个无消耗账号`}
            </Button>
          ) : null}
          {hasExtendedScale ? <span className="t-caption">同窗口族拉齐量程</span> : null}
          {onOpenQuota ? (
            <Button size="sm" onClick={onOpenQuota} className="font-medium text-primary">
              查看完整额度 →
            </Button>
          ) : null}
        </div>
      </div>
      <QuotaConsumptionGrid groups={visibleGroups} scaleByFamily={scaleByFamily} detailed />
    </section>
  );
}
