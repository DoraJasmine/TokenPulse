import { useMemo, useState, type ReactNode } from "react";
import type { Currency, ModelRow, RangePreset, ToolRow, UsageQueryResponse } from "../../types";
import {
  computeCacheHitRate,
  fmtInt,
  fmtLatency,
  fmtMoney,
  fmtPct,
  fmtSpeed,
  fmtTokensCompact,
  isUnpriced,
  toolColor,
  unpricedNote,
} from "../../lib/format";
import { resolveHeatHighlight } from "../../lib/heatmapStats";
import { resolveModelFamily } from "../../lib/modelIdentity";
import { computeCardPaceMetrics, computeComparison, buildKpiSparklines } from "../../lib/visualStats";
import { ActivityHeatmap } from "../ActivityHeatmap";
import { AnimatedCollapse } from "../AnimatedCollapse";
import { EmptyState } from "../EmptyState";
import { HoverCard } from "../HoverCard";
import { ModelMark } from "../ModelMark";
import { ProviderMark } from "../ProviderMark";
import { middleTruncateText } from "../truncateMiddle";
import { AnimatedNumber } from "./AnimatedNumber";
import { KpiSparkline } from "./KpiSparkline";

interface UsageSummarySectionProps {
  data: UsageQueryResponse | null;
  heatmapData: UsageQueryResponse | null;
  range: RangePreset;
  displayedDay?: string | null;
  customFrom: number | null;
  customTo: number | null;
  liveEnd: boolean;
  rangeDisplayLabel: string;
  toolsSel: string[];
  onToggleTool: (toolId: string) => void;
  modelsSel: string[];
  onToggleModel: (modelId: string) => void;
  totalSessions: number;
  sessionByTool?: Record<string, number>;
  sessionLabel: string;
  currency: Currency;
  fxRate: number;
  loading: boolean;
  animate: boolean;
  settle: boolean;
  updating: boolean;
  selectedDay: string | null;
  onSelectDay: (date: string | null) => void;
}

/** Rows shown per contribution column before folding the long tail behind a toggle. */
const CONTRIB_ROWS_VISIBLE = 5;
const HEATMAP_DAYS = 90;

function DetailList({ children }: { children: ReactNode }) {
  return (
    <dl className="num grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-[11px]">
      {children}
    </dl>
  );
}

function SummaryStat({
  label,
  value,
  suffix,
  sparkline,
  detail,
}: {
  label: string;
  value: ReactNode;
  suffix?: ReactNode;
  sparkline?: readonly number[];
  detail: ReactNode;
}) {
  return (
    <div className="tp-summary-stat">
      <HoverCard
        trigger={
          <div
            tabIndex={0}
            className="group min-w-0 cursor-default rounded outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
          >
            <dt className="flex min-w-0 items-center justify-between gap-2">
              <span className="t-caption truncate">{label}</span>
              {sparkline && sparkline.length >= 3 ? (
                <KpiSparkline
                  values={sparkline}
                  width={38}
                  height={12}
                  tone="muted"
                  className="tp-summary-stat-spark group-hover:text-foreground/75"
                />
              ) : null}
            </dt>
            <dd className="t-metric num mt-0.5 flex min-w-0 items-baseline gap-1 text-foreground">
              <span className="shrink-0">{value}</span>
              {suffix ? <span className="min-w-0 truncate">{suffix}</span> : null}
            </dd>
          </div>
        }
        content={detail}
      />
    </div>
  );
}

