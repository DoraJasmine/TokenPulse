import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  Currency,
  ModelRow,
  PricedRequestRecord,
  RecordsPageResponse,
  ToolRow,
  UsageFilterParams,
  UsageMeta,
} from "../types";
import { fetchUsageRecords } from "../lib/api";
import {
  computeCacheHitRate,
  downloadCsv,
  fmtFullTime,
  fmtInt,
  fmtLatency,
  fmtMoney,
  fmtPct,
  fmtShortTime,
  fmtSpeed,
  fmtTokensCompact,
  formatDeviceLabel,
  MAX_PLAUSIBLE_SPEED,
  resolveReasoningEffort,
  readCompactTableDensity,
} from "../lib/format";
import { ProviderMark } from "./ProviderMark";
import { ModelMark } from "./ModelMark";
import { SingleSelect } from "./FilterDropdown";
import { SegmentedTabs } from "./SegmentedControl";
import { IconChevronLeft, IconChevronRight, IconDownload } from "./Icons";

const RequestDetailModal = lazy(() =>
  import("./RequestDetailModal").then((m) => ({ default: m.RequestDetailModal })),
);

interface InsightTablesProps {
  meta: UsageMeta | null;
  currency: Currency;
  fxRate: number;
  revision: string;
  filter: UsageFilterParams;
  tools: ToolRow[];
  models: ModelRow[];
  totalTokens: number;
  loading?: boolean;
  focusLogsSignal?: number;
  onSelectModel: (model: ModelRow) => void;
}

type TableTab = "logs" | "tools" | "models";
type SortField = "name" | "requests" | "cost" | "tokens" | "cache" | "speed";

const PAGE_SIZE_OPTIONS = [
  { value: "20", label: "每页 20" },
  { value: "50", label: "每页 50" },
  { value: "100", label: "每页 100" },
];

const FRESH_ROW_HIGHLIGHT_MS = 4600;

// Persist per-scope seen baselines across page switches (e.g. Overview/Quota -> Insights)
// so requests arriving while away from the Insights page still highlight once the user returns.
const seenLogsByScope = new Map<string, { keys: Set<string>; minTime: number }>();

function recordRowKey(r: PricedRequestRecord): string {
  return `${r.device ?? "local"}|${r.tool}|${r.time}|${r.nativeId ?? ""}|${r.totalTokens}`;
}

function isWindowForeground(): boolean {
  return typeof document !== "undefined" && !document.hidden && document.hasFocus();
}

