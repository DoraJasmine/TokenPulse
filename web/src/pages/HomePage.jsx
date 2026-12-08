import React, { useEffect, useMemo, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { ProviderAreaChart } from "@/components/usage/ProviderAreaChart";
import { ShareBar } from "@/components/usage/ShareBar";
import { ProviderMark } from "@/components/usage/ProviderMark";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { ErrorBar } from "@/components/ui/error-bar";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { fetchTools, fetchUsageQuery } from "@/lib/backend";
import { facetKey, useFacetUsage } from "@/lib/use-facet-usage";
import { CountUp } from "@/components/motion/CountUp";
import { fmtInt, fmtMoney, fmtPct, fmtTokensCompact } from "@/format";
import { TOKEN_TYPE_COLORS, toolColor as paletteToolColor } from "@/lib/palette";
import { fill } from "@/i18n";
import { cn } from "@/lib/utils";
import { RANGE_PRESETS, presetRangeOr } from "@/lib/time-range";
import { loadFilterPrefs, patchFilterPrefs, subscribeFilterPrefs } from "@/lib/filter-prefs";
import { FilterCombobox } from "@/components/FilterCombobox";
import { QuotaWindowBar } from "@/components/quota/QuotaWindowBar";
import { reasonText, sortWindows, QUOTA_TOOLS } from "@/lib/quota-shared";
import { loadQuotaLiteOverview } from "@/lib/quota-lite-overview";
import {
  flattenLiveOverview,
  groupQuotaEntriesByTool,
} from "@/lib/quota-device";
import {
  buildUsageQueryParams,
  filterVisibleSeries,
  filterVisibleToolRows,
  filterVisibleTools,
  isToolHidden,
  pruneHiddenToolSelection,
} from "@/lib/tool-visibility";
import { showCacheAssumed, showRequestsUnknown } from "@/lib/cursor-notes";
import { AssumedBadge } from "@/components/AssumedBadge";
import { FirstRunCard } from "@/components/FirstRunCard";

/**
 * T3Code 风格的用量统计首页(学习 pingdotgg/t3code UsagePage 布局):
 * 顶部筛选条(设备/工具/范围/指标) → 大数字 + 会话数 + 工具排行 →
 * 叠加面积图 → 总计行 → 按类型分段条 → 明细表(模型/天切换)。
 * 指标「额度」只显示各工具的剩余额度窗口(完整管理功能留在「额度」页)。
 */

const RANGES = RANGE_PRESETS;
const METRICS = [
  { value: "cost", labelKey: "homeMetricCost" },
  { value: "tokens", labelKey: "homeMetricTokens" },
  { value: "limits", labelKey: "homeMetricLimits" },
];

function prefsFromShared(shared) {
  return {
    metric: shared.homeMetric || "tokens",
    range: presetRangeOr(shared.range || "7d", "7d"), // 首页不支持自定义区间
    devices: shared.devices || [],
    tools: shared.tools || [],
  };
}

export function HomePage({
  t,
  locale,
  moneyCfg,
  quotaRefreshSignal,
  hiddenQuotaCards = [],
  hiddenTools = [],
  active = true,
}) {
  const [prefs, setPrefs] = useState(() => prefsFromShared(loadFilterPrefs()));

  useEffect(() => subscribeFilterPrefs((shared) => setPrefs(prefsFromShared(shared))), []);

  const setPref = (patch) => {
    const mapped = {};
    if (patch.metric != null) mapped.homeMetric = patch.metric;
    if (patch.range != null) mapped.range = patch.range;
    if (patch.devices != null) mapped.devices = patch.devices;
    if (patch.tools != null) mapped.tools = patch.tools;
    const shared = patchFilterPrefs(mapped);
    setPrefs(prefsFromShared(shared));
  };

  const toolsQuery = useQuery({
    queryKey: ["tools"],
    queryFn: ({ signal }) => fetchTools({ signal }),
    enabled: active,
  });
  const toolsMeta = toolsQuery.data
    ? {
        tools: toolsQuery.data.tools || [],
        devices: toolsQuery.data.devices || [],
        peers: toolsQuery.data.peers || [],
      }
    : null;

  const isLimits = prefs.metric === "limits";
  const resolution = prefs.range === "24h" || prefs.range === "today" ? "hour" : "day";

  const registryToolIds = useMemo(
    () => (toolsMeta?.tools || []).map((x) => x.id).filter(Boolean),
    [toolsMeta]
  );
  const { params: usageParams, tool: toolParam, visibilityDevice, multiDevice } = useMemo(
    () =>
      buildUsageQueryParams({
        range: prefs.range,
        tools: prefs.tools,
        devices: prefs.devices,
        hiddenTools,
        registryToolIds,
        workspaceOverride: "all",
        modelOverride: "all",
      }),
    [prefs.range, prefs.tools, prefs.devices, hiddenTools, registryToolIds]
  );
  // Tool menu usage ignores the tool selection itself (all tools keep their numbers).
  const toolFacetParams = useMemo(
    () =>
      buildUsageQueryParams({
        range: prefs.range,
        tools: [],
        devices: prefs.devices,
        hiddenTools,
        registryToolIds,
        workspaceOverride: "all",
        modelOverride: "all",
      }).params,
    [prefs.range, prefs.devices, hiddenTools, registryToolIds]
  );
  const usageResult = useQuery({
    queryKey: ["usage", "query", usageParams],
    queryFn: ({ signal }) => fetchUsageQuery(usageParams, { signal }),
    enabled: active && !isLimits,
    placeholderData: keepPreviousData,
  });
  const data = usageResult.data ?? null;
  const dataKey = usageResult.isPlaceholderData ? null : facetKey(usageParams);
  const loading = !isLimits && usageResult.isLoading;
  const fetchError = usageResult.error ? usageResult.error.message || t("usageFetchFailed") : null;
  const filtersNarrowed =
    (prefs.tools?.length || 0) > 0 || (prefs.devices?.length || 0) > 0 || prefs.range !== "all";
  const emptyProps = {
    message: t("homeEmpty"),
    hint: filtersNarrowed ? t("emptyFilteredHint") : t("emptyNoDataHint"),
    action: filtersNarrowed ? (
      <Button variant="outline" size="sm" onClick={() => setPref({ tools: [], devices: [], range: "all" })}>
        {t("clearFilters")}
      </Button>
    ) : null,
  };
  const toolFacet = useFacetUsage({
    enabled: active && !isLimits,
    params: toolFacetParams,
    fallback: data,
    fallbackKey: dataKey,
  });
  const visibleToolMeta = useMemo(
    () =>
      multiDevice
        ? toolsMeta?.tools || []
        : filterVisibleTools(toolsMeta?.tools || [], hiddenTools, visibilityDevice),
    [toolsMeta, hiddenTools, visibilityDevice, multiDevice]
  );
  // Drop persisted selections that were later hidden (single-device only).
  useEffect(() => {
    if (multiDevice) return;
    const next = pruneHiddenToolSelection(prefs.tools, hiddenTools, visibilityDevice);
    if (next.length !== (prefs.tools || []).length) setPref({ tools: next });
  }, [hiddenTools, visibilityDevice, prefs.tools, multiDevice]);

  const money = useMemo(
    () => ({
      currency: moneyCfg?.currency || "CNY",
      symbol: moneyCfg?.symbol || moneyCfg?.currencySymbol || (moneyCfg?.currency === "USD" ? "$" : "¥"),
    }),
    [moneyCfg]
  );
  const fmtMoneyCfg = (v) => fmtMoney(v, money);

  const tools = useMemo(
    () => filterVisibleToolRows(data?.tools || [], hiddenTools, { deviceId: visibilityDevice, multiDevice }),
    [data, hiddenTools, visibilityDevice, multiDevice]
  );
  const totals = useMemo(() => {
    if (!tools.length) return data?.totals || null;
    // Prefer API totals when the request already excluded hidden tools.
    if (toolParam !== "all" || !hiddenTools?.length) return data?.totals || null;
    const sum = {
      totalTokens: 0,
      inputOther: 0,
      inputCacheRead: 0,
      inputCacheCreation: 0,
      output: 0,
      cost: 0,
    };
    for (const row of tools) {
      sum.totalTokens += row.totalTokens || 0;
      sum.inputOther += row.inputOther || 0;
      sum.inputCacheRead += row.inputCacheRead || 0;
      sum.inputCacheCreation += row.inputCacheCreation || 0;
      sum.output += row.output || 0;
      sum.cost += row.cost || 0;
    }
    const input = sum.inputOther + sum.inputCacheRead + sum.inputCacheCreation;
    return {
      ...sum,
      cacheHitRate: input > 0 ? sum.inputCacheRead / input : 0,
    };
  }, [tools, data, toolParam, hiddenTools]);
  const sessionTotal = useMemo(() => {
    const byTool = data?.sessions?.byTool || {};
    if (!hiddenTools?.length || multiDevice) return data?.sessions?.total || 0;
    return Object.entries(byTool).reduce((n, [tool, count]) => (
      isToolHidden(hiddenTools, visibilityDevice, tool) ? n : n + (count || 0)
    ), 0);
  }, [data, hiddenTools, visibilityDevice, multiDevice]);
  const sessionsByTool = data?.sessions?.byTool || {};

  const providerMeta = useMemo(() => {
    const map = new Map();
    for (const s of toolsMeta?.tools || []) map.set(s.id, s);
    return map;
  }, [toolsMeta]);

  const rankedProviders = useMemo(() => {
    const rows = tools.filter((row) => row.totalTokens > 0 || row.cost > 0);
    const key = prefs.metric === "cost" ? "cost" : "totalTokens";
    return rows.toSorted((a, b) => (b[key] || 0) - (a[key] || 0));
  }, [tools, prefs.metric]);

  const tokenTotal = totals?.totalTokens || 0;

  // 图表数据:天粒度用 dailyByTool,24h 用 hourlyByTool;费用指标取 valuesCost
  const chart = useMemo(() => {
    if (!data) return { labels: [], series: [] };
    const metricKey = prefs.metric === "cost" ? "valuesCost" : "values";
    if (resolution === "hour") {
      const hbt = data.hourlyByTool;
      if (!hbt?.labels?.length) return { labels: [], series: [] };
      const series = filterVisibleSeries(hbt.series || [], hiddenTools, visibilityDevice, multiDevice).map((s) => ({
        key: s.key,
        label: providerMeta.get(s.key)?.label || s.label || s.key,
        color: providerMeta.get(s.key)?.color || s.color || "#94a3b8",
        values: s[metricKey] || s.values || [],
      }));
      return { labels: hbt.labels, series };
    }
    const dbt = data.dailyByTool;
    if (!dbt?.dates?.length) return { labels: [], series: [] };
    const labels = dbt.dates.map((d) => d.slice(5)); // MM-DD
    const series = filterVisibleSeries(dbt.series || [], hiddenTools, visibilityDevice, multiDevice).map((s) => ({
      key: s.key,
      label: providerMeta.get(s.key)?.label || s.label || s.key,
      color: providerMeta.get(s.key)?.color || s.color || "#94a3b8",
      values: s[metricKey] || s.values || [],
    }));
    return { labels, series };
  }, [data, prefs.metric, resolution, providerMeta, hiddenTools, visibilityDevice, multiDevice]);

  const tokenTypeSegments = useMemo(() => {
    if (!totals) return [];
    return [
      { label: t("homeTokenTypeInput"), value: totals.inputOther || 0, color: TOKEN_TYPE_COLORS.input },
      { label: t("homeTokenTypeCacheRead"), value: totals.inputCacheRead || 0, color: TOKEN_TYPE_COLORS.cacheRead },
      { label: t("homeTokenTypeCacheWrite"), value: totals.inputCacheCreation || 0, color: TOKEN_TYPE_COLORS.cacheWrite },
      { label: t("homeTokenTypeOutput"), value: totals.output || 0, color: TOKEN_TYPE_COLORS.output },
    ];
  }, [totals, t]);

  // 明细:模型 / 天 两种视图
  const [detailMode, setDetailMode] = useState("model");
  const modelRows = useMemo(() => {
    const rows = filterVisibleToolRows(data?.models || [], hiddenTools, { deviceId: visibilityDevice, multiDevice })
      .filter((m) => m.totalTokens > 0);
    const key = prefs.metric === "cost" ? "cost" : "totalTokens";
    return rows.toSorted((a, b) => (b[key] || 0) - (a[key] || 0));
  }, [data, prefs.metric, hiddenTools, visibilityDevice, multiDevice]);
  const modelPeak = modelRows.length
    ? Math.max(...modelRows.map((m) => (prefs.metric === "cost" ? m.cost || 0 : m.totalTokens || 0)))
    : 0;
  const dayRows = useMemo(() => {
    const rows = (data?.daily || []).slice();
    rows.sort((a, b) => (a.date < b.date ? 1 : -1)); // 最新在前
    return rows;
  }, [data]);

  const heroValue = prefs.metric === "cost" ? totals?.cost || 0 : totals?.totalTokens || 0;
  const heroFormat = prefs.metric === "cost" ? fmtMoneyCfg : fmtTokensCompact;

  return (
    <div className="space-y-5">
      <FirstRunCard t={t} />
      {/* 顶部筛选条 */}
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="mr-1 text-sm font-semibold tracking-tight">{t("navHome")}</h2>
        <FilterCombobox
          allLabel={t("homeDeviceAll")}
          ariaLabel={t("homeDevice")}
          triggerClassName="w-[190px]"
          value={prefs.devices}
          onChange={(devices) => setPref({ devices })}
          options={(toolsMeta?.devices || []).map((d) => ({
            value: d.id,
            label: d.label + (d.peer ? ` ·${t("homePeer")}` : ""),
          }))}
        />
        <FilterCombobox
          allLabel={t("homeProviderAll")}
          ariaLabel={t("homeProvider")}
          triggerClassName="w-[200px]"
          value={prefs.tools}
          onChange={(tools) => setPref({ tools })}
          options={visibleToolMeta.map((x) => {
            const row = (toolFacet?.tools || []).find((r) => r.tool === x.id || r.id === x.id);
            return {
              value: x.id,
              label: x.label,
              icon: <ProviderMark tool={x.id} label={x.label} color={x.color} size={14} />,
              tokens: row?.totalTokens,
            };
          })}
        />
        <div className="ml-auto flex flex-wrap items-center gap-2">
          {!isLimits && (
            <Tabs value={prefs.range} onValueChange={(v) => setPref({ range: v })}>
              <TabsList className="h-8">
                {RANGES.map((r) => (
                  <TabsTrigger key={r.value} value={r.value} className="px-2.5 text-xs">
                    {t(r.labelKey)}
                  </TabsTrigger>
                ))}
              </TabsList>
            </Tabs>
          )}
          <Tabs value={prefs.metric} onValueChange={(v) => setPref({ metric: v })}>
            <TabsList className="h-8">
              {METRICS.map((m) => (
                <TabsTrigger key={m.value} value={m.value} className="px-2.5 text-xs">
                  {t(m.labelKey)}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
        </div>
      </div>

      {prefs.tools?.length === 1 &&
      prefs.tools[0] === "cursor" &&
      showCacheAssumed(rankedProviders.find((p) => p.tool === "cursor") || rankedProviders[0], "cursor") ? (
        <div className="rounded-lg border border-border/60 bg-secondary/40 px-3 py-2 text-xs text-muted-foreground">
          {t("toolCursorNote")}
        </div>
      ) : null}

      {fetchError && !isLimits ? (
        <ErrorBar message={fetchError} onRetry={() => usageResult.refetch()} retryLabel={t("retry")} />
      ) : null}
      {isLimits ? (
        <LimitsSection
          t={t}
          toolsMeta={toolsMeta}
          quotaRefreshSignal={quotaRefreshSignal}
          hiddenQuotaCards={hiddenQuotaCards}
          hiddenTools={hiddenTools}
          visibilityDevice={visibilityDevice}
          active={active}
        />
      ) : loading ? (
        <HomeSkeleton />
      ) : (
        <div className="space-y-5">
          {/* 排行 + 面积图：窄屏上下堆叠，宽屏左右；图随容器伸缩 */}
          <div className="flex flex-col gap-5 lg:grid lg:grid-cols-[minmax(220px,32%)_minmax(0,1fr)] lg:items-start lg:gap-6">
            <div className="min-w-0 space-y-4">
              <div>
                <div className="num text-4xl font-bold tracking-tight text-foreground">
                  <CountUp value={heroValue} format={heroFormat} />
                </div>
                <div className="mt-1 t-body text-muted-foreground">
                  {fill(t("homeSessions"), { n: fmtInt(sessionTotal, locale) })}
                </div>
              </div>
              <div className="space-y-1">
                {rankedProviders.map((p) => {
                  const meta = providerMeta.get(p.tool);
                  const value =
                    prefs.metric === "cost" ? fmtMoneyCfg(p.cost || 0) : fmtTokensCompact(p.totalTokens || 0);
                  const share = tokenTotal > 0 ? (p.totalTokens || 0) / tokenTotal : 0;
                  const sessions = sessionsByTool[p.tool] || 0;
                  const hitRate = typeof p.cacheHitRate === "number" ? p.cacheHitRate : null;
                  return (
                    <div
                      key={p.tool}
                      className="-mx-2 rounded-lg px-2 py-1.5 transition-colors hover:bg-secondary/50"
                    >
                      <div className="flex items-center justify-between gap-3">
                        <div className="min-w-0 space-y-0.5">
                          <div className="flex items-center gap-2">
                            <ProviderMark
                              tool={p.tool}
                              label={meta?.label || p.label}
                              color={meta?.color || p.color}
                              size={16}
                              title={meta?.label || p.tool}
                            />
                            <span className="t-strong truncate">{meta?.label || p.label || p.tool}</span>
                            <span className="t-caption whitespace-nowrap">
                              {fill(t("homeProviderSessions"), { n: fmtInt(sessions, locale) })}
                            </span>
                          </div>
                          <div className="t-caption pl-[24px]">
                            {fill(t("homeProviderShare"), { pct: fmtPct(share) })} · {fmtMoneyCfg(p.cost || 0)}
                            {hitRate != null ? (
                              <>
                                {" · "}
                                <span className="text-muted-foreground/80">{t("homeColCacheHit")}</span>{" "}
                                {fmtPct(hitRate)}
                                {showCacheAssumed(p, p.tool) ? (
                                  <AssumedBadge label={t("homeCursorCacheAssumed")} hint={t("cursorCacheAssumedHint")} />
                                ) : null}
                              </>
                            ) : null}
                          </div>
                        </div>
                        <span className="num t-strong whitespace-nowrap">{value}</span>
                      </div>
                      <div className="mt-1.5 h-1 w-full overflow-hidden rounded-full bg-secondary/60" aria-hidden>
                        <div
                          className="h-full rounded-full"
                          style={{
                            width: `${Math.max(share * 100, 1.5)}%`,
                            background: paletteToolColor(p.tool),
                          }}
                        />
                      </div>
                    </div>
                  );
                })}
                {!loading && !rankedProviders.length ? <EmptyState {...emptyProps} /> : null}
              </div>
            </div>

            {/* 弱化卡片：仅轻微底色，避免与页面割裂 */}
            <div className="min-w-0 w-full overflow-hidden rounded-lg border border-border/40 bg-muted/25 lg:mt-12">
              <div className="px-4 pt-4 pb-3">
                <div className="mb-2 t-label">{resolution === "hour"
                  ? prefs.metric === "cost" ? t("homeHourlyCostTitle") : t("homeHourlyTokensTitle")
                  : prefs.metric === "cost" ? t("homeDailyCostTitle") : t("homeDailyTokensTitle")}</div>
                <ProviderAreaChart
                  labels={chart.labels}
                  series={chart.series}
                  metric={prefs.metric === "cost" ? "cost" : "tokens"}
                  resolution={resolution}
                  t={t}
                  loading={loading}
                  moneyCfg={money}
                />
              </div>
            </div>
          </div>

          {/* 总计行 */}
          {totals ? (
            <div className="grid grid-cols-2 gap-x-6 gap-y-4 sm:grid-cols-3 lg:grid-cols-5">
              <Metric label={t("homeTotalTokens")} value={fmtTokensCompact(totals.totalTokens || 0)} />
              <Metric label={t("homeCachedInput")} value={fmtTokensCompact(totals.inputCacheRead || 0)} />
              <Metric label={t("homeUncachedInput")} value={fmtTokensCompact(totals.inputOther || 0)} />
              <Metric label={t("homeOutput")} value={fmtTokensCompact(totals.output || 0)} />
              <Metric label={t("homeCacheSaved")} value={fmtPct(totals.cacheHitRate || 0)} />
            </div>
          ) : null}

          {/* 按类型统计的 token */}
          {totals ? (
            <ShareBar
              label={t("homeTokensByType")}
              segments={tokenTypeSegments}
              format={fmtTokensCompact}
            />
          ) : null}

          {/* 明细 */}
          <Card>
            <CardContent className="pt-4">
              <div className="mb-2 flex items-center justify-between gap-3">
                <span className="t-label">{t("homeDetails")}</span>
                <Tabs value={detailMode} onValueChange={setDetailMode}>
                  <TabsList className="h-7">
                    <TabsTrigger value="model" className="px-2.5 text-xs">{t("homeDetailModel")}</TabsTrigger>
                    <TabsTrigger value="day" className="px-2.5 text-xs">{t("homeDetailDay")}</TabsTrigger>
                  </TabsList>
                </Tabs>
              </div>

              {detailMode === "model" ? (
                <div className="-mx-1 overflow-x-auto px-1">
                <Table className="w-full min-w-[400px] table-fixed md:min-w-[520px]">
                  <TableHeader>
                    <TableRow>
                      <TableHead className="w-9">#</TableHead>
                      <TableHead className="w-[34%]">{t("homeDetailModel")}</TableHead>
                      <TableHead className="hidden w-[12%] text-center md:table-cell">{t("homeDetailViaTool")}</TableHead>
                      <TableHead className="w-[16%] text-right">{t("homeColCost")}</TableHead>
                      <TableHead className="w-[12%] text-right">{t("homeColShare")}</TableHead>
                      <TableHead className="w-[14%] text-right">{t("homeColCacheHit")}</TableHead>
                      <TableHead className="w-[14%] text-right">{t("homeColTokens")}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {modelRows.map((m, i) => {
                      const metricValue = prefs.metric === "cost" ? m.cost || 0 : m.totalTokens || 0;
                      const totalValue = prefs.metric === "cost"
                        ? modelRows.reduce((a, r) => a + (r.cost || 0), 0)
                        : tokenTotal;
                      const share = totalValue > 0 ? metricValue / totalValue : 0;
                      const viaTools = (m.tools && m.tools.length ? m.tools : m.tool ? [m.tool] : []);
                      const primaryTool = viaTools[0] || m.tool;
                      const toolLabel = providerMeta.get(primaryTool)?.label || primaryTool;
                      const toolColor = paletteToolColor(primaryTool);
                      const cacheAssumed = showCacheAssumed(m);
                      return (
                        <TableRow key={m.modelResolved || m.model}>
                          <TableCell className="t-caption">{i + 1}</TableCell>
                          <TableCell>
                            <div className="flex min-w-0 items-center gap-2">
                              <ProviderMark
                                tool={primaryTool}
                                label={toolLabel}
                                color={toolColor}
                                size={14}
                                title={toolLabel}
                              />
                              <span className="t-body truncate">{m.modelDisplay || m.model}</span>
                            </div>
                            <div className="mt-1 h-0.5 w-full overflow-hidden rounded-full bg-secondary/50">
                              <div
                                className="h-full rounded-full"
                                style={{
                                  width: `${modelPeak > 0 ? Math.max(2, (metricValue / modelPeak) * 100) : 0}%`,
                                  background: toolColor,
                                }}
                              />
                            </div>
                          </TableCell>
                          <TableCell className="hidden text-center md:table-cell">
                            <span className="inline-flex flex-wrap items-center justify-center gap-1">
                              {viaTools.map((tid) => {
                                const meta = providerMeta.get(tid);
                                return (
                                  <ProviderMark
                                    key={tid}
                                    tool={tid}
                                    label={meta?.label || tid}
                                    color={meta?.color}
                                    size={16}
                                    title={meta?.label || tid}
                                  />
                                );
                              })}
                            </span>
                          </TableCell>
                          <TableCell className="num text-right tabular-nums">{fmtMoneyCfg(m.cost || 0)}</TableCell>
                          <TableCell className="num text-right tabular-nums">{fmtPct(share)}</TableCell>
                          <TableCell className="num text-right tabular-nums">
                            {fmtPct(m.cacheHitRate || 0)}
                            {cacheAssumed ? (
                              <AssumedBadge label={t("homeCursorCacheAssumed")} hint={t("cursorCacheAssumedHint")} />
                            ) : null}
                          </TableCell>
                          <TableCell className="num text-right tabular-nums">{fmtTokensCompact(m.totalTokens || 0)}</TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
                </div>
              ) : (
                <Table className="w-full table-fixed">
                  <TableHeader>
                    <TableRow>
                      <TableHead className="w-[28%]">{t("homeDetailDay")}</TableHead>
                      <TableHead className="w-[18%] text-right">{t("homeColRequests")}</TableHead>
                      <TableHead className="w-[18%] text-right">{t("homeColTokens")}</TableHead>
                      <TableHead className="w-[18%] text-right">{t("homeColCost")}</TableHead>
                      <TableHead className="w-[18%] text-right">{t("homeColCacheHit")}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {dayRows.map((d) => {
                      const cursorTool = prefs.tools?.length === 1 && prefs.tools[0] === "cursor";
                      const rowRef = cursorTool ? { ...d, tool: "cursor" } : d;
                      return (
                        <TableRow key={d.date}>
                          <TableCell className="t-body">{d.date}</TableCell>
                          <TableCell
                            className="num text-right tabular-nums"
                            title={showRequestsUnknown(rowRef, cursorTool ? "cursor" : undefined) ? t("cursorNoRequestsHint") : undefined}
                          >
                            {fmtInt(d.requests || 0, locale)}
                            {showRequestsUnknown(rowRef, cursorTool ? "cursor" : undefined) ? (
                              <span className="ml-1 t-micro ">
                                {t("cursorNoRequestsNote")}
                              </span>
                            ) : null}
                          </TableCell>
                          <TableCell className="num text-right tabular-nums">{fmtTokensCompact(d.totalTokens || 0)}</TableCell>
                          <TableCell className="num text-right tabular-nums">{fmtMoneyCfg(d.cost || 0)}</TableCell>
                          <TableCell className="num text-right tabular-nums">
                            {fmtPct(d.cacheHitRate || 0)}
                            {showCacheAssumed(rowRef, cursorTool ? "cursor" : undefined) ? (
                              <AssumedBadge label={t("homeCursorCacheAssumed")} hint={t("cursorCacheAssumedHint")} />
                            ) : null}
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              )}
              {!loading && !modelRows.length && detailMode === "model" ? (
                <EmptyState {...emptyProps} className="border-0 bg-transparent" />
              ) : null}
              {!loading && !dayRows.length && detailMode === "day" ? (
                <EmptyState {...emptyProps} className="border-0 bg-transparent" />
              ) : null}
            </CardContent>
          </Card>
        </div>
      )}
    </div>
  );
}

function Metric({ label, value }) {
  return (
    <div className="space-y-0.5">
      <div className="t-caption">{label}</div>
      <div className="num text-xl font-semibold tracking-tight">{value}</div>
    </div>
  );
}

function HomeSkeleton() {
  return (
    <div className="space-y-5" aria-busy="true">
      <span role="status" className="sr-only">
        Loading
      </span>
      <div className="flex flex-col gap-5 lg:grid lg:grid-cols-[minmax(220px,32%)_minmax(0,1fr)] lg:items-start lg:gap-6">
        <div className="min-w-0 space-y-4">
          <div className="space-y-2">
            <div className="skeleton h-10 w-40" />
            <div className="skeleton h-4 w-28" />
          </div>
          <div className="space-y-3">
            {[0, 1, 2, 3, 4].map((i) => (
              <div key={i} className="space-y-1.5">
                <div className="flex items-center justify-between gap-3">
                  <div className="skeleton h-4 w-36" />
                  <div className="skeleton h-4 w-16" />
                </div>
                <div className="skeleton h-1 w-full rounded-full" />
              </div>
            ))}
          </div>
        </div>
        <div className="skeleton h-[320px] w-full rounded-lg" />
      </div>
      <div className="grid grid-cols-2 gap-x-6 gap-y-4 sm:grid-cols-3 lg:grid-cols-5">
        {[0, 1, 2, 3, 4].map((i) => (
          <div key={i} className="space-y-1.5">
            <div className="skeleton h-3 w-20" />
            <div className="skeleton h-6 w-24" />
          </div>
        ))}
      </div>
      <div className="skeleton h-64 w-full rounded-lg" />
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* 限制 tab:只显示各工具的剩余额度窗口(复用 /api/quota 数据,           */
/* 不带账号切换 / API Key / 测算等管理功能,完整功能留在「额度」页)。   */
/* ------------------------------------------------------------------ */

function LimitsSection({ t, toolsMeta, quotaRefreshSignal, hiddenQuotaCards = [], hiddenTools = [], visibilityDevice = "local", active = true }) {
  const [, setTick] = useState(0);
  const limitsQuery = useQuery({
    queryKey: ["limits", quotaRefreshSignal],
    queryFn: () => loadQuotaLiteOverview({ t, accountLimit: 4, includeHint: true }),
    enabled: active,
    placeholderData: keepPreviousData,
    staleTime: 60_000,
  });
  const liveRows = limitsQuery.data ?? null;
  const error = limitsQuery.error ? limitsQuery.error.message || String(limitsQuery.error) : null;

  useEffect(() => {
    if (!active) return undefined;
    const id = setInterval(() => setTick((v) => v + 1), 60_000);
    return () => clearInterval(id);
  }, [active]);

  const hidden = new Set(hiddenQuotaCards || []);

  const displayRows = useMemo(() => {
    const live = flattenLiveOverview(liveRows || []).filter(
      (e) => !isToolHidden(hiddenTools, visibilityDevice, e.tool)
    );
    return groupQuotaEntriesByTool(live, QUOTA_TOOLS);
  }, [liveRows, hiddenTools, visibilityDevice]);

  return (
    <div className="space-y-5">
      <p className="t-body">{t("homeLimitsHint")}</p>
      {error ? <ErrorBar message={error} onRetry={() => limitsQuery.refetch()} retryLabel={t("retry")} /> : null}
      {!liveRows ? (
        <Card aria-busy="true" className="shadow-none">
          <CardContent className="p-5">
            <div className="skeleton h-32" />
          </CardContent>
        </Card>
      ) : (
        <Card className="shadow-none">
          <CardContent className="p-5">
            {displayRows.map(({ tool, titleKey, hintKey, quotas }, idx) => {
              const usable = quotas.filter((q) => {
                if (!q.quota) return false;
                const cardId = `${tool}:${q.accountKey || "default"}`;
                return !hidden.has(cardId);
              });
              if (!usable.length && quotas.some((q) => q.quota)) return null;
              const color = (toolsMeta?.tools || []).find((x) => x.id === tool)?.color || "#94a3b8";
              return (
                <div
                  key={tool}
                  className={cn("space-y-3", idx > 0 && "mt-5 border-t border-border/60 pt-5")}
                >
                  <div className="flex items-center justify-between gap-3">
                    <span className="flex items-center gap-2">
                      <ProviderMark tool={tool} size={16} />
                      <span className="t-strong">{titleKey ? t(titleKey) : tool}</span>
                    </span>
                    {hintKey ? <span className="t-caption">{t(hintKey)}</span> : null}
                  </div>
                  {!usable.length ? (
                    <div className="py-1 text-sm text-muted-foreground">{t("quotaNoUsage")}</div>
                  ) : (
                    usable.map(({ accountKey, label, quota }) => {
                      const windows = quota?.windows || [];
                      return (
                        <div key={accountKey || "default"} className="space-y-1.5">
                          {usable.length > 1 && label ? (
                            <div className="t-caption">{label}</div>
                          ) : null}
                          {quota && !quota.available ? (
                            <div className="py-1 text-sm text-muted-foreground">
                              {fill(t("quotaUnavailable"), { reason: reasonText(quota, t) })}
                            </div>
                          ) : windows.length ? (
                            <div className="grid grid-cols-[10rem_minmax(0,1fr)_auto] gap-x-4 gap-y-1.5">
                              {sortWindows(windows).map((w, index) => (
                                <QuotaWindowBar key={`${tool}-${index}`} window={w} t={t} variant="home" color={color} index={index} />
                              ))}
                            </div>
                          ) : null}
                        </div>
                      );
                    })
                  )}
                </div>
              );
            })}
            {!displayRows.length ? (
              <div className="py-2 text-sm text-muted-foreground">{t("quotaNoUsage")}</div>
            ) : null}
          </CardContent>
        </Card>
      )}
    </div>
  );
}