export function UsageSummarySection({
  data,
  heatmapData,
  range,
  displayedDay,
  customFrom,
  customTo,
  liveEnd,
  rangeDisplayLabel,
  toolsSel,
  onToggleTool,
  modelsSel,
  onToggleModel,
  totalSessions,
  sessionByTool,
  sessionLabel,
  currency,
  fxRate,
  loading,
  animate,
  settle,
  updating,
  selectedDay,
  onSelectDay,
}: UsageSummarySectionProps) {
  const [showAllTools, setShowAllTools] = useState(false);
  const [showAllModels, setShowAllModels] = useState(false);
  const totals = data?.totals;
  const totalTokens = totals?.totalTokens ?? 0;
  const costCny = totals?.costCny ?? 0;
  const unpricedRequests = totals?.unpricedRequests ?? 0;
  const allUnpriced = totals ? isUnpriced(totals) : false;
  const cacheSavedCny = totals?.cacheSavedCny ?? 0;
  const requests = totals?.requests ?? 0;
  const cacheRate = totals ? computeCacheHitRate(totals) : 0;

  const effectiveRange: RangePreset = displayedDay ? "today" : range;

  const pace = useMemo(
    () =>
      data
        ? computeCardPaceMetrics({
            range: effectiveRange,
            totals: data.totals,
            daily: data.daily,
            trend: data.trend,
          })
        : null,
    [data, effectiveRange],
  );

  const comparison = useMemo(() => {
    if (displayedDay || !totals || !data?.previousTotals) return null;
    return computeComparison({
      current: totals.totalTokens,
      previous: data.previousTotals.totalTokens,
      range,
      compareMode: data.compareMode,
      compareUntil: data.compareUntil,
    });
  }, [displayedDay, totals, data?.previousTotals, data?.compareMode, data?.compareUntil, range]);

  const sparklines = useMemo(() => {
    if (displayedDay || !data) return null;
    const recentDaily =
      effectiveRange === "today" && heatmapData?.daily?.length
        ? [...heatmapData.daily].sort((a, b) => a.date.localeCompare(b.date)).slice(-7)
        : undefined;
    const bundle = buildKpiSparklines({
      range: effectiveRange,
      daily: data.daily,
      recentDaily,
    });
    return {
      ...bundle,
      caption: bundle.caption || (recentDaily && recentDaily.length >= 3 ? `${recentDaily.length} 天` : ""),
    };
  }, [displayedDay, data, effectiveRange, heatmapData?.daily]);

  const rankedTools = useMemo(
    () =>
      [...(data?.tools ?? [])]
        .filter((r) => r.totalTokens > 0 || r.costCny > 0 || r.credits > 0)
        .sort((a, b) => b.totalTokens - a.totalTokens),
    [data?.tools],
  );

  const toolLabelMap = useMemo(
    () => new Map((data?.tools ?? []).map((t) => [t.tool, t.label] as const)),
    [data?.tools],
  );

  const rankedModels = useMemo(
    () =>
      [...(data?.models ?? [])]
        .filter((r) => r.totalTokens > 0 || r.costCny > 0 || r.credits > 0)
        .sort((a, b) => b.totalTokens - a.totalTokens),
    [data?.models],
  );

  // Heatmap warm cells follow the page scope: a drilled day wins, otherwise the active range.
  const highlight = useMemo(
    () =>
      resolveHeatHighlight(
        { range, customFrom, customTo, liveEnd, selectedDate: selectedDay },
        HEATMAP_DAYS,
      ),
    [range, customFrom, customTo, liveEnd, selectedDay],
  );

  const showRangeCaption =
    Boolean(displayedDay) ||
    range === "7d" ||
    range === "14d" ||
    range === "30d" ||
    range === "all" ||
    range === "custom";

  const hiddenToolCount = Math.max(0, rankedTools.length - CONTRIB_ROWS_VISIBLE);
  const headTools = rankedTools.slice(0, CONTRIB_ROWS_VISIBLE);
  const tailTools = rankedTools.slice(CONTRIB_ROWS_VISIBLE);
  const hiddenModelCount = Math.max(0, rankedModels.length - CONTRIB_ROWS_VISIBLE);
  const headModels = rankedModels.slice(0, CONTRIB_ROWS_VISIBLE);
  const tailModels = rankedModels.slice(CONTRIB_ROWS_VISIBLE);
  const hasPace = Boolean(pace && pace.activeCount > 0);
  const hasContributions = rankedTools.length > 0 || rankedModels.length > 0;

  return (
    <section className="tp-well p-4" aria-label="用量概况与 90 天活动">
      <div className="tp-usage-summary">
        <div className="tp-summary-left">
          <header className="flex h-5 min-w-0 items-baseline gap-2">
            <h2 className="text-[13px] font-semibold text-foreground">用量概况</h2>
            {showRangeCaption ? (
              <span className="t-caption num truncate">{rangeDisplayLabel}</span>
            ) : null}
            {updating ? <span className="t-caption" role="status">用量更新中…</span> : null}
          </header>

          <div className="tp-summary-head">
            <div className="tp-summary-hero">
              <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                  {loading && !data ? (
                    <span className="skeleton inline-block h-8 w-40" />
                  ) : (
                    <>
                      <AnimatedNumber
                        value={totalTokens}
                        formatted={fmtTokensCompact(totalTokens)}
                        animate={animate || settle}
                        className="num text-[32px] font-semibold leading-none tracking-[-0.03em] text-foreground"
                      />
                      <span className="text-[12px] font-medium text-muted-foreground">Token</span>
                    </>
                  )}
                  {comparison && comparison.deltaText ? (
                    <span
                      title={comparison.detail ?? comparison.prefix}
                      className={`num self-center rounded-md px-2 py-0.5 text-[11px] font-semibold ${
                        comparison.direction === "up"
                          ? "bg-warning/15 text-warning"
                          : comparison.direction === "down"
                            ? "bg-success/15 text-success"
                            : "bg-secondary text-muted-foreground"
                      }`}
                    >
                      <span aria-hidden="true">
                        {comparison.direction === "up"
                          ? "▲"
                          : comparison.direction === "down"
                            ? "▼"
                            : "—"}
                      </span>{" "}
                      {comparison.deltaText.replace(/^[+-]/, "")}
                    </span>
                  ) : null}
                </div>
                {!loading && sparklines && sparklines.tokens.length >= 3 ? (
                  <KpiSparkline
                    values={sparklines.tokens}
                    width={64}
                    height={22}
                    tone="primary"
                    className="self-center"
                  />
                ) : null}
              </div>
              <p className="t-caption num mt-1.5 truncate">
                {hasPace && pace ? (
                  <>
                    {pace.unitLabel}均值{" "}
                    <strong className="font-medium text-foreground">
                      {pace.tokensPerActive != null ? fmtTokensCompact(pace.tokensPerActive) : "—"}
                    </strong>
                    {comparison?.prefix ? (
                      <span className="text-muted-foreground"> · {comparison.prefix}</span>
                    ) : null}
                  </>
                ) : (
                  (comparison?.prefix ?? "所选范围合计")
                )}
              </p>
            </div>

            <dl className="tp-summary-stats">
              <SummaryStat
                label="估算费用"
                sparkline={!allUnpriced ? sparklines?.costCny : undefined}
                value={
                  <AnimatedNumber
                    value={allUnpriced ? null : costCny}
                    formatted={allUnpriced ? "未定价" : fmtMoney(costCny, currency, fxRate)}
                    animate={animate}
                    className="num"
                  />
                }
                suffix={
                  !allUnpriced && unpricedRequests > 0 ? (
                    <span className="t-micro font-normal text-muted-foreground" title={unpricedNote(unpricedRequests)}>
                      含未定价
                    </span>
                  ) : null
                }
                detail={
                  <DetailList>
                    <dt className="text-muted-foreground">估算费用</dt>
                    <dd className="text-right font-medium text-foreground">
                      {allUnpriced ? "未定价" : fmtMoney(costCny, currency, fxRate)}
                    </dd>
                    {unpricedRequests > 0 ? (
                      <dd className="col-span-2 text-right text-muted-foreground">
                        {unpricedNote(unpricedRequests)}
                      </dd>
                    ) : null}
                    <dt className="text-muted-foreground">缓存节省</dt>
                    <dd className="text-right font-medium text-success">
                      {allUnpriced ? "—" : fmtMoney(cacheSavedCny, currency, fxRate)}
                    </dd>
                    <dt className="text-muted-foreground">总 Token</dt>
                    <dd className="text-right text-foreground">{fmtInt(totalTokens)}</dd>
                    {hasPace && pace && !allUnpriced ? (
                      <>
                        <dt className="text-muted-foreground">{pace.unitLabel}费用</dt>
                        <dd className="text-right text-foreground">
                          {fmtMoney(costCny / pace.activeCount, currency, fxRate)}
                        </dd>
                      </>
                    ) : null}
                  </DetailList>
                }
              />
              <SummaryStat
                label="请求"
                sparkline={sparklines?.requests}
                value={
                  <AnimatedNumber
                    value={requests}
                    formatted={fmtInt(requests)}
                    animate={animate}
                    className="num"
                  />
                }
                suffix={
                  totalSessions > 0 ? (
                    <span className="t-micro font-normal">
                      {fmtInt(totalSessions)} {sessionLabel}
                    </span>
                  ) : null
                }
                detail={
                  <DetailList>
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
                  </DetailList>
                }
              />
              <SummaryStat
                label="缓存命中"
                value={
                  <AnimatedNumber
                    value={cacheRate}
                    formatted={fmtPct(cacheRate)}
                    animate={animate}
                    className="num"
                  />
                }
                suffix={
                  cacheSavedCny > 0 ? (
                    <span className="t-micro font-normal text-success">
                      省 {fmtMoney(cacheSavedCny, currency, fxRate)}
                    </span>
                  ) : null
                }
                detail={
                  <DetailList>
                    <dt className="text-muted-foreground">缓存命中率</dt>
                    <dd className="text-right font-medium text-foreground">{fmtPct(cacheRate)}</dd>
                    <dt className="text-muted-foreground">缓存节省</dt>
                    <dd className="text-right font-medium text-success">
                      {fmtMoney(cacheSavedCny, currency, fxRate)}
                    </dd>
                    <dt className="col-span-2 mt-1 border-t border-border/60 pt-1.5 text-muted-foreground">
                      Token 构成
                    </dt>
                    <TokenPart label="缓存读取" value={totals?.inputCacheRead ?? 0} total={totalTokens} />
                    <TokenPart
                      label="缓存写入"
                      value={totals?.inputCacheCreation ?? 0}
                      total={totalTokens}
                    />
                    <TokenPart label="新增输入" value={totals?.inputOther ?? 0} total={totalTokens} />
                    <TokenPart label="模型输出" value={totals?.output ?? 0} total={totalTokens} />
                  </DetailList>
                }
              />
              <SummaryStat
                label="单次均值"
                value={
                  <AnimatedNumber
                    value={pace?.tokensPerRequest ?? null}
                    formatted={pace?.tokensPerRequest != null ? fmtTokensCompact(pace.tokensPerRequest) : "—"}
                    animate={animate}
                    className="num"
                  />
                }
                suffix={<span className="t-micro font-normal">/ 请求</span>}
                detail={
                  <DetailList>
                    <dt className="text-muted-foreground">平均 Token / 请求</dt>
                    <dd className="text-right font-medium text-foreground">
                      {pace?.tokensPerRequest != null ? fmtTokensCompact(pace.tokensPerRequest) : "—"}
                    </dd>
                    <dt className="text-muted-foreground">总输出 Token</dt>
                    <dd className="text-right text-foreground">
                      {fmtTokensCompact(totals?.output ?? 0)}
                    </dd>
                    <dt className="text-muted-foreground">输出占比</dt>
                    <dd className="text-right text-foreground">
                      {totalTokens > 0 ? fmtPct((totals?.output ?? 0) / totalTokens) : "—"}
                    </dd>
                  </DetailList>
                }
              />
            </dl>
          </div>

          {hasContributions ? (
            <div className="tp-contrib-section">
              <div className="tp-contrib-grid">
                <div className="tp-contrib-col">
                  <div className="tp-contrib-row tp-contrib-row-head" aria-hidden="true">
                    <span className="tp-contrib-name">
                      <span className="t-label">各工具贡献</span>
                      <span className="t-micro font-normal">点击筛选</span>
                    </span>
                    <span className="tp-contrib-bar-head" />
                    <span className="tp-contrib-share">占比</span>
                    <span className="tp-contrib-cache">缓存命中</span>
                    <span className="tp-contrib-tok">Token</span>
                  </div>
                  <ul className="flex flex-col" aria-label="各工具贡献，点击筛选单个工具">
                    {headTools.map((row) => (
                      <li key={row.tool}>
                        <ToolContribRow
                          animate={animate}
                          row={row}
                          share={totalTokens > 0 ? row.totalTokens / totalTokens : 0}
                          active={toolsSel.length === 1 && toolsSel[0] === row.tool}
                          sessions={sessionByTool?.[row.tool] ?? 0}
                          sessionLabel={sessionLabel}
                          currency={currency}
                          fxRate={fxRate}
                          onToggle={onToggleTool}
                        />
                      </li>
                    ))}
                  </ul>
                  {tailTools.length > 0 ? (
                    <>
                      <AnimatedCollapse open={showAllTools}>
                        <ul className="flex flex-col" aria-label="其余工具贡献">
                          {tailTools.map((row) => (
                            <li key={row.tool}>
                              <ToolContribRow
                                animate={animate}
                                row={row}
                                share={totalTokens > 0 ? row.totalTokens / totalTokens : 0}
                                active={toolsSel.length === 1 && toolsSel[0] === row.tool}
                                sessions={sessionByTool?.[row.tool] ?? 0}
                                sessionLabel={sessionLabel}
                                currency={currency}
                                fxRate={fxRate}
                                onToggle={onToggleTool}
                              />
                            </li>
                          ))}
                        </ul>
                      </AnimatedCollapse>
                      <button
                        type="button"
                        onClick={() => setShowAllTools((v) => !v)}
                        aria-expanded={showAllTools}
                        className="num mt-1 rounded-md px-2 py-0.5 text-[11px] font-medium text-accent-foreground transition-colors hover:bg-foreground/[0.045] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                      >
                        {showAllTools ? "收起" : `显示其余 ${hiddenToolCount} 个工具`}
                      </button>
                    </>
                  ) : null}
                </div>

                <div className="tp-contrib-col tp-contrib-col-models">
                  <div className="tp-contrib-row tp-contrib-row-head" aria-hidden="true">
                    <span className="tp-contrib-name">
                      <span className="t-label">各模型贡献</span>
                      <span className="t-micro font-normal">点击筛选</span>
                    </span>
                    <span className="tp-contrib-bar-head" />
                    <span className="tp-contrib-share">占比</span>
                    <span className="tp-contrib-cache">缓存命中</span>
                    <span className="tp-contrib-tok">Token</span>
                  </div>
                  <ul className="flex flex-col" aria-label="各模型贡献，点击筛选单个模型">
                    {headModels.map((row) => (
                      <li key={row.model}>
                        <ModelContribRow
                          animate={animate}
                          row={row}
                          share={totalTokens > 0 ? row.totalTokens / totalTokens : 0}
                          active={modelsSel.length === 1 && modelsSel[0] === row.model}
                          currency={currency}
                          fxRate={fxRate}
                          toolLabelMap={toolLabelMap}
                          onToggle={onToggleModel}
                        />
                      </li>
                    ))}
                  </ul>
                  {tailModels.length > 0 ? (
                    <>
                      <AnimatedCollapse open={showAllModels}>
                        <ul className="flex flex-col" aria-label="其余模型贡献">
                          {tailModels.map((row) => (
                            <li key={row.model}>
                              <ModelContribRow
                                animate={animate}
                                row={row}
                                share={totalTokens > 0 ? row.totalTokens / totalTokens : 0}
                                active={modelsSel.length === 1 && modelsSel[0] === row.model}
                                currency={currency}
                                fxRate={fxRate}
                                toolLabelMap={toolLabelMap}
                                onToggle={onToggleModel}
                              />
                            </li>
                          ))}
                        </ul>
                      </AnimatedCollapse>
                      <button
                        type="button"
                        onClick={() => setShowAllModels((v) => !v)}
                        aria-expanded={showAllModels}
                        className="num mt-1 rounded-md px-2 py-0.5 text-[11px] font-medium text-accent-foreground transition-colors hover:bg-foreground/[0.045] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                      >
                        {showAllModels ? "收起" : `显示其余 ${hiddenModelCount} 个模型`}
                      </button>
                    </>
                  ) : null}
                </div>
              </div>
            </div>
          ) : !loading ? (
            <div className="tp-contrib-section">
              <EmptyState size="row" title="所选范围内暂无工具或模型用量记录" className="px-0 py-2" />
            </div>
          ) : null}
        </div>

        <div id="usage-heatmap" className="tp-usage-heatmap scroll-mt-16">
          <ActivityHeatmap
            daily={heatmapData?.daily ?? []}
            days={HEATMAP_DAYS}
            currency={currency}
            fxRate={fxRate}
            selectedDate={selectedDay}
            onSelectDate={onSelectDay}
            highlight={highlight}
          />
        </div>
      </div>
    </section>
  );
}

