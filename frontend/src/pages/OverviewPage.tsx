import { useEffect, useMemo, useState } from "react";
import type {
  Currency,
  MetricMode,
  ModelRow,
  RangePreset,
  UsageFilterParams,
  UsageMeta,
  UsageQueryResponse,
} from "../types";
import {
  fetchUsageQuery,
  isToolHiddenInActiveDevices,
  resolveActiveDevices,
} from "../lib/api";
import {
  clampQuotaPercent,
  fetchQuota,
  isQuotaCardHidden,
  quotaPercent,
  quotaWindowLabel,
  type QuotaSnapshot,
} from "../lib/quota";
import {
  computeCacheHitRate,
  fmtInt,
  fmtMoney,
  fmtPct,
  fmtTokensCompact,
  toolColor,
} from "../lib/format";
import {
  RANGE_OPTIONS,
  SegmentedTabs,
} from "../components/SegmentedControl";
import { FilterDropdown } from "../components/FilterDropdown";
import { ProviderMark } from "../components/ProviderMark";
import { ModelMark } from "../components/ModelMark";
import { TokenShareBar } from "../components/TokenShareBar";
import { TrendAreaChart } from "../components/TrendAreaChart";
import { ModelDetailModal } from "../components/ModelDetailModal";
import type { ReactNode } from "react";
import type { SharedQueryScope } from "../lib/routing";

interface OverviewPageProps {
  meta: UsageMeta | null;
  currency: Currency;
  fxRate: number;
  revision: string;
  device?: string;
  devicePicker: ReactNode;
  queryScope: SharedQueryScope;
  onUpdateScope: (patch: Partial<SharedQueryScope>) => void;
  onCopyFilterLink: () => void;
  linkCopied: boolean;
  onInspectRequests: (patch: Partial<UsageFilterParams>) => void;
  onOpenInsightsDay: (date: string) => void;
  onOpenQuota?: () => void;
}

const METRIC_OPTIONS: { value: MetricMode; label: string }[] = [
  { value: "cost", label: "费用" },
  { value: "tokens", label: "Token" },
];

const DETAIL_OPTIONS: { value: "models" | "daily" | "limits"; label: string }[] = [
  { value: "models", label: "按模型" },
  { value: "daily", label: "按天" },
  { value: "limits", label: "额度" },
];

const EMPTY_TOTALS = {
  requests: 0,
  totalTokens: 0,
  credits: 0,
  inputOther: 0,
  output: 0,
  inputCacheRead: 0,
  inputCacheCreation: 0,
  costCny: 0,
  cost: 0,
  cacheSavedCny: 0,
  cacheHitRate: 0,
};

