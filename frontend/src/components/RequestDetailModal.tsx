import { useEffect, useRef, useState } from "react";
import { Modal } from "./Modal";
import type { Currency, PricedRequestRecord } from "../types";
import {
  computeCacheHitRate,
  computeRequestOverallSpeed,
  computeRequestSpeed,
  fmtFullTime,
  fmtInt,
  fmtLatency,
  fmtMoney,
  fmtPct,
  fmtSpeed,
  fmtTokensCompact,
  resolveReasoningEffort,
  TOKEN_TYPE_COLORS,
} from "../lib/format";
import { ProviderMark } from "./ProviderMark";
import { ModelMark } from "./ModelMark";
import { IconClose } from "./Icons";
import { CopyMorphIcon } from "./MorphIcon";
import { toast } from "./Toast";

const STANDARD_RECORD_KEYS = new Set([
  "tool",
  "time",
  "day",
  "model",
  "modelDisplay",
  "modelResolved",
  "workspaceKey",
  "workspaceName",
  "session",
  "nativeId",
  "inputOther",
  "output",
  "inputCacheRead",
  "inputCacheCreation",
  "cacheCreationShort",
  "cacheCreationLong",
  "requests",
  "totalTokens",
  "device",
  "modelProvider",
  "reasoningEffort",
  "latencyMs",
  "firstTokenMs",
  "durationMs",
  "latencyApprox",
  "ttftApprox",
  "credits",
  "estimatedRequests",
  "sourceCostEstimated",
  "costCny",
  "cacheSavedCny",
  "priceId",
  "costEstimated",
  "unpricedRequests",
]);

