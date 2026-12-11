import { useCallback, useEffect, useRef, useState } from "react";
import type { AppTab, Currency, UsageFilterParams, UsageMeta } from "./types";
import {
  fetchUsageMeta,
  triggerUsageRefresh,
  useLiveEvents,
  useTheme,
} from "./lib/api";
import { ShellHeader } from "./components/ShellHeader";
import { FilterDropdown } from "./components/FilterDropdown";
import { OverviewPage } from "./pages/OverviewPage";
import { InsightsPage } from "./pages/InsightsPage";
import { SessionsPage } from "./pages/SessionsPage";
import { ExtensionsPage } from "./pages/ExtensionsPage";
import { SettingsPage } from "./pages/SettingsPage";
import { QuotaPage } from "./pages/QuotaPage";
import type { SessionDetailTarget } from "./components/SessionDetailView";

const CURRENCY_STORAGE = "dm_currency";

interface ParsedLocation {
  tab: AppTab;
  sessionDetail: SessionDetailTarget | null;
}

function parseBrowserLocation(): ParsedLocation {
  const pathname = window.location.pathname || "/";
  const detailMatch = pathname.match(/^\/sessions\/([^/]+)\/([^/]+)$/);
  if (detailMatch) {
    const sp = new URLSearchParams(window.location.search);
    return {
      tab: "sessions",
      sessionDetail: {
        tool: decodeURIComponent(detailMatch[1]),
        sessionId: decodeURIComponent(detailMatch[2]),
        sessionScope: sp.get("scope") || undefined,
      },
    };
  }
  if (pathname === "/usage") return { tab: "insights", sessionDetail: null };
  if (pathname === "/quota") return { tab: "quota", sessionDetail: null };
  if (pathname === "/sessions") return { tab: "sessions", sessionDetail: null };
  if (
    pathname === "/extensions" ||
    pathname === "/mcp" ||
    pathname === "/skills" ||
    pathname === "/tools"
  ) {
    return { tab: "extensions", sessionDetail: null };
  }
  if (pathname === "/settings" || pathname === "/sync") {
    return { tab: "settings", sessionDetail: null };
  }
  return { tab: "overview", sessionDetail: null };
}

