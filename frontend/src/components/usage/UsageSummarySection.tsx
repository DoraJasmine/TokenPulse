import { useMemo } from "react";
import type { Currency, RangePreset, UsageQueryResponse } from "../../types";
import {
  computeCacheHitRate,
  fmtInt,
  fmtLatency,
  fmtMoney,
  fmtPct,
  fmtSpeed,
  fmtTokensCompact,
  toolColor,
} from "../../lib/format";
import { computeCardPaceMetrics, computeComparison } from "../../lib/visualStats";
import { ActivityHeatmap } from "../ActivityHeatmap";
import { HoverCard } from "../HoverCard";
import { ProviderMark } from "../ProviderMark";
import { TokenShareBar } from "../TokenShareBar";

interface UsageSummarySectionProps {
  data: UsageQueryResponse | null;
  heatmapData: UsageQueryResponse | null;
  range: RangePreset;
  rangeDisplayLabel: string;
  toolsSel: string[];
  onToggleTool: (toolId: string) => void;
  totalSessions: number;
  sessionByTool?: Record<string, number>;
  sessionLabel: string;
  currency: Currency;
  fxRate: number;
  loading: boolean;
  selectedDay: string | null;
  onSelectDay: (date: string | null) => void;
}

export function UsageSummarySection({
  data,
  heatmapData,
  range,
  rangeDisplayLabel,
  toolsSel,
  onToggleTool,
  totalSessions,
  sessionByTool,
  sessionLabel,
  currency,
  fxRate,
  loading,
  selectedDay,
  onSelectDay,
}: UsageSummarySectionProps) {
  const totals = data?.totals;
  const totalTokens = totals?.totalTokens ?? 0;
  const costCny = totals?.costCny ?? 0;
  const cacheSavedCny = totals?.cacheSavedCny ?? 0;
  const requests = totals?.requests ?? 0;
  const cacheRate = totals ? computeCacheHitRate(totals) : 0;

  const pace = useMemo(
    () =>
      data
        ? computeCardPaceMetrics({
            range,
            totals: data.totals,
            daily: data.daily,
            trend: data.trend,
          })
        : null,
    [data, range],
  );

  const comparison = useMemo(() => {
    if (!totals || !data?.previousTotals) return null;
    return computeComparison({
      current: totals.totalTokens,
      previous: data.previousTotals.totalTokens,
      range,
      compareMode: data.compareMode,
      compareUntil: data.compareUntil,
    });
  }, [totals, data?.previousTotals, data?.compareMode, data?.compareUntil, range]);

  const rankedTools = useMemo(
    () =>
      [...(data?.tools ?? [])]
        .filter((r) => r.totalTokens > 0 || r.costCny > 0 || r.credits > 0)
        .sort((a, b) => b.totalTokens - a.totalTokens),
    [data?.tools],
  );

  const showRangeCaption =
    range === "7d" || range === "14d" || range === "30d" || range === "all" || range === "custom";

  return (
    <section className="tp-well p-4" aria-label="用量概况与 90 天活动">
      <div className="tp-usage-summary">
        <div className="tp-summary-left flex min-w-0 flex-col gap-4">
          <div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-baseline gap-2">
                <h2 className="text-[13px] font-semibold text-foreground">用量概况</h2>
                {showRangeCaption ? (
                  <span className="t-caption num">{rangeDisplayLabel}</span>
                ) : null}
              </div>
              {pace && pace.activeCount > 0 ? (
                <span className="t-caption num">
                  {pace.unitLabel}均值{" "}
                  <strong className="font-medium text-foreground">
                    {pace.tokensPerActive != null ? fmtTokensCompact(pace.tokensPerActive) : "—"}
                  </strong>
                </span>
              ) : null}
            </div>

            <div className="mt-2.5 flex flex-wrap items-baseline gap-2">
              {loading && !data ? (
                <span className="skeleton inline-block h-8 w-40" />
              ) : (
                <>
                  <span className="num text-[32px] font-semibold leading-none tracking-[-0.03em] text-foreground">
                    {fmtTokensCompact(totalTokens)}
                  </span>
                  <span className="text-[12px] font-medium text-muted-foreground">Token</span>
                </>
              )}

              {comparison && comparison.deltaText ? (
                <span
                  title={comparison.detail ?? comparison.prefix}
                  className={`num self-center rounded-full px-[7px] py-[2px] text-[11px] font-semibold ${
                    comparison.direction === "up"
                      ? "bg-warning/15 text-warning"
                      : comparison.direction === "down"
                        ? "bg-success/15 text-success"
                        : "bg-secondary text-muted-foreground"
                  }`}
                >
                  {comparison.direction === "up"
                    ? "▲"
                    : comparison.direction === "down"
                      ? "▼"
                      : "—"}{" "}
                  {comparison.deltaText.replace(/^[+-]/, "")}
                </span>
              ) : null}
            </div>
          </div>

          <div className="tp-summary-stats">
            <div className="tp-summary-stat">
              <HoverCard
                trigger={
                  <div className="min-w-0 cursor-default">
                    <div className="t-caption">估算费用</div>
                    <div className="t-metric num mt-0.5 truncate text-foreground">
                      {fmtMoney(costCny, currency, fxRate)}
                    </div>
                  </div>
                }
                content={
                  <dl className="num grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-[11px]">
                    <dt className="text-muted-foreground">估算费用</dt>
                    <dd className="text-right font-medium text-foreground">
                      {fmtMoney(costCny, currency, fxRate)}
                    </dd>
                    <dt className="text-muted-foreground">缓存节省</dt>
                    <dd className="text-right font-medium text-success">
                      {fmtMoney(cacheSavedCny, currency, fxRate)}
                    </dd>
                    <dt className="text-muted-foreground">总 Token</dt>
                    <dd className="text-right text-foreground">{fmtInt(totalTokens)}</dd>
                    {pace && pace.activeCount > 0 ? (
                      <>
                        <dt className="text-muted-foreground">{pace.unitLabel}费用</dt>
                        <dd className="text-right text-foreground">
                          {fmtMoney(costCny / pace.activeCount, currency, fxRate)}
                        </dd>
                      </>
                    ) : null}
                  </dl>
                }
              />
            </div>

            <div className="tp-summary-stat">
              <HoverCard
                trigger={
                  <div className="min-w-0 cursor-default">
                    <div className="t-caption">请求</div>
                    <div className="t-metric num mt-0.5 truncate text-foreground">
                      {fmtInt(requests)}
                      {totalSessions > 0 ? (
                        <span className="t-micro ml-1 font-normal">
                          {fmtInt(totalSessions)} {sessionLabel}
                        </span>
                      ) : null}
                    </div>
                  </div>
                }
                content={
                  <dl className="num grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-[11px]">
                    <dt className="text-muted-foreground">请求次数</dt>
                    <dd className="text-right font-medium text-foreground">{fmtInt(requests)}</dd>
                    <dt className="text-muted-foreground">{sessionLabel}数</dt>
                    <dd className="text-right text-foreground">{fmtInt(totalSessions)}</dd>
                    <dt className="text-muted-foreground">平均速度</dt>
                    <dd className="text-right text-foreground">{fmtSpeed(totals?.avgSpeed)}</dd>
                    <dt className="text-muted-foreground">平均 TTFT</dt>
                    <dd className="text-right text-foreground">
                      {fmtLatency(totals?.avgTtftMs, totals?.avgTtftApprox)}
                    </dd>
                  </dl>
                }
              />
            </div>

            <div className="tp-summary-stat">
              <HoverCard
                trigger={
                  <div className="min-w-0 cursor-default">
                    <div className="t-caption">缓存命中</div>
                    <div className="t-metric num mt-0.5 truncate text-foreground">
                      {fmtPct(cacheRate)}
                      {cacheSavedCny > 0 ? (
                        <span className="t-micro ml-1 font-normal text-success">
                          省 {fmtMoney(cacheSavedCny, currency, fxRate)}
                        </span>
                      ) : null}
                    </div>
                  </div>
                }
                content={
                  <dl className="num grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-[11px]">
                    <dt className="text-muted-foreground">缓存命中率</dt>
                    <dd className="text-right font-medium text-foreground">{fmtPct(cacheRate)}</dd>
                    <dt className="text-muted-foreground">缓存节省</dt>
                    <dd className="text-right font-medium text-success">
                      {fmtMoney(cacheSavedCny, currency, fxRate)}
                    </dd>
                    <dt className="text-muted-foreground">缓存读取</dt>
                    <dd className="text-right text-foreground">
                      {fmtTokensCompact(totals?.inputCacheRead ?? 0)}
                    </dd>
                    <dt className="text-muted-foreground">缓存写入</dt>
                    <dd className="text-right text-foreground">
                      {fmtTokensCompact(totals?.inputCacheCreation ?? 0)}
                    </dd>
                    <dt className="text-muted-foreground">新增输入</dt>
                    <dd className="text-right text-foreground">
                      {fmtTokensCompact(totals?.inputOther ?? 0)}
                    </dd>
                  </dl>
                }
              />
            </div>

            <div className="tp-summary-stat">
              <HoverCard
                trigger={
                  <div className="min-w-0 cursor-default">
                    <div className="t-caption">单次均值</div>
                    <div className="t-metric num mt-0.5 truncate text-foreground">
                      {pace?.tokensPerRequest != null
                        ? fmtTokensCompact(pace.tokensPerRequest)
                        : "—"}
                      <span className="t-micro ml-1 font-normal">/ 请求</span>
                    </div>
                  </div>
                }
                content={
                  <dl className="num grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-[11px]">
                    <dt className="text-muted-foreground">平均 Token / 请求</dt>
                    <dd className="text-right font-medium text-foreground">
                      {pace?.tokensPerRequest != null
                        ? fmtTokensCompact(pace.tokensPerRequest)
                        : "—"}
                    </dd>
                    <dt className="text-muted-foreground">总输出 Token</dt>
                    <dd className="text-right text-foreground">
                      {fmtTokensCompact(totals?.output ?? 0)}
                    </dd>
                    <dt className="text-muted-foreground">输出占比</dt>
                    <dd className="text-right text-foreground">
                      {totalTokens > 0 ? fmtPct((totals?.output ?? 0) / totalTokens) : "—"}
                    </dd>
                  </dl>
                }
              />
            </div>
          </div>

          {totals ? <TokenShareBar totals={totals} variant="compact" /> : null}

          {rankedTools.length > 0 ? (
            <div className="min-w-0 border-t border-border/50 pt-3">
              <div className="mb-1.5 flex items-center justify-between gap-2">
                <span className="t-label text-[12px]">各工具贡献</span>
                <span className="t-micro">点击筛选单个工具</span>
              </div>
              <div className="-mx-2 grid grid-cols-[repeat(auto-fill,minmax(min(100%,215px),1fr))] gap-x-5 gap-y-1">
                {rankedTools.map((row) => {
                  const share = totalTokens > 0 ? row.totalTokens / totalTokens : 0;
                  const active = toolsSel.length === 1 && toolsSel[0] === row.tool;
                  const toolSessions = sessionByTool?.[row.tool] ?? 0;
                  const caption = `${fmtPct(share)} · ${fmtMoney(row.costCny, currency, fxRate)} · ${fmtInt(row.requests)} 请求 · 缓存 ${fmtPct(computeCacheHitRate(row))}`;
                  return (
                    <button
                      key={row.tool}
                      type="button"
                      aria-pressed={active}
                      onClick={() => onToggleTool(row.tool)}
                      className={`min-w-0 rounded-lg px-2 py-1.5 text-left transition-colors ${
                        active
                          ? "bg-primary/[0.12] ring-1 ring-inset ring-primary/40"
                          : "hover:bg-foreground/[0.045]"
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <ProviderMark tool={row.tool} label={row.label} size={15} />
                          <span className="truncate text-[12.5px] font-medium text-foreground">
                            {row.label}
                          </span>
                          {toolSessions > 0 ? (
                            <span className="num whitespace-nowrap text-[11px] text-muted-foreground">
                              {fmtInt(toolSessions)} {sessionLabel}
                            </span>
                          ) : null}
                        </div>
                        <span className="num whitespace-nowrap text-[12.5px] font-semibold text-foreground">
                          {fmtTokensCompact(row.totalTokens)}
                        </span>
                      </div>
                      <div className="tp-well-sub my-1.5 h-[3px] w-full overflow-hidden rounded-full">
                        <div
                          className="h-full rounded-full transition-[width] duration-300"
                          style={{
                            width: `${share * 100}%`,
                            minWidth: share > 0 ? "3px" : undefined,
                            backgroundColor: toolColor(row.tool),
                          }}
                        />
                      </div>
                      <div className="t-micro num truncate" title={caption}>
                        {caption}
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          ) : !loading ? (
            <div className="py-4 text-center text-xs text-muted-foreground">
              所选范围内暂无工具用量记录
            </div>
          ) : null}
        </div>

        <div id="usage-heatmap" className="tp-usage-heatmap scroll-mt-16">
          <ActivityHeatmap
            daily={heatmapData?.daily ?? []}
            days={90}
            currency={currency}
            fxRate={fxRate}
            selectedDate={selectedDay}
            onSelectDate={onSelectDay}
          />
        </div>
      </div>
    </section>
  );
}
