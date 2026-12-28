import {
  lazy, startTransition, Suspense, useCallback, useEffect, useLayoutEffect, useMemo,
  useRef, useState, type ReactNode,
} from "react";
import type {
  Currency,
  MetricMode,
  ModelRow,
  RangePreset,
  ToolRow,
  UsageFilterParams,
  UsageMeta,
  UsageQueryResponse,
  WorkspaceRow,
} from "../types";
import type { SharedQueryScope, UsageUrlExtras } from "../lib/routing";
import {
  fetchJson,
  fetchUsageQuery,
  isToolHiddenInActiveDevices,
  registerHiddenCachePruner,
  resolveActiveDevices,
} from "../lib/api";
import { formatWorkspaceDevices } from "../lib/format";
import { formatLocalYmd } from "../lib/visualStats";
import { Button } from "../components/Button";
import { HoverCard } from "../components/HoverCard";
import { IconClose, IconInfo } from "../components/Icons";
import { InsightTables } from "../components/InsightTables";
import { MiddleTruncate } from "../components/MiddleTruncate";
import { ModelMark } from "../components/ModelMark";
import { ProviderMark } from "../components/ProviderMark";
import { toast } from "../components/Toast";
import { QuotaConsumptionSection } from "../components/quota/QuotaConsumptionSection";
import { fmtCustomRangeLabel, type CustomRangeBounds } from "../components/RangePicker";
import { RANGE_OPTIONS } from "../components/SegmentedControl";
import { UsageFilterBar } from "../components/usage/UsageFilterBar";
import { UsageSecondaryPanels } from "../components/usage/UsageSecondaryPanels";
import { UsageSummarySection } from "../components/usage/UsageSummarySection";
import {
  UsageTrendAndRanking,
  type TrendDimension,
} from "../components/usage/UsageTrendAndRanking";
import { useQuotaConsumption } from "../hooks/useQuotaConsumption";
import "./usageLayout.css";

const ModelDetailModal = lazy(() =>
  import("../components/ModelDetailModal").then((m) => ({ default: m.ModelDetailModal })),
);

export type UsageAnchorTarget = "logs" | "heatmap" | "workspaces";

interface UsagePageProps {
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
  initialExtras: UsageUrlExtras;
  onUrlExtrasChange: (extras: UsageUrlExtras) => void;
  initialDrilldown: Partial<UsageFilterParams> | null;
  onClearDrilldown: () => void;
  jumpSection?: { target: UsageAnchorTarget; nonce: number } | null;
  onUiSettingsChanged: () => void;
  onOpenQuota?: () => void;
}

const EMPTY_TOTALS = {
  requests: 0,
  totalTokens: 0,
  credits: 0,
  inputOther: 0,
  output: 0,
  inputCacheRead: 0,
  inputCacheCreation: 0,
  costCny: 0,
  cost: 0,
  cacheSavedCny: 0,
  cacheHitRate: 0,
};

type QueryResult = { key: string; data: UsageQueryResponse };
interface UsageScope {
  key: string;
  filter: UsageFilterParams;
  facetKey: string;
  range: RangePreset;
  selectedDay: string | null;
  customFrom: number | null;
  customTo: number | null;
  liveEnd: boolean;
  tools: string[];
  rangeDisplayLabel: string;
}
type MainSnapshot = QueryResult & { scope: UsageScope; animate: boolean; settle: boolean };
type Facets = { key: string; tools: ToolRow[]; workspaces: WorkspaceRow[]; models: ModelRow[] };
const EMPTY_FACETS: Facets = { key: "", tools: [], workspaces: [], models: [] };

const usagePageStore: {
  boundary: string;
  main: MainSnapshot | null;
  heatmap: QueryResult | null;
  facets: Facets | null;
} = { boundary: "", main: null, heatmap: null, facets: null };
let usagePageMounted = 0;
let syncGeneration = 0;

function useLocalDay() {
  const [day, setDay] = useState(() => formatLocalYmd(new Date()));
  useEffect(() => {
    let timer: number;
    const update = () => {
      window.clearTimeout(timer);
      const now = new Date();
      setDay(formatLocalYmd(now));
      const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
      timer = window.setTimeout(update, midnight.getTime() - now.getTime());
    };
    update();
    document.addEventListener("visibilitychange", update);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", update);
    };
  }, []);
  return day;
}

