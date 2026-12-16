import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import type {
  Currency,
  ModelRow,
  RangePreset,
  ToolRow,
  UsageFilterParams,
  UsageMeta,
  UsageQueryResponse,
  WorkspaceRow,
} from "../types";
import {
  fetchJson,
  fetchUsageQuery,
  fetchWorkspaceAliases,
  isToolHiddenInActiveDevices,
  registerHiddenCachePruner,
  resolveActiveDevices,
  saveWorkspaceAliases,
} from "../lib/api";
import { RANGE_OPTIONS, SegmentedTabs } from "../components/SegmentedControl";
import { FilterDropdown } from "../components/FilterDropdown";
import { QuotaConsumptionSection } from "../components/quota/QuotaConsumptionSection";
import { useQuotaConsumption } from "../hooks/useQuotaConsumption";
import { CopyFilterButton } from "./CopyFilterButton";
import {
  computeCacheHitRate,
  downloadCsv,
  fmtInt,
  fmtMoney,
  fmtPct,
  fmtTokensCompact,
  formatWorkspaceDevices,
  toolColor,
} from "../lib/format";
import { Button } from "../components/Button";
import { HoverCard } from "../components/HoverCard";
import "./usageLayout.css";
import { ProviderMark } from "../components/ProviderMark";
import { ModelMark } from "../components/ModelMark";
import { RangePicker, fmtCustomRangeLabel, type CustomRangeBounds } from "../components/RangePicker";
import { ActivityHeatmap } from "../components/ActivityHeatmap";
import { TokenShareBar } from "../components/TokenShareBar";
import { computeCardPaceMetrics } from "../lib/visualStats";
import { TrendAreaChart } from "../components/TrendAreaChart";
import { InsightTables } from "../components/InsightTables";
import {
  IconCheck,
  IconChevronDown,
  IconClose,
  IconDownload,
  IconEdit,
  IconFolder,
  IconRefresh,
} from "../components/Icons";

import type { SharedQueryScope } from "../lib/routing";

const ModelDetailModal = lazy(() =>
  import("../components/ModelDetailModal").then((m) => ({ default: m.ModelDetailModal })),
);

interface InsightsPageProps {
  meta: UsageMeta | null;
  currency: Currency;
  fxRate: number;
  revision: string;
  device?: string;
  devicePicker: ReactNode;
  queryScope: SharedQueryScope;
  onUpdateScope: (patch: Partial<SharedQueryScope>) => void;
  onCopyFilterLink: () => void;
  linkCopied: boolean;
  initialDay: string | null;
  initialDrilldown: Partial<UsageFilterParams> | null;
  onClearInitialDay: () => void;
  onClearDrilldown: () => void;
  onUiSettingsChanged: () => void;
  onOpenQuota?: () => void;
}

type TrendDimension = "model" | "tool";

const TREND_DIM_OPTIONS: { value: TrendDimension; label: string }[] = [
  { value: "model", label: "按模型" },
  { value: "tool", label: "按工具" },
];

const WS_COLLAPSED_COUNT = 6;

type QueryResult = { key: string; data: UsageQueryResponse };

const insightsPageStore: {
  main: QueryResult | null;
  heatmap: QueryResult | null;
  facets: { key: string; tools: ToolRow[]; workspaces: WorkspaceRow[]; models: ModelRow[] } | null;
} = { main: null, heatmap: null, facets: null };
let insightsPageMounted = 0;

registerHiddenCachePruner(() => insightsPageMounted > 0, () => {
  insightsPageStore.main = null;
  insightsPageStore.heatmap = null;
  insightsPageStore.facets = null;
});

