import React, { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { ProviderAreaChart } from "@/components/usage/ProviderAreaChart";
import { ShareBar } from "@/components/usage/ShareBar";
import { ProviderMark } from "@/components/usage/ProviderMark";
import { fetchQuota, fetchQuotaAccounts } from "@/lib/backend";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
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
import { fmtInt, fmtMoney, fmtPct, fmtTokensCompact } from "@/format";
import { TOKEN_TYPE_COLORS } from "@/lib/palette";
import { fill } from "@/i18n";
import { cn } from "@/lib/utils";

/**
 * T3Code 风格的用量统计首页(学习 pingdotgg/t3code UsagePage 布局):
 * 顶部筛选条(设备/工具/范围/指标) → 大数字 + 会话数 + 工具排行 →
 * 叠加面积图 → 总计行 → 按类型分段条 → 明细表(模型/天切换)。
 * 指标「额度」只显示各工具的剩余额度窗口(完整管理功能留在「额度」页)。
 */

const PREFS_KEY = "kcd_usagehome_prefs";
const DEFAULT_PREFS = { metric: "tokens", range: "7d", device: "all", tool: "all" };
const RANGES = [
  { value: "24h", labelKey: "homeRange24h" },
  { value: "7d", labelKey: "range7d" },
  { value: "30d", labelKey: "range30d" },
  { value: "90d", labelKey: "homeRange90d" },
];
const METRICS = [
  { value: "cost", labelKey: "homeMetricCost" },
  { value: "tokens", labelKey: "homeMetricTokens" },
  { value: "limits", labelKey: "homeMetricLimits" },
];

/** In-memory caches survive metric tab switches within the SPA session. */
const usageQueryCache = new Map(); // key -> payload
const LIMITS_CACHE_TTL_MS = 60_000;
let limitsCache = { at: 0, entries: null, inflight: null };

function usageCacheKey({ range, tool, device }) {
  return `${range}|${tool}|${device}`;
}

async function loadLimitsEntries() {
  const now = Date.now();
  if (limitsCache.entries && now - limitsCache.at < LIMITS_CACHE_TTL_MS) {
    return limitsCache.entries;
  }
  if (limitsCache.inflight) return limitsCache.inflight;
  limitsCache.inflight = (async () => {
    const rows = await Promise.all(
      LIMIT_TOOLS.map(async ({ tool, titleKey, hintKey }) => {
        let accounts = [];
        try {
          accounts = (await fetchQuotaAccounts(tool)).accounts || [];
        } catch {
          accounts = [];
        }
        if (!accounts.length) accounts = [{ accountKey: null, label: null }];
        const quotas = await Promise.all(
          accounts.slice(0, 4).map(async (a) => {
            try {
              return {
                accountKey: a.accountKey,
                label: a.label || null,
                quota: await fetchQuota(false, tool, null, a.accountKey, { lite: true }),
              };
            } catch {
              return { accountKey: a.accountKey, label: a.label || null, quota: null };
            }
          })
        );
        return { tool, titleKey, hintKey, quotas };
      })
    );
    limitsCache = { at: Date.now(), entries: rows, inflight: null };
    return rows;
  })().catch((err) => {
    limitsCache.inflight = null;
    throw err;
  });
  return limitsCache.inflight;
}

function readPrefs() {
  try {
    const raw = JSON.parse(localStorage.getItem(PREFS_KEY) || "{}");
    const next = { ...DEFAULT_PREFS };
    if (RANGES.some((r) => r.value === raw.range)) next.range = raw.range;
    if (METRICS.some((m) => m.value === raw.metric)) next.metric = raw.metric;
    if (typeof raw.device === "string") next.device = raw.device;
    if (typeof raw.tool === "string") next.tool = raw.tool;
    return next;
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

function savePrefs(prefs) {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    /* private mode — prefs just don't persist */
  }
}

export function HomePage({ t, locale, moneyCfg, quotaRefreshSignal }) {
  const [prefs, setPrefs] = useState(readPrefs);
  const [toolsMeta, setToolsMeta] = useState(null);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const seq = useRef(0);

  const setPref = (patch) =>
    setPrefs((p) => {
      const next = { ...p, ...patch };
      savePrefs(next);
      return next;
    });

  // 轻量元数据:工具列表(含官方色) + 设备列表(本机 + 同步对端)
  useEffect(() => {
    let active = true;
    fetchTools()
      .then((d) => {
        if (active) setToolsMeta({ tools: d.tools || [], devices: d.devices || [] });
      })
      .catch(() => {
        if (active) setToolsMeta({ tools: [], devices: [] });
      });
    return () => {
      active = false;
    };
  }, []);

  const isLimits = prefs.metric === "limits";
  const resolution = prefs.range === "24h" ? "hour" : "day";

  // Prefetch limits in background so the first click on「限制」is warm.
  useEffect(() => {
    if (quotaRefreshSignal) {
      limitsCache = { at: 0, entries: null, inflight: null };
      usageQueryCache.clear();
    }
    loadLimitsEntries().catch(() => {});
  }, [quotaRefreshSignal]);

  // cost ↔ token is display-only; only range/tool/device hits the API.
  useEffect(() => {
    if (isLimits) return undefined;
    const params = {
      range: prefs.range,
      tool: prefs.tool,
      device: prefs.device,
      workspace: "all",
      model: "all",
    };
    const key = usageCacheKey(params);
    const cached = usageQueryCache.get(key);
    if (cached) {
      setData(cached);
      setLoading(false);
    } else {
      // Keep previous payload visible (soft load) instead of blanking the page.
      setLoading(true);
    }
    const s = ++seq.current;
    fetchUsageQuery(params)
      .then((d) => {
        usageQueryCache.set(key, d);
        if (seq.current !== s) return;
        setData(d);
        setLoading(false);
      })
      .catch(() => {
        if (seq.current !== s) return;
        if (!cached) setData(null);
        setLoading(false);
      });
    return undefined;
  }, [prefs.range, prefs.tool, prefs.device, isLimits, quotaRefreshSignal]);

  const money = useMemo(
    () => ({
      currency: moneyCfg?.currency || "CNY",
      symbol: moneyCfg?.symbol || moneyCfg?.currencySymbol || (moneyCfg?.currency === "USD" ? "$" : "¥"),
    }),
    [moneyCfg]
  );
  const fmtMoneyCfg = (v) => fmtMoney(v, money);

  const totals = data?.totals || null;
  const tools = data?.tools || [];
  const sessionTotal = data?.sessions?.total || 0;
  const sessionsByTool = data?.sessions?.byTool || {};

  const providerMeta = useMemo(() => {
    const map = new Map();
    for (const s of toolsMeta?.tools || []) map.set(s.id, s);
    return map;
  }, [toolsMeta]);

  const rankedProviders = useMemo(() => {
    const rows = tools.filter((t) => t.totalTokens > 0 || t.cost > 0);
    const key = prefs.metric === "cost" ? "cost" : "totalTokens";
    return [...rows].sort((a, b) => (b[key] || 0) - (a[key] || 0));
  }, [tools, prefs.metric]);

  const tokenTotal = totals?.totalTokens || 0;

  // 图表数据:天粒度用 dailyByTool,24h 用 hourlyByTool;费用指标取 valuesCost
  const chart = useMemo(() => {
    if (!data) return { labels: [], series: [] };
    const metricKey = prefs.metric === "cost" ? "valuesCost" : "values";
    if (resolution === "hour") {
      const hbt = data.hourlyByTool;
      if (!hbt?.labels?.length) return { labels: [], series: [] };
      const series = (hbt.series || []).map((s) => ({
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
    const series = (dbt.series || []).map((s) => ({
      key: s.key,
      label: providerMeta.get(s.key)?.label || s.label || s.key,
      color: providerMeta.get(s.key)?.color || s.color || "#94a3b8",
      values: s[metricKey] || s.values || [],
    }));
    return { labels, series };
  }, [data, prefs.metric, resolution, providerMeta]);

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
    const rows = (data?.models || []).filter((m) => m.totalTokens > 0);
    const key = prefs.metric === "cost" ? "cost" : "totalTokens";
    return [...rows].sort((a, b) => (b[key] || 0) - (a[key] || 0));
  }, [data, prefs.metric]);
  const modelPeak = modelRows.length
    ? Math.max(...modelRows.map((m) => (prefs.metric === "cost" ? m.cost || 0 : m.totalTokens || 0)))
    : 0;
  const dayRows = useMemo(() => {
    const rows = (data?.daily || []).slice();
    rows.sort((a, b) => (a.date < b.date ? 1 : -1)); // 最新在前
    return rows;
  }, [data]);

  const heroText =
    prefs.metric === "cost"
      ? fmtMoneyCfg(totals?.cost || 0)
      : fmtTokensCompact(totals?.totalTokens || 0);

  return (
    <div className="space-y-5">
      {/* 顶部筛选条 */}
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="mr-1 text-sm font-semibold tracking-tight">{t("navHome")}</h2>
        <Select
          value={prefs.device}
          onValueChange={(v) => setPref({ device: v })}
        >
          <SelectTrigger className="h-8 w-[190px] text-xs" aria-label={t("homeDevice")}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">{t("homeDeviceAll")}</SelectItem>
            {(toolsMeta?.devices || []).map((d) => (
              <SelectItem key={d.id} value={d.id}>
                {d.label}
                {d.peer ? " ·" + t("homePeer") : ""}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select value={prefs.tool} onValueChange={(v) => setPref({ tool: v })}>
          <SelectTrigger className="h-8 w-[170px] text-xs" aria-label={t("homeProvider")}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">{t("homeProviderAll")}</SelectItem>
            {(toolsMeta?.tools || []).map((x) => (
              <SelectItem key={x.id} value={x.id}>
                <span className="flex items-center gap-2">
                  <ProviderMark tool={x.id} label={x.label} color={x.color} size={14} />
                  {x.label}
                </span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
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

      {prefs.tool === "cursor" ? (
        <div className="rounded-lg border border-border/60 bg-secondary/40 px-3 py-2 text-xs text-muted-foreground">
          {t("toolCursorNote")}
        </div>
      ) : null}

      {isLimits ? (
        <LimitsSection t={t} toolsMeta={toolsMeta} quotaRefreshSignal={quotaRefreshSignal} />
      ) : (
        <div className={cn("space-y-5 transition-opacity duration-200", loading && "pointer-events-none opacity-40")}>
          {/* 排行 + 面积图：窄屏上下堆叠，宽屏左右；图随容器伸缩 */}
          <div className="flex flex-col gap-5 lg:grid lg:grid-cols-[minmax(220px,32%)_minmax(0,1fr)] lg:items-start lg:gap-6">
            <div className="min-w-0 space-y-4">
              <div>
                <div className="num bg-gradient-to-b from-foreground to-foreground/60 bg-clip-text text-4xl font-bold tracking-tight text-transparent">
                  {heroText}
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
                      className="-mx-2 flex items-center justify-between gap-3 rounded-lg px-2 py-1.5 transition-colors hover:bg-secondary/50"
                    >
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
                              {p.tool === "cursor" ? (
                                <span className="text-muted-foreground/70"> {t("homeCursorCacheAssumed")}</span>
                              ) : null}
                            </>
                          ) : null}
                        </div>
                      </div>
                      <span className="num t-strong whitespace-nowrap">{value}</span>
                    </div>
                  );
                })}
                {!loading && !rankedProviders.length ? (
                  <div className="rounded-lg border border-border/60 bg-secondary/30 px-4 py-6 text-center text-sm text-muted-foreground">
                    {t("homeEmpty")}
                  </div>
                ) : null}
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
                <Table className="w-full table-fixed">
                  <TableHeader>
                    <TableRow>
                      <TableHead className="w-9">#</TableHead>
                      <TableHead className="w-[34%]">{t("homeDetailModel")}</TableHead>
                      <TableHead className="w-16 text-center">{t("homeDetailViaTool")}</TableHead>
                      <TableHead className="w-[14%] text-right">{t("homeColCost")}</TableHead>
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
                      const toolLabel = providerMeta.get(m.tool)?.label || m.tool;
                      const toolColor = providerMeta.get(m.tool)?.color;
                      const cacheAssumed = Boolean(m.cacheAssumed) || m.tool === "cursor";
                      return (
                        <TableRow key={`${m.tool}\u0000${m.model}`}>
                          <TableCell className="t-caption">{i + 1}</TableCell>
                          <TableCell>
                            <div className="flex min-w-0 items-center gap-2">
                              <ProviderMark
                                tool={m.tool}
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
                                  background: toolColor || "#94a3b8",
                                }}
                              />
                            </div>
                          </TableCell>
                          <TableCell className="text-center">
                            <span className="inline-flex justify-center">
                              <ProviderMark
                                tool={m.tool}
                                label={toolLabel}
                                color={toolColor}
                                size={16}
                                title={toolLabel}
                              />
                            </span>
                          </TableCell>
                          <TableCell className="num text-right tabular-nums">{fmtMoneyCfg(m.cost || 0)}</TableCell>
                          <TableCell className="num text-right tabular-nums">{fmtPct(share)}</TableCell>
                          <TableCell className="num text-right tabular-nums">
                            {fmtPct(m.cacheHitRate || 0)}
                            {cacheAssumed ? (
                              <span className="ml-1 text-[10px] text-muted-foreground">{t("homeCursorCacheAssumed")}</span>
                            ) : null}
                          </TableCell>
                          <TableCell className="num text-right tabular-nums">{fmtTokensCompact(m.totalTokens || 0)}</TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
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
                    {dayRows.map((d) => (
                      <TableRow key={d.date}>
                        <TableCell className="t-body">{d.date}</TableCell>
                        <TableCell className="num text-right tabular-nums">{fmtInt(d.requests || 0, locale)}</TableCell>
                        <TableCell className="num text-right tabular-nums">{fmtTokensCompact(d.totalTokens || 0)}</TableCell>
                        <TableCell className="num text-right tabular-nums">{fmtMoneyCfg(d.cost || 0)}</TableCell>
                        <TableCell className="num text-right tabular-nums">
                          {fmtPct(d.cacheHitRate || 0)}
                          {prefs.tool === "cursor" ? (
                            <span className="ml-1 text-[10px] text-muted-foreground">{t("homeCursorCacheAssumed")}</span>
                          ) : null}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
              {!loading && !modelRows.length && detailMode === "model" ? (
                <div className="py-6 text-center text-sm text-muted-foreground">{t("homeEmpty")}</div>
              ) : null}
              {!loading && !dayRows.length && detailMode === "day" ? (
                <div className="py-6 text-center text-sm text-muted-foreground">{t("homeEmpty")}</div>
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

/* ------------------------------------------------------------------ */
/* 限制 tab:只显示各工具的剩余额度窗口(复用 /api/quota 数据,           */
/* 不带账号切换 / API Key / 测算等管理功能,完整功能留在「额度」页)。   */
/* ------------------------------------------------------------------ */

const LIMIT_TOOLS = [
  { tool: "kimi-code", titleKey: "quotaTitle", hintKey: "quotaHint" },
  { tool: "codex", titleKey: "codexQuotaTitle", hintKey: "codexQuotaHint" },
  { tool: "antigravity", titleKey: "antigravityQuotaTitle", hintKey: "antigravityQuotaHint" },
];

const LIMIT_REASON_KEY = {
  token_expired: "quotaTokenExpired",
  no_credentials: "quotaTokenExpired",
  hub_not_running: "antigravityQuotaHubDown",
  hub_not_found: "antigravityQuotaHubDown",
  service_unavailable: "antigravityQuotaHubDown",
};

function limitWindowLabel(w, t) {
  if (w?.label) return w.label;
  return w?.kind === "session" ? t("quota5h") : t("quotaWeekly");
}

function limitWindowKey(w, index = 0) {
  return w?.bucketId || `${w?.kind || "w"}:${w?.label || index}`;
}

function sortLimitWindows(windows) {
  const rank = (w) => (w?.kind === "session" ? 0 : w?.kind === "weekly" ? 1 : 2);
  return [...(windows || [])].sort((a, b) => rank(a) - rank(b) || String(a?.label || "").localeCompare(String(b?.label || "")));
}

function limitCountdown(targetIso, nowMs) {
  const target = Date.parse(targetIso);
  if (!Number.isFinite(target)) return null;
  const diff = Math.max(0, target - nowMs);
  const mins = Math.round(diff / 60000);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const rem = mins % 60;
  if (hrs < 48) return rem ? `${hrs}h ${rem}m` : `${hrs}h`;
  return `${Math.floor(hrs / 24)}d ${hrs % 24}h`;
}

/** t3code 式限额行:3 列网格 [标签+剩余% | 胶囊条(工具色剩余量) | 重置倒计时] */
function LimitRow({ w, color, t, rowKey }) {
  const used = Math.round(w.usedPercent);
  const remainingPercent = Math.max(0, Math.min(100, 100 - used));
  const remaining = limitCountdown(w.resetsAt, Date.now());
  const label = limitWindowLabel(w, t);
  return (
    <Fragment key={rowKey}>
      <span className="flex min-w-0 items-center gap-2 text-xs">
        <span className="truncate text-muted-foreground">{label}</span>
        <span className="num ms-auto shrink-0 font-medium text-foreground">
          {remainingPercent}% {t("quotaRemaining")}
        </span>
      </span>
      <div
        className="relative h-5 w-full"
        role="img"
        aria-label={`${label} ${remainingPercent}% ${t("quotaRemaining")}`}
      >
        <div className="absolute inset-x-0 inset-y-1 rounded-full bg-muted" />
        <div
          className="absolute inset-y-1 left-0 rounded-full transition-[width] duration-200"
          style={{ width: `${remainingPercent}%`, background: color }}
        />
      </div>
      <span className="num flex items-center whitespace-nowrap text-xs text-muted-foreground">
        <span className="ms-auto">{w.resetsAt ? fill(t("quotaResetsIn"), { t: remaining || "—" }) : ""}</span>
      </span>
    </Fragment>
  );
}

function LimitsSection({ t, toolsMeta, quotaRefreshSignal }) {
  const [entries, setEntries] = useState(() => limitsCache.entries);
  const [error, setError] = useState(null);
  const seq = useRef(0);
  const [, setTick] = useState(0); // 60s 重渲染刷新倒计时文案

  useEffect(() => {
    const s = ++seq.current;
    let active = true;
    setError(null);
    // Show cached strip immediately; refresh in background when TTL expired.
    if (limitsCache.entries) setEntries(limitsCache.entries);
    loadLimitsEntries()
      .then((rows) => {
        if (active && seq.current === s) setEntries(rows);
      })
      .catch((e) => {
        if (active && seq.current === s) setError(e?.message || String(e));
      });
    return () => {
      active = false;
    };
  }, [quotaRefreshSignal]);

  useEffect(() => {
    const id = setInterval(() => setTick((v) => v + 1), 60_000);
    return () => clearInterval(id);
  }, []);

  return (
    <div className="space-y-5">
      <p className="t-body">{t("homeLimitsHint")}</p>
      {error ? <div className="rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive">{error}</div> : null}
      {!entries ? (
        <Card aria-busy="true">
          <CardContent className="p-5">
            <div className="h-32 animate-pulse rounded-lg bg-secondary/30" />
          </CardContent>
        </Card>
      ) : (
        <Card>
          <CardContent className="p-5">
            {entries.map(({ tool, titleKey, hintKey, quotas }, idx) => {
              const usable = quotas.filter((q) => q.quota);
              const color = (toolsMeta?.tools || []).find((x) => x.id === tool)?.color || "#94a3b8";
              return (
                <div
                  key={tool}
                  className={cn("space-y-3", idx > 0 && "mt-5 border-t border-border/60 pt-5")}
                >
                  <div className="flex items-center justify-between gap-3">
                    <span className="flex items-center gap-2">
                      <ProviderMark tool={tool} size={16} />
                      <span className="t-strong">{t(titleKey)}</span>
                    </span>
                    <span className="t-caption">{t(hintKey)}</span>
                  </div>
                  {!usable.length ? (
                    <div className="py-1 text-sm text-muted-foreground">{t("quotaNoUsage")}</div>
                  ) : (
                    usable.map(({ accountKey, label, quota }) => {
                      const windows = quota?.windows || [];
                      const reasonKey = LIMIT_REASON_KEY[quota?.reason];
                      const reasonText = reasonKey
                        ? t(reasonKey)
                        : (quota?.reason || "").startsWith("http_")
                          ? `HTTP ${quota.reason.slice(5)}`
                          : quota?.reason || "—";
                      return (
                        <div key={accountKey || "default"} className="space-y-1.5">
                          {usable.length > 1 && label ? <div className="t-caption">{label}</div> : null}
                          {quota && !quota.available ? (
                            <div className="py-1 text-sm text-muted-foreground">
                              {fill(t("quotaUnavailable"), { reason: reasonText })}
                            </div>
                          ) : windows.length ? (
                            <div className="grid grid-cols-[10rem_minmax(0,1fr)_auto] gap-x-4 gap-y-1.5">
                              {sortLimitWindows(windows).map((w, index) => (
                                <LimitRow key={limitWindowKey(w, index)} rowKey={limitWindowKey(w, index)} w={w} color={color} t={t} />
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
          </CardContent>
        </Card>
      )}
    </div>
  );
}
