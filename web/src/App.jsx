import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  ArrowUpCircle,
  Gauge,
  Github,
  Languages,
  LayoutDashboard,
  Monitor,
  Moon,
  Network,
  RefreshCw,
  Sun,
  Tags,
} from "lucide-react";
import AppLogo from "@/components/AppLogo";
import pkg from "../../package.json";
import { HomePage } from "@/pages/HomePage";
import { PricesPage } from "@/pages/PricesPage";
import QuotaDetailsPage from "@/pages/QuotaDetailsPage";
import SyncSettingsPage from "@/pages/SyncSettingsPage";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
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
import { detectBrowserLocale, fill, messages } from "@/i18n";
import { fetchPaths, fetchPeerWorkspaces, fetchSummary, fetchSettings, fetchUsageQuery, fetchVersionCheck, fetchWorkspaceAliases, openExternal, saveSettings, syncNow } from "@/lib/backend";
import { cn } from "@/lib/utils";
import { MODEL_FALLBACK, TOOL_COLORS } from "@/lib/palette";
import { heatmapFromDaily } from "@/lib/heatmap-from-daily";
import { WorkspacePanel } from "@/components/insights/WorkspacePanel";
import { InsightTables } from "@/components/insights/InsightTables";
import { ModelDetailDialog } from "@/components/insights/ModelDetailDialog";
import { downloadCsv } from "@/components/insights/csv";
import { UpdateDialog } from "@/components/insights/UpdateDialog";
import { toast } from "sonner";
import {
  RANGE_PRESETS,
  CHART_MAX_DAYS,
  chartDaysForRange,
  normalizeRange,
  sliceChartBundle,
  sliceDailyRows,
} from "@/lib/time-range";
import { loadFilterPrefs, patchFilterPrefs, subscribeFilterPrefs, toApiList } from "@/lib/filter-prefs";
import { FilterMultiSelect } from "@/components/FilterMultiSelect";
import { ProviderMark } from "@/components/usage/ProviderMark";
import { ModelMark } from "@/components/usage/ModelMark";

const GITHUB_URL = "https://github.com/DoraJasmine/DoraMonitor";
/** 热力与趋势跟随顶栏 range；dailyRange 仅作旧配置兼容。 */
const DEFAULT_DASHBOARD = { hiddenQuotaCards: [], heatmapRange: "30d", dailyRange: "30d" };

const RANGE_KEYS = RANGE_PRESETS;

const PAGE_SIZE_OPTIONS = [20, 50, 100];

/**
 * Label shown as the model's primary name.
 *
 * Optimised for readability: when a provider can resolve a display name
 * (dsh records another vendor's routing code such as "dfmodel", QoderCN
 * resolves it to "DeepSeek-V4.1-Flash"), that name wins. The raw id is still
 * rendered underneath in smaller type and used in the tooltip, so
 * traceability is preserved — but the raw code never stands in for a name we
 * actually know. Falls back to the raw id when no mapping exists.
 */
function modelLabel(row) {
  return row?.modelDisplay || row?.model || "unknown";
}

function useLocale() {
  const [locale, setLocale] = useState(
    () => localStorage.getItem("kcd_locale") || detectBrowserLocale()
  );
  const t = useCallback(
    (key) => {
      const pack = messages[locale] || messages.en;
      return pack[key] || messages.en[key] || key;
    },
    [locale]
  );
  const changeLocale = (next) => {
    setLocale(next);
    localStorage.setItem("kcd_locale", next);
    if (typeof document !== "undefined") {
      document.documentElement.lang = next === "zh" ? "zh-CN" : "en";
    }
  };
  // Sync <html lang> with the active locale (incl. initial render).
  useEffect(() => {
    if (typeof document !== "undefined") {
      document.documentElement.lang = locale === "zh" ? "zh-CN" : "en";
    }
  }, [locale]);
  return { locale, t, changeLocale };
}

const THEME_OPTIONS = [
  { value: "dark", labelKey: "themeDark" },
  { value: "light", labelKey: "themeLight" },
  { value: "system", labelKey: "themeSystem" },
];

function themeIsLight(mode) {
  if (mode === "light") return true;
  if (mode === "system" && typeof window !== "undefined") {
    return window.matchMedia("(prefers-color-scheme: light)").matches;
  }
  return false;
}