export function OverviewPage({
  meta,
  currency,
  fxRate,
  revision,
  device,
  devicePicker,
  queryScope,
  onUpdateScope,
  onCopyFilterLink,
  linkCopied,
  onInspectRequests,
  onOpenInsightsDay,
  onOpenQuota,
}: OverviewPageProps) {
  const range = queryScope.range;
  const toolsSel = queryScope.tools;
  const [metric, setMetric] = useState<MetricMode>("tokens");
  const [dense, setDense] = useState<boolean>(() => {
    try {
      return localStorage.getItem("dm_table_density") === "compact";
    } catch {
      return false;
    }
  });
  const [detailTab, setDetailTab] = useState<"models" | "daily" | "limits">("models");
  const [quotaSnapshot, setQuotaSnapshot] = useState<QuotaSnapshot | null>(null);
  const [quotaLoading, setQuotaLoading] = useState(false);
  const [selectedModel, setSelectedModel] = useState<ModelRow | null>(null);
  const [data, setData] = useState<UsageQueryResponse | null>(null);
  const [facetTools, setFacetTools] = useState<UsageQueryResponse["tools"]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const setRange = (next: Exclude<RangePreset, "custom">) => {
    onUpdateScope({ range: next, customFrom: null, customTo: null, liveEnd: false });
  };
  const setToolsSel = (tools: string[]) => {
    onUpdateScope({ tools });
  };

  const activeDevices = useMemo(() => resolveActiveDevices(device, meta), [device, meta]);
  const multiDevice = activeDevices.length > 1 || activeDevices[0] !== "local";
  const localSessions = activeDevices.includes("local") ? meta?.sessions : undefined;
  const sessionLabel = multiDevice ? "本机会话" : "会话";
  const effectiveTool = toolsSel.length > 0 ? toolsSel.join(",") : undefined;
  const customFrom = range === "custom" ? queryScope.customFrom ?? undefined : undefined;
  const customTo =
    range === "custom" && !queryScope.liveEnd ? queryScope.customTo ?? undefined : undefined;

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    fetchUsageQuery(
      {
        range,
        from: customFrom,
        to: customTo,
        tool: effectiveTool,
        device,
        prev: range !== "all",
      },
      controller.signal,
    )
      .then((res) => {
        if (!controller.signal.aborted) {
          setData(res);
          if (toolsSel.length === 0) setFacetTools(res.tools);
          setLoading(false);
        }
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) {
          setError(err instanceof Error ? err.message : "加载用量数据失败");
          setLoading(false);
        }
      });
    return () => controller.abort();
  }, [range, customFrom, customTo, effectiveTool, device, toolsSel.length, revision]);

  useEffect(() => {
    if (toolsSel.length === 0) return undefined;
    const controller = new AbortController();
    fetchUsageQuery(
      { range, from: customFrom, to: customTo, tool: undefined, device },
      controller.signal,
    )
      .then((res) => {
        if (!controller.signal.aborted) setFacetTools(res.tools);
      })
      .catch(() => {
        /* ignore */
      });
    return () => controller.abort();
  }, [range, customFrom, customTo, toolsSel.length, device, revision]);

  const toolOptions = useMemo(() => {
    const byId = new Map(facetTools.map((r) => [r.tool, r]));
    return (meta?.tools ?? [])
      .filter(
        (item) =>
          !isToolHiddenInActiveDevices(meta?.hiddenTools, item.id, activeDevices) ||
          toolsSel.includes(item.id),
      )
      .map((item) => ({
        value: item.id,
        label: item.label,
        icon: <ProviderMark tool={item.id} label={item.label} size={14} />,
        tokens: byId.get(item.id)?.totalTokens,
      }));
  }, [meta, facetTools, toolsSel, activeDevices]);

  const totals = data?.totals ?? EMPTY_TOTALS;
  const prevTotals = data?.previousTotals;
  const heroDeltaPct = useMemo(() => {
    if (!prevTotals) return null;
    const curr = metric === "cost" ? totals.costCny : totals.totalTokens;
    const prev = metric === "cost" ? prevTotals.costCny : prevTotals.totalTokens;
    if (prev <= 0) return null;
    return ((curr - prev) / prev) * 100;
  }, [metric, totals, prevTotals]);
  const cellPad = dense ? "py-1.5" : "py-2.5";
  const cacheRate = computeCacheHitRate(totals);
  const sessionTotal = useMemo(() => {
    if (!localSessions) return 0;
    if (toolsSel.length > 0) {
      return toolsSel.reduce((sum, id) => sum + (localSessions.byTool[id] ?? 0), 0);
    }
    return localSessions.total;
  }, [localSessions, toolsSel]);

  const sortedTools = useMemo(() => {
    const rows = [...(data?.tools ?? [])];
    rows.sort((a, b) =>
      metric === "cost" ? b.costCny - a.costCny : b.totalTokens - a.totalTokens,
    );
    return rows;
  }, [data, metric]);

  const heroTotalVal = metric === "cost" ? totals.costCny : totals.totalTokens;

  const chartBundle = useMemo(() => {
    const trend = data?.trend;
    if (trend && trend.labels.length > 0) {
      return {
        granularity: trend.granularity,
        labels: trend.labels,
        rawDates: trend.rawDates,
        series: trend.byTool,
        clickable: trend.granularity === "1d",
      };
    }
    const bundle = data?.dailyByTool;
    const rawDates = bundle?.dates ?? [];
    return {
      granularity: "1d" as const,
      labels: rawDates.map((d) => d.slice(5)),
      rawDates,
      series: bundle?.series ?? [],
      clickable: true,
    };
  }, [data]);

  const trendGranularityLabel =
    chartBundle.granularity === "1h"
      ? "按 1 小时聚合（按工具拆解）"
      : chartBundle.granularity === "2h"
        ? "按 2 小时聚合（按工具拆解）"
        : chartBundle.granularity === "3h"
          ? "按 3 小时聚合（按工具拆解）"
          : "按日聚合（按工具拆解，点击日期下钻）";

  const sortedModels = useMemo(() => {
    const rows = [...(data?.models ?? [])];
    rows.sort((a, b) =>
      metric === "cost" ? b.costCny - a.costCny : b.totalTokens - a.totalTokens,
    );
    return rows;
  }, [data, metric]);

  const maxModelVal = useMemo(() => {
    const first = sortedModels[0];
    if (!first) return 1;
    return Math.max(1, metric === "cost" ? first.costCny : first.totalTokens);
  }, [sortedModels, metric]);

  const sortedDaily = useMemo(() => {
    return [...(data?.daily ?? [])].sort((a, b) => b.date.localeCompare(a.date));
  }, [data]);

  const modelModalFilter = useMemo<UsageFilterParams>(
    () => ({
      range,
      from: range === "custom" ? customFrom : undefined,
      to: range === "custom" ? customTo : undefined,
      tool: effectiveTool,
      device,
    }),
    [range, customFrom, customTo, effectiveTool, device],
  );

  useEffect(() => {
    if (detailTab !== "limits") return undefined;
    const controller = new AbortController();
    setQuotaLoading(true);
    fetchQuota(false, controller.signal)
      .then((snap) => {
        if (!controller.signal.aborted) {
          setQuotaSnapshot(snap);
          setQuotaLoading(false);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setQuotaLoading(false);
      });
    return () => controller.abort();
  }, [detailTab, revision]);

  const visibleQuotas = useMemo(() => {
    const list = quotaSnapshot?.providers ?? [];
    const hidden = quotaSnapshot?.hiddenQuotaCards ?? [];
    return list.filter((q) => !isQuotaCardHidden(hidden, q));
  }, [quotaSnapshot]);

  const inputTotal = totals.inputOther + totals.inputCacheRead + totals.inputCacheCreation;

  return (
    <div className="space-y-4">
      {/* Controls bar */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <FilterDropdown
            allLabel="全部工具"
            ariaLabel="筛选工具"
            triggerClassName="w-[168px]"
            value={toolsSel}
            onChange={setToolsSel}
            options={toolOptions}
          />
          {devicePicker}
          <SegmentedTabs
            value={range === "custom" ? null : range}
            onChange={setRange}
            options={RANGE_OPTIONS}
          />
          {range === "custom" ? (
            <span className="rounded-md border border-primary/40 bg-accent px-2 py-1 text-[11px] font-medium text-accent-foreground">
              自定义区间
            </span>
          ) : null}
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onCopyFilterLink}
            className="h-8 rounded-md border border-border/80 bg-card px-2.5 text-xs text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
          >
            {linkCopied ? "已复制链接" : "复制筛选链接"}
          </button>
          <SegmentedTabs value={metric} onChange={setMetric} options={METRIC_OPTIONS} />
        </div>
      </div>

      {data?.coverage?.status === "aggregate_only" ||
      data?.coverage?.status === "partial_requests" ||
      (!data?.coverage && data?.peerHourlyLimited) ? (
        <p className="t-caption">
          含对端日汇总补充：小时趋势仅展示可定位时间的逐笔数据，总量与按日汇总包含仅共享日汇总的设备。
          {data?.coverage?.hasUnknownCost ? " 部分对端汇总缺少费用字段，金额仅供参考。" : ""}
        </p>
      ) : data?.coverage?.hasUnknownCost ? (
        <p className="t-caption">部分对端工作区汇总缺少费用字段，金额仅供参考。</p>
      ) : null}

      {error ? (
        <div className="rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-xs text-destructive">
          查询失败：{error}
        </div>
      ) : null}

      {!loading && data && totals.requests === 0 && toolsSel.length === 0 ? (
        <section className="rounded-lg border border-primary/35 bg-primary/[0.08] p-4 text-xs shadow-card">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="space-y-1">
              <h2 className="text-sm font-semibold text-foreground">
                欢迎使用 DoraMonitor（当前时间范围内尚无用量记录）
              </h2>
              <p className="text-muted-foreground">
                本工具会自动扫描 Claude Code、Codex、Kimi Code、Antigravity、Cursor、ZCode、dsh、Oh My Pi 的本机日志。
                若你刚安装工具或在 WSL / 其他设备上使用，请切换到「全部」时间区间，或前往「设置」开启 WSL 与多设备同步。
              </p>
            </div>
            <button
              type="button"
              onClick={() => setRange("all")}
              className="h-8 shrink-0 rounded-md bg-primary px-3 font-medium text-primary-foreground hover:opacity-90"
            >
              查看全部历史
            </button>
          </div>
          {(meta?.tools?.length ?? 0) > 0 ? (
            <div className="mt-3 flex flex-wrap gap-1.5">
              {(meta?.tools ?? []).map((t) => (
                <span
                  key={t.id}
                  className="inline-flex items-center gap-1.5 rounded border border-border/70 bg-card/80 px-2 py-0.5 text-[11px] text-muted-foreground"
                >
                  <ProviderMark tool={t.id} label={t.label} size={13} />
                  <span>{t.label}</span>
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      t.status === "ready" ? "bg-success" : "bg-muted-foreground/40"
                    }`}
                  />
                </span>
              ))}
            </div>
          ) : null}
        </section>
      ) : null}

      {/* Match the legacy HomePage: ranking + chart, independent card heights. */}
      <div className="flex flex-col gap-4 lg:grid lg:grid-cols-[minmax(260px,32%)_minmax(0,1fr)] lg:items-start lg:gap-5">
        <section className="flex flex-col justify-between rounded-lg border border-border/70 bg-card/80 p-4 shadow-card">
          <div>
            <div className="flex items-center justify-between gap-2">
              <span className="t-label">
                {metric === "cost" ? "预估总费用" : "Token 总消耗"}
              </span>
              <span className="t-caption">
                {toolsSel.length === 0
                  ? "全工具聚合"
                  : toolsSel.length === 1
                    ? toolOptions.find((o) => o.value === toolsSel[0])?.label ?? toolsSel[0]
                    : `已选 ${toolsSel.length} 个工具`}
              </span>
            </div>

            {loading && !data ? (
              <div className="mt-3 space-y-2">
                <div className="skeleton h-9 w-40" />
                <div className="skeleton h-4 w-52" />
              </div>
            ) : (
              <>
                <div className="mt-2 flex flex-wrap items-baseline gap-2.5">
                  <span className="text-3xl font-semibold tracking-tight text-foreground num">
                    {metric === "cost"
                      ? fmtMoney(totals.costCny, currency, fxRate)
                      : fmtTokensCompact(totals.totalTokens)}
                  </span>
                  {heroDeltaPct != null ? (
                    <span
                      title="对比上一等长周期"
                      className={`rounded px-1.5 py-0.5 text-[11px] font-medium num ${
                        heroDeltaPct > 0
                          ? "bg-warning/15 text-warning"
                          : "bg-success/15 text-success"
                      }`}
                    >
                      {heroDeltaPct >= 0 ? "+" : ""}
                      {heroDeltaPct.toFixed(1)}% 环比
                    </span>
                  ) : null}
                </div>
                <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground num">
                  <span>
                    {metric === "cost"
                      ? `${fmtTokensCompact(totals.totalTokens)} Token`
                      : fmtMoney(totals.costCny, currency, fxRate)}
                  </span>
                  <span>·</span>
                  <span>{fmtInt(totals.requests)} 请求</span>
                  {sessionTotal > 0 ? (
                    <>
                      <span>·</span>
                      <span>{fmtInt(sessionTotal)} {sessionLabel}</span>
                    </>
                  ) : null}
                  {totals.credits > 0 ? (
                    <>
                      <span>·</span>
                      <span>{totals.credits.toFixed(1)} Credits</span>
                    </>
                  ) : null}
                </div>
              </>
            )}
          </div>

          <div className="mt-4 border-t border-border/60 pt-3">
            <div className="mb-2 flex items-center justify-between text-[11px] text-muted-foreground">
              <span>工具排行</span>
              <span>点击筛选单个工具</span>
            </div>
            {loading && !data ? (
              <div className="space-y-2.5">
                <div className="skeleton h-8 w-full" />
                <div className="skeleton h-8 w-full" />
                <div className="skeleton h-8 w-full" />
              </div>
            ) : sortedTools.length === 0 ? (
              <div className="py-6 text-center text-xs text-muted-foreground">
                当前时间范围暂无用量记录
              </div>
            ) : (
              <div className="space-y-2">
                {sortedTools.map((row) => {
                  const rowVal = metric === "cost" ? row.costCny : row.totalTokens;
                  const ratio = heroTotalVal > 0 ? rowVal / heroTotalVal : 0;
                  const active = toolsSel.length === 1 && toolsSel[0] === row.tool;
                  const toolSessions = localSessions?.byTool?.[row.tool] ?? 0;
                  return (
                    <button
                      key={row.tool}
                      type="button"
                      onClick={() => setToolsSel(active ? [] : [row.tool])}
                      className={`group block w-full rounded-md px-2 py-1.5 text-left transition-colors ${
                        active ? "bg-primary/[0.12] ring-1 ring-primary/40" : "hover:bg-secondary/60"
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2 text-xs">
                        <span className="flex min-w-0 items-center gap-2 font-medium text-foreground">
                          <ProviderMark tool={row.tool} label={row.label} size={16} />
                          <span className="truncate">{row.label}</span>
                        </span>
                        <span className="num shrink-0 font-medium text-foreground">
                          {metric === "cost"
                            ? fmtMoney(row.costCny, currency, fxRate)
                            : fmtTokensCompact(row.totalTokens)}
                        </span>
                      </div>
                      <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-secondary/80">
                        <div
                          className="h-full rounded-full transition-all duration-300"
                          style={{
                            width: `${Math.max(ratio * 100, rowVal > 0 ? 1.5 : 0)}%`,
                            backgroundColor: toolColor(row.tool),
                          }}
                        />
                      </div>
                      <div className="mt-1 flex items-center justify-between text-[11px] text-muted-foreground num">
                        <span>
                          {fmtPct(ratio)} · {fmtInt(row.requests)} 请求
                          {toolSessions > 0 ? ` · ${fmtInt(toolSessions)} ${sessionLabel}` : ""}
                        </span>
                        <span>缓存 {fmtPct(computeCacheHitRate(row))}</span>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </section>

        <section className="min-w-0 overflow-hidden rounded-lg border border-border/40 bg-muted/25 p-4 lg:mt-12">
          <div className="mb-2 flex items-center justify-between gap-2">
            <div>
              <h2 className="t-label">趋势图</h2>
              <p className="t-caption">{trendGranularityLabel}</p>
            </div>
          </div>
          <TrendAreaChart
            labels={chartBundle.labels}
            rawDates={chartBundle.rawDates}
            series={chartBundle.series}
            metric={metric}
            currency={currency}
            fxRate={fxRate}
            loading={loading && !data}
            onPointClick={
              chartBundle.clickable
                ? (_idx, rawDate) => {
                    if (rawDate) onOpenInsightsDay(rawDate);
                  }
                : undefined
            }
          />
        </section>
      </div>

      {/* 5-KPI strip */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
        <KpiCard
          label="总 Token"
          value={fmtTokensCompact(totals.totalTokens)}
          sub={`${fmtInt(totals.totalTokens)} 精确值`}
          loading={loading && !data}
        />
        <KpiCard
          label="缓存读取"
          value={fmtTokensCompact(totals.inputCacheRead)}
          sub={`占总输入 ${fmtPct(inputTotal > 0 ? totals.inputCacheRead / inputTotal : 0)}`}
          accent="var(--token-cache-read)"
          loading={loading && !data}
        />
        <KpiCard
          label="新增输入"
          value={fmtTokensCompact(totals.inputOther)}
          sub={`缓存写入 ${fmtTokensCompact(totals.inputCacheCreation)}`}
          accent="var(--token-input)"
          loading={loading && !data}
        />
        <KpiCard
          label="模型输出"
          value={fmtTokensCompact(totals.output)}
          sub={`占总消耗 ${fmtPct(totals.totalTokens > 0 ? totals.output / totals.totalTokens : 0)}`}
          accent="var(--token-output)"
          loading={loading && !data}
        />
        <KpiCard
          label="缓存节省"
          value={fmtMoney(totals.cacheSavedCny, currency, fxRate)}
          sub={`缓存命中率 ${fmtPct(cacheRate)}`}
          accent="var(--token-cache-write)"
          loading={loading && !data}
        />
      </div>

      {/* Token composition bar */}
      <TokenShareBar totals={totals} />

      {/* Bottom breakdown table */}
      <section className="rounded-lg border border-border/70 bg-card/80 p-4 shadow-card">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <h2 className="t-label">明细排行</h2>
            <span className="t-caption num">
              {detailTab === "models"
                ? `${sortedModels.length} 个模型`
                : detailTab === "daily"
                  ? `${sortedDaily.length} 个活跃日`
                  : `${visibleQuotas.length} 张可见额度卡`}
            </span>
          </div>
          <div className="flex items-center gap-2">
            {detailTab !== "limits" ? (
              <button
                type="button"
                onClick={() => {
                  setDense((prev) => {
                    const next = !prev;
                    try {
                      localStorage.setItem("dm_table_density", next ? "compact" : "comfortable");
                    } catch {
                      /* ignore */
                    }
                    return next;
                  });
                }}
                className="h-7 rounded-md border border-border/80 bg-card px-2 text-[11px] text-muted-foreground hover:bg-secondary hover:text-foreground"
              >
                {dense ? "紧凑行高" : "舒适行高"}
              </button>
            ) : null}
            <SegmentedTabs value={detailTab} onChange={setDetailTab} options={DETAIL_OPTIONS} />
          </div>
        </div>

        {detailTab === "models" ? (
          sortedModels.length === 0 ? (
            <div className="py-10 text-center text-xs text-muted-foreground">暂无模型消耗记录</div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-xs">
                <thead>
                  <tr className="border-b border-border/70 text-left text-[11px] text-muted-foreground">
                    <th className="w-8 py-2 pr-2 font-medium">#</th>
                    <th className="py-2 pr-4 font-medium">模型</th>
                    <th className="py-2 px-3 font-medium">使用工具</th>
                    <th className="py-2 px-3 text-right font-medium">请求数</th>
                    <th className="py-2 px-3 text-right font-medium">缓存命中</th>
                    <th className="py-2 px-3 text-right font-medium">Token</th>
                    <th className="py-2 pl-3 text-right font-medium">预估费用</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/45">
                  {sortedModels.map((m, idx) => {
                    const barRatio =
                      (metric === "cost" ? m.costCny : m.totalTokens) / maxModelVal;
                    const costShare = totals.costCny > 0 ? m.costCny / totals.costCny : 0;
                    return (
                      <tr
                        key={m.model}
                        onClick={() => setSelectedModel(m)}
                        className="cursor-pointer transition-colors hover:bg-secondary/50"
                        title="点击查看该模型详情与趋势"
                      >
                        <td className={`${cellPad} pr-2 text-muted-foreground num`}>{idx + 1}</td>
                        <td className={`${cellPad} pr-4`}>
                          <div className="flex items-center gap-2">
                            <ModelMark model={m.model} label={m.modelDisplay} size={15} />
                            <span className="font-medium text-foreground" title={m.model}>
                              {m.modelDisplay || m.model}
                            </span>
                            {m.inputCacheRead === 0 && m.inputOther > 2_000_000 ? (
                              <span
                                title="该模型原始日志未上报缓存读取，按全量输入计费，实际费用可能偏高"
                                className="rounded bg-warning/15 px-1 py-0.5 text-[10px] font-medium text-warning"
                              >
                                无缓存上报
                              </span>
                            ) : null}
                          </div>
                          <div className="mt-1 h-1 w-40 max-w-full overflow-hidden rounded-full bg-secondary/80">
                            <div
                              className="h-full rounded-full bg-primary/75"
                              style={{ width: `${Math.max(barRatio * 100, 1.5)}%` }}
                            />
                          </div>
                        </td>
                        <td className={`${cellPad} px-3`}>
                          <span className="inline-flex items-center gap-1.5">
                            {(m.tools ?? []).map((t) => (
                              <ProviderMark key={t} tool={t} size={15} />
                            ))}
                          </span>
                        </td>
                        <td className={`${cellPad} px-3 text-right text-muted-foreground num`}>
                          {fmtInt(m.requests)}
                        </td>
                        <td className={`${cellPad} px-3 text-right text-muted-foreground num`}>
                          {fmtPct(computeCacheHitRate(m))}
                        </td>
                        <td className={`${cellPad} px-3 text-right font-medium text-foreground num`}>
                          {fmtTokensCompact(m.totalTokens)}
                        </td>
                        <td className={`${cellPad} pl-3 text-right num`}>
                          <span className="font-medium text-foreground">
                            {fmtMoney(m.costCny, currency, fxRate)}
                          </span>
                          <span className="ml-1.5 text-[11px] text-muted-foreground">
                            {fmtPct(costShare)}
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )
        ) : detailTab === "limits" ? (
          quotaLoading && !quotaSnapshot ? (
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {[0, 1, 2].map((i) => (
                <div
                  key={i}
                  className="space-y-2.5 rounded-md border border-border/70 bg-background/60 p-3"
                >
                  <div className="skeleton h-4 w-28" />
                  <div className="skeleton h-2 w-full" />
                  <div className="skeleton h-2 w-3/4" />
                </div>
              ))}
            </div>
          ) : visibleQuotas.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-2 py-10 text-center text-xs text-muted-foreground">
              <span>暂无在首页显示的额度卡（可在额度页勾选“在首页显示”）</span>
              {onOpenQuota ? (
                <button
                  type="button"
                  onClick={onOpenQuota}
                  className="h-7 rounded-md border border-border/80 bg-card px-3 text-xs text-foreground hover:bg-secondary"
                >
                  前往额度页配置
                </button>
              ) : null}
            </div>
          ) : (
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {visibleQuotas.map((q) => (
                <div
                  key={`${q.provider}:${q.accountKey ?? "default"}`}
                  onClick={onOpenQuota}
                  className="cursor-pointer rounded-md border border-border/70 bg-background/60 p-3 transition-colors hover:bg-secondary/40"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <ProviderMark tool={q.tool} label={q.label} size={16} />
                      <span className="truncate font-medium text-foreground">{q.label}</span>
                    </div>
                    {q.planType ? (
                      <span className="shrink-0 rounded bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground">
                        {q.planType}
                      </span>
                    ) : null}
                  </div>
                  <div className="mt-2.5 space-y-2">
                    {q.windows.length === 0 ? (
                      <div className="text-[11px] text-muted-foreground">
                        {q.reason || "暂无窗口数据"}
                      </div>
                    ) : (
                      q.windows.slice(0, 3).map((w, idx) => {
                        const usedPct = clampQuotaPercent(w.usedPercent);
                        const remainingPct = 100 - usedPct;
                        const barColor =
                          remainingPct <= 20
                            ? "bg-destructive"
                            : remainingPct <= 50
                              ? "bg-warning"
                              : "bg-success";
                        return (
                          <div key={`${w.kind}:${w.label ?? ""}:${idx}`} className="space-y-1">
                            <div className="flex items-center justify-between text-[11px]">
                              <span className="text-muted-foreground">
                                {w.label || quotaWindowLabel(w.kind)}
                              </span>
                              <span className="font-medium text-foreground num">
                                剩余 {quotaPercent(remainingPct)}
                              </span>
                            </div>
                            <div className="h-1.5 w-full overflow-hidden rounded-full bg-secondary">
                              <div
                                className={`h-full rounded-full transition-all ${barColor}`}
                                style={{ width: `${remainingPct}%` }}
                              />
                            </div>
                          </div>
                        );
                      })
                    )}
                  </div>
                </div>
              ))}
            </div>
          )
        ) : sortedDaily.length === 0 ? (
          <div className="py-10 text-center text-xs text-muted-foreground">暂无按日统计记录</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-xs">
              <thead>
                <tr className="border-b border-border/70 text-left text-[11px] text-muted-foreground">
                  <th className="py-2 pr-4 font-medium">日期</th>
                  <th className="py-2 px-3 text-right font-medium">请求数</th>
                  <th className="py-2 px-3 text-right font-medium">新增输入</th>
                  <th className="py-2 px-3 text-right font-medium">缓存读取</th>
                  <th className="py-2 px-3 text-right font-medium">输出</th>
                  <th className="py-2 px-3 text-right font-medium">缓存命中</th>
                  <th className="py-2 px-3 text-right font-medium">总 Token</th>
                  <th className="py-2 pl-3 text-right font-medium">预估费用</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/45">
                {sortedDaily.map((d) => (
                  <tr
                    key={d.date}
                    onClick={() =>
                      onInspectRequests({
                        range: "custom",
                        day: d.date,
                        tool: toolsSel.length > 0 ? toolsSel.join(",") : undefined,
                      })
                    }
                    className="cursor-pointer transition-colors hover:bg-secondary/50"
                    title="点击查看当日请求明细"
                  >
                    <td className={`${cellPad} pr-4 font-medium text-foreground num`}>{d.date}</td>
                    <td className={`${cellPad} px-3 text-right text-muted-foreground num`}>
                      {fmtInt(d.requests)}
                    </td>
                    <td className={`${cellPad} px-3 text-right text-muted-foreground num`}>
                      {fmtTokensCompact(d.inputOther)}
                    </td>
                    <td className={`${cellPad} px-3 text-right text-muted-foreground num`}>
                      {fmtTokensCompact(d.inputCacheRead)}
                    </td>
                    <td className={`${cellPad} px-3 text-right text-muted-foreground num`}>
                      {fmtTokensCompact(d.output)}
                    </td>
                    <td className={`${cellPad} px-3 text-right text-muted-foreground num`}>
                      {fmtPct(computeCacheHitRate(d))}
                    </td>
                    <td className={`${cellPad} px-3 text-right font-medium text-foreground num`}>
                      {fmtTokensCompact(d.totalTokens)}
                    </td>
                    <td className={`${cellPad} pl-3 text-right font-medium text-foreground num`}>
                      {fmtMoney(d.costCny, currency, fxRate)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {selectedModel ? (
        <ModelDetailModal
          model={selectedModel}
          baseFilter={modelModalFilter}
          currency={currency}
          fxRate={fxRate}
          onClose={() => setSelectedModel(null)}
          onInspectRequests={() =>
            onInspectRequests({
              range,
              from: range === "custom" ? customFrom : undefined,
              to: range === "custom" ? customTo : undefined,
              device,
              day: undefined,
              tool: toolsSel.length > 0 ? toolsSel.join(",") : undefined,
              model: selectedModel.model,
            })
          }
        />
      ) : null}
    </div>
  );
}

function KpiCard({
  label,
  value,
  sub,
  accent,
  loading,
}: {
  label: string;
  value: string;
  sub: string;
  accent?: string;
  loading?: boolean;
}) {
  return (
    <div className="rounded-lg border border-border/65 bg-card/75 px-3.5 py-3 shadow-card">
      <div className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
        {accent ? (
          <span className="h-2 w-2 rounded-full" style={{ backgroundColor: accent }} />
        ) : null}
        <span>{label}</span>
      </div>
      {loading ? (
        <div className="mt-2 space-y-1.5">
          <div className="skeleton h-6 w-20" />
          <div className="skeleton h-3 w-24" />
        </div>
      ) : (
        <>
          <div className="mt-1.5 text-lg font-semibold text-foreground num">{value}</div>
          <div className="mt-0.5 truncate text-[11px] text-muted-foreground num">{sub}</div>
        </>
      )}
    </div>
  );
}