export function RequestDetailModal({
  record,
  toolLabel,
  deviceLabel,
  currency,
  fxRate,
  onClose,
}: {
  record: PricedRequestRecord;
  toolLabel: string;
  deviceLabel?: string;
  currency: Currency;
  fxRate: number;
  onClose: () => void;
}) {
  const [copiedField, setCopiedField] = useState<"session" | "nativeId" | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  useEffect(() => {
    setCopiedField(null);
    return () => {
      if (copyTimerRef.current != null) window.clearTimeout(copyTimerRef.current);
    };
  }, [record]);
  const handleCopy = (field: "session" | "nativeId", value: string, message: string) => {
    if (!navigator.clipboard) {
      toast.error("当前环境不支持自动复制", { id: "copy-req-meta", durationMs: 1800 });
      return;
    }
    void navigator.clipboard
      .writeText(value)
      .then(() => {
        setCopiedField(field);
        toast.success(message, { id: "copy-req-meta", durationMs: 1800 });
        if (copyTimerRef.current != null) window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = window.setTimeout(() => setCopiedField(null), 1800);
      })
      .catch(() => {
        toast.error("复制失败，请手动选中复制", { id: "copy-req-meta", durationMs: 1800 });
      });
  };
  const extraEntries = Object.entries(record).filter(
    ([key, val]) => !STANDARD_RECORD_KEYS.has(key) && val !== null && val !== undefined,
  );
  const cacheRate = computeCacheHitRate(record);
  const isLocalDevice = !record.device || record.device === "local";
  const resolvedDevice = deviceLabel || (isLocalDevice ? "本机" : record.device!);
  const effort = resolveReasoningEffort(record.reasoningEffort, record.model);
  const speed = computeRequestSpeed(record);
  const overallSpeed = computeRequestOverallSpeed(record);

  return (
    <Modal ariaLabel="请求详情" onClose={onClose} widthClassName="max-w-xl" panelClassName="p-5">
      <div className="divide-y divide-border/45">
        <div className="flex items-start justify-between gap-3 pb-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <ProviderMark tool={record.tool} label={toolLabel} size={16} />
              <span className="text-xs font-medium text-muted-foreground">{toolLabel}</span>
              <span
                className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                  isLocalDevice
                    ? "bg-secondary/80 text-muted-foreground"
                    : "bg-primary/10 text-primary"
                }`}
              >
                {resolvedDevice}
              </span>
              <span className="text-xs text-muted-foreground">·</span>
              <span className="text-xs text-muted-foreground num">{fmtFullTime(record.time)}</span>
            </div>
            <div className="mt-1.5 flex flex-wrap items-center gap-2">
              <ModelMark model={record.model} label={record.modelDisplay} size={16} />
              <h3 className="num text-balance break-words text-base font-semibold text-foreground">
                {record.modelDisplay || record.model}
              </h3>
              {effort ? (
                <span
                  title={`思考强度：${effort.label}`}
                  className={`rounded px-1.5 py-0.5 font-mono text-[10px] leading-none font-medium ${effort.badgeClass}`}
                >
                  {effort.shortLabel}
                </span>
              ) : null}
            </div>
            {record.modelResolved && record.modelResolved !== record.modelDisplay ? (
              <p className="num mt-0.5 truncate font-mono text-[11px] text-muted-foreground">
                {record.model} → {record.modelResolved}
              </p>
            ) : null}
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

        {/* Cost highlight */}
        <div className="flex flex-wrap items-center justify-between gap-3 py-3.5">
          <div>
            <div className="text-[11px] text-muted-foreground">预估费用</div>
            <div className="mt-0.5 flex items-baseline gap-2.5 num">
              {(record.unpricedRequests ?? 0) > 0 ? (
                <span className="text-xl font-semibold text-muted-foreground">未定价</span>
              ) : (
                <>
                  <span className="text-xl font-semibold text-foreground">
                    {fmtMoney(record.costCny, currency, fxRate)}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {fmtMoney(record.costCny, currency === "CNY" ? "USD" : "CNY", fxRate)}
                  </span>
                </>
              )}
            </div>
          </div>
          <div className="num break-all text-right text-[11px] text-muted-foreground">
            <div className="font-mono text-foreground">
              {(record.unpricedRequests ?? 0) > 0 ? "未定价" : record.priceId || "未定价"}
            </div>
            <div className="mt-0.5 flex flex-wrap items-center justify-end gap-2">
              <span>
                {(record.unpricedRequests ?? 0) > 0
                  ? "该模型不在价目表中，费用未计入"
                  : record.costEstimated || record.sourceCostEstimated
                    ? "包含估算定价"
                    : "精确目录匹配"}
                {record.credits > 0 ? <span className="num"> · {record.credits.toFixed(2)} Credits</span> : null}
              </span>
              {(record.unpricedRequests ?? 0) > 0 ? (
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
              ) : null}
            </div>
          </div>
        </div>

        {/* Token breakdown grid */}
        <div className="grid grid-cols-2 items-start gap-3 py-3.5 sm:grid-cols-3">
          <TokenCell label="总 Token" value={fmtInt(record.totalTokens)} />
          <TokenCell
            label="新增输入"
            value={fmtInt(record.inputOther)}
            color={TOKEN_TYPE_COLORS.input}
          />
          <TokenCell
            label="缓存读取"
            value={fmtInt(record.inputCacheRead)}
            sub={`命中 ${fmtPct(cacheRate)}`}
            color={TOKEN_TYPE_COLORS.cacheRead}
          />
          <TokenCell
            label="缓存写入"
            value={fmtInt(record.inputCacheCreation)}
            sub={
              record.cacheCreationShort != null || record.cacheCreationLong != null
                ? `5m ${fmtTokensCompact(record.cacheCreationShort ?? 0)} / 1h ${fmtTokensCompact(record.cacheCreationLong ?? 0)}`
                : undefined
            }
            color={TOKEN_TYPE_COLORS.cacheWrite}
          />
          <TokenCell
            label="模型输出"
            value={fmtInt(record.output)}
            color={TOKEN_TYPE_COLORS.output}
          />
          <TokenCell label="计费请求数" value={fmtInt(record.requests)} />
        </div>

        {/* Timing & metadata */}
        <dl className="num grid grid-cols-[110px_minmax(0,1fr)] gap-x-3 gap-y-2 pt-3.5 text-xs">
          <dt className="text-muted-foreground">设备来源</dt>
          <dd className="text-foreground">
            <span
              className={`inline-flex items-center rounded px-1.5 py-0.5 text-[11px] font-medium ${
                isLocalDevice
                  ? "bg-secondary/80 text-muted-foreground"
                  : "bg-primary/10 text-primary"
              }`}
            >
              {resolvedDevice}
            </span>
          </dd>

          {effort ? (
            <>
              <dt className="text-muted-foreground">思考强度</dt>
              <dd className="text-foreground">
                <span
                  className={`inline-flex items-center rounded px-1.5 py-0.5 text-[11px] font-medium ${effort.badgeClass}`}
                >
                  {effort.label}
                </span>
              </dd>
            </>
          ) : null}

          <dt className="text-muted-foreground">响应延迟</dt>
          <dd className="num text-foreground">
            {fmtLatency(record.latencyMs, record.latencyApprox)}
            {record.firstTokenMs ? (
              <span className="ml-2 text-muted-foreground">
                (TTFT {fmtLatency(record.firstTokenMs, record.ttftApprox)})
              </span>
            ) : null}
          </dd>

          {speed != null ? (
            <>
              <dt className="leading-tight text-muted-foreground">
                <div>生成速度</div>
                <div className="text-[10px] font-normal text-muted-foreground">不含 TTFT</div>
              </dt>
              <dd className="num self-center text-foreground">{fmtSpeed(speed, { decimals: 1 })}</dd>
            </>
          ) : null}

          {overallSpeed != null ? (
            <>
              <dt className="leading-tight text-muted-foreground">
                <div>整体速度</div>
                <div className="text-[10px] font-normal text-muted-foreground">含 TTFT</div>
              </dt>
              <dd className="num self-center text-foreground">{fmtSpeed(overallSpeed, { decimals: 1 })}</dd>
            </>
          ) : null}

          {record.durationMs ? (
            <>
              <dt className="text-muted-foreground">生成耗时</dt>
              <dd className="num text-foreground">{fmtLatency(record.durationMs)}</dd>
            </>
          ) : null}

          <dt className="text-muted-foreground">工作区</dt>
          <dd className="min-w-0 text-foreground">
            <div className="font-medium text-foreground">
              {record.workspaceName || record.workspaceKey || "—"}
            </div>
            {record.workspaceKey &&
            record.workspaceKey !== "__unknown__" &&
            record.workspaceKey !== "__legacy__" &&
            record.workspaceKey !== record.workspaceName ? (
              <div className="mt-0.5 break-all font-mono text-[11px] text-muted-foreground">
                {record.workspaceKey}
              </div>
            ) : null}
          </dd>

          {record.session ? (
            <>
              <dt className="text-muted-foreground">会话 ID</dt>
              <dd className="flex min-w-0 items-start justify-between gap-2 font-mono text-[11px] text-foreground">
                <span className="break-all">{record.session}</span>
                <button
                  type="button"
                  onClick={() => handleCopy("session", record.session!, "已复制会话 ID")}
                  aria-label={copiedField === "session" ? "已复制会话 ID" : "复制会话 ID"}
                  title={copiedField === "session" ? "已复制会话 ID" : "复制会话 ID"}
                  className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                >
                  <CopyMorphIcon copied={copiedField === "session"} size={11} />
                </button>
              </dd>
            </>
          ) : null}

          {record.nativeId ? (
            <>
              <dt className="text-muted-foreground">原生记录 ID</dt>
              <dd className="flex min-w-0 items-start justify-between gap-2 font-mono text-[11px] text-foreground">
                <span className="break-all">{record.nativeId}</span>
                <button
                  type="button"
                  onClick={() => handleCopy("nativeId", record.nativeId!, "已复制原生记录 ID")}
                  aria-label={copiedField === "nativeId" ? "已复制原生记录 ID" : "复制原生记录 ID"}
                  title={copiedField === "nativeId" ? "已复制原生记录 ID" : "复制原生记录 ID"}
                  className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                >
                  <CopyMorphIcon copied={copiedField === "nativeId"} size={11} />
                </button>
              </dd>
            </>
          ) : null}

          {record.modelProvider ? (
            <>
              <dt className="text-muted-foreground">模型提供方</dt>
              <dd className="text-foreground">{record.modelProvider}</dd>
            </>
          ) : null}
        </dl>

        {extraEntries.length > 0 ? (
          <div className="mt-4 pt-3">
            <div className="mb-1.5 text-[11px] font-medium text-muted-foreground">扩展属性</div>
            <dl className="num grid grid-cols-[130px_minmax(0,1fr)] gap-x-3 gap-y-1 text-[11px]">
              {extraEntries.map(([k, v]) => (
                <div key={k} className="contents">
                  <dt className="truncate font-mono text-muted-foreground">{k}</dt>
                  <dd className="break-all font-mono text-foreground">
                    {typeof v === "object" ? JSON.stringify(v) : String(v)}
                  </dd>
                </div>
              ))}
            </dl>
          </div>
        ) : null}
      </div>
    </Modal>
  );
}

function TokenCell({
  label,
  value,
  sub,
  color,
}: {
  label: string;
  value: string;
  sub?: string;
  color?: string;
}) {
  return (
    <div className="min-w-0 break-words">
      <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
        {color ? <span className="h-2 w-2 rounded-full" style={{ backgroundColor: color }} /> : null}
        <span>{label}</span>
      </div>
      <div className="mt-1 text-sm font-semibold text-foreground num">{value}</div>
      {sub ? <div className="mt-0.5 text-[10px] text-muted-foreground num">{sub}</div> : null}
    </div>
  );
}