registerHiddenCachePruner(
  () => usagePageMounted > 0,
  () => {
    usagePageStore.main = null;
    usagePageStore.heatmap = null;
    usagePageStore.facets = null;
  },
);

function readInitialMetric(): MetricMode {
  try {
    const saved = localStorage.getItem("dm_usage_metric");
    if (saved === "cost" || saved === "tokens") return saved;
  } catch {
    /* ignore */
  }
  return "tokens";
}

function readInitialTrendDim(): TrendDimension {
  try {
    const saved = localStorage.getItem("dm_trend_dim");
    if (saved === "tool" || saved === "model") return saved;
  } catch {
    /* ignore */
  }
  return "tool";
}

function splitCsvParam(raw?: string | null): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export function UsagePage(props: UsagePageProps) {
  // A visibility change must also discard open detail dialogs and in-flight chart frames.
  const boundary = JSON.stringify([
    props.device, props.meta?.devices.map((d) => [d.id, d.available]), props.meta?.hiddenTools,
  ]);
  return <UsageContent key={boundary} {...props} boundary={boundary} />;
}

function UsageContent({
  boundary,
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
  initialExtras,
  onUrlExtrasChange,
  initialDrilldown,
  onClearDrilldown,
  jumpSection,
  onUiSettingsChanged,
  onOpenQuota,
}: UsagePageProps & { boundary: string }) {
  const range = queryScope.range;
  const customFrom = queryScope.customFrom;
  const customTo = queryScope.customTo;
  const liveEnd = queryScope.liveEnd;
  const toolsSel = queryScope.tools;
  const setToolsSel = (tools: string[]) => onUpdateScope({ tools });

  const [metric, setMetric] = useState<MetricMode>(readInitialMetric);
  const [trendDim, setTrendDim] = useState<TrendDimension>(readInitialTrendDim);
  const [selectedDay, setSelectedDay] = useState<string | null>(initialExtras.day ?? null);
  const [selectedBucket, setSelectedBucket] = useState<{
    from: number;
    to: number;
    label: string;
  } | null>(null);
  const [workspacesSel, setWorkspacesSel] = useState<string[]>(() =>
    splitCsvParam(initialExtras.ws),
  );
  const [modelsSel, setModelsSel] = useState<string[]>(() => splitCsvParam(initialExtras.model));
  const [sessionFilter, setSessionFilter] = useState<{
    session: string;
    sessionScope?: string;
  } | null>(() => (initialExtras.session ? { session: initialExtras.session } : null));
  const [focusLogsSignal, setFocusLogsSignal] = useState(0);
  const [selectedModel, setSelectedModel] = useState<ModelRow | null>(null);

  const warm = usagePageStore.boundary === boundary;
  const [main, setMain] = useState(() =>
    warm && usagePageStore.main ? { ...usagePageStore.main, animate: false, settle: false } : null,
  );
  const [day, setDay] = useState<QueryResult | null>(null);
  const [heatmap, setHeatmap] = useState(warm ? usagePageStore.heatmap : null);
  const [facetResult, setFacetResult] = useState(warm ? usagePageStore.facets : null);
  const [error, setError] = useState<string | null>(null);
  const [dayError, setDayError] = useState(false);
  const [heatmapError, setHeatmapError] = useState(false);
  const [facetError, setFacetError] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [syncingNow, setSyncingNow] = useState(false);
  const [manualSyncNonce, setManualSyncNonce] = useState(syncGeneration);
  const localDay = useLocalDay();
  const version = JSON.stringify([revision, manualSyncNonce, localDay]);

  useEffect(() => {
    usagePageMounted += 1;
    if (usagePageStore.boundary !== boundary) {
      Object.assign(usagePageStore, { boundary, main: null, heatmap: null, facets: null });
    }
    return () => {
      usagePageMounted = Math.max(0, usagePageMounted - 1);
    };
  }, [boundary]);

  // Sync URL extras (day / ws / model / session) back to App URL serializer
  useEffect(() => {
    onUrlExtrasChange({
      day: selectedDay,
      ws: workspacesSel.length > 0 ? workspacesSel.join(",") : null,
      model: modelsSel.length > 0 ? modelsSel.join(",") : null,
      session: sessionFilter?.session ?? null,
    });
  }, [selectedDay, workspacesSel, modelsSel, sessionFilter, onUrlExtrasChange]);

  const drilldownScrollTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (drilldownScrollTimerRef.current != null) {
        window.clearTimeout(drilldownScrollTimerRef.current);
      }
    };
  }, []);

  // Apply external drilldown requests (e.g. from SessionsPage)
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
      scopePatch.devices =
        initialDrilldown.device === "all" ? [] : initialDrilldown.device.split(",");
    }
    if (Object.keys(scopePatch).length > 0) {
      onUpdateScope(scopePatch);
    }
    setSelectedDay(initialDrilldown.day ?? null);
    setSelectedBucket(null);
    setWorkspacesSel(splitCsvParam(initialDrilldown.workspace));
    setModelsSel(splitCsvParam(initialDrilldown.model));
    setSessionFilter(
      initialDrilldown.session
        ? { session: initialDrilldown.session, sessionScope: initialDrilldown.sessionScope }
        : null,
    );
    setFocusLogsSignal((n) => n + 1);
    onClearDrilldown();
    if (drilldownScrollTimerRef.current != null) {
      window.clearTimeout(drilldownScrollTimerRef.current);
    }
    drilldownScrollTimerRef.current = window.setTimeout(() => {
      drilldownScrollTimerRef.current = null;
      document.getElementById("usage-details")?.scrollIntoView({
        behavior: "smooth",
        block: "start",
      });
    }, 60);
  }, [initialDrilldown, onClearDrilldown, onUpdateScope]);

  // Handle CommandPalette section jump anchors
  useEffect(() => {
    if (!jumpSection) return;
    if (jumpSection.target === "logs") setFocusLogsSignal((n) => n + 1);
    const idMap: Record<UsageAnchorTarget, string> = {
      logs: "usage-details",
      heatmap: "usage-heatmap",
      workspaces: "usage-workspaces",
    };
    const timer = window.setTimeout(() => {
      document.getElementById(idMap[jumpSection.target])?.scrollIntoView({
        behavior: "smooth",
        block: "start",
      });
    }, 60);
    return () => window.clearTimeout(timer);
  }, [jumpSection]);

  const changeMetric = useCallback((next: MetricMode) => {
    setMetric(next);
    try {
      localStorage.setItem("dm_usage_metric", next);
    } catch {
      /* ignore */
    }
  }, []);

  const changeTrendDim = useCallback((next: TrendDimension) => {
    setTrendDim(next);
    try {
      localStorage.setItem("dm_trend_dim", next);
    } catch {
      /* ignore */
    }
  }, []);

  const selectTrendDay = useCallback(
    (rawDate: string) => {
      const next = selectedDay === rawDate ? null : rawDate;
      setSelectedBucket(null);
      setSelectedDay(next);
      if (next) setFocusLogsSignal((n) => n + 1);
    },
    [selectedDay],
  );

  const selectTrendBucket = useCallback(
    (bucket: NonNullable<typeof selectedBucket>) => {
      const next =
        selectedBucket?.from === bucket.from && selectedBucket?.to === bucket.to ? null : bucket;
      setSelectedDay(null);
      setSelectedBucket(next);
      if (next) setFocusLogsSignal((n) => n + 1);
    },
    [selectedBucket],
  );

  const setRange = (next: Exclude<RangePreset, "custom">) => {
    onUpdateScope({ range: next, customFrom: null, customTo: null, liveEnd: false });
    setSelectedDay(null);
    setSelectedBucket(null);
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
  };

  const activeDevices = useMemo(() => resolveActiveDevices(device, meta), [device, meta]);
  const multiDevice = activeDevices.length > 1 || activeDevices[0] !== "local";
  const effectiveTool = toolsSel.length > 0 ? toolsSel.join(",") : undefined;
  const wsParam = workspacesSel.length > 0 ? workspacesSel.join(",") : undefined;
  const modelParam = modelsSel.length > 0 ? modelsSel.join(",") : undefined;

  const mainFilter: UsageFilterParams = useMemo(
    () => ({
      range: selectedDay ? "all" : range,
      day: selectedDay ?? undefined,
      from: !selectedDay && range === "custom" ? (customFrom ?? undefined) : undefined,
      to: !selectedDay && range === "custom" && !liveEnd ? (customTo ?? undefined) : undefined,
      tool: effectiveTool,
      device,
      workspace: wsParam,
      model: modelParam,
      session: sessionFilter?.session,
      sessionScope: sessionFilter?.sessionScope,
    }),
    [
      selectedDay,
      range,
      customFrom,
      customTo,
      liveEnd,
      effectiveTool,
      device,
      wsParam,
      modelParam,
      sessionFilter,
    ],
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
    return mainFilter;
  }, [mainFilter, selectedBucket]);

  const facetKey = JSON.stringify([
    boundary,
    selectedDay ?? "",
    range,
    customFrom,
    customTo,
    liveEnd,
    version,
  ]);
  const requestedScope = useMemo<UsageScope>(() => ({
    key: JSON.stringify(mainFilter),
    filter: mainFilter,
    facetKey,
    range,
    selectedDay,
    customFrom,
    customTo,
    liveEnd,
    tools: splitCsvParam(mainFilter.tool),
    rangeDisplayLabel: selectedDay
      ? `单日 ${selectedDay}`
      : range === "custom"
        ? fmtCustomRangeLabel(customFrom, customTo, liveEnd)
        : (RANGE_OPTIONS.find((r) => r.value === range)?.label ?? "今天"),
  }), [mainFilter, facetKey, range, selectedDay, customFrom, customTo, liveEnd]);

  const displayedScope = main?.scope ?? requestedScope;
  const data = main?.data ?? null;
  const heatmapData = heatmap?.data ?? null;
  const facets = facetResult ?? EMPTY_FACETS;
  const totals = data?.totals ?? EMPTY_TOTALS;
  const rangeSessions = data?.sessions;
  const sessionLabel = rangeSessions?.includesPeers || !multiDevice ? "会话" : "本机会话";
  const hasUnscopedMain = !effectiveTool && !wsParam && !modelParam && !sessionFilter;
  const hasBucketDrilldown = Boolean(selectedBucket);
  const hasDrilldown = Boolean(selectedDay || selectedBucket);
  const tableKey = JSON.stringify([tableFilter, version]);
  const heatmapKey = JSON.stringify([effectiveTool, device, wsParam, modelParam, version]);
  const loading = main?.scope !== requestedScope && !error;
  const [refreshing, setRefreshing] = useState(false);
  const [slow, setSlow] = useState(false);
  const requestSeq = useRef(0);
  const pending = useRef(true);
  const waiting = useRef(new Map<AbortSignal, () => void>());

  // Independent queries can outlive a main query (e.g. quota ignores tool changes).
  // Their own abort signals, not the main request's lifetime, own queued commits.
  const commitAux = useCallback((signal: AbortSignal, commit: () => void) => {
    if (signal.aborted) return;
    if (!pending.current) {
      startTransition(commit);
      return;
    }
    const queue = waiting.current;
    queue.set(signal, commit);
    signal.addEventListener("abort", () => queue.delete(signal), { once: true });
  }, []);

  useLayoutEffect(() => {
    pending.current = true;
    requestSeq.current++;
  }, [requestedScope]);

  const quotaConsumption = useQuotaConsumption({
    device,
    boundary,
    range: tableFilter.range,
    day: tableFilter.day,
    from: tableFilter.from,
    to: tableFilter.to,
    tools: toolsSel,
    revision: version,
    commitAux,
  });

  useEffect(() => {
    setRefreshing(false);
    setSlow(false);
    if (!loading) return;
    const progress = window.setTimeout(() => setRefreshing(true), 150);
    const hint = window.setTimeout(() => setSlow(true), 500);
    return () => {
      window.clearTimeout(progress);
      window.clearTimeout(hint);
    };
  }, [loading, requestedScope]);

  // An unfiltered main scan can still satisfy the options when a tool is picked
  // mid-flight. Its ownership ends at the range boundary, not the tool boundary.
  const facetFlight = useRef<{
    controller: AbortController;
    result: Promise<UsageQueryResponse>;
  } | null>(null);
  useEffect(() => () => {
    facetFlight.current?.controller.abort();
    facetFlight.current = null;
  }, [facetKey]);

  const publishFacets = useCallback((key: string, res: UsageQueryResponse) => {
    const next = { key, tools: res.tools, workspaces: res.workspaces, models: res.models };
    usagePageStore.facets = next;
    setFacetResult(next);
  }, []);

  useEffect(() => {
    const seq = requestSeq.current;
    const controller = new AbortController();
    setError(null);
    const result = fetchUsageQuery(
      { ...requestedScope.filter, prev: !requestedScope.selectedDay && range !== "all" },
      controller.signal,
    );
    if (hasUnscopedMain) {
      facetFlight.current?.controller.abort();
      facetFlight.current = { controller, result };
    }
    result
      .then((res) => {
        if (controller.signal.aborted || seq !== requestSeq.current) return;
        const previous = usagePageStore.main;
        const animate = Boolean(previous && previous.key !== requestedScope.key && !document.hidden);
        const snapshot = {
          scope: requestedScope,
          key: requestedScope.key,
          data: res,
          animate,
          settle: animate && previous?.data.totals.totalTokens !== res.totals.totalTokens,
        };
        usagePageStore.main = snapshot;
        pending.current = false;
        startTransition(() => {
          setMain(snapshot);
          if (hasUnscopedMain) publishFacets(facetKey, res);
          for (const [signal, commit] of waiting.current) {
            if (!signal.aborted) commit();
          }
          waiting.current.clear();
        });
      })
      .catch((err: unknown) => {
        if (facetFlight.current?.controller === controller) facetFlight.current = null;
        if (controller.signal.aborted || seq !== requestSeq.current) return;
        pending.current = false;
        startTransition(() => {
          setError(err instanceof Error ? err.message : "加载用量数据失败");
          for (const [signal, commit] of waiting.current) {
            if (!signal.aborted) commit();
          }
          waiting.current.clear();
        });
      });
    return () => {
      if (!hasUnscopedMain) controller.abort();
    };
  }, [requestedScope, facetKey, hasUnscopedMain, range, publishFacets]);

  useEffect(() => {
    setDayError(false);
    if (!hasBucketDrilldown) {
      setDay(null);
      return;
    }
    const controller = new AbortController();
    fetchUsageQuery(tableFilter, controller.signal)
      .then((res) => commitAux(controller.signal, () => setDay({ key: tableKey, data: res })))
      .catch(() => {
        if (!controller.signal.aborted) setDayError(true);
      });
    return () => controller.abort();
  }, [hasBucketDrilldown, tableFilter, tableKey, commitAux]);

  // Fixed 90-day query: independent of range preset changes.
  useEffect(() => {
    const controller = new AbortController();
    setHeatmapError(false);
    fetchUsageQuery(
      { range: "90d", view: "daily", tool: effectiveTool, device, workspace: wsParam, model: modelParam },
      controller.signal,
    ).then((res) => {
      if (controller.signal.aborted) return;
      const next = { key: heatmapKey, data: res };
      usagePageStore.heatmap = next;
      startTransition(() => setHeatmap(next));
    }).catch(() => {
      if (!controller.signal.aborted) setHeatmapError(true);
    });
    return () => controller.abort();
  }, [effectiveTool, device, wsParam, modelParam, heatmapKey]);

  // No tool/workspace/model dependency: a scoped-to-scoped change shares the same flight.
  useEffect(() => {
    setFacetError(false);
    if (hasUnscopedMain || usagePageStore.facets?.key === facetKey) return;
    const controller = new AbortController();
    const result = facetFlight.current?.result ?? fetchUsageQuery({
      range: selectedDay ? "all" : range,
      day: selectedDay ?? undefined,
      from: !selectedDay && range === "custom" ? (customFrom ?? undefined) : undefined,
      to: !selectedDay && range === "custom" && !liveEnd ? (customTo ?? undefined) : undefined,
      device,
    }, controller.signal);
    result.then((res) => {
      if (!controller.signal.aborted) startTransition(() => publishFacets(facetKey, res));
    }).catch(() => {
      if (!controller.signal.aborted) setFacetError(true);
    });
    return () => controller.abort();
  }, [hasUnscopedMain, selectedDay, range, customFrom, customTo, liveEnd, device, facetKey, publishFacets]);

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
  };

  const totalSessions = useMemo(() => {
    if (!rangeSessions) return 0;
    if (displayedScope.tools.length > 0) {
      return displayedScope.tools.reduce((sum, id) => sum + (rangeSessions.byTool[id] ?? 0), 0);
    }
    return rangeSessions.total;
  }, [rangeSessions, displayedScope]);

  const shown = displayedScope.filter;
  const workspaceRows = shown.workspace && !shown.tool && !shown.model && !shown.session &&
    facets.key === displayedScope.facetKey ? facets.workspaces : data?.workspaces;
  const sortedWorkspaces = useMemo(
    () => [...(workspaceRows ?? [])].sort((a, b) => b.totalTokens - a.totalTokens),
    [workspaceRows],
  );

  const tableData = hasBucketDrilldown ? day?.data ?? data : data;
  const staleDetails = main?.scope !== requestedScope || (hasBucketDrilldown && day?.key !== tableKey);
  const toggleWorkspace = useCallback((wsKey: string) => {
    setWorkspacesSel((selected) =>
      selected.includes(wsKey) ? selected.filter((key) => key !== wsKey) : [...selected, wsKey],
    );
  }, []);

  const hasCoverageWarning = Boolean(
    data?.coverage?.status === "aggregate_only" ||
      data?.coverage?.status === "partial_requests" ||
      data?.coverage?.hasUnknownCost ||
      (!data?.coverage && data?.peerHourlyLimited),
  );

  const handleSyncNow = () => {
    setSyncingNow(true);
    setSyncError(null);
    void (async () => {
      try {
        await fetchJson<{ peers?: unknown[] }>("/api/remote-node/sync", { method: "POST" });
        await fetchJson("/api/sync", { method: "POST" }).catch((err: unknown) => {
          // Disk sync that is off, or already running, leaves nothing to ask for.
          if (!(err instanceof Error) || !/^(sync_disabled|sync_busy)$/.test(err.message)) throw err;
        });
        setManualSyncNonce(++syncGeneration);
        toast.success("已触发多设备同步", { id: "usage-sync-now", durationMs: 2200 });
      } catch (err: unknown) {
        const msg = err instanceof Error ? `触发同步失败：${err.message}` : "触发同步失败";
        setSyncError(msg);
        toast.error(msg, { id: "usage-sync-now" });
      } finally {
        window.setTimeout(() => setSyncingNow(false), 600);
      }
    })();
  };

  const drilldownChips =
    hasDrilldown || sessionFilter ? (
      <>
        {selectedDay ? (
          <Button
            active
            size="sm"
            onClick={() => setSelectedDay(null)}
            aria-label={`清除单日 ${selectedDay} 筛选`}
            title="点击清除单日筛选"
          >
            <span className="num">单日 {selectedDay.slice(5)}</span>
            <IconClose size={11} />
          </Button>
        ) : null}
        {selectedBucket ? (
          <Button
            active
            size="sm"
            onClick={() => setSelectedBucket(null)}
            aria-label={`清除时段 ${selectedBucket.label} 筛选`}
            title="点击清除时段筛选"
          >
            <span className="num">时段 {selectedBucket.label}</span>
            <IconClose size={11} />
          </Button>
        ) : null}
        {sessionFilter ? (
          <Button
            active
            size="sm"
            onClick={() => setSessionFilter(null)}
            className="max-w-[220px]"
            aria-label={`清除会话 ${sessionFilter.session} 筛选`}
            title={`精确会话钻取：${sessionFilter.session}（点击清除）`}
          >
            <span className="inline-flex min-w-0 items-center gap-1 font-mono">
              <span className="shrink-0">会话</span>
              <MiddleTruncate text={sessionFilter.session} maxChars={16} />
            </span>
            <IconClose size={11} className="shrink-0" />
          </Button>
        ) : null}
      </>
    ) : null;

  return (
    <div className="tp-usage-layout space-y-4">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h1 className="tp-page-h1">用量</h1>
          <HoverCard
            trigger={
              <button
                type="button"
                aria-label="数据范围与多设备口径说明"
                className={`inline-flex h-6 w-6 items-center justify-center rounded-md transition-colors hover:bg-secondary ${
                  hasCoverageWarning
                    ? "text-warning"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                <IconInfo size={14} />
              </button>
            }
            content={
              <div className="max-w-[300px] space-y-1.5 text-[11px] leading-relaxed">
                <div className="font-semibold text-foreground">统计口径与覆盖说明</div>
                <p className="text-muted-foreground">
                  {multiDevice
                    ? "多设备用量已合并汇总。「请求日志」包含本机与已连接对端设备近 7 天的逐笔请求明细，并标注设备来源。"
                    : "自动汇总本机各 AI 编程工具的 Token、估算费用、缓存命中与逐笔请求明细。"}
                </p>
                {data?.coverage?.status === "aggregate_only" ||
                data?.coverage?.status === "partial_requests" ||
                (!data?.coverage && data?.peerHourlyLimited) ? (
                  <p className="text-warning">
                    含对端日汇总补充：小时趋势仅展示可定位时间的逐笔数据，总量与按日汇总包含仅共享日汇总的设备。
                  </p>
                ) : null}
                {data?.coverage?.hasUnknownCost ? (
                  <p className="text-warning">
                    部分对端工作区汇总缺少费用字段，金额仅供参考。
                  </p>
                ) : null}
              </div>
            }
          />
          {hasCoverageWarning ? (
            <span className="rounded bg-warning/15 px-1.5 py-0.5 text-[10px] font-medium text-warning">
              含汇总补充
            </span>
          ) : null}
        </div>
      </header>

      <UsageFilterBar
        refreshing={loading && refreshing}
        range={range}
        selectedDay={selectedDay}
        onClearDay={() => {
          setSelectedBucket(null);
          setSelectedDay(null);
        }}
        selectedBucketLabel={selectedBucket?.label ?? null}
        onClearBucket={() => setSelectedBucket(null)}
        customFrom={customFrom}
        customTo={customTo}
        liveEnd={liveEnd}
        onSelectPreset={setRange}
        onApplyCustom={handleApplyCustom}
        toolsSel={toolsSel}
        onChangeTools={setToolsSel}
        toolOptions={toolOptions}
        devicePicker={devicePicker}
        workspacesSel={workspacesSel}
        onChangeWorkspaces={setWorkspacesSel}
        workspaceOptions={workspaceOptions}
        modelsSel={modelsSel}
        onChangeModels={setModelsSel}
        modelOptions={modelOptions}
        hasFilters={hasFilters}
        onClearAllFilters={clearAllFilters}
        showSyncButton={(meta?.devices?.length ?? 0) > 1 && !meta?.readOnly}
        syncingNow={syncingNow}
        onSyncNow={handleSyncNow}
        linkCopied={linkCopied}
        onCopyFilterLink={onCopyFilterLink}
      />

      {error || syncError || dayError || heatmapError || facetError || quotaConsumption.error ? (
        <div
          role="alert"
          className="rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-xs text-destructive"
        >
          {error ? `查询失败：${error}${data ? `。仍显示上次成功的「${displayedScope.rangeDisplayLabel}」用量。` : ""}` : null}
          {syncError}
          {heatmapError ? " 活动热力图加载失败，未更新热力图。" : null}
          {facetError ? " 筛选候选项加载失败，未更新候选项。" : null}
          {dayError ? " 下钻明细加载失败，未更新明细。" : null}
          {quotaConsumption.error ? " 额度消耗加载失败，未更新额度。" : null}
        </div>
      ) : null}

      {data && totals.requests === 0 && !shown.tool && !shown.workspace && !shown.model && !shown.session && !hasDrilldown ? (
        <section className="tp-well p-4 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0 space-y-1">
              <h2 className="text-sm font-semibold text-foreground">
                当前时间范围内暂无用量记录
              </h2>
              <p className="max-w-2xl leading-relaxed text-muted-foreground">
                自动扫描本机及已连接设备的 AI 编程工具日志。若刚启动或仅在其他时段有活动，可切换「全部」查看历史。
              </p>
            </div>
            <Button variant="primary" onClick={() => setRange("all")}>
              查看全部历史
            </Button>
          </div>
          {(meta?.tools?.length ?? 0) > 0 ? (
            <div className="mt-3 flex flex-wrap items-center gap-1.5 border-t border-border/50 pt-3">
              {(meta?.tools ?? []).map((item) => (
                <span key={item.id} className="tp-tag tp-tag-soft">
                  <ProviderMark tool={item.id} label={item.label} size={12} />
                  <span className="text-foreground/85">{item.label}</span>
                  <span
                    aria-hidden="true"
                    className={`tp-dot ${
                      item.status === "ready" ? "tp-dot-success" : "tp-dot-muted"
                    }`}
                  />
                </span>
              ))}
            </div>
          ) : null}
        </section>
      ) : null}

      <UsageSummarySection
        data={data}
        animate={main?.animate ?? false}
        updating={slow && loading}
        settle={main?.settle ?? false}
        heatmapData={heatmapData}
        range={displayedScope.range}
        displayedDay={displayedScope.selectedDay}
        customFrom={displayedScope.customFrom}
        customTo={displayedScope.customTo}
        liveEnd={displayedScope.liveEnd}
        rangeDisplayLabel={displayedScope.rangeDisplayLabel}
        toolsSel={toolsSel}
        onToggleTool={(toolId) => {
          const active = toolsSel.length === 1 && toolsSel[0] === toolId;
          setToolsSel(active ? [] : [toolId]);
        }}
        modelsSel={modelsSel}
        onToggleModel={(modelId) => {
          const active = modelsSel.length === 1 && modelsSel[0] === modelId;
          setModelsSel(active ? [] : [modelId]);
        }}
        totalSessions={totalSessions}
        sessionByTool={rangeSessions?.byTool}
        sessionLabel={sessionLabel}
        currency={currency}
        fxRate={fxRate}
        loading={loading && !data}
        selectedDay={selectedDay}
        onSelectDay={(d) => {
          setSelectedBucket(null);
          setSelectedDay(d);
        }}
      />

      <QuotaConsumptionSection
        animate={quotaConsumption.animate}
        updating={quotaConsumption.updating && !error}
        items={quotaConsumption.items}
        filteredByTools={quotaConsumption.filteredByTools}
        hiddenQuotaCards={quotaConsumption.hiddenQuotaCards}
        onOpenQuota={onOpenQuota}
      />

      <UsageTrendAndRanking
        scopeKey={displayedScope.key}
        range={displayedScope.range}
        data={data}
        metric={metric}
        onChangeMetric={changeMetric}
        trendDim={trendDim}
        onChangeTrendDim={changeTrendDim}
        currency={currency}
        fxRate={fxRate}
        loading={loading && !data}
        onSelectDay={selectTrendDay}
        onSelectBucket={selectTrendBucket}
      />

      <InsightTables
        boundary={boundary}
        mainFailed={Boolean(error)}
        meta={meta}
        currency={currency}
        fxRate={fxRate}
        revision={version}
        filter={tableFilter}
        commitAux={commitAux}
        staleDetails={staleDetails}
        tools={tableData?.tools ?? []}
        models={tableData?.models ?? []}
        daily={data?.daily ?? []}
        totalTokens={tableData?.totals.totalTokens ?? 0}
        loading={loading}
        focusLogsSignal={focusLogsSignal}
        drilldownChips={drilldownChips}
        onClearFilters={hasFilters ? clearAllFilters : undefined}
        onSelectModel={setSelectedModel}
        onSelectDay={(d) => {
          setSelectedBucket(null);
          setSelectedDay(d);
          setFocusLogsSignal((n) => n + 1);
        }}
      />

      <UsageSecondaryPanels
        animate={main?.animate ?? false}
        workspaces={sortedWorkspaces}
        workspacesSel={workspacesSel}
        onToggleWorkspace={toggleWorkspace}
        deviceLabelMap={deviceLabelMap}
        toolEvents={data?.toolEvents}
        currency={currency}
        fxRate={fxRate}
        readOnly={Boolean(meta?.readOnly)}
        onUiSettingsChanged={onUiSettingsChanged}
      />

      {selectedModel ? (
        <Suspense fallback={null}>
          <ModelDetailModal
            model={selectedModel}
            baseFilter={tableFilter}
            currency={currency}
            fxRate={fxRate}
            toolLabels={Object.fromEntries([
              ...(meta?.tools ?? []).map((t) => [t.id, t.label] as const),
              ...(data?.tools ?? []).map((t) => [t.tool, t.label] as const),
            ])}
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