function tabToPath(tab: AppTab, detail: SessionDetailTarget | null): string {
  if (tab === "sessions" && detail) {
    const base = `/sessions/${encodeURIComponent(detail.tool)}/${encodeURIComponent(detail.sessionId)}`;
    return detail.sessionScope ? `${base}?scope=${encodeURIComponent(detail.sessionScope)}` : base;
  }
  switch (tab) {
    case "insights":
      return "/usage";
    case "quota":
      return "/quota";
    case "sessions":
      return "/sessions";
    case "extensions":
      return "/extensions";
    case "settings":
      return "/settings";
    default:
      return "/";
  }
}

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
  const initialLoc = parseBrowserLocation();
  const [activeTab, setActiveTab] = useState<AppTab>(initialLoc.tab);
  const [sessionDetail, setSessionDetail] = useState<SessionDetailTarget | null>(
    initialLoc.sessionDetail,
  );
  const [currency, setCurrency] = useState<Currency>(readInitialCurrency);
  const { theme, cycleTheme } = useTheme();
  const { health, eventState, revision } = useLiveEvents();

  const [meta, setMeta] = useState<UsageMeta | null>(null);
  const [metaError, setMetaError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [pricingTick, setPricingTick] = useState(0);
  const [devices, setDevices] = useState<string[]>([]);
  const refreshTimerRef = useRef<number | null>(null);

  const [insightsDay, setInsightsDay] = useState<string | null>(null);
  const [insightsDrilldown, setInsightsDrilldown] = useState<Partial<UsageFilterParams> | null>(
    null,
  );

  const effectiveRevision = `${revision}#p${pricingTick}`;
  const deviceOptions = (meta?.devices ?? []).map(({ id, label }) => ({
    value: id,
    label: id === "local" ? "本机" : label,
  }));
  const hasPeers = deviceOptions.length > 1;
  const visibleDevices = devices.filter((id) => deviceOptions.some((option) => option.value === id));
  const device = hasPeers ? visibleDevices.join(",") || "all" : undefined;
  const devicePicker = hasPeers ? (
    <FilterDropdown
      allLabel="全部设备"
      ariaLabel="筛选设备"
      triggerClassName="w-[168px]"
      value={visibleDevices}
      onChange={setDevices}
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
  }, [effectiveRevision]);

  useEffect(() => {
    if (refreshing) {
      setRefreshing(false);
      if (refreshTimerRef.current != null) {
        window.clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = null;
      }
    }
  }, [revision]);

  useEffect(() => {
    return () => {
      if (refreshTimerRef.current != null) {
        window.clearTimeout(refreshTimerRef.current);
      }
    };
  }, []);

  const toggleCurrency = useCallback(() => {
    setCurrency((prev) => {
      const next: Currency = prev === "CNY" ? "USD" : "CNY";
      try {
        localStorage.setItem(CURRENCY_STORAGE, next);
      } catch {
        /* ignore */
      }
      return next;
    });
  }, []);

  const handleRefresh = useCallback(() => {
    if (refreshing || meta?.readOnly) return;
    setRefreshing(true);
    triggerUsageRefresh()
      .then(() => {
        refreshTimerRef.current = window.setTimeout(() => {
          setRefreshing(false);
          refreshTimerRef.current = null;
          fetchUsageMeta()
            .then(setMeta)
            .catch(() => {
              /* ignore */
            });
        }, 2200);
      })
      .catch(() => {
        setRefreshing(false);
      });
  }, [refreshing, meta?.readOnly]);

  const handleInspectRequests = useCallback((patch: Partial<UsageFilterParams>) => {
    setInsightsDrilldown(patch);
    setActiveTab("insights");
  }, []);

  const handleOpenInsightsDay = useCallback((date: string) => {
    setInsightsDay(date);
    setActiveTab("insights");
  }, []);

  useEffect(() => {
    const nextUrl = tabToPath(activeTab, sessionDetail);
    const currentUrl = `${window.location.pathname}${window.location.search}`;
    if (currentUrl !== nextUrl) {
      window.history.replaceState(null, "", nextUrl);
    }
  }, [activeTab, sessionDetail]);

  useEffect(() => {
    const onPopState = () => {
      const parsed = parseBrowserLocation();
      setActiveTab(parsed.tab);
      setSessionDetail(parsed.sessionDetail);
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  const handleTabChange = useCallback((next: AppTab) => {
    setActiveTab(next);
    if (next !== "sessions") {
      setSessionDetail(null);
    }
  }, []);

  const fxRate = meta?.fxRate && meta.fxRate > 0 ? meta.fxRate : 6.67;

  return (
    <div className="flex min-h-screen flex-col bg-background text-foreground">
      <ShellHeader
        activeTab={activeTab}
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
      />

      <main className="mx-auto w-full max-w-[1360px] flex-1 px-4 py-5 sm:px-6">
        {health.status === "unavailable" ? (
          <div className="mb-4 rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-xs text-destructive">
            本地用量服务不可用，请确认 DoraMonitor 后台进程正常运行。
          </div>
        ) : null}

        {metaError ? (
          <div className="mb-4 rounded-lg border border-warning/40 bg-warning/10 px-4 py-3 text-xs text-warning">
            元数据加载提示：{metaError}
          </div>
        ) : null}

        {activeTab === "overview" ? (
          <OverviewPage
            meta={meta}
            currency={currency}
            fxRate={fxRate}
            revision={effectiveRevision}
            device={device}
            devicePicker={devicePicker}
            onInspectRequests={handleInspectRequests}
            onOpenInsightsDay={handleOpenInsightsDay}
          />
        ) : activeTab === "insights" ? (
          <InsightsPage
            meta={meta}
            currency={currency}
            fxRate={fxRate}
            revision={effectiveRevision}
            device={device}
            devicePicker={devicePicker}
            initialDay={insightsDay}
            initialDrilldown={insightsDrilldown}
            onClearInitialDay={() => setInsightsDay(null)}
            onClearDrilldown={() => setInsightsDrilldown(null)}
            onUiSettingsChanged={() => setPricingTick((t) => t + 1)}
            onOpenQuota={() => setActiveTab("quota")}
          />
        ) : activeTab === "quota" ? (
          <QuotaPage currency={currency} fxRate={fxRate} readOnly={Boolean(meta?.readOnly)} />
        ) : activeTab === "sessions" ? (
          <SessionsPage
            meta={meta}
            currency={currency}
            fxRate={fxRate}
            revision={effectiveRevision}
            readOnly={Boolean(meta?.readOnly)}
            activeDetail={sessionDetail}
            onOpenDetail={(detail) => setSessionDetail(detail)}
            onCloseDetail={() => setSessionDetail(null)}
            onInspectRequests={handleInspectRequests}
            onSessionsMutated={() => setPricingTick((t) => t + 1)}
          />
        ) : activeTab === "extensions" ? (
          <ExtensionsPage />
        ) : (
          <SettingsPage
            devices={meta?.devices ?? []}
            onPricingSaved={() => setPricingTick((t) => t + 1)}
          />
        )}
      </main>
    </div>
  );
}