function TokenPart({ label, value, total }: { label: string; value: number; total: number }) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="text-right text-foreground">
        {fmtTokensCompact(value)}
        <span className="ml-1.5 inline-block w-11 text-muted-foreground">
          {total > 0 ? fmtPct(value / total) : "—"}
        </span>
      </dd>
    </>
  );
}

function ToolContribRow({
  animate,
  row,
  share,
  active,
  sessions,
  sessionLabel,
  currency,
  fxRate,
  onToggle,
}: {
  row: ToolRow;
  animate: boolean;
  share: number;
  active: boolean;
  sessions: number;
  sessionLabel: string;
  currency: Currency;
  fxRate: number;
  onToggle: (toolId: string) => void;
}) {
  const color = toolColor(row.tool) ?? "hsl(var(--primary))";
  const cacheHit = computeCacheHitRate(row);
  const cost = isUnpriced(row)
    ? "未定价"
    : `${fmtMoney(row.costCny, currency, fxRate)}${(row.unpricedRequests ?? 0) > 0 ? `（另有 ${fmtInt(row.unpricedRequests ?? 0)} 条未定价）` : ""}`;
  const fraction = share > 0 ? Math.max(0.02, Math.min(1, share)) : 0;

  return (
    <HoverCard
      className="block"
      content={
        <div className="space-y-1.5 text-[11px]">
          <div className="flex items-center gap-1.5 font-semibold text-foreground">
            <ProviderMark tool={row.tool} label={row.label} size={14} />
            <span>{row.label}</span>
          </div>
          <DetailList>
            <dt className="text-muted-foreground">Token 占比</dt>
            <dd className="text-right font-medium text-foreground">
              {fmtInt(row.totalTokens)}（{fmtPct(share)}）
            </dd>
            <dt className="text-muted-foreground">估算费用</dt>
            <dd className="text-right text-foreground">{cost}</dd>
            <dt className="text-muted-foreground">请求 / {sessionLabel}</dt>
            <dd className="text-right text-foreground">
              {fmtInt(row.requests)} 次{sessions > 0 ? ` · ${fmtInt(sessions)} ${sessionLabel}` : ""}
            </dd>
            <dt className="text-muted-foreground">缓存命中</dt>
            <dd className="text-right text-foreground">{fmtPct(cacheHit)}</dd>
          </DetailList>
        </div>
      }
      trigger={
        <button
          type="button"
          onClick={() => onToggle(row.tool)}
          aria-pressed={active}
          data-active={active || undefined}
          className="tp-contrib-row tp-contrib-row-btn num"
        >
          <span className="tp-contrib-name">
            <ProviderMark tool={row.tool} label={row.label} size={14} />
            <span className="truncate text-[12.5px] font-medium text-foreground">{row.label}</span>
            {sessions > 0 ? (
              <span className="t-micro shrink-0 font-normal">
                {fmtInt(sessions)}
              </span>
            ) : null}
          </span>
          <span className="tp-contrib-bar tp-well-sub" aria-hidden="true">
            <span
              className="tp-bar-scale block h-full rounded-full"
              style={{
                transform: `scaleX(${fraction})`,
                backgroundColor: color,
                transition: animate ? undefined : "none",
              }}
            />
          </span>
          <span className="tp-contrib-share">{fmtPct(share)}</span>
          <span className="tp-contrib-cache">{fmtPct(cacheHit)}</span>
          <span className="tp-contrib-tok">{fmtTokensCompact(row.totalTokens)}</span>
        </button>
      }
    />
  );
}