function useTheme() {
  const [theme, setTheme] = useState(
    () => localStorage.getItem("kcd_theme") || "system"
  );
  const applyTheme = useCallback((mode) => {
    if (typeof document !== "undefined") {
      document.documentElement.classList.toggle("light", themeIsLight(mode));
    }
  }, []);
  const changeTheme = (next) => {
    setTheme(next);
    localStorage.setItem("kcd_theme", next);
    applyTheme(next);
  };
  // Keep <html class> in sync; in system mode also follow OS changes.
  useEffect(() => {
    applyTheme(theme);
    if (theme !== "system" || typeof window === "undefined") return undefined;
    const mq = window.matchMedia("(prefers-color-scheme: light)");
    const onChange = () => applyTheme("system");
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [theme, applyTheme]);
  return { theme, changeTheme };
}

export default function App() {
  const { locale, t, changeLocale } = useLocale();
  const { theme, changeTheme } = useTheme();
  const ThemeIcon = theme === "light" ? Sun : theme === "dark" ? Moon : Monitor;
  const [home, setHome] = useState(() => localStorage.getItem("kcd_home") || "");
  const [filterPrefs, setFilterPrefs] = useState(() => loadFilterPrefs());
  const range = filterPrefs.range || "all";
  const toolsSel = filterPrefs.tools || [];
  const devicesSel = filterPrefs.devices || [];
  const workspacesSel = filterPrefs.workspaces || [];
  const modelsSel = filterPrefs.models || [];
  const tool = toApiList(toolsSel);
  const device = toApiList(devicesSel);
  const wsFilter = toApiList(workspacesSel);
  const modelFilter = toApiList(modelsSel);
  const setRange = (v) => setFilterPrefs(patchFilterPrefs({ range: normalizeRange(v, range) }));
  const setTool = (v) =>
    setFilterPrefs(patchFilterPrefs({ tools: v === "all" || !v ? [] : Array.isArray(v) ? v : [v] }));
  const setDevice = (v) =>
    setFilterPrefs(patchFilterPrefs({ devices: v === "all" || !v ? [] : Array.isArray(v) ? v : [v] }));
  const setWsFilter = (v) =>
    setFilterPrefs(patchFilterPrefs({ workspaces: v === "all" || !v ? [] : Array.isArray(v) ? v : [v] }));
  const setModelFilter = (v) =>
    setFilterPrefs(patchFilterPrefs({ models: v === "all" || !v ? [] : Array.isArray(v) ? v : [v] }));
  const [syncing, setSyncing] = useState(false);
  const [syncMessage, setSyncMessage] = useState(null);
  const [settings, setSettings] = useState({
    currency: "CNY",
    currencySymbol: "¥",
    fxRate: 6.67,
    dashboard: DEFAULT_DASHBOARD,
  });
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshFlash, setRefreshFlash] = useState(false);
  const [quotaRefreshSignal, setQuotaRefreshSignal] = useState(0);
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [recentPage, setRecentPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [aliases, setAliases] = useState({});
  const [usageData, setUsageData] = useState(null);
  const [usageLoading, setUsageLoading] = useState(false);
  const [dayFilter, setDayFilter] = useState(null); // "YYYY-MM-DD" — filters tables, no modal
  const [dayUsageData, setDayUsageData] = useState(null);
  const [updateInfo, setUpdateInfo] = useState(null);
  const [updateDialog, setUpdateDialog] = useState(false);
  const [modelDetail, setModelDetail] = useState(null); // { model, modelDisplay, ... }
  const [page, setPage] = useState(() => {
    if (typeof window !== "undefined") {
      const p = window.location.pathname;
      if (p.startsWith("/quota")) return "quota";
      if (p.startsWith("/prices")) return "prices";
      if (p.startsWith("/sync")) return "sync";
      if (p.startsWith("/usage")) return "usage";
    }
    // 旧版默认页是"总览"(kcd_page="usage");一次性迁移到新首页,
    // 迁移后用户显式选择的总览会被保留。
    const stored = localStorage.getItem("kcd_page");
    const migrated = localStorage.getItem("kcd_page_migrated") === "1";
    if (!migrated) {
      try {
        localStorage.setItem("kcd_page_migrated", "1");
      } catch {
        /* ignore */
      }
      return stored && stored !== "usage" ? stored : "home";
    }
    return stored || "home";
  });
  const rangeReady = useRef(false);
  const loadingRef = useRef(false);
  const loadSeq = useRef(0);
  const dashboardSettingsSeq = useRef(0);
  const flashTimer = useRef(null);

  useEffect(() => {
    return () => {
      if (flashTimer.current) clearTimeout(flashTimer.current);
    };
  }, []);

  const goPage = (next) => {
    setPage(next);
    localStorage.setItem("kcd_page", next);
    if (typeof window !== "undefined") {
      const path = next === "quota" ? "/quota" : next === "prices" ? "/prices" : next === "sync" ? "/sync" : next === "usage" ? "/usage" : "/";
      window.history.replaceState({}, "", path);
    }
  };

  const loadSummary = useCallback(
    async (opts = {}) => {
      const {
        refresh = false,
        nextHome = home,
        nextRange = range,
        nextTool = tool,
        nextDevice = device,
      } = opts;
      // Ignore double-clicks while a refresh is in flight
      if (loadingRef.current && refresh) return;
      loadingRef.current = true;
      setLoading(true);
      setRefreshing(refresh);
      setRefreshFlash(false);
      setError(null);
      const started = Date.now();
      // Sequence guard: range/tool/device switches fire concurrent loads and
      // responses can resolve out of order — only the newest request may
      // apply its result, or a stale response overwrites the newer choice.
      const seq = ++loadSeq.current;
      try {
        const summary = await fetchSummary(nextHome, nextRange, refresh, nextTool, nextDevice);
        if (seq !== loadSeq.current) return;
        setData(summary);
        setHome(summary.home || nextHome);
        localStorage.setItem("kcd_home", summary.home || nextHome || "");
        if (refresh) {
          setRefreshFlash(true);
          if (flashTimer.current) clearTimeout(flashTimer.current);
          flashTimer.current = setTimeout(() => setRefreshFlash(false), 1200);
        }
      } catch (e) {
        if (seq !== loadSeq.current) return;
        setData(null);
        setError(e.data?.message || e.message || t("homeInvalid"));
      } finally {
        if (seq !== loadSeq.current) return; // superseded — the newer request owns the UI state
        // Keep spinner visible briefly so fast cache hits still feel intentional
        const minMs = refresh ? 320 : 0;
        const wait = Math.max(0, minMs - (Date.now() - started));
        if (wait > 0) await new Promise((r) => setTimeout(r, wait));
        loadingRef.current = false;
        setLoading(false);
        setRefreshing(false);
      }
    },
    [home, range, tool, device, t]
  );

  useEffect(() => {
    fetchSettings()
      .then((saved) => setSettings({ ...saved, dashboard: { ...DEFAULT_DASHBOARD, ...saved.dashboard } }))
      .catch(() => {});
    fetchPaths()
      .then((d) => {
        if (!home) {
          setHome(d.current || "");
        }
      })
      .catch(() => {});
    // refresh:false — the backend keeps a 15s scan cache and per-file
    // incremental caches; forcing a full rescan on every page mount made
    // load time grow linearly with history size. The refresh button still
    // forces (refresh:true).
    loadSummary({ refresh: false }).finally(() => {
      rangeReady.current = true;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => subscribeFilterPrefs(setFilterPrefs), []);

  useEffect(() => {
    if (!rangeReady.current) return;
    setRecentPage(1);
    loadSummary({ refresh: false, nextRange: range });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [range]);

  useEffect(() => {
    if (!rangeReady.current) return;
    setRecentPage(1);
    // Summary still single-tool; multi → all then client/usageQuery scopes.
    loadSummary({ refresh: false, nextTool: toolsSel.length === 1 ? toolsSel[0] : "all" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tool]);

  useEffect(() => {
    if (devicesSel.length === 1 && devicesSel[0] === "local" && workspacesSel.some((w) => w.startsWith("peer:"))) {
      setWsFilter("all");
    } else if (
      devicesSel.length === 1 &&
      devicesSel[0] !== "local" &&
      workspacesSel.some((w) => !w.startsWith("peer:"))
    ) {
      setWsFilter("all");
    }
    if (!rangeReady.current) return;
    setRecentPage(1);
    const summaryDevice =
      devicesSel.length === 0 ? "all" : devicesSel.length === 1 ? devicesSel[0] : "all";
    loadSummary({ refresh: false, nextDevice: summaryDevice });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [device]);

  // 版本探测:服务端缓存 6 小时,浏览器仅挂出结果;失败静默。
  useEffect(() => {
    let alive = true;
    fetchVersionCheck()
      .then((d) => alive && setUpdateInfo(d))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [data?.scannedAt > 0 ? Math.floor((data.scannedAt || 0) / 3600000) : 0]); // ≈每小时内至多一次

  const storeEnabled = !!data?.storeEnabled;
  // 洞察聚合：本机走行存；对端走 sync v7 requests（含工作区 w）/ 日汇总合并。
  const wsActive = workspacesSel.length > 0;
  const peerSelected = workspacesSel.length > 0 && workspacesSel.every((w) => w.startsWith("peer:"));
  const modelActive = modelsSel.length > 0;
  const insightsActive = !!storeEnabled;
  const hasPeers = (data?.sync?.peers || 0) > 0;
  const dashboard = settings.dashboard || DEFAULT_DASHBOARD;
  // Peer 工作区日汇总：图最多 90 天；「全部」用 API 仍认的 90d 窗。
  const peerFetchRange = useMemo(() => {
    if (range === "all") return "90d";
    if (range === "24h" || range === "today") return "7d";
    return range;
  }, [range]);

  // Workspace aliases are display-only and never synced; load once when the
  // store is confirmed available (FR-10).
  useEffect(() => {
    if (!storeEnabled) return;
    fetchWorkspaceAliases()
      .then((d) => setAliases(d.aliases || {}))
      .catch(() => {});
  }, [storeEnabled]);

  // Usage-insight aggregates for the current range × tool × workspace × model
  // filter (FR-10/FR-12). Rides the same scan generation as the summary so
  // both refresh together; failures degrade to "sections hidden".
  const usageSeq = useRef(0);
  useEffect(() => {
    // Peer workspace uses the same usageQuery (server fills from v7 peer requests).
    if (!insightsActive) {
      setUsageData(null);
      return undefined;
    }
    if (!storeEnabled) {
      setUsageData(null);
      return undefined;
    }
    const seq = ++usageSeq.current;
    setUsageLoading(true);
    fetchUsageQuery({ range, tool, workspace: wsFilter, model: modelFilter, device, perRange: 1 })
      .then((d) => {
        if (seq === usageSeq.current) setUsageData(d);
      })
      .catch(() => {
        if (seq === usageSeq.current) setUsageData(null);
      })
      .finally(() => {
        if (seq === usageSeq.current) setUsageLoading(false);
      });
    return undefined;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [insightsActive, storeEnabled, range, tool, device, wsFilter, modelFilter, data?.scannedAt]);

  // 日 Chip 只收窄下方三表；热力/趋势仍用上方 range 口径。
  const dayUsageSeq = useRef(0);
  useEffect(() => {
    if (!insightsActive || !dayFilter) {
      setDayUsageData(null);
      return undefined;
    }
    const seq = ++dayUsageSeq.current;
    fetchUsageQuery({
      day: dayFilter,
      tool,
      workspace: wsFilter,
      model: modelFilter,
      device,
    })
      .then((d) => {
        if (seq === dayUsageSeq.current) setDayUsageData(d);
      })
      .catch(() => {
        if (seq === dayUsageSeq.current) setDayUsageData(null);
      });
    return undefined;
  }, [insightsActive, dayFilter, tool, device, wsFilter, modelFilter, data?.scannedAt]);

  useEffect(() => {
    setDayFilter(null);
  }, [range]);

  // FP-06:对端工作区日汇总由服务端按 range 切片（不再客户端全量再聚合）。
  const [wsRangeData, setWsRangeData] = useState(null);
  const [peerWs, setPeerWs] = useState(null);
  useEffect(() => {
    if (!storeEnabled || device === "local") {
      setPeerWs(null);
      return undefined;
    }
    let alive = true;
    fetchPeerWorkspaces(device, tool, peerFetchRange)
      .then((d) => alive && setPeerWs(d.rows || []))
      .catch(() => {});
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storeEnabled, device, tool, peerFetchRange, data?.scannedAt]);

  const fmtDay = (ms) => {
    const d = new Date(ms);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  };

  // 对端工作区行：服务端已按 peerFetchRange 裁切 daily，此处只做展示汇总。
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
      out.push({
        workspaceKey: r.key,
        workspaceName: r.key === "peer:unknown"
          ? t("peerUnknownWs")
          : r.workspaceName || r.key.slice(5, 13),
        devices: r.devices || [],
        tools: r.tools || [],
        totalTokens,
        requests,
        scope: "peer",
      });
    }
    return out.sort((a, b) => b.totalTokens - a.totalTokens);
  }, [peerWs, t]);
  const panelWorkspaces = useMemo(() => {
    const localSrc = wsActive ? wsRangeData?.workspaces : (usageData?.workspaces || wsRangeData?.workspaces);
    const local = (localSrc || []).map((w) => ({ ...w, scope: "local" }));
    if (device === "local") return local;
    if (device === "all") return [...local, ...peerRows].sort((a, b) => b.totalTokens - a.totalTokens);
    return peerRows;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wsActive, wsRangeData, usageData, peerRows, device]);

  // 工作区面板跟随当前时间范围、工具与模型;仅在 workspace 筛选激活时单独拉取
  // 未限定工作区的列表(未限定时直接复用 usageData.workspaces,避免重复查询)。
  useEffect(() => {
    if (!storeEnabled || (device !== "all" && device !== "local") || !wsActive) {
      setWsRangeData(null);
      return undefined;
    }
    let alive = true;
    fetchUsageQuery({ range, tool, workspace: "all", model: modelFilter, device })
      .then((d) => alive && setWsRangeData(d))
      .catch(() => {});
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storeEnabled, device, range, tool, modelFilter, wsActive, data?.scannedAt]);

  const switchTool = (next) => {
    setTool(next);
  };

  const applySavedSettings = useCallback((saved) => {
    setSettings({ ...saved, dashboard: { ...DEFAULT_DASHBOARD, ...saved.dashboard } });
  }, []);

  const handlePricingSaved = useCallback(async () => {
    applySavedSettings(await fetchSettings());
    await loadSummary({ refresh: true });
  }, [applySavedSettings, loadSummary]);

  const handleDashboardChange = useCallback(async (patch) => {
    const seq = ++dashboardSettingsSeq.current;
    const previous = settings;
    setSettings({ ...settings, dashboard: { ...settings.dashboard, ...patch } });
    setError(null);
    try {
      const saved = await saveSettings({ dashboard: patch });
      if (seq === dashboardSettingsSeq.current) applySavedSettings(saved);
    } catch (e) {
      if (seq === dashboardSettingsSeq.current) {
        setSettings(previous);
        setError(e.message || t("settingsSaveFailed"));
      }
    }
  }, [settings, applySavedSettings, t]);

  const handleSyncSaved = useCallback((saved) => {
    applySavedSettings(saved);
    loadSummary({ refresh: false });
  }, [applySavedSettings, loadSummary]);

  const stats = data?.stats || { daily: [], models: [], recent: [] };
  const meta = data?.meta || {};
  const insightHeatDays = Math.min(chartDaysForRange(range), CHART_MAX_DAYS);
  const insightRange = insightHeatDays <= 7 ? "7d" : "30d";
  // 对端日趋势：服务端已按 peerFetchRange 裁切，前端只整形为图表序列。
  const peerDailyTrend = useMemo(() => {
    if (!peerSelected) return null;
    const row = (peerWs || []).find((r) => workspacesSel.includes(r.key) || r.key === wsFilter);
    if (!row) return null;
    const days = insightHeatDays;
    const nowMs = Date.now();
    const byDate = row.daily || {};
    const daily = [];
    for (let offset = days - 1; offset >= 0; offset--) {
      const date = fmtDay(nowMs - offset * 86400000);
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
  }, [peerSelected, peerWs, wsFilter, workspacesSel, insightHeatDays, settings.currency, settings.fxRate]);

  // 优先 usageQuery.daily（含对端 v7 工作区聚合）；图窗 ≤90 天，避免「全部」全历史卡死
  const heatmap = useMemo(() => {
    const rawDaily = usageData?.daily?.length ? usageData.daily : peerDailyTrend?.daily || null;
    const dailySrc = rawDaily ? sliceDailyRows(rawDaily, insightHeatDays) : null;
    if (dailySrc?.length) {
      const built = heatmapFromDaily(dailySrc, insightHeatDays);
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
  }, [
    peerDailyTrend,
    usageData?.daily,
    wsActive,
    peerSelected,
    insightHeatDays,
    insightRange,
    data?.heatmaps,
    data?.heatmap,
    settings.currency,
    settings.fxRate,
  ]);

  const [trendDim, setTrendDim] = useState(() => localStorage.getItem("kcd_trend_dim") || "model");
  useEffect(() => {
    try {
      localStorage.setItem("kcd_trend_dim", trendDim);
    } catch {
      /* ignore */
    }
  }, [trendDim]);

  const dailyTrend = (usageData?.daily?.length
    ? {
        daily: sliceDailyRows(usageData.daily, insightHeatDays),
        dailyByModel: sliceChartBundle(usageData.dailyByModel, insightHeatDays),
      }
    : null)
    || peerDailyTrend
    || data?.dailyTrends?.[insightRange]
    || stats;

  const insightTrendChart = useMemo(() => {
    const paint = (bundle, colorFor) => {
      const sliced = sliceChartBundle(bundle, insightHeatDays);
      if (!sliced?.dates?.length) return null;
      return {
        labels: sliced.dates.map((d) => String(d).slice(5)),
        dates: sliced.dates,
        series: (sliced.series || []).slice(0, 9).map((s, i) => ({
          key: s.key,
          label: s.isOthers ? t("dailyOthers") : (s.label || s.modelDisplay || s.key),
          color: colorFor(s, i),
          values: s.values || [],
        })),
      };
    };
    if (trendDim === "tool" && usageData?.dailyByTool?.dates?.length) {
      return paint(usageData.dailyByTool, (s, i) => TOOL_COLORS[s.key] || MODEL_FALLBACK[i % MODEL_FALLBACK.length]);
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
    const daily = sliceDailyRows(dailyTrend?.daily || usageData?.daily || [], insightHeatDays);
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
  }, [dailyTrend, usageData, trendDim, insightHeatDays, t]);
  const allModels = data?.allModels || [];
  const allModelCount = data?.allModelCount ?? allModels.length;
  const rangeModelCount = (stats.models || []).length;
  const toolsList = data?.tools || [];
  const peerToolSet = useMemo(() => new Set(data?.peerTools || []), [data?.peerTools]);
  const availableTools = toolsList.filter((x) => x.available || peerToolSet.has(x.id));
  const byTool = data?.byTool || [];
  const devices = data?.devices || [];
  const syncInfo = data?.sync || { enabled: false };
  const byToolMap = useMemo(() => {
    const m = new Map();
    for (const b of byTool) m.set(b.id, b);
    return m;
  }, [byTool]);
  const showToolColumn = toolsSel.length !== 1 && availableTools.length > 1;
  const toolById = useMemo(() => {
    const m = new Map();
    for (const x of toolsList) m.set(x.id, x);
    return m;
  }, [toolsList]);
  // Tools that bill in credits only (no token detail in their logs).
  const activeTool = toolsSel.length === 1 ? toolById.get(toolsSel[0]) : null;
  // Per-tool caveat banner (creditsOnly tools, or an explicit noteKey).
  const toolNote = activeTool?.creditsOnly
    ? t("toolNoTokenNote")
    : activeTool?.noteKey
      ? t(activeTool.noteKey)
      : null;
  const moneyCfg = useMemo(() => {
    const currency = settings.currency === "USD" ? "USD" : "CNY";
    return {
      currency,
      symbol: settings.currencySymbol || (currency === "USD" ? "$" : "¥"),
      fxRate: settings.fxRate,
    };
  }, [settings.currency, settings.currencySymbol, settings.fxRate]);
  const rangeLabelKey =
    RANGE_KEYS.find((r) => r.value === range)?.labelKey || "rangeAll";

  // Data freshness: time since last scan (backend caches up to 15s).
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
    // Prefer full history roster so filter is never limited to today's models
    if (allModels.length) {
      return allModels.map((m) => m.model).filter(Boolean);
    }
    const set = new Set();
    for (const m of stats.models || []) {
      if (m.model) set.add(m.model);
    }
    for (const r of stats.recent || []) {
      if (r.model) set.add(r.model);
    }
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [allModels, stats.models, stats.recent]);

  const openModelHistory = (modelId) => {
    // FR-12: with the row store available a model click opens the dedicated
    // detail dialog (full history); the legacy fallback narrows the recent table.
    if (storeEnabled && modelId) {
      setModelDetail({ model: modelId });
      return;
    }
    setRange("all");
    setModelFilter(modelId || "all");
    setRecentPage(1);
  };

  const wsOptions = useMemo(() => {
    const base = device !== "all" && device !== "local"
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
            }
          : (data?.storeWorkspaces || []).find((w) => w.workspaceKey === key)
            || { workspaceKey: key, workspaceName: key }
      );
    }
    return out;
  }, [device, peerRows, panelWorkspaces, peerWs, data?.storeWorkspaces, workspacesSel, t]);
  const wsName = (key) => aliases[key] || wsOptions.find((w) => w.workspaceKey === key)?.workspaceName || key;

  const visibleModels = wsActive || peerSelected
    ? usageData?.models || []
    : (stats.models || []).filter((m) => !modelActive || modelsSel.includes(m.model));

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
    return list.filter((r) => r.model === modelFilter);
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

  return (
    <div className="mx-auto max-w-[1600px] px-4 py-6 pb-16 sm:px-6 xl:px-8 2xl:max-w-[1760px]">
      {/* Header */}
      <header className="mb-6 flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex items-center gap-3">
          <AppLogo size={40} className="shrink-0 rounded-[9px] shadow-panel ring-1 ring-white/10" />
          <div className="flex min-w-0 flex-col justify-center leading-tight">
            <div className="flex items-end gap-2.5">
              <h1 className="text-xl font-semibold tracking-tight text-foreground sm:text-2xl">
                {t("appTitle")}
              </h1>
              <span className="mb-0.5 shrink-0 text-[11px] leading-none text-muted-foreground/85 tabular-nums">
                {fill(t("appVersionBy"), {
                  version: pkg.version,
                  author: "DoraJasmine",
                })}
              </span>
              {updateInfo?.updateAvailable ? (
                <button
                  type="button"
                  className="mb-0.5 inline-flex shrink-0 items-center gap-1 rounded-full border border-primary/40 bg-primary/10 px-2 py-0.5 text-[11px] leading-none text-primary transition-colors hover:bg-primary/20"
                  title={fill(t("newVersionHint"), {
                    latest: updateInfo.latest,
                    current: updateInfo.current,
                  })}
                  onClick={() => setUpdateDialog(true)}
                >
                  <ArrowUpCircle className="h-3 w-3" aria-hidden />
                  {fill(t("newVersion"), { v: updateInfo.latest })}
                </button>
              ) : null}
            </div>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center rounded-lg border border-border bg-secondary/50 p-1">
            <Button
              size="sm"
              variant={page === "home" ? "default" : "ghost"}
              className="gap-1.5"
              onClick={() => goPage("home")}
            >
              <Activity className="h-3.5 w-3.5" aria-hidden />
              {t("navHome")}
            </Button>
            <Button
              size="sm"
              variant={page === "usage" ? "default" : "ghost"}
              className="gap-1.5"
              onClick={() => goPage("usage")}
            >
              <LayoutDashboard className="h-3.5 w-3.5" aria-hidden />
              {t("navUsage")}
            </Button>
            <Button
              size="sm"
              variant={page === "quota" ? "default" : "ghost"}
              className="gap-1.5"
              onClick={() => goPage("quota")}
            >
              <Gauge className="h-3.5 w-3.5" aria-hidden />
              {t("navQuota")}
            </Button>
            <Button
              size="sm"
              variant={page === "prices" ? "default" : "ghost"}
              className="gap-1.5"
              onClick={() => goPage("prices")}
            >
              <Tags className="h-3.5 w-3.5" aria-hidden />
              {t("navPrices")}
            </Button>
            <Button
              size="sm"
              variant={page === "sync" ? "default" : "ghost"}
              className="gap-1.5"
              onClick={() => goPage("sync")}
            >
              <Network className="h-3.5 w-3.5" aria-hidden />
              {t("navSync")}
            </Button>
          </div>
          <Select value={locale} onValueChange={changeLocale}>
            <SelectTrigger className="w-[120px] text-xs font-medium" aria-label={t("language")}>
              <Languages className="mr-1 h-3.5 w-3.5 opacity-70" aria-hidden />
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="zh">中文</SelectItem>
              <SelectItem value="en">English</SelectItem>
            </SelectContent>
          </Select>
          <Select value={theme} onValueChange={changeTheme}>
            <SelectTrigger className="w-[128px] text-xs font-medium" aria-label={t("appearance")}>
              <ThemeIcon className="mr-1 h-3.5 w-3.5 opacity-70" aria-hidden />
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {THEME_OPTIONS.map((opt) => (
                <SelectItem key={opt.value} value={opt.value}>
                  {t(opt.labelKey)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button
            size="icon"
            variant="ghost"
            aria-label={t("githubLink")}
            title={t("githubLink")}
            className="h-9 w-9 shrink-0 rounded-lg border border-border bg-secondary/50 text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
            onClick={() => openExternal(GITHUB_URL)}
          >
            <Github className="h-4 w-4" aria-hidden />
          </Button>
          {page === "usage" || page === "home" ? (
            <Button
              onClick={() => {
                setQuotaRefreshSignal((value) => value + 1);
                if (page === "usage") loadSummary({ refresh: true });
              }}
              disabled={refreshing}
              aria-busy={refreshing}
              className={cn(
                "gap-1.5 text-xs font-medium",
                refreshFlash &&
                  !refreshing &&
                  "ring-1 ring-white/35 bg-primary/90"
              )}
              title={
                refreshing
                  ? t("refreshing")
                  : refreshFlash
                    ? t("refreshed")
                    : t("refresh")
              }
            >
              <RefreshCw
                className={cn(
                  "h-4 w-4 shrink-0 text-current",
                  refreshing && "icon-spin"
                )}
                aria-hidden
              />
              <span>
                {refreshing
                  ? t("refreshing")
                  : refreshFlash
                    ? t("refreshed")
                    : t("refresh")}
              </span>
            </Button>
          ) : <span className="inline-block h-9 w-[84px]" aria-hidden />}
        </div>
      </header>

      {error && page === "usage" ? (
        <div className="mb-5 rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive">
          {error}
        </div>
      ) : null}

      {page === "home" ? (
        <HomePage t={t} locale={locale} moneyCfg={moneyCfg} quotaRefreshSignal={quotaRefreshSignal} />
      ) : null}

      {page === "quota" ? <QuotaDetailsPage t={t} locale={locale} onSettingsChanged={applySavedSettings} /> : null}

      {page === "prices" ? <PricesPage t={t} locale={locale} onSaved={handlePricingSaved} /> : null}

      {page === "sync" ? <SyncSettingsPage t={t} locale={locale} onSaved={handleSyncSaved} onSynced={handleSyncSaved} /> : null}

      {page === "usage" ? (
      <>
      {/* Compact filter menus (tool / device / range / workspace / model) */}
      <div className="mb-4 flex flex-wrap items-center gap-2">
        {availableTools.length > 0 ? (
          <FilterMultiSelect
            allLabel={t("toolAll")}
            ariaLabel={t("tool")}
            triggerClassName="w-[180px]"
            value={toolsSel}
            onChange={(tools) => setFilterPrefs(patchFilterPrefs({ tools }))}
            options={availableTools.map((x) => {
              const row = (usageData?.tools || byTool || []).find((r) => (r.id || r.tool) === x.id);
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
            allLabel={t("deviceMerged")}
            ariaLabel={t("device")}
            triggerClassName="w-[160px]"
            value={devicesSel}
            onChange={(devices) => setFilterPrefs(patchFilterPrefs({ devices }))}
            options={[
              { value: "local", label: t("deviceLocal") },
              ...devices
                .filter((d) => d.peer)
                .map((d) => ({ value: d.id, label: d.label })),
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
              triggerClassName="w-[200px]"
              searchable
              value={workspacesSel}
              onChange={(workspaces) => setFilterPrefs(patchFilterPrefs({ workspaces }))}
              options={wsOptions.map((w) => ({
                value: w.workspaceKey,
                label: wsName(w.workspaceKey),
                meta: w.workspaceKey.startsWith("peer:")
                  ? w.device || t("devicePeer")
                  : t("deviceLocal"),
                tokens: w.totalTokens,
              }))}
            />
            <FilterMultiSelect
              allLabel={t("allModels")}
              ariaLabel={t("filterModel")}
              triggerClassName="w-[200px]"
              searchable
              value={modelsSel}
              onChange={(models) => setFilterPrefs(patchFilterPrefs({ models }))}
              options={modelOptions.map((m) => {
                const row = (usageData?.models || stats.models || []).find((r) => r.model === m);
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
            onClick={async () => {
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
          >
            {syncing ? t("syncing") : t("syncNow")}
          </Button>
        ) : null}

        <Button
          variant="secondary"
          size="sm"
          className="text-xs"
          disabled={!visibleModels.length}
          onClick={exportModelsCsv}
        >
          {t("exportCsv")}
        </Button>
      </div>

      {toolNote ? (
        <div className="mb-4 rounded-lg border border-amber-500/30 bg-amber-500/10 px-4 py-2.5 text-xs text-warning">
          {toolNote}
        </div>
      ) : null}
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
        <details className="mb-4 group">
          <summary className="cursor-pointer list-none text-xs text-muted-foreground hover:text-foreground">
            {t("workspacePanelToggle")}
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
              note={modelActive && device !== "local" && peerRows.length > 0 ? t("peerWsNoModelFilter") : null}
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
            <h3 className="text-sm font-semibold tracking-tight">{t("insightChartsTitle")}</h3>
            <p className="t-caption mt-0.5">{t("insightChartsHint")}</p>
          </div>
          <span className="t-caption">{t(rangeLabelKey)}</span>
        </div>
        <Card>
          <CardContent className="space-y-5 pt-5 lg:grid lg:grid-cols-[minmax(220px,340px)_1fr] lg:gap-6 lg:space-y-0">
            <div>
              <div className="mb-2.5 flex items-baseline justify-between gap-2">
                <h4 className="text-sm font-medium tracking-tight">{t("heatmap")}</h4>
                <p className="t-caption">{t("heatmapHint")}</p>
              </div>
              <Heatmap
                heatmap={heatmap}
                locale={locale}
                t={t}
                moneyCfg={moneyCfg}
                dense
                selectedDate={dayFilter}
                onDayClick={
                  storeEnabled
                    ? (cell) => setDayFilter((prev) => (prev === cell.date ? null : cell.date))
                    : undefined
                }
              />
            </div>
            <div className="border-t border-border/60 pt-4 lg:border-l lg:border-t-0 lg:pl-6 lg:pt-0">
              <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-baseline gap-2">
                  <h4 className="text-sm font-medium tracking-tight">{t("dailyTrend")}</h4>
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

      {/* 无行存时的旧模型表（有行存时改用下方 ModelInsights） */}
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
                  {t(rangeLabelKey)}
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
                    <TableHead className="text-right" title={t("avgSpeedHint")}>{t("avgSpeed")}</TableHead>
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
                    (stats.models || []).map((m) => (
                      <TableRow
                        key={`${m.tool}-${m.model}`}
                        className="cursor-pointer"
                        tabIndex={0}
                        role="button"
                        aria-label={fill(t("viewModelHistory"), { model: modelLabel(m) })}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            openModelHistory(m.model);
                          }
                        }}
                        onClick={() => openModelHistory(m.model)}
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
                            <span
                              className="inline-flex items-center gap-1.5 text-[11px] text-muted-foreground"
                              title={toolById.get(m.tool)?.label || m.tool}
                            >
                              <span
                                className="inline-block h-1.5 w-1.5 rounded-full"
                                style={{ backgroundColor: toolById.get(m.tool)?.color }}
                                aria-hidden
                              />
                              {toolById.get(m.tool)?.label || m.tool}
                            </span>
                          </TableCell>
                        ) : null}
                        <TableCell className="text-right num">
                          {fmtInt(m.requests, locale)}
                        </TableCell>
                        <TableCell className="text-right num">
                          {fmtTokens(m.totalTokens)}
                        </TableCell>
                        <TableCell className="text-right num" title={t("avgSpeedHint")}>
                          {fmtSpeed(m.avgSpeed)}
                        </TableCell>
                        <TableCell className="text-right num" title={t("avgTtftHint")}>
                          {fmtTtft(m.avgTtft)}
                        </TableCell>
                        <TableCell className="text-right num">
                          {fmtPct(m.cacheHitRate)}
                        </TableCell>
                        <TableCell className="text-right num">
                          {m.credits > 0
                            ? `${fmtCredits(m.credits)} cr`
                            : fmtMoney(m.cost, moneyCfg)}
                        </TableCell>
                      </TableRow>
                    ))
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
          tool={tool}
          device={device}
          workspace={wsFilter}
          modelFilter={modelFilter}
          dayFilter={dayFilter}
          tools={
            dayFilter
              ? dayUsageData?.tools || []
              : wsActive || peerSelected
                ? usageData?.tools || []
                : usageData?.tools || data?.byTool || []
          }
          models={dayFilter ? dayUsageData?.models || [] : visibleModels}
          toolById={toolById}
          loading={usageLoading}
          peerWorkspaceNoDetail={
            peerSelected && !(usageData?.peerMerged?.requestDetail || (usageData?.models || []).length)
          }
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
                      key={`all-${m.model}`}
                      className="cursor-pointer"
                      tabIndex={0}
                      role="button"
                      aria-label={fill(t("viewModelHistory"), { model: modelLabel(m) })}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          openModelHistory(m.model);
                        }
                      }}
                      onClick={() => openModelHistory(m.model)}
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
                    <TableHead className="text-right" title={t("avgSpeedHint")}>{t("avgSpeed")}</TableHead>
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
                          {fmtTtft(r.firstTokenMs)}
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

      {/* FR-11 day drill-down + FR-12 model detail dialogs */}
      <UpdateDialog
        open={updateDialog}
        onOpenChange={setUpdateDialog}
        targetVersion={updateInfo?.latest}
        currentVersion={pkg.version}
        mode={updateInfo?.mode}
        t={t}
        locale={locale}
      />
      <ModelDetailDialog
        model={modelDetail?.model || null}
        queryModel={modelDetail?.queryModel || null}
        resolved={modelDetail?.resolved || null}
        note={hasPeers && device !== "local" ? t("detailLocalNote") : null}
        range={range}
        device={device}
        tool={tool}
        workspace={wsFilter}
        open={!!modelDetail}
        onOpenChange={(v) => !v && setModelDetail(null)}
        t={t}
        locale={locale}
        moneyCfg={moneyCfg}
        showToolColumn={showToolColumn}
        toolById={toolById}
      />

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
      </>
      ) : null}
    </div>
  );
}
