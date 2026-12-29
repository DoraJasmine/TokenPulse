import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import type { AppTab, Currency, UsageFilterParams, UsageMeta } from "./types";
import {
  fetchJson,
  fetchSettings,
  fetchUsageMeta,
  saveAppSettings,
  triggerUsageRefresh,
  clearDeviceCaches,
  useLiveEvents,
  useTheme,
} from "./lib/api";
import { useI18n } from "./lib/i18n";
import {
  defaultQueryScope,
  parseRouteAndScope,
  saveQueryScope,
  serializeRouteUrl,
  type AppRoute,
  type SettingsSection,
  type SharedQueryScope,
  type UsageUrlExtras,
} from "./lib/routing";
import {
  desktopOpenExternal,
  desktopSetTitle,
  isDesktopRuntime,
  loadLayoutPreference,
  loadSidebarCollapsed,
  resolveShellMode,
  saveLayoutPreference,
  saveSidebarCollapsed,
  type LayoutPreference,
} from "./lib/desktop";
import { Button } from "./components/Button";
import { ShellHeader } from "./components/ShellHeader";
import { DesktopShell } from "./components/DesktopShell";
import { FilterDropdown } from "./components/FilterDropdown";
import { GlobalTooltip } from "./components/GlobalTooltip";
import { PageErrorBoundary } from "./components/PageErrorBoundary";
import { hasOpenModal } from "./components/Modal";
import { toast, ToastViewport } from "./components/Toast";
import { DelayedFallback } from "./hooks/useDelayedFlag";
import {
  checkUpdatesOnStartup,
  dismissUpdateVersion,
  getDismissedUpdateVersion,
  UPDATE_INFO_EVENT,
  type VersionCheckInfo,
} from "./lib/updater";

const CommandPalette = lazy(() =>
  import("./components/CommandPalette").then((m) => ({ default: m.CommandPalette })),
);
const UpdateModal = lazy(() =>
  import("./components/UpdatePanel").then((m) => ({ default: m.UpdateModal })),
);
const UsagePage = lazy(() =>
  import("./pages/UsagePage").then((m) => ({ default: m.UsagePage })),
);
const SessionsPage = lazy(() =>
  import("./pages/SessionsPage").then((m) => ({ default: m.SessionsPage })),
);
const ExtensionsPage = lazy(() =>
  import("./pages/ExtensionsPage").then((m) => ({ default: m.ExtensionsPage })),
);
const SettingsPage = lazy(() =>
  import("./pages/SettingsPage").then((m) => ({ default: m.SettingsPage })),
);
const QuotaPage = lazy(() =>
  import("./pages/QuotaPage").then((m) => ({ default: m.QuotaPage })),
);

const CURRENCY_STORAGE = "dm_currency";

function readInitialCurrency(): Currency {
  try {
    const saved = localStorage.getItem(CURRENCY_STORAGE);
    if (saved === "USD" || saved === "CNY") return saved;
  } catch {
    /* ignore */
  }
  return "CNY";
}

