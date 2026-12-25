import { quotaPercent, type QuotaHours, type QuotaSample } from "../../lib/quota";
import type { ChangeEventRow, QuotaSampleSummary } from "../../lib/quotaTrend";
import { QuotaRecentChanges } from "./QuotaRecordsSection";
import { QuotaTrend } from "./QuotaTrend";
import { QuotaLoadError, type METRIC_MODES } from "./quotaShared";

/**
 * Body of the expanded quota trend card: the chart is the primary pane, the side pane carries
 * the 4 period KPIs and a scrollable list of recent changes. At wide container widths the two
 * panes sit side by side (chart keeps a comfortable aspect ratio); below that they stack.
 */
export function QuotaTrendPanel({
  metric,
  hours,
  samples,
  fetchedAt,
  summary,
  changeEvents,
  recordsOpen,
  onToggleRecords,
  loading,
  error,
  retry,
  windowKind,
}: {
  metric: (typeof METRIC_MODES)[number]["value"];
  hours: QuotaHours;
  samples: QuotaSample[] | null;
  fetchedAt: number | null;
  summary: QuotaSampleSummary | null;
  changeEvents: readonly ChangeEventRow[];
  recordsOpen: boolean;
  onToggleRecords: () => void;
  loading: boolean;
  error: string | null;
  retry: () => void;
  windowKind?: string;
}) {
  const latest = summary
    ? metric === "remaining"
      ? summary.latestRemaining
      : summary.latestUsed
    : null;

  return (
    <div className="tp-qdetail-body">
      <div className="tp-qdetail-main min-w-0">
        {error ? (
          <div className="mb-3">
            <QuotaLoadError message={error} retry={retry} />
          </div>
        ) : null}
        {samples && fetchedAt != null ? (
          <QuotaTrend
            samples={samples}
            hours={hours}
            now={fetchedAt}
            metric={metric}
            windowKind={windowKind}
          />
        ) : loading ? (
          <div className="tp-qtrend-empty grid place-items-center">
            <span className="t-caption">正在加载采样…</span>
          </div>
        ) : null}
      </div>

      <aside className="tp-qdetail-side" aria-label="本时段额度摘要与近期变化">
        <dl className="tp-qdetail-kpis">
          <div className="tp-qdetail-kpi">
            <dt className="t-caption">{metric === "remaining" ? "最新剩余" : "最新已用"}</dt>
            <dd className="t-display mt-0.5">{latest != null ? quotaPercent(latest) : "—"}</dd>
          </div>
          <div className="tp-qdetail-kpi">
            <dt className="t-caption">时段累计消耗</dt>
            <dd className="t-metric num mt-1 text-foreground">
              {summary ? `+${quotaPercent(summary.totalConsumed)}` : "—"}
            </dd>
          </div>
          <div className="tp-qdetail-kpi">
            <dt className="t-caption">消耗变化</dt>
            <dd className="t-metric num mt-1 text-foreground">
              {summary ? (
                <>
                  {summary.changes}
                  <span className="t-micro ml-1 font-normal">次</span>
                </>
              ) : (
                "—"
              )}
            </dd>
          </div>
          <div className="tp-qdetail-kpi">
            <dt className="t-caption">重置 / 采样</dt>
            <dd className="t-metric num mt-1 text-foreground">
              {summary ? (
                <>
                  {summary.resets} / {summary.sampleCount}
                  <span className="t-micro ml-1 font-normal">点</span>
                </>
              ) : (
                "—"
              )}
            </dd>
          </div>
        </dl>

        <QuotaRecentChanges
          changeEvents={changeEvents}
          sampleCount={samples?.length ?? 0}
          recordsOpen={recordsOpen}
          onToggleRecords={onToggleRecords}
        />
      </aside>
    </div>
  );
}
