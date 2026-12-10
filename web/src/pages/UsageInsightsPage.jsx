import React, { useEffect, useMemo, useRef, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { ChevronDown } from "lucide-react";
import { FolderOpen } from "@/components/icons";
import { Card, CardContent } from "@/components/ui/card";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ProviderAreaChart } from "@/components/usage/ProviderAreaChart";
import { Heatmap } from "@/components/Heatmap";
import { fmtTime } from "@/format";
import {
  fetchPeerWorkspaces,
  fetchUsageQuery,
  fetchWorkspaceAliases,
} from "@/lib/backend";
import { useSyncRun } from "@/lib/use-sync-run";
import { queryClient } from "@/lib/query-client";
import { cn } from "@/lib/utils";
import { MODEL_FALLBACK, TOOL_COLORS } from "@/lib/palette";
import { facetKey, useFacetUsage } from "@/lib/use-facet-usage";
import {
  buildUsageQueryParams,
  filterVisibleSeries,
  filterVisibleToolRows,
  filterVisibleTools,
  isMultiDeviceSelection,
  pruneHiddenToolSelection,
  visibilityDeviceId,
} from "@/lib/tool-visibility";
import { heatmapFromDaily } from "@/lib/heatmap-from-daily";
import { WorkspacePanel } from "@/components/insights/WorkspacePanel";
import { InsightTables } from "@/components/insights/InsightTables";
import { InsightSummary } from "@/components/insights/InsightSummary";
import { ModelDetailDialog } from "@/components/insights/ModelDetailDialog";
import { downloadCsv } from "@/components/insights/csv";
import { toast } from "sonner";
import {
  RANGE_PRESETS,
  CHART_MAX_DAYS,
  HOURLY_WINDOW_MS,
  chartDaysForRange,
  fmtCustomRangeLabel,
  sliceChartBundle,
  sliceDailyRows,
} from "@/lib/time-range";
import { UsageFilterBar } from "@/components/usage/UsageFilterBar";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { ErrorBar } from "@/components/ui/error-bar";
import { patchFilterPrefs } from "@/lib/filter-prefs";

const RANGE_KEYS = RANGE_PRESETS;
/** 热力图固定展示的天数：不受顶部筛选影响，类 GitHub 活动图 */
const HEATMAP_DAYS = 90;

/**
 * Insights page — only mounted on /usage so usageQuery / peer fetches
 * do not run while viewing Home, Quota, Prices, or Sync.
 */
