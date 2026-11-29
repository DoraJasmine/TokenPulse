import React from "react";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { FilterMultiSelect } from "@/components/FilterMultiSelect";
import { ProviderMark } from "@/components/usage/ProviderMark";
import { ModelMark } from "@/components/usage/ModelMark";
import { fill } from "@/i18n";
import { RANGE_PRESETS } from "@/lib/time-range";
import { patchFilterPrefs } from "@/lib/filter-prefs";

const RANGE_KEYS = RANGE_PRESETS;

/**
 * Insights top filter strip: tool / device / range / workspace / model,
 * day chip, clear, sync, CSV export.
 */
export function UsageFilterBar({
  t,
  range,
  setRange,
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
  return (
    <div className="mb-4 flex flex-wrap items-center gap-2">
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

      <Select value={range} onValueChange={setRange}>
        <SelectTrigger className="w-[120px]" aria-label={t("filterRange")}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {RANGE_KEYS.map((r) => (
            <SelectItem key={r.value} value={r.value}>
              {t(r.labelKey)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>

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
