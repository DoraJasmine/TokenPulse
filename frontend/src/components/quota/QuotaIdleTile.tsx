import { fmtInt } from "../../lib/format";
import type { ConsumptionAccountGroup } from "../../lib/quotaPresentation";
import { ProviderMark } from "../ProviderMark";

interface QuotaIdleTileProps {
  idleGroups: readonly ConsumptionAccountGroup[];
  actionLabel: string;
  onAction?: () => void;
}

export function QuotaIdleTile({ idleGroups, actionLabel, onAction }: QuotaIdleTileProps) {
  if (idleGroups.length === 0) return null;

  const uniqueTools: { tool: string; label: string }[] = [];
  const seen = new Set<string>();
  for (const grp of idleGroups) {
    if (seen.has(grp.tool)) continue;
    seen.add(grp.tool);
    uniqueTools.push({ tool: grp.tool, label: grp.label });
  }

  return (
    <article className="tp-well flex min-h-[94px] min-w-0 flex-col justify-between gap-2 px-3.5 py-3">
      <div>
        <div className="t-label num">另有 {fmtInt(idleGroups.length)} 个账号</div>
        <div className="t-caption">本区间没有额度消耗</div>
      </div>
      <div className="flex items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1 opacity-75">
          {uniqueTools.map((t) => (
            <ProviderMark key={t.tool} tool={t.tool} label={t.label} size={15} />
          ))}
        </div>
        {onAction ? (
          <button
            type="button"
            onClick={onAction}
            className="shrink-0 text-[11px] font-medium text-primary hover:underline"
          >
            {actionLabel}
          </button>
        ) : null}
      </div>
    </article>
  );
}