export function InsightsPage({
  meta,
  currency,
  fxRate,
  revision,
  device,
  devicePicker,
  queryScope,
  onUpdateScope,
  onCopyFilterLink,
  linkCopied,
  initialDay,
  initialDrilldown,
  onClearInitialDay,
  onClearDrilldown,
  onUiSettingsChanged,
  onOpenQuota,
}: InsightsPageProps) {
  const range = queryScope.range;
  const customFrom = queryScope.customFrom;
  const customTo = queryScope.customTo;
  const liveEnd = queryScope.liveEnd;
  const toolsSel = queryScope.tools;
  const setToolsSel = (tools: string[]) => onUpdateScope({ tools });

  const [selectedDay, setSelectedDay] = useState<string | null>(initialDay);
  const [selectedBucket, setSelectedBucket] = useState<{
    from: number;
    to: number;
    label: string;
  } | null>(null);
  const [focusLogsSignal, setFocusLogsSignal] = useState(0);
  const [workspacesSel, setWorkspacesSel] = useState<string[]>([]);
  const [modelsSel, setModelsSel] = useState<string[]>([]);
  const [sessionFilter, setSessionFilter] = useState<{
    session: string;
    sessionScope?: string;
  } | null>(null);
  const [trendDim, setTrendDim] = useState<TrendDimension>(() => {
    try {
      const saved = localStorage.getItem("dm_trend_dim");
      if (saved === "tool" || saved === "model") return saved;
    } catch {
      /* ignore */
    }
    return "model";
  });

  const [workspaceOpen, setWorkspaceOpen] = useState(false);
  const [wsExpanded, setWsExpanded] = useState(false);
  const [editingWsKey, setEditingWsKey] = useState<string | null>(null);
  const [editingWsName, setEditingWsName] = useState("");
  const [savingRename, setSavingRename] = useState(false);
  const [renameError, setRenameError] = useState(false);
  const [selectedModel, setSelectedModel] = useState<ModelRow | null>(null);

  const [main, setMain] = useState(insightsPageStore.main);
  const [day, setDay] = useState<QueryResult | null>(null);
  const [heatmap, setHeatmap] = useState(insightsPageStore.heatmap);
  const [facetResult, setFacetResult] = useState(insightsPageStore.facets);
  const [error, setError] = useState<string | null>(null);
  const [syncingNow, setSyncingNow] = useState(false);
  const [manualSyncNonce, setManualSyncNonce] = useState(0);

  useEffect(() => {
    insightsPageMounted += 1;
    return () => {
      insightsPageMounted = Math.max(0, insightsPageMounted - 1);
    };
  }, []);

  useEffect(() => {
    if (initialDay) {
      setSelectedDay(initialDay);
      setSelectedBucket(null);
    }
  }, [initialDay]);

  useEffect(() => {
    if (!initialDrilldown) return;
    const scopePatch: Partial<SharedQueryScope> = {};
    if (initialDrilldown.range && initialDrilldown.range !== "custom") {
      scopePatch.range = initialDrilldown.range;
      scopePatch.customFrom = null;
      scopePatch.customTo = null;
      scopePatch.liveEnd = false;
    }
    if (initialDrilldown.from != null) {
      scopePatch.range = "custom";
      scopePatch.customFrom = initialDrilldown.from;
      scopePatch.customTo = initialDrilldown.to ?? null;
      scopePatch.liveEnd = initialDrilldown.to == null;
    }
    if (initialDrilldown.tool !== undefined) {
      scopePatch.tools = initialDrilldown.tool
        ? initialDrilldown.tool.split(",").filter(Boolean)
        : [];
    }
    if (initialDrilldown.device) {
      scopePatch.devices = initialDrilldown.device === "all" ? [] : initialDrilldown.device.split(",");
    }
    if (Object.keys(scopePatch).length > 0) {
      onUpdateScope(scopePatch);
    }
    setSelectedDay(initialDrilldown.day ?? null);
    setSelectedBucket(null);
    setWorkspacesSel(
      initialDrilldown.workspace ? initialDrilldown.workspace.split(",").filter(Boolean) : [],
    );
    setModelsSel(initialDrilldown.model ? initialDrilldown.model.split(",").filter(Boolean) : []);
    setSessionFilter(
      initialDrilldown.session
        ? { session: initialDrilldown.session, sessionScope: initialDrilldown.sessionScope }
        : null,
    );
    setFocusLogsSignal((n) => n + 1);
    onClearDrilldown();
  }, [initialDrilldown, onClearDrilldown, onUpdateScope]);

  const setRange = (next: Exclude<RangePreset, "custom">) => {
    onUpdateScope({ range: next, customFrom: null, customTo: null, liveEnd: false });
    setSelectedDay(null);
    setSelectedBucket(null);
    onClearInitialDay();
  };

  const handleApplyCustom = (bounds: CustomRangeBounds) => {
    onUpdateScope({
      range: "custom",
      customFrom: bounds.from,
      customTo: bounds.to,
      liveEnd: bounds.liveEnd,
    });
    setSelectedDay(null);
    setSelectedBucket(null);
    onClearInitialDay();
  };

  const changeTrendDim = (next: TrendDimension) => {
    setTrendDim(next);
    try {
      localStorage.setItem("dm_trend_dim", next);
    } catch {
      /* ignore */
    }
  };

  const activeDevices = useMemo(() => resolveActiveDevices(device, meta), [device, meta]);
  const multiDevice = activeDevices.length > 1 || activeDevices[0] !== "local";
  const effectiveTool = toolsSel.length > 0 ? toolsSel.join(",") : undefined;
  const wsParam = workspacesSel.length > 0 ? workspacesSel.join(",") : undefined;
  const modelParam = modelsSel.length > 0 ? modelsSel.join(",") : undefined;

  const mainFilter: UsageFilterParams = useMemo(
    () => ({
      range,
      from: range === "custom" ? customFrom ?? undefined : undefined,
      to: range === "custom" && !liveEnd ? customTo ?? undefined : undefined,
      tool: effectiveTool,
      device,
      workspace: wsParam,
      model: modelParam,
      session: sessionFilter?.session,
      sessionScope: sessionFilter?.sessionScope,
    }),
    [range, customFrom, customTo, liveEnd, effectiveTool, device, wsParam, modelParam, sessionFilter],
  );

  const tableFilter: UsageFilterParams = useMemo(() => {
    if (selectedBucket) {
      return {
        ...mainFilter,
        range: "custom",
        day: undefined,
        from: selectedBucket.from,
        to: selectedBucket.to,
      };
    }
    return selectedDay
      ? { ...mainFilter, range: "all", day: selectedDay, from: undefined, to: undefined }
      : mainFilter;
  }, [mainFilter, selectedDay, selectedBucket]);

  const queryKey = JSON.stringify(mainFilter);
  const tableKey = JSON.stringify(tableFilter);
  const heatmapKey = JSON.stringify([effectiveTool, device, wsParam, modelParam]);
  const facetKey = JSON.stringify([range, customFrom, customTo, liveEnd, device]);
  const { range: quotaRange, day: quotaDay, from: quotaFrom, to: quotaTo } = tableFilter;
  const data = main?.key === queryKey ? main.data : null;
  const dayData = day?.key === tableKey ? day.data : null;
  const heatmapData = heatmap?.key === heatmapKey ? heatmap.data : null;
  const facets = facetResult?.key === facetKey ? facetResult : { tools: [], workspaces: [], models: [] };
  const quotaConsumption = useQuotaConsumption({
    device,
    range: quotaRange,
    day: quotaDay,
    from: quotaFrom,
    to: quotaTo,
    revision: `${revision}:${manualSyncNonce}`,
  });
  const [loading, setLoading] = useState(!data);
  const rangeSessions = data?.sessions;
  const sessionLabel = rangeSessions?.includesPeers || !multiDevice ? "会话" : "本机会话";

  // Main insights query
  useEffect(() => {
    const controller = new AbortController();
    setLoading(insightsPageStore.main?.key !== queryKey);
    setError(null);
    fetchUsageQuery({ ...mainFilter, prev: range !== "all" }, controller.signal)
      .then((res) => {
        if (!controller.signal.aborted) {
          insightsPageStore.main = { key: queryKey, data: res };
          setMain(insightsPageStore.main);
          setLoading(false);
        }
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) {
          setError(err instanceof Error ? err.message : "加载洞察数据失败");
          setLoading(false);
        }
      });
    return () => controller.abort();
  }, [mainFilter, queryKey, revision, manualSyncNonce]);

  const hasDrilldown = Boolean(selectedDay || selectedBucket);

  // Day / hourly-bucket drill-down query for bottom tables when clicking a chart point
  useEffect(() => {
    if (!hasDrilldown) {
      setDay(null);
      return undefined;
    }
    const controller = new AbortController();
    fetchUsageQuery(tableFilter, controller.signal)
      .then((res) => {
        if (!controller.signal.aborted) setDay({ key: tableKey, data: res });
      })
      .catch(() => {
        /* ignore */
      });
    return () => controller.abort();
  }, [hasDrilldown, tableFilter, tableKey, revision, manualSyncNonce]);

  // 90-day heatmap query (fixed 90d window like GitHub activity chart) + dropdown facet counts
  useEffect(() => {
    const controller = new AbortController();
    const heatParams = {
      range: "90d" as const,
      tool: effectiveTool,
      device,
      workspace: wsParam,
      model: modelParam,
    };
    fetchUsageQuery(heatParams, controller.signal)
      .then((res) => {
        if (!controller.signal.aborted) {
          insightsPageStore.heatmap = { key: heatmapKey, data: res };
          setHeatmap(insightsPageStore.heatmap);
        }
      })
      .catch(() => {
        /* ignore */
      });

    fetchUsageQuery(
      {
        range,
        from: range === "custom" ? customFrom ?? undefined : undefined,
        to: range === "custom" && !liveEnd ? customTo ?? undefined : undefined,
        device,
        tool: undefined,
      },
      controller.signal,
    )
      .then((res) => {
        if (!controller.signal.aborted) {
          const nextFacets = { key: facetKey, tools: res.tools, workspaces: res.workspaces, models: res.models };
          insightsPageStore.facets = nextFacets;
          setFacetResult(nextFacets);
        }
      })
      .catch(() => {
        /* ignore */
      });
    return () => controller.abort();
  }, [range, customFrom, customTo, liveEnd, effectiveTool, device, wsParam, modelParam, heatmapKey, facetKey, revision, manualSyncNonce]);

  const toolOptions = useMemo(() => {
    const byId = new Map(facets.tools.map((r) => [r.tool, r]));
    return (meta?.tools ?? [])
      .filter(
        (item) =>
          !isToolHiddenInActiveDevices(meta?.hiddenTools, item.id, activeDevices) ||
          toolsSel.includes(item.id),
      )
      .map((item) => ({
        value: item.id,
        label: item.label,
        icon: <ProviderMark tool={item.id} label={item.label} size={14} />,
        tokens: byId.get(item.id)?.totalTokens,
      }));
  }, [meta, facets.tools, toolsSel, activeDevices]);

  const deviceLabelMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const dev of meta?.devices ?? []) {
      map.set(dev.id, dev.id === "local" ? "本机" : dev.label);
    }
    return map;
  }, [meta?.devices]);

  const workspaceOptions = useMemo(() => {
    return [...facets.workspaces]
      .sort((a, b) => b.totalTokens - a.totalTokens)
      .map((ws) => {
        const deviceLabels = formatWorkspaceDevices(ws.devices, deviceLabelMap);
        const pathHint =
          ws.resolvedKey ||
          (ws.workspaceKey !== "__unknown__" && !ws.workspaceKey.startsWith("peer:")
            ? ws.workspaceKey
            : undefined);
        const metaText = [deviceLabels.join(" / "), pathHint].filter(Boolean).join(" · ");
        return {
          value: ws.workspaceKey,
          label: ws.workspaceName || ws.workspaceKey,
          meta: metaText || undefined,
          tokens: ws.totalTokens,
        };
      });
  }, [facets.workspaces, deviceLabelMap]);

  const modelOptions = useMemo(() => {
    return [...facets.models]
      .sort((a, b) => b.totalTokens - a.totalTokens)
      .map((m) => ({
        value: m.model,
        label: m.modelDisplay || m.model,
        icon: <ModelMark model={m.model} label={m.modelDisplay} size={14} />,
        tokens: m.totalTokens,
      }));
  }, [facets.models]);

  const hasFilters =
    toolsSel.length > 0 ||
    workspacesSel.length > 0 ||
    modelsSel.length > 0 ||
    Boolean(selectedDay) ||
    Boolean(selectedBucket) ||
    Boolean(sessionFilter);

  const clearAllFilters = () => {
    setToolsSel([]);
    setWorkspacesSel([]);
    setModelsSel([]);
    setSelectedDay(null);
    setSelectedBucket(null);
    setSessionFilter(null);
    onClearInitialDay();
  };

  const commitWorkspaceRename = async (wsKey: string) => {
    if (savingRename) return;
    const trimmed = editingWsName.trim();
    setSavingRename(true);
    setRenameError(false);
    try {
      const current = await fetchWorkspaceAliases();
      const next = { ...(current.aliases ?? {}) };
      if (trimmed) next[wsKey] = trimmed;
      else delete next[wsKey];
      await saveWorkspaceAliases(next);
      setEditingWsKey(null);
      onUiSettingsChanged();
    } catch {
      setRenameError(true);
    } finally {
      setSavingRename(false);
    }
  };

  const rankedTools = useMemo(() => {
    return [...(data?.tools ?? [])]
      .filter((r) => r.totalTokens > 0 || r.costCny > 0 || r.credits > 0)
      .sort((a, b) => b.totalTokens - a.totalTokens);
  }, [data]);

  const totalTokens = data?.totals.totalTokens ?? 0;
  const paceSummary = useMemo(
    () =>
      data
        ? computeCardPaceMetrics({
            range: range === "custom" ? "all" : range,
            totals: data.totals,
            daily: data.daily,
          })
        : null,
    [data, range],
  );
  const totalSessions = useMemo(() => {
    if (!rangeSessions) return 0;
    if (toolsSel.length > 0) {
      return toolsSel.reduce((sum, id) => sum + (rangeSessions.byTool[id] ?? 0), 0);
    }
    return rangeSessions.total;
  }, [rangeSessions, toolsSel]);

  // Adaptive trend chart directly from backend `data.trend` (1h / 2h / 3h / 1d for both tools & models)
  const trendBundle = useMemo(() => {
    const trend = data?.trend;
    if (trend && trend.labels.length > 0) {
      return {
        granularity: trend.granularity,
        bucketMs: trend.bucketMs,
        labels: trend.labels,
        rawDates: trend.rawDates,
        bucketStarts: trend.bucketStarts,
        begunHours: trend.begunHours,
        hourAverage: trend.hourAverage,
        hourAverageCost: trend.hourAverageCost,
        series: trendDim === "model" ? trend.byModel : trend.byTool,
      };
    }
    const src = trendDim === "model" ? data?.dailyByModel : data?.dailyByTool;
    const allDates = src?.dates ?? [];
    const sliceStart = Math.max(0, allDates.length - 90);
    const rawDates = allDates.slice(sliceStart);
    const series = (src?.series ?? []).map((s) => ({
      ...s,
      values: s.values.slice(sliceStart),
      valuesCost: s.valuesCost.slice(sliceStart),
    }));
    return {
      granularity: "1d" as const,
      bucketMs: 86_400_000,
      labels: rawDates.map((d) => d.slice(5)),
      rawDates,
      bucketStarts: undefined,
      begunHours: undefined,
      hourAverage: undefined,
      hourAverageCost: undefined,
      series,
    };
  }, [data, trendDim]);

  const trendSubtitle =
    trendBundle.granularity === "1h"
      ? "按 1 小时聚合（点击时段筛选下方日志）"
      : trendBundle.granularity === "2h"
        ? "按 2 小时聚合（点击时段筛选下方日志）"
        : trendBundle.granularity === "3h"
          ? "按 3 小时聚合（点击时段筛选下方日志）"
          : "按日聚合（图窗上限近 90 天，默认非堆叠展示）";

  // Keep alternatives available for multi-select when only the workspace filter changes.
  const workspaceRows = effectiveTool || modelParam || sessionFilter ? data?.workspaces : facets.workspaces;
  const sortedWorkspaces = useMemo(
    () => [...(workspaceRows ?? [])].sort((a, b) => b.totalTokens - a.totalTokens),
    [workspaceRows],
  );
  const wsTotalTokens = useMemo(
    () => sortedWorkspaces.reduce((sum, w) => sum + w.totalTokens, 0) || 1,
    [sortedWorkspaces],
  );
  const visibleWorkspaces = wsExpanded
    ? sortedWorkspaces
    : sortedWorkspaces.filter((ws, idx) => idx < WS_COLLAPSED_COUNT || workspacesSel.includes(ws.workspaceKey));

  const rangeDisplayLabel =
    range === "custom"
      ? fmtCustomRangeLabel(customFrom, customTo, liveEnd)
      : RANGE_OPTIONS.find((r) => r.value === range)?.label ?? "近 30 天";

  const activeTableTools = hasDrilldown ? dayData?.tools ?? [] : data?.tools ?? [];
  const activeTableModels = hasDrilldown ? dayData?.models ?? [] : data?.models ?? [];

  const exportCsv = () => {
    const rows = activeTableModels.map((m) => [
      m.modelDisplay || m.model,
      m.model,
      (m.tools ?? []).join(","),
      m.requests,
      m.totalTokens,
      m.inputOther,
      m.output,
      m.inputCacheRead,
      m.inputCacheCreation,
      (computeCacheHitRate(m) * 100).toFixed(1) + "%",
      m.costCny.toFixed(4),
    ]);
    downloadCsv(
      `tokenpulse-insights-${selectedDay || range}.csv`,
      ["模型", "原始模型", "工具", "请求数", "总Token", "新增输入", "输出", "缓存读取", "缓存写入", "缓存命中率", "费用(CNY)"],
      rows,
    );
  };

  return (
    <div className="tp-usage-layout space-y-4">
      <div className="tp-insights-toolbar flex items-center gap-2">
        <FilterDropdown
          allLabel="全部工具"
          ariaLabel="筛选工具"
          value={toolsSel}
          onChange={setToolsSel}
          options={toolOptions}
        />
        {devicePicker}

        <RangePicker
          range={range}
          customFrom={customFrom}
          customTo={customTo}
          liveEnd={liveEnd}
          onSelectPreset={setRange}
          onApplyCustom={handleApplyCustom}
        />

        <FilterDropdown
          allLabel="全部工作区"
          ariaLabel="筛选工作区"
          searchable
          searchPlaceholder="搜索工作区…"
          value={workspacesSel}
          onChange={setWorkspacesSel}
          options={workspaceOptions}
        />

        <FilterDropdown
          allLabel="全部模型"
          ariaLabel="筛选模型"
          searchable
          searchPlaceholder="搜索模型…"
          value={modelsSel}
          onChange={setModelsSel}
          options={modelOptions}
        />

        <div className="tp-usage-actions ml-auto flex shrink-0 items-center gap-2">
          {hasFilters ? (
            <Button onClick={clearAllFilters} title="清除筛选" aria-label="清除筛选">
              <IconClose size={14} />
              <span className="tp-action-label">清除筛选</span>
            </Button>
          ) : null}
          {(meta?.devices?.length ?? 0) > 1 && !meta?.readOnly ? (
            <Button
              variant="surface"
              title={syncingNow ? "同步中…" : "立即同步"}
              aria-label={syncingNow ? "同步中…" : "立即同步"}
              disabled={syncingNow}
              onClick={() => {
                setSyncingNow(true);
                setError(null);
                void (async () => {
                  try {
                    const remoteRes = await fetchJson<{ peers?: unknown[] }>(
                      "/api/remote-node/sync-summaries",
                      { method: "POST" },
                    );
                    const hasRemotePeers = (remoteRes?.peers?.length ?? 0) > 0;
                    if (!hasRemotePeers) {
                      await fetchJson("/api/sync", { method: "POST" });
                    } else {
                      await fetchJson("/api/sync", { method: "POST" }).catch(() => null);
                    }
                    setManualSyncNonce((n) => n + 1);
                  } catch (err: unknown) {
                    setError(err instanceof Error ? `触发同步失败：${err.message}` : "触发同步失败");
                  } finally {
                    window.setTimeout(() => setSyncingNow(false), 600);
                  }
                })();
              }}
            >
              <IconRefresh size={14} className={syncingNow ? "icon-spin" : ""} />
              <span className="tp-action-label">{syncingNow ? "同步中…" : "立即同步"}</span>
            </Button>
          ) : null}
          <CopyFilterButton copied={linkCopied} onCopy={onCopyFilterLink} />
          <Button
            variant="surface"
            onClick={exportCsv}
            disabled={activeTableModels.length === 0}
            title="导出 CSV"
            aria-label="导出 CSV"
          >
            <IconDownload size={14} />
            <span className="tp-action-label">导出 CSV</span>
          </Button>
        </div>
      </div>

      {error ? (
        <div role="alert" className="rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-xs text-destructive">
          查询失败：{error}
        </div>
      ) : null}

      <section className="tp-well p-4">
        <div className="tp-usage-summary">
          <div className="tp-summary-left flex min-w-0 flex-col gap-4">
            <div>
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-[13px] font-semibold text-foreground">用量概况</h2>
                <span className="t-caption num">{rangeDisplayLabel}</span>
              </div>
              <div className="mt-2.5 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1.5">
                <div className="flex flex-wrap items-baseline gap-2">
                  {loading && !data ? (
                    <span className="skeleton inline-block h-8 w-40" />
                  ) : (
                    <>
                      <span className="num text-[32px] font-semibold leading-none tracking-[-0.03em] text-foreground">
                        {fmtTokensCompact(totalTokens)}
                      </span>
                      <span className="text-[13px] font-medium text-muted-foreground">Token</span>
                    </>
                  )}
                  {data?.previousTotals && data.previousTotals.totalTokens > 0
                    ? (() => {
                        const prevTokens = data.previousTotals.totalTokens;
                        const diffPct = ((totalTokens - prevTokens) / prevTokens) * 100;
                        const isUp = diffPct >= 0;
                        return (
                          <span
                            title="对比上一等长周期 Token 总量"
                            className={`num self-center rounded-full px-[7px] py-[2px] text-[11px] font-semibold ${
                              isUp
                                ? "bg-warning/15 text-warning"
                                : "bg-success/15 text-success"
                            }`}
                          >
                            {isUp ? "▲" : "▼"} {Math.abs(diffPct).toFixed(1)}%
                          </span>
                        );
                      })()
                    : null}
                </div>
                <span className="t-caption num">
                  平均{" "}
                  <strong className="font-medium text-foreground">
                    {paceSummary?.tokensPerRequest != null
                      ? fmtTokensCompact(paceSummary.tokensPerRequest)
                      : "—"}
                  </strong>{" "}
                  Token / 请求
                </span>
              </div>
            </div>

            <div className="tp-summary-stats">
              <div className="tp-summary-stat">
                <div className="t-caption">估算费用</div>
                <div className="num mt-0.5 truncate text-[15px] font-semibold text-foreground">
                  {fmtMoney(data?.totals.costCny, currency, fxRate)}
                </div>
              </div>
              <div className="tp-summary-stat">
                <div className="t-caption">缓存节省</div>
                <div className="num mt-0.5 truncate text-[15px] font-semibold text-foreground">
                  {fmtMoney(data?.totals.cacheSavedCny, currency, fxRate)}
                </div>
              </div>
              <div className="tp-summary-stat">
                <div className="t-caption">请求</div>
                <div className="num mt-0.5 truncate text-[15px] font-semibold text-foreground">
                  {fmtInt(data?.totals.requests ?? 0)}
                  {rangeSessions && totalSessions > 0 ? (
                    <span className="num t-micro ml-1 font-normal">
                      {fmtInt(totalSessions)} {sessionLabel}
                    </span>
                  ) : null}
                </div>
              </div>
              <div className="tp-summary-stat">
                <div className="t-caption">缓存命中</div>
                <div className="num mt-0.5 truncate text-[15px] font-semibold text-foreground">
                  {fmtPct(data ? computeCacheHitRate(data.totals) : 0)}
                </div>
              </div>
            </div>

            {data?.totals ? <TokenShareBar totals={data.totals} variant="compact" /> : null}

            <div className="min-w-0">
              {rankedTools.length > 0 ? (
                <div className="-mx-2 grid grid-cols-[repeat(auto-fill,minmax(min(100%,220px),1fr))] gap-x-6 gap-y-0.5">
                  {rankedTools.map((row) => {
                    const share = totalTokens > 0 ? row.totalTokens / totalTokens : 0;
                    const toolSessions = rangeSessions?.byTool?.[row.tool] ?? 0;
                    const caption = `${fmtPct(share)} · ${fmtMoney(row.costCny, currency, fxRate)} · 缓存 ${fmtPct(computeCacheHitRate(row))}`;
                    return (
                      <div
                        key={row.tool}
                        className="min-w-0 rounded-lg px-2 py-[7px] transition-colors hover:bg-foreground/[0.045]"
                      >
                        <div className="flex items-center justify-between gap-2.5">
                          <div className="flex min-w-0 items-center gap-[7px]">
                            <ProviderMark tool={row.tool} label={row.label} size={15} />
                            <span className="truncate text-[12.5px] font-medium text-foreground">
                              {row.label}
                            </span>
                            {toolSessions > 0 ? (
                              <span className="num whitespace-nowrap text-[11px] text-muted-foreground">
                                {fmtInt(toolSessions)} {sessionLabel}
                              </span>
                            ) : null}
                          </div>
                          <span className="num whitespace-nowrap text-[13px] font-semibold text-foreground">
                            {fmtTokensCompact(row.totalTokens)}
                          </span>
                        </div>
                        <div className="tp-well-sub mb-[5px] mt-[7px] h-[3px] w-full overflow-hidden rounded-full">
                          <div
                            className="h-full rounded-full"
                            style={{
                              width: `${share * 100}%`,
                              minWidth: share > 0 ? "3px" : undefined,
                              backgroundColor: toolColor(row.tool),
                            }}
                          />
                        </div>
                        <div className="t-micro num truncate" title={caption}>
                          {caption}
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : !loading ? (
                <div className="py-6 text-center text-xs text-muted-foreground">
                  所选范围内暂无用量记录
                </div>
              ) : null}
            </div>
          </div>

          <div className="tp-usage-heatmap">
            <ActivityHeatmap
              daily={heatmapData?.daily ?? []}
              days={90}
              currency={currency}
              fxRate={fxRate}
              selectedDate={selectedDay}
              onSelectDate={(d) => {
                setSelectedBucket(null);
                setSelectedDay(d);
                if (!d) onClearInitialDay();
              }}
            />
          </div>
        </div>
      </section>

      <QuotaConsumptionSection
        items={quotaConsumption.items}
        hiddenQuotaCards={quotaConsumption.hiddenQuotaCards}
        onOpenQuota={onOpenQuota}
      />

      {sortedWorkspaces.length > 0 ? (
        <details
          className="group tp-well px-4"
          open={workspaceOpen}
          onToggle={(event) => setWorkspaceOpen(event.currentTarget.open)}
        >
          <summary className="flex cursor-pointer list-none items-center gap-2 py-3 [&::-webkit-details-marker]:hidden">
            <IconFolder className="text-muted-foreground" />
            <span className="t-label num">各工作区用量（{sortedWorkspaces.length}）</span>
            <span className="t-caption num ml-auto">
              {workspacesSel.length ? `已选 ${workspacesSel.length} 个` : "按 Token 排序"}
            </span>
            <IconChevronDown className="text-muted-foreground transition-transform group-open:rotate-180" />
          </summary>
          <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,340px),1fr))] gap-x-6 pb-2">
            {visibleWorkspaces.map((ws) => {
              const share = ws.totalTokens / wsTotalTokens;
              const active = workspacesSel.includes(ws.workspaceKey);
              const editable = !meta?.readOnly && ws.workspaceKey !== "__unknown__";
              const isEditing = editable && editingWsKey === ws.workspaceKey;
              const deviceLabels = formatWorkspaceDevices(ws.devices, deviceLabelMap);
              const displayPath =
                ws.resolvedKey ||
                (ws.workspaceKey &&
                ws.workspaceKey !== "__unknown__" &&
                !ws.workspaceKey.startsWith("peer:")
                  ? ws.workspaceKey
                  : null);
              const name = ws.workspaceName || ws.workspaceKey;
              return (
                <div
                  key={ws.workspaceKey}
                  className={`group/ws grid min-w-0 items-center gap-x-2 gap-y-1.5 rounded-lg px-2 py-1.5 ${
                    meta?.readOnly
                      ? "grid-cols-[minmax(0,1fr)_auto_3rem]"
                      : "grid-cols-[minmax(0,1fr)_auto_3rem_24px]"
                  } ${
                    active ? "bg-accent text-accent-foreground" : "hover:bg-secondary/50"
                  }`}
                >
                  {isEditing ? (
                    <div className="col-span-full flex min-w-0 flex-wrap items-center gap-1.5">
                      <input
                        type="text"
                        autoFocus
                        spellCheck={false}
                        autoComplete="off"
                        readOnly={savingRename}
                        value={editingWsName}
                        onChange={(e) => {
                          setEditingWsName(e.target.value);
                          setRenameError(false);
                        }}
                        onKeyDown={(e) => {
                          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                          if (e.key === "Enter") void commitWorkspaceRename(ws.workspaceKey);
                          if (!savingRename && e.key === "Escape") setEditingWsKey(null);
                        }}
                        placeholder="输入本机别名（留空恢复默认）"
                        aria-label="工作区别名"
                        className="h-6 min-w-0 flex-1 rounded-lg border border-primary bg-input px-2 text-xs text-foreground"
                      />
                      <button
                        type="button"
                        onClick={() => void commitWorkspaceRename(ws.workspaceKey)}
                        disabled={savingRename}
                        aria-label="保存别名"
                        className="rounded-lg bg-primary p-1.5 text-primary-foreground"
                      >
                        <IconCheck size={12} />
                      </button>
                      <button
                        type="button"
                        onClick={() => setEditingWsKey(null)}
                        disabled={savingRename}
                        aria-label="取消编辑"
                        className="rounded-lg p-1.5 text-muted-foreground hover:text-foreground"
                      >
                        <IconClose size={12} />
                      </button>
                      {renameError && (
                        <span role="alert" className="w-full text-xs text-destructive">
                          工作区别名保存失败，请重试。
                        </span>
                      )}
                    </div>
                  ) : (
                    <>
                      <HoverCard
                        className="col-span-3 grid min-w-0 grid-cols-subgrid"
                        trigger={
                          <button
                            type="button"
                            aria-pressed={active}
                            onClick={() => setWorkspacesSel((selected) =>
                              selected.includes(ws.workspaceKey)
                                ? selected.filter((key) => key !== ws.workspaceKey)
                                : [...selected, ws.workspaceKey],
                            )}
                            className="col-span-3 grid h-6 min-w-0 grid-cols-subgrid items-center text-left text-xs"
                          >
                            <span className="flex min-w-0 items-center gap-2">
                              <span className="min-w-0 truncate font-medium">{name}</span>
                              {deviceLabels.length ? (
                                <span className="max-w-[40%] shrink-0 truncate rounded bg-secondary px-1.5 text-[10px] text-muted-foreground">
                                  {deviceLabels.join(" / ")}
                                </span>
                              ) : null}
                            </span>
                            <span className="num text-right">{fmtTokensCompact(ws.totalTokens)}</span>
                            <span className="num text-right text-muted-foreground">{fmtPct(share)}</span>
                          </button>
                        }
                        content={
                          <div className="space-y-1.5 break-words">
                            <div className="font-medium">{name}</div>
                            {displayPath ? <div className="break-all font-mono text-muted-foreground">{displayPath}</div> : null}
                            <div className="flex flex-wrap items-center gap-1.5">
                              {deviceLabels.join(" / ")}
                              {ws.tools?.map((id) => <ProviderMark key={id} tool={id} size={14} />)}
                            </div>
                            <div className="num">
                              {fmtMoney(ws.costCny, currency, fxRate)} · {fmtInt(ws.requests)} 请求
                            </div>
                          </div>
                        }
                      />
                      {editable ? (
                        <button
                          type="button"
                          aria-label={`编辑工作区别名 ${name}`}
                          title="编辑本机别名"
                          disabled={savingRename}
                          onClick={() => {
                            setRenameError(false);
                            setEditingWsKey(ws.workspaceKey);
                            setEditingWsName(ws.workspaceName || "");
                          }}
                          className="flex h-6 w-6 items-center justify-center rounded-[var(--control-inner-radius)] text-muted-foreground opacity-0 transition-opacity hover:text-foreground focus:opacity-100 group-focus-within/ws:opacity-100 group-hover/ws:opacity-100"
                        >
                          <IconEdit size={12} />
                        </button>
                      ) : !meta?.readOnly ? (
                        <span aria-hidden="true" className="h-6 w-6" />
                      ) : null}
                    </>
                  )}
                  <div aria-hidden="true" className="tp-well-sub col-span-full h-1 overflow-hidden rounded-full">
                    <div className="h-full rounded-full bg-primary/75" style={{ width: `${share * 100}%` }} />
                  </div>
                </div>
              );
            })}
          </div>
          {sortedWorkspaces.length > WS_COLLAPSED_COUNT ? (
            <div className="pb-3 text-center">
              <Button size="sm" className="num" onClick={() => setWsExpanded((expanded) => !expanded)}>
                {wsExpanded ? "收起" : `展开全部 (${sortedWorkspaces.length})`}
              </Button>
            </div>
          ) : null}
        </details>
      ) : null}

      <section className="tp-well p-4">
        <TrendAreaChart
          title="趋势图"
          subtitle={trendSubtitle}
          headerActions={
            <SegmentedTabs ariaLabel="趋势维度" value={trendDim} onChange={changeTrendDim} options={TREND_DIM_OPTIONS} />
          }
          labels={trendBundle.labels}
          rawDates={trendBundle.rawDates}
          granularity={trendBundle.granularity}
          begunHours={trendBundle.begunHours}
          hourAverage={trendBundle.hourAverage}
          hourAverageCost={trendBundle.hourAverageCost}
          series={trendBundle.series}
          metric="tokens"
          currency={currency}
          fxRate={fxRate}
          height={200}
          loading={loading && !data}
          pointClickHint={
            trendBundle.granularity === "1d" ? "点击筛选该日明细" : "点击筛选该时段请求日志"
          }
          onPointClick={(idx, rawDate) => {
            if (trendBundle.granularity === "1d" && rawDate) {
              setSelectedBucket(null);
              setSelectedDay((prev) => (prev === rawDate ? null : rawDate));
            } else if (trendBundle.bucketStarts?.[idx] != null) {
              const from = trendBundle.bucketStarts[idx]!;
              const to = from + trendBundle.bucketMs;
              const label = trendBundle.labels[idx] ?? "";
              setSelectedDay(null);
              setSelectedBucket((prev) =>
                prev?.from === from && prev?.to === to ? null : { from, to, label },
              );
              setFocusLogsSignal((n) => n + 1);
            }
          }}
        />
      </section>

      {hasDrilldown || sessionFilter ? (
        <div className="flex flex-wrap items-center gap-2">
          <span className="t-caption">明细筛选</span>
          {selectedDay ? (
            <Button
              active
              size="sm"
              onClick={() => {
                setSelectedDay(null);
                onClearInitialDay();
              }}
              title="点击清除单日筛选"
            >
              <span className="num">单日 {selectedDay.slice(5)}</span>
              <IconClose size={12} />
            </Button>
          ) : null}

          {selectedBucket ? (
            <Button
              active
              size="sm"
              onClick={() => setSelectedBucket(null)}
              title="点击清除时段筛选"
            >
              <span className="num">时段 {selectedBucket.label}</span>
              <IconClose size={12} />
            </Button>
          ) : null}

          {sessionFilter ? (
            <Button
              active
              size="sm"
              onClick={() => setSessionFilter(null)}
              className="max-w-[240px]"
              title={`精确会话钻取：${sessionFilter.session}（点击清除）`}
            >
              <span className="truncate font-mono">会话 {sessionFilter.session}</span>
              <IconClose size={12} className="shrink-0" />
            </Button>
          ) : null}
        </div>
      ) : null}
      <InsightTables
        meta={meta}
        currency={currency}
        fxRate={fxRate}
        revision={`${revision}:${manualSyncNonce}`}
        filter={tableFilter}
        tools={activeTableTools}
        models={activeTableModels}
        totalTokens={hasDrilldown ? dayData?.totals.totalTokens ?? 0 : totalTokens}
        loading={loading}
        focusLogsSignal={focusLogsSignal}
        onSelectModel={setSelectedModel}
      />
      {multiDevice ? (
        <p className="t-caption">
          多设备用量已合并汇总。「请求日志」包含本机与已连接对端设备近 7 天的逐笔请求明细，并标注设备来源。
          {data?.coverage?.status === "aggregate_only" ||
          data?.coverage?.status === "partial_requests" ||
          (!data?.coverage && data?.peerHourlyLimited)
            ? " 含对端日汇总补充，小时趋势仅包含可定位时间的逐笔数据。"
            : ""}
          {data?.coverage?.hasUnknownCost ? " 部分对端汇总缺少费用字段，金额仅供参考。" : ""}
        </p>
      ) : null}

      {/* Tool Call Events Distribution */}
      {data?.toolEvents && data.toolEvents.byName.length > 0 ? (
        <section className="tp-well p-4">
          <div className="mb-3 flex items-center justify-between gap-2">
            <div>
              <h2 className="t-label">高频工具调用分布</h2>
              <p className="t-caption">日志中记录的内置工具/函数调用频次</p>
            </div>
            <span className="t-caption num">共 {fmtInt(data.toolEvents.total)} 次调用</span>
          </div>
          <div className="grid gap-x-6 gap-y-2 sm:grid-cols-2 lg:grid-cols-3">
            {data.toolEvents.byName.slice(0, 15).map((ev) => {
              const maxCount = Math.max(1, data.toolEvents!.byName[0]?.count ?? 1);
              return (
                <div key={ev.name} className="space-y-1">
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="truncate font-mono text-foreground">{ev.name}</span>
                    <span className="num text-muted-foreground">{fmtInt(ev.count)}</span>
                  </div>
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-secondary/80">
                    <div
                      className="h-full rounded-full bg-primary/70"
                      style={{ width: `${Math.max((ev.count / maxCount) * 100, 2)}%` }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      ) : null}

      {selectedModel ? (
        <Suspense fallback={null}>
          <ModelDetailModal
            model={selectedModel}
            baseFilter={tableFilter}
            currency={currency}
            fxRate={fxRate}
            onClose={() => setSelectedModel(null)}
            onInspectRequests={() => {
              setModelsSel([selectedModel.model]);
              setFocusLogsSignal((n) => n + 1);
            }}
          />
        </Suspense>
      ) : null}
    </div>
  );
}
