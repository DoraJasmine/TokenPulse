import { useState } from "react";
import { fmtFullTime } from "../../lib/format";
import { clampQuotaPercent, quotaPercent } from "../../lib/quota";
import { formatCompactCountdown, type ResetAheadItem } from "../../lib/visualStats";
import { AnimatedCollapse } from "../AnimatedCollapse";
import { HoverCard } from "../HoverCard";
import { IconChevronDown } from "../Icons";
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
  const primaryItems = canCollapse ? items.slice(0, DEFAULT_VISIBLE_ITEMS) : items;
  const overflowItems = canCollapse ? items.slice(DEFAULT_VISIBLE_ITEMS) : [];
  const hiddenCount = overflowItems.length;

  const buildGroups = (list: readonly ResetAheadItem[]): ResetDayGroup[] => {
    const out: ResetDayGroup[] = [];
    for (const item of list) {
      const bucket = resetDayBucket(item.resetAtMs, now);
      let group = out.find((g) => g.key === bucket.key);
      if (!group) {
        group = { key: bucket.key, label: bucket.label, items: [] };
        out.push(group);
      }
      group.items.push(item);
    }
    return out;
  };

  const primaryGroups = buildGroups(primaryItems);
  const overflowGroups = buildGroups(overflowItems);
  const showBucketHeaders = buildGroups(items).length > 1;
  const lastPrimaryBucketKey = primaryGroups[primaryGroups.length - 1]?.key ?? null;

  const renderTimelineItem = (item: ResetAheadItem) => {
    const isSelected =
      selectedCardId === item.cardId &&
      (!selectedWindowKind || selectedWindowKind === item.windowKind);
    const urgent = item.resetAtMs - now <= 2 * 3_600_000;
    const used = clampQuotaPercent(item.usedPercent);
    const dotTone =
      item.level === "bad"
        ? "tp-dot-danger"
        : item.level === "warn"
          ? "tp-dot-warning"
          : urgent
            ? "tp-dot-primary"
            : "tp-dot-success";
    const pctTone =
      item.level === "bad"
        ? "font-semibold text-destructive"
        : item.level === "warn"
          ? "font-semibold text-warning"
          : "font-medium text-muted-foreground/75";

    const trigger = (
      <button
        type="button"
        aria-pressed={isSelected}
        data-active={isSelected ? "true" : undefined}
        onClick={() => onSelectWindow?.(item.cardId, item.windowKind)}
        className="tp-rail-node focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
      >
        <span aria-hidden="true" className={`tp-dot ${dotTone} tp-rail-dot`} />
        <span className="min-w-0">
          <time
            dateTime={item.resetsAtIso}
            className="num block whitespace-nowrap text-xs font-semibold leading-4 text-foreground"
          >
            {formatCompactCountdown(item.resetAtMs, now)}后
          </time>
          <span className="mt-0.5 flex min-w-0 items-center gap-[5px] text-[11px] leading-4 text-muted-foreground">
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
        <span className={`num shrink-0 whitespace-nowrap text-[11px] ${pctTone}`}>
          已用 {quotaPercent(used)}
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
              <div className="flex items-center justify-between gap-2 border-b border-border/45 pb-1">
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
  };

  return (
    <aside
      className={`tp-well flex min-w-0 flex-col gap-3.5 px-5 py-4 [container:tl/inline-size] ${className}`}
      aria-label="即将重置时间线"
    >
      <header className="flex items-baseline justify-between gap-2">
        <h2 className="text-[13px] font-semibold text-foreground">即将重置</h2>
        <span className="t-caption num shrink-0">未来 7 天 · {items.length} 项</span>
      </header>

      <div
        className={
          showBucketHeaders
            ? "flex flex-col gap-4 [@container_tl_(min-width:620px)]:grid [@container_tl_(min-width:620px)]:grid-cols-2 [@container_tl_(min-width:620px)]:gap-x-7"
            : "flex flex-col gap-2"
        }
      >
        {primaryGroups.map((group) => (
          <div key={group.key}>
            {showBucketHeaders ? (
              <div className="t-micro mb-2 font-semibold tracking-[0.02em] text-muted-foreground/80">
                {group.label}
              </div>
            ) : null}
            <ol className="tp-rail-list">{group.items.map(renderTimelineItem)}</ol>
          </div>
        ))}
      </div>

      {canCollapse ? (
        <AnimatedCollapse open={expanded}>
          <div
            className={`pt-1 ${
              showBucketHeaders
                ? "flex flex-col gap-4 [@container_tl_(min-width:620px)]:grid [@container_tl_(min-width:620px)]:grid-cols-2 [@container_tl_(min-width:620px)]:gap-x-7"
                : "flex flex-col gap-2"
            }`}
          >
            {overflowGroups.map((group, idx) => {
              const suppressDuplicateHeader = idx === 0 && group.key === lastPrimaryBucketKey;
              return (
                <div key={`extra:${group.key}`}>
                  {showBucketHeaders && !suppressDuplicateHeader ? (
                    <div className="t-micro mb-2 font-semibold tracking-[0.02em] text-muted-foreground/80">
                      {group.label}
                    </div>
                  ) : null}
                  <ol className="tp-rail-list">{group.items.map(renderTimelineItem)}</ol>
                </div>
              );
            })}
          </div>
        </AnimatedCollapse>
      ) : null}

      {canCollapse ? (
        <div className="border-t border-border/50 pt-2">
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
            className="num inline-flex w-full items-center justify-center gap-1 rounded-md py-1 text-[11px] font-medium text-primary transition-colors hover:bg-foreground/[0.035] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
          >
            <span>{expanded ? "收起多余项" : `展开另外 ${hiddenCount} 项`}</span>
            <IconChevronDown
              size={12}
              className={`transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none ${expanded ? "rotate-180" : ""}`}
            />
          </button>
        </div>
      ) : null}
    </aside>
  );
}
