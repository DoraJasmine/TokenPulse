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
  const [activeTab, setActiveTab] = useState<AppTab>(() =>
    window.location.pathname === "/quota" ? "quota" : "overview",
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
    const path = activeTab === "quota" ? "/quota" : "/";
    if (window.location.pathname !== path) window.history.replaceState(null, "", path);
  }, [activeTab]);

  const fxRate = meta?.fxRate && meta.fxRate > 0 ? meta.fxRate : 6.67;

  return (
    <div className="flex min-h-screen flex-col bg-background text-foreground">
      <ShellHeader
        activeTab={activeTab}
        onTabChange={setActiveTab}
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
            onInspectRequests={handleInspectRequests}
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
