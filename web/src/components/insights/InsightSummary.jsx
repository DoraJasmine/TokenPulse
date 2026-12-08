import React, { useMemo } from "react";
import { ArrowDownRight, ArrowUpRight } from "lucide-react";
import { ProviderMark } from "@/components/usage/ProviderMark";
import { toolColor } from "@/lib/palette";
import { fmtInt, fmtMoney, fmtPct, fmtTokensCompact } from "@/format";
import { fill } from "@/i18n";
import { CountUp } from "@/components/motion/CountUp";
import { showCacheAssumed } from "@/lib/cursor-notes";
import { EmptyState } from "@/components/ui/empty-state";
import { AssumedBadge } from "@/components/AssumedBadge";

/**
 * 洞察页汇总面板：与总览页左侧排行同构——总 token、会话数、
 * 按工具的 token / 占比 / 费用 / 缓存命中率排行。
 * 数据由调用方按洞察页当前筛选（时间/工具/设备/工作区/模型）传入。
 *
 * 工具很多时按列优先分列：先从上往下排满 maxRows 个，再开新列，
 * 列数以右侧热力图的高度为参考（maxRows 默认 4，与 90 天热力图同高）。
 */
export function InsightSummary({
  t,
  locale,
  moneyCfg,
  rows,
  sessions,
  previous = null,
  loading = false,
  maxRows = 4,
  emptyHint,
  emptyAction,
}) {
  const ranked = useMemo(
    () =>
      [...(rows || [])]
        .filter((r) => (r.totalTokens || 0) > 0 || (r.cost || 0) > 0 || (r.credits || 0) > 0)
        .sort((a, b) => (b.totalTokens || 0) - (a.totalTokens || 0)),
    [rows]
  );
  const tokenTotal = ranked.reduce((n, r) => n + (r.totalTokens || 0), 0);
  const sessionTotal = sessions?.total ?? 0;
  const sessionsByTool = sessions?.byTool || {};

  // 环比:上一周期总量由服务端按等长窗口算出;没有上一周期(或全历史)时不显示。
  const delta = useMemo(() => {
    const prevTokens = previous?.totals?.totalTokens;
    if (!prevTokens || prevTokens <= 0) return null;
    return (tokenTotal - prevTokens) / prevTokens;
  }, [previous, tokenTotal]);
  const prevWindow = useMemo(() => {
    if (!previous) return null;
    if (previous.startDay && previous.endDay) return { from: previous.startDay, to: previous.endDay };
    const fmt = (ms) =>
      new Date(ms).toLocaleDateString(locale === "zh" ? "zh-CN" : "en-US", { month: "short", day: "numeric" });
    return { from: fmt(previous.sinceMs), to: fmt(previous.untilMs) };
  }, [previous, locale]);

  // 列优先：第 i 个工具 → 第 floor(i/maxRows) 列、第 i%maxRows 行
  const columns = useMemo(() => {
    const cap = Math.max(1, maxRows | 0);
    const cols = [];
    for (let i = 0; i < ranked.length; i++) {
      const ci = Math.floor(i / cap);
      if (!cols[ci]) cols[ci] = [];
      cols[ci].push(ranked[i]);
    }
    return cols;
  }, [ranked, maxRows]);

  const renderRow = (p) => {
    const value = fmtTokensCompact(p.totalTokens || 0);
    const share = tokenTotal > 0 ? (p.totalTokens || 0) / tokenTotal : 0;
    const sessions = sessionsByTool[p.tool] || 0;
    const hitRate = typeof p.cacheHitRate === "number" ? p.cacheHitRate : null;
    const assumed = hitRate != null && showCacheAssumed(p, p.tool);
    const caption =
      `${fill(t("homeProviderShare"), { pct: fmtPct(share) })} · ${fmtMoney(p.cost || 0, moneyCfg)}` +
      (hitRate != null ? ` · ${t("homeColCacheHit")} ${fmtPct(hitRate)}` : "");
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
                label={p.label}
                color={p.color}
                size={16}
                title={p.label || p.tool}
              />
              <span className="t-strong truncate">{p.label || p.tool}</span>
              <span className="t-caption whitespace-nowrap">
                {fill(t("homeProviderSessions"), { n: fmtInt(sessions, locale) })}
              </span>
            </div>
            {/* 单行截断 + title 兜底：各列行高一致，列间基线不再错位 */}
            <div className="flex items-center gap-1 pl-[24px]">
              <div className="t-caption min-w-0 truncate" title={caption}>
                {caption}
              </div>
              {assumed ? (
                <AssumedBadge label={t("homeCursorCacheAssumed")} hint={t("cursorCacheAssumedHint")} />
              ) : null}
            </div>
          </div>
          <span className="num t-strong whitespace-nowrap">{value}</span>
        </div>
        <div className="mt-1.5 h-1 w-full overflow-hidden rounded-full bg-secondary/60" aria-hidden>
          <div
            className="h-full rounded-full"
            style={{ width: `${Math.max(share * 100, 1.5)}%`, background: toolColor(p.tool) }}
          />
        </div>
      </div>
    );
  };

  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <div className="num text-3xl font-bold tracking-tight text-foreground">
          <CountUp value={tokenTotal} format={fmtTokensCompact} />
        </div>
        {delta != null ? (
          <span
            className="t-caption inline-flex items-center gap-0.5 text-muted-foreground"
            title={prevWindow ? fill(t("deltaPrevWindow"), prevWindow) : undefined}
          >
            {delta >= 0 ? (
              <ArrowUpRight className="h-3.5 w-3.5" aria-hidden />
            ) : (
              <ArrowDownRight className="h-3.5 w-3.5" aria-hidden />
            )}
            {fmtPct(Math.abs(delta))} {t("deltaVsPrev")}
          </span>
        ) : null}
      </div>
      <div className="t-body mt-1 text-muted-foreground">
        {fill(t("homeSessions"), { n: fmtInt(sessionTotal, locale) })}
      </div>
      <div className="mt-3 min-w-0 flex-1">
        {columns.length ? (
          <div className="flex flex-col gap-1 lg:flex-row lg:flex-wrap lg:items-start lg:gap-x-6">
            {columns.map((col, i) => (
              <div key={i} className="min-w-0 space-y-1 lg:min-w-[260px] lg:max-w-[380px] lg:flex-1">
                {col.map(renderRow)}
              </div>
            ))}
          </div>
        ) : null}
        {!loading && !ranked.length ? (
          <EmptyState message={t("homeEmpty")} hint={emptyHint} action={emptyAction} />
        ) : null}
      </div>
    </div>
  );
}
