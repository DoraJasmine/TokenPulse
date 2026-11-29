import React, { useEffect, useMemo, useRef, useState } from "react";
import { QuotaToolCards } from "@/components/QuotaCard";
import { ProviderMark } from "@/components/usage/ProviderMark";
import { QuotaWindowBar } from "@/components/quota/QuotaWindowBar";
import { Card, CardContent } from "@/components/ui/card";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { fetchQuota, fetchTools } from "@/lib/backend";
import { setCachedQuota } from "@/lib/quota-cache";
import { fill } from "@/i18n";
import { cn } from "@/lib/utils";
import { QUOTA_TOOLS, formatCny, reasonText, sortWindows } from "@/lib/quota-shared";
import { loadQuotaLiteOverview } from "@/lib/quota-lite-overview";
import { loadFilterPrefs, subscribeFilterPrefs } from "@/lib/filter-prefs";
import { isToolHidden, visibilityDeviceId } from "@/lib/tool-visibility";

const TAB_OVERVIEW = "overview";

function preferredEstimate(capacity, window) {
  if (!capacity?.targets) return null;
  const windowTargets = capacity.targets.filter((target) => target.window === window);
  return (
    windowTargets.find((target) => target.cacheHitRate === 0.95 && Number.isFinite(target.fullWindowCostCny)) ||
    windowTargets.find((target) => Number.isFinite(target.fullWindowCostCny)) ||
    null
  );
}

async function loadOverviewLite(t) {
  return loadQuotaLiteOverview({ t, accountLimit: 2, useCache: true });
}

async function enrichOverviewEstimates(rows) {
  return Promise.all(
    rows.map(async (row) => {
      const quotas = await Promise.all(
        (row.quotas || []).map(async (entry) => {
          if (!entry?.quota?.available) return entry;
          try {
            const full = await fetchQuota(false, row.tool, null, entry.accountKey, { lite: false });
            setCachedQuota(row.tool, entry.accountKey, false, full);
            return { ...entry, quota: { ...full, capacity: full.capacity || null } };
          } catch {
            return entry;
          }
        })
      );
      return { ...row, quotas };
    })
  );
}

