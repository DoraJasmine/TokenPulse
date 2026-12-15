import { useMemo, useState, type ReactNode } from "react";
import type { Currency, MetricMode, RangePreset, Totals, UsageQueryResponse } from "../types";
import {
  computeCacheHitRate,
  fmtInt,
  fmtMoney,
  fmtPct,
  fmtTokensCompact,
  TOKEN_TYPE_COLORS,
} from "../lib/format";
import {
  buildKpiSparklines,
  computeCardPaceMetrics,
  computeComparison,
  topRoundedBarPath,
  type ComparisonSummary,
} from "../lib/visualStats";
import { HoverCard } from "./HoverCard";
import { IconCoins, IconDatabase, IconInsights, IconTrendUp } from "./Icons";

interface MetricFigureCardsProps {
  data: UsageQueryResponse | null;
  range: RangePreset;
  metric: MetricMode;
  sessionTotal: number;
  sessionLabel: string;
  currency: Currency;
  fxRate: number;
  loading?: boolean;
}

const EMPTY_TOTALS: Totals = {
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
};

const BARS_WIDTH = 84;
const BARS_HEIGHT = 24;

export function MetricFigureCards({
  data,
  range,
  currency,
  fxRate,
  metric,
  sessionTotal,
  sessionLabel,
  loading = false,
}: MetricFigureCardsProps) {
  const totals = data?.totals ?? EMPTY_TOTALS;
  const prevTotals = data?.previousTotals;
  const daily = data?.daily ?? [];
  const cacheRate = computeCacheHitRate(totals);

  const spark = useMemo(
    () =>
      buildKpiSparklines({
        range,
        daily,
        recentDaily: data?.recentDaily,
      }),
    [range, daily, data?.recentDaily],
  );

  const pace = useMemo(
    () =>
      computeCardPaceMetrics({
        range,
        totals,
        daily,
        trend: data?.trend,
      }),
    [range, totals, daily, data?.trend],
  );

  const tokenComparison = useMemo(
    () =>
      computeComparison({
        current: totals.totalTokens,
        previous: prevTotals?.totalTokens,
        range,
        compareMode: data?.compareMode,
        compareUntil: data?.compareUntil,
      }),
    [totals.totalTokens, prevTotals?.totalTokens, range, data?.compareMode, data?.compareUntil],
  );

  const requestComparison = useMemo(
    () =>
      computeComparison({
        current: totals.requests,
        previous: prevTotals?.requests,
        range,
        compareMode: data?.compareMode,
        compareUntil: data?.compareUntil,
      }),
    [totals.requests, prevTotals?.requests, range, data?.compareMode, data?.compareUntil],
  );

  const costComparison = useMemo(
    () =>
      computeComparison({
        current: totals.costCny,
        previous: prevTotals?.costCny,
        range,
        compareMode: data?.compareMode,
        compareUntil: data?.compareUntil,
      }),
    [totals.costCny, prevTotals?.costCny, range, data?.compareMode, data?.compareUntil],
  );

  return (
    <section
      aria-label="核心指标总览"
      className="tp-usage-kpis grid grid-cols-2 gap-4"
    >
      <FigureCard
        icon={<IconInsights size={13} />}
        label="Token"
        active={metric === "tokens"}
        caption={spark.caption}
        value={fmtTokensCompact(totals.totalTokens)}
        loading={loading}
        side={
          <MiniBars
            values={spark.tokens}
            labels={spark.labels}
            format={fmtTokensCompact}
          />
        }
        comparison={tokenComparison}
        summary={<ComparisonLine summary={tokenComparison} />}
        detail={
          pace.tokensPerActive != null ? (
            <>
              <span>{pace.unitLabel} </span>
              <strong className="font-medium text-foreground">
                {fmtTokensCompact(pace.tokensPerActive)}
              </strong>
              <span>
                {" · "}用了 {pace.activeCount}/{pace.totalCount} {pace.activeUnit}
              </span>
            </>
          ) : (
            <span>所选范围内暂无活动</span>
          )
        }
      />

      <FigureCard
        icon={<IconTrendUp size={13} />}
        credits={totals.credits}
        comparison={requestComparison}
        label="请求数"
        caption={spark.caption}
        value={fmtInt(totals.requests)}
        loading={loading}
        side={
          <MiniBars
            values={spark.requests}
            labels={spark.labels}
            format={fmtInt}
          />
        }
        summary={
          sessionTotal || pace.tokensPerRequest != null ? (
            <>
              {sessionTotal > 0 ? <span>{fmtInt(sessionTotal)} {sessionLabel}</span> : null}
              {sessionTotal > 0 && pace.tokensPerRequest != null ? " · " : null}
              {pace.tokensPerRequest != null ? <span>均 {fmtTokensCompact(pace.tokensPerRequest)}</span> : null}
            </>
          ) : <span>暂无请求记录</span>
        }
        detail={
          pace.requestsPerActive != null && pace.tokensPerRequest != null ? (
            <>
              <ComparisonLine summary={requestComparison} />
              <span> · {pace.unitLabel} </span>
              <strong className="font-medium text-foreground">
                {pace.requestsPerActive >= 10
                  ? fmtInt(pace.requestsPerActive)
                  : pace.requestsPerActive.toFixed(1)}{" "}
                次
              </strong>
              <span> · 每次 </span>
              <strong className="font-medium text-foreground">
                {fmtTokensCompact(pace.tokensPerRequest)}
              </strong>
              <span> Token</span>
            </>
          ) : (
            <span>暂无请求记录</span>
          )
        }
      />

      <FigureCard
        icon={<IconCoins size={13} />}
        label="估算费用"
        active={metric === "cost"}
        caption={spark.caption}
        value={fmtMoney(totals.costCny, currency, fxRate)}
        loading={loading}
        side={
          <MiniBars
            values={spark.costCny}
            labels={spark.labels}
            format={(v) => fmtMoney(v, currency, fxRate)}
          />
        }
        comparison={costComparison}
        summary={<ComparisonLine summary={costComparison} />}
        detail={
          pace.costPerRequest != null ? (
            <>
              <span>每次请求 </span>
              <strong className="font-medium text-foreground">
                {fmtMoney(pace.costPerRequest, currency, fxRate)}
              </strong>
            </>
          ) : (
            <span>暂无费用估算</span>
          )
        }
      />

      <FigureCard
        icon={<IconDatabase size={13} />}
        label="来自缓存"
        caption="Token 构成"
        value={fmtPct(cacheRate)}
        loading={loading}
        side={<TokenCompositionBar totals={totals} />}
        summary={
          (totals.cacheSavedCny ?? 0) > 0 ? (
            <>
              <span className="font-medium text-success">
                节省 {fmtMoney(totals.cacheSavedCny, currency, fxRate)}
              </span>
            </>
          ) : (
            <span>{totals.inputCacheRead > 0 ? "已计入缓存命中" : "暂无缓存读取"}</span>
          )
        }
        detail={
          <>
            <span>按 API 价格估算 · 读取 </span>
            <strong className="font-medium text-foreground">
              {fmtTokensCompact(totals.inputCacheRead)}
            </strong>
            <span> · 写入 </span>
            <strong className="font-medium text-foreground">
              {fmtTokensCompact(totals.inputCacheCreation)}
            </strong>
          </>
        }
      />
    </section>
  );
}

