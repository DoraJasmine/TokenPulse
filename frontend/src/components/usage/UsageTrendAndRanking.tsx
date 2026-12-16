import { useMemo } from "react";
import type {
  Currency,
  MetricMode,
  ModelRow,
  ToolRow,
  Totals,
  UsageQueryResponse,
} from "../../types";
import {
  computeCacheHitRate,
  fmtInt,
  fmtMoney,
  fmtPct,
  fmtTokensCompact,
  toolColor,
} from "../../lib/format";
import { rankUsageRows } from "../../lib/visualStats";
import { ModelMark } from "../ModelMark";
import { ProviderMark } from "../ProviderMark";
import { SegmentedTabs } from "../SegmentedControl";
import { TrendAreaChart } from "../TrendAreaChart";

export type TrendDimension = "tool" | "model";

const TREND_DIM_OPTIONS: readonly { value: TrendDimension; label: string }[] = [
  { value: "tool", label: "按工具" },
  { value: "model", label: "按模型" },
];

interface UsageTrendAndRankingProps {
  data: UsageQueryResponse | null;
  totals: Totals;
  metric: MetricMode;
  trendDim: TrendDimension;
  onChangeTrendDim: (next: TrendDimension) => void;
  toolsSel: string[];
  onToggleTool: (toolId: string) => void;
  onSelectModel: (model: ModelRow) => void;
  sessionByTool?: Record<string, number>;
  sessionLabel: string;
  currency: Currency;
  fxRate: number;
  loading: boolean;
  onSelectDay: (date: string) => void;
  onSelectBucket: (bucket: { from: number; to: number; label: string }) => void;
}

