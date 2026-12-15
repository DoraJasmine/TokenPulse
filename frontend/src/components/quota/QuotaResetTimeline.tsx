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

export function QuotaResetTimeline({
  items,
  now,
  selectedCardId,
  selectedWindowKind,
  onSelectWindow,
}: QuotaResetTimelineProps) {
  if (items.length === 0) return null;

  return (
    <section className="tp-well flex min-w-0 flex-col p-4" aria-label="即将重置时间线">
      <header className="mb-3 flex items-baseline gap-2">
        <h2 className="text-[13px] font-semibold text-foreground">即将重置</h2>
        <span className="t-caption num">未来 7 天</span>
        <span className="t-caption ml-auto">已用</span>
      </header>

      <ol className="relative flex-1 space-y-2 max-h-fit before:pointer-events-none before:absolute before:bottom-3 before:left-[4px] before:top-3 before:w-px before:bg-border/75">
        {items.map((item) => {
          const isSelected =
            selectedCardId === item.cardId &&
            (!selectedWindowKind || selectedWindowKind === item.windowKind);
          const pinTone =
            item.level === "bad"
              ? "border-destructive"
              : item.level === "warn"
                ? "border-warning"
                : "border-muted-foreground/55";
          const pctTone =
            item.level === "bad"
              ? "text-destructive"
              : item.level === "warn"
                ? "text-warning"
                : "text-muted-foreground";
          const cell = (
            <button
              type="button"
              aria-pressed={isSelected}
              onClick={() => onSelectWindow?.(item.cardId, item.windowKind)}
              className={`grid min-h-[34px] w-full min-w-0 grid-cols-[9px_74px_minmax(0,1fr)_auto] items-center gap-x-2.5 rounded-md px-1 py-1 text-left transition-colors ${
                isSelected ? "bg-primary/10" : "hover:bg-secondary/60"
              }`}
            >
              <span
                aria-hidden="true"
                className={`z-10 h-[9px] w-[9px] rounded-full border-2 bg-[hsl(var(--well))] ${pinTone}`}
              />
              <time dateTime={item.resetsAtIso} className="num whitespace-nowrap text-xs font-medium text-foreground">
                {formatCompactCountdown(item.resetAtMs, now)}
              </time>
              <span className="min-w-0">
                <span className="flex items-center gap-1 text-[11px] text-foreground">
                  <ProviderMark tool={item.tool} label={item.toolLabel} size={13} />
                  <span className="num truncate">{item.toolLabel} · {item.windowLabel}</span>
                </span>
                {item.showDevice && item.deviceLabel && (
                  <span className="num block truncate pl-[17px] text-[10px] text-muted-foreground">
                    {item.deviceLabel}
                  </span>
                )}
              </span>
              <span className={`num text-right text-xs font-medium ${pctTone}`}>
                <span className="sr-only">已用</span>{quotaPercent(item.usedPercent)}
              </span>
            </button>
          );

          return (
            <li key={item.id} className="-mx-1 min-w-0">
              <HoverCard
                className="block w-full"
                widthClassName="w-[260px] max-w-[90vw]"
                openDelayMs={160}
                trigger={cell}
                content={
                  <div className="num space-y-1.5 text-[11px]">
                    <div className="flex items-center justify-between gap-2 border-b border-border/60 pb-1">
                      <span className="inline-flex items-center gap-1.5 font-semibold text-foreground">
                        <ProviderMark tool={item.tool} label={item.toolLabel} size={13} />
                        <span>
                          {item.toolLabel} · {item.windowLabel}
                        </span>
                      </span>
                      <span className={`num shrink-0 font-semibold ${pctTone}`}>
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
                      <dd className="break-words text-right text-foreground">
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
