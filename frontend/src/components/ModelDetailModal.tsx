import { useEffect, useMemo, useState } from "react";
import type {
  Currency,
  ModelRow,
  UsageFilterParams,
  UsageQueryResponse,
} from "../types";
import { fetchUsageQuery } from "../lib/api";
import {
  computeCacheHitRate,
  fmtInt,
  fmtMoney,
  fmtPct,
  fmtSpeed,
  fmtTokensCompact,
} from "../lib/format";
import { ProviderMark } from "./ProviderMark";
import { ModelMark } from "./ModelMark";
import { TokenShareBar } from "./TokenShareBar";
import { TrendAreaChart } from "./TrendAreaChart";
import { IconClose } from "./Icons";

interface ModelDetailModalProps {
  model: ModelRow;
  baseFilter: UsageFilterParams;
  currency: Currency;
  fxRate: number;
  onClose: () => void;
  onInspectRequests: () => void;
}

export function ModelDetailModal({
  model,
  baseFilter,
  currency,
  fxRate,
  onClose,
  onInspectRequests,
}: ModelDetailModalProps) {
  const [detail, setDetail] = useState<UsageQueryResponse | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    fetchUsageQuery({ ...baseFilter, model: model.model }, controller.signal)
      .then((res) => {
        if (!controller.signal.aborted) {
          setDetail(res);
          setLoading(false);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [model.model, baseFilter]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const totals = detail?.totals ?? model;
  const bundle = detail?.dailyByTool;
  const chart = useMemo(() => {
    const rawDates = bundle?.dates ?? [];
    return {
      labels: rawDates.map((d) => d.slice(5)),
      rawDates,
      series: bundle?.series ?? [],
    };
  }, [bundle]);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="模型明细"
      onClick={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="max-h-[88vh] w-full max-w-2xl overflow-y-auto rounded-xl border border-border bg-card p-5 shadow-panel"
      >
        <div className="flex items-start justify-between gap-3 border-b border-border/70 pb-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <ModelMark model={model.model} label={model.modelDisplay} size={18} />
              <h3 className="text-base font-semibold text-foreground">
                {model.modelDisplay || model.model}
              </h3>
              <span className="inline-flex items-center gap-1.5">
                {(model.tools ?? []).map((t) => (
                  <ProviderMark key={t} tool={t} size={16} />
                ))}
              </span>
            </div>
            <p className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground">
              {model.model}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭弹窗"
            className="rounded-md p-1 text-muted-foreground hover:bg-secondary hover:text-foreground"
          >
            <IconClose size={16} />
          </button>
        </div>

        <div className="mt-4 grid grid-cols-2 gap-2.5 sm:grid-cols-5">
          <MiniStat label="预估费用" value={fmtMoney(totals.costCny, currency, fxRate)} />
          <MiniStat
            label="缓存节省"
            value={fmtMoney(totals.cacheSavedCny, currency, fxRate)}
            accent="text-success"
          />
          <MiniStat label="总 Token" value={fmtTokensCompact(totals.totalTokens)} />
          <MiniStat
            label="请求 / 命中"
            value={`${fmtInt(totals.requests)} · ${fmtPct(computeCacheHitRate(totals))}`}
          />
          <MiniStat label="平均速度" value={fmtSpeed(totals.avgSpeed ?? model.avgSpeed)} />
        </div>

        <div className="mt-4">
          <TokenShareBar totals={totals} />
        </div>

        <div className="mt-4 rounded-lg border border-border/60 bg-background/40 p-3.5">
          <div className="mb-1.5 text-xs font-medium text-foreground">每日消耗趋势</div>
          <TrendAreaChart
            labels={chart.labels}
            rawDates={chart.rawDates}
            series={chart.series}
            metric="tokens"
            currency={currency}
            fxRate={fxRate}
            height={190}
            loading={loading}
          />
        </div>

        <div className="mt-4 flex items-center justify-end gap-2 border-t border-border/60 pt-3">
          <button
            type="button"
            onClick={onClose}
            className="h-8 rounded-md border border-border/80 bg-card px-3 text-xs text-muted-foreground hover:bg-secondary hover:text-foreground"
          >
            关闭
          </button>
          <button
            type="button"
            onClick={() => {
              onClose();
              onInspectRequests();
            }}
            className="h-8 rounded-md bg-primary px-3.5 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90"
          >
            查看该模型全部请求明细 →
          </button>
        </div>
      </div>
    </div>
  );
}

function MiniStat({
  label,
  value,
  accent,
}: {
  label: string;
  value: string;
  accent?: string;
}) {
  return (
    <div className="rounded-md bg-secondary/45 px-3 py-2">
      <div className="text-[11px] text-muted-foreground">{label}</div>
      <div className={`mt-0.5 text-sm font-semibold num ${accent ?? "text-foreground"}`}>
        {value}
      </div>
    </div>
  );
}
