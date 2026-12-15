import { fmtFullTime } from "../../lib/format";
import { quotaPercent } from "../../lib/quota";
import { formatCompactCountdown, type ResetAheadItem } from "../../lib/visualStats";
import { HoverCard } from "../HoverCard";
import { ProviderMark } from "../ProviderMark";

interface QuotaResetTimelineProps {
  items: ResetAheadItem[];
  now: number;
  selectedCardId?: string | null;
  selectedWindowKind?: string | null;
  onSelectWindow?: (cardId: string, windowKind: string) => void;
}

/**
 * Full-width horizontal reset timeline rendered independently from the `/quota` account grid
 * so there is never an orphan half-row card in 2/3-column layouts.
 */
export function QuotaResetTimeline({
  items,
  now,
  selectedCardId,
  selectedWindowKind,
  onSelectWindow,
}: QuotaResetTimelineProps) {
  if (items.length === 0) return null;

  return (
    <section className="tp-well p-4" aria-label="即将重置时间线">
      <header className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
        <div className="flex items-baseline gap-2">
          <h2 className="t-label">即将重置</h2>
          <span className="t-caption">未来 7 天按最近重置排序</span>
        </div>
        <span className="t-caption num">{items.length} 个窗口</span>
      </header>

      <ol className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5">
        {items.map((item) => {
          const isSelected =
            selectedCardId === item.cardId &&
            (!selectedWindowKind || selectedWindowKind === item.windowKind);
          const dotTone =
            item.level === "bad"
              ? "bg-destructive"
              : item.level === "warn"
                ? "bg-warning"
                : "bg-success";
          const pctTone =
            item.level === "bad"
              ? "text-destructive"
              : item.level === "warn"
                ? "text-warning"
                : "text-muted-foreground";
          const fillTone =
            item.level === "bad"
              ? "bg-destructive"
              : item.level === "warn"
                ? "bg-warning"
                : "bg-success";

          const cell = (
            <button
              type="button"
              onClick={() => onSelectWindow?.(item.cardId, item.windowKind)}
              className={`flex w-full min-w-0 flex-col gap-1.5 rounded-lg px-2.5 py-2 text-left transition-colors ${
                isSelected ? "bg-primary/10 ring-1 ring-inset ring-primary/35" : "hover:bg-secondary/60"
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground num">
                  <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${dotTone}`} />
                  {formatCompactCountdown(item.resetAtMs, now)}
                </span>
                <span className={`num text-[11px] font-medium ${pctTone}`}>
                  已用 {quotaPercent(item.usedPercent)}
                </span>
              </div>

              <div className="flex min-w-0 items-center gap-1.5 text-[11px] text-muted-foreground">
                <ProviderMark tool={item.tool} label={item.toolLabel} size={13} />
                <span className="truncate text-foreground/90">
                  {item.toolLabel} · {item.windowLabel}
                </span>
              </div>

              <div className="tp-well-sub h-1 w-full overflow-hidden rounded-full">
                <div
                  className={`h-full rounded-full ${fillTone}`}
                  style={{ width: `${item.remainingPercent}%` }}
                />
              </div>

              {item.showDevice && item.deviceLabel ? (
                <div className="truncate text-[10px] text-muted-foreground">
                  {item.deviceLabel}
                </div>
              ) : null}
            </button>
          );

          return (
            <li key={item.id} className="min-w-0">
              <HoverCard
                className="block w-full"
                widthClassName="w-[260px] max-w-[90vw]"
                openDelayMs={160}
                trigger={cell}
                content={
                  <div className="space-y-1.5 text-[11px]">
                    <div className="flex items-center justify-between gap-2 border-b border-border/60 pb-1">
                      <span className="inline-flex items-center gap-1.5 font-semibold text-foreground">
                        <ProviderMark tool={item.tool} label={item.toolLabel} size={13} />
                        <span>
                          {item.toolLabel} · {item.windowLabel}
                        </span>
                      </span>
                      <span className={`num font-semibold ${pctTone}`}>
                        已用 {quotaPercent(item.usedPercent)}
                      </span>
                    </div>
                    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 num">
                      <dt className="text-muted-foreground">重置时刻</dt>
                      <dd className="text-right text-foreground">{fmtFullTime(item.resetAtMs)}</dd>
                      <dt className="text-muted-foreground">剩余可用</dt>
                      <dd className="text-right text-foreground">
                        {quotaPercent(item.remainingPercent)}
                      </dd>
                      <dt className="text-muted-foreground">设备</dt>
                      <dd className="truncate text-right text-foreground">
                        {item.sharedDevices.length > 0
                          ? item.sharedDevices.join(" / ")
                          : item.deviceLabel || "本机"}
                      </dd>
                    </dl>
                  </div>
                }
              />
            </li>
          );
        })}
      </ol>
    </section>
  );
}