export default function QuotaDetailsPage({ t, locale, onSettingsChanged, hiddenTools = [] }) {
  const [tab, setTab] = useState(TAB_OVERVIEW);
  const [overview, setOverview] = useState(null);
  const [toolsMeta, setToolsMeta] = useState(null);
  const [error, setError] = useState(null);
  const [filterPrefs, setFilterPrefs] = useState(() => loadFilterPrefs());
  const seq = useRef(0);
  const visibilityDevice = useMemo(
    () => visibilityDeviceId(filterPrefs.devices),
    [filterPrefs.devices]
  );

  useEffect(() => subscribeFilterPrefs(setFilterPrefs), []);

  useEffect(() => {
    fetchTools().then(setToolsMeta).catch(() => {});
  }, []);

  useEffect(() => {
    const s = ++seq.current;
    setError(null);
    loadOverviewLite(t)
      .then(async (rows) => {
        if (seq.current !== s) return;
        setOverview(rows);
        const enriched = await enrichOverviewEstimates(rows);
        if (seq.current !== s) return;
        setOverview(enriched);
      })
      .catch((e) => {
        if (seq.current === s) setError(e?.message || String(e));
      });
    return () => {
      seq.current += 1;
    };
  }, [t]);

  const visibleTools = QUOTA_TOOLS.filter((item) => !isToolHidden(hiddenTools, visibilityDevice, item.tool));
  useEffect(() => {
    if (tab !== TAB_OVERVIEW && !visibleTools.some((item) => item.tool === tab)) {
      setTab(TAB_OVERVIEW);
    }
  }, [tab, visibleTools]);
  const isOverview = tab === TAB_OVERVIEW;

  return (
    <div className="space-y-5">
      <header className="space-y-1">
        <h2 className="text-xl font-semibold tracking-tight text-foreground">{t("quotaDetailsTitle")}</h2>
        <p className="max-w-2xl text-sm leading-relaxed text-muted-foreground">{t("quotaDetailsSubtitle")}</p>
        <p className="max-w-2xl text-xs leading-relaxed text-muted-foreground/90">{t("quotaAccountScopeNote")}</p>
      </header>

      <Tabs value={tab} onValueChange={setTab}>
        <TabsList aria-label={t("quotaToolSwitcher")} className="h-auto flex-wrap gap-0.5">
          <TabsTrigger value={TAB_OVERVIEW} className="px-3">
            {t("quotaOverviewTab")}
          </TabsTrigger>
          {visibleTools.map((item) => (
            <TabsTrigger key={item.tool} value={item.tool} className="gap-1.5 px-3">
              <ProviderMark tool={item.tool} size={14} />
              {t(item.titleKey)}
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>

      {isOverview ? (
        <Card className="border-border/80 shadow-none">
          <CardContent className="p-0 sm:p-1">
            {error ? <div className="px-4 py-3 text-sm text-destructive">{error}</div> : null}
            {!overview ? (
              <div className="m-4 h-24 animate-pulse rounded-md bg-secondary/40" aria-busy="true" />
            ) : (
              <ul className="divide-y divide-border/60">
                {overview
                  .filter((row) => !isToolHidden(hiddenTools, visibilityDevice, row.tool))
                  .map((row) => {
                    const color = (toolsMeta?.tools || []).find((x) => x.id === row.tool)?.color || "#94a3b8";
                    const usable = (row.quotas || []).filter((q) => q.quota);
                    return (
                      <li key={row.tool}>
                        <button
                          type="button"
                          onClick={() => setTab(row.tool)}
                          className="flex w-full items-start gap-3 px-4 py-3.5 text-left transition-colors hover:bg-secondary/40"
                        >
                          <span className="flex w-[7.5rem] shrink-0 items-center gap-2 pt-0.5 sm:w-40">
                            <ProviderMark tool={row.tool} size={18} color={color} />
                            <span className="truncate text-sm font-medium tracking-tight">{row.title}</span>
                          </span>
                          <div className="min-w-0 flex-1 space-y-2">
                            {!usable.length ? (
                              <div className="text-xs text-muted-foreground">{t("quotaNoUsage")}</div>
                            ) : (
                              usable.map(({ accountKey, label, quota }) => {
                                const display = sortWindows(quota?.windows || []).slice(0, 4);
                                const unavailable = reasonText(quota, t);
                                const sessionEst = preferredEstimate(quota?.capacity, "session");
                                const weeklyEst = preferredEstimate(quota?.capacity, "weekly");
                                return (
                                  <div key={accountKey || "default"} className="space-y-1.5">
                                    {usable.length > 1 && label ? (
                                      <div className="text-[11px] text-muted-foreground">{label}</div>
                                    ) : null}
                                    {quota && !quota.available ? (
                                      <div className="text-xs text-muted-foreground">
                                        {fill(t("quotaUnavailable"), { reason: unavailable })}
                                      </div>
                                    ) : (
                                      <div className="flex flex-wrap items-center justify-end gap-x-5 gap-y-2">
                                        {display.map((w, index) => (
                                          <QuotaWindowBar
                                            key={w.bucketId || w.kind || w.label || index}
                                            window={w}
                                            t={t}
                                            variant="compact"
                                            color={color}
                                            index={index}
                                          />
                                        ))}
                                        {!(row.tool === "kimi-code" && accountKey && accountKey !== "kimi:default") ? (
                                          <span className="inline-flex flex-wrap items-baseline gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
                                            <span>{t("capacityTitle")}</span>
                                            <span className="num tabular-nums text-foreground">
                                              {t("quota5h")}{" "}
                                              <strong className="font-semibold">
                                                {sessionEst ? formatCny(sessionEst.fullWindowCostCny, locale) : quota.capacity === undefined ? "…" : "—"}
                                              </strong>
                                            </span>
                                            <span className="num tabular-nums text-foreground">
                                              {t("quotaWeekly")}{" "}
                                              <strong className="font-semibold">
                                                {weeklyEst ? formatCny(weeklyEst.fullWindowCostCny, locale) : quota.capacity === undefined ? "…" : "—"}
                                              </strong>
                                            </span>
                                          </span>
                                        ) : null}
                                      </div>
                                    )}
                                  </div>
                                );
                              })
                            )}
                          </div>
                          <span className={cn("shrink-0 pt-0.5 text-[11px] text-muted-foreground")}>{t("quotaOpenDetail")}</span>
                        </button>
                      </li>
                    );
                  })}
              </ul>
            )}
          </CardContent>
        </Card>
      ) : (
        <QuotaToolCards
          key={tab}
          t={t}
          locale={locale}
          tool={tab}
          onSettingsChanged={onSettingsChanged}
          detail
          peerDevices={(toolsMeta?.devices || []).filter((d) => d.peer).map((d) => d.id || d.label)}
        />
      )}
    </div>
  );
}
