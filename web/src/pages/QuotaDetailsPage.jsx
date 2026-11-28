import React, { useEffect, useRef, useState } from "react";
import { QuotaToolCards } from "@/components/QuotaCard";
import { ProviderMark } from "@/components/usage/ProviderMark";
import { Card, CardContent } from "@/components/ui/card";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { fetchQuota, fetchQuotaAccounts, fetchTools } from "@/lib/backend";
import { getCachedQuota, setCachedAccounts, setCachedQuota } from "@/lib/quota-cache";
import { fill } from "@/i18n";
import { cn } from "@/lib/utils";

const QUOTA_TOOLS = [
  { tool: "kimi-code", titleKey: "quotaTitle" },
  { tool: "codex", titleKey: "codexQuotaTitle" },
  { tool: "antigravity", titleKey: "antigravityQuotaTitle" },
];

const TAB_OVERVIEW = "overview";

const REASON_KEY = {
  token_expired: "quotaTokenExpired",
  no_credentials: "quotaTokenExpired",
  hub_not_running: "antigravityQuotaHubDown",
  hub_not_found: "antigravityQuotaHubDown",
  service_unavailable: "antigravityQuotaHubDown",
};

function windowLabel(w, t) {
  if (w?.label) return w.label;
  return w?.kind === "session" ? t("quota5h") : t("quotaWeekly");
}

function sortWindows(windows) {
  const rank = (w) => (w?.kind === "session" ? 0 : w?.kind === "weekly" ? 1 : 2);
  return [...(windows || [])].sort((a, b) => rank(a) - rank(b) || String(a?.label || "").localeCompare(String(b?.label || "")));
}