function ModelContribRow({
  animate,
  row,
  share,
  active,
  currency,
  fxRate,
  toolLabelMap,
  onToggle,
}: {
  row: ModelRow;
  animate: boolean;
  share: number;
  active: boolean;
  currency: Currency;
  fxRate: number;
  toolLabelMap: Map<string, string>;
  onToggle: (modelId: string) => void;
}) {
  const display = row.modelDisplay || row.model;
  const compactDisplay = middleTruncateText(display, 28).display;
  const family = resolveModelFamily(row.model, row.modelDisplay);
  const cacheHit = computeCacheHitRate(row);
  const cost = isUnpriced(row)
    ? "未定价"
    : `${fmtMoney(row.costCny, currency, fxRate)}${(row.unpricedRequests ?? 0) > 0 ? `（另有 ${fmtInt(row.unpricedRequests ?? 0)} 条未定价）` : ""}`;
  const fraction = share > 0 ? Math.max(0.02, Math.min(1, share)) : 0;

  return (
    <HoverCard
      className="block"
      content={
        <div className="space-y-1.5 text-[11px]">
          <div className="flex items-center gap-1.5 font-semibold text-foreground">
            <ModelMark model={row.model} label={display} size={14} />
            <span className="truncate">{display}</span>
          </div>
          <DetailList>
            {row.model !== display ? (
              <>
                <dt className="text-muted-foreground">模型 ID</dt>
                <dd className="break-all text-right font-mono text-foreground">{row.model}</dd>
              </>
            ) : null}
            <dt className="text-muted-foreground">Token 占比</dt>
            <dd className="text-right font-medium text-foreground">
              {fmtInt(row.totalTokens)}（{fmtPct(share)}）
            </dd>
            <dt className="text-muted-foreground">估算费用</dt>
            <dd className="text-right text-foreground">{cost}</dd>
            <dt className="text-muted-foreground">请求 / 缓存</dt>
            <dd className="text-right text-foreground">
              {fmtInt(row.requests)} 次 · {fmtPct(cacheHit)}
            </dd>
            {row.tools && row.tools.length > 0 ? (
              <>
                <dt className="text-muted-foreground">所属工具</dt>
                <dd className="text-right text-foreground">
                  {row.tools.map((id) => toolLabelMap.get(id) ?? id).join(" / ")}
                </dd>
              </>
            ) : null}
          </DetailList>
        </div>
      }
      trigger={
        <button
          type="button"
          onClick={() => onToggle(row.model)}
          aria-pressed={active}
          data-active={active || undefined}
          className="tp-contrib-row tp-contrib-row-btn num"
        >
          <span className="tp-contrib-name">
            <ModelMark model={row.model} label={display} size={14} />
            <span className="truncate text-[12.5px] font-medium text-foreground">{compactDisplay}</span>
          </span>
          <span className="tp-contrib-bar tp-well-sub" aria-hidden="true">
            <span
              className="tp-bar-scale block h-full rounded-full"
              style={{
                transform: `scaleX(${fraction})`,
                backgroundColor: family.colorVar,
                transition: animate ? undefined : "none",
              }}
            />
          </span>
          <span className="tp-contrib-share">{fmtPct(share)}</span>
          <span className="tp-contrib-cache">{fmtPct(cacheHit)}</span>
          <span className="tp-contrib-tok">{fmtTokensCompact(row.totalTokens)}</span>
        </button>
      }
    />
  );
}