export function UsageTrendAndRanking({
  data,
  totals,
  metric,
  trendDim,
  onChangeTrendDim,
  toolsSel,
  onToggleTool,
  onSelectModel,
  sessionByTool,
  sessionLabel,
  currency,
  fxRate,
  loading,
  onSelectDay,
  onSelectBucket,
}: UsageTrendAndRankingProps) {
  const rankedTools = useMemo(
    () => rankUsageRows<ToolRow>(data?.tools ?? [], totals, metric),
    [data?.tools, totals, metric],
  );
  const rankedModels = useMemo(
    () => rankUsageRows<ModelRow>(data?.models ?? [], totals, metric),
    [data?.models, totals, metric],
  );

  const trendBundle = useMemo(() => {
    const trend = data?.trend;
    if (trend && trend.labels.length > 0) {
      return {
        granularity: trend.granularity,
        bucketMs: trend.bucketMs,
        labels: trend.labels,
        rawDates: trend.rawDates,
        bucketStarts: trend.bucketStarts,
        begunHours: trend.begunHours,
        hourAverage: trend.hourAverage,
        hourAverageCost: trend.hourAverageCost,
        series: trendDim === "model" ? trend.byModel : trend.byTool,
      };
    }
    const src = trendDim === "model" ? data?.dailyByModel : data?.dailyByTool;
    const allDates = src?.dates ?? [];
    const sliceStart = Math.max(0, allDates.length - 90);
    const rawDates = allDates.slice(sliceStart);
    const series = (src?.series ?? []).map((s) => ({
      ...s,
      values: s.values.slice(sliceStart),
      valuesCost: s.valuesCost.slice(sliceStart),
    }));
    return {
      granularity: "1d" as const,
      bucketMs: 86_400_000,
      labels: rawDates.map((d) => d.slice(5)),
      rawDates,
      bucketStarts: undefined,
      begunHours: undefined,
      hourAverage: undefined,
      hourAverageCost: undefined,
      series,
    };
  }, [data, trendDim]);

  const trendSubtitle =
    trendBundle.granularity === "1h"
      ? "按 1 小时聚合（点击时段筛选下方日志）"
      : trendBundle.granularity === "2h"
        ? "按 2 小时聚合（点击时段筛选下方日志）"
        : trendBundle.granularity === "3h"
          ? "按 3 小时聚合（点击时段筛选下方日志）"
          : "按日聚合（点击日期筛选下方明细）";

  return (
    <div className="tp-usage-analysis grid grid-cols-1 items-start gap-4">
      <section className="tp-well min-w-0 p-4">
        <TrendAreaChart
          title="用量趋势"
          subtitle={trendSubtitle}
          headerActions={
            <SegmentedTabs
              ariaLabel="趋势与排行维度"
              value={trendDim}
              onChange={onChangeTrendDim}
              options={TREND_DIM_OPTIONS}
            />
          }
          labels={trendBundle.labels}
          rawDates={trendBundle.rawDates}
          granularity={trendBundle.granularity}
          begunHours={trendBundle.begunHours}
          hourAverage={trendBundle.hourAverage}
          hourAverageCost={trendBundle.hourAverageCost}
          series={trendBundle.series}
          metric={metric}
          currency={currency}
          fxRate={fxRate}
          height={216}
          loading={loading && !data}
          pointClickHint={
            trendBundle.granularity === "1d" ? "点击筛选该日明细" : "点击筛选该时段请求日志"
          }
          onPointClick={(idx, rawDate) => {
            if (trendBundle.granularity === "1d" && rawDate) {
              onSelectDay(rawDate);
            } else if (trendBundle.bucketStarts?.[idx] != null) {
              const from = trendBundle.bucketStarts[idx]!;
              const to = from + trendBundle.bucketMs;
              const label = trendBundle.labels[idx] ?? "";
              onSelectBucket({ from, to, label });
            }
          }}
        />
      </section>

      <section className="tp-well min-w-0 p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h3 className="t-label">
            {trendDim === "tool" ? "工具贡献排行" : "模型贡献排行"}
          </h3>
          <span className="t-caption">
            {trendDim === "tool" ? "点击筛选单个工具" : "点击查看模型详情"}
          </span>
        </div>

        {loading && !data ? (
          <div className="space-y-2.5">
            <div className="skeleton h-10 w-full" />
            <div className="skeleton h-10 w-full" />
            <div className="skeleton h-10 w-full" />
          </div>
        ) : trendDim === "tool" ? (
          rankedTools.length === 0 ? (
            <div className="py-8 text-center text-xs text-muted-foreground">
              所选范围内暂无工具用量
            </div>
          ) : (
            <div className="max-h-[268px] space-y-1 overflow-y-auto pr-1">
              {rankedTools.map(({ row, share }) => {
                const active = toolsSel.length === 1 && toolsSel[0] === row.tool;
                const toolSessions = sessionByTool?.[row.tool] ?? 0;
                return (
                  <button
                    key={row.tool}
                    type="button"
                    aria-pressed={active}
                    onClick={() => onToggleTool(row.tool)}
                    className={`block w-full rounded-lg px-2 py-1.5 text-left transition-colors ${
                      active
                        ? "bg-primary/[0.12] ring-1 ring-inset ring-primary/40"
                        : "hover:bg-secondary/60"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="flex min-w-0 items-center gap-2 font-medium text-foreground">
                        <ProviderMark tool={row.tool} label={row.label} size={15} />
                        <span className="truncate">{row.label}</span>
                      </span>
                      <span className="num shrink-0 font-semibold text-foreground">
                        {metric === "cost"
                          ? fmtMoney(row.costCny, currency, fxRate)
                          : fmtTokensCompact(row.totalTokens)}
                      </span>
                    </div>
                    <div className="tp-well-sub mt-1.5 h-[3px] w-full overflow-hidden rounded-full">
                      <div
                        className="h-full rounded-full transition-[width] duration-300"
                        style={{
                          width: `${Math.max(share * 100, share > 0 ? 1.5 : 0)}%`,
                          backgroundColor: toolColor(row.tool),
                        }}
                      />
                    </div>
                    <div className="t-micro num mt-1 flex items-center justify-between gap-2">
                      <span className="truncate">
                        {fmtPct(share)} · {fmtInt(row.requests)} 请求
                        {toolSessions > 0 ? ` · ${fmtInt(toolSessions)} ${sessionLabel}` : ""}
                      </span>
                      <span className="shrink-0">缓存 {fmtPct(computeCacheHitRate(row))}</span>
                    </div>
                  </button>
                );
              })}
            </div>
          )
        ) : rankedModels.length === 0 ? (
          <div className="py-8 text-center text-xs text-muted-foreground">
            所选范围内暂无模型用量
          </div>
        ) : (
          <div className="max-h-[268px] space-y-1 overflow-y-auto pr-1">
            {rankedModels.slice(0, 12).map(({ row, share }) => (
              <button
                key={row.model}
                type="button"
                onClick={() => onSelectModel(row)}
                className="block w-full rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-secondary/60"
              >
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="flex min-w-0 items-center gap-2 font-medium text-foreground">
                    <ModelMark model={row.model} label={row.modelDisplay} size={14} />
                    <span className="truncate" title={row.model}>
                      {row.modelDisplay || row.model}
                    </span>
                  </span>
                  <span className="num shrink-0 font-semibold text-foreground">
                    {metric === "cost"
                      ? fmtMoney(row.costCny, currency, fxRate)
                      : fmtTokensCompact(row.totalTokens)}
                  </span>
                </div>
                <div className="tp-well-sub mt-1.5 h-[3px] w-full overflow-hidden rounded-full">
                  <div
                    className="h-full rounded-full bg-primary/75 transition-[width] duration-300"
                    style={{ width: `${Math.max(share * 100, share > 0 ? 1.5 : 0)}%` }}
                  />
                </div>
                <div className="t-micro num mt-1 flex items-center justify-between gap-2">
                  <span className="truncate">
                    {fmtPct(share)} · {fmtInt(row.requests)} 请求
                  </span>
                  <span className="shrink-0">缓存 {fmtPct(computeCacheHitRate(row))}</span>
                </div>
              </button>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
