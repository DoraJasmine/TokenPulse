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
import { fetchQuotaConsumption, type QuotaConsumptionItem } from "../lib/quota";
import {
  computeCacheHitRate,
  downloadCsv,
  fmtInt,
  fmtMoney,
  fmtPct,
  fmtTokensCompact,
  formatWorkspaceDevices,
  toolColor,
  CHART_FALLBACK_COLORS,
} from "../lib/format";
import { RANGE_OPTIONS, SegmentedTabs } from "../components/SegmentedControl";
import { FilterDropdown } from "../components/FilterDropdown";
import { PlanTierBadge } from "../components/PlanTierBadge";
import { ProviderMark } from "../components/ProviderMark";
import { ModelMark } from "../components/ModelMark";
import { RangePicker, fmtCustomRangeLabel, type CustomRangeBounds } from "../components/RangePicker";
import { ActivityHeatmap } from "../components/ActivityHeatmap";
import { TrendAreaChart } from "../components/TrendAreaChart";
import { InsightTables } from "../components/InsightTables";
import {
  IconCheck,
  IconChevronDown,
  IconClose,
  IconDownload,
  IconEdit,
  IconFolder,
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
  quota: { key: string; items: QuotaConsumptionItem[] } | null;
} = { main: null, heatmap: null, facets: null, quota: null };
let insightsPageMounted = 0;