function FigureCard({
  icon,
  label,
  caption,
  value,
  side,
  active,
  credits,
  comparison,
  summary,
  detail,
  loading,
}: {
  icon: ReactNode;
  label: string;
  caption: string;
  value: string;
  side: ReactNode;
  active?: boolean;
  credits?: number;
  comparison?: ComparisonSummary | null;
  summary: ReactNode;
  detail: ReactNode;
  loading?: boolean;
}) {
  return (
    <article className="tp-well flex min-w-0 flex-col gap-0.5 px-3.5 py-2.5">
      <div className="flex items-center justify-between gap-1 text-[11px] leading-4">
        <span className={`inline-flex shrink-0 items-center gap-1 ${active ? "font-semibold text-primary" : "font-medium text-muted-foreground"}`}>
          {icon}
          <span>{label}</span>
        </span>
        {caption ? <span className="num truncate text-muted-foreground/80">{caption}</span> : null}
      </div>

      {loading ? (
        <div className="space-y-1.5">
          <div className="skeleton h-5 w-2/3" />
          <div className="skeleton h-4 w-4/5" />
        </div>
      ) : (
        <>
          <div className="flex h-6 items-center justify-between gap-1">
            <strong className="t-kpi-sm num flex-none truncate" title={value}>{value}</strong>
            <div className="tp-usage-spark min-w-0">{side}</div>
          </div>
          <HoverCard
            className="num text-[11px] leading-4 text-muted-foreground"
            widthClassName="w-auto max-w-[92vw]"
            trigger={<div className="cursor-help truncate">{summary}</div>}
            content={
              <div className="num space-y-1">
                <div>{summary}</div>
                {comparison?.detail ? <div>{comparison.detail}</div> : null}
                <div>{detail}</div>
                {credits ? <div>{credits.toFixed(1)} Credits</div> : null}
              </div>
            }
          />
        </>
      )}
    </article>
  );
}

function ComparisonLine({ summary }: { summary: ComparisonSummary | null }) {
  if (!summary) {
    return <span>全历史累计视图</span>;
  }
  return (
    <span className="inline-flex items-baseline gap-1">
      <span>{summary.prefix}</span>
      {summary.deltaText != null ? (
        <strong
          className={`font-medium ${
            summary.direction === "up"
              ? "text-warning"
              : summary.direction === "down"
                ? "text-success"
                : "text-foreground"
          }`}
        >
          {summary.deltaText}
        </strong>
      ) : null}
    </span>
  );
}

