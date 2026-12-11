import { useEffect, useMemo, useState } from "react";
import type {
  Currency,
  ModelRow,
  PricedRequestRecord,
  RecordsPageResponse,
  UsageFilterParams,
  UsageMeta,
  WorkspaceRow,
} from "../types";
import { fetchUsageQuery, fetchUsageRecords } from "../lib/api";
import {
  computeCacheHitRate,
  downloadCsv,
  fmtFullTime,
  fmtInt,
  fmtLatency,
  fmtMoney,
  fmtPct,
  fmtShortTime,
  fmtTokensCompact,
  TOKEN_TYPE_COLORS,
} from "../lib/format";
import {
  RANGE_OPTIONS,
  SegmentedTabs,
} from "../components/SegmentedControl";
import { FilterDropdown, SingleSelect } from "../components/FilterDropdown";
import { ProviderMark } from "../components/ProviderMark";
import { ModelMark } from "../components/ModelMark";
import {
  IconChevronLeft,
  IconChevronRight,
  IconClose,
  IconDownload,
} from "../components/Icons";

interface RequestsPageProps {
  meta: UsageMeta | null;
  currency: Currency;
  fxRate: number;
  revision: string;
  filter: UsageFilterParams;
  onFilterChange: (next: UsageFilterParams) => void;
}

const PAGE_SIZES = [
  { value: "20", label: "20 条/页" },
  { value: "50", label: "50 条/页" },
  { value: "100", label: "100 条/页" },
];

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
  "latencyMs",
  "firstTokenMs",
  "durationMs",
  "latencyApprox",
  "ttftApprox",
  "credits",
  "estimatedRequests",
  "sourceCostEstimated",
  "costCny",
  "priceId",
  "costEstimated",
]);