registerHiddenCachePruner(() => insightsPageMounted > 0, () => {
  insightsPageStore.main = null;
  insightsPageStore.heatmap = null;
  insightsPageStore.facets = null;
  insightsPageStore.quota = null;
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

  const [wsExpanded, setWsExpanded] = useState(false);
  const [editingWsKey, setEditingWsKey] = useState<string | null>(null);
  const [editingWsName, setEditingWsName] = useState("");
  const [selectedModel, setSelectedModel] = useState<ModelRow | null>(null);

  const [main, setMain] = useState(insightsPageStore.main);
  const [day, setDay] = useState<QueryResult | null>(null);
  const [heatmap, setHeatmap] = useState(insightsPageStore.heatmap);
  const [facetResult, setFacetResult] = useState(insightsPageStore.facets);
  const [error, setError] = useState<string | null>(null);
  const [syncingNow, setSyncingNow] = useState(false);
  const [manualSyncNonce, setManualSyncNonce] = useState(0);
  const [quota, setQuota] = useState(insightsPageStore.quota);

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
    return selectedDay ? { ...mainFilter, day: selectedDay } : mainFilter;
  }, [mainFilter, selectedDay, selectedBucket]);

  const queryKey = JSON.stringify(mainFilter);
  const tableKey = JSON.stringify(tableFilter);
  const heatmapKey = JSON.stringify([effectiveTool, device, wsParam, modelParam]);
  const facetKey = JSON.stringify([range, customFrom, customTo, liveEnd, device]);
  const quotaKey = JSON.stringify([range, selectedDay, customFrom, customTo, liveEnd]);
  const data = main?.key === queryKey ? main.data : null;
  const dayData = day?.key === tableKey ? day.data : null;
  const heatmapData = heatmap?.key === heatmapKey ? heatmap.data : null;
  const facets = facetResult?.key === facetKey ? facetResult : { tools: [], workspaces: [], models: [] };
  const quotaConsumption = quota?.key === quotaKey ? quota.items : [];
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

  // Read-only interval quota consumption (local account/window observations)
  useEffect(() => {
    const controller = new AbortController();
    fetchQuotaConsumption(
      {
        range,
        day: selectedDay ?? undefined,
        from: range === "custom" ? customFrom ?? undefined : undefined,
        to: range === "custom" && !liveEnd ? customTo ?? undefined : undefined,
      },
      controller.signal,
    )
      .then((res) => {
        if (!controller.signal.aborted) {
          const next = res.items.filter(
            (item) =>
              item.status === "available" ||
              item.status === "reset" ||
              item.status === "insufficient",
          );
          insightsPageStore.quota = { key: quotaKey, items: next };
          setQuota(insightsPageStore.quota);
        }
      })
      .catch(() => {});
    return () => controller.abort();
  }, [range, selectedDay, customFrom, customTo, liveEnd, quotaKey, revision, manualSyncNonce]);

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

  const { displayGroups, hiddenIdleTools } = useMemo(() => {
    const windowOrder = (win: string) => {
      const lower = win.toLowerCase();
      if (lower === "session" || lower === "5h") return 0;
      if (lower === "weekly" || lower === "7d") return 1;
      if (lower === "bucket:3p-5h") return 2;
      if (lower === "bucket:3p-weekly") return 3;
      return 4;
    };
    const isPrimaryWindow = (win: string) => {
      const lower = win.toLowerCase();
      return lower === "session" || lower === "5h" || lower === "weekly" || lower === "7d";
    };

    const groupMap = new Map<
      string,
      {
        key: string;
        tool: string;
        label: string;
        accountKey: string;
        planType: string | null;
        devices: string[];
        windows: QuotaConsumptionItem[];
        maxDelta: number;
        hasActivity: boolean;
      }
    >();
    for (const item of quotaConsumption) {
      const gKey = `${item.tool}::${item.accountKey}`;
      let grp = groupMap.get(gKey);
      if (!grp) {
        grp = {
          key: gKey,
          tool: item.tool,
          label: item.label,
          accountKey: item.accountKey,
          planType: item.planType ?? null,
          devices: [],
          windows: [],
          maxDelta: -1,
          hasActivity: false,
        };
        groupMap.set(gKey, grp);
      }
      if (!grp.planType && item.planType) {
        grp.planType = item.planType;
      }
      for (const dev of item.devices ?? []) {
        if (dev && !grp.devices.includes(dev)) {
          if (dev === "本机") grp.devices.unshift(dev);
          else grp.devices.push(dev);
        }
      }
      grp.windows.push(item);
      const d = item.deltaPercent ?? -1;
      if (d > grp.maxDelta) grp.maxDelta = d;
      if ((item.deltaPercent ?? 0) > 0.05) grp.hasActivity = true;
    }

    const allGroups = [...groupMap.values()]
      .map((grp) => {
        const sortedWins = [...grp.windows].sort(
          (a, b) => windowOrder(a.window) - windowOrder(b.window),
        );
        // Always display 5h & weekly together; include extra 3p buckets if they have consumption
        const visibleWins = sortedWins.filter(
          (w) => isPrimaryWindow(w.window) || (w.deltaPercent ?? 0) > 0.05,
        );
        return {
          ...grp,
          windows: visibleWins.length > 0 ? visibleWins : sortedWins,
        };
      })
      .sort(
        (a, b) =>
          Number(b.hasActivity) - Number(a.hasActivity) ||
          b.maxDelta - a.maxDelta ||
          a.label.localeCompare(b.label),
      );

    const activeGroups = allGroups.filter((g) => g.hasActivity);
    const displayGroups = activeGroups.length > 0 ? activeGroups : allGroups;
    const hiddenIdleTools =
      activeGroups.length > 0 ? allGroups.length - activeGroups.length : 0;

    return { displayGroups, hiddenIdleTools };
  }, [quotaConsumption]);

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
    const trimmed = editingWsName.trim();
    setEditingWsKey(null);
    try {
      const current = await fetchWorkspaceAliases();
      const next = { ...(current.aliases ?? {}) };
      if (trimmed) next[wsKey] = trimmed;
      else delete next[wsKey];
      await saveWorkspaceAliases(next);
      onUiSettingsChanged();
    } catch {
      /* ignore */
    }
  };

  // Ranked provider breakdown columns (column-first, max 4 rows per column like legacy InsightSummary)
  const rankedTools = useMemo(() => {
    return [...(data?.tools ?? [])]
      .filter((r) => r.totalTokens > 0 || r.costCny > 0 || r.credits > 0)
      .sort((a, b) => b.totalTokens - a.totalTokens);
  }, [data]);

  const summaryColumns = useMemo(() => {
    const cols: ToolRow[][] = [];
    for (let i = 0; i < rankedTools.length; i++) {
      const ci = Math.floor(i / 4);
      if (!cols[ci]) cols[ci] = [];
      cols[ci]!.push(rankedTools[i]!);
    }
    return cols;
  }, [rankedTools]);

  const totalTokens = data?.totals.totalTokens ?? 0;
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

  const sortedWorkspaces = useMemo(
    () => [...(data?.workspaces ?? [])].sort((a, b) => b.totalTokens - a.totalTokens),
    [data],
  );
  const wsTotalTokens = useMemo(
    () => sortedWorkspaces.reduce((sum, w) => sum + w.totalTokens, 0) || 1,
    [sortedWorkspaces],
  );
  const visibleWorkspaces = wsExpanded
    ? sortedWorkspaces
    : sortedWorkspaces.slice(0, WS_COLLAPSED_COUNT);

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
    <div className="space-y-4">
      {/* Legacy UsageFilterBar: Tool / RangePicker / Workspace / Model / DayChip / Clear / Export */}
      <div className="flex flex-wrap items-center gap-2">
        <FilterDropdown
          allLabel="全部工具"
          ariaLabel="筛选工具"
          triggerClassName="w-[168px]"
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
          triggerClassName="w-[190px]"
          searchable
          searchPlaceholder="搜索工作区..."
          value={workspacesSel}
          onChange={setWorkspacesSel}
          options={workspaceOptions}
        />

        <FilterDropdown
          allLabel="全部模型"
          ariaLabel="筛选模型"
          triggerClassName="w-[190px]"
          searchable
          searchPlaceholder="搜索模型..."
          value={modelsSel}
          onChange={setModelsSel}
          options={modelOptions}
        />

        {selectedDay ? (
          <button
            type="button"
            onClick={() => {
              setSelectedDay(null);
              onClearInitialDay();
            }}
            className="inline-flex h-8 items-center gap-1.5 rounded-md border border-primary/50 bg-accent px-2.5 text-xs font-medium text-accent-foreground"
            title="点击清除单日筛选"
          >
            <span className="num">单日 {selectedDay.slice(5)}</span>
            <IconClose size={12} />
          </button>
        ) : null}

        {selectedBucket ? (
          <button
            type="button"
            onClick={() => setSelectedBucket(null)}
            className="inline-flex h-8 items-center gap-1.5 rounded-md border border-primary/50 bg-accent px-2.5 text-xs font-medium text-accent-foreground"
            title="点击清除时段筛选"
          >
            <span className="num">时段 {selectedBucket.label}</span>
            <IconClose size={12} />
          </button>
        ) : null}

        {sessionFilter ? (
          <button
            type="button"
            onClick={() => setSessionFilter(null)}
            className="inline-flex h-8 max-w-[240px] items-center gap-1.5 rounded-md border border-primary/50 bg-accent px-2.5 text-xs font-medium text-accent-foreground"
            title={`精确会话钻取：${sessionFilter.session}（点击清除）`}
          >
            <span className="truncate font-mono">会话 {sessionFilter.session}</span>
            <IconClose size={12} className="shrink-0" />
          </button>
        ) : null}

        {hasFilters ? (
          <button
            type="button"
            onClick={clearAllFilters}
            className="h-8 rounded-md px-2.5 text-xs text-muted-foreground hover:bg-secondary hover:text-foreground"
          >
            清除筛选
          </button>
        ) : null}

        <div className="flex-1" />

        {(meta?.devices?.length ?? 0) > 1 && !meta?.readOnly ? (
          <button
            type="button"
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
            className="h-8 rounded-md border border-border/80 bg-card px-2.5 text-xs text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground disabled:opacity-45"
          >
            {syncingNow ? "同步中..." : "立即同步"}
          </button>
        ) : null}

        <button
          type="button"
          onClick={onCopyFilterLink}
          className="h-8 rounded-md border border-border/80 bg-card px-2.5 text-xs text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
        >
          {linkCopied ? "已复制链接" : "复制筛选链接"}
        </button>

        <button
          type="button"
          onClick={exportCsv}
          disabled={activeTableModels.length === 0}
          className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border/80 bg-card px-2.5 text-xs text-foreground transition-colors hover:bg-secondary disabled:opacity-45"
        >
          <IconDownload size={13} />
          <span>导出 CSV</span>
        </button>
      </div>

      {error ? (
        <div role="alert" className="rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-xs text-destructive">
          查询失败：{error}
        </div>
      ) : null}

      {/* Collapsible Workspace Panel (exact legacy details accordion) */}
      {sortedWorkspaces.length > 0 ? (
        <details className="group">
          <summary className="list-none [&::-webkit-details-marker]:hidden">
            <span className="inline-flex h-10 w-full cursor-pointer items-center justify-between gap-3 rounded-md border border-border/70 bg-secondary/40 px-3 text-xs font-medium text-foreground transition-colors hover:bg-secondary/70 sm:w-auto sm:min-w-[19rem]">
              <span className="inline-flex min-w-0 items-center gap-2">
                <IconFolder size={14} className="shrink-0 text-muted-foreground" />
                <span>各工作区用量（{sortedWorkspaces.length}）</span>
                <span className="hidden text-[11px] font-normal text-muted-foreground sm:inline">
                  展开筛选或编辑本机别名
                </span>
              </span>
              <IconChevronDown
                size={14}
                className="shrink-0 text-muted-foreground transition-transform group-open:rotate-180"
              />
            </span>
          </summary>

          <div className="tp-well mt-2 p-4">
            <div className="grid gap-2 sm:grid-cols-2">
              {visibleWorkspaces.map((ws, idx) => {
                const share = ws.totalTokens / wsTotalTokens;
                const active = workspacesSel.includes(ws.workspaceKey);
                const color = CHART_FALLBACK_COLORS[idx % CHART_FALLBACK_COLORS.length]!;
                const isEditing = editingWsKey === ws.workspaceKey;
                const deviceLabels = formatWorkspaceDevices(ws.devices, deviceLabelMap);
                const displayPath =
                  ws.resolvedKey ||
                  (ws.workspaceKey &&
                  ws.workspaceKey !== "__unknown__" &&
                  !ws.workspaceKey.startsWith("peer:")
                    ? ws.workspaceKey
                    : null);
                return (
                  <div
                    key={ws.workspaceKey}
                    className={`group/ws rounded-lg border px-3 py-2.5 transition-colors ${
                      active
                        ? "border-primary/50 bg-primary/[0.08] ring-1 ring-primary/30"
                        : "border-border/60 hover:border-border"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      {isEditing ? (
                        <div className="flex flex-1 items-center gap-1.5">
                          <input
                            type="text"
                            autoFocus
                            value={editingWsName}
                            onChange={(e) => setEditingWsName(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                              if (e.key === "Enter") void commitWorkspaceRename(ws.workspaceKey);
                              if (e.key === "Escape") setEditingWsKey(null);
                            }}
                            placeholder="输入本机别名（留空恢复默认）"
                            className="h-6 flex-1 rounded border border-primary bg-background px-2 text-xs text-foreground outline-none"
                          />
                          <button
                            type="button"
                            onClick={() => void commitWorkspaceRename(ws.workspaceKey)}
                            className="rounded bg-primary p-1 text-primary-foreground"
                          >
                            <IconCheck size={12} />
                          </button>
                          <button
                            type="button"
                            onClick={() => setEditingWsKey(null)}
                            className="rounded p-1 text-muted-foreground hover:text-foreground"
                          >
                            <IconClose size={12} />
                          </button>
                        </div>
                      ) : (
                        <>
                          <button
                            type="button"
                            onClick={() =>
                              setWorkspacesSel(active ? [] : [ws.workspaceKey])
                            }
                            className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                            title={displayPath ?? ws.workspaceName ?? ws.workspaceKey}
                          >
                            <span
                              className="inline-block h-2 w-2 shrink-0 rounded-full"
                              style={{ backgroundColor: color }}
                            />
                            <span className="truncate text-xs font-medium text-foreground">
                              {ws.workspaceName || ws.workspaceKey}
                            </span>
                            {deviceLabels.map((devLabel) => (
                              <span
                                key={devLabel}
                                className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                                  devLabel === "本机"
                                    ? "bg-secondary/80 text-muted-foreground"
                                    : devLabel.startsWith("WSL")
                                      ? "bg-primary/15 text-primary"
                                      : "bg-accent text-accent-foreground"
                                }`}
                              >
                                {devLabel}
                              </span>
                            ))}
                          </button>
                          <div className="flex shrink-0 items-center gap-1.5">
                            <span className="num text-xs text-muted-foreground">
                              {fmtTokensCompact(ws.totalTokens)}
                            </span>
                            {!meta?.readOnly && ws.workspaceKey !== "__unknown__" ? (
                              <button
                                type="button"
                                aria-label="编辑工作区别名"
                                title="编辑本机别名"
                                onClick={() => {
                                  setEditingWsKey(ws.workspaceKey);
                                  setEditingWsName(ws.workspaceName || "");
                                }}
                                className="rounded p-0.5 text-muted-foreground opacity-60 transition-opacity hover:text-foreground group-hover/ws:opacity-100"
                              >
                                <IconEdit size={12} />
                              </button>
                            ) : null}
                          </div>
                        </>
                      )}
                    </div>
                    {displayPath || (ws.tools && ws.tools.length > 0) ? (
                      <div className="mt-1 flex items-center justify-between gap-2">
                        <div
                          className="min-w-0 flex-1 truncate font-mono text-[10px] text-muted-foreground"
                          title={displayPath ?? undefined}
                        >
                          {displayPath ?? ""}
                        </div>
                        {ws.tools && ws.tools.length > 0 ? (
                          <div className="flex shrink-0 items-center gap-1">
                            {ws.tools.map((toolId) => (
                              <ProviderMark key={toolId} tool={toolId} size={13} />
                            ))}
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                    <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-secondary">
                      <div
                        className="h-full rounded-full"
                        style={{ width: `${Math.max(1.5, share * 100)}%`, backgroundColor: color }}
                      />
                    </div>
                    <div className="mt-1 flex justify-between gap-2 text-[10px] text-muted-foreground num">
                      <span>{fmtMoney(ws.costCny, currency, fxRate)}</span>
                      <span>
                        {fmtInt(ws.requests)} 请求 · {fmtPct(share)}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
            {sortedWorkspaces.length > WS_COLLAPSED_COUNT ? (
              <div className="mt-3 text-center">
                <button
                  type="button"
                  onClick={() => setWsExpanded((v) => !v)}
                  className="rounded-md px-3 py-1 text-xs text-muted-foreground hover:bg-secondary hover:text-foreground"
                >
                  {wsExpanded ? "收起" : `展开全部 (${sortedWorkspaces.length})`}
                </button>
              </div>
            ) : null}
          </div>
        </details>
      ) : null}

      {/* Unified Legacy Charts Card: Summary (left) + 90d Heatmap (right) + Full-width Daily Trend */}
      <div>
        <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold tracking-tight text-foreground">用量分布与趋势</h2>
            <p className="t-caption mt-0.5">单击热力图或折线图上的日期可筛选下方明细表</p>
          </div>
          <span className="t-caption num">{rangeDisplayLabel}</span>
        </div>

        <section className="tp-well space-y-5 p-5">
          {/* Row 1: InsightSummary (left) + ActivityHeatmap (right) */}
          <div className="lg:grid lg:grid-cols-[minmax(0,1fr)_minmax(340px,380px)] lg:gap-6">
            {/* Left: InsightSummary */}
            <div className="flex min-w-0 flex-col">
              <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                <div className="num text-3xl font-bold tracking-tight text-foreground">
                  {loading && !data ? (
                    <span className="skeleton inline-block h-8 w-36" />
                  ) : (
                    fmtTokensCompact(totalTokens)
                  )}
                </div>
                {data?.previousTotals && data.previousTotals.totalTokens > 0 ? (
                  <span
                    title="对比上一等长周期 Token 总量"
                    className={`rounded px-1.5 py-0.5 text-[11px] font-medium num ${
                      totalTokens > data.previousTotals.totalTokens
                        ? "bg-warning/15 text-warning"
                        : "bg-success/15 text-success"
                    }`}
                  >
                    {totalTokens >= data.previousTotals.totalTokens ? "+" : ""}
                    {(
                      ((totalTokens - data.previousTotals.totalTokens) /
                        data.previousTotals.totalTokens) *
                      100
                    ).toFixed(1)}
                    % 环比
                  </span>
                ) : null}
                <span className="t-caption num">
                  {fmtMoney(data?.totals.costCny, currency, fxRate)}
                  {(data?.totals.cacheSavedCny ?? 0) > 0
                    ? ` · 缓存省 ${fmtMoney(data?.totals.cacheSavedCny, currency, fxRate)}`
                    : ""}
                </span>
              </div>
              <div className="mt-1 text-xs text-muted-foreground num">
                {rangeSessions && totalSessions > 0 ? `${fmtInt(totalSessions)} ${sessionLabel} · ` : ""}
                {fmtInt(data?.totals.requests ?? 0)} 请求 · 缓存命中{" "}
                {fmtPct(data ? computeCacheHitRate(data.totals) : 0)}
              </div>

              <div className="mt-3 min-w-0 flex-1">
                {summaryColumns.length > 0 ? (
                  <div className="flex flex-col gap-1 lg:flex-row lg:flex-wrap lg:items-start lg:gap-x-6">
                    {summaryColumns.map((col, ci) => (
                      <div
                        key={ci}
                        className="min-w-0 space-y-1 lg:min-w-[240px] lg:max-w-[360px] lg:flex-1"
                      >
                        {col.map((row) => {
                          const share = totalTokens > 0 ? row.totalTokens / totalTokens : 0;
                          const toolSessions = rangeSessions?.byTool?.[row.tool] ?? 0;
                          const caption = `占 ${fmtPct(share)} · ${fmtMoney(row.costCny, currency, fxRate)} · 缓存 ${fmtPct(computeCacheHitRate(row))}`;
                          return (
                            <div
                              key={row.tool}
                              className="-mx-2 rounded-lg px-2 py-1.5 transition-colors hover:bg-secondary/50"
                            >
                              <div className="flex items-center justify-between gap-3">
                                <div className="min-w-0 space-y-0.5">
                                  <div className="flex items-center gap-2">
                                    <ProviderMark tool={row.tool} label={row.label} size={16} />
                                    <span className="truncate text-xs font-medium text-foreground">
                                      {row.label}
                                    </span>
                                    {toolSessions > 0 ? (
                                      <span className="whitespace-nowrap text-[11px] text-muted-foreground num">
                                        {fmtInt(toolSessions)} {sessionLabel}
                                      </span>
                                    ) : null}
                                  </div>
                                  <div
                                    className="truncate pl-[24px] text-[11px] text-muted-foreground num"
                                    title={caption}
                                  >
                                    {caption}
                                  </div>
                                </div>
                                <span className="num whitespace-nowrap text-xs font-semibold text-foreground">
                                  {fmtTokensCompact(row.totalTokens)}
                                </span>
                              </div>
                              <div className="mt-1.5 h-1 w-full overflow-hidden rounded-full bg-secondary/60">
                                <div
                                  className="h-full rounded-full"
                                  style={{
                                    width: `${Math.max(share * 100, 1.5)}%`,
                                    backgroundColor: toolColor(row.tool),
                                  }}
                                />
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    ))}
                  </div>
                ) : !loading ? (
                  <div className="py-8 text-center text-xs text-muted-foreground">
                    所选范围内暂无用量记录
                  </div>
                ) : null}
              </div>
            </div>

            {/* Right: 90d Heatmap */}
            <div className="mt-4 flex min-w-0 flex-col border-t border-border/60 pt-4 lg:mt-0 lg:border-l lg:border-t-0 lg:pl-6 lg:pt-0">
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

          {/* Row 1.5: Tool-grouped Quota Consumption Cards (always showing both 5h & weekly) */}
          {quotaConsumption.length > 0 ? (() => {
            const formatWindow = (tool: string, win: string) => {
              const lower = win.toLowerCase();
              if (tool === "antigravity") {
                if (lower === "session" || lower === "5h") return "Gemini · 5小时";
                if (lower === "weekly" || lower === "7d") return "Gemini · 每周";
                if (lower === "bucket:3p-5h") return "Claude · 5小时";
                if (lower === "bucket:3p-weekly") return "Claude · 每周";
              }
              if (lower === "session" || lower === "5h") return "5 小时";
              if (lower === "weekly" || lower === "7d") return "每周";
              return win.replace(/^bucket:/i, "");
            };
            return (
              <div className="border-t border-border/60 pt-4">
                <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <h3 className="text-xs font-semibold text-foreground">本区间官方额度消耗</h3>
                    {hiddenIdleTools > 0 ? (
                      <span className="text-[11px] text-muted-foreground">
                        已折叠 <span className="num">{hiddenIdleTools}</span> 个无消耗工具
                      </span>
                    ) : null}
                  </div>
                  {onOpenQuota ? (
                    <button
                      type="button"
                      onClick={onOpenQuota}
                      className="text-[11px] text-primary hover:underline"
                    >
                      查看完整额度趋势与测算 →
                    </button>
                  ) : null}
                </div>
                <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
                  {displayGroups.map((grp) => (
                    <button
                      key={grp.key}
                      type="button"
                      onClick={onOpenQuota}
                      className="flex min-w-0 flex-col gap-2.5 rounded-lg border border-border/70 bg-secondary/20 p-3 text-left transition-colors hover:border-primary/45 hover:bg-secondary/35"
                    >
                      <div className="space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="flex min-w-0 items-center gap-1.5">
                            <ProviderMark tool={grp.tool} label={grp.label} size={15} />
                            <span className="truncate text-xs font-semibold text-foreground">
                              {grp.label}
                            </span>
                            <PlanTierBadge tool={grp.tool} planType={grp.planType} />
                          </span>
                          {grp.devices.length > 1 ? (
                            <span
                              title={`已识别为同一官方账号，共享于：${grp.devices.join("、")}`}
                              className="shrink-0 rounded-full border border-primary/25 bg-primary/10 px-2 py-0.5 text-[10px] font-medium text-primary"
                            >
                              同账号 · {grp.devices.join(" / ")}
                            </span>
                          ) : grp.devices.length === 1 ? (
                            <span className="shrink-0 rounded-full bg-secondary px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
                              {grp.devices[0]}
                            </span>
                          ) : (
                            <span className="shrink-0 text-[10px] text-muted-foreground">
                              {grp.windows.length} 个窗口
                            </span>
                          )}
                        </div>
                        <p
                          className="truncate font-mono text-[11px] text-muted-foreground"
                          title={grp.accountKey}
                        >
                          {grp.accountKey}
                        </p>
                      </div>

                      <div className="space-y-2.5">
                        {grp.windows.map((item) => {
                          const winLabel = formatWindow(item.tool, item.window);
                          const pct = item.deltaPercent;
                          const barWidth =
                            pct != null ? Math.min(100, Math.max(pct, pct > 0 ? 3 : 0)) : 0;
                          const barColor =
                            pct != null && pct >= 80
                              ? "bg-warning"
                              : pct != null && pct > 0
                                ? "bg-primary"
                                : "bg-muted-foreground/30";
                          const metaTags: string[] = [];
                          if (item.status === "no_samples") {
                            metaTags.push("未运行 / 无采样");
                          } else {
                            if (item.crossedReset && item.resetCount > 0) {
                              metaTags.push(`跨重置 ×${item.resetCount}`);
                            }
                            if (item.sampleCoverage === "partial") {
                              metaTags.push("含离线空白");
                            }
                            if (item.sampleCount > 0) {
                              metaTags.push(`${item.sampleCount} 次采样`);
                            }
                          }
                          const rowTitle =
                            item.status === "no_samples"
                              ? "所选区间内软件未运行或未采集到额度采样点"
                              : item.status === "insufficient"
                                ? "所选区间内仅有 1 次采样，暂无法计算消耗差值"
                                : item.sampleCoverage === "partial"
                                  ? "所选区间内存在软件未运行空白或跨窗口重置，当前数值为已观测到的消耗下限"
                                  : "所选区间内全程连续采样观测";
                          return (
                            <div key={item.window} title={rowTitle} className="space-y-1">
                              <div className="flex items-center justify-between gap-2 text-[11px]">
                                <span className="font-medium text-foreground/90">{winLabel}</span>
                                <span className="num font-semibold text-foreground">
                                  {pct != null
                                    ? `${pct.toFixed(1)}%`
                                    : item.status === "no_samples"
                                      ? "无采样"
                                      : "采样不足"}
                                </span>
                              </div>
                              <div className="h-1.5 w-full overflow-hidden rounded-full bg-secondary">
                                <div
                                  className={`h-full rounded-full transition-all ${barColor}`}
                                  style={{ width: `${barWidth}%` }}
                                />
                              </div>
                              <div className="truncate text-[10px] text-muted-foreground num">
                                {metaTags.join(" · ") || "实时观测"}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </button>
                  ))}
                </div>
              </div>
            );
          })() : null}

          {/* Row 2: Full-width Adaptive Trend Chart */}
          <div className="border-t border-border/60 pt-4">
            <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-baseline gap-2">
                <h3 className="text-sm font-medium tracking-tight text-foreground">趋势图</h3>
                <span className="t-caption">{trendSubtitle}</span>
              </div>
              <SegmentedTabs value={trendDim} onChange={changeTrendDim} options={TREND_DIM_OPTIONS} />
            </div>

            <TrendAreaChart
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
          </div>
        </section>
      </div>

      {/* Legacy 3-Tab InsightTables: 请求日志 | 工具 | 模型 */}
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
