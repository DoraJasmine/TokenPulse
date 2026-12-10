import React, { useEffect, useMemo, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Card, CardContent, CardDescription, CardHeader } from "@/components/ui/card";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ProviderMark } from "@/components/usage/ProviderMark";
import { fetchUsageRecords } from "@/lib/backend";
import { rangeBounds } from "@/lib/time-range";
import { fmtCredits, fmtInt, fmtMoney, fmtPct, fmtSpeed, fmtTime, fmtTokens, fmtTtft, hitRateOf } from "@/format";
import { fill } from "@/i18n";
import { modelLabel } from "@/lib/labels";
import { isTtftApprox, showCacheAssumed, showRequestsUnknown } from "@/lib/cursor-notes";
import { AssumedBadge } from "@/components/AssumedBadge";
import { SortableHead, sortRows } from "@/components/ui/sortable-head";
import { DensityToggle, densityClass, useTableDensity } from "@/components/ui/table-density";

const PAGE_SIZE_OPTIONS = [20, 50, 100];

function deviceLabel(row, t) {
  if (!row) return t("deviceLocal");
  if (row.peer || (row.device && row.device !== "local")) return row.device || t("devicePeer");
  return t("deviceLocal");
}

/**
 * ccswitch-style tabbed tables: 请求日志 | 工具 | 模型
 */
