import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Github } from "lucide-react";
import {
  Activity,
  ArrowUpCircle,
  Gauge,
  Languages,
  LayoutDashboard,
  Monitor,
  Moon,
  History,
  Puzzle,
  RefreshCw,
  Server,
  Settings,
  Sun,
} from "@/components/icons";
import AppLogo from "@/components/AppLogo";
import pkg from "../../package.json";
import { HomePage } from "@/pages/HomePage";
import McpPage from "@/pages/McpPage";
import QuotaDetailsPage from "@/pages/QuotaDetailsPage";
import { SettingsPage, SETTINGS_SECTIONS, normalizeSettingsSection } from "@/pages/SettingsPage";
import SessionsPage from "@/pages/SessionsPage";
import SkillsPage from "@/pages/SkillsPage";
import { UsageInsightsPage } from "@/pages/UsageInsightsPage";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { detectBrowserLocale, fill, messages } from "@/i18n";
import { fetchPaths, fetchSummary, fetchSettings, fetchTools, fetchVersionCheck, openExternal } from "@/lib/backend";
import { cn } from "@/lib/utils";
import { UpdateDialog } from "@/components/insights/UpdateDialog";
import { normalizeRange, presetRangeOr } from "@/lib/time-range";
import { loadFilterPrefs, patchFilterPrefs, subscribeFilterPrefs, toApiList } from "@/lib/filter-prefs";
import {
  buildUsageQueryParams,
  pruneHiddenToolSelection,
} from "@/lib/tool-visibility";

