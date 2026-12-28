import { lazy, Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type {
  Currency,
  DailyRow,
  ModelRow,
  PricedRequestRecord,
  RecordsPageResponse,
  ToolRow,
  UsageFilterParams,
  UsageMeta,
} from "../types";
import { Button } from "./Button";
import { fetchUsageRecords, requestActivity } from "../lib/api";
import { nextTableSort, sortInsightRows, type SortField, type TableSort } from "../lib/tableSort";
import {
  computeCacheHitRate,
  computeRequestOverallSpeed,
  computeRequestSpeed,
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
  isUnpriced,
  resolveReasoningEffort,
  readCompactTableDensity,
  unpricedNote,
} from "../lib/format";
import { ProviderMark } from "./ProviderMark";
import { ModelMark } from "./ModelMark";
import { SingleSelect } from "./FilterDropdown";
import { HoverCard } from "./HoverCard";
import { SegmentedTabs } from "./SegmentedControl";
import { IconChevronLeft, IconChevronRight, IconDownload, IconRequests } from "./Icons";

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
  daily?: DailyRow[];
  totalTokens: number;
  loading?: boolean;
  staleDetails: boolean;
  boundary: string;
  mainFailed: boolean;
  commitAux: (signal: AbortSignal, commit: () => void) => void;
  focusLogsSignal?: number;
  drilldownChips?: ReactNode;
  onClearFilters?: () => void;
  onSelectModel: (model: ModelRow) => void;
  onSelectDay?: (date: string) => void;
}

type TableTab = "logs" | "models" | "tools" | "daily";
type SpeedDisplayMode = "both" | "generation" | "overall";

const TTFT_TITLE = "加权平均首字延迟（从发出请求到收到首个有效输出 Token 的耗时均值，仅统计有效首字样本并自动排除 >10 分钟异常突刺；~ 表示基于日志事件估算）";
const SPEED_GEN_TIP = "生成速度（不含 TTFT）：输出 Token ÷ 流式生成耗时。仅统计 ≥100 tok、≥250ms、≤1,000 tok/s 的请求；无独立生成耗时时依次按 总延迟 − TTFT 或 总延迟 回退。";
const SPEED_OVERALL_TIP = "整体速度（含 TTFT）：输出 Token ÷ 总响应延迟。仅统计 ≥100 tok、≥250ms、≤1,000 tok/s 的请求，反映端到端输出效率。";
const SPEED_AVG_TITLE = "加权平均生成速度（不含 TTFT）：合格请求总输出 Token ÷ 总生成耗时，自动排除异常突刺";

const SPEED_DISPLAY_STORAGE_KEY = "dm_log_speed_display";
const SPEED_DISPLAY_OPTIONS: { value: SpeedDisplayMode; label: string; meta: string }[] = [
  { value: "both", label: "双速度", meta: "生成与整体" },
  { value: "generation", label: "生成速度", meta: "不含 TTFT" },
  { value: "overall", label: "整体速度", meta: "含 TTFT" },
];

function readSpeedDisplayMode(): SpeedDisplayMode {
  try {
    const raw = localStorage.getItem(SPEED_DISPLAY_STORAGE_KEY);
    return raw === "generation" || raw === "overall" || raw === "both" ? raw : "both";
  } catch {
    return "both";
  }
}

const PAGE_SIZE_OPTIONS = [
  { value: "20", label: "每页 20" },
  { value: "50", label: "每页 50" },
  { value: "100", label: "每页 100" },
];

const FRESH_ROW_HIGHLIGHT_MS = 4600;

interface LogPage {
  pageIndex: number;
  limit: number;
  scope: string;
  page: RecordsPageResponse;
  keys: string[];
  pending: Set<string>;
}

function useLogHighlights(
  scope: string,
  records: LogPage | null,
  setRecords: React.Dispatch<React.SetStateAction<LogPage | null>>,
) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [freshKeys, setFreshKeys] = useState<Set<string>>(() => new Set());
  const timersRef = useRef(new Set<number>());
  const showingLogs = Boolean(records);

  useEffect(() => {
    setFreshKeys(new Set());
    const timers = timersRef.current;
    return () => {
      for (const timer of timers) window.clearTimeout(timer);
      timers.clear();
    };
  }, [scope, showingLogs]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || !records?.pending.size) return;

    let disposed = false;
    const visible = new Set<Element>();
    const flush = () => {
      if (disposed || document.hidden || !document.hasFocus() || !visible.has(container)) return;
      const started = new Set<string>();
      for (const row of visible) {
        const index = row.getAttribute("data-pending");
        if (index === null) continue;
        const key = records.keys[Number(index)];
        if (!records.pending.has(key)) continue;
        visible.delete(row);
        requestActivity.markHighlighted(key);
        started.add(key);
      }
      if (!started.size) return;
      setRecords((current) => {
        if (current?.scope !== scope) return current;
        const pending = new Set(current.pending);
        for (const key of started) pending.delete(key);
        return { ...current, pending };
      });
      setFreshKeys((current) => new Set([...current, ...started]));
      const timer = window.setTimeout(() => {
        timersRef.current.delete(timer);
        setFreshKeys((current) => {
          const next = new Set(current);
          for (const key of started) next.delete(key);
          return next;
        });
      }, FRESH_ROW_HIGHLIGHT_MS);
      timersRef.current.add(timer);
    };

    // A null root also accounts for the page viewport when the log itself can scroll.
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting && entry.intersectionRatio > 0) visible.add(entry.target);
        else visible.delete(entry.target);
      }
      flush();
    }, { threshold: [0, 0.01] });
    observer.observe(container);
    for (const row of container.querySelectorAll("[data-pending]")) observer.observe(row);
    window.addEventListener("focus", flush);
    document.addEventListener("visibilitychange", flush);
    return () => {
      disposed = true;
      observer.disconnect();
      visible.clear();
      window.removeEventListener("focus", flush);
      document.removeEventListener("visibilitychange", flush);
    };
  }, [records, scope, setRecords]);

  return { containerRef, freshKeys };
}