export function InsightTables({
  meta,
  currency,
  fxRate,
  revision,
  filter,
  tools,
  models,
  totalTokens,
  loading = false,
  focusLogsSignal = 0,
  onSelectModel,
}: InsightTablesProps) {
  const [tab, setTab] = useState<TableTab>("logs");
  const [limit, setLimit] = useState(20);
  const [compact, setCompact] = useState(readCompactTableDensity);
  const filterKey = JSON.stringify(filter);
  const queryKey = `${filterKey}|${limit}`;
  const [cursorState, setCursorState] = useState<{
    key: string;
    stack: (string | undefined)[];
  }>({ key: queryKey, stack: [undefined] });
  const [records, setRecords] = useState<{ scope: string; page: RecordsPageResponse } | null>(null);
  const [logsLoading, setLogsLoading] = useState(false);
  const [logsError, setLogsError] = useState<string | null>(null);
  const [selectedRecord, setSelectedRecord] = useState<PricedRequestRecord | null>(null);
  const [freshRowKeys, setFreshRowKeys] = useState<Set<string>>(() => new Set());
  const pendingFreshKeysRef = useRef<Set<string>>(new Set());
  const freshTimersRef = useRef<Map<string, number>>(new Map());
  const visibleRowsKeySetRef = useRef<Set<string>>(new Set());
  const tabRef = useRef<TableTab>(tab);
  tabRef.current = tab;

  const triggerHighlightForKeys = useCallback((keys: Iterable<string>) => {
    const toPlay: string[] = [];
    for (const key of keys) {
      if (visibleRowsKeySetRef.current.has(key)) {
        toPlay.push(key);
      }
    }
    if (toPlay.length === 0) return;
    setFreshRowKeys((current) => {
      const next = new Set(current);
      for (const key of toPlay) next.add(key);
      return next;
    });
    for (const key of toPlay) {
      const existingTimer = freshTimersRef.current.get(key);
      if (existingTimer != null) window.clearTimeout(existingTimer);
      const timer = window.setTimeout(() => {
        freshTimersRef.current.delete(key);
        setFreshRowKeys((current) => {
          if (!current.has(key)) return current;
          const next = new Set(current);
          next.delete(key);
          return next;
        });
      }, FRESH_ROW_HIGHLIGHT_MS);
      freshTimersRef.current.set(key, timer);
    }
  }, []);

  const flushPendingHighlights = useCallback(() => {
    if (tab !== "logs" || !isWindowForeground()) return;
    if (pendingFreshKeysRef.current.size === 0) return;
    const queued = [...pendingFreshKeysRef.current];
    pendingFreshKeysRef.current.clear();
    triggerHighlightForKeys(queued);
  }, [tab, triggerHighlightForKeys]);

  useEffect(() => {
    const timers = freshTimersRef.current;
    return () => {
      for (const timer of timers.values()) window.clearTimeout(timer);
      timers.clear();
    };
  }, []);

  // Only start fade-out animations when the window becomes visible & focused on the Insights logs tab.
  useEffect(() => {
    flushPendingHighlights();
    const onWake = () => flushPendingHighlights();
    window.addEventListener("focus", onWake);
    document.addEventListener("visibilitychange", onWake);
    return () => {
      window.removeEventListener("focus", onWake);
      document.removeEventListener("visibilitychange", onWake);
    };
  }, [flushPendingHighlights]);

  useEffect(() => {
    if (focusLogsSignal > 0) setTab("logs");
  }, [focusLogsSignal]);

  const [toolSort, setToolSort] = useState<{ field: SortField; dir: "asc" | "desc" }>({
    field: "tokens",
    dir: "desc",
  });
  const [modelSort, setModelSort] = useState<{ field: SortField; dir: "asc" | "desc" }>({
    field: "tokens",
    dir: "desc",
  });

  const activeStack = cursorState.key === queryKey ? cursorState.stack : [undefined];
  const currentAfter = activeStack[activeStack.length - 1];
  const pageIndex = activeStack.length - 1;
  const scope = `${queryKey}|${currentAfter ?? ""}`;
  const recordsPage = records?.scope === scope ? records.page : null;

  useEffect(() => {
    const controller = new AbortController();
    setLogsLoading(true);
    setLogsError(null);
    fetchUsageRecords(filter, { limit, after: currentAfter, signal: controller.signal })
      .then((res) => {
        if (controller.signal.aborted) return;
        const incoming = res.rows ?? [];
        const incomingKeys = incoming.map(recordRowKey);
        visibleRowsKeySetRef.current = new Set(incomingKeys);
        for (const key of pendingFreshKeysRef.current) {
          if (!visibleRowsKeySetRef.current.has(key)) pendingFreshKeysRef.current.delete(key);
        }
        const minIncomingTime = incoming.reduce(
          (min, item) => (item.time < min ? item.time : min),
          Number.POSITIVE_INFINITY,
        );
        const prev = seenLogsByScope.get(scope);
        if (!prev) {
          // First load for this filter/page in this app session: record baseline without flashing.
          for (const timer of freshTimersRef.current.values()) window.clearTimeout(timer);
          freshTimersRef.current.clear();
          pendingFreshKeysRef.current.clear();
          setFreshRowKeys(new Set());
          if (seenLogsByScope.size >= 24) {
            const oldestKey = seenLogsByScope.keys().next().value;
            if (oldestKey !== undefined) seenLogsByScope.delete(oldestKey);
          }
          seenLogsByScope.set(scope, {
            keys: new Set(incomingKeys),
            minTime: Number.isFinite(minIncomingTime) ? minIncomingTime : 0,
          });
        } else if (!currentAfter && incoming.length > 0) {
          // Live update or return to Insights page 1: detect newly arrived requests.
          const newlyAdded: string[] = [];
          for (let idx = 0; idx < incoming.length; idx++) {
            const key = incomingKeys[idx];
            if (!prev.keys.has(key) && (prev.keys.size === 0 || incoming[idx].time >= prev.minTime)) {
              newlyAdded.push(key);
            }
          }
          const nextSeen = new Set(prev.keys);
          for (const key of incomingKeys) nextSeen.add(key);
          if (nextSeen.size > 400) {
            seenLogsByScope.set(scope, {
              keys: new Set(incomingKeys),
              minTime: Number.isFinite(minIncomingTime) ? minIncomingTime : prev.minTime,
            });
          } else {
            seenLogsByScope.set(scope, {
              keys: nextSeen,
              minTime: Number.isFinite(minIncomingTime)
                ? Math.min(prev.minTime, minIncomingTime)
                : prev.minTime,
            });
          }
          if (newlyAdded.length > 0) {
            if (tabRef.current === "logs" && isWindowForeground()) {
              triggerHighlightForKeys(newlyAdded);
            } else {
              // Hold until the user focuses TokenPulse and views Insights -> 请求日志.
              for (const key of newlyAdded) pendingFreshKeysRef.current.add(key);
            }
          }
        }
        setRecords({ scope, page: res });
        setLogsLoading(false);
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) {
          setLogsError(err instanceof Error ? err.message : "加载请求日志失败");
          setLogsLoading(false);
        }
      });
    return () => controller.abort();
  }, [filterKey, limit, currentAfter, revision, triggerHighlightForKeys]);

  const toolLabelMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of meta?.tools ?? []) map.set(item.id, item.label);
    return map;
  }, [meta]);

  const deviceLabelMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of meta?.devices ?? []) {
      map.set(item.id, item.id === "local" ? "本机" : item.label);
    }
    return map;
  }, [meta?.devices]);

  const sortedTools = useMemo(() => {
    const list = [...tools];
    list.sort((a, b) => {
      const mul = toolSort.dir === "desc" ? -1 : 1;
      if (toolSort.field === "name") return mul * (a.label || a.tool).localeCompare(b.label || b.tool);
      if (toolSort.field === "requests") return mul * (a.requests - b.requests);
      if (toolSort.field === "cost") return mul * (a.costCny - b.costCny);
      if (toolSort.field === "cache") return mul * (computeCacheHitRate(a) - computeCacheHitRate(b));
      if (toolSort.field === "speed") {
        const av = typeof a.avgSpeed === "number" && a.avgSpeed > 0 ? a.avgSpeed : null;
        const bv = typeof b.avgSpeed === "number" && b.avgSpeed > 0 ? b.avgSpeed : null;
        if (av === null && bv === null) return b.totalTokens - a.totalTokens;
        if (av === null) return 1;
        if (bv === null) return -1;
        return mul * (av - bv);
      }
      return mul * (a.totalTokens - b.totalTokens);
    });
    return list;
  }, [tools, toolSort]);

  const sortedModels = useMemo(() => {
    const list = [...models];
    list.sort((a, b) => {
      const mul = modelSort.dir === "desc" ? -1 : 1;
      if (modelSort.field === "name") {
        return mul * (a.modelDisplay || a.model).localeCompare(b.modelDisplay || b.model);
      }
      if (modelSort.field === "requests") return mul * (a.requests - b.requests);
      if (modelSort.field === "cost") return mul * (a.costCny - b.costCny);
      if (modelSort.field === "cache") {
        return mul * (computeCacheHitRate(a) - computeCacheHitRate(b));
      }
      if (modelSort.field === "speed") {
        const av = typeof a.avgSpeed === "number" && a.avgSpeed > 0 ? a.avgSpeed : null;
        const bv = typeof b.avgSpeed === "number" && b.avgSpeed > 0 ? b.avgSpeed : null;
        if (av === null && bv === null) return b.totalTokens - a.totalTokens;
        if (av === null) return 1;
        if (bv === null) return -1;
        return mul * (av - bv);
      }
      return mul * (a.totalTokens - b.totalTokens);
    });
    return list;
  }, [models, modelSort]);

  const toggleSort = (
    setter: React.Dispatch<React.SetStateAction<{ field: SortField; dir: "asc" | "desc" }>>,
    field: SortField,
  ) => {
    setter((prev) =>
      prev.field === field ? { field, dir: prev.dir === "desc" ? "asc" : "desc" } : { field, dir: "desc" },
    );
  };

  const rows: PricedRequestRecord[] = recordsPage?.rows ?? [];
  const hasMultiDevice =
    (meta?.devices?.length ?? 0) > 1 ||
    rows.some((r) => Boolean(r.device && r.device !== "local"));
  const logColCount = hasMultiDevice ? 10 : 9;
  const logTotal = recordsPage?.total ?? 0;
  const startIdx = logTotal === 0 ? 0 : pageIndex * limit + 1;
  const endIdx = Math.min(logTotal, pageIndex * limit + rows.length);
  const cellPad = compact ? "py-2" : "py-3";

  const tabOptions: { value: TableTab; label: string }[] = [
    { value: "logs", label: `请求日志 (${fmtInt(logTotal)})` },
    { value: "tools", label: `工具 (${tools.length})` },
    { value: "models", label: `模型 (${models.length})` },
  ];

  const exportLogsCsv = () => {
    const dataRows = rows.map((r) => [
      fmtFullTime(r.time),
      !r.device || r.device === "local" ? "本机" : formatDeviceLabel(r.device, deviceLabelMap),
      toolLabelMap.get(r.tool) ?? r.tool,
      r.modelDisplay || r.model,
      resolveReasoningEffort(r.reasoningEffort, r.model)?.shortLabel ?? "",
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
      `tokenpulse-logs-p${pageIndex + 1}.csv`,
      ["时间", "设备", "工具", "模型", "思考强度", "工作区", "新增输入", "缓存读取", "缓存写入", "输出", "总Token", "延迟(ms)", "TTFT(ms)", "费用(CNY)", "定价规则"],
      dataRows,
    );
  };

  return (
    <section className="overflow-hidden rounded-lg border border-border/70 bg-card/85 shadow-card">
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
        <SegmentedTabs value={tab} onChange={setTab} options={tabOptions} />

        <div className="flex items-center gap-2">
          {tab === "logs" ? (
            <>
              <SingleSelect
                ariaLabel="每页条数"
                value={String(limit)}
                onChange={(v) => setLimit(Number(v) || 20)}
                options={PAGE_SIZE_OPTIONS}
                className="w-[96px]"
                align="right"
              />
              <button
                type="button"
                disabled={rows.length === 0}
                onClick={exportLogsCsv}
                className="inline-flex h-8 items-center gap-1 rounded-md border border-border/80 bg-card px-2.5 text-xs text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground disabled:opacity-40"
                title="导出当前页请求日志为 CSV"
              >
                <IconDownload size={12} />
                <span>导出本页</span>
              </button>
            </>
          ) : null}
          <button
            type="button"
            onClick={() =>
              setCompact((v) => {
                const next = !v;
                try {
                  localStorage.setItem("dm_table_density", next ? "compact" : "comfortable");
                } catch {
                  /* ignore */
                }
                return next;
              })
            }
            className="h-8 rounded-md border border-border/80 bg-card px-2.5 text-xs text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
            title="切换表格行距密度"
          >
            {compact ? "紧凑" : "舒适"}
          </button>
        </div>
      </div>

      {tab === "logs" ? (
        <>
          <div className="max-h-[480px] overflow-auto border-y border-border/60">
            <table className="w-full border-collapse text-xs">
              <thead className="sticky top-0 z-10 bg-card/95 backdrop-blur-sm">
                <tr className="border-b border-border/70 text-left text-[11px] text-muted-foreground">
                  <th className="py-2.5 pl-4 pr-3 font-medium">时间</th>
                  {hasMultiDevice ? <th className="py-2.5 px-3 font-medium">设备</th> : null}
                  <th className="py-2.5 px-3 font-medium">应用</th>
                  <th className="py-2.5 px-3 font-medium">模型</th>
                  <th className="py-2.5 px-3 text-right font-medium">费用</th>
                  <th className="py-2.5 px-3 text-right font-medium">输入</th>
                  <th className="py-2.5 px-3 text-right font-medium">输出</th>
                  <th className="py-2.5 px-3 text-right font-medium">缓存命中</th>
                  <th className="py-2.5 px-3 text-right font-medium">速度</th>
                  <th className="py-2.5 pl-3 pr-4 text-right font-medium">TTFT</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/45">
                {logsError ? (
                  <tr>
                    <td colSpan={logColCount} className="py-10 text-center text-xs text-destructive">
                      {logsError}
                    </td>
                  </tr>
                ) : (logsLoading || loading) && rows.length === 0 ? (
                  <tr>
                    <td colSpan={logColCount} className="py-10 text-center text-xs text-muted-foreground">
                      加载中...
                    </td>
                  </tr>
                ) : rows.length === 0 ? (
                  <tr>
                    <td colSpan={logColCount} className="py-10 text-center text-xs text-muted-foreground">
                      所选条件下暂无请求日志
                    </td>
                  </tr>
                ) : (
                  rows.map((r, i) => {
                    const toolLabel = toolLabelMap.get(r.tool) ?? r.tool;
                    const isLocalDevice = !r.device || r.device === "local";
                    const devLabel = isLocalDevice
                      ? "本机"
                      : formatDeviceLabel(r.device!, deviceLabelMap);
                    const durSec =
                      r.durationMs != null && r.durationMs > 0
                        ? r.durationMs / 1000
                        : r.latencyMs != null && r.latencyMs > 0
                          ? (r.firstTokenMs != null && r.firstTokenMs > 0 && r.latencyMs > r.firstTokenMs
                              ? r.latencyMs - r.firstTokenMs
                              : r.latencyMs) / 1000
                          : null;
                    const rawSpeed =
                      r.output > 0 && durSec != null && durSec > 0 ? r.output / durSec : null;
                    const speed =
                      rawSpeed != null && rawSpeed <= MAX_PLAUSIBLE_SPEED ? rawSpeed : null;
                    const effort = resolveReasoningEffort(r.reasoningEffort, r.model);
                    const rowKey = recordRowKey(r);
                    const isFresh = freshRowKeys.has(rowKey);
                    return (
                      <tr
                        key={`${r.device ?? "local"}-${r.tool}-${r.time}-${r.nativeId ?? i}`}
                        onClick={() => setSelectedRecord(r)}
                        className={`cursor-pointer transition-colors hover:bg-secondary/45${isFresh ? " row-fresh-highlight" : ""}`}
                      >
                        <td className={`whitespace-nowrap pl-4 pr-3 text-muted-foreground num ${cellPad}`}>
                          {fmtShortTime(r.time)}
                        </td>
                        {hasMultiDevice ? (
                          <td className={`whitespace-nowrap px-3 ${cellPad}`}>
                            <span
                              className={`inline-flex items-center rounded px-1.5 py-0.5 text-[10px] font-medium ${
                                isLocalDevice
                                  ? "bg-secondary/80 text-muted-foreground"
                                  : "bg-primary/10 text-primary"
                              }`}
                            >
                              {devLabel}
                            </span>
                          </td>
                        ) : null}
                        <td className={`whitespace-nowrap px-3 ${cellPad}`}>
                          <span className="inline-flex items-center gap-2 text-foreground">
                            <ProviderMark tool={r.tool} label={toolLabel} size={15} />
                            <span>{toolLabel}</span>
                          </span>
                        </td>
                        <td className={`max-w-[260px] px-3 ${cellPad}`}>
                          <span className="inline-flex max-w-full items-center gap-1.5">
                            <ModelMark model={r.model} label={r.modelDisplay} size={14} />
                            <span
                              className="truncate font-medium text-foreground"
                              title={r.modelDisplay && r.model !== r.modelDisplay ? r.model : undefined}
                            >
                              {r.modelDisplay || r.model}
                            </span>
                            {effort ? (
                              <span
                                title={`思考强度：${effort.label}`}
                                className={`shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px] leading-none font-medium ${effort.badgeClass}`}
                              >
                                {effort.shortLabel}
                              </span>
                            ) : null}
                          </span>
                        </td>
                        <td className={`whitespace-nowrap px-3 text-right font-medium text-foreground num ${cellPad}`}>
                          {fmtMoney(r.costCny, currency, fxRate)}
                        </td>
                        <td className={`whitespace-nowrap px-3 text-right text-muted-foreground num ${cellPad}`}>
                          {fmtTokensCompact(r.inputOther + r.inputCacheRead + r.inputCacheCreation)}
                        </td>
                        <td className={`whitespace-nowrap px-3 text-right text-muted-foreground num ${cellPad}`}>
                          {fmtTokensCompact(r.output)}
                        </td>
                        <td className={`whitespace-nowrap px-3 text-right text-muted-foreground num ${cellPad}`}>
                          {fmtPct(computeCacheHitRate(r))}
                        </td>
                        <td className={`whitespace-nowrap px-3 text-right text-muted-foreground num ${cellPad}`}>
                          {fmtSpeed(speed, { decimals: 0 })}
                        </td>
                        <td className={`whitespace-nowrap pl-3 pr-4 text-right text-muted-foreground num ${cellPad}`}>
                          {fmtLatency(r.firstTokenMs, r.ttftApprox)}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-xs">
            <span className="text-muted-foreground num">
              {logTotal > 0
                ? `第 ${fmtInt(startIdx)}–${fmtInt(endIdx)} 条，共 ${fmtInt(logTotal)} 条`
                : "共 0 条记录"}
            </span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                disabled={pageIndex === 0 || logsLoading}
                onClick={() =>
                  setCursorState((prev) => {
                    const base = prev.key === queryKey ? prev.stack : [undefined];
                    return { key: queryKey, stack: base.length > 1 ? base.slice(0, -1) : base };
                  })
                }
                className="inline-flex h-7 items-center gap-1 rounded-md border border-border/80 bg-card px-2.5 text-xs text-foreground hover:bg-secondary disabled:opacity-40"
              >
                <IconChevronLeft size={13} />
                <span>上一页</span>
              </button>
              <span className="px-2 text-muted-foreground num">第 {pageIndex + 1} 页</span>
              <button
                type="button"
                disabled={!recordsPage?.nextCursor || logsLoading}
                onClick={() => {
                  if (recordsPage?.nextCursor) {
                    const nextCursor = recordsPage.nextCursor;
                    setCursorState((prev) => {
                      const base = prev.key === queryKey ? prev.stack : [undefined];
                      return { key: queryKey, stack: [...base, nextCursor] };
                    });
                  }
                }}
                className="inline-flex h-7 items-center gap-1 rounded-md border border-border/80 bg-card px-2.5 text-xs text-foreground hover:bg-secondary disabled:opacity-40"
              >
                <span>下一页</span>
                <IconChevronRight size={13} />
              </button>
            </div>
          </div>
        </>
      ) : tab === "tools" ? (
        <div className="max-h-[480px] overflow-auto border-t border-border/60">
          <table className="w-full border-collapse text-xs">
            <thead className="sticky top-0 z-10 bg-card/95 backdrop-blur-sm">
              <tr className="border-b border-border/70 text-left text-[11px] text-muted-foreground">
                <SortTh label="应用" field="name" active={toolSort} onClick={(f) => toggleSort(setToolSort, f)} className="pl-4 pr-3" />
                <SortTh label="请求数" field="requests" active={toolSort} onClick={(f) => toggleSort(setToolSort, f)} align="right" />
                <SortTh label="费用" field="cost" active={toolSort} onClick={(f) => toggleSort(setToolSort, f)} align="right" />
                <th className="py-2.5 px-3 text-right font-medium">占比</th>
                <SortTh label="缓存命中" field="cache" active={toolSort} onClick={(f) => toggleSort(setToolSort, f)} align="right" />
                <SortTh
                  label="速度"
                  field="speed"
                  active={toolSort}
                  onClick={(f) => toggleSort(setToolSort, f)}
                  align="right"
                  title="加权平均输出速度（有耗时记录的请求总输出 Token ÷ 总生成耗时，自动排除异常突刺）"
                />
                <SortTh label="Token" field="tokens" active={toolSort} onClick={(f) => toggleSort(setToolSort, f)} align="right" className="pl-3 pr-4" />
              </tr>
            </thead>
            <tbody className="divide-y divide-border/45">
              {sortedTools.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-10 text-center text-xs text-muted-foreground">
                    所选条件下暂无工具统计
                  </td>
                </tr>
              ) : (
                sortedTools.map((row) => (
                  <tr key={row.tool} className="hover:bg-secondary/45">
                    <td className={`pl-4 pr-3 ${cellPad}`}>
                      <span className="inline-flex items-center gap-2 font-medium text-foreground">
                        <ProviderMark tool={row.tool} label={row.label} size={16} />
                        <span>{row.label}</span>
                      </span>
                    </td>
                    <td className={`px-3 text-right text-muted-foreground num ${cellPad}`}>
                      {fmtInt(row.requests)}
                    </td>
                    <td className={`px-3 text-right font-medium text-foreground num ${cellPad}`}>
                      {fmtMoney(row.costCny, currency, fxRate)}
                    </td>
                    <td className={`px-3 text-right text-muted-foreground num ${cellPad}`}>
                      {fmtPct(totalTokens > 0 ? row.totalTokens / totalTokens : 0)}
                    </td>
                    <td className={`px-3 text-right text-muted-foreground num ${cellPad}`}>
                      {fmtPct(computeCacheHitRate(row))}
                    </td>
                    <td className={`whitespace-nowrap px-3 text-right text-muted-foreground num ${cellPad}`}>
                      {fmtSpeed(row.avgSpeed)}
                    </td>
                    <td className={`pl-3 pr-4 text-right font-medium text-foreground num ${cellPad}`}>
                      {fmtTokensCompact(row.totalTokens)}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="max-h-[480px] overflow-auto border-t border-border/60">
          <table className="w-full border-collapse text-xs">
            <thead className="sticky top-0 z-10 bg-card/95 backdrop-blur-sm">
              <tr className="border-b border-border/70 text-left text-[11px] text-muted-foreground">
                <SortTh label="模型" field="name" active={modelSort} onClick={(f) => toggleSort(setModelSort, f)} className="pl-4 pr-3" />
                <th className="py-2.5 px-3 font-medium">使用工具</th>
                <SortTh label="请求数" field="requests" active={modelSort} onClick={(f) => toggleSort(setModelSort, f)} align="right" />
                <SortTh label="费用" field="cost" active={modelSort} onClick={(f) => toggleSort(setModelSort, f)} align="right" />
                <th className="py-2.5 px-3 text-right font-medium">占比</th>
                <SortTh label="缓存命中" field="cache" active={modelSort} onClick={(f) => toggleSort(setModelSort, f)} align="right" />
                <SortTh
                  label="速度"
                  field="speed"
                  active={modelSort}
                  onClick={(f) => toggleSort(setModelSort, f)}
                  align="right"
                  title="加权平均输出速度（有耗时记录的请求总输出 Token ÷ 总生成耗时，自动排除异常突刺）"
                />
                <SortTh label="Token" field="tokens" active={modelSort} onClick={(f) => toggleSort(setModelSort, f)} align="right" className="pl-3 pr-4" />
              </tr>
            </thead>
            <tbody className="divide-y divide-border/45">
              {sortedModels.length === 0 ? (
                <tr>
                  <td colSpan={8} className="py-10 text-center text-xs text-muted-foreground">
                    所选条件下暂无模型统计
                  </td>
                </tr>
              ) : (
                sortedModels.map((m) => (
                  <tr
                    key={m.model}
                    onClick={() => onSelectModel(m)}
                    className="cursor-pointer transition-colors hover:bg-secondary/45"
                  >
                    <td className={`pl-4 pr-3 ${cellPad}`}>
                      <span className="inline-flex items-center gap-2 font-medium text-foreground">
                        <ModelMark model={m.model} label={m.modelDisplay} size={15} />
                        <span title={m.modelDisplay && m.model !== m.modelDisplay ? m.model : undefined}>
                          {m.modelDisplay || m.model}
                        </span>
                      </span>
                    </td>
                    <td className={`px-3 ${cellPad}`}>
                      <span className="inline-flex items-center gap-1.5">
                        {(m.tools ?? []).map((t) => (
                          <ProviderMark key={t} tool={t} size={15} />
                        ))}
                      </span>
                    </td>
                    <td className={`px-3 text-right text-muted-foreground num ${cellPad}`}>
                      {fmtInt(m.requests)}
                    </td>
                    <td className={`px-3 text-right font-medium text-foreground num ${cellPad}`}>
                      {fmtMoney(m.costCny, currency, fxRate)}
                    </td>
                    <td className={`px-3 text-right text-muted-foreground num ${cellPad}`}>
                      {fmtPct(totalTokens > 0 ? m.totalTokens / totalTokens : 0)}
                    </td>
                    <td className={`px-3 text-right text-muted-foreground num ${cellPad}`}>
                      {fmtPct(computeCacheHitRate(m))}
                    </td>
                    <td className={`whitespace-nowrap px-3 text-right text-muted-foreground num ${cellPad}`}>
                      {fmtSpeed(m.avgSpeed)}
                    </td>
                    <td className={`pl-3 pr-4 text-right font-medium text-foreground num ${cellPad}`}>
                      {fmtTokensCompact(m.totalTokens)}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      )}

      {selectedRecord ? (
        <Suspense fallback={null}>
          <RequestDetailModal
            record={selectedRecord}
            toolLabel={toolLabelMap.get(selectedRecord.tool) ?? selectedRecord.tool}
            deviceLabel={
              !selectedRecord.device || selectedRecord.device === "local"
                ? "本机"
                : formatDeviceLabel(selectedRecord.device, deviceLabelMap)
            }
            currency={currency}
            fxRate={fxRate}
            onClose={() => setSelectedRecord(null)}
          />
        </Suspense>
      ) : null}
    </section>
  );
}

function SortTh({
  label,
  field,
  active,
  onClick,
  align = "left",
  className = "px-3",
  title,
}: {
  label: string;
  field: SortField;
  active: { field: SortField; dir: "asc" | "desc" };
  onClick: (f: SortField) => void;
  align?: "left" | "right";
  className?: string;
  title?: string;
}) {
  const isCurrent = active.field === field;
  return (
    <th
      title={title}
      className={`py-2.5 font-medium ${align === "right" ? "text-right" : "text-left"} ${className}`}
    >
      <button
        type="button"
        onClick={() => onClick(field)}
        className="inline-flex items-center gap-1 hover:text-foreground"
      >
        <span>{label}</span>
        {isCurrent ? <span className="text-[10px] text-primary">{active.dir === "desc" ? "↓" : "↑"}</span> : null}
      </button>
    </th>
  );
}