function MiniBars({
  values,
  labels,
  format,
}: {
  values: readonly number[];
  labels: readonly string[];
  format: (value: number) => string;
}) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const n = values.length;
  if (n === 0) {
    return <div className="h-6 w-full" aria-hidden />;
  }
  const max = Math.max(...values, 0);
  const slot = BARS_WIDTH / n;
  const gap = n > 20 ? 1 : n > 10 ? 2 : 3;
  const width = Math.max(1.5, Math.min(slot - gap, 10));

  const barRect = (i: number) => {
    const v = values[i] ?? 0;
    const h = v > 0 && max > 0 ? Math.max(2.5, (v / max) * (BARS_HEIGHT - 2)) : 0;
    return { x: i * slot + (slot - width) / 2, y: BARS_HEIGHT - h, h };
  };

  return (
    <div className="relative">
      <svg
        aria-hidden
        width={BARS_WIDTH}
        height={BARS_HEIGHT}
        viewBox={`0 0 ${BARS_WIDTH} ${BARS_HEIGHT}`}
        className="h-auto w-full overflow-visible"
        onMouseMove={(event) => {
          const box = event.currentTarget.getBoundingClientRect();
          const idx = Math.min(n - 1, Math.max(0, Math.floor(((event.clientX - box.left) / box.width) * n)));
          setHoverIdx(idx);
        }}
        onMouseLeave={() => setHoverIdx(null)}
      >
        {values.map((_, i) => {
          const { x, y, h } = barRect(i);
          if (h <= 0) return null;
          const isLast = i === n - 1;
          const isHover = hoverIdx === i;
          return (
            <path
              key={i}
              d={topRoundedBarPath(x, y, width, h, Math.min(2, width / 2))}
              style={{
                fill: isLast ? "hsl(var(--primary))" : "var(--chart-ghost)",
                opacity: hoverIdx == null || isHover ? 1 : 0.6,
              }}
            />
          );
        })}
      </svg>

      {hoverIdx != null ? (
        <div
          className="pointer-events-none absolute -top-9 right-0 z-30 whitespace-nowrap rounded-md border border-border bg-popover/95 px-2 py-1 text-[11px] shadow-panel backdrop-blur-sm num"
        >
          <span className="text-muted-foreground">{labels[hoverIdx] ?? ""} · </span>
          <strong className="font-medium text-foreground">
            {(values[hoverIdx] ?? 0) > 0 ? format(values[hoverIdx]!) : "无"}
          </strong>
        </div>
      ) : null}
    </div>
  );
}

function TokenCompositionBar({ totals }: { totals: Totals }) {
  const [hoverKey, setHoverKey] = useState<string | null>(null);
  const segments = [
    { key: "cacheRead", label: "缓存读取", value: totals.inputCacheRead || 0, color: TOKEN_TYPE_COLORS.cacheRead },
    { key: "cacheWrite", label: "缓存写入", value: totals.inputCacheCreation || 0, color: TOKEN_TYPE_COLORS.cacheWrite },
    { key: "input", label: "新增输入", value: totals.inputOther || 0, color: TOKEN_TYPE_COLORS.input },
    { key: "output", label: "模型输出", value: totals.output || 0, color: TOKEN_TYPE_COLORS.output },
  ];
  const total = segments.reduce((sum, seg) => sum + seg.value, 0);
  const activeSeg = hoverKey ? segments.find((s) => s.key === hoverKey) : undefined;

  if (total <= 0) {
    return <div className="h-[6px] w-full rounded-full bg-secondary/70" aria-hidden />;
  }

  return (
    <div className="relative flex h-6 items-center" onMouseLeave={() => setHoverKey(null)}>
      <div className="flex h-[6px] w-full gap-px overflow-hidden rounded-full bg-secondary/60">
        {segments.map((seg) => {
          if (seg.value <= 0) return null;
          return (
            <div
              key={seg.key}
              onMouseEnter={() => setHoverKey(seg.key)}
              style={{
                flexGrow: seg.value / total,
                minWidth: 2,
                backgroundColor: seg.color,
                opacity: hoverKey == null || hoverKey === seg.key ? 1 : 0.65,
              }}
              className="transition-opacity"
            />
          );
        })}
      </div>

      {activeSeg ? (
        <div className="pointer-events-none absolute -top-9 right-0 z-30 flex items-center gap-1.5 whitespace-nowrap rounded-md border border-border bg-popover/95 px-2 py-1 text-[11px] shadow-panel backdrop-blur-sm num">
          <span className="h-2 w-2 rounded-full" style={{ backgroundColor: activeSeg.color }} />
          <span className="text-muted-foreground">{activeSeg.label}</span>
          <strong className="font-medium text-foreground">
            {fmtTokensCompact(activeSeg.value)} · {fmtPct(activeSeg.value / total)}
          </strong>
        </div>
      ) : null}
    </div>
  );
}
