import React from "react";
import { RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { FilterCombobox } from "@/components/FilterCombobox";
import { ProviderMark } from "@/components/usage/ProviderMark";
import { ModelMark } from "@/components/usage/ModelMark";
import { RangePicker } from "@/components/usage/RangePicker";
import { fill } from "@/i18n";
import { patchFilterPrefs } from "@/lib/filter-prefs";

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
  syncStage = null,
  syncCancelling = false,
  onSync,
  onCancelSync,
  onExportCsv,
  canExport,
}) {
  return (
    <div className="mb-4 flex flex-wrap items-center gap-2">
      {availableTools.length > 0 ? (
        <FilterCombobox
          allLabel={t("toolAll")}
          ariaLabel={t("tool")}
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
        <FilterCombobox
          allLabel={t("homeDeviceAll")}
          ariaLabel={t("device")}
          triggerClassName="w-[160px]"
          value={devicesSel}
          onChange={(next) => setFilterPrefs(patchFilterPrefs({ devices: next }))}
          options={[
            { value: "local", label: t("deviceLocal") },
            ...devices.filter((d) => d.peer).map((d) => ({ value: d.id, label: d.label })),
          ]}
        />
      ) : null}

      <RangePicker
        t={t}
        locale={locale}
        range={range}
        customFrom={customFrom}
        customTo={customTo}
        liveEnd={liveEnd}
        setRange={setRange}
        setCustomRange={setCustomRange}
      />

      {storeEnabled ? (
        <>
          <FilterCombobox
            allLabel={t("wsAll")}
            ariaLabel={t("filterWorkspace")}
            triggerClassName="w-[200px]"
            searchable
            searchPlaceholder={t("filterSearchPlaceholder")}
            clearLabel={t("filterClear")}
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
          <FilterCombobox
            allLabel={t("allModels")}
            ariaLabel={t("filterModel")}
            triggerClassName="w-[200px]"
            searchable
            searchPlaceholder={t("filterSearchPlaceholder")}
            clearLabel={t("filterClear")}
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
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" disabled={syncing} onClick={onSync}>
            <RefreshCw className={cn("h-3.5 w-3.5", syncing && "icon-spin")} aria-hidden />
            {syncing
              ? syncStage
                ? fill(t("syncProgress"), {
                    stage: t(`syncStage_${syncStage.stage}`),
                    step: syncStage.step,
                    total: syncStage.total,
                  })
                : t("syncing")
              : t("syncNow")}
          </Button>
          {syncing && onCancelSync ? (
            <Button variant="ghost" size="sm" disabled={syncCancelling} onClick={onCancelSync}>
              {syncCancelling ? t("syncCancelling") : t("syncCancel")}
            </Button>
          ) : null}
        </div>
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
