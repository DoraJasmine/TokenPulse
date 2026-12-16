import { useState } from "react";
import { fmtFullTime } from "../../lib/format";
import { clampQuotaPercent, quotaPercent } from "../../lib/quota";
import { formatCompactCountdown, type ResetAheadItem } from "../../lib/visualStats";
import { HoverCard } from "../HoverCard";
import { ProviderMark } from "../ProviderMark";

const DEFAULT_VISIBLE_ITEMS = 6;

interface QuotaResetTimelineProps {
  items: ResetAheadItem[];
  now: number;
  className?: string;
  selectedCardId?: string | null;
  selectedWindowKind?: string | null;
  onSelectWindow?: (cardId: string, windowKind: string) => void;
}

interface ResetDayGroup {
  key: string;
  label: string;
  items: ResetAheadItem[];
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
  const [expanded, setExpanded] = useState(false);

  if (items.length === 0) return null;

  const canCollapse = items.length > DEFAULT_VISIBLE_ITEMS;
  const visibleItems = expanded || !canCollapse ? items : items.slice(0, DEFAULT_VISIBLE_ITEMS);
  const hiddenCount = Math.max(0, items.length - visibleItems.length);

  const groups: ResetDayGroup[] = [];
  for (const item of visibleItems) {
    const bucket = resetDayBucket(item.resetAtMs, now);
    let group = groups.find((g) => g.key === bucket.key);
    if (!group) {
      group = { key: bucket.key, label: bucket.label, items: [] };
      groups.push(group);
    }
    group.items.push(item);
  }
  const showBucketHeaders = groups.length > 1;

  return (
    <aside
      className={`tp-well min-w-0 px-3.5 py-3 [container:tl/inline-size] ${className}`}
      aria-label="即将重置时间线"
    >
      <header className="mb-0.5 flex items-baseline justify-between gap-2 border-b border-border/50 pb-2">
        <h2 className="text-[13px] font-semibold text-foreground">即将重置</h2>
        <span className="t-caption num shrink-0">未来 7 天 · {items.length} 项</span>
      </header>

      <div
        className={
          showBucketHeaders
            ? "[@container_tl_(min-width:620px)]:grid [@container_tl_(min-width:620px)]:grid-cols-2 [@container_tl_(min-width:620px)]:gap-x-7"
            : ""
        }
      >
        {groups.map((group) => (
          <div key={group.key} className="pt-1.5">
            {showBucketHeaders ? (
              <div className="mb-0.5 flex items-center gap-2">
                <span className="text-[10.5px] font-semibold tracking-[0.04em] text-muted-foreground">
                  {group.label}
                </span>
                <span className="h-px flex-1 bg-border/45" />
              </div>
            ) : null}

            <ol className="relative before:pointer-events-none before:absolute before:bottom-3 before:left-[3.5px] before:top-3 before:w-px before:bg-muted-foreground/30">
              {group.items.map((item) => {
                const isSelected =
                  selectedCardId === item.cardId &&
                  (!selectedWindowKind || selectedWindowKind === item.windowKind);
                const urgent = item.resetAtMs - now <= 2 * 3_600_000;
                const used = clampQuotaPercent(item.usedPercent);
                const pinTone =
                  item.level === "bad"
                    ? "border-destructive bg-destructive"
                    : item.level === "warn"
                      ? "border-warning bg-warning/30"
                      : urgent
                        ? "border-primary bg-primary/30"
                        : "border-muted-foreground/60 bg-well";
                const pctTone =
                  item.level === "bad"
                    ? "font-semibold text-destructive"
                    : item.level === "warn"
                      ? "font-semibold text-warning"
                      : "text-foreground/80";

                const trigger = (
                  <button
                    type="button"
                    aria-pressed={isSelected}
                    onClick={() => onSelectWindow?.(item.cardId, item.windowKind)}
                    className={`relative -mr-1.5 grid w-full min-w-0 grid-cols-[8px_minmax(0,1fr)] gap-x-2.5 rounded-md py-1 pr-1.5 text-left transition-colors ${
                      isSelected ? "bg-primary/10" : "hover:bg-foreground/[0.04]"
                    }`}
                  >
                    <span
                      aria-hidden="true"
                      className={`relative z-[1] mt-[3.5px] h-[8px] w-[8px] rounded-full border-2 ${pinTone}`}
                    />
                    <span className="min-w-0">
                      <span className="flex items-baseline justify-between gap-2">
                        <time
                          dateTime={item.resetsAtIso}
                          className="num whitespace-nowrap text-[12px] font-semibold leading-4 text-foreground"
                        >
                          {formatCompactCountdown(item.resetAtMs, now)}
                        </time>
                        <span className={`num whitespace-nowrap text-[10.5px] leading-4 ${pctTone}`}>
                          已用 {quotaPercent(used)}
                        </span>
                      </span>
                      <span className="mt-0.5 flex min-w-0 items-center gap-[5px] text-[10.5px] leading-[15px] text-foreground/80">
                        <ProviderMark tool={item.tool} label={item.toolLabel} size={12} />
                        <span className="truncate">
                          {item.toolLabel} · {item.windowLabel}
                        </span>
                        {item.showDevice && item.deviceLabel ? (
                          <span className="t-micro shrink-0 whitespace-nowrap">
                            · {item.deviceLabel}
                          </span>
                        ) : null}
                      </span>
                    </span>
                  </button>
                );

                return (
                  <li key={item.id} className="min-w-0">
                    <HoverCard
                      className="block w-full"
                      widthClassName="w-[268px] max-w-[90vw]"
                      openDelayMs={160}
                      trigger={trigger}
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
                          <dl className="num grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
                            <dt className="text-muted-foreground">重置时刻</dt>
                            <dd className="text-right text-foreground">
                              {fmtFullTime(item.resetAtMs)}
                            </dd>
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
          </div>
        ))}
      </div>
      {canCollapse ? (
        <div className="mt-1.5 border-t border-border/50 pt-2">
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
            className="num w-full text-center text-[11px] font-medium text-primary hover:underline"
          >
            {expanded ? "收起" : `展开另外 ${hiddenCount} 项`}
          </button>
        </div>
      ) : null}
    </aside>
  );
}
