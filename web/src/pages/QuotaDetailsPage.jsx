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
import {
  deviceTabsFromToolsMeta,
  flattenLiveOverview,
  flattenPeerQuotas,
  groupQuotaEntriesByTool,
  mergeQuotaEntriesByAccount,
} from "@/lib/quota-device";
import { isToolHidden } from "@/lib/tool-visibility";

const TAB_OVERVIEW = "overview";

function preferredEstimate(capacity, window) {
  if (!capacity?.targets) return null;
  const windowTargets = capacity.targets.filter((target) => target.window === window);
  return windowTargets.find((target) => target.cacheHitRate === 0.95 && Number.isFinite(target.fullWindowCostCny))
    || windowTargets.find((target) => Number.isFinite(target.fullWindowCostCny))
    || null;
}

async function loadOverviewLite(t) {
  return loadQuotaLiteOverview({ t, accountLimit: 2, useCache: true });
}

/** Enrich overview rows with capacity estimates (slow path). */
async function enrichOverviewEstimates(rows) {
  return Promise.all(
    rows.map(async (row) => {
      const quotas = await Promise.all(
        (row.quotas || []).map(async (entry) => {
          if (!entry?.quota?.available) return entry;
          try {
            const full = await fetchQuota(false, row.tool, null, entry.accountKey, { lite: false });
            setCachedQuota(row.tool, entry.accountKey, false, full);
            return { ...entry, quota: { ...entry.quota, capacity: full.capacity || null } };
          } catch {
            return entry;
          }
        })
      );
      return { ...row, quotas };
    })
  );
}