function formatCny(value, locale) {
  if (!Number.isFinite(value)) return "—";
  const formatted = value.toLocaleString(locale === "zh" ? "zh-CN" : "en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return locale === "zh" ? `¥${formatted}` : `CNY ${formatted}`;
}

function preferredEstimate(capacity, window) {
  if (!capacity?.targets) return null;
  const windowTargets = capacity.targets.filter((target) => target.window === window);
  return windowTargets.find((target) => target.cacheHitRate === 0.95 && Number.isFinite(target.fullWindowCostCny))
    || windowTargets.find((target) => Number.isFinite(target.fullWindowCostCny))
    || null;
}

async function loadOverviewLite(t) {
  return Promise.all(
    QUOTA_TOOLS.map(async ({ tool, titleKey }) => {
      let accounts = [];
      try {
        accounts = (await fetchQuotaAccounts(tool)).accounts || [];
      } catch {
        accounts = [];
      }
      setCachedAccounts(tool, accounts);
      if (!accounts.length) accounts = [{ accountKey: null, label: null }];
      const quotas = await Promise.all(
        accounts.slice(0, 2).map(async (a) => {
          try {
            const cached = getCachedQuota(tool, a.accountKey, true);
            let quota = cached;
            if (!quota) {
              quota = await fetchQuota(false, tool, null, a.accountKey, { lite: true });
              setCachedQuota(tool, a.accountKey, true, quota);
            } else {
              fetchQuota(false, tool, null, a.accountKey, { lite: true })
                .then((fresh) => setCachedQuota(tool, a.accountKey, true, fresh))
                .catch(() => {});
            }
            return { accountKey: a.accountKey, label: a.label || null, quota };
          } catch {
            return { accountKey: a.accountKey, label: a.label || null, quota: null };
          }
        })
      );
      return { tool, titleKey, title: t(titleKey), quotas };
    })
  );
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

export default function QuotaDetailsPage({ t, locale, onSettingsChanged }) {
  // 默认总览；不恢复上次工具 tab，避免进页就卡在慢路径详情。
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

  const selectTab = (next) => setTab(next);
  const isOverview = tab === TAB_OVERVIEW;

  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-lg font-semibold tracking-tight">{t("quotaDetailsTitle")}</h2>
        <p className="mt-1 text-sm text-muted-foreground">{t("quotaDetailsSubtitle")}</p>
      </div>

      <Tabs value={tab} onValueChange={selectTab}>
        <TabsList aria-label={t("quotaToolSwitcher")} className="h-auto flex-wrap">
          <TabsTrigger value={TAB_OVERVIEW} className="px-3">{t("quotaOverviewTab")}</TabsTrigger>
          {QUOTA_TOOLS.map((item) => (
            <TabsTrigger key={item.tool} value={item.tool} className="gap-1.5 px-3">
              <ProviderMark tool={item.tool} size={14} />
              {t(item.titleKey)}
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>

      {isOverview ? (
        <Card>
          <CardContent className="p-3 sm:p-4">
            {error ? <div className="text-sm text-destructive">{error}</div> : null}
            {!overview ? (
              <div className="h-20 animate-pulse rounded-lg bg-secondary/30" aria-busy="true" />
            ) : (
              <div className="divide-y divide-border/50">
                {overview.map((row) => {
                  const color = (toolsMeta?.tools || []).find((x) => x.id === row.tool)?.color || "#94a3b8";
                  const usable = row.quotas.filter((q) => q.quota);
                  return (
                    <button
                      key={row.tool}
                      type="button"
                      onClick={() => selectTab(row.tool)}
                      className="flex w-full items-center gap-3 px-1 py-2.5 text-left transition-colors hover:bg-secondary/35 first:pt-1 last:pb-1"
                    >
                      <span className="flex w-[7.5rem] shrink-0 items-center gap-2 sm:w-36">
                        <ProviderMark tool={row.tool} size={16} color={color} />
                        <span className="t-strong truncate text-sm">{row.title}</span>
                      </span>

                      <div className="min-w-0 flex-1">
                        {!usable.length ? (
                          <div className="text-xs text-muted-foreground">{t("quotaNoUsage")}</div>
                        ) : (
                          usable.map(({ accountKey, label, quota }) => {
                            const display = sortWindows(quota?.windows || []).slice(0, 4);
                            const reasonKey = REASON_KEY[quota?.reason];
                            const reasonText = reasonKey
                              ? t(reasonKey)
                              : (quota?.reason || "").startsWith("http_")
                                ? `HTTP ${quota.reason.slice(5)}`
                                : quota?.reason || "—";
                            const sessionEst = preferredEstimate(quota?.capacity, "session");
                            const weeklyEst = preferredEstimate(quota?.capacity, "weekly");
                            return (
                              <div key={accountKey || "default"} className="space-y-1">
                                {usable.length > 1 && label ? <div className="t-caption">{label}</div> : null}
                                {quota && !quota.available ? (
                                  <div className="text-xs text-muted-foreground">{fill(t("quotaUnavailable"), { reason: reasonText })}</div>
                                ) : (
                                  <div className="flex flex-wrap items-center justify-end gap-x-4 gap-y-1">
                                    {display.map((w) => {
                                      const remaining = Math.max(0, Math.min(100, 100 - Math.round(w.usedPercent)));
                                      return (
                                        <span key={w.bucketId || w.kind || w.label} className="inline-flex items-center gap-1.5 text-xs">
                                          <span className="text-muted-foreground whitespace-nowrap">{windowLabel(w, t)}</span>
                                          <span className="num font-medium tabular-nums">{remaining}%</span>
                                          <span className="inline-block h-1.5 w-12 overflow-hidden rounded-full bg-muted sm:w-14" aria-hidden>
                                            <span className="block h-full rounded-full" style={{ width: `${remaining}%`, background: color }} />
                                          </span>
                                        </span>
                                      );
                                    })}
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
                                  </div>
                                )}
                              </div>
                            );
                          })
                        )}
                      </div>

                      <span className={cn("t-caption shrink-0 whitespace-nowrap")}>{t("quotaOpenDetail")}</span>
                    </button>
                  );
                })}
              </div>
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
