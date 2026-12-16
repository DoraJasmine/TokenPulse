import { fmtFullTime } from "../../lib/format";
import { clampQuotaPercent, quotaPercent } from "../../lib/quota";
import { formatCompactCountdown, type ResetAheadItem } from "../../lib/visualStats";
import { HoverCard } from "../HoverCard";
import { ProviderMark } from "../ProviderMark";

interface QuotaResetTimelineProps {
  items: ResetAheadItem[];
  now: number;
  className?: string;
  selectedCardId?: string | null;
  selectedWindowKind?: string | null;
  onSelectWindow?: (cardId: string, windowKind: string) => void;
}

function resetDayBucket(resetAtMs: number, nowMs: number): { key: string; label: string } {
  const nowDate = new Date(nowMs);
  const resetDate = new Date(resetAtMs);
  const todayStart = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate()).getTime();
  const resetDayStart = new Date(
    resetDate.getFullYear(),
    resetDate.getMonth(),
    resetDate.getDate(),
  ).getTime();
  const dayDiff = Math.round((resetDayStart - todayStart) / 86_400_000);
  if (dayDiff <= 0) return { key: "today", label: "今天" };
  if (dayDiff === 1) return { key: "tomorrow", label: "明天" };
  return { key: "later", label: "后续" };
}

export function QuotaResetTimeline({
  items,
  now,
  className = "",
  selectedCardId,
  selectedWindowKind,
  onSelectWindow,
}: QuotaResetTimelineProps) {
  if (items.length === 0) return null;

  const buckets = new Set(items.map((item) => resetDayBucket(item.resetAtMs, now).key));
  const showBucketHeaders = buckets.size > 1;
  let lastBucketKey: string | null = null;

  return (
    <section
      className={`tp-well flex h-full min-w-0 flex-col p-4 ${className}`}
      aria-label="即将重置时间线"
    >
      <header className="mb-3 flex items-center justify-between gap-2 border-b border-border/50 pb-2.5">
        <div className="flex min-w-0 items-baseline gap-2">
          <h2 className="text-[13.5px] font-semibold text-foreground">即将重置</h2>
          <span className="num rounded-full bg-secondary/80 px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
            未来 7 天 · {items.length} 项
          </span>
        </div>
        <span className="t-caption shrink-0">已用占比</span>
      </header>

      <ol className="relative flex-1 space-y-1">
        {items.map((item) => {
          const bucket = resetDayBucket(item.resetAtMs, now);
          const isNewBucket = showBucketHeaders && bucket.key !== lastBucketKey;
          lastBucketKey = bucket.key;

          const isSelected =
            selectedCardId === item.cardId &&
            (!selectedWindowKind || selectedWindowKind === item.windowKind);
          const urgent = item.resetAtMs - now <= 2 * 3_600_000;
          const used = clampQuotaPercent(item.usedPercent);
          const pinTone =
            item.level === "bad"
              ? "border-destructive bg-destructive"
              : item.level === "warn"
                ? "border-warning bg-warning/25"
                : urgent
                  ? "border-primary bg-primary/25"
                  : "border-muted-foreground/55 bg-[hsl(var(--well))]";
          const pctTone =
            item.level === "bad"
              ? "text-destructive"
              : item.level === "warn"
                ? "text-warning"
                : "text-foreground/80";
          const barTone =
            item.level === "bad"
              ? "bg-destructive"
              : item.level === "warn"
                ? "bg-warning"
                : "bg-success/80";

          const cell = (
            <button
              type="button"
              aria-pressed={isSelected}
              onClick={() => onSelectWindow?.(item.cardId, item.windowKind)}
              className={`grid min-h-[34px] w-full min-w-0 grid-cols-[10px_76px_minmax(0,1fr)_auto] items-center gap-x-2 rounded-md px-1.5 py-1 text-left transition-colors ${
                isSelected ? "bg-primary/10 ring-1 ring-primary/35" : "hover:bg-secondary/60"
              }`}
            >
              <span aria-hidden="true" className={`h-2 w-2 rounded-full border-2 ${pinTone}`} />
              <time
                dateTime={item.resetsAtIso}
                className="num whitespace-nowrap text-xs font-semibold text-foreground"
              >
                {formatCompactCountdown(item.resetAtMs, now)}
              </time>
              <span className="min-w-0">
                <span className="flex items-center gap-1.5 text-[11px] text-foreground">
                  <ProviderMark tool={item.tool} label={item.toolLabel} size={13} />
                  <span className="num truncate">
                    {item.toolLabel} · {item.windowLabel}
                  </span>
                </span>
                {item.showDevice && item.deviceLabel ? (
                  <span className="num block truncate pl-[19px] text-[10px] text-muted-foreground">
                    {item.deviceLabel}
                  </span>
                ) : null}
              </span>
              <span className="flex shrink-0 items-center gap-2">
                <span className={`num text-right text-[11px] font-semibold ${pctTone}`}>
                  <span className="sr-only">已用</span>
                  {quotaPercent(used)}
                </span>
                <span
                  aria-hidden="true"
                  className="tp-well-sub hidden h-1 w-7 overflow-hidden rounded-full sm:block"
                >
                  <span
                    className={`block h-full rounded-full ${barTone}`}
                    style={{ width: `${Math.max(used > 0 ? 8 : 0, used)}%` }}
                  />
                </span>
              </span>
            </button>
          );

          return (
            <li key={item.id} className="-mx-1 min-w-0">
              {isNewBucket ? (
                <div className="mb-0.5 mt-1.5 flex items-center gap-2 px-2 first:mt-0">
                  <span className="text-[10px] font-semibold tracking-wide text-muted-foreground">
                    {bucket.label}
                  </span>
                  <span className="h-px flex-1 bg-border/45" />
                </div>
              ) : null}
              <HoverCard
                className="block w-full"
                widthClassName="w-[268px] max-w-[90vw]"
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
