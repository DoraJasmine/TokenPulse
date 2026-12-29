import { useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { RangePreset } from "../../types";
import { Button, FilterTrigger } from "../Button";
import { FilterDropdown, SingleSelect, type FilterOption } from "../FilterDropdown";
import { IconClose, IconRefresh } from "../Icons";
import { RangePicker, type CustomRangeBounds } from "../RangePicker";
import { SegmentedTabs } from "../SegmentedControl";
import { useDropdownMenu } from "../useDropdownMenu";
import { CopyFilterButton } from "../../pages/CopyFilterButton";

const QUICK_RANGE_PRESETS: readonly Exclude<RangePreset, "custom">[] = [
  "today",
  "24h",
  "7d",
  "14d",
  "30d",
  "all",
];

const QUICK_RANGE_OPTIONS: readonly { value: Exclude<RangePreset, "custom">; label: string }[] = [
  { value: "today", label: "今天" },
  { value: "24h", label: "24h" },
  { value: "7d", label: "7 天" },
  { value: "14d", label: "14 天" },
  { value: "30d", label: "30 天" },
  { value: "all", label: "全部" },
];

interface UsageFilterBarProps {
  range: RangePreset;
  selectedDay?: string | null;
  onClearDay?: () => void;
  selectedBucketLabel?: string | null;
  onClearBucket?: () => void;
  customFrom: number | null;
  customTo: number | null;
  liveEnd: boolean;
  onSelectPreset: (next: Exclude<RangePreset, "custom">) => void;
  onApplyCustom: (bounds: CustomRangeBounds) => void;
  toolsSel: string[];
  onChangeTools: (next: string[]) => void;
  toolOptions: FilterOption[];
  devicePicker: ReactNode;
  workspacesSel: string[];
  onChangeWorkspaces: (next: string[]) => void;
  workspaceOptions: FilterOption[];
  modelsSel: string[];
  onChangeModels: (next: string[]) => void;
  modelOptions: FilterOption[];
  hasFilters: boolean;
  onClearAllFilters: () => void;
  showSyncButton: boolean;
  syncingNow: boolean;
  refreshing: boolean;
  onSyncNow: () => void;
  linkCopied: boolean;
  onCopyFilterLink: () => void;
}

export function UsageFilterBar({
  range,
  selectedDay,
  onClearDay,
  selectedBucketLabel,
  onClearBucket,
  customFrom,
  customTo,
  liveEnd,
  onSelectPreset,
  onApplyCustom,
  toolsSel,
  onChangeTools,
  toolOptions,
  devicePicker,
  workspacesSel,
  onChangeWorkspaces,
  workspaceOptions,
  modelsSel,
  onChangeModels,
  modelOptions,
  hasFilters,
  onClearAllFilters,
  showSyncButton,
  syncingNow,
  refreshing,
  onSyncNow,
  linkCopied,
  onCopyFilterLink,
}: UsageFilterBarProps) {
  const [moreOpen, setMoreOpen] = useState(false);
  const moreMenu = useDropdownMenu(moreOpen, setMoreOpen, "dialog");
  const extraCount = workspacesSel.length + modelsSel.length;
  const activeQuickPreset =
    !selectedDay && range !== "custom" && QUICK_RANGE_PRESETS.includes(range) ? range : null;

  return (
    <div className="sticky top-14 [.shell-sidebar_&]:top-0 z-20 -mx-1 flex flex-wrap items-center gap-2 border-b border-border/40 bg-background px-1 py-2 [&_[role=dialog]]:motion-safe:animate-[pop-in_160ms_cubic-bezier(0.22,1,0.36,1)_both]">
      <div className="tp-filter-progress" data-active={refreshing ? "true" : undefined} aria-hidden="true" />
      <div className="flex flex-wrap items-center gap-1.5">
        <div className="tp-usage-presets-tabs">
          <SegmentedTabs
            ariaLabel="常用时间范围"
            value={activeQuickPreset}
            onChange={onSelectPreset}
            options={QUICK_RANGE_OPTIONS}
          />
        </div>
        <div className="tp-usage-presets-select">
          <SingleSelect
            variant="filter"
            ariaLabel="常用时间范围"
            value={activeQuickPreset ?? ""}
            placeholder="预设"
            className="min-w-[74px]"
            options={QUICK_RANGE_OPTIONS as { value: string; label: string }[]}
            onChange={(next) => {
              if (QUICK_RANGE_PRESETS.includes(next as Exclude<RangePreset, "custom">)) {
                onSelectPreset(next as Exclude<RangePreset, "custom">);
              }
            }}
          />
        </div>
        <RangePicker
          range={range}
          customFrom={customFrom}
          customTo={customTo}
          liveEnd={liveEnd}
          onApplyCustom={onApplyCustom}
        />
        {selectedDay && onClearDay ? (
          <Button
            active
            size="sm"
            onClick={onClearDay}
            aria-label={`清除单日 ${selectedDay} 筛选`}
            title={`当前筛选单日 ${selectedDay}，点击返回原区间`}
          >
            <span className="num">单日 {selectedDay.slice(5)}</span>
            <IconClose size={11} />
          </Button>
        ) : null}
        {selectedBucketLabel && onClearBucket ? (
          <Button
            active
            size="sm"
            onClick={onClearBucket}
            aria-label={`清除时段 ${selectedBucketLabel} 筛选`}
            title={`当前筛选时段 ${selectedBucketLabel}，点击清除时段筛选`}
          >
            <span className="num">时段 {selectedBucketLabel}</span>
            <IconClose size={11} />
          </Button>
        ) : null}
      </div>

      <span aria-hidden="true" className="hidden h-4 w-px shrink-0 bg-border/60 sm:block" />

      <FilterDropdown
        allLabel="全部工具"
        ariaLabel="筛选工具"
        value={toolsSel}
        onChange={onChangeTools}
        options={toolOptions}
      />

      {devicePicker}

      {/* Inline Workspace + Model filters at >= 940px */}
      <div className="tp-usage-extra-inline contents">
        <FilterDropdown
          allLabel="全部工作区"
          ariaLabel="筛选工作区"
          searchable
          searchPlaceholder="搜索工作区…"
          value={workspacesSel}
          onChange={onChangeWorkspaces}
          options={workspaceOptions}
        />
        <FilterDropdown
          allLabel="全部模型"
          ariaLabel="筛选模型"
          searchable
          searchPlaceholder="搜索模型…"
          value={modelsSel}
          onChange={onChangeModels}
          options={modelOptions}
        />
      </div>

      {/* Collapsed "More filters" popover below 940px */}
      <div
        ref={moreMenu.containerRef}
        onKeyDown={moreMenu.onKeyDown}
        className="tp-usage-extra-more relative shrink-0"
      >
        <FilterTrigger
          ref={moreMenu.triggerRef}
          variant="filter"
          open={moreOpen}
          active={extraCount > 0}
          aria-haspopup="dialog"
          aria-label="更多筛选（工作区与模型）"
          onClick={() => setMoreOpen((v) => !v)}
        >
          <span className="num">
            {extraCount > 0 ? `更多筛选 · ${extraCount}` : "更多筛选"}
          </span>
        </FilterTrigger>
        {moreOpen && typeof document !== "undefined"
          ? createPortal(
              <div
                ref={moreMenu.menuRef}
                role="dialog"
                aria-label="更多筛选"
                className="tp-well tp-popover-panel fixed z-[75] w-[260px] max-w-[var(--menu-available)] space-y-2.5 p-3 shadow-panel"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="t-label">更多筛选</span>
                  {extraCount > 0 ? (
                    <button
                      type="button"
                      onClick={() => {
                        onChangeWorkspaces([]);
                        onChangeModels([]);
                      }}
                      className="rounded px-1.5 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                    >
                      重置
                    </button>
                  ) : null}
                </div>
                <div className="space-y-1">
                  <div className="t-micro">工作区</div>
                  <FilterDropdown
                    variant="surface"
                    allLabel="全部工作区"
                    ariaLabel="筛选工作区"
                    searchable
                    searchPlaceholder="搜索工作区…"
                    triggerClassName="w-full"
                    triggerButtonClassName="!justify-between"
                    value={workspacesSel}
                    onChange={onChangeWorkspaces}
                    options={workspaceOptions}
                  />
                </div>
                <div className="space-y-1">
                  <div className="t-micro">模型</div>
                  <FilterDropdown
                    variant="surface"
                    allLabel="全部模型"
                    ariaLabel="筛选模型"
                    searchable
                    searchPlaceholder="搜索模型…"
                    triggerClassName="w-full"
                    triggerButtonClassName="!justify-between"
                    value={modelsSel}
                    onChange={onChangeModels}
                    options={modelOptions}
                  />
                </div>
              </div>,
              document.body,
            )
          : null}
      </div>

      <div className="tp-usage-actions ml-auto flex shrink-0 items-center gap-2">
        {hasFilters ? (
          <Button onClick={onClearAllFilters} title="清除筛选" aria-label="清除筛选">
            <IconClose size={14} />
            <span className="tp-action-label">清除筛选</span>
          </Button>
        ) : null}
        {showSyncButton ? (
          <Button
            variant="surface"
            title={syncingNow ? "同步中…" : "立即同步"}
            aria-label={syncingNow ? "同步中…" : "立即同步"}
            disabled={syncingNow}
            onClick={onSyncNow}
          >
            <IconRefresh size={14} className={syncingNow ? "icon-spin" : ""} />
            <span className="tp-action-label inline-grid place-items-center">
              <span aria-hidden="true" className="pointer-events-none invisible col-start-1 row-start-1 select-none">
                立即同步
              </span>
              <span className="col-start-1 row-start-1">{syncingNow ? "同步中…" : "立即同步"}</span>
            </span>
          </Button>
        ) : null}
        <CopyFilterButton copied={linkCopied} onCopy={onCopyFilterLink} />
      </div>
    </div>
  );
}