export function InsightTables({
  t,
  locale,
  moneyCfg,
  range,
  customFrom = null,
  customTo = null,
  liveEnd = false,
  tool,
  device,
  workspace,
  modelFilter,
  dayFilter = null,
  tools = [],
  models = [],
  toolById,
  loading,
  peerWorkspaceNoDetail,
  onSelectModel,
  active = true,
}) {
  const [tab, setTab] = useState("logs");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [density, setDensity] = useTableDensity();
  const [toolSort, setToolSort] = useState({ field: "tokens", dir: "desc" });
  const [modelSort, setModelSort] = useState({ field: "tokens", dir: "desc" });
  const toggleSort = (setter) => (field) =>
    setter((prev) =>
      prev.field === field ? { field, dir: prev.dir === "desc" ? "asc" : "desc" } : { field, dir: "desc" }
    );

  const toolCount = tools.length;
  const modelCount = models.length;

  // 「跟随当前」时 customTo 会随扫描滚动，不应把分页打回第一页。
  const customToIdentity = liveEnd ? null : customTo;
  useEffect(() => {
    setPage(1);
  }, [range, customFrom, customToIdentity, liveEnd, tool, device, workspace, modelFilter, dayFilter, pageSize]);

  const offset = (page - 1) * pageSize;
  // Query key uses semantic range specs while `queryFn` evaluates `Date.now()` per fetch
  // so SSE / manual refreshes never keep a frozen mount-time upper bound `to`.
  const recordQuerySpec = {
    range,
    customFrom: range === "custom" ? customFrom : null,
    customTo: range === "custom" ? customToIdentity : null,
    liveEnd: range === "custom" ? Boolean(liveEnd) : false,
    dayFilter: dayFilter || null,
    tool,
    device,
    workspace,
    model: modelFilter,
    limit: pageSize,
    offset,
  };
  const recordsQuery = useQuery({
    queryKey: ["usage", "records", recordQuerySpec],
    queryFn: ({ signal }) => {
      const customRange =
        range === "custom" && customFrom != null ? { from: customFrom, to: customTo, liveEnd } : null;
      const { from, to } = rangeBounds(range, Date.now(), dayFilter, customRange);
      return fetchUsageRecords(
        { from, to, tool, device, workspace, model: modelFilter, limit: pageSize, offset },
        { signal }
      );
    },
    enabled: active && tab === "logs",
    placeholderData: keepPreviousData,
  });
  const recordPayload = recordsQuery.data;
  const logState = {
    rows: recordPayload?.rows || [],
    total: recordPayload?.total || 0,
    loading: recordsQuery.isLoading,
    error: recordsQuery.error ? recordsQuery.error.message || t("usageFetchFailed") : null,
    note: recordPayload?.peerWorkspaceNoRequestDetail
      ? t("peerWsNoRequestDetail")
      : recordPayload?.peerWindowDays
        ? fill(t("peerRequestWindowHint"), { n: recordPayload.peerWindowDays })
        : null,
  };

  const logPages = Math.max(1, Math.ceil((logState.total || 0) / pageSize));
  const safePage = Math.min(page, logPages);

  const TOOL_ACCESSORS = {
    tool: (r) => toolById?.get?.(r.tool || r.id)?.label || r.label || r.tool || r.id || "",
    requests: (r) => r.requests || 0,
    cost: (r) => (r.credits > 0 ? r.credits : r.cost ?? r.costCny ?? 0),
    tokens: (r) => r.totalTokens || 0,
    cacheHitRate: (r) => r.cacheHitRate || 0,
  };
  const MODEL_ACCESSORS = {
    model: (r) => modelLabel(r),
    requests: (r) => r.requests || 0,
    cost: (r) => (r.credits > 0 ? r.credits : r.cost ?? r.costCny ?? 0),
    tokens: (r) => r.totalTokens || 0,
    cacheHitRate: (r) => r.cacheHitRate || 0,
  };
  const sortedTools = useMemo(
    () => sortRows(tools || [], toolSort, TOOL_ACCESSORS),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [tools, toolSort, toolById]
  );
  const sortedModels = useMemo(
    () => sortRows(models || [], modelSort, MODEL_ACCESSORS),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [models, modelSort]
  );

  return (
    <Card className="mb-5">
      <CardHeader className="pb-2">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
          <Tabs value={tab} onValueChange={setTab}>
            <TabsList aria-label={t("insightTables")}>
              <TabsTrigger value="logs">
                {t("requestLog")}
                <span className="ml-1.5 t-micro  num">
                  {fmtInt(logState.total || 0, locale)}
                </span>
              </TabsTrigger>
              <TabsTrigger value="tools">
                {t("toolsTab")}
                <span className="ml-1.5 t-micro  num">{toolCount}</span>
              </TabsTrigger>
              <TabsTrigger value="models">
                {t("modelsTab")}
                <span className="ml-1.5 t-micro  num">{modelCount}</span>
              </TabsTrigger>
            </TabsList>
          </Tabs>
          <div className="flex items-center gap-2">
            {tab === "logs" ? (
              <Select
                value={String(pageSize)}
                onValueChange={(v) => {
                  setPageSize(Number(v));
                  setPage(1);
                }}
              >
                <SelectTrigger className="w-[110px]" aria-label={t("rowsPerPage")}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {PAGE_SIZE_OPTIONS.map((n) => (
                    <SelectItem key={n} value={String(n)}>
                      {t("rowsPerPage")} {n}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : null}
            <DensityToggle t={t} density={density} onChange={setDensity} />
          </div>
        </div>
        {tab === "logs" && logState.error ? (
          <CardDescription className="mt-2 text-destructive" role="alert">
            {logState.error}
          </CardDescription>
        ) : null}
        {tab === "logs" && !logState.error && (logState.note || peerWorkspaceNoDetail) ? (
          <CardDescription className="mt-2">
            {peerWorkspaceNoDetail ? t("peerWsNoRequestDetail") : logState.note}
          </CardDescription>
        ) : null}
      </CardHeader>
      <CardContent className="px-0 pb-3">
        {tab === "logs" ? (
          <>
            <div className="max-h-[480px] overflow-auto thin-scroll border-y border-border/60">
              <Table className={densityClass(density)}>
                <TableHeader className="sticky top-0 z-10 bg-card">
                  <TableRow>
                    <TableHead className="w-[88px]">{t("time")}</TableHead>
                    <TableHead>{t("appCol")}</TableHead>
                    <TableHead>{t("device")}</TableHead>
                    <TableHead>{t("model")}</TableHead>
                    <TableHead className="text-right">{t("cost")}</TableHead>
                    <TableHead className="text-right">{t("inputOther")}</TableHead>
                    <TableHead className="text-right">{t("output")}</TableHead>
                    <TableHead className="text-right">{t("cacheHitCol")}</TableHead>
                    <TableHead className="text-right" title={t("avgSpeedHint")}>
                      {t("avgSpeed")}
                      <span className="ml-1 t-micro font-normal ">{t("speedUnit")}</span>
                    </TableHead>
                    <TableHead className="text-right" title={t("avgTtftHint")}>
                      {t("avgTtft")}
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {logState.loading || loading ? (
                    <TableRow>
                      <TableCell colSpan={10} className="text-center text-muted-foreground">
                        {t("scanning")}
                      </TableCell>
                    </TableRow>
                  ) : logState.rows.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={10} className="text-center text-muted-foreground">
                        {t("noData")}
                      </TableCell>
                    </TableRow>
                  ) : (
                    logState.rows.map((r, i) => {
                      const meta = toolById?.get?.(r.tool);
                      const durSec =
                        r.durationMs != null
                          ? r.durationMs / 1000
                          : r.latencyMs != null
                            ? (r.firstTokenMs != null
                                ? Math.max(0, r.latencyMs - r.firstTokenMs)
                                : r.latencyMs) / 1000
                            : null;
                      const speed =
                        r.output != null && durSec != null && durSec > 0 ? r.output / durSec : null;
                      return (
                        <TableRow key={`${r.device}-${r.tool}-${r.time}-${r.model}-${i}`}>
                          <TableCell className="num whitespace-nowrap text-muted-foreground">
                            {fmtTime(r.time, locale)}
                          </TableCell>
                          <TableCell>
                            <span className="inline-flex items-center gap-2">
                              <ProviderMark
                                tool={r.tool}
                                label={meta?.label || r.tool}
                                color={meta?.color}
                                size={16}
                              />
                              <span className="text-sm">{meta?.label || r.tool}</span>
                            </span>
                          </TableCell>
                          <TableCell className="text-muted-foreground text-sm">
                            {deviceLabel(r, t)}
                          </TableCell>
                          <TableCell className="max-w-[200px]">
                            <div className="flex min-w-0 flex-col gap-0.5">
                              <span className="truncate font-medium" title={r.model}>
                                {modelLabel(r)}
                              </span>
                              {r.costEstimated ? (
                                <Badge variant="warn" className="w-fit">
                                  {t("estimated")}
                                </Badge>
                              ) : null}
                            </div>
                          </TableCell>
                          <TableCell className="text-right num">
                            {r.credits > 0
                              ? `${fmtCredits(r.credits)} cr`
                              : fmtMoney(r.cost ?? r.costCny, moneyCfg)}
                          </TableCell>
                          <TableCell className="text-right num">{fmtTokens(r.inputOther)}</TableCell>
                          <TableCell className="text-right num">{fmtTokens(r.output)}</TableCell>
                          <TableCell className="text-right num">{fmtPct(hitRateOf(r))}</TableCell>
                          <TableCell className="text-right num">{fmtSpeed(speed)}</TableCell>
                          <TableCell
                            className="text-right num"
                            title={t("avgTtftHint")}
                          >
                            {fmtTtft(r.firstTokenMs, {
                              approx: r.ttftApprox === true || (r.ttftApprox !== false && isTtftApprox(r.tool)),
                            })}
                          </TableCell>
                        </TableRow>
                      );
                    })
                  )}
                </TableBody>
              </Table>
            </div>
            <div className="flex flex-col gap-2 px-4 pt-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="text-xs text-muted-foreground">
                {fill(t("pageOf"), { page: safePage, pages: logPages })}
              </div>
              <div className="flex items-center gap-2">
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={safePage <= 1}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                >
                  {t("pagePrev")}
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={safePage >= logPages}
                  onClick={() => setPage((p) => Math.min(logPages, p + 1))}
                >
                  {t("pageNext")}
                </Button>
              </div>
            </div>
          </>
        ) : null}

        {tab === "tools" ? (
          <div className="max-h-[480px] overflow-auto thin-scroll border-y border-border/60">
            <Table className={densityClass(density)}>
              <TableHeader className="sticky top-0 z-10 bg-card">
                <TableRow>
                  <SortableHead label={t("tool")} field="tool" sort={toolSort} onSort={toggleSort(setToolSort)} />
                  <SortableHead label={t("requests")} field="requests" align="right" sort={toolSort} onSort={toggleSort(setToolSort)} />
                  <SortableHead label={t("cost")} field="cost" align="right" sort={toolSort} onSort={toggleSort(setToolSort)} />
                  <SortableHead label={t("tokens")} field="tokens" align="right" sort={toolSort} onSort={toggleSort(setToolSort)} />
                  <SortableHead label={t("cacheHitRate")} field="cacheHitRate" align="right" sort={toolSort} onSort={toggleSort(setToolSort)} />
                </TableRow>
              </TableHeader>
              <TableBody>
                {sortedTools.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={5} className="text-center text-muted-foreground">
                      {t("noData")}
                    </TableCell>
                  </TableRow>
                ) : (
                  sortedTools.map((row) => {
                    const id = row.tool || row.id;
                    const meta = toolById?.get?.(id);
                    return (
                      <TableRow key={id}>
                        <TableCell>
                          <span className="inline-flex items-center gap-2">
                            <ProviderMark
                              tool={id}
                              label={meta?.label || row.label || id}
                              color={meta?.color || row.color}
                              size={16}
                            />
                            <span>{meta?.label || row.label || id}</span>
                          </span>
                        </TableCell>
                        <TableCell
                          className="text-right num"
                          title={showRequestsUnknown(row, id) ? t("cursorNoRequestsHint") : undefined}
                        >
                          {fmtInt(row.requests || 0, locale)}
                          {showRequestsUnknown(row, id) ? (
                            <span className="ml-1 t-micro ">
                              {t("cursorNoRequestsNote")}
                            </span>
                          ) : null}
                        </TableCell>
                        <TableCell className="text-right num">
                          {row.credits > 0
                            ? `${fmtCredits(row.credits)} cr`
                            : fmtMoney(row.cost ?? row.costCny, moneyCfg)}
                        </TableCell>
                        <TableCell className="text-right num">{fmtTokens(row.totalTokens)}</TableCell>
                        <TableCell className="text-right num">
                          {fmtPct(row.cacheHitRate)}
                          {showCacheAssumed(row, id) ? (
                            <AssumedBadge label={t("homeCursorCacheAssumed")} hint={t("cursorCacheAssumedHint")} />
                          ) : null}
                        </TableCell>
                      </TableRow>
                    );
                  })
                )}
              </TableBody>
            </Table>
          </div>
        ) : null}

        {tab === "models" ? (
          <div className="max-h-[480px] overflow-auto thin-scroll border-y border-border/60">
            <Table className={densityClass(density)}>
              <TableHeader className="sticky top-0 z-10 bg-card">
                <TableRow>
                  <SortableHead label={t("model")} field="model" sort={modelSort} onSort={toggleSort(setModelSort)} />
                  <TableHead className="text-center">{t("homeDetailViaTool")}</TableHead>
                  <SortableHead label={t("requests")} field="requests" align="right" sort={modelSort} onSort={toggleSort(setModelSort)} />
                  <SortableHead label={t("cost")} field="cost" align="right" sort={modelSort} onSort={toggleSort(setModelSort)} />
                  <SortableHead label={t("tokens")} field="tokens" align="right" sort={modelSort} onSort={toggleSort(setModelSort)} />
                  <SortableHead label={t("cacheHitRate")} field="cacheHitRate" align="right" sort={modelSort} onSort={toggleSort(setModelSort)} />
                </TableRow>
              </TableHeader>
              <TableBody>
                {sortedModels.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={6} className="text-center text-muted-foreground">
                      {t("noData")}
                    </TableCell>
                  </TableRow>
                ) : (
                  sortedModels.map((row, i) => {
                    const viaTools = row.tools?.length
                      ? row.tools
                      : row.tool
                        ? [row.tool]
                        : [];
                    const primaryTool = viaTools[0] || row.tool;
                    const primaryMeta = toolById?.get?.(primaryTool);
                    return (
                    <TableRow
                      key={`${row.modelResolved || row.model}-${i}`}
                      className={onSelectModel ? "cursor-pointer" : undefined}
                      tabIndex={onSelectModel ? 0 : undefined}
                      role={onSelectModel ? "button" : undefined}
                      aria-label={
                        onSelectModel
                          ? fill(t("viewModelHistory"), { model: modelLabel(row) })
                          : undefined
                      }
                      onKeyDown={
                        onSelectModel
                          ? (e) => {
                              if (e.key === "Enter" || e.key === " ") {
                                e.preventDefault();
                                onSelectModel(row);
                              }
                            }
                          : undefined
                      }
                      onClick={onSelectModel ? () => onSelectModel(row) : undefined}
                    >
                      <TableCell className="max-w-[280px]">
                        <div className="flex min-w-0 items-center gap-2">
                          <ProviderMark
                            tool={primaryTool}
                            label={primaryMeta?.label || primaryTool}
                            color={primaryMeta?.color}
                            size={16}
                            title={primaryMeta?.label || primaryTool}
                          />
                          <span className="truncate font-medium">{modelLabel(row)}</span>
                        </div>
                      </TableCell>
                      <TableCell className="text-center">
                        <span className="inline-flex flex-wrap items-center justify-center gap-1">
                          {viaTools.map((tid) => {
                            const meta = toolById?.get?.(tid);
                            return (
                              <ProviderMark
                                key={tid}
                                tool={tid}
                                label={meta?.label || tid}
                                color={meta?.color}
                                size={16}
                                title={meta?.label || tid}
                              />
                            );
                          })}
                        </span>
                      </TableCell>
                      <TableCell
                        className="text-right num"
                        title={showRequestsUnknown(row) ? t("cursorNoRequestsHint") : undefined}
                      >
                        {fmtInt(row.requests || 0, locale)}
                        {showRequestsUnknown(row) ? (
                          <span className="ml-1 t-micro ">
                            {t("cursorNoRequestsNote")}
                          </span>
                        ) : null}
                      </TableCell>
                      <TableCell className="text-right num">
                        {row.credits > 0
                          ? `${fmtCredits(row.credits)} cr`
                          : fmtMoney(row.cost ?? row.costCny, moneyCfg)}
                      </TableCell>
                      <TableCell className="text-right num">{fmtTokens(row.totalTokens)}</TableCell>
                      <TableCell className="text-right num">
                        {fmtPct(row.cacheHitRate)}
                        {showCacheAssumed(row) ? (
                          <AssumedBadge label={t("homeCursorCacheAssumed")} hint={t("cursorCacheAssumedHint")} />
                        ) : null}
                      </TableCell>
                    </TableRow>
                    );
                  })
                )}
              </TableBody>
            </Table>
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}
