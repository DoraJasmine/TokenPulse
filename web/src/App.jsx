import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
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
  Search,
  Server,
  Settings,
  Sun,
} from "@/components/icons";
import AppLogo from "@/components/AppLogo";
import pkg from "../../package.json";
import { HomePage } from "@/pages/HomePage";
import { SETTINGS_SECTIONS, normalizeSettingsSection } from "@/pages/settings-sections";
import { PageErrorBoundary } from "@/components/PageErrorBoundary";
import { CommandPalette } from "@/components/CommandPalette";

// 非首页按需加载：主包只带首页，其余页面首次进入时才拉取。
const QuotaDetailsPage = lazy(() => import("@/pages/QuotaDetailsPage"));
const SettingsPage = lazy(() => import("@/pages/SettingsPage").then((m) => ({ default: m.SettingsPage })));
const McpPage = lazy(() => import("@/pages/McpPage"));
const SkillsPage = lazy(() => import("@/pages/SkillsPage"));
const SessionsPage = lazy(() => import("@/pages/SessionsPage"));
const UsageInsightsPage = lazy(() =>
  import("@/pages/UsageInsightsPage").then((m) => ({ default: m.UsageInsightsPage }))
);

function PageFallback() {
  return (
    <div className="space-y-4" aria-busy="true">
      <div className="skeleton h-8 w-40" />
      <div className="skeleton h-32 w-full" />
      <div className="skeleton h-64 w-full" />
    </div>
  );
}
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { detectBrowserLocale, fill, messages } from "@/i18n";
import { fmtTime } from "@/format";
import { fetchPaths, fetchSettings, fetchUsageMeta, fetchVersionCheck, openExternal } from "@/lib/backend";
import { queryClient } from "@/lib/query-client";
import { useLiveEvents } from "@/lib/use-live-events";
import { cn } from "@/lib/utils";
import { UpdateDialog } from "@/components/insights/UpdateDialog";
import { normalizeRange } from "@/lib/time-range";
import { loadFilterPrefs, mergeFilterPrefs, patchFilterPrefs, subscribeFilterPrefs, toApiList } from "@/lib/filter-prefs";
import { readFilterParams, syncFilterParamsToUrl } from "@/lib/url-filters";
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
  const nextTheme = theme === "dark" ? "light" : theme === "light" ? "system" : "dark";
  const nextThemeLabelKey = THEME_OPTIONS.find((o) => o.value === nextTheme).labelKey;
  const [home, setHome] = useState(() => localStorage.getItem("kcd_home") || "");
  // Deriving initial state from URL params must stay side-effect free: a
  // setItem + dispatchEvent inside a useState initializer runs during render
  // (twice under StrictMode) and notifies subscribers mid-render.
  const [filterPrefs, setFilterPrefs] = useState(() => {
    const stored = loadFilterPrefs();
    const fromUrl = readFilterParams();
    return fromUrl ? mergeFilterPrefs(fromUrl, stored) : stored;
  });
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
      patchFilterPrefs({ range: "custom", customFrom: from, customTo: to, customLiveEnd: Boolean(live) })
    );
  const setWsFilter = (v) =>
    setFilterPrefs(patchFilterPrefs({ workspaces: v === "all" || !v ? [] : Array.isArray(v) ? v : [v] }));
  const setModelFilter = (v) =>
    setFilterPrefs(patchFilterPrefs({ models: v === "all" || !v ? [] : Array.isArray(v) ? v : [v] }));
  const settingsQuery = useQuery({
    queryKey: ["settings"],
    queryFn: ({ signal }) => fetchSettings({ signal }),
  });
  const usageMetaQuery = useQuery({
    queryKey: ["usage-meta"],
    queryFn: ({ signal }) => fetchUsageMeta({ signal }),
  });
  const settings = useMemo(
    () => ({
      currency: "CNY",
      currencySymbol: "¥",
      fxRate: 6.67,
      ...(settingsQuery.data || {}),
      dashboard: { ...DEFAULT_DASHBOARD, ...(settingsQuery.data?.dashboard || {}) },
    }),
    [settingsQuery.data]
  );
  const usageMeta = usageMetaQuery.data || null;
  const scannedAt = usageMeta?.scannedAt || 0;
  const scannedClock = useMemo(
    () =>
      scannedAt
        ? new Date(scannedAt).toLocaleTimeString(locale === "zh" ? "zh-CN" : "en-US", {
            hour: "2-digit",
            minute: "2-digit",
            hour12: false,
          })
        : "",
    [scannedAt, locale]
  );
  const [refreshing, setRefreshing] = useState(false);
  const [refreshFlash, setRefreshFlash] = useState(false);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [quotaRefreshSignal, setQuotaRefreshSignal] = useState(0);
  const hiddenTools = settings.dashboard?.hiddenTools || [];
  const registryToolIds = useMemo(
    () => (usageMeta?.tools || []).map((x) => x.id).filter(Boolean),
    [usageMeta?.tools]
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
  const flashTimer = useRef(null);
  const { connectionState } = useLiveEvents();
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
      window.history.replaceState({}, "", next === "home" || next === "usage" ? `${path}${window.location.search}` : path);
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

  const refreshVisible = useCallback(async () => {
    setRefreshing(true);
    setRefreshFlash(false);
    setRefreshFailed(false);
    setError(null);
    const started = Date.now();
    let failed = false;
    try {
      const freshMeta = await fetchUsageMeta({ refresh: true });
      queryClient.setQueryData(["usage-meta"], freshMeta);
      await queryClient.invalidateQueries({
        refetchType: "active",
        predicate: (q) => q.queryKey[0] !== "usage-meta",
      });
    } catch (e) {
      failed = true;
      setError(e.data?.message || e.message || t("homeInvalid"));
    } finally {
      const wait = Math.max(0, 320 - (Date.now() - started));
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      setRefreshing(false);
      if (failed) {
        setRefreshFailed(true);
        return;
      }
      setRefreshFlash(true);
      if (flashTimer.current) clearTimeout(flashTimer.current);
      flashTimer.current = setTimeout(() => setRefreshFlash(false), 1200);
    }
  }, [t]);

  const [paletteOpen, setPaletteOpen] = useState(false);

  useEffect(() => {
    const onKey = (e) => {
      if (e.key.toLowerCase() !== "k" || !(e.metaKey || e.ctrlKey)) return;
      e.preventDefault();
      setPaletteOpen((v) => !v);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const paletteGroups = [
    {
      headingKey: "cmdGroupPages",
      items: [
        { id: "nav-home", labelKey: "navHome", icon: Activity, run: () => goPage("home") },
        { id: "nav-usage", labelKey: "navUsage", icon: LayoutDashboard, run: () => goPage("usage") },
        { id: "nav-quota", labelKey: "navQuota", icon: Gauge, run: () => goPage("quota") },
        { id: "nav-sessions", labelKey: "navSessions", icon: History, run: () => goPage("sessions") },
        { id: "nav-mcp", labelKey: "navMcp", icon: Server, run: () => goPage("mcp") },
        { id: "nav-skills", labelKey: "navSkills", icon: Puzzle, run: () => goPage("skills") },
        { id: "nav-settings", labelKey: "navSettings", icon: Settings, run: () => goPage("settings") },
      ],
    },
    {
      headingKey: "cmdGroupActions",
      items: [
        {
          id: "act-refresh",
          labelKey: "cmdRefresh",
          icon: RefreshCw,
          run: () => {
            setQuotaRefreshSignal((value) => value + 1);
            refreshVisible();
          },
        },
      ],
    },
    {
      headingKey: "cmdGroupAppearance",
      items: [
        ...THEME_OPTIONS.map((opt) => ({
          id: `theme-${opt.value}`,
          labelKey: opt.labelKey,
          icon: opt.value === "light" ? Sun : opt.value === "dark" ? Moon : Monitor,
          run: () => changeTheme(opt.value),
        })),
        { id: "lang-zh", labelKey: "languageZh", icon: Languages, run: () => changeLocale("zh") },
        { id: "lang-en", labelKey: "languageEn", icon: Languages, run: () => changeLocale("en") },
      ],
    },
  ];

  useEffect(() => {
    fetchPaths()
      .then((d) => {
        if (!home) setHome(d.current || "");
      })
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => subscribeFilterPrefs(setFilterPrefs), []);

  useEffect(() => {
    syncFilterParamsToUrl(filterPrefs);
  }, [filterPrefs]);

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
  }, [usageMeta?.scannedAt > 0 ? Math.floor((usageMeta.scannedAt || 0) / 3600000) : 0]);

  const applySavedSettings = useCallback((saved) => {
    queryClient.setQueryData(["settings"], saved);
  }, []);

  const handlePricingSaved = useCallback(async () => {
    applySavedSettings(await fetchSettings());
    setQuotaRefreshSignal((v) => v + 1);
    await queryClient.invalidateQueries({ queryKey: ["usage"], refetchType: "active" });
    await queryClient.invalidateQueries({ queryKey: ["limits"], refetchType: "active" });
    await queryClient.invalidateQueries({ queryKey: ["quota-overview"], refetchType: "active" });
  }, [applySavedSettings]);

  const handleSyncSaved = useCallback((saved) => {
    applySavedSettings(saved);
    setQuotaRefreshSignal((v) => v + 1);
    queryClient.invalidateQueries({ queryKey: ["usage"], refetchType: "active" });
    queryClient.invalidateQueries({ queryKey: ["usage-meta"], refetchType: "active" });
  }, [applySavedSettings]);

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
      {connectionState === "reconnecting" ? (
        <p role="status" className="mb-3 text-xs text-muted-foreground">
          {t("reconnecting")}
        </p>
      ) : null}
      <header className="mb-6 flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex items-center gap-3">
          <AppLogo size={40} className="shrink-0 rounded-[9px] ring-1 ring-black/10 dark:ring-white/10" />
          <div className="flex min-w-0 flex-col justify-center leading-tight">
            <div className="flex items-end gap-2.5">
              <h1 className="text-xl font-semibold tracking-tight text-foreground sm:text-2xl">
                {t("appTitle")}
              </h1>
              <span className="mb-0.5 shrink-0 t-caption leading-none tabular-nums">
                {fill(t("appVersionBy"), {
                  version: pkg.version,
                  author: "DoraJasmine",
                })}
              </span>
              {updateInfo?.updateAvailable ? (
                <button
                  type="button"
                  className="mb-0.5 inline-flex shrink-0 items-center gap-1 rounded-full border border-primary/40 bg-primary/10 px-2 py-0.5 t-caption leading-none text-primary transition-colors hover:bg-primary/20"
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
          <div className="no-scrollbar flex max-w-full items-center overflow-x-auto rounded-lg border border-border/60 bg-secondary/30 p-1">
            <Button
              size="sm"
              variant={page === "home" ? "default" : "ghost"}
              className="shrink-0 gap-1.5"
              onClick={() => goPage("home")}
            >
              <Activity className="h-3.5 w-3.5" aria-hidden />
              {t("navHome")}
            </Button>
            <Button
              size="sm"
              variant={page === "usage" ? "default" : "ghost"}
              className="shrink-0 gap-1.5"
              onClick={() => goPage("usage")}
            >
              <LayoutDashboard className="h-3.5 w-3.5" aria-hidden />
              {t("navUsage")}
            </Button>
            <Button
              size="sm"
              variant={page === "quota" ? "default" : "ghost"}
              className="shrink-0 gap-1.5"
              onClick={() => goPage("quota")}
            >
              <Gauge className="h-3.5 w-3.5" aria-hidden />
              {t("navQuota")}
            </Button>
            <Button
              size="sm"
              variant={page === "sessions" ? "default" : "ghost"}
              className="shrink-0 gap-1.5"
              onClick={() => goPage("sessions")}
            >
              <History className="h-3.5 w-3.5" aria-hidden />
              {t("navSessions")}
            </Button>
            <Button
              size="sm"
              variant={page === "mcp" ? "default" : "ghost"}
              className="shrink-0 gap-1.5"
              onClick={() => goPage("mcp")}
            >
              <Server className="h-3.5 w-3.5" aria-hidden />
              {t("navMcp")}
            </Button>
            <Button
              size="sm"
              variant={page === "skills" ? "default" : "ghost"}
              className="shrink-0 gap-1.5"
              onClick={() => goPage("skills")}
            >
              <Puzzle className="h-3.5 w-3.5" aria-hidden />
              {t("navSkills")}
            </Button>
            <Button
              size="sm"
              variant={page === "settings" ? "default" : "ghost"}
              className="shrink-0 gap-1.5"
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
          <Button
            size="icon"
            variant="ghost"
            aria-label={fill(t("themeSwitchTo"), { theme: t(nextThemeLabelKey) })}
            title={fill(t("themeSwitchTo"), { theme: t(nextThemeLabelKey) })}
            className="h-9 w-9 shrink-0 rounded-lg border border-border bg-secondary/50 text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
            onClick={() => changeTheme(nextTheme)}
          >
            <ThemeIcon className="h-4 w-4" aria-hidden />
          </Button>
          <Button
            size="icon"
            variant="ghost"
            aria-label={t("cmdPaletteLabel")}
            title={`${t("cmdPaletteLabel")} · Ctrl/⌘ K`}
            className="h-9 w-9 shrink-0 rounded-lg border border-border bg-secondary/50 text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
            onClick={() => setPaletteOpen(true)}
          >
            <Search className="h-4 w-4" aria-hidden />
          </Button>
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
          {scannedAt ? (
            <span
              className="t-caption hidden whitespace-nowrap tabular-nums xl:inline"
              title={fmtTime(scannedAt, locale)}
            >
              {fill(t("dataAsOf"), { time: scannedClock })}
            </span>
          ) : null}
          {page === "usage" || page === "home" ? (
            <Button
              onClick={() => {
                setQuotaRefreshSignal((value) => value + 1);
                refreshVisible();
              }}
              disabled={refreshing}
              aria-busy={refreshing}
              className={cn(
                "min-w-[84px] gap-1.5 text-xs font-medium",
                refreshFlash && !refreshing && "ring-1 ring-white/35 bg-primary/90",
                refreshFailed &&
                  !refreshing &&
                  "bg-destructive/10 text-destructive ring-1 ring-destructive/50 hover:bg-destructive/15"
              )}
              title={
                refreshing
                  ? t("refreshing")
                  : refreshFailed
                    ? t("refreshFailed")
                    : refreshFlash
                      ? t("refreshed")
                      : t("refresh")
              }
            >
              <RefreshCw
                className={cn("h-4 w-4 shrink-0 text-current", refreshing && "icon-spin")}
                aria-hidden
              />
              <span>
                {refreshing
                  ? t("refreshing")
                  : refreshFailed
                    ? t("refreshFailed")
                    : refreshFlash
                      ? t("refreshed")
                      : t("refresh")}
              </span>
            </Button>
          ) : (
            <span className="inline-block h-9 w-[84px]" aria-hidden />
          )}
        </div>
      </header>

      {/* Keep visited tabs mounted (hidden when inactive) so switching menus is instant with zero refetch. */}
      {visitedPages.has("home") ? (
        <div className={page === "home" ? "page-enter" : "hidden"} aria-hidden={page !== "home" || undefined}>
          <PageErrorBoundary t={t} resetKey="home">
          <HomePage
            t={t}
            locale={locale}
            moneyCfg={moneyCfg}
            quotaRefreshSignal={quotaRefreshSignal}
            hiddenQuotaCards={settings.dashboard?.hiddenQuotaCards || []}
            hiddenTools={settings.dashboard?.hiddenTools || []}
            active={page === "home"}
          />
          </PageErrorBoundary>
        </div>
      ) : null}

      {visitedPages.has("quota") ? (
        <div className={page === "quota" ? "page-enter" : "hidden"} aria-hidden={page !== "quota" || undefined}>
          <PageErrorBoundary t={t} resetKey="quota">
          <Suspense fallback={<PageFallback />}>
          <QuotaDetailsPage
            t={t}
            locale={locale}
            onSettingsChanged={applySavedSettings}
            hiddenTools={settings.dashboard?.hiddenTools || []}
          />
          </Suspense>
          </PageErrorBoundary>
        </div>
      ) : null}

      {visitedPages.has("settings") ? (
        <div className={page === "settings" ? "page-enter" : "hidden"} aria-hidden={page !== "settings" || undefined}>
          <PageErrorBoundary t={t} resetKey={settingsSection}>
          <Suspense fallback={<PageFallback />}>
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
          </Suspense>
          </PageErrorBoundary>
        </div>
      ) : null}

      {visitedPages.has("mcp") ? (
        <div className={page === "mcp" ? "page-enter" : "hidden"} aria-hidden={page !== "mcp" || undefined}>
          <PageErrorBoundary t={t} resetKey="mcp">
          <Suspense fallback={<PageFallback />}>
          <McpPage
            t={t}
            locale={locale}
            settings={settings}
            onOpenSettings={(section) => goPage("settings", { section })}
          />
          </Suspense>
          </PageErrorBoundary>
        </div>
      ) : null}

      {visitedPages.has("skills") ? (
        <div className={page === "skills" ? "page-enter" : "hidden"} aria-hidden={page !== "skills" || undefined}>
          <PageErrorBoundary t={t} resetKey="skills">
          <Suspense fallback={<PageFallback />}>
          <SkillsPage
            t={t}
            locale={locale}
            settings={settings}
            onOpenSettings={(section) => goPage("settings", { section })}
          />
          </Suspense>
          </PageErrorBoundary>
        </div>
      ) : null}

      {visitedPages.has("sessions") ? (
        <div className={page === "sessions" ? "page-enter" : "hidden"} aria-hidden={page !== "sessions" || undefined}>
          <PageErrorBoundary t={t} resetKey="sessions">
          <Suspense fallback={<PageFallback />}>
          <SessionsPage
            t={t}
            locale={locale}
            settings={settings}
            onBackToList={() => goPage("sessions")}
            onOpenSettings={(section) => goPage("settings", { section })}
          />
          </Suspense>
          </PageErrorBoundary>
        </div>
      ) : null}

      {visitedPages.has("usage") ? (
        <div className={page === "usage" ? "page-enter" : "hidden"} aria-hidden={page !== "usage" || undefined}>
          <PageErrorBoundary t={t} resetKey="usage">
          <Suspense fallback={<PageFallback />}>
          <UsageInsightsPage
            data={usageMeta}
            settings={settings}
            moneyCfg={moneyCfg}
            locale={locale}
            t={t}
            loading={usageMetaQuery.isLoading && !usageMeta}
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
            active={page === "usage"}
          />
          </Suspense>
          </PageErrorBoundary>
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
      <CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} t={t} groups={paletteGroups} />
    </div>
  );
}
