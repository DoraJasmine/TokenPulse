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
  RefreshCw,
  Settings2,
  Sun,
} from "lucide-react";
import AppLogo from "@/components/AppLogo";
import pkg from "../../package.json";
import { HomePage } from "@/pages/HomePage";
import QuotaDetailsPage from "@/pages/QuotaDetailsPage";
import SettingsPage from "@/pages/SettingsPage";
import DesktopShell from "@/components/DesktopShell";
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
import { detectTauri, fetchPaths, fetchSummary, fetchSettings, fetchVersionCheck, openExternal } from "@/lib/backend";
import { cn } from "@/lib/utils";
import { UpdateDialog } from "@/components/insights/UpdateDialog";
import { normalizeRange } from "@/lib/time-range";
import { loadFilterPrefs, patchFilterPrefs, subscribeFilterPrefs, toApiList } from "@/lib/filter-prefs";
import {
  buildUsageQueryParams,
  pruneHiddenToolSelection,
} from "@/lib/tool-visibility";

const GITHUB_URL = "https://github.com/DoraJasmine/DoraMonitor";
/** 热力与趋势跟随顶栏 range；dailyRange 仅作旧配置兼容。 */
const DEFAULT_DASHBOARD = { hiddenQuotaCards: [], hiddenTools: [], heatmapRange: "30d", dailyRange: "30d" };

function readStorage(key, fallback = "") {
  try {
    return localStorage.getItem(key) || fallback;
  } catch {
    return fallback;
  }
}

function writeStorage(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* Safari private mode / restricted storage */
  }
}

const SETTINGS_TABS = new Set(["general", "tools", "prices", "sync", "about"]);

function settingsTabFromLocation(pathname, search = "") {
  const requested = new URLSearchParams(search).get("tab");
  if (SETTINGS_TABS.has(requested)) return requested;
  if (String(pathname).startsWith("/tools")) return "tools";
  if (String(pathname).startsWith("/prices")) return "prices";
  if (String(pathname).startsWith("/sync")) return "sync";
  return "general";
}

function parsePath(pathname) {
  const p = pathname || "/";
  if (p.startsWith("/quota")) return "quota";
  if (["/prices", "/tools", "/sync", "/settings"].some((prefix) => p.startsWith(prefix))) return "settings";
  if (p.startsWith("/usage")) return "usage";
  return "home";
}

