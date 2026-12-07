import React, { useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import { FolderOpen } from "@/components/icons";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ProviderAreaChart } from "@/components/usage/ProviderAreaChart";
import { Heatmap } from "@/components/Heatmap";
import { fmtInt, fmtPct, fmtTime, fmtTokens, fmtMoney, fmtCredits, fmtSpeed, fmtTtft } from "@/format";
import { fill } from "@/i18n";
import {
  fetchPeerWorkspaces,
  fetchUsageQuery,
  fetchWorkspaceAliases,
  syncNow,
} from "@/lib/backend";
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
import { patchFilterPrefs } from "@/lib/filter-prefs";
import { modelLabel } from "@/lib/labels";
import { isTtftApprox, rowTtftApprox, showCacheAssumed, showRequestsUnknown } from "@/lib/cursor-notes";

const RANGE_KEYS = RANGE_PRESETS;
const PAGE_SIZE_OPTIONS = [20, 50, 100];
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
  loadSummary,
  hiddenTools = [],
  active = true,
}) {
  const [aliases, setAliases] = useState({});
  const [usageData, setUsageData] = useState(null);
  const [usageDataKey, setUsageDataKey] = useState(null);
  const [usageLoading, setUsageLoading] = useState(false);
  const [usageError, setUsageError] = useState(null);
  const [pendingMainKey, setPendingMainKey] = useState(null);
  const aliasesLoadedRef = useRef(false);
  const lastUsageSigRef = useRef(null);
  const lastDaySigRef = useRef(null);
  const lastPeerSigRef = useRef(null);
  const [dayFilter, setDayFilter] = useState(null);
  const [dayUsageData, setDayUsageData] = useState(null);
  const [modelDetail, setModelDetail] = useState(null);
  const [recentPage, setRecentPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [syncing, setSyncing] = useState(false);
  const [syncMessage, setSyncMessage] = useState(null);
  const [peerWs, setPeerWs] = useState(null);
  const [trendDim, setTrendDim] = useState(() => {
    const raw = localStorage.getItem("kcd_trend_dim");
    return raw === "tool" || raw === "model" ? raw : "model";
  });

  const storeEnabled = !!data?.storeEnabled;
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
  /** 用量接口的区间参数：预设走 range，自定义走精确毫秒窗口。 */
  const rangeParams = useMemo(
    () => (customRangeSpec ? { from: customRangeSpec.from, to: customRangeSpec.to } : { range }),
    [customRangeSpec, range]
  );
  const customBounds = customRangeSpec ? rangeParams : null;
  const rangeKey = customRangeSpec ? `custom:${customRangeSpec.from}:${customRangeSpec.to}` : range;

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
  const mainUsageSig = `${mainTargetKey}|${data?.scannedAt ?? ""}`;

  const usageSeq = useRef(0);
  useEffect(() => {
    if (!active) return undefined;
    if (!insightsActive || !storeEnabled) {
      setUsageData(null);
      setUsageError(null);
      setPendingMainKey(null);
      lastUsageSigRef.current = null;
      return undefined;
    }
    if (lastUsageSigRef.current === mainUsageSig) {
      return undefined;
    }
    const seq = ++usageSeq.current;
    setUsageLoading(true);
    setUsageError(null);
    setPendingMainKey(mainTargetKey);
    fetchUsageQuery({ ...mainParams, perRange: 1 })
      .then((d) => {
        if (seq === usageSeq.current) {
          lastUsageSigRef.current = mainUsageSig;
          setUsageData(d);
          setUsageDataKey(mainTargetKey);
        }
      })
      .catch((e) => {
        if (seq === usageSeq.current) {
          lastUsageSigRef.current = null;
          setUsageData(null);
          setUsageError(e?.message || String(e));
        }
      })
      .finally(() => {
        if (seq === usageSeq.current) {
          setUsageLoading(false);
          setPendingMainKey(null);
        }
      });
    return undefined;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, insightsActive, storeEnabled, mainUsageSig]);

  const daySig = `${dayFilter || ""}|${rangeKey}|${effectiveTool}|${device}|${wsFilter}|${modelFilter}|${data?.scannedAt ?? ""}`;
  const dayUsageSeq = useRef(0);
  useEffect(() => {
    if (!active) return undefined;
    if (!insightsActive || !dayFilter) {
      setDayUsageData(null);
      lastDaySigRef.current = null;
      return undefined;
    }
    if (lastDaySigRef.current === daySig) return undefined;
    const seq = ++dayUsageSeq.current;
    fetchUsageQuery({
      day: dayFilter,
      ...(customBounds || {}),
      tool: effectiveTool,
      workspace: wsFilter,
      model: modelFilter,
      device,
    })
      .then((d) => {
        if (seq === dayUsageSeq.current) {
          lastDaySigRef.current = daySig;
          setDayUsageData(d);
        }
      })
      .catch(() => {
        if (seq === dayUsageSeq.current) {
          lastDaySigRef.current = null;
          setDayUsageData(null);
        }
      });
    return undefined;
  }, [active, insightsActive, dayFilter, daySig]);

  // 区间本身变化（含自定义起止/「跟随当前」开关）时清掉单日下钻；跟随当前时的 to 滚动不算变化。
  const rangeIdentity = range === "custom" ? `custom:${customFrom}:${customTo}:${liveEnd}` : range;
  useEffect(() => {
    setDayFilter(null);
    setRecentPage(1);
  }, [rangeIdentity, effectiveTool, device, modelFilter]);

  const peerSig = `${peerDeviceParam}|${effectiveTool}|${peerFetchRange}|${rangeKey}|${data?.scannedAt ?? ""}`;
  useEffect(() => {
    if (!active) return undefined;
    if (!storeEnabled || !hasPeers || (!mergedDeviceView && device === "local")) {
      setPeerWs(null);
      lastPeerSigRef.current = null;
      return undefined;
    }
    if (lastPeerSigRef.current === peerSig) return undefined;
    let alive = true;
    fetchPeerWorkspaces(peerDeviceParam, effectiveTool, peerFetchRange, customBounds || {})
      .then((d) => {
        if (alive) {
          lastPeerSigRef.current = peerSig;
          setPeerWs(d.rows || []);
        }
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, storeEnabled, hasPeers, mergedDeviceView, device, peerSig]);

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

  const stats = data?.stats || { daily: [], models: [], recent: [] };
  const meta = data?.meta || {};
  const insightHeatDays = Math.min(chartDaysForRange(range, customRangeSpec), CHART_MAX_DAYS);
  const insightRange = insightHeatDays <= 7 ? "7d" : "30d";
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

  // 固定近 90 天、不受顶部筛选影响的热力图数据（单独拉取，类 GitHub 活动图）
  const heatSeq = useRef(0);
  const [heatmapData, setHeatmapData] = useState(null);
  useEffect(() => {
    if (!insightsActive || !storeEnabled) {
      setHeatmapData(null);
      return undefined;
    }
    const seq = ++heatSeq.current;
    fetchUsageQuery({
      range: "90d",
      tool: "all",
      workspace: "all",
      model: "all",
      device: "all",
      perRange: 1,
    })
      .then((d) => {
        if (seq === heatSeq.current) setHeatmapData(d);
      })
      .catch(() => {
        if (seq === heatSeq.current) setHeatmapData(null);
      });
    return undefined;
  }, [insightsActive, storeEnabled, data?.scannedAt]);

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
    return data?.heatmaps?.[insightRange] || data?.heatmap || null;
  }, [heatmapData, insightRange, data?.heatmaps, data?.heatmap, settings.currency, settings.fxRate]);

  const dailyTrend = (usageData?.daily?.length
    ? {
        daily: sliceDailyRows(usageData.daily, insightHeatDays, heatEndMs),
        dailyByModel: sliceChartBundle(usageData.dailyByModel, insightHeatDays),
      }
    : null)
    || peerDailyTrend
    || data?.dailyTrends?.[insightRange]
    || stats;

  const insightTrendChart = useMemo(() => {
    const hourlyRange =
      range === "24h" ||
      range === "today" ||
      Boolean(customRangeSpec && customRangeSpec.to - customRangeSpec.from <= HOURLY_WINDOW_MS);
    const paintHourly = (bundle, colorFor, { filterTools = false } = {}) => {
      if (!bundle?.labels?.length) return null;
      const raw = filterTools
        ? filterVisibleSeries(bundle.series || [], hiddenTools, visibilityDevice, multiDevice)
        : (bundle.series || []);
      return {
        labels: bundle.labels,
        dates: bundle.labels,
        series: raw.slice(0, 9).map((s, i) => ({
          key: s.key,
          label: s.isOthers ? t("dailyOthers") : (s.label || s.modelDisplay || s.key),
          color: colorFor(s, i),
          values: s.values || [],
        })),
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
        series: raw.slice(0, 9).map((s, i) => ({
          key: s.key,
          label: s.isOthers ? t("dailyOthers") : (s.label || s.modelDisplay || s.key),
          color: colorFor(s, i),
          values: s.values || [],
        })),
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

  const allModels = data?.allModels || [];
  const allModelCount = data?.allModelCount ?? allModels.length;
  const rangeModelCount = (stats.models || []).length;
  const toolsList = data?.tools || [];
  const peerToolSet = useMemo(() => new Set(data?.peerTools || []), [data?.peerTools]);
  const availableTools = useMemo(() => {
    const base = toolsList.filter((x) => x.available || peerToolSet.has(x.id));
    if (multiDevice) return base;
    return filterVisibleTools(base, hiddenTools, visibilityDevice);
  }, [toolsList, peerToolSet, hiddenTools, visibilityDevice, multiDevice]);
  const byTool = useMemo(
    () => filterVisibleToolRows(data?.byTool || [], hiddenTools, { deviceId: visibilityDevice, multiDevice }),
    [data?.byTool, hiddenTools, visibilityDevice, multiDevice]
  );
  const visibleUsageTools = useMemo(() => {
    const rows = dayFilter
      ? dayUsageData?.tools || []
      : wsActive || peerSelected
        ? usageData?.tools || []
        : usageData?.tools || data?.byTool || [];
    return filterVisibleToolRows(rows, hiddenTools, { deviceId: visibilityDevice, multiDevice });
  }, [dayFilter, dayUsageData, wsActive, peerSelected, usageData, data?.byTool, hiddenTools, visibilityDevice, multiDevice]);

  // 汇总面板数据：跟随洞察页顶部筛选（时间/工具/设备/工作区/模型），不随单击日期下钻。
  // usageData.tools 的费用是 costCny，需按展示币种换算；旧版 data.byTool 已换算。
  const insightSummary = useMemo(() => {
    const srcRows = usageData?.tools?.length ? usageData.tools : data?.byTool || [];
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
    const sessions = usageData?.sessions || data?.sessions || { total: 0, byTool: {} };
    return { rows, sessions };
  }, [usageData, data?.byTool, data?.sessions, hiddenTools, visibilityDevice, multiDevice, settings.currency, settings.fxRate]);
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
  const cursorVisible =
    toolsSel.includes("cursor") ||
    ((toolsSel.length === 0 || toolsSel.includes("all")) &&
      (usageData?.tools || data?.byTool || []).some(
        (x) => (x.tool || x.id) === "cursor" && (x.totalTokens || 0) > 0
      ));
  const toolNote = activeTool?.creditsOnly
    ? t("toolNoTokenNote")
    : activeTool?.noteKey
      ? t(activeTool.noteKey)
      : cursorVisible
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

  const scannedAgo = useMemo(() => {
    const at = Number(data?.scannedAt) || 0;
    if (!at) return "—";
    const secs = Math.max(0, Math.round((Date.now() - at) / 1000));
    if (secs < 60) return t("scannedAgoSec", {}).replace("{s}", String(secs));
    const mins = Math.round(secs / 60);
    if (mins < 60) return t("scannedAgoMin").replace("{m}", String(mins));
    const hrs = Math.round(mins / 60);
    return t("scannedAgoHour").replace("{h}", String(hrs));
  }, [data?.scannedAt, t]);

  const modelOptions = useMemo(() => {
    const set = new Set();
    const add = (m) => {
      const id = m?.modelResolved || m?.model;
      if (id) set.add(id);
    };
    if (allModels.length) {
      for (const m of allModels) add(m);
    } else {
      for (const m of stats.models || []) add(m);
      for (const r of stats.recent || []) add(r);
    }
    for (const m of modelFacet?.models || usageData?.models || []) add(m);
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [allModels, stats.models, stats.recent, usageData?.models, modelFacet?.models]);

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
    setRecentPage(1);
  };

  const wsOptions = useMemo(() => {
    const base = !mergedDeviceView && device !== "local"
      ? peerRows
      : (() => {
          const seen = new Set();
          const out = [];
          for (const w of [...panelWorkspaces, ...(data?.storeWorkspaces || []), ...peerRows]) {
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
          : (data?.storeWorkspaces || []).find((w) => w.workspaceKey === key)
            || { workspaceKey: key, workspaceName: key, scope: "local" }
      );
    }
    return out;
  }, [device, mergedDeviceView, peerRows, panelWorkspaces, peerWs, data?.storeWorkspaces, workspacesSel, t]);

  const wsName = (key) => aliases[key] || wsOptions.find((w) => w.workspaceKey === key)?.workspaceName || key;

  const visibleModels = useMemo(() => {
    // Prefer usageQuery models whenever the store path has loaded — keeps tools/charts/CSV aligned.
    if (storeEnabled && usageData?.models) return usageData.models;
    if (wsActive || peerSelected) return usageData?.models || [];
    const rows = stats.models || [];
    if (!modelActive) return rows;
    return rows.filter(
      (m) => modelsSel.includes(m.model) || modelsSel.includes(m.modelResolved)
    );
  }, [storeEnabled, usageData, wsActive, peerSelected, stats.models, modelActive, modelsSel]);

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

  const filteredRecent = useMemo(() => {
    const list = stats.recent || [];
    if (modelFilter === "all") return list;
    const selected = new Set(String(modelFilter).split(",").map((s) => s.trim()).filter(Boolean));
    if (!selected.size) return list;
    return list.filter(
      (r) => selected.has(r.model) || selected.has(r.modelResolved) || selected.has(r.modelDisplay)
    );
  }, [stats.recent, modelFilter]);

  const recentPages = Math.max(1, Math.ceil(filteredRecent.length / pageSize));
  const safePage = Math.min(recentPage, recentPages);
  const pageSlice = useMemo(() => {
    const start = (safePage - 1) * pageSize;
    return filteredRecent.slice(start, start + pageSize);
  }, [filteredRecent, safePage, pageSize]);

  useEffect(() => {
    if (recentPage > recentPages) setRecentPage(recentPages);
  }, [recentPage, recentPages]);

  const displayError = error || usageError;

  return (
    <div
      className={cn("transition-opacity duration-200", (loading || usageLoading) && "opacity-60")}
      aria-busy={loading || usageLoading || undefined}
    >
      {loading || usageLoading ? (
        <span role="status" className="sr-only">{t("loading")}</span>
      ) : null}
      {displayError ? (
        <div className="mb-5 rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive">
          {displayError}
        </div>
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
        byTool={byTool}
        usageTools={toolFacet?.tools}
        usageModels={modelFacet?.models}
        statsModels={stats.models}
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
        syncing={syncing}
        canExport={!!visibleModels.length}
        onExportCsv={exportModelsCsv}
        onSync={async () => {
          setSyncing(true);
          setSyncMessage(null);
          try {
            const result = await syncNow();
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
            await loadSummary({ refresh: true });
          } catch (e) {
            const text = fill(t("syncFailed"), { reason: e.message || String(e) });
            setSyncMessage({ kind: "error", text });
            toast.error(text);
          } finally {
            setSyncing(false);
          }
        }}
      />

      {syncMessage ? (
        <div
          role="status"
          className={cn(
            "mb-3 text-xs",
            syncMessage.kind === "error" ? "text-destructive" : "text-success"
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
                  loading={usageLoading || loading}
                />
              </div>
              <div className="flex min-w-0 flex-col border-t border-border/60 pt-4 lg:border-l lg:border-t-0 lg:pl-6 lg:pt-0">
                <div className="mb-2.5 flex items-baseline justify-between gap-2">
                  <h3 className="text-sm font-medium tracking-tight">{t("heatmap")}</h3>
                  <p className="t-caption">{t("heatmapHint")}</p>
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

      {/* 无行存时的旧模型表（有行存时改用下方 InsightTables） */}
      {!storeEnabled ? (
      <div className="mb-5">
        <Card>
          <CardHeader className="space-y-2">
            <div className="flex flex-row items-start justify-between gap-2">
              <div>
                <CardTitle>{t("modelStats")}</CardTitle>
                <CardDescription className="mt-1">
                  {fill(t("modelsInRange"), { n: rangeModelCount })}
                  {allModelCount > rangeModelCount
                    ? ` · ${fill(t("modelsAllTime"), { n: allModelCount })}`
                    : ""}
                  {" · "}
                  {rangeDisplayLabel}
                </CardDescription>
              </div>
              {range !== "all" && allModelCount > rangeModelCount ? (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => setRange("all")}
                >
                  {t("viewAllHistory")}
                </Button>
              ) : null}
            </div>
          </CardHeader>
          <CardContent className="px-0 pb-2">
            <div className="max-h-[360px] overflow-auto thin-scroll">
              <Table>
                <TableHeader className="sticky top-0 z-10 bg-card">
                  <TableRow>
                    <TableHead>{t("model")}</TableHead>
                    {showToolColumn ? <TableHead>{t("tool")}</TableHead> : null}
                    <TableHead className="text-right">{t("requests")}</TableHead>
                    <TableHead className="text-right">{t("tokens")}</TableHead>
                    <TableHead className="text-right" title={t("avgSpeedHint")}>
                      {t("avgSpeed")}
                      <span className="ml-1 text-[10px] font-normal text-muted-foreground">{t("speedUnit")}</span>
                    </TableHead>
                    <TableHead className="text-right" title={t("avgTtftHint")}>{t("avgTtft")}</TableHead>
                    <TableHead className="text-right">{t("cacheHitRate")}</TableHead>
                    <TableHead className="text-right">{t("cost")}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {(stats.models || []).length === 0 ? (
                    <TableRow>
                      <TableCell
                        colSpan={showToolColumn ? 8 : 7}
                        className="text-center text-muted-foreground"
                      >
                        {t("noData")}
                      </TableCell>
                    </TableRow>
                  ) : (
                    (stats.models || []).map((m) => {
                      const viaTools = m.tools?.length ? m.tools : m.tool ? [m.tool] : [];
                      return (
                      <TableRow
                        key={m.modelResolved || `${m.tool}-${m.model}`}
                        className="cursor-pointer"
                        tabIndex={0}
                        role="button"
                        aria-label={fill(t("viewModelHistory"), { model: modelLabel(m) })}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            openModelHistory(m);
                          }
                        }}
                        onClick={() => openModelHistory(m)}
                      >
                        <TableCell className="max-w-[240px]">
                          <div className="flex min-w-0 flex-col gap-1">
                            <span
                              className="truncate font-medium"
                              title={m.model}
                            >
                              {modelLabel(m)}
                            </span>
                            <div className="flex flex-wrap items-center gap-1">
                              {m.modelDisplay && m.modelDisplay !== m.model ? (
                                <span className="truncate text-[11px] text-muted-foreground">
                                  {m.model}
                                </span>
                              ) : null}
                              {m.costEstimated ? (
                                <Badge variant="warn">{t("estimated")}</Badge>
                              ) : m.priceId ? (
                                <Badge variant="success">{t("official")}</Badge>
                              ) : null}
                            </div>
                          </div>
                        </TableCell>
                        {showToolColumn ? (
                          <TableCell>
                            <span className="inline-flex flex-wrap items-center gap-2">
                              {viaTools.map((tid) => {
                                const meta = toolById.get(tid);
                                return (
                                  <span
                                    key={tid}
                                    className="inline-flex items-center gap-1.5 text-[11px] text-muted-foreground"
                                    title={meta?.label || tid}
                                  >
                                    <span
                                      className="inline-block h-1.5 w-1.5 rounded-full"
                                      style={{ backgroundColor: meta?.color }}
                                      aria-hidden
                                    />
                                    {meta?.label || tid}
                                  </span>
                                );
                              })}
                            </span>
                          </TableCell>
                        ) : null}
                        <TableCell
                          className="text-right num"
                          title={showRequestsUnknown(m) ? t("cursorNoRequestsHint") : undefined}
                        >
                          {fmtInt(m.requests, locale)}
                          {showRequestsUnknown(m) ? (
                            <span className="ml-1 text-[10px] text-muted-foreground">
                              {t("cursorNoRequestsNote")}
                            </span>
                          ) : null}
                        </TableCell>
                        <TableCell className="text-right num">
                          {fmtTokens(m.totalTokens)}
                        </TableCell>
                        <TableCell className="text-right num" title={t("avgSpeedHint")}>
                          {fmtSpeed(m.avgSpeed)}
                        </TableCell>
                        <TableCell className="text-right num" title={t("avgTtftHint")}>
                          {fmtTtft(m.avgTtft, { approx: rowTtftApprox(m) })}
                        </TableCell>
                        <TableCell className="text-right num">
                          {fmtPct(m.cacheHitRate)}
                          {showCacheAssumed(m) ? (
                            <span className="ml-1 text-[10px] text-muted-foreground">
                              {t("homeCursorCacheAssumed")}
                            </span>
                          ) : null}
                        </TableCell>
                        <TableCell className="text-right num">
                          {m.credits > 0
                            ? `${fmtCredits(m.credits)} cr`
                            : fmtMoney(m.cost, moneyCfg)}
                        </TableCell>
                      </TableRow>
                      );
                    })
                  )}
                </TableBody>
              </Table>
            </div>
          </CardContent>
        </Card>
      </div>
      ) : null}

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
        />
      ) : null}

      {/* All-time model roster (only on the legacy no-store path) */}
      {!storeEnabled && allModels.length > 0 && range !== "all" ? (
        <Card className="mb-5">
          <CardHeader>
            <CardTitle>{t("allModelsTitle")}</CardTitle>
            <CardDescription>{t("allModelsHint")}</CardDescription>
          </CardHeader>
          <CardContent className="px-0 pb-2">
            <div className="max-h-[280px] overflow-auto thin-scroll">
              <Table>
                <TableHeader className="sticky top-0 z-10 bg-card">
                  <TableRow>
                    <TableHead>{t("model")}</TableHead>
                    <TableHead className="text-right">{t("requests")}</TableHead>
                    <TableHead className="text-right">{t("tokens")}</TableHead>
                    <TableHead className="text-right">{t("cost")}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {allModels.map((m) => (
                    <TableRow
                      key={`all-${m.modelResolved || m.model}`}
                      className="cursor-pointer"
                      tabIndex={0}
                      role="button"
                      aria-label={fill(t("viewModelHistory"), { model: modelLabel(m) })}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          openModelHistory(m);
                        }
                      }}
                      onClick={() => openModelHistory(m)}
                    >
                      <TableCell className="max-w-[280px]">
                        <div className="flex min-w-0 flex-col gap-0.5">
                          <span className="truncate font-medium" title={m.model}>
                            {modelLabel(m)}
                          </span>
                          {m.modelDisplay && m.modelDisplay !== m.model ? (
                            <span className="truncate text-[11px] text-muted-foreground">
                              {m.model}
                            </span>
                          ) : null}
                        </div>
                      </TableCell>
                      <TableCell className="text-right num">
                        {fmtInt(m.requests, locale)}
                      </TableCell>
                      <TableCell className="text-right num">
                        {fmtTokens(m.totalTokens)}
                      </TableCell>
                      <TableCell className="text-right num">
                        {fmtMoney(m.cost, moneyCfg)}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          </CardContent>
        </Card>
      ) : null}

      {/* Legacy recent table when row-store unavailable */}
      {!storeEnabled ? (
      <Card className="mb-5">
        <CardHeader className="space-y-3">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <CardTitle>{t("recent")}</CardTitle>
              <CardDescription className="mt-1">
                {fill(t("showing"), {
                  from:
                    filteredRecent.length === 0
                      ? 0
                      : (safePage - 1) * pageSize + 1,
                  to: Math.min(safePage * pageSize, filteredRecent.length),
                  total: filteredRecent.length,
                })}
                {stats.recentTotal && stats.recentTotal > filteredRecent.length
                  ? ` · ${fmtInt(stats.recentTotal, locale)} ${t("records")}`
                  : ""}
              </CardDescription>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Select
                value={modelFilter}
                onValueChange={(v) => {
                  setModelFilter(v);
                  setRecentPage(1);
                }}
              >
                <SelectTrigger className="w-[220px]" aria-label={t("filterModel")}>
                  <SelectValue placeholder={t("filterModel")} />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">{t("allModels")}</SelectItem>
                  {modelOptions.map((m) => (
                    <SelectItem key={m} value={m}>
                      {m}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Select
                value={String(pageSize)}
                onValueChange={(v) => {
                  setPageSize(Number(v));
                  setRecentPage(1);
                }}
              >
                <SelectTrigger className="w-[110px]" aria-label={t("rowsPerPage")}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {PAGE_SIZE_OPTIONS.map((n) => (
                    <SelectItem key={n} value={String(n)}>
                      {t("rowsPerPage")} {n}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
        </CardHeader>
        <CardContent className="px-0 pb-3">
          <div className="max-h-[420px] overflow-auto thin-scroll border-y border-border/60">
              <Table>
                <TableHeader className="sticky top-0 z-10 bg-card">
                  <TableRow>
                    <TableHead className="w-[170px]">{t("time")}</TableHead>
                    {showToolColumn ? <TableHead>{t("tool")}</TableHead> : null}
                    <TableHead>{t("model")}</TableHead>
                    <TableHead>{t("session")}</TableHead>
                    <TableHead className="text-right">{t("inputOther")}</TableHead>
                    <TableHead className="text-right">{t("output")}</TableHead>
                    <TableHead className="text-right">{t("cacheRead")}</TableHead>
                    <TableHead className="text-right">{t("cacheCreate")}</TableHead>
                    <TableHead className="text-right" title={t("avgSpeedHint")}>
                      {t("avgSpeed")}
                      <span className="ml-1 text-[10px] font-normal text-muted-foreground">{t("speedUnit")}</span>
                    </TableHead>
                    <TableHead className="text-right" title={t("avgTtftHint")}>{t("avgTtft")}</TableHead>
                    <TableHead className="text-right">{t("cost")}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {pageSlice.length === 0 ? (
                    <TableRow>
                      <TableCell
                        colSpan={showToolColumn ? 11 : 10}
                        className="text-center text-muted-foreground"
                      >
                        {t("noData")}
                      </TableCell>
                    </TableRow>
                  ) : (
                    pageSlice.map((r, i) => (
                      <TableRow key={`${r.tool}-${r.time}-${r.model}-${i}`}>
                        <TableCell className="num whitespace-nowrap text-muted-foreground">
                          {fmtTime(r.time, locale)}
                        </TableCell>
                        {showToolColumn ? (
                          <TableCell>
                            <span
                              className="inline-flex items-center gap-1.5 text-[11px] text-muted-foreground"
                              title={toolById.get(r.tool)?.label || r.tool}
                            >
                              <span
                                className="inline-block h-1.5 w-1.5 rounded-full"
                                style={{ backgroundColor: toolById.get(r.tool)?.color }}
                                aria-hidden
                              />
                              {toolById.get(r.tool)?.label || r.tool}
                            </span>
                          </TableCell>
                        ) : null}
                        <TableCell className="max-w-[200px]">
                          <div className="flex min-w-0 flex-col gap-1">
                            <span className="truncate font-medium" title={r.model}>
                              {modelLabel(r)}
                            </span>
                            <div className="flex flex-wrap items-center gap-1">
                              {r.modelDisplay && r.modelDisplay !== r.model ? (
                                <span className="truncate text-[11px] text-muted-foreground">
                                  {r.model}
                                </span>
                              ) : null}
                              {r.costEstimated ? (
                                <Badge variant="warn">{t("estimated")}</Badge>
                              ) : null}
                            </div>
                          </div>
                        </TableCell>
                        <TableCell className="max-w-[160px]">
                          <span
                            className="block truncate text-[11px] text-muted-foreground"
                            title={
                              [r.project, r.session]
                                .filter(Boolean)
                                .join("/") ||
                              (typeof r.sessionHint === "string"
                                ? r.sessionHint
                                : [r.sessionHint?.workspace, r.sessionHint?.session]
                                    .filter(Boolean)
                                    .join("/") || "—")
                            }
                          >
                            {[r.project, r.session]
                              .filter(Boolean)
                              .join("/") ||
                              (typeof r.sessionHint === "string"
                                ? r.sessionHint
                                : [r.sessionHint?.workspace, r.sessionHint?.session]
                                    .filter(Boolean)
                                    .join("/") || "—")}
                          </span>
                        </TableCell>
                        <TableCell className="text-right num">
                          {fmtTokens(r.inputOther)}
                        </TableCell>
                        <TableCell className="text-right num">
                          {fmtTokens(r.output)}
                        </TableCell>
                        <TableCell className="text-right num">
                          {fmtTokens(r.inputCacheRead)}
                        </TableCell>
                        <TableCell className="text-right num">
                          {fmtTokens(r.inputCacheCreation)}
                        </TableCell>
                        <TableCell className="text-right num" title={t("avgSpeedHint")}>
                          {fmtSpeed(
                            r.output != null && r.latencyMs != null
                              ? r.output /
                                  ((r.durationMs ??
                                    (r.firstTokenMs != null
                                      ? Math.max(0, r.latencyMs - r.firstTokenMs)
                                      : r.latencyMs)) /
                                    1000)
                              : null
                          )}
                        </TableCell>
                        <TableCell className="text-right num" title={t("avgTtftHint")}>
                          {fmtTtft(r.firstTokenMs, {
                            approx:
                              r.ttftApprox === true ||
                              (r.ttftApprox !== false && isTtftApprox(r.tool)),
                          })}
                        </TableCell>
                        <TableCell className="text-right num">
                          {r.credits > 0
                            ? `${fmtCredits(r.credits)} cr`
                            : fmtMoney(r.cost, moneyCfg)}
                        </TableCell>
                      </TableRow>
                    ))
                  )}
                </TableBody>
              </Table>
          </div>
          <div className="flex flex-col gap-2 px-4 pt-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="text-xs text-muted-foreground">
              {fill(t("pageOf"), { page: safePage, pages: recentPages })}
            </div>
            <div className="flex items-center gap-2">
              <Button
                variant="secondary"
                size="sm"
                disabled={safePage <= 1}
                onClick={() => setRecentPage((p) => Math.max(1, p - 1))}
              >
                {t("pagePrev")}
              </Button>
              <Button
                variant="secondary"
                size="sm"
                disabled={safePage >= recentPages}
                onClick={() =>
                  setRecentPage((p) => Math.min(recentPages, p + 1))
                }
              >
                {t("pageNext")}
              </Button>
            </div>
          </div>
        </CardContent>
      </Card>
      ) : null}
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
        <div className="mb-3 rounded-lg border border-amber-500/30 bg-amber-500/10 px-4 py-2.5 text-xs text-warning">
          {toolNote}
        </div>
      ) : null}

      <footer className="text-xs text-muted-foreground">
        {[
          (() => {
            // Aggregate scan metadata across tools
            const metas = Object.values(meta || {});
            const files = metas.reduce((s, m) => s + (m.filesScanned || 0), 0);
            const lines = metas.reduce((s, m) => s + (m.linesSeen || 0), 0);
            const recs = metas.reduce((s, m) => s + (m.recordCount || 0), 0);
            const errs = metas.reduce((s, m) => s + ((m.errors && m.errors.length) || 0), 0);
            return [
              `${t("filesScanned")}: ${files}`,
              `${t("linesScanned")}: ${lines}`,
              `${t("records")}: ${recs}`,
              errs ? `${t("parseErrors")}: ${errs}` : null,
            ]
              .filter(Boolean)
              .join(" · ");
          })(),
          data?.scannedAt
            ? `${t("lastScan")}: ${fmtTime(data.scannedAt, locale)} (${scannedAgo})`
            : null,
        ]
          .filter(Boolean)
          .join(" · ")}
        {(() => {
          const errs = Object.values(meta || {})
            .flatMap((m) => m.errors || [])
            .slice(0, 5);
          return errs.length > 0 ? (
            <div className="mt-1 max-w-[720px] truncate text-warning" title={errs.map((e) => `${e.file || ""} ${e.message || e}`).join("\n")}>
              {errs[0]?.message || errs[0]}
              {errs.length > 1 ? ` (+${errs.length - 1})` : ""}
            </div>
          ) : null;
        })()}
      </footer>
    </div>
  );
}
