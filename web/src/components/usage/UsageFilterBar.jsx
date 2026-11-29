import React, { useRef, useState, useEffect } from "react";
import { Calendar as CalendarIcon, ChevronDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import { FilterMultiSelect } from "@/components/FilterMultiSelect";
import { ProviderMark } from "@/components/usage/ProviderMark";
import { ModelMark } from "@/components/usage/ModelMark";
import { CustomRangePicker } from "@/components/usage/CustomRangePicker";
import { fill } from "@/i18n";
import { RANGE_PRESETS, fmtCustomRangeLabel } from "@/lib/time-range";
import { patchFilterPrefs } from "@/lib/filter-prefs";

const RANGE_KEYS = RANGE_PRESETS;

/** Label shown on the range trigger button. */
function rangeTriggerLabel(t, range, customFrom, customTo, liveEnd) {
  if (range !== "custom") {
    const preset = RANGE_KEYS.find((r) => r.value === range);
    return preset ? t(preset.labelKey) : t("range7d");
  }
  const formatted = fmtCustomRangeLabel(customFrom, customTo, {
    liveEnd,
    nowLabel: t("customRangeNow"),
  });
  return formatted || t("rangeCustom");
}

/**
 * Insights top filter strip: tool / device / range / workspace / model,
 * day chip, clear, sync, CSV export.
 */
export function UsageFilterBar({
  t,
  locale = "zh",
  range,
  setRange,
  customFrom,
  customTo,
  liveEnd,
  setCustomRange,
  toolsSel,
  devicesSel,
  workspacesSel,
  modelsSel,
  setFilterPrefs,
  availableTools = [],
  byTool = [],
  usageTools = [],
  usageModels = [],
  statsModels = [],
  modelOptions = [],
  devices = [],
  syncInfo = {},
  storeEnabled,
  wsOptions = [],
  wsName,
  dayFilter,
  setDayFilter,
  wsActive,
  modelActive,
  syncing,
  onSync,
  onExportCsv,
  canExport,
}) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const pickerRef = useRef(null);
  const triggerRef = useRef(null);

  // Close picker on outside click or Escape key
  useEffect(() => {
    if (!pickerOpen) return undefined;
    const onDown = (e) => {
      if (
        pickerRef.current &&
        !pickerRef.current.contains(e.target) &&
        triggerRef.current &&
        !triggerRef.current.contains(e.target)
      ) {
        setPickerOpen(false);
      }
    };
    const onKey = (e) => {
      if (e.key === "Escape") setPickerOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [pickerOpen]);

  const handlePickerConfirm = ({ from, to, liveEnd: live }) => {
    setPickerOpen(false);
    setCustomRange?.({ from, to, liveEnd: live });
  };

  const triggerLabel = rangeTriggerLabel(t, range, customFrom, customTo, liveEnd);

  return (
    <div className="mb-4 flex flex-wrap items-center gap-2 relative">
      {availableTools.length > 0 ? (
        <FilterMultiSelect
          allLabel={t("toolAll")}
          ariaLabel={t("tool")}
          clearLabel={t("filterClear")}
          triggerClassName="w-[180px]"
          value={toolsSel}
          onChange={(tools) => setFilterPrefs(patchFilterPrefs({ tools }))}
          options={availableTools.map((x) => {
            const row = (usageTools || byTool || []).find((r) => (r.id || r.tool) === x.id);
            return {
              value: x.id,
              label: x.label,
              icon: <ProviderMark tool={x.id} label={x.label} color={x.color} size={14} />,
              tokens: row?.totalTokens,
            };
          })}
        />
      ) : null}

      {syncInfo.enabled && devices.length > 0 ? (
        <FilterMultiSelect
          allLabel={t("homeDeviceAll")}
          ariaLabel={t("device")}
          clearLabel={t("filterClear")}
          triggerClassName="w-[160px]"
          value={devicesSel}
          onChange={(next) => setFilterPrefs(patchFilterPrefs({ devices: next }))}
          options={[
            { value: "local", label: t("deviceLocal") },
            ...devices.filter((d) => d.peer).map((d) => ({ value: d.id, label: d.label })),
          ]}
        />
      ) : null}

      {/* Range trigger button */}
      <div className="relative" ref={triggerRef}>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className={
            "h-8 gap-1.5 px-2.5 text-xs font-normal " +
            (range === "custom"
              ? "border-primary/60 bg-accent font-medium text-accent-foreground hover:bg-accent/80 hover:text-accent-foreground"
              : "")
          }
          onClick={() => setPickerOpen((v) => !v)}
          aria-label={t("filterRange")}
          aria-expanded={pickerOpen}
        >
          <CalendarIcon className="h-3.5 w-3.5 shrink-0 opacity-70" aria-hidden />
          <span className="num">{triggerLabel}</span>
          <ChevronDown className="h-3.5 w-3.5 shrink-0 opacity-60" aria-hidden />
        </Button>

        {pickerOpen ? (
          <div ref={pickerRef} className="absolute left-0 top-[calc(100%+4px)] z-50">
            <CustomRangePicker
              t={t}
              locale={locale}
              range={range}
              customFrom={customFrom}
              customTo={customTo}
              liveEnd={liveEnd}
              onQuickPreset={(v) => {
                setRange(v);
                setPickerOpen(false);
              }}
              onConfirm={handlePickerConfirm}
              onCancel={() => setPickerOpen(false)}
            />
          </div>
        ) : null}
      </div>

      {storeEnabled ? (
        <>
          <FilterMultiSelect
            allLabel={t("wsAll")}
            ariaLabel={t("filterWorkspace")}
            clearLabel={t("filterClear")}
            searchPlaceholder={t("filterSearch")}
            triggerClassName="w-[200px]"
            searchable
            value={workspacesSel}
            onChange={(workspaces) => setFilterPrefs(patchFilterPrefs({ workspaces }))}
            options={wsOptions.map((w) => {
              const peer = w.scope === "peer" || String(w.workspaceKey || "").startsWith("peer:");
              const peerName =
                w.device ||
                (Array.isArray(w.devices) && w.devices.length ? w.devices.filter(Boolean).join(" · ") : null);
              const localName =
                syncInfo?.deviceName ||
                syncInfo?.device ||
                devices.find((d) => d.id === "local" && d.label && d.label !== t("deviceLocal"))?.label ||
                t("deviceLocal");
              return {
                value: w.workspaceKey,
                label: wsName(w.workspaceKey),
                meta: peer ? peerName || t("devicePeer") : localName,
                tokens: w.totalTokens,
              };
            })}
          />
          <FilterMultiSelect
            allLabel={t("allModels")}
            ariaLabel={t("filterModel")}
            clearLabel={t("filterClear")}
            searchPlaceholder={t("filterSearch")}
            triggerClassName="w-[200px]"
            searchable
            value={modelsSel}
            onChange={(models) => setFilterPrefs(patchFilterPrefs({ models }))}
            options={modelOptions.map((m) => {
              const row = (usageModels || statsModels || []).find((r) => r.model === m);
              return {
                value: m,
                label: m,
                icon: <ModelMark model={m} size={14} />,
                tokens: row?.totalTokens,
              };
            })}
          />
        </>
      ) : null}

      {dayFilter ? (
        <Button
          variant="secondary"
          size="sm"
          className="gap-1.5"
          onClick={() => setDayFilter(null)}
          title={t("clearDayFilter")}
        >
          {fill(t("dayFilterChip"), { d: String(dayFilter).slice(5) })}
          <span aria-hidden>×</span>
        </Button>
      ) : null}

      {wsActive || modelActive || dayFilter || toolsSel.length || devicesSel.length ? (
        <Button
          variant="ghost"
          size="sm"
          className="text-muted-foreground"
          onClick={() => {
            setFilterPrefs(patchFilterPrefs({ tools: [], devices: [], workspaces: [], models: [] }));
            setDayFilter(null);
          }}
        >
          {t("clearFilters")}
        </Button>
      ) : null}

      <div className="flex-1" />

      {syncInfo.enabled ? (
        <Button
          variant="ghost"
          size="sm"
          className="text-muted-foreground"
          disabled={syncing}
          onClick={onSync}
        >
          {syncing ? t("syncing") : t("syncNow")}
        </Button>
      ) : null}

      <Button
        variant="secondary"
        size="sm"
        className="text-xs"
        disabled={!canExport}
        onClick={onExportCsv}
      >
        {t("exportCsv")}
      </Button>
    </div>
  );
}

