import { memo, useMemo, useState } from "react";
import type { Currency, MetricMode, TrendMetricMode, UsageQueryResponse } from "../../types";
import { unpricedNote } from "../../lib/format";
import { SegmentedTabs } from "../SegmentedControl";
import { PerformanceTrendChart } from "../PerformanceTrendChart";
import { TrendAreaChart } from "../TrendAreaChart";

export type TrendDimension = "tool" | "model";

const TREND_DIM_OPTIONS: readonly { value: TrendDimension; label: string }[] = [
  { value: "tool", label: "按工具" },
  { value: "model", label: "按模型" },
];

const METRIC_OPTIONS: readonly { value: TrendMetricMode; label: string }[] = [
  { value: "tokens", label: "Token" },
  { value: "cost", label: "费用" },
  { value: "speed", label: "Tok/s" },
  { value: "ttft", label: "首字" },
  { value: "cache", label: "缓存" },
];

interface UsageTrendAndRankingProps {
  data: UsageQueryResponse | null;
  scopeKey: string;
  range: string;
  metric: MetricMode;
  onChangeMetric: (next: MetricMode) => void;
  trendDim: TrendDimension;
  onChangeTrendDim: (next: TrendDimension) => void;
  currency: Currency;
  fxRate: number;
  loading: boolean;
  onSelectDay: (date: string) => void;
  onSelectBucket: (bucket: { from: number; to: number; label: string }) => void;
}

export const UsageTrendAndRanking = memo(function UsageTrendAndRanking({
  data,
  scopeKey,
  range,
  metric,
  onChangeMetric,
  trendDim,
  onChangeTrendDim,
  currency,
  fxRate,
  loading,
  onSelectDay,
  onSelectBucket,
}: UsageTrendAndRankingProps) {
  const [rateMetric, setRateMetric] = useState<"speed" | "ttft" | "cache" | null>(null);
  const activeMetric: TrendMetricMode = rateMetric ?? metric;

  const handleTrendMetricChange = (next: TrendMetricMode) => {
    if (next === "tokens" || next === "cost") {
      setRateMetric(null);
      onChangeMetric(next);
    } else {
      setRateMetric(next);
    }
  };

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

  const baseTrendSubtitle =
    trendBundle.granularity === "1h"
      ? "按 1 小时聚合（点击时段筛选下方日志）"
      : trendBundle.granularity === "2h"
        ? "按 2 小时聚合（点击时段筛选下方日志）"
        : trendBundle.granularity === "3h"
          ? "按 3 小时聚合（点击时段筛选下方日志）"
          : "按日聚合（点击日期筛选下方明细）";
  const unpricedCount = data?.totals?.unpricedRequests ?? 0;
  const trendSubtitle =
    metric === "cost" && unpricedCount > 0
      ? `${baseTrendSubtitle} · ${unpricedNote(unpricedCount)}`
      : baseTrendSubtitle;

  const headerActions = (
    <div className="flex flex-wrap items-center gap-1.5">
      <SegmentedTabs<TrendMetricMode>
        ariaLabel="趋势指标"
        value={activeMetric}
        onChange={handleTrendMetricChange}
        options={METRIC_OPTIONS}
      />
      <SegmentedTabs
        ariaLabel="趋势维度"
        value={trendDim}
        onChange={onChangeTrendDim}
        options={TREND_DIM_OPTIONS}
      />
    </div>
  );

  const handlePointClick = (idx: number, rawDate?: string) => {
    if (trendBundle.granularity === "1d" && rawDate) {
      onSelectDay(rawDate);
    } else if (trendBundle.bucketStarts?.[idx] != null) {
      const from = trendBundle.bucketStarts[idx]!;
      const to = from + trendBundle.bucketMs;
      const label = trendBundle.labels[idx] ?? "";
      onSelectBucket({ from, to, label });
    }
  };

  const perfBundle = useMemo(() => {
    const pt = data?.perfTrend;
    if (pt && pt.labels.length > 0) {
      return {
        granularity: pt.granularity,
        bucketMs: pt.bucketMs,
        labels: pt.labels,
        rawDates: pt.rawDates,
        bucketStarts: pt.bucketStarts,
        series: trendDim === "model" ? pt.byModel : pt.byTool,
      };
    }
    return trendBundle;
  }, [data?.perfTrend, trendDim, trendBundle]);

  const handlePerfPointClick = (idx: number, rawDate?: string) => {
    if (perfBundle.granularity === "1d" && rawDate) {
      onSelectDay(rawDate);
    } else if (perfBundle.bucketStarts?.[idx] != null) {
      const from = perfBundle.bucketStarts[idx]!;
      const to = from + perfBundle.bucketMs;
      const label = perfBundle.labels[idx] ?? "";
      onSelectBucket({ from, to, label });
    }
  };

  return (
    <section className="tp-well min-w-0 p-4">
      {rateMetric ? (
        <PerformanceTrendChart
          metric={rateMetric}
          headerActions={headerActions}
          labels={perfBundle.labels}
          rawDates={perfBundle.rawDates}
          granularity={perfBundle.granularity}
          series={perfBundle.series}
          height={232}
          loading={loading && !data}
          pointClickHint={
            perfBundle.granularity === "1d" ? "点击筛选该日明细" : `按 ${perfBundle.granularity} 聚合 · 点击筛选该时段请求日志`
          }
          onPointClick={handlePerfPointClick}
        />
      ) : (
        <TrendAreaChart
          title="用量趋势"
          subtitle={trendSubtitle}
          headerActions={headerActions}
          labels={trendBundle.labels}
          rawDates={trendBundle.rawDates}
          bucketStarts={trendBundle.bucketStarts}
          scopeKey={scopeKey}
          range={range}
          dimension={trendDim}
          granularity={
            trendBundle.granularity === "1h" ||
            trendBundle.granularity === "2h" ||
            trendBundle.granularity === "3h"
              ? trendBundle.granularity
              : "1d"
          }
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
          onPointClick={handlePointClick}
        />
      )}
    </section>
  );
});