export function UsageInsightsPage({
  data,
  settings,
  moneyCfg,
  locale,
  t,
  loading,
  error,
  range,
  setRange,
  customFrom = null,
  customTo = null,
  liveEnd = false,
  setCustomRange,
  tool,
  device,
  toolsSel,
  devicesSel,
  workspacesSel,
  modelsSel,
  wsFilter,
  modelFilter,
  setWsFilter,
  setModelFilter,
  setFilterPrefs,
  hiddenTools = [],
  active = true,
}) {
  const [aliases, setAliases] = useState({});
  const aliasesLoadedRef = useRef(false);
  const [dayFilter, setDayFilter] = useState(null);
  const [modelDetail, setModelDetail] = useState(null);
  const syncRun = useSyncRun();
  const [syncMessage, setSyncMessage] = useState(null);
  const [trendDim, setTrendDim] = useState(() => {
    const raw = localStorage.getItem("kcd_trend_dim");
    return raw === "tool" || raw === "model" ? raw : "model";
  });

  const storeEnabled = data == null ? true : !!data.storeEnabled;
  // fit 模式依赖明确的容器高度，只在宽屏（lg+，左右分栏）下启用
  const [isLg, setIsLg] = useState(
    () => typeof window !== "undefined" && window.matchMedia("(min-width: 1024px)").matches
  );
  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return undefined;
    const mq = window.matchMedia("(min-width: 1024px)");
    const onChange = () => setIsLg(mq.matches);
    if (mq.addEventListener) mq.addEventListener("change", onChange);
    else mq.addListener(onChange);
    return () => {
      if (mq.removeEventListener) mq.removeEventListener("change", onChange);
      else mq.removeListener(onChange);
    };
  }, []);
  const wsActive = workspacesSel.length > 0;
  const peerSelected = workspacesSel.length > 0 && workspacesSel.every((w) => w.startsWith("peer:"));
  const modelActive = modelsSel.length > 0;
  const insightsActive = !!storeEnabled;
  const hasPeers = (data?.sync?.peers || 0) > 0;

  // Must match the selected range exactly: the panel sums every daily cell in
  // each peer row, so widening (e.g. today→7d) leaks out-of-range days
  // into the current view (an 11-24 workspace showing up under "today").
  const peerFetchRange = useMemo(() => {
    if (range === "all" || range === "custom") return "90d";
    return range;
  }, [range]);

  // 自定义区间：终点「跟随当前时刻」时，随每次扫描(scannedAt)刷新，避免查询参数每秒变化。
  const customToEffective = useMemo(() => {
    if (range !== "custom" || customFrom == null) return null;
    if (liveEnd || !customTo) return Date.now() + 1;
    return customTo;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [range, customFrom, customTo, liveEnd, data?.scannedAt]);
  const customRangeSpec = useMemo(
    () =>
      range === "custom" && customFrom != null
        ? { from: customFrom, to: customToEffective, liveEnd }
        : null,
    [range, customFrom, customToEffective, liveEnd]
  );
  /** 用量接口的区间参数：预设走 range，自定义跟随当前时不设固定 to 以便直接查至最新并命中缓存。 */
  const rangeParams = useMemo(
    () =>
      customRangeSpec
        ? customRangeSpec.liveEnd
          ? { from: customRangeSpec.from }
          : { from: customRangeSpec.from, to: customRangeSpec.to }
        : { range },
    [customRangeSpec, range]
  );
  const customBounds = customRangeSpec ? rangeParams : null;

  // `tool` comes from App's QuerySpec (buildUsageQueryParams); do not re-project.
  const visibilityDevice = visibilityDeviceId(devicesSel);
  const multiDevice = isMultiDeviceSelection(devicesSel);
  // Empty or multi device selection ≡ merged "all" view (not peer-only).
  const mergedDeviceView = multiDevice || device === "all";
  const effectiveTool = tool;
  // peer-workspaces rejects "local,wsl"; use "all" when merging, else the single peer id.
  const peerDeviceParam = mergedDeviceView ? "all" : device;

  useEffect(() => {
    if (multiDevice) return;
    const next = pruneHiddenToolSelection(toolsSel, hiddenTools, visibilityDevice);
    if (next.length !== (toolsSel || []).length) setFilterPrefs(patchFilterPrefs({ tools: next }));
  }, [hiddenTools, visibilityDevice, toolsSel, setFilterPrefs, multiDevice]);

  useEffect(() => {
    try {
      localStorage.setItem("kcd_trend_dim", trendDim);
    } catch {
      /* ignore */
    }
  }, [trendDim]);

  useEffect(() => {
    if (!active || !storeEnabled || aliasesLoadedRef.current) return;
    aliasesLoadedRef.current = true;
    fetchWorkspaceAliases()
      .then((d) => setAliases(d.aliases || {}))
      .catch(() => {
        aliasesLoadedRef.current = false;
      });
  }, [active, storeEnabled]);

  const mainParams = useMemo(
    () => ({ ...rangeParams, tool: effectiveTool, workspace: wsFilter, model: modelFilter, device }),
    [rangeParams, effectiveTool, wsFilter, modelFilter, device]
  );
  const mainTargetKey = facetKey(mainParams);

  const mainQuery = useQuery({
    queryKey: ["usage", "query", { ...mainParams, perRange: 1, prev: 1 }],
    queryFn: ({ signal }) => fetchUsageQuery({ ...mainParams, perRange: 1, prev: 1 }, { signal }),
    enabled: active && storeEnabled && insightsActive,
    placeholderData: keepPreviousData,
  });
  const usageData = storeEnabled ? mainQuery.data ?? null : null;
  const usageDataKey = mainQuery.isPlaceholderData ? null : mainTargetKey;
  const usageLoading = Boolean(mainQuery.isLoading);
  const usageError = mainQuery.error ? mainQuery.error.message || String(mainQuery.error) : null;
  const pendingMainKey = mainQuery.isFetching ? mainTargetKey : null;

  const dayQueryParams = useMemo(
    () => ({
      day: dayFilter,
      ...(customBounds || {}),
      tool: effectiveTool,
      workspace: wsFilter,
      model: modelFilter,
      device,
    }),
    [dayFilter, customBounds, effectiveTool, wsFilter, modelFilter, device]
  );
  const dayQuery = useQuery({
    queryKey: ["usage", "query", "day", dayQueryParams],
    queryFn: ({ signal }) => fetchUsageQuery(dayQueryParams, { signal }),
    enabled: active && insightsActive && Boolean(dayFilter),
    placeholderData: keepPreviousData,
  });
  const dayUsageData = dayFilter ? (dayQuery.data ?? null) : null;

  // 区间本身变化（含自定义起止/「跟随当前」开关）时清掉单日下钻；跟随当前时的 to 滚动不算变化。
  const rangeIdentity = range === "custom" ? `custom:${customFrom}:${customTo}:${liveEnd}` : range;
  useEffect(() => {
    setDayFilter(null);
  }, [rangeIdentity, effectiveTool, device, modelFilter]);

  const peerWsEnabled = Boolean(active && storeEnabled && hasPeers && (mergedDeviceView || device !== "local"));
  const peerWsParams = useMemo(
    () => ({
      device: peerDeviceParam,
      tool: effectiveTool,
      range: peerFetchRange,
      ...(customBounds ? { from: customBounds.from, to: customBounds.to } : {}),
    }),
    [peerDeviceParam, effectiveTool, peerFetchRange, customBounds]
  );
  const peerWsQuery = useQuery({
    queryKey: ["usage", "peer-workspaces", peerWsParams],
    queryFn: ({ signal }) =>
      fetchPeerWorkspaces(peerWsParams.device, peerWsParams.tool, peerWsParams.range, {
        from: peerWsParams.from,
        to: peerWsParams.to,
        signal,
      }),
    enabled: peerWsEnabled,
    placeholderData: keepPreviousData,
  });
  const peerWs = peerWsEnabled ? (peerWsQuery.data?.rows ?? null) : null;

  // Filter-menu facets: each menu's usage numbers ignore its OWN selection (so
  // picking one tool/workspace/model never hides the others' usage) and stay
  // visible while a narrowed query reloads.
  const registryToolIds = useMemo(
    () => (data?.tools || []).map((x) => x.id).filter(Boolean),
    [data?.tools]
  );
  const toolFacetParam = useMemo(
    () => buildUsageQueryParams({ range, tools: [], devices: devicesSel, hiddenTools, registryToolIds }).tool,
    [range, devicesSel, hiddenTools, registryToolIds]
  );
  const toolFacet = useFacetUsage({
    enabled: active && storeEnabled && insightsActive,
    params: { ...rangeParams, tool: toolFacetParam, workspace: wsFilter, model: modelFilter, device },
    fallback: usageData,
    fallbackKey: usageDataKey,
    pendingKey: pendingMainKey,
    refreshKey: data?.scannedAt,
  });
  // Local workspace list for the menu/panel; merged & local views only.
  const wsFacet = useFacetUsage({
    enabled: active && storeEnabled && (mergedDeviceView || device === "local"),
    params: { ...rangeParams, tool: effectiveTool, workspace: "all", model: modelFilter, device },
    fallback: usageData,
    fallbackKey: usageDataKey,
    pendingKey: pendingMainKey,
    refreshKey: data?.scannedAt,
  });
  const modelFacet = useFacetUsage({
    enabled: active && storeEnabled && insightsActive,
    params: { ...rangeParams, tool: effectiveTool, workspace: wsFilter, model: "all", device },
    fallback: usageData,
    fallbackKey: usageDataKey,
    pendingKey: pendingMainKey,
    refreshKey: data?.scannedAt,
  });

  const fmtDay = (ms) => {
    const d = new Date(ms);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  };

  const peerRows = useMemo(() => {
    const out = [];
    for (const r of peerWs || []) {
      let totalTokens = 0;
      let requests = 0;
      let credits = 0;
      for (const c of Object.values(r.daily || {})) {
        totalTokens += (c.i || 0) + (c.o || 0) + (c.cr || 0) + (c.cc || 0);
        requests += c.req || 0;
        credits += c.credits || 0;
      }
      if (!totalTokens && !requests && !credits) continue;
      const deviceNames = Array.isArray(r.devices) ? r.devices.filter(Boolean) : [];
      out.push({
        workspaceKey: r.key,
        workspaceName: r.key === "peer:unknown"
          ? t("peerUnknownWs")
          : r.workspaceName || r.key.slice(5, 13),
        devices: deviceNames,
        // Prefer a single device label for filter subtitles.
        device: deviceNames.length ? deviceNames.join(" · ") : null,
        tools: r.tools || [],
        totalTokens,
        requests,
        scope: "peer",
      });
    }
    return out.sort((a, b) => b.totalTokens - a.totalTokens);
  }, [peerWs, t]);

  const panelWorkspaces = useMemo(() => {
    const localSrc = wsFacet?.workspaces;
    // usageQuery already merges peer rows into workspaces when device=all / multi;
    // still tag local-looking keys, and append hashed peer:* rows from peer-workspaces.
    const fromUsage = (localSrc || []).map((w) => ({
      ...w,
      workspaceName: w.workspaceKey === "peer:unknown" ? t("peerUnknownWs") : w.workspaceName,
      scope: String(w.workspaceKey || "").startsWith("peer:") ? "peer" : "local",
    }));
    if (!mergedDeviceView && device === "local") return fromUsage.filter((w) => w.scope === "local");
    if (!mergedDeviceView) return peerRows;
    const seen = new Set(fromUsage.map((w) => w.workspaceKey));
    const merged = [...fromUsage];
    for (const row of peerRows) {
      if (!row?.workspaceKey || seen.has(row.workspaceKey)) continue;
      seen.add(row.workspaceKey);
      merged.push(row);
    }
    return merged.sort((a, b) => b.totalTokens - a.totalTokens);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wsFacet, peerRows, device, mergedDeviceView]);

  const insightHeatDays = Math.min(chartDaysForRange(range, customRangeSpec), CHART_MAX_DAYS);
  // 趋势窗口的最后一天：自定义区间用其结束时刻（可能早于今天），预设用当前时刻。
  const heatEndMs = useMemo(
    () =>
      customRangeSpec
        ? Math.max(customRangeSpec.from, (customRangeSpec.to || Date.now()) - 1)
        : Date.now(),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [customRangeSpec, data?.scannedAt]
  );

  const peerDailyTrend = useMemo(() => {
    if (!peerSelected) return null;
    const row = (peerWs || []).find((r) => workspacesSel.includes(r.key) || r.key === wsFilter);
    if (!row) return null;
    const days = insightHeatDays;
    const byDate = row.daily || {};
    const daily = [];
    for (let offset = days - 1; offset >= 0; offset--) {
      const date = fmtDay(heatEndMs - offset * 86400000);
      const c = byDate[date];
      const inputOther = c?.i || 0;
      const output = c?.o || 0;
      const inputCacheRead = c?.cr || 0;
      const inputCacheCreation = c?.cc || 0;
      const denom = inputOther + inputCacheRead + inputCacheCreation;
      daily.push({
        date,
        requests: c?.req || 0,
        inputOther,
        output,
        inputCacheRead,
        inputCacheCreation,
        credits: c?.credits || 0,
        costCny: c?.c || 0,
        cost: settings.currency === "USD" ? (c?.c || 0) / (Number(settings.fxRate) || 6.67) : (c?.c || 0),
        totalTokens: inputOther + output + inputCacheRead + inputCacheCreation,
        cacheHitRate: denom > 0 ? inputCacheRead / denom : 0,
      });
    }
    return { daily, dailyByModel: null };
  }, [peerSelected, peerWs, wsFilter, workspacesSel, insightHeatDays, heatEndMs, settings.currency, settings.fxRate]);

  const heatParams = { range: "90d", tool: "all", workspace: "all", model: "all", device: "all", perRange: 1 };
  const heatQuery = useQuery({
    queryKey: ["usage", "query", heatParams],
    queryFn: ({ signal }) => fetchUsageQuery(heatParams, { signal }),
    enabled: active && insightsActive && storeEnabled,
    placeholderData: keepPreviousData,
  });
  const heatmapData = heatQuery.data ?? null;

  const heatmap = useMemo(() => {
    const rawDaily = heatmapData?.daily?.length ? heatmapData.daily : null;
    const dailySrc = rawDaily ? sliceDailyRows(rawDaily, HEATMAP_DAYS) : null;
    if (dailySrc?.length) {
      const built = heatmapFromDaily(dailySrc, HEATMAP_DAYS);
      built.cells = built.cells.map((c) => ({
        ...c,
        cost:
          c.cost != null
            ? c.cost
            : settings.currency === "USD"
              ? (c.costCny || 0) / (Number(settings.fxRate) || 6.67)
              : c.costCny || 0,
      }));
      return built;
    }
    return null;
  }, [heatmapData, settings.currency, settings.fxRate]);

  const dailyTrend = (usageData?.daily?.length
    ? {
        daily: sliceDailyRows(usageData.daily, insightHeatDays, heatEndMs),
        dailyByModel: sliceChartBundle(usageData.dailyByModel, insightHeatDays),
      }
    : null)
    || peerDailyTrend
    || { daily: [], dailyByModel: null };

  const insightTrendChart = useMemo(() => {
    const hourlyRange =
      range === "24h" ||
      range === "today" ||
      Boolean(customRangeSpec && customRangeSpec.to - customRangeSpec.from <= HOURLY_WINDOW_MS);
    // 9 条曲线叠在一起没人读得出来：只画总量前 4 的序列，其余合并成一条中性色的「其他」
    const topSeries = (raw, colorFor) => {
      const painted = raw.map((s, i) => ({
        key: s.key,
        label: s.isOthers ? t("trendOthers") : (s.label || s.modelDisplay || s.key),
        color: colorFor(s, i),
        values: s.values || [],
        isOthers: Boolean(s.isOthers),
        total: (s.values || []).reduce((a, v) => a + (Number(v) || 0), 0),
      }));
      painted.sort((a, b) => b.total - a.total);
      const head = painted.slice(0, 4);
      const tail = painted.slice(4);
      const strip = ({ key, label, color, values, isOthers }) => ({ key, label, color, values, isOthers });
      let out;
      if (!tail.length) {
        out = head.map(strip);
      } else {
        const len = tail[0].values.length;
        const merged = Array.from({ length: len }, (_, i) =>
          tail.reduce((a, s) => a + (Number(s.values[i]) || 0), 0)
        );
        // 后端可能已经给了一条 isOthers：把尾部并进它，避免出现两个「其他」
        const existing = head.findIndex((s) => s.key === "__others" || s.isOthers);
        out =
          existing >= 0
            ? head.map((s, i) =>
                i === existing
                  ? { ...strip(s), values: s.values.map((v, idx) => (Number(v) || 0) + merged[idx]) }
                  : strip(s)
              )
            : [
                ...head.map(strip),
                {
                  key: "__others",
                  label: t("trendOthers"),
                  color: MODEL_FALLBACK[MODEL_FALLBACK.length - 1],
                  values: merged,
                  isOthers: true,
                },
              ];
      }
      return out;
    };
    const paintHourly = (bundle, colorFor, { filterTools = false } = {}) => {
      if (!bundle?.labels?.length) return null;
      const raw = filterTools
        ? filterVisibleSeries(bundle.series || [], hiddenTools, visibilityDevice, multiDevice)
        : (bundle.series || []);
      return {
        labels: bundle.labels,
        dates: bundle.labels,
        series: topSeries(raw, colorFor),
      };
    };
    if (hourlyRange) {
      if (trendDim === "tool" && usageData?.hourlyByTool?.labels?.length) {
        return paintHourly(usageData.hourlyByTool, (s) => TOOL_COLORS[s.key] || MODEL_FALLBACK[0], { filterTools: true });
      }
      if (trendDim === "model" && usageData?.hourlyByModel?.labels?.length) {
        return paintHourly(
          usageData.hourlyByModel,
          (s, i) => s.color || MODEL_FALLBACK[i % MODEL_FALLBACK.length]
        );
      }
      // Prefer tool hourly over a single-day blank daily chart.
      if (usageData?.hourlyByTool?.labels?.length) {
        return paintHourly(usageData.hourlyByTool, (s) => TOOL_COLORS[s.key] || MODEL_FALLBACK[0], { filterTools: true });
      }
    }
    const paint = (bundle, colorFor, { filterTools = false } = {}) => {
      const sliced = sliceChartBundle(bundle, insightHeatDays);
      if (!sliced?.dates?.length) return null;
      const raw = filterTools
        ? filterVisibleSeries(sliced.series || [], hiddenTools, visibilityDevice, multiDevice)
        : (sliced.series || []);
      return {
        labels: sliced.dates.map((d) => String(d).slice(5)),
        dates: sliced.dates,
        series: topSeries(raw, colorFor),
      };
    };
    if (trendDim === "tool" && usageData?.dailyByTool?.dates?.length) {
      return paint(usageData.dailyByTool, (s) => TOOL_COLORS[s.key] || MODEL_FALLBACK[0], { filterTools: true });
    }
    if (usageData?.dailyByModel?.dates?.length) {
      const painted = paint(usageData.dailyByModel, (s, i) => s.color || MODEL_FALLBACK[i % MODEL_FALLBACK.length]);
      if (painted && trendDim === "model") return painted;
      if (trendDim !== "tool") return painted;
    }
    const dbm = dailyTrend?.dailyByModel;
    if (dbm?.dates?.length && trendDim === "model") {
      return paint(dbm, (s, i) => s.color || MODEL_FALLBACK[i % MODEL_FALLBACK.length]);
    }
    const daily = sliceDailyRows(dailyTrend?.daily || usageData?.daily || [], insightHeatDays, heatEndMs);
    if (!daily.length) return { labels: [], dates: [], series: [] };
    return {
      labels: daily.map((d) => String(d.date).slice(5)),
      dates: daily.map((d) => d.date),
      series: [
        {
          key: "total",
          label: t("dailyTotal"),
          color: MODEL_FALLBACK[0],
          values: daily.map((d) => d.totalTokens || 0),
        },
      ],
    };
  }, [dailyTrend, usageData, trendDim, insightHeatDays, heatEndMs, range, customRangeSpec, t, hiddenTools, visibilityDevice, multiDevice]);

  const toolsList = data?.tools || [];
  const peerToolSet = useMemo(() => new Set(data?.peerTools || []), [data?.peerTools]);
  const availableTools = useMemo(() => {
    const base = toolsList.filter((x) => x.available || peerToolSet.has(x.id));
    if (multiDevice) return base;
    return filterVisibleTools(base, hiddenTools, visibilityDevice);
  }, [toolsList, peerToolSet, hiddenTools, visibilityDevice, multiDevice]);
  const visibleUsageTools = useMemo(() => {
    const rows = dayFilter ? dayUsageData?.tools || [] : usageData?.tools || [];
    return filterVisibleToolRows(rows, hiddenTools, { deviceId: visibilityDevice, multiDevice });
  }, [dayFilter, dayUsageData, usageData, hiddenTools, visibilityDevice, multiDevice]);

  // 汇总面板数据：跟随洞察页顶部筛选（时间/工具/设备/工作区/模型），不随单击日期下钻。
  // usageData.tools 的费用是 costCny，需按展示币种换算。
  const insightSummary = useMemo(() => {
    const srcRows = usageData?.tools || [];
    const rows = filterVisibleToolRows(srcRows, hiddenTools, { deviceId: visibilityDevice, multiDevice }).map((r) => {
      const fromUsage = r.costCny != null && r.cost == null;
      const fx = Number(settings.fxRate) || 6.67;
      return {
        ...r,
        tool: r.tool || r.id,
        cost: fromUsage
          ? settings.currency === "USD"
            ? (r.costCny || 0) / fx
            : r.costCny || 0
          : r.cost || 0,
      };
    });
    const sessions = usageData?.sessions || { total: 0, byTool: {} };
    return { rows, sessions };
  }, [usageData, hiddenTools, visibilityDevice, multiDevice, settings.currency, settings.fxRate]);
  const devices = data?.devices || [];
  const syncInfo = {
    ...(data?.sync || { enabled: false }),
    deviceName: settings?.sync?.deviceName || data?.sync?.device || null,
    device: settings?.sync?.deviceName || data?.sync?.device || null,
  };
  const showToolColumn = toolsSel.length !== 1 && availableTools.length > 1;
  const toolById = useMemo(() => {
    const m = new Map();
    for (const x of toolsList) m.set(x.id, x);
    return m;
  }, [toolsList]);
  const activeTool = toolsSel.length === 1 ? toolById.get(toolsSel[0]) : null;
  const cursorRow = (usageData?.tools || []).find(
    (x) => (x.tool || x.id) === "cursor" && (x.totalTokens || 0) > 0
  );
  const cursorAssumedVisible = Boolean(
    cursorRow && (cursorRow.cacheAssumed === true || (cursorRow.requests || 0) === 0) &&
      (toolsSel.includes("cursor") || toolsSel.length === 0 || toolsSel.includes("all"))
  );
  const toolNote = activeTool?.creditsOnly
    ? t("toolNoTokenNote")
    : activeTool?.noteKey && activeTool.id !== "cursor"
      ? t(activeTool.noteKey)
      : cursorAssumedVisible
        ? t("toolCursorNote")
        : null;
  const rangeLabelKey = RANGE_KEYS.find((r) => r.value === range)?.labelKey || "rangeAll";
  const rangeDisplayLabel =
    customRangeSpec
      ? fmtCustomRangeLabel(customRangeSpec.from, customRangeSpec.to, {
          liveEnd,
          nowLabel: t("customRangeNow"),
        }) || t("rangeCustom")
      : t(rangeLabelKey);

  // A ticker so "scanned N seconds ago" keeps counting up. Without it the memo
  // only re-ran when scannedAt or t changed and the label froze at the value
  // captured on mount.
  const [nowTick, setNowTick] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  const scannedAgo = useMemo(() => {
    const at = Number(data?.scannedAt) || 0;
    if (!at) return "—";
    const secs = Math.max(0, Math.round((nowTick - at) / 1000));
    if (secs < 60) return t("scannedAgoSec", {}).replace("{s}", String(secs));
    const mins = Math.round(secs / 60);
    if (mins < 60) return t("scannedAgoMin").replace("{m}", String(mins));
    const hrs = Math.round(mins / 60);
    return t("scannedAgoHour").replace("{h}", String(hrs));
  }, [data?.scannedAt, nowTick, t]);

  const modelOptions = useMemo(() => {
    const set = new Set();
    for (const m of modelFacet?.models || usageData?.models || []) {
      const id = m?.modelResolved || m?.model;
      if (id) set.add(id);
    }
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [usageData?.models, modelFacet?.models]);

  const openModelHistory = (rowOrId) => {
    const row = typeof rowOrId === "object" && rowOrId ? rowOrId : null;
    const modelId = row ? row.modelDisplay || row.model : rowOrId;
    const resolved = row?.modelResolved || null;
    const queryModel = row?.model || null;
    if (storeEnabled && (modelId || resolved)) {
      // Prefer resolved so multi-tool merged rows load the full pricing identity.
      setModelDetail({
        model: modelId || resolved,
        queryModel: queryModel || null,
        resolved: resolved || null,
      });
      return;
    }
    setRange("all");
    setModelFilter(resolved || modelId || "all");
  };

  const wsOptions = useMemo(() => {
    const base = !mergedDeviceView && device !== "local"
      ? peerRows
      : (() => {
          const seen = new Set();
          const out = [];
          for (const w of [...panelWorkspaces, ...peerRows]) {
            if (!w?.workspaceKey || seen.has(w.workspaceKey)) continue;
            seen.add(w.workspaceKey);
            out.push(w);
          }
          return out;
        })();
    const out = [...base];
    for (const key of workspacesSel) {
      if (out.some((w) => w.workspaceKey === key)) continue;
      const peerMatch = (peerWs || []).find((r) => r.key === key);
      out.push(
        peerMatch
          ? {
              workspaceKey: peerMatch.key,
              workspaceName: peerMatch.key === "peer:unknown"
                ? t("peerUnknownWs")
                : peerMatch.workspaceName || peerMatch.key.slice(5, 13),
              devices: peerMatch.devices || [],
              device: Array.isArray(peerMatch.devices) && peerMatch.devices.length
                ? peerMatch.devices.filter(Boolean).join(" · ")
                : null,
              scope: "peer",
            }
          : { workspaceKey: key, workspaceName: key, scope: "local" }
      );
    }
    return out;
  }, [device, mergedDeviceView, peerRows, panelWorkspaces, peerWs, workspacesSel, t]);

  const wsName = (key) => aliases[key] || wsOptions.find((w) => w.workspaceKey === key)?.workspaceName || key;

  const visibleModels = useMemo(() => usageData?.models || [], [usageData]);

  const exportModelsCsv = () => {
    const rows = visibleModels;
    if (!rows.length) return;
    downloadCsv(
      `doramonitor-models-${range}${wsActive ? "-ws" : ""}.csv`,
      rows.map((m) => ({
        model: m.model,
        display: m.modelDisplay || m.model,
        resolved: m.modelResolved || "",
        provider: m.modelProvider || "",
        tool: m.tool,
        tools: (m.tools || (m.tool ? [m.tool] : [])).join("|"),
        requests: m.requests || 0,
        totalTokens: m.totalTokens || 0,
        inputOther: m.inputOther || 0,
        output: m.output || 0,
        cacheRead: m.inputCacheRead || 0,
        cacheCreate: m.inputCacheCreation || 0,
        cost: m.cost ?? m.costCny ?? 0,
      })),
      [
        { key: "model", label: "model" },
        { key: "display", label: "display" },
        { key: "resolved", label: "resolved" },
        { key: "provider", label: "provider" },
        { key: "tool", label: "tool" },
        { key: "tools", label: "tools" },
        { key: "requests", label: "requests" },
        { key: "totalTokens", label: "total_tokens" },
        { key: "inputOther", label: "input" },
        { key: "output", label: "output" },
        { key: "cacheRead", label: "cache_read" },
        { key: "cacheCreate", label: "cache_write" },
        { key: "cost", label: `cost_${(settings.currency || "CNY").toLowerCase()}` },
      ]
    );
  };

  const displayError = error || usageError;
  const filtersNarrowed =
    toolsSel.length > 0 ||
    devicesSel.length > 0 ||
    workspacesSel.length > 0 ||
    modelsSel.length > 0 ||
    !!dayFilter ||
    range !== "all";
  const clearAllFilters = () => {
    setFilterPrefs(patchFilterPrefs({ tools: [], devices: [], workspaces: [], models: [], range: "all" }));
    setDayFilter(null);
  };

  return (
    <div className="transition-opacity duration-200">
      {loading || usageLoading ? (
        <span role="status" className="sr-only">{t("loading")}</span>
      ) : null}
      {displayError ? (
        <ErrorBar
          className="mb-5"
          message={displayError}
          onRetry={() => mainQuery.refetch()}
          retryLabel={t("retry")}
        />
      ) : null}

      <UsageFilterBar
        t={t}
        locale={locale}
        range={range}
        setRange={setRange}
        customFrom={customFrom}
        customTo={customTo}
        liveEnd={liveEnd}
        setCustomRange={setCustomRange}
        toolsSel={toolsSel}
        devicesSel={devicesSel}
        workspacesSel={workspacesSel}
        modelsSel={modelsSel}
        setFilterPrefs={setFilterPrefs}
        availableTools={availableTools}
        usageTools={toolFacet?.tools}
        usageModels={modelFacet?.models}
        modelOptions={modelOptions}
        devices={devices}
        syncInfo={syncInfo}
        storeEnabled={storeEnabled}
        wsOptions={wsOptions}
        wsName={wsName}
        dayFilter={dayFilter}
        setDayFilter={setDayFilter}
        wsActive={wsActive}
        modelActive={modelActive}
        syncing={syncRun.running}
        syncStage={syncRun.progress}
        syncCancelling={syncRun.cancelling}
        onCancelSync={syncRun.cancel}
        canExport={!!visibleModels.length}
        onExportCsv={exportModelsCsv}
        onSync={async () => {
          setSyncMessage(null);
          try {
            const result = await syncRun.start();
            if (result.cancelled) {
              const text = t("syncCancelled");
              setSyncMessage({ kind: "info", text });
              toast(text);
            } else {
              const problem = result.uploadError || result.error;
              if (problem) {
                const text = fill(t("syncFailed"), { reason: problem });
                setSyncMessage({ kind: "error", text });
                toast.error(text);
              } else {
                const text = fill(t("syncComplete"), { n: (result.peers || []).length });
                setSyncMessage({ kind: "success", text });
                toast.success(text);
              }
            }
            await queryClient.invalidateQueries({ queryKey: ["usage"], refetchType: "active" });
            await queryClient.invalidateQueries({ queryKey: ["usage-meta"], refetchType: "active" });
          } catch (e) {
            const text = fill(t("syncFailed"), { reason: e.message || String(e) });
            setSyncMessage({ kind: "error", text });
            toast.error(text);
          }
        }}
      />

      {loading || usageLoading ? <InsightsSkeleton /> : null}

      <div className={cn((loading || usageLoading) && "hidden")}>
      {syncMessage ? (
        <div
          role="status"
          className={cn(
            "mb-3 text-xs",
            syncMessage.kind === "error"
              ? "text-destructive"
              : syncMessage.kind === "info"
                ? "text-muted-foreground"
                : "text-success"
          )}
        >
          {syncMessage.text}
        </div>
      ) : null}

      {/* Workspace panel — secondary; filter menus are primary */}
      {storeEnabled ? (
        <details className="group mb-4">
          <summary
            className="list-none [&::-webkit-details-marker]:hidden"
            aria-label={t("workspacePanelToggle")}
          >
            <span className="inline-flex h-10 w-full cursor-pointer items-center justify-between gap-3 rounded-md border border-border/70 bg-secondary/40 px-3 text-sm font-medium text-foreground transition-colors hover:bg-secondary/70 sm:w-auto sm:min-w-[18rem]">
              <span className="inline-flex min-w-0 items-center gap-2">
                <FolderOpen className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
                <span className="truncate">{t("workspacePanelToggle")}</span>
                <span className="hidden truncate text-xs font-normal text-muted-foreground sm:inline">
                  {t("workspacePanelToggleHint")}
                </span>
              </span>
              <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-180" aria-hidden />
            </span>
          </summary>
          <div className="mt-2">
            <WorkspacePanel
              workspaces={panelWorkspaces}
              activeKey={workspacesSel[0] || "all"}
              onSelect={setWsFilter}
              t={t}
              locale={locale}
              aliases={aliases}
              onAliasesChanged={setAliases}
              note={modelActive && (mergedDeviceView || device !== "local") && peerRows.length > 0 ? t("peerWsNoModelFilter") : null}
              toolById={toolById}
              deviceView={device}
            />
          </div>
        </details>
      ) : null}

      {/* 热力 + 趋势：跟随顶栏时间范围；单击日期筛选下方三表 */}
      <div className="mb-5">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold tracking-tight">{t("insightChartsTitle")}</h2>
            <p className="t-caption mt-0.5">{t("insightChartsHint")}</p>
          </div>
          <span className="t-caption">{rangeDisplayLabel}</span>
        </div>
        <Card>
          <CardContent className="space-y-5 pt-5">
            {/* 第一行：汇总面板（左）+ 经典热力图（右），同高 */}
            <div className="lg:grid lg:grid-cols-[minmax(0,1fr)_minmax(340px,380px)] lg:gap-6">
              <div className="min-w-0">
                <InsightSummary
                  t={t}
                  locale={locale}
                  moneyCfg={moneyCfg}
                  rows={insightSummary.rows}
                  sessions={insightSummary.sessions}
                  previous={usageData?.previous || null}
                  loading={usageLoading || loading}
                  emptyHint={filtersNarrowed ? t("emptyFilteredHint") : t("emptyNoDataHint")}
                  emptyAction={
                    filtersNarrowed ? (
                      <Button variant="outline" size="sm" onClick={clearAllFilters}>
                        {t("clearFilters")}
                      </Button>
                    ) : null
                  }
                />
              </div>
              <div className="flex min-w-0 flex-col border-t border-border/60 pt-4 lg:border-l lg:border-t-0 lg:pl-6 lg:pt-0">
                <div className="mb-2.5 flex items-baseline justify-between gap-2">
                  <h3 className="shrink-0 whitespace-nowrap text-sm font-medium tracking-tight">
                    {t("heatmap")}
                  </h3>
                  <p className="t-caption min-w-0 text-right">{t("heatmapHint")}</p>
                </div>
                <div className="min-h-0 flex-1">
                  <Heatmap
                    heatmap={heatmap}
                    locale={locale}
                    t={t}
                    moneyCfg={moneyCfg}
                    dense
                    fit={isLg}
                    selectedDate={dayFilter}
                    onDayClick={
                      storeEnabled
                        ? (cell) => setDayFilter((prev) => (prev === cell.date ? null : cell.date))
                        : undefined
                    }
                  />
                </div>
              </div>
            </div>
            {/* 第二行：每日趋势（整宽） */}
            <div className="border-t border-border/60 pt-4">
              <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-baseline gap-2">
                  <h3 className="text-sm font-medium tracking-tight">{t("dailyTrend")}</h3>
                  <p className="t-caption">{t("dailyTrendHint")}</p>
                </div>
                <Tabs value={trendDim} onValueChange={setTrendDim}>
                  <TabsList className="h-7" aria-label={t("trendDim")}>
                    <TabsTrigger value="model" className="px-2.5 text-xs">{t("trendDimModel")}</TabsTrigger>
                    <TabsTrigger value="tool" className="px-2.5 text-xs">{t("trendDimTool")}</TabsTrigger>
                  </TabsList>
                </Tabs>
              </div>
              <ProviderAreaChart
                labels={insightTrendChart.labels}
                series={insightTrendChart.series}
                metric="tokens"
                resolution="day"
                t={t}
                moneyCfg={moneyCfg}
                legendMark="swatch"
                onPointClick={
                  storeEnabled
                    ? (i) => {
                        const date = insightTrendChart.dates[i];
                        if (!date) return;
                        setDayFilter((prev) => (prev === date ? null : date));
                      }
                    : undefined
                }
              />
            </div>
          </CardContent>
        </Card>
      </div>

      {/* 请求日志 / 工具 / 模型 切换卡 */}
      {storeEnabled ? (
        <InsightTables
          t={t}
          locale={locale}
          moneyCfg={moneyCfg}
          range={range}
          customFrom={customFrom}
          customTo={customToEffective}
          liveEnd={liveEnd}
          tool={effectiveTool}
          device={device}
          workspace={wsFilter}
          modelFilter={modelFilter}
          dayFilter={dayFilter}
          tools={visibleUsageTools}
          models={dayFilter ? dayUsageData?.models || [] : visibleModels}
          toolById={toolById}
          loading={usageLoading}
          peerWorkspaceNoDetail={
            peerSelected && !(usageData?.peerMerged?.requestDetail || (usageData?.models || []).length)
          }
          onSelectModel={openModelHistory}
          active={active}
        />
      ) : (
        <Card className="mb-5 shadow-none">
          <CardContent className="p-4">
            <EmptyState message={t("noData")} hint={t("noDataStoreHint")} />
          </CardContent>
        </Card>
      )}
      <ModelDetailDialog
        model={modelDetail?.model || null}
        queryModel={modelDetail?.queryModel || null}
        resolved={modelDetail?.resolved || null}
        note={hasPeers && device !== "local" ? t("detailLocalNote") : null}
        range={range}
        bounds={customBounds}
        device={device}
        tool={effectiveTool}
        workspace={wsFilter}
        open={!!modelDetail}
        onOpenChange={(v) => !v && setModelDetail(null)}
        t={t}
        locale={locale}
        moneyCfg={moneyCfg}
        showToolColumn={showToolColumn}
        toolById={toolById}
      />

      {toolNote ? (
        <div className="mb-3 rounded-lg border border-warning/30 bg-warning/10 px-4 py-2.5 text-xs text-warning">
          {toolNote}
        </div>
      ) : null}

      {data?.scannedAt ? (
        <footer className="text-xs text-muted-foreground">
          {`${t("lastScan")}: ${fmtTime(data.scannedAt, locale)} (${scannedAgo})`}
        </footer>
      ) : null}
      </div>
    </div>
  );
}

function InsightsSkeleton() {
  return (
    <div className="space-y-5" aria-hidden>
      <div className="lg:grid lg:grid-cols-[minmax(0,1fr)_minmax(340px,380px)] lg:gap-6">
        <div className="space-y-3">
          <div className="skeleton h-10 w-40" />
          <div className="skeleton h-4 w-28" />
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="space-y-1.5">
              <div className="flex items-center justify-between gap-3">
                <div className="skeleton h-4 w-36" />
                <div className="skeleton h-4 w-16" />
              </div>
              <div className="skeleton h-1 w-full rounded-full" />
            </div>
          ))}
        </div>
        <div className="skeleton mt-4 h-[260px] rounded-lg lg:mt-0" />
      </div>
      <div className="skeleton h-[340px] rounded-lg" />
      <div className="skeleton h-64 rounded-lg" />
    </div>
  );
}
