import { SegmentedTabs } from "../SegmentedControl";
import { quotaPercent, type QuotaHours, type QuotaSample } from "../../lib/quota";
import type { QuotaSampleSummary } from "../../lib/quotaTrend";
import { QuotaTrend } from "./QuotaTrend";
import { METRIC_MODES, QuotaLoadError, TREND_RANGES } from "./quotaShared";

export function QuotaTrendPanel({
  metric,
  onMetricChange,
  range,
  onRangeChange,
  hours,
  samples,
  fetchedAt,
  summary,
  loading,
  error,
  retry,
}: {
  metric: (typeof METRIC_MODES)[number]["value"];
  onMetricChange: (next: (typeof METRIC_MODES)[number]["value"]) => void;
  range: (typeof TREND_RANGES)[number]["value"];
  onRangeChange: (next: (typeof TREND_RANGES)[number]["value"]) => void;
  hours: QuotaHours;
  samples: QuotaSample[] | null;
  fetchedAt: number | null;
  summary: QuotaSampleSummary | null;
  loading: boolean;
  error: string | null;
  retry: () => void;
}) {
  return (
    <section className="min-w-0 space-y-4" aria-label="额度变化趋势">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-[13px] font-semibold text-foreground">额度变化趋势</h3>
        <div className="flex flex-wrap items-center gap-2">
          <SegmentedTabs value={metric} onChange={onMetricChange} options={METRIC_MODES} />
          <SegmentedTabs value={range} onChange={onRangeChange} options={TREND_RANGES} />
        </div>
      </div>

      {error && <QuotaLoadError message={error} retry={retry} />}
      {loading && !samples && <p className="t-caption">正在加载采样…</p>}

      {summary ? (
        <dl className="tp-qdetail-kpis">
          <div className="tp-qdetail-kpi">
            <dt className="t-micro">{metric === "remaining" ? "最新剩余" : "最新已用"}</dt>
            <dd className="num mt-0.5 text-[18px] font-semibold leading-tight text-foreground">
              {quotaPercent(metric === "remaining" ? summary.latestRemaining : summary.latestUsed)}
            </dd>
          </div>
          <div className="tp-qdetail-kpi">
            <dt className="t-micro">时段累计消耗</dt>
            <dd className="num mt-0.5 text-[15px] font-semibold leading-tight text-foreground">
              +{quotaPercent(summary.totalConsumed)}
            </dd>
          </div>
          <div className="tp-qdetail-kpi">
            <dt className="t-micro">消耗变化</dt>
            <dd className="num mt-0.5 text-[15px] font-semibold leading-tight text-foreground">
              {summary.changes} 次
            </dd>
          </div>
          <div className="tp-qdetail-kpi">
            <dt className="t-micro">重置 / 采样</dt>
            <dd className="num mt-0.5 text-[15px] font-semibold leading-tight text-foreground">
              {summary.resets} / {summary.sampleCount} 点
            </dd>
          </div>
        </dl>
      ) : null}

      {samples && fetchedAt != null ? (
        <QuotaTrend samples={samples} hours={hours} now={fetchedAt} metric={metric} />
      ) : null}
    </section>
  );
}