export function InsightTables({
  meta,
  currency,
  fxRate,
  revision,
  filter,
  tools,
  models,
  daily = [],
  totalTokens,
  loading = false,
  staleDetails,
  boundary,
  mainFailed,
  commitAux,
  focusLogsSignal = 0,
  drilldownChips,
  onClearFilters,
  onSelectModel,
  onSelectDay,
}: InsightTablesProps) {
  const [tab, setTab] = useState<TableTab>("logs");
  const [limit, setLimit] = useState(20);
  const [compact, setCompact] = useState(readCompactTableDensity);
  const [speedDisplay, setSpeedDisplay] = useState<SpeedDisplayMode>(readSpeedDisplayMode);
  const filterKey = JSON.stringify(filter);
  const queryKey = `${filterKey}|${limit}`;
  const [cursorState, setCursorState] = useState<{
    key: string;
    stack: (string | undefined)[];
  }>({ key: queryKey, stack: [undefined] });
  const [records, setRecords] = useState<LogPage | null>(null);
  const [logsLoading, setLogsLoading] = useState(false);
  const [slow, setSlow] = useState(false);
  const requestSeq = useRef(0);
  const anchorAfterPage = useRef(false);
  const [logsError, setLogsError] = useState<string | null>(null);
  const [selectedRecord, setSelectedRecord] = useState<PricedRequestRecord | null>(null);

  useEffect(() => {
    if (focusLogsSignal > 0) setTab("logs");
  }, [focusLogsSignal]);

  const [toolSort, setToolSort] = useState<TableSort>({
    field: "tokens",
    dir: "desc",
  });
  const [modelSort, setModelSort] = useState<TableSort>({
    field: "tokens",
    dir: "desc",
  });

  const activeStack = cursorState.key === queryKey ? cursorState.stack : [undefined];
  const currentAfter = activeStack[activeStack.length - 1];
  const pageIndex = activeStack.length - 1;
  const scope = `${boundary}|${queryKey}|${currentAfter ?? ""}`;
  const visiblePage = records?.scope === scope && !loading && !mainFailed ? records : null;
  const recordsPage = records?.page;
  const logsLocked = !visiblePage || logsLoading || Boolean(logsError);
  const { containerRef, freshKeys } = useLogHighlights(
    scope,
    tab === "logs" && !logsError ? visiblePage : null,
    setRecords,
  );

  useEffect(() => {
    const controller = new AbortController();
    const seq = ++requestSeq.current;
    setLogsLoading(true);
    setLogsError(null);
    setSlow(false);
    const hint = window.setTimeout(() => setSlow(true), 500);
    fetchUsageRecords(filter, { limit, after: currentAfter, signal: controller.signal })
      .then((res) => {
        if (seq !== requestSeq.current || controller.signal.aborted) return;
        commitAux(controller.signal, () => {
          window.clearTimeout(hint);
          const { keys, pending } = requestActivity.observePage(
            scope, res.rows ?? [], !currentAfter, Date.now(),
          );
          setRecords({ scope, page: res, pageIndex, limit, keys, pending });
          setLogsLoading(false);
          setSlow(false);
        });
      })
      .catch((err: unknown) => {
        if (seq !== requestSeq.current || controller.signal.aborted) return;
        window.clearTimeout(hint);
        setLogsError(err instanceof Error ? err.message : "加载请求日志失败");
        setLogsLoading(false);
        setSlow(false);
      });
    return () => {
      window.clearTimeout(hint);
      controller.abort();
    };
  }, [filter, limit, currentAfter, revision, scope, pageIndex, commitAux]);

  // A new page opens at its first row inside a table that scrolls on its own.
  // The page itself stays where it is, so the pager under the table stays in reach.
  useEffect(() => {
    if (!anchorAfterPage.current || logsLocked) return;
    anchorAfterPage.current = false;
    if (containerRef.current) containerRef.current.scrollTop = 0;
  }, [logsLocked, containerRef]);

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

  const sortedTools = useMemo(() => sortInsightRows(tools, toolSort), [tools, toolSort]);
  const sortedModels = useMemo(() => sortInsightRows(models, modelSort), [models, modelSort]);
  const sortedDaily = useMemo(
    () => [...daily].sort((a, b) => b.date.localeCompare(a.date)),
    [daily],
  );

  const toggleSort = (setter: React.Dispatch<React.SetStateAction<TableSort>>, field: SortField) => {
    setter((prev) => nextTableSort(prev, field));
  };

  const rows: PricedRequestRecord[] = recordsPage?.rows ?? [];
  const hasMultiDevice =
    (meta?.devices?.length ?? 0) > 1 ||
    rows.some((r) => Boolean(r.device && r.device !== "local"));
  const showGenSpeed = speedDisplay !== "overall";
  const showOverallSpeed = speedDisplay !== "generation";
  const logColCount =
    8 + (hasMultiDevice ? 1 : 0) + (showGenSpeed ? 1 : 0) + (showOverallSpeed ? 1 : 0);
  const logTotal = recordsPage?.total ?? 0;
  const displayedPage = records?.pageIndex ?? 0;
  const offset = displayedPage * (records?.limit ?? limit);
  const startIdx = logTotal === 0 ? 0 : offset + 1;
  const endIdx = Math.min(logTotal, offset + rows.length);
  const cellPad = compact ? "h-8" : "h-10";

  const tabOptions = useMemo<{ value: TableTab; label: string }[]>(
    () => [
      { value: "logs", label: `请求日志 (${fmtInt(logTotal)})` },
      { value: "models", label: `模型 (${models.length})` },
      { value: "tools", label: `工具 (${tools.length})` },
      { value: "daily", label: `按天 (${sortedDaily.length})` },
    ],
    [logTotal, models.length, tools.length, sortedDaily.length],
  );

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
      (r.unpricedRequests ?? 0) > 0 ? "" : r.costCny.toFixed(6),
      (r.unpricedRequests ?? 0) > 0 ? "未定价" : r.priceId,
    ]);
    downloadCsv(
      `tokenpulse-logs-p${pageIndex + 1}.csv`,
      ["时间", "设备", "工具", "模型", "思考强度", "工作区", "新增输入", "缓存读取", "缓存写入", "输出", "总Token", "延迟(ms)", "TTFT(ms)", "费用(CNY)", "定价规则"],
      dataRows,
    );
  };

  const exportActiveTabCsv = () => {
    if (tab === "logs") {
      exportLogsCsv();
      return;
    }
    if (tab === "models") {
      downloadCsv(
        `tokenpulse-models-${filter.day || filter.range}.csv`,
        ["模型", "原始模型", "工具", "请求数", "总Token", "新增输入", "输出", "缓存读取", "缓存写入", "缓存命中率", "费用(CNY)", "未定价请求数"],
        sortedModels.map((m) => [
          m.modelDisplay || m.model,
          m.model,
          (m.tools ?? []).join(","),
          m.requests,
          m.totalTokens,
          m.inputOther,
          m.output,
          m.inputCacheRead,
          m.inputCacheCreation,
          (computeCacheHitRate(m) * 100).toFixed(1) + "%",
          isUnpriced(m) ? "" : m.costCny.toFixed(4),
          m.unpricedRequests ?? 0,
        ]),
      );
      return;
    }
    if (tab === "tools") {
      downloadCsv(
        `tokenpulse-tools-${filter.day || filter.range}.csv`,
        ["应用", "请求数", "总Token", "新增输入", "输出", "缓存读取", "缓存写入", "缓存命中率", "费用(CNY)", "未定价请求数"],
        sortedTools.map((row) => [
          row.label,
          row.requests,
          row.totalTokens,
          row.inputOther,
          row.output,
          row.inputCacheRead,
          row.inputCacheCreation,
          (computeCacheHitRate(row) * 100).toFixed(1) + "%",
          isUnpriced(row) ? "" : row.costCny.toFixed(4),
          row.unpricedRequests ?? 0,
        ]),
      );
      return;
    }
    downloadCsv(
      `tokenpulse-daily-${filter.range}.csv`,
      ["日期", "请求数", "新增输入", "缓存读取", "输出", "缓存命中率", "总Token", "费用(CNY)", "未定价请求数"],
      sortedDaily.map((d) => [
        d.date,
        d.requests,
        d.inputOther,
        d.inputCacheRead,
        d.output,
        (computeCacheHitRate(d) * 100).toFixed(1) + "%",
        d.totalTokens,
        isUnpriced(d) ? "" : d.costCny.toFixed(4),
        d.unpricedRequests ?? 0,
      ]),
    );
  };

  const handleSpeedDisplayChange = (next: string) => {
    const mode: SpeedDisplayMode =
      next === "generation" || next === "overall" ? next : "both";
    setSpeedDisplay(mode);
    try {
      localStorage.setItem(SPEED_DISPLAY_STORAGE_KEY, mode);
    } catch {
      /* ignore */
    }
  };

  const canExportCsv =
    tab === "logs"
      ? !logsLocked && rows.length > 0
      : staleDetails ? false : tab === "models"
        ? sortedModels.length > 0
        : tab === "tools"
          ? sortedTools.length > 0
          : sortedDaily.length > 0;

  return (
    <section id="usage-details" className="tp-well overflow-hidden scroll-mt-32 [.shell-sidebar_&]:scroll-mt-20">
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
        <div className="num flex flex-wrap items-center gap-2">
          <SegmentedTabs ariaLabel="明细类型" value={tab} onChange={setTab} options={tabOptions} />
          {drilldownChips}
          {slow && !mainFailed && tab === "logs" ? <span role="status" className="t-caption">日志更新中…</span> : null}
          {visiblePage?.pending.size ? (
            <Button
              size="sm"
              active
              onClick={() => {
                setTab("logs");
                requestAnimationFrame(() => {
                  containerRef.current?.querySelector("[data-pending]")?.scrollIntoView({ block: "center" });
                });
              }}
              className="num"
            >
              新增 {fmtInt(visiblePage.pending.size)} 条请求
            </Button>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {tab === "logs" ? (
            <>
              <SingleSelect
                ariaLabel="速度显示方式"
                value={speedDisplay}
                onChange={handleSpeedDisplayChange}
                options={SPEED_DISPLAY_OPTIONS}
                className="w-[156px]"
                align="right"
              />
              <SingleSelect
                ariaLabel="每页条数"
                disabled={loading || mainFailed}
                value={String(limit)}
                onChange={(v) => setLimit(Number(v) || 20)}
                options={PAGE_SIZE_OPTIONS}
                className="num w-[96px]"
                align="right"
              />
            </>
          ) : null}
          <Button
            disabled={!canExportCsv}
            onClick={exportActiveTabCsv}
            className="text-muted-foreground hover:text-foreground"
            title={tab === "logs" ? "导出当前页请求日志为 CSV" : "导出当前明细表为 CSV"}
          >
            <IconDownload size={12} />
            <span>{tab === "logs" ? "导出本页" : "导出 CSV"}</span>
          </Button>
          <Button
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
            className="text-muted-foreground hover:text-foreground"
            title="切换表格行距密度"
          >
            {compact ? "紧凑" : "舒适"}
          </Button>
        </div>
      </div>

      {tab === "logs" ? (
        <>
          {logsError ? (
            <p role="alert" className="px-4 py-2 text-xs text-destructive">
              {logsError}{records ? "。仍显示上次成功的日志。" : null}
            </p>
          ) : null}
          <div
            ref={containerRef}
            aria-busy={logsLoading && !mainFailed}
            className={`border-y border-border/60 ${
              (records?.limit ?? limit) === 20 ? "overflow-x-auto" : "max-h-[min(65vh,640px)] overflow-auto"
            }`}
          >
            <table className="w-full border-collapse text-xs">
              <thead className="sticky top-0 z-10 border-b border-border/70 bg-[hsl(var(--table-head))]">
                <tr className="border-b border-border/70 text-left text-[11px] text-muted-foreground">
                  <th className="py-2.5 pl-4 pr-3 font-medium">时间</th>
                  {hasMultiDevice ? <th className="py-2.5 px-3 font-medium">设备</th> : null}
                  <th className="py-2.5 px-3 font-medium">应用</th>
                  <th className="py-2.5 px-3 font-medium">模型</th>
                  <th className="py-2.5 px-3 text-right font-medium">费用</th>
                  <th className="py-2.5 px-3 text-right font-medium">输入</th>
                  <th className="py-2.5 px-3 text-right font-medium">输出</th>
                  <th className="py-2.5 px-3 text-right font-medium">缓存命中</th>
                  {showGenSpeed ? (
                    <th className="whitespace-nowrap px-3 py-1.5 text-right font-medium">
                      <HoverCard
                        className="inline-flex"
                        widthClassName="w-[260px] max-w-[85vw]"
                        trigger={
                          <span
                            tabIndex={0}
                            className="inline-flex cursor-help flex-col items-end rounded leading-tight focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                          >
                            <span>生成速度</span>
                            <span className="text-[10px] font-normal text-muted-foreground">不含 TTFT</span>
                          </span>
                        }
                        content={<p className="text-xs leading-relaxed text-muted-foreground">{SPEED_GEN_TIP}</p>}
                      />
                    </th>
                  ) : null}
                  {showOverallSpeed ? (
                    <th className="whitespace-nowrap px-3 py-1.5 text-right font-medium">
                      <HoverCard
                        className="inline-flex"
                        widthClassName="w-[260px] max-w-[85vw]"
                        trigger={
                          <span
                            tabIndex={0}
                            className="inline-flex cursor-help flex-col items-end rounded leading-tight focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                          >
                            <span>整体速度</span>
                            <span className="text-[10px] font-normal text-muted-foreground">含 TTFT</span>
                          </span>
                        }
                        content={<p className="text-xs leading-relaxed text-muted-foreground">{SPEED_OVERALL_TIP}</p>}
                      />
                    </th>
                  ) : null}
                  <th className="py-2.5 pl-3 pr-4 text-right font-medium">TTFT</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/45">
                {(logsError || mainFailed) && !records ? null : (logsLoading || loading) && !records ? (
                  <TableSkeletonRows colCount={logColCount} cellPad={cellPad} />
                ) : rows.length === 0 ? (
                  <TableEmptyRow
                    colSpan={logColCount}
                    title="所选条件下暂无请求日志"
                    onClearFilters={onClearFilters}
                  />
                ) : (
                  rows.map((r, i) => {
                    const toolLabel = toolLabelMap.get(r.tool) ?? r.tool;
                    const isLocalDevice = !r.device || r.device === "local";
                    const devLabel = isLocalDevice
                      ? "本机"
                      : formatDeviceLabel(r.device!, deviceLabelMap);
                    const speed = showGenSpeed ? computeRequestSpeed(r) : null;
                    const overallSpeed = showOverallSpeed ? computeRequestOverallSpeed(r) : null;
                    const effort = resolveReasoningEffort(r.reasoningEffort, r.model);
                    const rowKey = records!.keys[i];
                    const isFresh = visiblePage && freshKeys.has(rowKey);
                    const displayModel = r.modelDisplay || r.model;
                    const hasAltModelId = Boolean(r.modelDisplay && r.model !== r.modelDisplay);
                    return (
                      <tr
                        key={rowKey}
                        data-pending={visiblePage?.pending.has(rowKey) ? i : undefined}
                        onClick={() => setSelectedRecord(r)}
                        className={`cursor-pointer transition-colors duration-100 hover:bg-secondary/45${isFresh ? " row-fresh-highlight" : ""}`}
                      >
                        <td className={`whitespace-nowrap pl-4 pr-3 text-muted-foreground num ${cellPad}`}>
                          <button
                            type="button"
                            className="rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                            aria-label={`查看 ${fmtFullTime(r.time)} 的请求详情`}
                          >
                            {fmtShortTime(r.time)}
                          </button>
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
                              data-tooltip={hasAltModelId ? `${displayModel} (${r.model})` : displayModel}
                              data-tooltip-truncated={hasAltModelId ? undefined : "true"}
                            >
                              {displayModel}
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
                        <td className={`whitespace-nowrap px-3 text-right font-medium num ${cellPad} ${(r.unpricedRequests ?? 0) > 0 ? "text-muted-foreground" : "text-foreground"}`}>
                          {(r.unpricedRequests ?? 0) > 0 ? "未定价" : fmtMoney(r.costCny, currency, fxRate)}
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
                        {showGenSpeed ? (
                          <td className={`whitespace-nowrap px-3 text-right text-muted-foreground num ${cellPad}`}>
                            {fmtSpeed(speed, { decimals: 0 })}
                          </td>
                        ) : null}
                        {showOverallSpeed ? (
                          <td className={`whitespace-nowrap px-3 text-right text-muted-foreground num ${cellPad}`}>
                            {fmtSpeed(overallSpeed, { decimals: 0 })}
                          </td>
                        ) : null}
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
              <Button
                disabled={pageIndex === 0 || logsLocked}
                onClick={() => {
                  anchorAfterPage.current = true;
                  setCursorState({ key: queryKey, stack: activeStack.slice(0, -1) });
                }}
              >
                <IconChevronLeft size={13} />
                <span>上一页</span>
              </Button>
              <span className="px-2 text-muted-foreground num">第 {displayedPage + 1} 页</span>
              <Button
                disabled={!recordsPage?.nextCursor || logsLocked}
                onClick={() => {
                  if (recordsPage?.nextCursor) {
                    anchorAfterPage.current = true;
                    const nextCursor = recordsPage.nextCursor;
                    setCursorState((prev) => {
                      const base = prev.key === queryKey ? prev.stack : [undefined];
                      return { key: queryKey, stack: [...base, nextCursor] };
                    });
                  }
                }}
              >
                <span>下一页</span>
                <IconChevronRight size={13} />
              </Button>
            </div>
          </div>
        </>
      ) : tab === "tools" ? (
        <div className="max-h-[480px] overflow-auto border-t border-border/60">
          <table className="w-full border-collapse text-xs">
            <thead className="sticky top-0 z-10 border-b border-border/70 bg-[hsl(var(--table-head))]">
              <tr className="border-b border-border/70 text-left text-[11px] text-muted-foreground">
                <SortTh label="应用" field="name" active={toolSort} onClick={(f) => toggleSort(setToolSort, f)} className="pl-4 pr-3" />
                <SortTh label="Token 总量" field="tokens" active={toolSort} onClick={(f) => toggleSort(setToolSort, f)} align="right" />
                <SortTh label="请求数" field="requests" active={toolSort} onClick={(f) => toggleSort(setToolSort, f)} align="right" />
                <SortTh label="费用" field="cost" active={toolSort} onClick={(f) => toggleSort(setToolSort, f)} align="right" />
                <th className="py-2.5 px-3 text-right font-medium">占比</th>
                <SortTh label="缓存命中" field="cache" active={toolSort} onClick={(f) => toggleSort(setToolSort, f)} align="right" />
                <SortTh
                  label="平均 TTFT"
                  field="ttft"
                  active={toolSort}
                  onClick={(f) => toggleSort(setToolSort, f)}
                  align="right"
                  title={TTFT_TITLE}
                />
                <SortTh
                  label="生成速度"
                  subLabel="不含 TTFT"
                  field="speed"
                  active={toolSort}
                  onClick={(f) => toggleSort(setToolSort, f)}
                  align="right"
                  className="pl-3 pr-4"
                  title={SPEED_AVG_TITLE}
                />
              </tr>
            </thead>
            <tbody className="divide-y divide-border/45">
              {sortedTools.length === 0 ? (
                <TableEmptyRow
                  colSpan={8}
                  title="所选条件下暂无工具统计"
                  onClearFilters={onClearFilters}
                />
              ) : (
                sortedTools.map((row) => (
                  <tr key={row.tool} className="transition-colors duration-100 hover:bg-secondary/45">
                    <td className={`pl-4 pr-3 ${cellPad}`}>
                      <span className="inline-flex items-center gap-2 font-medium text-foreground">
                        <ProviderMark tool={row.tool} label={row.label} size={16} />
                        <span>{row.label}</span>
                      </span>
                    </td>
                    <td className={`px-3 text-right font-medium text-foreground num ${cellPad}`}>
                      {fmtTokensCompact(row.totalTokens)}
                    </td>
                    <td className={`px-3 text-right text-muted-foreground num ${cellPad}`}>
                      {fmtInt(row.requests)}
                    </td>
                    <td className={`px-3 text-right font-medium text-foreground num ${cellPad}`}>
                      <CostAmount item={row} currency={currency} fxRate={fxRate} />
                    </td>
                    <td className={`px-3 text-right text-muted-foreground num ${cellPad}`}>
                      {fmtPct(totalTokens > 0 ? row.totalTokens / totalTokens : 0)}
                    </td>
                    <td className={`px-3 text-right text-muted-foreground num ${cellPad}`}>
                      {fmtPct(computeCacheHitRate(row))}
                    </td>
                    <TtftCell row={row} cellPad={cellPad} />
                    <td className={`whitespace-nowrap pl-3 pr-4 text-right text-muted-foreground num ${cellPad}`}>
                      {fmtSpeed(row.avgSpeed)}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      ) : tab === "models" ? (
        <div className="max-h-[480px] overflow-auto border-t border-border/60">
          <table className="w-full border-collapse text-xs">
            <thead className="sticky top-0 z-10 border-b border-border/70 bg-[hsl(var(--table-head))]">
              <tr className="border-b border-border/70 text-left text-[11px] text-muted-foreground">
                <SortTh label="模型" field="name" active={modelSort} onClick={(f) => toggleSort(setModelSort, f)} className="pl-4 pr-3" />
                <th className="py-2.5 px-3 font-medium">使用工具</th>
                <SortTh label="Token 总量" field="tokens" active={modelSort} onClick={(f) => toggleSort(setModelSort, f)} align="right" />
                <SortTh label="请求数" field="requests" active={modelSort} onClick={(f) => toggleSort(setModelSort, f)} align="right" />
                <SortTh label="费用" field="cost" active={modelSort} onClick={(f) => toggleSort(setModelSort, f)} align="right" />
                <th className="py-2.5 px-3 text-right font-medium">占比</th>
                <SortTh label="缓存命中" field="cache" active={modelSort} onClick={(f) => toggleSort(setModelSort, f)} align="right" />
                <SortTh
                  label="平均 TTFT"
                  field="ttft"
                  active={modelSort}
                  onClick={(f) => toggleSort(setModelSort, f)}
                  align="right"
                  title={TTFT_TITLE}
                />
                <SortTh
                  label="生成速度"
                  subLabel="不含 TTFT"
                  field="speed"
                  active={modelSort}
                  onClick={(f) => toggleSort(setModelSort, f)}
                  align="right"
                  className="pl-3 pr-4"
                  title={SPEED_AVG_TITLE}
                />
              </tr>
            </thead>
            <tbody className="divide-y divide-border/45">
              {sortedModels.length === 0 ? (
                <TableEmptyRow
                  colSpan={9}
                  title="所选条件下暂无模型统计"
                  onClearFilters={onClearFilters}
                />
              ) : (
                sortedModels.map((m) => {
                  const displayModel = m.modelDisplay || m.model;
                  const hasAltModelId = Boolean(m.modelDisplay && m.model !== m.modelDisplay);
                  return (
                  <tr
                    key={m.model}
                    onClick={() => { if (!staleDetails) onSelectModel(m); }}
                    className="cursor-pointer transition-colors duration-100 hover:bg-secondary/45"
                  >
                    <td className={`max-w-[280px] pl-4 pr-3 ${cellPad}`}>
                      <span className="inline-flex max-w-full items-center gap-2 font-medium text-foreground">
                        <ModelMark model={m.model} label={m.modelDisplay} size={15} />
                        <button
                          type="button"
                          className="truncate rounded text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                          data-tooltip={hasAltModelId ? `${displayModel} (${m.model})` : displayModel}
                          data-tooltip-truncated={hasAltModelId ? undefined : "true"}
                          aria-label={`查看 ${displayModel} 模型详情`}
                        >
                          {displayModel}
                        </button>
                      </span>
                    </td>
                    <td className={`px-3 ${cellPad}`}>
                      <span className="inline-flex items-center gap-1.5">
                        {(m.tools ?? []).map((t) => (
                          <ProviderMark key={t} tool={t} size={15} />
                        ))}
                      </span>
                    </td>
                    <td className={`px-3 text-right font-medium text-foreground num ${cellPad}`}>
                      {fmtTokensCompact(m.totalTokens)}
                    </td>
                    <td className={`px-3 text-right text-muted-foreground num ${cellPad}`}>
                      {fmtInt(m.requests)}
                    </td>
                    <td className={`px-3 text-right font-medium text-foreground num ${cellPad}`}>
                      <CostAmount item={m} currency={currency} fxRate={fxRate} />
                    </td>
                    <td className={`px-3 text-right text-muted-foreground num ${cellPad}`}>
                      {fmtPct(totalTokens > 0 ? m.totalTokens / totalTokens : 0)}
                    </td>
                    <td className={`px-3 text-right text-muted-foreground num ${cellPad}`}>
                      {fmtPct(computeCacheHitRate(m))}
                    </td>
                    <TtftCell row={m} cellPad={cellPad} />
                    <td className={`whitespace-nowrap pl-3 pr-4 text-right text-muted-foreground num ${cellPad}`}>
                      {fmtSpeed(m.avgSpeed)}
                    </td>
                  </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="max-h-[480px] overflow-auto border-t border-border/60">
          <table className="w-full border-collapse whitespace-nowrap text-xs">
            <thead className="sticky top-0 z-10 border-b border-border/70 bg-[hsl(var(--table-head))]">
              <tr className="border-b border-border/70 text-left text-[11px] text-muted-foreground">
                <th className="py-2.5 pl-4 pr-3 font-medium">日期</th>
                <th className="py-2.5 px-3 text-right font-medium">请求数</th>
                <th className="py-2.5 px-3 text-right font-medium">新增输入</th>
                <th className="py-2.5 px-3 text-right font-medium">缓存读取</th>
                <th className="py-2.5 px-3 text-right font-medium">输出</th>
                <th className="py-2.5 px-3 text-right font-medium">缓存命中</th>
                <th className="py-2.5 px-3 text-right font-medium">总 Token</th>
                <th className="py-2.5 pl-3 pr-4 text-right font-medium">预估费用</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/45">
              {sortedDaily.length === 0 ? (
                <TableEmptyRow
                  colSpan={8}
                  title="所选条件下暂无按日统计记录"
                  onClearFilters={onClearFilters}
                />
              ) : (
                sortedDaily.map((d) => (
                  <tr
                    key={d.date}
                    onClick={() => {
                      onSelectDay?.(d.date);
                      setTab("logs");
                    }}
                    className="cursor-pointer transition-colors duration-100 hover:bg-secondary/45"
                    title="点击查看当日请求明细"
                  >
                    <td className={`pl-4 pr-3 font-medium text-foreground num ${cellPad}`}>
                      <button
                        type="button"
                        className="rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                        aria-label={`查看 ${d.date} 请求明细`}
                      >
                        {d.date}
                      </button>
                    </td>
                    <td className={`px-3 text-right text-muted-foreground num ${cellPad}`}>
                      {fmtInt(d.requests)}
                    </td>
                    <td className={`px-3 text-right text-muted-foreground num ${cellPad}`}>
                      {fmtTokensCompact(d.inputOther)}
                    </td>
                    <td className={`px-3 text-right text-muted-foreground num ${cellPad}`}>
                      {fmtTokensCompact(d.inputCacheRead)}
                    </td>
                    <td className={`px-3 text-right text-muted-foreground num ${cellPad}`}>
                      {fmtTokensCompact(d.output)}
                    </td>
                    <td className={`px-3 text-right text-muted-foreground num ${cellPad}`}>
                      {fmtPct(computeCacheHitRate(d))}
                    </td>
                    <td className={`px-3 text-right font-medium text-foreground num ${cellPad}`}>
                      {fmtTokensCompact(d.totalTokens)}
                    </td>
                    <td className={`pl-3 pr-4 text-right font-medium text-foreground num ${cellPad}`}>
                      <CostAmount item={d} currency={currency} fxRate={fxRate} />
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

function CostAmount({
  item,
  currency,
  fxRate,
}: {
  item: { costCny: number; requests?: number; unpricedRequests?: number };
  currency: Currency;
  fxRate: number;
}) {
  const unpriced = item.unpricedRequests ?? 0;
  if (isUnpriced(item)) {
    return <span className="font-normal text-muted-foreground">未定价</span>;
  }
  return (
    <span title={unpriced > 0 ? unpricedNote(unpriced) : undefined}>
      {fmtMoney(item.costCny, currency, fxRate)}
      {unpriced > 0 ? (
        <sup className="ml-0.5 text-[9px] font-normal text-muted-foreground">
          +{fmtInt(unpriced)}
        </sup>
      ) : null}
    </span>
  );
}

function TtftCell({ row, cellPad }: { row: ToolRow | ModelRow; cellPad: string }) {
  const title = row.ttftSampleCount && row.ttftSampleCount > 0
    ? `${row.avgTtftApprox ? "含近似估算，" : ""}基于 ${fmtInt(row.ttftSampleCount)} 次有效首字采样`
    : undefined;
  return (
    <td className={`whitespace-nowrap px-3 text-right text-muted-foreground num ${cellPad}`} title={title}>
      {fmtLatency(row.avgTtftMs, row.avgTtftApprox)}
    </td>
  );
}

function SortTh({
  label,
  subLabel,
  field,
  active,
  onClick,
  align = "left",
  className = "px-3",
  title,
}: {
  label: string;
  subLabel?: string;
  field: SortField;
  active: TableSort;
  onClick: (f: SortField) => void;
  align?: "left" | "right";
  className?: string;
  title?: string;
}) {
  const isCurrent = active.field === field;
  return (
    <th
      title={title}
      aria-sort={isCurrent ? (active.dir === "desc" ? "descending" : "ascending") : "none"}
      className={`${subLabel ? "py-1.5" : "py-2.5"} whitespace-nowrap font-medium ${align === "right" ? "text-right" : "text-left"} ${className}`}
    >
      <button
        type="button"
        onClick={() => onClick(field)}
        className="inline-flex items-center gap-1 rounded transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
      >
        <span className={subLabel ? "inline-flex flex-col items-end leading-tight" : undefined}>
          <span>{label}</span>
          {subLabel ? <span className="text-[10px] font-normal text-muted-foreground">{subLabel}</span> : null}
        </span>
        {isCurrent ? <span className="text-[10px] text-primary">{active.dir === "desc" ? "↓" : "↑"}</span> : null}
      </button>
    </th>
  );
}

function TableSkeletonRows({ colCount, cellPad }: { colCount: number; cellPad: string }) {
  return (
    <>
      {Array.from({ length: 5 }, (_, rowIdx) => (
        <tr key={`sk-${rowIdx}`} aria-hidden="true">
          {Array.from({ length: colCount }, (_, colIdx) => (
            <td
              key={`sk-${rowIdx}-${colIdx}`}
              className={`${colIdx === 0 ? "pl-4 pr-3" : colIdx === colCount - 1 ? "pl-3 pr-4" : "px-3"} ${cellPad}`}
            >
              <span
                className={`skeleton inline-block h-3 ${
                  colIdx === 0
                    ? "w-16"
                    : colIdx === 3
                      ? "w-28"
                      : colIdx >= 4
                        ? "ml-auto block w-12"
                        : "w-14"
                }`}
              />
            </td>
          ))}
        </tr>
      ))}
    </>
  );
}

function TableEmptyRow({
  colSpan,
  title,
  onClearFilters,
}: {
  colSpan: number;
  title: string;
  onClearFilters?: () => void;
}) {
  return (
    <tr>
      <td colSpan={colSpan} className="px-4 py-10 text-center">
        <div role="status" className="mx-auto flex max-w-sm flex-col items-center gap-2">
          <span
            aria-hidden="true"
            className="flex h-8 w-8 items-center justify-center rounded-lg bg-foreground/[0.05] text-muted-foreground"
          >
            <IconRequests size={15} />
          </span>
          <p className="text-xs font-medium text-foreground/85">{title}</p>
          {onClearFilters ? (
            <Button size="sm" variant="surface" onClick={onClearFilters}>
              清除筛选
            </Button>
          ) : null}
        </div>
      </td>
    </tr>
  );
}
