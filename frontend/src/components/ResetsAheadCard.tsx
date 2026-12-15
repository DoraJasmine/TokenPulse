import { fmtFullTime } from "../lib/format";
import { quotaPercent } from "../lib/quota";
import { formatCompactCountdown, type ResetAheadItem } from "../lib/visualStats";
import { HoverCard } from "./HoverCard";
import { ProviderMark } from "./ProviderMark";

interface ResetsAheadCardProps {
  items: ResetAheadItem[];
  now: number;
  onSelectCard?: (cardId: string) => void;
}

export function ResetsAheadCard({ items, now, onSelectCard }: ResetsAheadCardProps) {
  if (items.length === 0) return null;

  return (
    <article className="tp-well flex min-w-0 flex-col p-4" aria-label="即将重置">
      <header className="mb-3 flex items-baseline gap-2">
        <h3 className="text-[13px] font-semibold tracking-tight text-foreground">即将重置</h3>
        <span className="t-caption">未来 7 天</span>
      </header>

      <ul className="relative flex-1 space-y-2">
        {/* Continuous vertical timeline rail behind circular pins */}
        <span
          aria-hidden
          className="pointer-events-none absolute top-3 bottom-3 left-[4px] w-px bg-border/75"
        />

        {items.map((item) => {
          const pinBorder =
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

          const rowContent = (
            <div
              role={onSelectCard ? "button" : undefined}
              tabIndex={onSelectCard ? 0 : undefined}
              onClick={onSelectCard ? () => onSelectCard(item.cardId) : undefined}
              onKeyDown={
                onSelectCard
                  ? (e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        onSelectCard(item.cardId);
                      }
                    }
                  : undefined
              }
              className={`grid min-h-[30px] grid-cols-[9px_76px_minmax(0,1fr)_auto] items-center gap-x-2.5 rounded-md px-0 py-0.5 text-xs transition-colors ${
                onSelectCard ? "cursor-pointer hover:bg-well-strong/75" : ""
              }`}
            >
              <span
                aria-hidden
                className={`relative z-10 h-[9px] w-[9px] rounded-full border-2 bg-[hsl(var(--well))] ${pinBorder}`}
              />

              <span className="num truncate text-[12px] font-medium text-foreground">
                {formatCompactCountdown(item.resetAtMs, now)}
              </span>

              <div className="min-w-0">
                <div className="flex min-w-0 items-center gap-1.5">
                  <ProviderMark tool={item.tool} label={item.toolLabel} size={13} />
                  <span className="truncate text-[12px] text-foreground/90">
                    {item.toolLabel} · {item.windowLabel}
                  </span>
                </div>
                {item.showDevice && item.deviceLabel ? (
                  <div className="truncate pl-[19px] text-[10px] leading-tight text-muted-foreground">
                    {item.deviceLabel}
                  </div>
                ) : null}
              </div>

              <span className={`num shrink-0 pr-0.5 text-[12px] font-medium ${pctTone}`}>
                {quotaPercent(item.usedPercent)}
              </span>
            </div>
          );

          return (
            <li key={item.id}>
              <HoverCard
                widthClassName="w-[260px] max-w-[90vw]"
                openDelayMs={160}
                trigger={rowContent}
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
                      <dt className="text-muted-foreground">账号</dt>
                      <dd className="truncate text-right font-mono text-muted-foreground">
                        {item.accountKey}
                      </dd>
                    </dl>
                  </div>
                }
              />
            </li>
          );
        })}
      </ul>
    </article>
  );
}