function useLocale() {
  const [locale, setLocale] = useState(
    () => readStorage("kcd_locale") || detectBrowserLocale()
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
    writeStorage("kcd_locale", next);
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
    () => readStorage("kcd_theme", "system")
  );
  const applyTheme = useCallback((mode) => {
    if (typeof document !== "undefined") {
      document.documentElement.classList.toggle("light", themeIsLight(mode));
    }
  }, []);
  const changeTheme = (next) => {
    setTheme(next);
    writeStorage("kcd_theme", next);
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
  const [home, setHome] = useState(() => readStorage("kcd_home", ""));
  const [filterPrefs, setFilterPrefs] = useState(() => loadFilterPrefs());
  const range = filterPrefs.range || "all";
  const customFrom = filterPrefs.customFrom ?? null;
  const customTo = filterPrefs.customTo ?? null;
  const liveEnd = Boolean(filterPrefs.customLiveEnd);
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
      patchFilterPrefs({
        range: "custom",
        customFrom: from,
        customTo: to,
        customLiveEnd: Boolean(live),
      })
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
  const hiddenTools = settings.dashboard?.hiddenTools || [];
  const registryToolIds = useMemo(
    () => (data?.tools || []).map((x) => x.id).filter(Boolean),
    [data?.tools]
  );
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
  const [page, setPage] = useState(() => {
    // URL is the source of truth. `/` (and unknown paths) always open 总览.
    // Do not restore the last tab from localStorage on the default homepage.
    if (typeof window !== "undefined") {
      const parsed = parsePath(window.location.pathname);
      if (parsed !== "home") return parsed;
    }
    writeStorage("kcd_page", "home");
    return "home";
  });
  const [settingsTab, setSettingsTab] = useState(() => (
    typeof window === "undefined" ? "general" : settingsTabFromLocation(window.location.pathname, window.location.search)
  ));
  const isDesktop = useMemo(() => detectTauri(), []);
  useEffect(() => {
    if (typeof document === "undefined") return undefined;
    document.documentElement.classList.toggle("desktop", isDesktop);
    return () => document.documentElement.classList.remove("desktop");
  }, [isDesktop]);
  const rangeReady = useRef(false);
  const loadingRef = useRef(false);
  const loadSeq = useRef(0);
  const flashTimer = useRef(null);

  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const onPopState = () => {
      const next = parsePath(window.location.pathname);
      setPage(next);
      setSettingsTab(settingsTabFromLocation(window.location.pathname, window.location.search));
      writeStorage("kcd_page", next);
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  useEffect(() => {
    return () => {
      if (flashTimer.current) clearTimeout(flashTimer.current);
    };
  }, []);

  const goSettings = (tab = "general") => {
    const nextTab = SETTINGS_TABS.has(tab) ? tab : "general";
    setPage("settings");
    setSettingsTab(nextTab);
    writeStorage("kcd_page", "settings");
    if (typeof window !== "undefined") {
      const nextUrl = `/settings?tab=${nextTab}`;
      if (`${window.location.pathname}${window.location.search}` !== nextUrl) {
        window.history.pushState({}, "", nextUrl);
      }
    }
  };

  const goPage = (next) => {
    if (["prices", "tools", "sync"].includes(next)) {
      goSettings(next);
      return;
    }
    if (next === "settings") {
      goSettings("general");
      return;
    }
    const PAGE_IDS = new Set(["home", "usage", "quota"]);
    if (!PAGE_IDS.has(next)) return;
    setPage(next);
    writeStorage("kcd_page", next);
    if (typeof window !== "undefined") {
      const path = next === "quota" ? "/quota" : next === "usage" ? "/usage" : "/";
      if (window.location.pathname !== path) {
        window.history.pushState({}, "", path);
      }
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
      if (loadingRef.current && refresh) return;
      loadingRef.current = true;
      setLoading(true);
      setRefreshing(refresh);
      setRefreshFlash(false);
      setError(null);
      const started = Date.now();
      const seq = ++loadSeq.current;
      try {
        const summary = await fetchSummary(nextHome, nextRange, refresh, nextTool, nextDevice);
        if (seq !== loadSeq.current) return;
        setData(summary);
        setHome(summary.home || nextHome);
        writeStorage("kcd_home", summary.home || nextHome || "");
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
        if (seq === loadSeq.current) {
          const minMs = refresh ? 320 : 0;
          const wait = Math.max(0, minMs - (Date.now() - started));
          if (wait > 0) await new Promise((r) => setTimeout(r, wait));
          loadingRef.current = false;
          setLoading(false);
          setRefreshing(false);
        }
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
    loadSummary({ refresh: false }).finally(() => {
      rangeReady.current = true;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => subscribeFilterPrefs(setFilterPrefs), []);

  useEffect(() => {
    if (!rangeReady.current) return;
    // Custom ranges are queried directly via /api/usage/query; avoid redundant /api/summary fetch.
    if (range === "custom" && data) return;
    loadSummary({ refresh: false, nextRange: range });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [range]);

  useEffect(() => {
    if (multiDevice) return;
    const next = pruneHiddenToolSelection(toolsSel, hiddenTools, visibilityDevice);
    if (next.length !== (toolsSel || []).length) setFilterPrefs(patchFilterPrefs({ tools: next }));
  }, [hiddenTools, visibilityDevice, toolsSel, multiDevice]);

  useEffect(() => {
    if (!rangeReady.current) return;
    loadSummary({ refresh: false, nextTool: tool });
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
    const summaryDevice =
      devicesSel.length === 0 ? "all" : devicesSel.length === 1 ? devicesSel[0] : "all";
    loadSummary({ refresh: false, nextDevice: summaryDevice });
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
    await loadSummary({ refresh: true });
  }, [applySavedSettings, loadSummary]);

  const handleSyncSaved = useCallback((saved) => {
    applySavedSettings(saved);
    loadSummary({ refresh: false });
  }, [applySavedSettings, loadSummary]);

  const moneyCfg = useMemo(() => {
    const currency = settings.currency === "USD" ? "USD" : "CNY";
    return {
      currency,
      symbol: settings.currencySymbol || (currency === "USD" ? "$" : "¥"),
      fxRate: settings.fxRate,
    };
  }, [settings.currency, settings.currencySymbol, settings.fxRate]);

  return (
    <div className={isDesktop ? "flex h-screen flex-col overflow-hidden bg-background" : ""}>
      {isDesktop ? (
        <DesktopShell
          t={t}
          page={page}
          goPage={goPage}
          goSettings={goSettings}
          onRefresh={() => {
            setQuotaRefreshSignal((value) => value + 1);
            if (page === "usage") loadSummary({ refresh: true });
          }}
          refreshing={refreshing}
          refreshFlash={refreshFlash}
        />
      ) : null}
      <div className={isDesktop ? "h-screen min-w-0 flex-1 overflow-auto px-4 py-5 pb-16 sm:px-6 xl:px-8" : "mx-auto max-w-[1600px] px-4 py-6 pb-16 sm:px-6 xl:px-8 2xl:max-w-[1760px]"}>
      {!isDesktop ? (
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
              variant={page === "settings" ? "default" : "ghost"}
              className="gap-1.5"
              onClick={() => goPage("settings")}
            >
              <Settings2 className="h-3.5 w-3.5" aria-hidden />
              {t("settingsTitle")}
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
      ) : null}

      {page === "home" ? (
        <HomePage
          t={t}
          locale={locale}
          moneyCfg={moneyCfg}
          quotaRefreshSignal={quotaRefreshSignal}
          hiddenQuotaCards={settings.dashboard?.hiddenQuotaCards || []}
          hiddenTools={settings.dashboard?.hiddenTools || []}
        />
      ) : null}

      {page === "quota" ? (
        <QuotaDetailsPage
          t={t}
          locale={locale}
          onSettingsChanged={applySavedSettings}
          hiddenTools={settings.dashboard?.hiddenTools || []}
        />
      ) : null}

      {page === "settings" ? (
        <SettingsPage
          t={t}
          locale={locale}
          activeTab={settingsTab}
          onTabChange={goSettings}
          onSaved={applySavedSettings}
          onPricingSaved={handlePricingSaved}
          onSyncSaved={handleSyncSaved}
          onCheckUpdate={() => setUpdateDialog(true)}
          theme={theme}
          onThemeChange={changeTheme}
          onLocaleChange={changeLocale}
          isDesktop={isDesktop}
        />
      ) : null}

      {page === "usage" ? (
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
        />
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
    </div>
  );
}