function OverviewList({ rows, toolsMeta, t, locale, onOpenTool, showSource }) {
  return (
    <div className="divide-y divide-border/50">
      {rows.map((row) => {
        const color = (toolsMeta?.tools || []).find((x) => x.id === row.tool)?.color || "#94a3b8";
        const usable = (row.quotas || []).filter((q) => q.quota);
        const title = row.title || (row.titleKey ? t(row.titleKey) : row.tool);
        return (
          <button
            key={row.tool}
            type="button"
            onClick={() => onOpenTool?.(row.tool)}
            disabled={!onOpenTool}
            className={cn(
              "flex w-full items-center gap-3 px-1 py-2.5 text-left transition-colors first:pt-1 last:pb-1",
              onOpenTool && "hover:bg-secondary/35"
            )}
          >
            <span className="flex w-[7.5rem] shrink-0 items-center gap-2 sm:w-36">
              <ProviderMark tool={row.tool} size={16} color={color} />
              <span className="t-strong truncate text-sm">{title}</span>
            </span>

            <div className="min-w-0 flex-1">
              {!usable.length ? (
                <div className="text-xs text-muted-foreground">{t("quotaNoUsage")}</div>
              ) : (
                usable.map(({ accountKey, label, quota, sourceDevice }) => {
                  const display = sortWindows(quota?.windows || []).slice(0, 4);
                  const unavailable = reasonText(quota, t);
                  const sessionEst = preferredEstimate(quota?.capacity, "session");
                  const weeklyEst = preferredEstimate(quota?.capacity, "weekly");
                  return (
                    <div key={`${accountKey || "default"}:${sourceDevice || ""}`} className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        {(usable.length > 1 || showSource) && label ? <div className="t-caption">{label}</div> : null}
                        {showSource && sourceDevice && sourceDevice !== "local" ? (
                          <span className="t-caption text-muted-foreground">· {sourceDevice}</span>
                        ) : null}
                      </div>
                      {quota && !quota.available ? (
                        <div className="text-xs text-muted-foreground">{fill(t("quotaUnavailable"), { reason: unavailable })}</div>
                      ) : (
                        <div className="flex flex-wrap items-center justify-end gap-x-4 gap-y-1">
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
                          {sessionEst || weeklyEst || quota?.capacity ? (
                            <span className="inline-flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs">
                              <span className="text-muted-foreground">{t("capacityTitle")}</span>
                              <span className="num tabular-nums">
                                {t("quota5h")}{" "}
                                <strong className="text-foreground">
                                  {sessionEst ? formatCny(sessionEst.fullWindowCostCny, locale) : "…"}
                                </strong>
                              </span>
                              <span className="num tabular-nums">
                                {t("quotaWeekly")}{" "}
                                <strong className="text-foreground">
                                  {weeklyEst ? formatCny(weeklyEst.fullWindowCostCny, locale) : "…"}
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

            {onOpenTool ? (
              <span className={cn("t-caption shrink-0 whitespace-nowrap")}>{t("quotaOpenDetail")}</span>
            ) : null}
          </button>
        );
      })}
      {!rows.length ? (
        <div className="px-1 py-3 text-sm text-muted-foreground">{t("quotaNoUsage")}</div>
      ) : null}
    </div>
  );
}

export default function QuotaDetailsPage({ t, locale, onSettingsChanged, hiddenTools = [] }) {
  const [device, setDevice] = useState("local");
  const [tab, setTab] = useState(TAB_OVERVIEW);
  const [overview, setOverview] = useState(null);
  const [toolsMeta, setToolsMeta] = useState(null);
  const [error, setError] = useState(null);
  const seq = useRef(0);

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
  }, [t]);

  const deviceTabs = useMemo(() => deviceTabsFromToolsMeta(toolsMeta, t), [toolsMeta, t]);

  const overviewRows = useMemo(() => {
    const live = flattenLiveOverview(overview || []);
    if (device === "local") {
      return groupQuotaEntriesByTool(
        live.filter((e) => !isToolHidden(hiddenTools, "local", e.tool)),
        QUOTA_TOOLS
      ).map((row) => ({
        ...row,
        title: row.title || (row.titleKey ? undefined : row.tool),
      }));
    }
    if (device === "merged") {
      const peerEntries = (toolsMeta?.peers || []).flatMap(flattenPeerQuotas);
      const merged = mergeQuotaEntriesByAccount([...live, ...peerEntries]).filter(
        (e) => !isToolHidden(hiddenTools, e.sourceDevice === "local" ? "local" : e.sourceDevice || "local", e.tool)
      );
      return groupQuotaEntriesByTool(merged, QUOTA_TOOLS);
    }
    const peer = (toolsMeta?.peers || []).find((p) => p.device === device);
    return groupQuotaEntriesByTool(
      flattenPeerQuotas(peer).filter((e) => !isToolHidden(hiddenTools, device, e.tool)),
      QUOTA_TOOLS
    );
  }, [device, overview, toolsMeta, hiddenTools]);

  // Peer / merged: overview only (snapshots). Local: tool detail tabs keep live cards.
  const isLocal = device === "local";
  const isOverview = !isLocal || tab === TAB_OVERVIEW;

  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-lg font-semibold tracking-tight">{t("quotaDetailsTitle")}</h2>
        <p className="mt-1 text-sm text-muted-foreground">{t("quotaDetailsSubtitle")}</p>
      </div>

      {deviceTabs.length > 1 ? (
        <Tabs
          value={device}
          onValueChange={(next) => {
            setDevice(next);
            setTab(TAB_OVERVIEW);
          }}
        >
          <TabsList aria-label={t("device")} className="h-auto flex-wrap">
            {deviceTabs.map((d) => (
              <TabsTrigger key={d.id} value={d.id} className="px-3">
                {d.id === "local" ? t("deviceLocal") : d.id === "merged" ? t("deviceMerged") : d.label}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
      ) : null}

      {isLocal ? (
        <Tabs value={tab} onValueChange={setTab}>
          <TabsList aria-label={t("quotaToolSwitcher")} className="h-auto flex-wrap">
            <TabsTrigger value={TAB_OVERVIEW} className="px-3">{t("quotaOverviewTab")}</TabsTrigger>
            {QUOTA_TOOLS.filter((item) => !isToolHidden(hiddenTools, "local", item.tool)).map((item) => (
              <TabsTrigger key={item.tool} value={item.tool} className="gap-1.5 px-3">
                <ProviderMark tool={item.tool} size={14} />
                {t(item.titleKey)}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
      ) : null}

      {isOverview ? (
        <Card>
          <CardContent className="p-3 sm:p-4">
            {error ? <div className="text-sm text-destructive">{error}</div> : null}
            {!overview && isLocal ? (
              <div className="h-20 animate-pulse rounded-lg bg-secondary/30" aria-busy="true" />
            ) : (
              <OverviewList
                rows={overviewRows.map((row) => ({
                  ...row,
                  title: row.title || (row.titleKey ? t(row.titleKey) : row.tool),
                }))}
                toolsMeta={toolsMeta}
                t={t}
                locale={locale}
                showSource={device === "merged"}
                onOpenTool={isLocal ? (tool) => setTab(tool) : undefined}
              />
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
        />
      )}
    </div>
  );
}