export function RequestsPage({
  meta,
  currency,
  fxRate,
  revision,
  filter,
  onFilterChange,
}: RequestsPageProps) {
  const [limit, setLimit] = useState(50);
  const [cursorStack, setCursorStack] = useState<(string | undefined)[]>([undefined]);
  const [page, setPage] = useState<RecordsPageResponse | null>(null);
  const [facets, setFacets] = useState<{ workspaces: WorkspaceRow[]; models: ModelRow[] }>({
    workspaces: [],
    models: [],
  });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<PricedRequestRecord | null>(null);

  const filterKey = JSON.stringify(filter);
  const currentAfter = cursorStack[cursorStack.length - 1];
  const pageIndex = cursorStack.length - 1;

  // Reset pagination when filter or page size changes
  useEffect(() => {
    setCursorStack([undefined]);
  }, [filterKey, limit]);

  // Fetch current page
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    fetchUsageRecords(filter, { limit, after: currentAfter, signal: controller.signal })
      .then((res) => {
        if (!controller.signal.aborted) {
          setPage(res);
          setLoading(false);
        }
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) {
          setError(err instanceof Error ? err.message : "加载请求明细失败");
          setLoading(false);
        }
      });
    return () => controller.abort();
  }, [filterKey, limit, currentAfter, revision]);

  // Populate model & workspace filter options
  useEffect(() => {
    const controller = new AbortController();
    fetchUsageQuery(
      {
        range: filter.day ? "all" : filter.range,
        start: filter.start,
        end: filter.end,
        from: filter.from,
        to: filter.to,
        tool: filter.tool,
      },
      controller.signal,
    )
      .then((res) => {
        if (!controller.signal.aborted) {
          setFacets({ workspaces: res.workspaces, models: res.models });
        }
      })
      .catch(() => {
        /* ignore */
      });
    return () => controller.abort();
  }, [filter.range, filter.start, filter.end, filter.day, filter.tool, revision]);

  // Close detail modal on Escape
  useEffect(() => {
    if (!selected) return undefined;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setSelected(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [selected]);

  const toolLabelMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const t of meta?.tools ?? []) map.set(t.id, t.label);
    return map;
  }, [meta]);

  const toolOptions = useMemo(() => {
    return (meta?.tools ?? []).map((item) => ({
      value: item.id,
      label: item.label,
      icon: <ProviderMark tool={item.id} label={item.label} size={14} />,
    }));
  }, [meta]);

  const workspaceOptions = useMemo(() => {
    const seen = new Set<string>();
    const list = facets.workspaces.map((ws) => {
      seen.add(ws.workspaceKey);
      return {
        value: ws.workspaceKey,
        label: ws.workspaceName || ws.workspaceKey,
        meta: ws.workspaceKey !== "__unknown__" ? ws.workspaceKey : undefined,
        tokens: ws.totalTokens,
      };
    });
    if (filter.workspace) {
      for (const k of filter.workspace.split(",")) {
        if (k && !seen.has(k)) list.push({ value: k, label: k, meta: undefined, tokens: 0 });
      }
    }
    return list;
  }, [facets.workspaces, filter.workspace]);

  const modelOptions = useMemo(() => {
    const seen = new Set<string>();
    const list = facets.models.map((m) => {
      seen.add(m.model);
      return {
        value: m.model,
        label: m.modelDisplay || m.model,
        icon: <ModelMark model={m.model} label={m.modelDisplay} size={14} />,
        tokens: m.totalTokens,
      };
    });
    if (filter.model) {
      for (const m of filter.model.split(",")) {
        if (m && !seen.has(m)) {
          list.push({
            value: m,
            label: m,
            icon: <ModelMark model={m} size={14} />,
            tokens: 0,
          });
        }
      }
    }
    return list;
  }, [facets.models, filter.model]);

  const selectedTools = filter.tool ? filter.tool.split(",").filter(Boolean) : [];
  const selectedWorkspaces = filter.workspace ? filter.workspace.split(",").filter(Boolean) : [];
  const selectedModels = filter.model ? filter.model.split(",").filter(Boolean) : [];

  const rows = page?.rows ?? [];
  const total = page?.total ?? 0;
  const startIdx = total === 0 ? 0 : pageIndex * limit + 1;
  const endIdx = Math.min(total, pageIndex * limit + rows.length);

  const hasActiveFilter = Boolean(filter.tool || filter.model || filter.workspace || filter.day);

  const exportPageCsv = () => {
    const dataRows = rows.map((r) => [
      fmtFullTime(r.time),
      toolLabelMap.get(r.tool) ?? r.tool,
      r.modelDisplay || r.model,
      r.workspaceName || r.workspaceKey,
      r.inputOther,
      r.inputCacheRead,
      r.inputCacheCreation,
      r.output,
      r.totalTokens,
      r.latencyMs ?? "",
      r.firstTokenMs ?? "",
      r.costCny.toFixed(6),
      r.priceId,
    ]);
    downloadCsv(
      `doramonitor-requests-p${pageIndex + 1}.csv`,
      ["时间", "工具", "模型", "工作区", "新增输入", "缓存读取", "缓存写入", "输出", "总Token", "延迟(ms)", "TTFT(ms)", "费用(CNY)", "定价规则"],
      dataRows,
    );
  };

  return (
    <div className="space-y-4">
      {/* Filter bar */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <FilterDropdown
            allLabel="全部工具"
            ariaLabel="按工具筛选"
            triggerClassName="w-[155px]"
            value={selectedTools}
            onChange={(next) =>
              onFilterChange({ ...filter, tool: next.length ? next.join(",") : undefined })
            }
            options={toolOptions}
          />
          <FilterDropdown
            allLabel="全部工作区"
            ariaLabel="按工作区筛选"
            triggerClassName="w-[175px]"
            searchable
            searchPlaceholder="搜索工作区..."
            value={selectedWorkspaces}
            onChange={(next) =>
              onFilterChange({ ...filter, workspace: next.length ? next.join(",") : undefined })
            }
            options={workspaceOptions}
          />
          <FilterDropdown
            allLabel="全部模型"
            ariaLabel="按模型筛选"
            triggerClassName="w-[175px]"
            searchable
            searchPlaceholder="搜索模型..."
            value={selectedModels}
            onChange={(next) =>
              onFilterChange({ ...filter, model: next.length ? next.join(",") : undefined })
            }
            options={modelOptions}
          />
          <SegmentedTabs
            value={filter.range === "custom" ? "30d" : filter.range}
            onChange={(next) =>
              onFilterChange({
                ...filter,
                range: next,
                day: undefined,
                start: undefined,
                end: undefined,
                from: undefined,
                to: undefined,
              })
            }
            options={RANGE_OPTIONS}
          />
          {filter.day ? (
            <button
              type="button"
              onClick={() => onFilterChange({ ...filter, day: undefined, range: "30d" })}
              className="inline-flex h-8 items-center gap-1 rounded-md border border-primary/40 bg-primary/12 px-2.5 text-xs font-medium text-primary"
            >
              <span className="num">日期: {filter.day}</span>
              <IconClose size={12} />
            </button>
          ) : null}
        </div>

        <div className="flex items-center gap-2">
          {hasActiveFilter ? (
            <button
              type="button"
              onClick={() => onFilterChange({ range: "30d" })}
              className="inline-flex h-8 items-center gap-1 rounded-md border border-border/80 bg-card px-2.5 text-xs text-muted-foreground hover:bg-secondary hover:text-foreground"
            >
              <IconClose size={13} />
              <span>清除筛选</span>
            </button>
          ) : null}
          <SingleSelect
            ariaLabel="每页条数"
            value={String(limit)}
            onChange={(val) => setLimit(Number(val) || 50)}
            options={PAGE_SIZES}
            className="w-[104px]"
            align="right"
          />
          <button
            type="button"
            onClick={exportPageCsv}
            disabled={rows.length === 0}
            className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border/80 bg-card px-2.5 text-xs text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground disabled:opacity-45"
          >
            <IconDownload size={13} />
            <span>导出本页</span>
          </button>
        </div>
      </div>

      {error ? (
        <div className="rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-xs text-destructive">
          查询失败：{error}
        </div>
      ) : null}

      {/* Requests table */}
      <section className="overflow-hidden rounded-lg border border-border/70 bg-card/80 shadow-card">
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-xs">
            <thead>
              <tr className="border-b border-border/70 bg-secondary/35 text-left text-[11px] text-muted-foreground">
                <th className="py-2.5 pl-4 pr-3 font-medium">时间</th>
                <th className="py-2.5 px-3 font-medium">工具</th>
                <th className="py-2.5 px-3 font-medium">模型</th>
                <th className="py-2.5 px-3 font-medium">工作区</th>
                <th className="py-2.5 px-3 text-right font-medium">Token（总计 / 拆解）</th>
                <th className="py-2.5 px-3 text-right font-medium">延迟 / TTFT</th>
                <th className="py-2.5 pl-3 pr-4 text-right font-medium">费用</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/45">
              {loading && rows.length === 0 ? (
                Array.from({ length: 8 }).map((_, idx) => (
                  <tr key={idx}>
                    <td colSpan={7} className="px-4 py-2.5">
                      <div className="skeleton h-5 w-full" />
                    </td>
                  </tr>
                ))
              ) : rows.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-14 text-center text-xs text-muted-foreground">
                    所选条件下暂无请求记录
                  </td>
                </tr>
              ) : (
                rows.map((rec, idx) => {
                  const rowKey = `${rec.tool}-${rec.time}-${rec.nativeId ?? idx}`;
                  const toolLabel = toolLabelMap.get(rec.tool) ?? rec.tool;
                  return (
                    <tr
                      key={rowKey}
                      onClick={() => setSelected(rec)}
                      className="cursor-pointer transition-colors hover:bg-secondary/50"
                    >
                      <td className="whitespace-nowrap py-2.5 pl-4 pr-3 text-muted-foreground num">
                        {fmtShortTime(rec.time)}
                      </td>
                      <td className="whitespace-nowrap py-2.5 px-3">
                        <span className="inline-flex items-center gap-2 text-foreground">
                          <ProviderMark tool={rec.tool} label={toolLabel} size={15} />
                          <span>{toolLabel}</span>
                        </span>
                      </td>
                      <td className="max-w-[220px] py-2.5 px-3">
                        <div className="flex items-center gap-1.5">
                          <ModelMark model={rec.model} label={rec.modelDisplay} size={14} />
                          <span className="truncate font-medium text-foreground" title={rec.model}>
                            {rec.modelDisplay || rec.model}
                          </span>
                        </div>
                        {rec.requests > 1 ? (
                          <div className="text-[10px] text-muted-foreground num">
                            聚合 {fmtInt(rec.requests)} 次请求
                          </div>
                        ) : null}
                      </td>
                      <td className="max-w-[180px] py-2.5 px-3">
                        <div
                          className="truncate text-muted-foreground"
                          title={rec.workspaceKey || rec.workspaceName}
                        >
                          {rec.workspaceName || "—"}
                        </div>
                      </td>
                      <td className="whitespace-nowrap py-2.5 px-3 text-right num">
                        <div className="font-medium text-foreground">
                          {fmtTokensCompact(rec.totalTokens)}
                        </div>
                        <div className="text-[10px] text-muted-foreground">
                          入 {fmtTokensCompact(rec.inputOther)} · 读{" "}
                          {fmtTokensCompact(rec.inputCacheRead)} · 出{" "}
                          {fmtTokensCompact(rec.output)}
                        </div>
                      </td>
                      <td className="whitespace-nowrap py-2.5 px-3 text-right num">
                        <div className="text-foreground">
                          {fmtLatency(rec.latencyMs ?? rec.durationMs, rec.latencyApprox)}
                        </div>
                        {rec.firstTokenMs ? (
                          <div className="text-[10px] text-muted-foreground">
                            TTFT {fmtLatency(rec.firstTokenMs, rec.ttftApprox)}
                          </div>
                        ) : null}
                      </td>
                      <td className="whitespace-nowrap py-2.5 pl-3 pr-4 text-right num">
                        <div className="inline-flex items-center gap-1 font-medium text-foreground">
                          <span>{fmtMoney(rec.costCny, currency, fxRate)}</span>
                          {rec.costEstimated || rec.sourceCostEstimated ? (
                            <span
                              className="rounded bg-warning/15 px-1 py-0.5 text-[10px] font-normal text-warning"
                              title="基于近似价格或估算拆分计算"
                            >
                              约
                            </span>
                          ) : null}
                        </div>
                        {rec.credits > 0 ? (
                          <div className="text-[10px] text-muted-foreground">
                            {rec.credits.toFixed(2)} cr
                          </div>
                        ) : null}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {/* Pagination bar */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 bg-secondary/20 px-4 py-2.5 text-xs">
          <span className="text-muted-foreground num">
            {total > 0
              ? `第 ${fmtInt(startIdx)}–${fmtInt(endIdx)} 条，共 ${fmtInt(total)} 条`
              : "共 0 条记录"}
          </span>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={pageIndex === 0 || loading}
              onClick={() => setCursorStack((prev) => (prev.length > 1 ? prev.slice(0, -1) : prev))}
              className="inline-flex h-7 items-center gap-1 rounded-md border border-border/80 bg-card px-2.5 text-xs text-foreground transition-colors hover:bg-secondary disabled:opacity-40"
            >
              <IconChevronLeft size={13} />
              <span>上一页</span>
            </button>
            <span className="px-2 text-muted-foreground num">第 {pageIndex + 1} 页</span>
            <button
              type="button"
              disabled={!page?.nextCursor || loading}
              onClick={() => {
                if (page?.nextCursor) {
                  setCursorStack((prev) => [...prev, page.nextCursor!]);
                }
              }}
              className="inline-flex h-7 items-center gap-1 rounded-md border border-border/80 bg-card px-2.5 text-xs text-foreground transition-colors hover:bg-secondary disabled:opacity-40"
            >
              <span>下一页</span>
              <IconChevronRight size={13} />
            </button>
          </div>
        </div>
      </section>

      {/* Request Detail Modal */}
      {selected ? (
        <RequestDetailModal
          record={selected}
          toolLabel={toolLabelMap.get(selected.tool) ?? selected.tool}
          currency={currency}
          fxRate={fxRate}
          onClose={() => setSelected(null)}
        />
      ) : null}
    </div>
  );
}

function RequestDetailModal({
  record,
  toolLabel,
  currency,
  fxRate,
  onClose,
}: {
  record: PricedRequestRecord;
  toolLabel: string;
  currency: Currency;
  fxRate: number;
  onClose: () => void;
}) {
  const extraEntries = Object.entries(record).filter(
    ([key, val]) => !STANDARD_RECORD_KEYS.has(key) && val !== null && val !== undefined,
  );
  const cacheRate = computeCacheHitRate(record);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="请求详情"
      onClick={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="max-h-[85vh] w-full max-w-xl overflow-y-auto rounded-xl border border-border bg-card p-5 shadow-panel"
      >
        <div className="flex items-start justify-between gap-3 border-b border-border/70 pb-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <ProviderMark tool={record.tool} label={toolLabel} size={16} />
              <span className="text-xs font-medium text-muted-foreground">{toolLabel}</span>
              <span className="text-xs text-muted-foreground">·</span>
              <span className="text-xs text-muted-foreground num">{fmtFullTime(record.time)}</span>
            </div>
            <h3 className="mt-1 truncate text-base font-semibold text-foreground">
              {record.modelDisplay || record.model}
            </h3>
            {record.modelResolved && record.modelResolved !== record.modelDisplay ? (
              <p className="truncate font-mono text-[11px] text-muted-foreground">
                {record.model} → {record.modelResolved}
              </p>
            ) : null}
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

        {/* Cost highlight */}
        <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-lg bg-secondary/45 px-3.5 py-3">
          <div>
            <div className="text-[11px] text-muted-foreground">预估费用</div>
            <div className="mt-0.5 flex items-baseline gap-2.5 num">
              <span className="text-xl font-semibold text-foreground">
                {fmtMoney(record.costCny, currency, fxRate)}
              </span>
              <span className="text-xs text-muted-foreground">
                {fmtMoney(record.costCny, currency === "CNY" ? "USD" : "CNY", fxRate)}
              </span>
            </div>
          </div>
          <div className="text-right text-[11px] text-muted-foreground">
            <div className="font-mono text-foreground">{record.priceId || "unpriced"}</div>
            <div className="mt-0.5">
              {record.costEstimated || record.sourceCostEstimated ? "包含估算定价" : "精确目录匹配"}
              {record.credits > 0 ? ` · ${record.credits.toFixed(2)} Credits` : ""}
            </div>
          </div>
        </div>

        {/* Token breakdown grid */}
        <div className="mt-4 grid grid-cols-2 gap-2.5 sm:grid-cols-3">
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
        <dl className="mt-4 grid grid-cols-[110px_minmax(0,1fr)] gap-x-3 gap-y-2 border-t border-border/60 pt-3.5 text-xs">
          <dt className="text-muted-foreground">响应延迟</dt>
          <dd className="num text-foreground">
            {fmtLatency(record.latencyMs, record.latencyApprox)}
            {record.firstTokenMs ? (
              <span className="ml-2 text-muted-foreground">
                (TTFT {fmtLatency(record.firstTokenMs, record.ttftApprox)})
              </span>
            ) : null}
          </dd>

          {record.durationMs ? (
            <>
              <dt className="text-muted-foreground">总耗时</dt>
              <dd className="num text-foreground">{fmtLatency(record.durationMs)}</dd>
            </>
          ) : null}

          <dt className="text-muted-foreground">工作区</dt>
          <dd className="break-all font-mono text-[11px] text-foreground">
            {record.workspaceKey || record.workspaceName || "—"}
          </dd>

          {record.session ? (
            <>
              <dt className="text-muted-foreground">会话 ID</dt>
              <dd className="break-all font-mono text-[11px] text-foreground">{record.session}</dd>
            </>
          ) : null}

          {record.nativeId ? (
            <>
              <dt className="text-muted-foreground">原生记录 ID</dt>
              <dd className="break-all font-mono text-[11px] text-foreground">{record.nativeId}</dd>
            </>
          ) : null}

          {record.modelProvider ? (
            <>
              <dt className="text-muted-foreground">模型提供方</dt>
              <dd className="text-foreground">{record.modelProvider}</dd>
            </>
          ) : null}

          {record.device ? (
            <>
              <dt className="text-muted-foreground">设备</dt>
              <dd className="text-foreground">{record.device}</dd>
            </>
          ) : null}
        </dl>

        {extraEntries.length > 0 ? (
          <div className="mt-4 border-t border-border/60 pt-3">
            <div className="mb-1.5 text-[11px] font-medium text-muted-foreground">扩展属性</div>
            <dl className="grid grid-cols-[130px_minmax(0,1fr)] gap-x-3 gap-y-1 rounded-md bg-secondary/40 p-2.5 text-[11px]">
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
    </div>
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
    <div className="rounded-md border border-border/60 bg-background/40 px-3 py-2">
      <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
        {color ? <span className="h-2 w-2 rounded-full" style={{ backgroundColor: color }} /> : null}
        <span>{label}</span>
      </div>
      <div className="mt-1 text-sm font-semibold text-foreground num">{value}</div>
      {sub ? <div className="mt-0.5 text-[10px] text-muted-foreground num">{sub}</div> : null}
    </div>
  );
}