const GITHUB_URL = "https://github.com/DoraJasmine/DoraMonitor";
/** 热力与趋势跟随顶栏 range；dailyRange 仅作旧配置兼容。 */
const DEFAULT_DASHBOARD = { hiddenQuotaCards: [], hiddenTools: [], heatmapRange: "30d", dailyRange: "30d" };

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
  const customFrom = filterPrefs.customFrom ?? null;
  const customTo = filterPrefs.customTo ?? null;
  const liveEnd = Boolean(filterPrefs.customLiveEnd);
  // /api/summary 只认预设；自定义区间的精确数据走 /api/usage/query，摘要用较宽的 30d 兜底。
  const summaryRange = presetRangeOr(range, "30d");
  const toolsSel = filterPrefs.tools || [];
  const devicesSel = filterPrefs.devices || [];
  const workspacesSel = filterPrefs.workspaces || [];
  const modelsSel = filterPrefs.models || [];
  const device = toApiList(devicesSel);
  const wsFilter = toApiList(workspacesSel);
  const modelFilter = toApiList(modelsSel);
  const setRange = (v) => setFilterPrefs(patchFilterPrefs({ range: normalizeRange(v, range) }));
  const setCustomRange = ({ from, to, liveEnd: live }) =>
    setFilterPrefs(
      patchFilterPrefs({ range: "custom", customFrom: from, customTo: to, customLiveEnd: Boolean(live) })
    );
  const setWsFilter = (v) =>
    setFilterPrefs(patchFilterPrefs({ workspaces: v === "all" || !v ? [] : Array.isArray(v) ? v : [v] }));
  const setModelFilter = (v) =>
    setFilterPrefs(patchFilterPrefs({ models: v === "all" || !v ? [] : Array.isArray(v) ? v : [v] }));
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
  const [toolsList, setToolsList] = useState([]);
  const hiddenTools = settings.dashboard?.hiddenTools || [];
  const registryToolIds = useMemo(() => {
    const src = data?.tools?.length ? data.tools : toolsList;
    return src.map((x) => x.id).filter(Boolean);
  }, [data?.tools, toolsList]);
  const { tool, visibilityDevice, multiDevice } = useMemo(() => {
    const built = buildUsageQueryParams({
      range,
      tools: toolsSel,
      devices: devicesSel,
      workspaces: workspacesSel,
      models: modelsSel,
      hiddenTools,
      registryToolIds,
    });
    return {
      tool: built.tool,
      visibilityDevice: built.visibilityDevice,
      multiDevice: built.multiDevice,
    };
  }, [range, toolsSel, devicesSel, workspacesSel, modelsSel, hiddenTools, registryToolIds]);
  const [error, setError] = useState(null);
  const [updateInfo, setUpdateInfo] = useState(null);
  const [updateDialog, setUpdateDialog] = useState(false);
  const [settingsSection, setSettingsSection] = useState(() => {
    if (typeof window === "undefined") return "prices";
    const hash = (window.location.hash || "").replace(/^#/, "");
    if (hash === "privacy") return "sync";
    if (SETTINGS_SECTIONS.some((s) => s.id === hash)) return hash;
    const p = window.location.pathname || "/";
    if (p.startsWith("/prices")) return "prices";
    if (p.startsWith("/tools")) return "tools";
    if (p.startsWith("/sync")) return "sync";
    if (p.startsWith("/ccswitch")) return "ccswitch";
    return "prices";
  });
  const [page, setPage] = useState(() => {
    // URL is the source of truth. `/` (and unknown paths) always open 总览.
    // Do not restore the last tab from localStorage on the default homepage.
    if (typeof window !== "undefined") {
      const p = window.location.pathname || "/";
      if (p.startsWith("/quota")) return "quota";
      if (
        p.startsWith("/prices") ||
        p.startsWith("/tools") ||
        p.startsWith("/sync") ||
        p.startsWith("/ccswitch") ||
        p.startsWith("/settings")
      ) {
        return "settings";
      }
      if (p.startsWith("/mcp")) return "mcp";
      if (p.startsWith("/skills")) return "skills";
      if (p.startsWith("/sessions")) return "sessions";
      // /sessions/detail handled inside SessionsPage via query string
      if (p.startsWith("/usage")) return "usage";
    }
    try {
      localStorage.setItem("kcd_page", "home");
    } catch {
      /* ignore */
    }
    return "home";
  });
  const rangeReady = useRef(false);
  const loadingRef = useRef(false);
  const loadSeq = useRef(0);
  const flashTimer = useRef(null);
  const lastSummaryKeyRef = useRef(null);
  const summaryDirtyRef = useRef(false);
  const [visitedPages, setVisitedPages] = useState(() => new Set([page]));

  useEffect(() => {
    setVisitedPages((prev) => (prev.has(page) ? prev : new Set(prev).add(page)));
  }, [page]);

  useEffect(() => {
    return () => {
      if (flashTimer.current) clearTimeout(flashTimer.current);
    };
  }, []);

  const goPage = (next, opts = {}) => {
    const PAGE_IDS = new Set(["home", "usage", "quota", "settings", "sessions", "mcp", "skills"]);
    if (!PAGE_IDS.has(next)) return;
    setPage(next);
    localStorage.setItem("kcd_page", next);
    if (typeof window !== "undefined") {
      let path = "/";
      if (next === "quota") path = "/quota";
      else if (next === "usage") path = "/usage";
      else if (next === "sessions") path = opts.detail ? "/sessions/detail" : "/sessions";
      else if (next === "mcp") path = "/mcp";
      else if (next === "skills") path = "/skills";
      else if (next === "settings") {
        const rawSec = opts.section === "privacy" ? "privacy" : normalizeSettingsSection(opts.section || settingsSection || "prices");
        setSettingsSection(rawSec);
        path = `/settings#${rawSec === "privacy" ? "sync" : rawSec}`;
      }
      window.history.replaceState({}, "", path);
    }
  };

  // Legacy bookmarks: /prices /tools /sync /ccswitch → /settings#…
  useEffect(() => {
    if (typeof window === "undefined" || page !== "settings") return;
    const p = window.location.pathname || "/";
    let sec = settingsSection;
    if (p.startsWith("/prices")) sec = "prices";
    else if (p.startsWith("/tools")) sec = "tools";
    else if (p.startsWith("/sync")) sec = "sync";
    else if (p.startsWith("/ccswitch")) sec = "ccswitch";
    if (p.startsWith("/prices") || p.startsWith("/tools") || p.startsWith("/sync") || p.startsWith("/ccswitch")) {
      setSettingsSection(sec);
      window.history.replaceState({}, "", `/settings#${sec}`);
    }
  }, [page, settingsSection]);

  const loadSummary = useCallback(
    async (opts = {}) => {
      const {
        refresh = false,
        nextHome = home,
        nextRange = summaryRange,
        nextTool = tool,
        nextDevice = device,
      } = opts;
      if (loadingRef.current && refresh) return;
      loadingRef.current = true;
      setLoading(true);
      setRefreshing(refresh);
      setRefreshFlash(false);
      setError(null);
      const started = Date.now();
      const seq = ++loadSeq.current;
      const summaryKey = `${nextRange}|${nextTool}|${nextDevice}`;
      try {
        const summary = await fetchSummary(nextHome, nextRange, refresh, nextTool, nextDevice);
        if (seq !== loadSeq.current) return;
        lastSummaryKeyRef.current = summaryKey;
        summaryDirtyRef.current = false;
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
        if (seq !== loadSeq.current) return;
        const minMs = refresh ? 320 : 0;
        const wait = Math.max(0, minMs - (Date.now() - started));
        if (wait > 0) await new Promise((r) => setTimeout(r, wait));
        loadingRef.current = false;
        setLoading(false);
        setRefreshing(false);
      }
    },
    [home, summaryRange, tool, device, t]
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
    fetchTools()
      .then((d) => setToolsList(d.tools || []))
      .catch(() => {});
    rangeReady.current = true;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => subscribeFilterPrefs(setFilterPrefs), []);

  const targetSummaryDevice =
    devicesSel.length === 0 ? "all" : devicesSel.length === 1 ? devicesSel[0] : "all";
  const targetSummaryKey = `${summaryRange}|${tool}|${targetSummaryDevice}`;

  // Lazy-load heavy /api/summary only when viewing 洞察 (Insights), and avoid redundant
  // refetches when switching back to 洞察 with unchanged filters & clean state.
  useEffect(() => {
    if (page !== "usage") {
      if (lastSummaryKeyRef.current && lastSummaryKeyRef.current !== targetSummaryKey) {
        summaryDirtyRef.current = true;
      }
      return;
    }
    if (data && !summaryDirtyRef.current && lastSummaryKeyRef.current === targetSummaryKey) {
      return;
    }
    loadSummary({
      refresh: false,
      nextRange: summaryRange,
      nextTool: tool,
      nextDevice: targetSummaryDevice,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page, targetSummaryKey]);

  useEffect(() => {
    if (multiDevice) return;
    const next = pruneHiddenToolSelection(toolsSel, hiddenTools, visibilityDevice);
    if (next.length !== (toolsSel || []).length) setFilterPrefs(patchFilterPrefs({ tools: next }));
  }, [hiddenTools, visibilityDevice, toolsSel, multiDevice]);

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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [device]);

  useEffect(() => {
    let alive = true;
    fetchVersionCheck()
      .then((d) => alive && setUpdateInfo(d))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [data?.scannedAt > 0 ? Math.floor((data.scannedAt || 0) / 3600000) : 0]);

  const applySavedSettings = useCallback((saved) => {
    setSettings({ ...saved, dashboard: { ...DEFAULT_DASHBOARD, ...saved.dashboard } });
  }, []);

  const handlePricingSaved = useCallback(async () => {
    applySavedSettings(await fetchSettings());
    setQuotaRefreshSignal((v) => v + 1);
    summaryDirtyRef.current = true;
    if (page === "usage") {
      await loadSummary({ refresh: true });
    }
  }, [applySavedSettings, loadSummary, page]);

  const handleSyncSaved = useCallback((saved) => {
    applySavedSettings(saved);
    setQuotaRefreshSignal((v) => v + 1);
    summaryDirtyRef.current = true;
    if (page === "usage") {
      loadSummary({ refresh: false });
    }
  }, [applySavedSettings, loadSummary, page]);

  const moneyCfg = useMemo(() => {
    const currency = settings.currency === "USD" ? "USD" : "CNY";
    return {
      currency,
      symbol: settings.currencySymbol || (currency === "USD" ? "$" : "¥"),
      fxRate: settings.fxRate,
    };
  }, [settings.currency, settings.currencySymbol, settings.fxRate]);

  return (
    <div className="mx-auto max-w-[1600px] px-4 py-6 pb-16 sm:px-6 xl:px-8 2xl:max-w-[1760px]">
      <header className="mb-6 flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex items-center gap-3">
          <AppLogo size={40} className="shrink-0 rounded-[9px] ring-1 ring-black/10 dark:ring-white/10" />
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
              variant={page === "sessions" ? "default" : "ghost"}
              className="gap-1.5"
              onClick={() => goPage("sessions")}
            >
              <History className="h-3.5 w-3.5" aria-hidden />
              {t("navSessions")}
            </Button>
            <Button
              size="sm"
              variant={page === "mcp" ? "default" : "ghost"}
              className="gap-1.5"
              onClick={() => goPage("mcp")}
            >
              <Server className="h-3.5 w-3.5" aria-hidden />
              {t("navMcp")}
            </Button>
            <Button
              size="sm"
              variant={page === "skills" ? "default" : "ghost"}
              className="gap-1.5"
              onClick={() => goPage("skills")}
            >
              <Puzzle className="h-3.5 w-3.5" aria-hidden />
              {t("navSkills")}
            </Button>
            <Button
              size="sm"
              variant={page === "settings" ? "default" : "ghost"}
              className="gap-1.5"
              onClick={() => goPage("settings")}
            >
              <Settings className="h-3.5 w-3.5" aria-hidden />
              {t("navSettings")}
            </Button>
          </div>
          <Select value={locale} onValueChange={changeLocale}>
            <SelectTrigger className="w-[120px] text-xs font-medium" aria-label={t("language")}>
              <Languages className="h-3.5 w-3.5 opacity-70" aria-hidden />
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="zh">中文</SelectItem>
              <SelectItem value="en">English</SelectItem>
            </SelectContent>
          </Select>
          <Select value={theme} onValueChange={changeTheme}>
            <SelectTrigger className="w-[128px] text-xs font-medium" aria-label={t("appearance")}>
              <ThemeIcon className="h-3.5 w-3.5 opacity-70" aria-hidden />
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
                refreshFlash && !refreshing && "ring-1 ring-white/35 bg-primary/90"
              )}
              title={refreshing ? t("refreshing") : refreshFlash ? t("refreshed") : t("refresh")}
            >
              <RefreshCw
                className={cn("h-4 w-4 shrink-0 text-current", refreshing && "icon-spin")}
                aria-hidden
              />
              <span>{refreshing ? t("refreshing") : refreshFlash ? t("refreshed") : t("refresh")}</span>
            </Button>
          ) : (
            <span className="inline-block h-9 w-[84px]" aria-hidden />
          )}
        </div>
      </header>

      {/* Keep visited tabs mounted (hidden when inactive) so switching menus is instant with zero refetch. */}
      {visitedPages.has("home") ? (
        <div className={page === "home" ? "page-enter" : "hidden"} aria-hidden={page !== "home" || undefined}>
          <HomePage
            t={t}
            locale={locale}
            moneyCfg={moneyCfg}
            quotaRefreshSignal={quotaRefreshSignal}
            hiddenQuotaCards={settings.dashboard?.hiddenQuotaCards || []}
            hiddenTools={settings.dashboard?.hiddenTools || []}
            active={page === "home"}
          />
        </div>
      ) : null}

      {visitedPages.has("quota") ? (
        <div className={page === "quota" ? "page-enter" : "hidden"} aria-hidden={page !== "quota" || undefined}>
          <QuotaDetailsPage
            t={t}
            locale={locale}
            onSettingsChanged={applySavedSettings}
            hiddenTools={settings.dashboard?.hiddenTools || []}
          />
        </div>
      ) : null}

      {visitedPages.has("settings") ? (
        <div className={page === "settings" ? "page-enter" : "hidden"} aria-hidden={page !== "settings" || undefined}>
          <SettingsPage
            t={t}
            locale={locale}
            section={settingsSection}
            onSectionChange={setSettingsSection}
            onPricingSaved={handlePricingSaved}
            onToolsSaved={applySavedSettings}
            onSyncSaved={handleSyncSaved}
            onSynced={handleSyncSaved}
            onOpenPage={goPage}
          />
        </div>
      ) : null}

      {visitedPages.has("mcp") ? (
        <div className={page === "mcp" ? "page-enter" : "hidden"} aria-hidden={page !== "mcp" || undefined}>
          <McpPage
            t={t}
            locale={locale}
            settings={settings}
            onOpenSettings={(section) => goPage("settings", { section })}
          />
        </div>
      ) : null}

      {visitedPages.has("skills") ? (
        <div className={page === "skills" ? "page-enter" : "hidden"} aria-hidden={page !== "skills" || undefined}>
          <SkillsPage
            t={t}
            locale={locale}
            settings={settings}
            onOpenSettings={(section) => goPage("settings", { section })}
          />
        </div>
      ) : null}

      {visitedPages.has("sessions") ? (
        <div className={page === "sessions" ? "page-enter" : "hidden"} aria-hidden={page !== "sessions" || undefined}>
          <SessionsPage
            t={t}
            locale={locale}
            settings={settings}
            onBackToList={() => goPage("sessions")}
            onOpenSettings={(section) => goPage("settings", { section })}
          />
        </div>
      ) : null}

      {visitedPages.has("usage") ? (
        <div className={page === "usage" ? "page-enter" : "hidden"} aria-hidden={page !== "usage" || undefined}>
          <UsageInsightsPage
            data={data}
            settings={settings}
            moneyCfg={moneyCfg}
            locale={locale}
            t={t}
            loading={loading}
            error={error}
            range={range}
            setRange={setRange}
            customFrom={customFrom}
            customTo={customTo}
            liveEnd={liveEnd}
            setCustomRange={setCustomRange}
            tool={tool}
            device={device}
            toolsSel={toolsSel}
            devicesSel={devicesSel}
            workspacesSel={workspacesSel}
            modelsSel={modelsSel}
            hiddenTools={settings.dashboard?.hiddenTools || []}
            wsFilter={wsFilter}
            modelFilter={modelFilter}
            setWsFilter={setWsFilter}
            setModelFilter={setModelFilter}
            setFilterPrefs={setFilterPrefs}
            loadSummary={loadSummary}
            active={page === "usage"}
          />
        </div>
      ) : null}

      <UpdateDialog
        open={updateDialog}
        onOpenChange={setUpdateDialog}
        targetVersion={updateInfo?.latest}
        currentVersion={pkg.version}
        mode={updateInfo?.mode}
        t={t}
        locale={locale}
      />
    </div>
  );
}
