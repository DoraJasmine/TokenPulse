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
  fmtLatency,
  fmtMoney,
  fmtPct,
  fmtSpeed,
  fmtTokensCompact,
  isUnpriced,
  unpricedNote,
} from "../lib/format";
import { ProviderMark } from "./ProviderMark";
import { MiddleTruncate } from "./MiddleTruncate";
import { ModelMark } from "./ModelMark";
import { TokenShareBar } from "./TokenShareBar";
import { TrendAreaChart } from "./TrendAreaChart";
import { Button } from "./Button";
import { IconClose } from "./Icons";
import { Modal } from "./Modal";

interface ModelDetailModalProps {
  model: ModelRow;
  baseFilter: UsageFilterParams;
  currency: Currency;
  fxRate: number;
  toolLabels?: Record<string, string>;
  onClose: () => void;
  onInspectRequests: () => void;
}

export function ModelDetailModal(props: ModelDetailModalProps) {
  return (
    <Modal ariaLabel="模型明细" onClose={props.onClose} widthClassName="max-w-2xl" panelClassName="p-5">
      <ModelDetail key={props.model.model} {...props} />
    </Modal>
  );
}

function ModelDetail({
  model,
  baseFilter,
  currency,
  fxRate,
  toolLabels,
  onClose,
  onInspectRequests,
}: ModelDetailModalProps) {
  const [detail, setDetail] = useState<UsageQueryResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setDetail(null);
    setError(null);
    fetchUsageQuery({ ...baseFilter, model: model.model }, controller.signal)
      .then((res) => {
        if (!controller.signal.aborted) setDetail(res);
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : "");
      });
    return () => controller.abort();
  }, [model.model, baseFilter, attempt]);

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
    <>
        <div className="flex items-start justify-between gap-3 border-b border-border/70 pb-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <ModelMark model={model.model} label={model.modelDisplay} size={18} />
              <h3 className="num text-balance break-words text-base font-semibold text-foreground">
                {model.modelDisplay || model.model}
              </h3>
              <span className="inline-flex items-center gap-1.5">
                {(model.tools ?? []).map((t) => {
                  const lbl = toolLabels?.[t] ?? t;
                  return <ProviderMark key={t} tool={t} label={lbl} title={lbl} size={16} />;
                })}
              </span>
            </div>
            <MiddleTruncate
              text={model.model}
              maxChars={58}
              as="p"
              className="num mt-0.5 font-mono text-[11px] text-muted-foreground"
            />
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭弹窗"
            className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
          >
            <IconClose size={16} />
          </button>
        </div>

        <div className="mt-4 grid grid-cols-2 items-start gap-2.5 sm:grid-cols-3 lg:grid-cols-6">
          <MiniStat
            label="预估费用"
            value={isUnpriced(totals) ? "未定价" : fmtMoney(totals.costCny, currency, fxRate)}
          />
          <MiniStat
            label="缓存节省"
            value={isUnpriced(totals) ? "—" : fmtMoney(totals.cacheSavedCny, currency, fxRate)}
            accent={isUnpriced(totals) ? undefined : "text-success"}
          />
          <MiniStat label="总 Token" value={fmtTokensCompact(totals.totalTokens)} />
          <MiniStat
            label="请求 / 命中"
            value={`${fmtInt(totals.requests)} · ${fmtPct(computeCacheHitRate(totals))}`}
          />
          <MiniStat
            label="平均 TTFT"
            value={fmtLatency(totals.avgTtftMs ?? model.avgTtftMs, totals.avgTtftApprox ?? model.avgTtftApprox)}
          />
          <MiniStat label="平均速度" value={fmtSpeed(totals.avgSpeed ?? model.avgSpeed)} />
        </div>

        {(totals.unpricedRequests ?? 0) > 0 ? (
          <div className="t-caption num mt-2 flex flex-wrap items-center gap-2">
            <span>
              {isUnpriced(totals)
                ? "该模型不在价目表中，费用未计入"
                : unpricedNote(totals.unpricedRequests ?? 0)}
            </span>
            <button
              type="button"
              onClick={() => {
                onClose();
                window.history.pushState(null, "", "/settings?section=prices");
                window.dispatchEvent(new PopStateEvent("popstate"));
              }}
              className="font-medium text-primary underline-offset-2 hover:underline focus-visible:rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
            >
              去设置定价 →
            </button>
          </div>
        ) : null}

        <div className="mt-4 border-t border-border/60 pt-4">
          <TokenShareBar totals={totals} />
        </div>

        <div className="mt-4 border-t border-border/60 pt-4">
          {error !== null ? (
            <div className="flex items-center justify-between gap-3">
              <p role="alert" className="num break-words text-xs text-destructive">
                模型明细加载失败{error ? `：${error}` : ""}
              </p>
              <Button variant="surface" onClick={() => setAttempt((n) => n + 1)}>重试</Button>
            </div>
          ) : (
            <TrendAreaChart
              title="每日消耗趋势"
              labels={chart.labels}
              rawDates={chart.rawDates}
              series={chart.series}
              metric="tokens"
              currency={currency}
              fxRate={fxRate}
              height={190}
              loading={!detail}
            />
          )}
        </div>

        <div className="mt-4 flex items-center justify-end gap-2 border-t border-border/60 pt-3">
          <Button size="lg" onClick={onClose}>关闭</Button>
          <Button
            size="lg"
            variant="primary"
            onClick={() => {
              onClose();
              onInspectRequests();
            }}
          >
            查看该模型全部请求明细 →
          </Button>
        </div>
    </>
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
    <div className="min-w-0 break-words">
      <div className="text-[11px] text-muted-foreground">{label}</div>
      <div className={`mt-0.5 text-sm font-semibold num ${accent ?? "text-foreground"}`}>
        {value}
      </div>
    </div>
  );
}