export function App() {
  const { toggleLang, t } = useI18n();
  const initialStateRef = useRef<ReturnType<typeof parseRouteAndScope> | null>(null);
  if (!initialStateRef.current) {
    initialStateRef.current = parseRouteAndScope(
      window.location.pathname,
      window.location.search,
      defaultQueryScope(),
    );
  }
  const initial = initialStateRef.current;

  const [navState, setNavState] = useState<{ history: AppRoute[]; index: number }>({
    history: [initial.route],
    index: 0,
  });
  const route = navState.history[navState.index] ?? initial.route;
  const [layoutPref, setLayoutPref] = useState<LayoutPreference>(loadLayoutPreference);
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(loadSidebarCollapsed);
  const [isCompactWindow, setIsCompactWindow] = useState<boolean>(() =>
    typeof window !== "undefined" ? window.matchMedia("(max-width: 1180px)").matches : false,
  );
  const [compactSidebarOverride, setCompactSidebarOverride] = useState<boolean | null>(null);
  const shellMode = resolveShellMode(layoutPref);

  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const mq = window.matchMedia("(max-width: 1180px)");
    const onChange = (event: MediaQueryListEvent) => {
      setIsCompactWindow(event.matches);
      setCompactSidebarOverride(null);
    };
    setIsCompactWindow(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  const effectiveSidebarCollapsed = isCompactWindow
    ? (compactSidebarOverride ?? true)
    : sidebarCollapsed;

  useEffect(() => {
    document.documentElement.classList.toggle("shell-sidebar", shellMode === "sidebar");
    return () => {
      document.documentElement.classList.remove("shell-sidebar");
    };
  }, [shellMode]);
  const [queryScope, setQueryScope] = useState<SharedQueryScope>(initial.scope);
  const [currency, setCurrency] = useState<Currency>(readInitialCurrency);
  const { theme, cycleTheme } = useTheme();
  const { health, eventState, revision } = useLiveEvents();

  const [meta, setMeta] = useState<UsageMeta | null>(null);
  const [metaError, setMetaError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [pricingTick, setPricingTick] = useState(0);
  const [updateInfo, setUpdateInfo] = useState<VersionCheckInfo | null>(null);
  const [updateModalOpen, setUpdateModalOpen] = useState(false);
  const [outdatedRemoteCount, setOutdatedRemoteCount] = useState(0);
  const [bannerDismissed, setBannerDismissed] = useState(false);

  useEffect(() => {
    const onInfo = (ev: Event) => {
      const detail = (ev as CustomEvent<VersionCheckInfo>).detail;
      if (detail) {
        setUpdateInfo(detail);
        setBannerDismissed(false);
      }
    };
    window.addEventListener(UPDATE_INFO_EVENT, onInfo);
    const timer = window.setTimeout(() => {
      void checkUpdatesOnStartup().then((info) => {
        if (info?.hasUpdate) {
          setUpdateInfo(info);
          if (info.latestVersion && getDismissedUpdateVersion() === info.latestVersion) {
            setBannerDismissed(true);
          }
        }
      });
    }, 2500);
    return () => {
      window.removeEventListener(UPDATE_INFO_EVENT, onInfo);
      window.clearTimeout(timer);
    };
  }, []);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [linkCopied, setLinkCopied] = useState(false);
  const refreshSeq = useRef(0);
  const [metaNonce, setMetaNonce] = useState(0);

  const [usageExtras, setUsageExtras] = useState<UsageUrlExtras>(initial.extras);
  const [usageDrilldown, setUsageDrilldown] = useState<Partial<UsageFilterParams> | null>(null);
  const [usageJump, setUsageJump] = useState<{
    target: "logs" | "heatmap" | "workspaces";
    nonce: number;
  } | null>(null);

  const updateQueryScope = useCallback((patch: Partial<SharedQueryScope>) => {
    setQueryScope((prev) => {
      const next = { ...prev, ...patch };
      saveQueryScope(next);
      return next;
    });
  }, []);

  const [deviceRevision, setDeviceRevision] = useState(0);
  useEffect(() => {
    const syncVisibility = () => {
      document.documentElement.dataset.pageHidden = document.hidden ? "true" : "false";
    };
    syncVisibility();
    document.addEventListener("visibilitychange", syncVisibility);
    return () => document.removeEventListener("visibilitychange", syncVisibility);
  }, []);
  useEffect(() => {
    const invalidate = () => {
      clearDeviceCaches();
      setDeviceRevision((n) => n + 1);
    };
    const onSync = (event: Event) => {
      const detail = (event as CustomEvent).detail;
      if (detail?.type === "sync-updated" && detail.data?.deviceStateChanged) invalidate();
    };
    window.addEventListener("dm:device-state", invalidate);
    window.addEventListener("dm:sse", onSync);
    return () => {
      window.removeEventListener("dm:device-state", invalidate);
      window.removeEventListener("dm:sse", onSync);
    };
  }, []);

  const effectiveRevision = `${revision}#p${pricingTick}#d${deviceRevision}`;
  const deviceOptions = (meta?.devices ?? []).map(({ id, label }) => ({
    value: id,
    label: id === "local" ? t("device_local") : label,
  }));
  const hasPeers = deviceOptions.length > 1;
  const visibleDevices = queryScope.devices.filter((id) =>
    deviceOptions.some((option) => option.value === id),
  );
  useEffect(() => {
    if (meta?.devices && visibleDevices.length !== queryScope.devices.length) {
      updateQueryScope({ devices: visibleDevices });
    }
  }, [meta, queryScope.devices, updateQueryScope]);
  const device = (meta?.devices ? visibleDevices : queryScope.devices).join(",") || (hasPeers ? "all" : undefined);
  const devicePicker = hasPeers ? (
    <FilterDropdown
      allLabel={t("all_devices")}
      ariaLabel={t("filter_devices")}
      value={visibleDevices}
      onChange={(nextDevices) => updateQueryScope({ devices: nextDevices })}
      options={deviceOptions}
    />
  ) : null;

  useEffect(() => {
    const controller = new AbortController();
    fetchUsageMeta(controller.signal)
      .then((next) => {
        if (!controller.signal.aborted) {
          setMeta(next);
          setMetaError(null);
        }
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) {
          setMetaError(err instanceof Error ? err.message : "无法读取用量元数据");
        }
      });
    return () => controller.abort();
  }, [effectiveRevision, metaNonce]);

  useEffect(() => {
    setRefreshing(false);
    return () => {
      refreshSeq.current++;
    };
  }, [revision]);

  useEffect(() => {
    if (!refreshing) return;
    const timer = window.setTimeout(() => {
      setRefreshing(false);
      setMetaNonce((n) => n + 1);
    }, 2200);
    return () => window.clearTimeout(timer);
  }, [refreshing]);

  useEffect(() => {
    const controller = new AbortController();
    fetchSettings(controller.signal)
      .then((res) => {
        if (controller.signal.aborted) return;
        const serverCurrency = res.app?.currency;
        if (serverCurrency === "USD" || serverCurrency === "CNY") {
          setCurrency(serverCurrency);
          try {
            localStorage.setItem(CURRENCY_STORAGE, serverCurrency);
          } catch {
            /* ignore */
          }
        }
      })
      .catch(() => {});
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (meta?.readOnly) {
      setOutdatedRemoteCount(0);
      return;
    }
    const controller = new AbortController();
    fetchJson<{
      outdatedPeerCount?: number;
      peers?: Array<{ updateAvailable?: boolean }>;
    }>("/api/remote-node", {
      signal: controller.signal,
    })
      .then((res) => {
        if (controller.signal.aborted) return;
        const outdated =
          typeof res.outdatedPeerCount === "number"
            ? res.outdatedPeerCount
            : (res.peers ?? []).filter((p) => Boolean(p.updateAvailable)).length;
        setOutdatedRemoteCount(outdated);
      })
      .catch(() => {});
    return () => controller.abort();
  }, [effectiveRevision, meta?.readOnly]);

  const toggleCurrency = useCallback(() => {
    const next = currency === "CNY" ? "USD" : "CNY";
    setCurrency(next);
    try {
      localStorage.setItem(CURRENCY_STORAGE, next);
    } catch {
      /* ignore */
    }
    if (!meta?.readOnly) void saveAppSettings({ currency: next }).catch(() => {});
  }, [currency, meta?.readOnly]);

  const handleRefresh = useCallback(() => {
    if (refreshing || meta?.readOnly) return;
    const seq = ++refreshSeq.current;
    setRefreshing(true);
    toast(t("rescanning"), { id: "manual-rescan", durationMs: 2000 });
    triggerUsageRefresh().catch(() => {
      if (seq === refreshSeq.current) {
        setRefreshing(false);
        toast.error(t("status_error"), { id: "manual-rescan" });
      }
    });
  }, [refreshing, meta?.readOnly, t]);

  const navigateRoute = useCallback((next: AppRoute) => {
    setNavState((prev) => {
      const sliced = prev.history.slice(0, prev.index + 1);
      const last = sliced[sliced.length - 1];
      if (
        last &&
        last.tab === next.tab &&
        last.sessionDetail?.peerDevice === next.sessionDetail?.peerDevice &&
        last.sessionDetail?.tool === next.sessionDetail?.tool &&
        last.sessionDetail?.sessionScope === next.sessionDetail?.sessionScope &&
        last.sessionDetail?.sessionId === next.sessionDetail?.sessionId &&
        last.extensionsSection === next.extensionsSection &&
        last.settingsSection === next.settingsSection
      ) {
        return prev;
      }
      const appended = [...sliced, next].slice(-50);
      return { history: appended, index: appended.length - 1 };
    });
  }, []);

  const replaceCurrentRoute = useCallback((updater: AppRoute | ((prev: AppRoute) => AppRoute)) => {
    setNavState((prev) => {
      const current = prev.history[prev.index];
      if (!current) return prev;
      const next = typeof updater === "function" ? updater(current) : updater;
      const history = prev.history.slice();
      history[prev.index] = next;
      return { history, index: prev.index };
    });
  }, []);

  const canGoBack = navState.index > 0;
  const canGoForward = navState.index < navState.history.length - 1;

  const handleGoBack = useCallback(() => {
    setNavState((prev) => (prev.index > 0 ? { ...prev, index: prev.index - 1 } : prev));
  }, []);

  const handleGoForward = useCallback(() => {
    setNavState((prev) =>
      prev.index < prev.history.length - 1 ? { ...prev, index: prev.index + 1 } : prev,
    );
  }, []);

  const handleLayoutPrefChange = useCallback((next: LayoutPreference) => {
    setLayoutPref(next);
    saveLayoutPreference(next);
  }, []);

  const handleToggleSidebar = useCallback(() => {
    if (isCompactWindow) {
      setCompactSidebarOverride((prev) => !(prev ?? true));
      return;
    }
    setSidebarCollapsed((prev) => {
      const next = !prev;
      saveSidebarCollapsed(next);
      return next;
    });
  }, [isCompactWindow]);

  const handleInspectRequests = useCallback(
    (patch: Partial<UsageFilterParams>) => {
      setUsageDrilldown(patch);
      navigateRoute({ tab: "usage", sessionDetail: null });
    },
    [navigateRoute],
  );

  const handleJumpUsageSection = useCallback(
    (target: "logs" | "heatmap" | "workspaces") => {
      navigateRoute({ tab: "usage", sessionDetail: null });
      setUsageJump((prev) => ({ target, nonce: (prev?.nonce ?? 0) + 1 }));
    },
    [navigateRoute],
  );

  const handleTabChange = useCallback(
    (
      next: AppTab,
      extra?: {
        extensionsSection?: "mcp" | "skills";
        settingsSection?: SettingsSection;
      },
    ) => {
      navigateRoute({
        tab: next,
        sessionDetail: null,
        extensionsSection: extra?.extensionsSection,
        settingsSection: extra?.settingsSection,
      });
    },
    [navigateRoute],
  );

  // Global desktop & web keyboard shortcuts + Tauri tray navigation + WebView hygiene
  useEffect(() => {
    const TAB_SHORTCUTS: Record<
      string,
      { tab: AppTab; extra?: { extensionsSection?: "mcp" | "skills"; settingsSection?: "general" | "sync" } }
    > = {
      "1": { tab: "usage" },
      "2": { tab: "quota" },
      "3": { tab: "sessions" },
      "4": { tab: "extensions", extra: { extensionsSection: "mcp" } },
      "5": { tab: "settings" },
    };
    const isEditable = (el: EventTarget | null) => {
      if (!(el instanceof HTMLElement)) return false;
      const tag = el.tagName;
      return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el.isContentEditable;
    };
    const onKeyDown = (event: KeyboardEvent) => {
      const mod = event.ctrlKey || event.metaKey;
      const key = event.key.toLowerCase();
      if (event.isComposing || event.defaultPrevented) return;
      if (hasOpenModal() && !(paletteOpen && !updateModalOpen && mod && key === "k")) return;
      if (mod && key === "k") {
        event.preventDefault();
        setPaletteOpen((prev) => !prev);
        return;
      }
      if (mod && key === "b" && !isEditable(event.target)) {
        event.preventDefault();
        handleToggleSidebar();
        return;
      }
      if (mod && key === ",") {
        event.preventDefault();
        handleTabChange("settings");
        return;
      }
      if (mod && !event.shiftKey && !event.altKey && TAB_SHORTCUTS[key] && !isEditable(event.target)) {
        event.preventDefault();
        const shortcut = TAB_SHORTCUTS[key]!;
        handleTabChange(shortcut.tab, shortcut.extra);
        return;
      }
      if (event.altKey && event.key === "ArrowLeft") {
        event.preventDefault();
        handleGoBack();
        return;
      }
      if (event.altKey && event.key === "ArrowRight") {
        event.preventDefault();
        handleGoForward();
        return;
      }
      if (isDesktopRuntime() && ((mod && !event.shiftKey && key === "r") || event.key === "F5")) {
        event.preventDefault();
        handleRefresh();
      }
    };
    const onMouseUp = (event: MouseEvent) => {
      if (hasOpenModal()) return;
      if (event.button === 3) {
        event.preventDefault();
        handleGoBack();
      } else if (event.button === 4) {
        event.preventDefault();
        handleGoForward();
      }
    };
    const onTrayNavigate = (event: Event) => {
      if (hasOpenModal()) return;
      const detail = (event as CustomEvent<string>).detail;
      if (detail === "overview" || detail === "insights" || detail === "usage") {
        handleTabChange("usage");
      } else if (
        detail === "quota" ||
        detail === "sessions" ||
        detail === "extensions" ||
        detail === "settings"
      ) {
        handleTabChange(detail);
      }
    };
    const preventFileDrop = (event: DragEvent) => {
      if (event.dataTransfer?.types?.includes("Files")) {
        event.preventDefault();
      }
    };
    const onContextMenu = (event: MouseEvent) => {
      if (!isDesktopRuntime()) return;
      if (isEditable(event.target)) return;
      const sel = window.getSelection()?.toString();
      if (sel && sel.length > 0) return;
      event.preventDefault();
    };
    const onExternalAnchorClick = (event: MouseEvent) => {
      if (!isDesktopRuntime()) return;
      if (event.defaultPrevented || event.button !== 0) return;
      const target = event.target;
      if (!(target instanceof Element)) return;
      const anchor = target.closest("a[href]") as HTMLAnchorElement | null;
      if (!anchor) return;
      const href = anchor.getAttribute("href") ?? "";
      if (!/^https?:\/\//i.test(href)) return;
      try {
        const parsed = new URL(href);
        if (parsed.origin === window.location.origin) return;
        event.preventDefault();
        void desktopOpenExternal(parsed.toString());
      } catch {
        /* ignore malformed href */
      }
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("mouseup", onMouseUp);
    window.addEventListener("dm:navigate", onTrayNavigate);
    window.addEventListener("dragover", preventFileDrop);
    window.addEventListener("drop", preventFileDrop);
    window.addEventListener("contextmenu", onContextMenu);
    document.addEventListener("click", onExternalAnchorClick, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("mouseup", onMouseUp);
      window.removeEventListener("dm:navigate", onTrayNavigate);
      window.removeEventListener("dragover", preventFileDrop);
      window.removeEventListener("drop", preventFileDrop);
      window.removeEventListener("contextmenu", onContextMenu);
      document.removeEventListener("click", onExternalAnchorClick, true);
    };
  }, [handleGoBack, handleGoForward, handleRefresh, handleTabChange, handleToggleSidebar, paletteOpen, updateModalOpen]);

  // Keep native desktop window title synced with active module
  useEffect(() => {
    const labelMap: Record<AppTab, string> = {
      usage: t("nav_usage"),
      quota: t("nav_quota"),
      sessions: t("nav_sessions"),
      extensions: t("nav_extensions"),
      settings: t("nav_settings"),
    };
    desktopSetTitle(`TokenPulse — ${labelMap[route.tab]}`);
  }, [route.tab, t]);

  // Sync browser URL cleanly with non-secret route & query scope
  useEffect(() => {
    const nextUrl = serializeRouteUrl(
      route,
      queryScope,
      route.tab === "usage" ? usageExtras : undefined,
    );
    const currentUrl = `${window.location.pathname}${window.location.search}`;
    if (currentUrl !== nextUrl) {
      window.history.replaceState(null, "", nextUrl);
    }
  }, [route, queryScope, usageExtras]);

  // Listen for browser back/forward navigation
  useEffect(() => {
    const onPopState = () => {
      const parsed = parseRouteAndScope(
        window.location.pathname,
        window.location.search,
        queryScope,
      );
      replaceCurrentRoute(parsed.route);
      setQueryScope(parsed.scope);
      setUsageExtras(parsed.extras);
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [queryScope, replaceCurrentRoute]);

  const handleCopyFilterLink = useCallback(() => {
    const rel = serializeRouteUrl(route, queryScope, {
      ...(route.tab === "usage" ? usageExtras : {}),
      includeScope: true,
    });
    const fullUrl = `${window.location.origin}${rel}`;
    navigator.clipboard
      ?.writeText(fullUrl)
      .then(() => {
        setLinkCopied(true);
        toast.success(t("link_copied"), { id: "copy-filter-link", durationMs: 2200 });
        window.setTimeout(() => setLinkCopied(false), 1800);
      })
      .catch(() => {
        /* ignore */
      });
  }, [route, queryScope, usageExtras, t]);

  const fxRate = meta?.fxRate && meta.fxRate > 0 ? meta.fxRate : 6.67;
  const isFullHeightSession = route.tab === "sessions" && Boolean(route.sessionDetail);

  const pageBody = (
    <>
      <div aria-live="polite" className="sr-only">{linkCopied ? t("link_copied") : ""}</div>
      {health.status === "unavailable" ? (
        <div
          role="alert"
          className={
            isFullHeightSession
              ? "shrink-0 border-b border-border/45 bg-[hsl(var(--well))] px-4 py-2 text-xs text-destructive"
              : "tp-well mb-4 px-4 py-3 text-xs text-destructive"
          }
        >
          {t("service_unavailable_banner")}
        </div>
      ) : null}

      {metaError ? (
        <div
          role="alert"
          className={
            isFullHeightSession
              ? "num shrink-0 border-b border-border/45 bg-[hsl(var(--well))] px-4 py-2 text-xs text-warning"
              : "tp-well num mb-4 px-4 py-3 text-xs text-warning"
          }
        >
          {t("meta_error_prefix")}
          {metaError}
        </div>
      ) : null}

      <PageErrorBoundary key={route.tab === "settings" ? "settings" : deviceRevision} resetKey={`${route.tab}:${route.sessionDetail?.sessionId ?? ""}`}>
        <Suspense fallback={<DelayedFallback />}>
          {route.tab === "usage" ? (
            <UsagePage
              meta={meta}
              currency={currency}
              fxRate={fxRate}
              revision={effectiveRevision}
              device={device}
              devicePicker={devicePicker}
              queryScope={queryScope}
              onUpdateScope={updateQueryScope}
              onCopyFilterLink={handleCopyFilterLink}
              linkCopied={linkCopied}
              initialExtras={usageExtras}
              onUrlExtrasChange={setUsageExtras}
              initialDrilldown={usageDrilldown}
              onClearDrilldown={() => setUsageDrilldown(null)}
              jumpSection={usageJump}
              onUiSettingsChanged={() => setPricingTick((n) => n + 1)}
              onOpenQuota={() => handleTabChange("quota")}
            />
          ) : route.tab === "quota" ? (
            <QuotaPage readOnly={Boolean(meta?.readOnly)} />
          ) : route.tab === "sessions" ? (
            <SessionsPage
              meta={meta}
              currency={currency}
              fxRate={fxRate}
              revision={effectiveRevision}
              readOnly={Boolean(meta?.readOnly)}
              activeDetail={route.sessionDetail}
              onOpenDetail={(detail) =>
                navigateRoute({ tab: "sessions", sessionDetail: detail })
              }
              onCloseDetail={() => navigateRoute({ tab: "sessions", sessionDetail: null })}
              onInspectRequests={handleInspectRequests}
              onSessionsMutated={() => setPricingTick((n) => n + 1)}
            />
          ) : route.tab === "extensions" ? (
            <ExtensionsPage
              readOnly={Boolean(meta?.readOnly)}
              initialSection={route.extensionsSection ?? "mcp"}
              onSectionChange={(section) =>
                replaceCurrentRoute((prev) => ({ ...prev, extensionsSection: section }))
              }
            />
          ) : (
            <SettingsPage
              devices={meta?.devices ?? []}
              initialSection={route.settingsSection ?? "general"}
              onSectionChange={(section) =>
                replaceCurrentRoute((prev) => ({ ...prev, settingsSection: section }))
              }
              hideSideNav={shellMode === "sidebar" && !effectiveSidebarCollapsed}
              onOutdatedRemoteCountChange={setOutdatedRemoteCount}
              layoutPreference={layoutPref}
              onLayoutPreferenceChange={handleLayoutPrefChange}
              onPricingSaved={() => setPricingTick((n) => n + 1)}
            />
          )}
        </Suspense>
      </PageErrorBoundary>
    </>
  );

  const commandPalette = paletteOpen ? (
    <PageErrorBoundary resetKey="CommandPalette">
      <Suspense fallback={null}>
        <CommandPalette
          open={paletteOpen}
          onClose={() => setPaletteOpen(false)}
          meta={meta}
          onNavigate={handleTabChange}
          onJumpUsageSection={handleJumpUsageSection}
          onFilterTool={(toolId) => {
            updateQueryScope({ tools: [toolId] });
            if (route.tab !== "usage") {
              navigateRoute({ tab: "usage", sessionDetail: null });
            }
          }}
          onRefresh={handleRefresh}
          onCopyFilterLink={handleCopyFilterLink}
          onToggleCurrency={toggleCurrency}
          onCycleTheme={cycleTheme}
          onToggleLang={toggleLang}
        />
      </Suspense>
    </PageErrorBoundary>
  ) : null;

  const availableUpdateVersion =
    updateInfo?.ok && updateInfo.hasUpdate && updateInfo.latestVersion
      ? updateInfo.latestVersion
      : null;

  const updateModal = updateModalOpen ? (
    <PageErrorBoundary resetKey="UpdateModal">
      <Suspense fallback={null}>
        <UpdateModal
          open={updateModalOpen}
          info={updateInfo}
          onClose={() => setUpdateModalOpen(false)}
        />
      </Suspense>
    </PageErrorBoundary>
  ) : null;

  if (shellMode === "sidebar") {
    return (
      <>
        <DesktopShell
          activeTab={route.tab}
          activeSettingsSection={route.settingsSection ?? "general"}
          outdatedRemoteCount={outdatedRemoteCount}
          breadcrumbSub={
            route.tab === "settings"
              ? ({
                  general: "通用与外观",
                  prices: "模型定价",
                  tools: "工具与数据源",
                  sync: "多设备与远程",
                  integrations: "CC Switch 桥接",
                }[route.settingsSection ?? "general"] ?? null)
              : route.sessionDetail?.item?.title || route.sessionDetail?.sessionId || null
          }
          onTabChange={handleTabChange}
          canGoBack={canGoBack}
          canGoForward={canGoForward}
          onGoBack={handleGoBack}
          onGoForward={handleGoForward}
          sidebarCollapsed={effectiveSidebarCollapsed}
          onToggleSidebar={handleToggleSidebar}
          currency={currency}
          onToggleCurrency={toggleCurrency}
          theme={theme}
          onCycleTheme={cycleTheme}
          health={health}
          eventState={eventState}
          meta={meta}
          refreshing={refreshing}
          onRefresh={handleRefresh}
          onOpenCommandPalette={() => setPaletteOpen(true)}
          updateVersion={availableUpdateVersion}
          onOpenUpdate={() => setUpdateModalOpen(true)}
          fullHeight={isFullHeightSession}
        >
          {pageBody}
        </DesktopShell>
        {commandPalette}
        {updateModal}
        <ToastViewport />
        <GlobalTooltip />
      </>
    );
  }

  return (
    <div
      className={
        isFullHeightSession
          ? "flex h-dvh flex-col overflow-hidden bg-background text-foreground"
          : "flex min-h-screen flex-col bg-background text-foreground"
      }
    >
      <ShellHeader
        activeTab={route.tab}
        onTabChange={handleTabChange}
        currency={currency}
        onToggleCurrency={toggleCurrency}
        theme={theme}
        onCycleTheme={cycleTheme}
        health={health}
        eventState={eventState}
        meta={meta}
        refreshing={refreshing}
        onRefresh={handleRefresh}
        onOpenCommandPalette={() => setPaletteOpen(true)}
      />

      <main
        id="main-content"
        tabIndex={-1}
        className={
          isFullHeightSession
            ? "flex min-h-0 flex-1 flex-col overflow-hidden focus:outline-none"
            : "mx-auto w-full max-w-[1360px] flex-1 px-4 py-5 focus:outline-none sm:px-6"
        }
      >
        {availableUpdateVersion && !bannerDismissed ? (
          <div
            className={
              isFullHeightSession
                ? "flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/45 bg-[hsl(var(--well))] px-4 py-1.5 text-xs"
                : "tp-well mb-4 flex flex-wrap items-center justify-between gap-2 px-4 py-2 text-xs"
            }
          >
            <div className="flex flex-wrap items-center gap-2">
              <span className="rounded bg-primary px-1.5 py-0.5 font-mono text-[10px] font-semibold text-primary-foreground">
                NEW
              </span>
              <span className="num font-medium text-foreground">
                发现 TokenPulse 新版本 v{availableUpdateVersion}
              </span>
            </div>
            <div className="flex items-center gap-2">
              <Button
                variant="primary"
                size="md"
                onClick={() => setUpdateModalOpen(true)}
              >
                立即更新
              </Button>
              <Button
                variant="ghost"
                size="md"
                onClick={() => {
                  dismissUpdateVersion(availableUpdateVersion);
                  setBannerDismissed(true);
                }}
              >
                忽略此版本
              </Button>
            </div>
          </div>
        ) : null}
        {pageBody}
      </main>

      {commandPalette}
      {updateModal}
      <ToastViewport />
      <GlobalTooltip />
    </div>
  );
}
