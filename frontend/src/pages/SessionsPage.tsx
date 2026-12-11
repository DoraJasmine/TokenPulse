import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import type {
  Currency,
  PreviewMessage,
  SessionListItem,
  SessionListResponse,
  SessionPreviewResponse,
  UsageFilterParams,
  UsageMeta,
  WorkspaceRow,
} from "../types";
import {
  archiveKimiSession,
  deleteKimiSession,
  deleteKimiWorkspace,
  fetchJson,
  fetchSessionPreview,
  fetchSessions,
  fetchUsageQuery,
  unarchiveKimiSession,
} from "../lib/api";
import {
  fmtFullTime,
  fmtInt,
  fmtMoney,
  fmtPct,
  fmtShortTime,
  fmtTokensCompact,
} from "../lib/format";
import { SegmentedTabs } from "../components/SegmentedControl";
import { SingleSelect } from "../components/FilterDropdown";
import { ProviderMark } from "../components/ProviderMark";
import { SafeMarkdown } from "../components/SafeMarkdown";
import {
  SessionDetailView,
  type SessionDetailTarget,
} from "../components/SessionDetailView";
import {
  IconChevronLeft,
  IconChevronRight,
  IconClose,
  IconFolder,
  IconSearch,
} from "../components/Icons";

interface SessionsPageProps {
  meta: UsageMeta | null;
  currency: Currency;
  fxRate: number;
  revision: string;
  readOnly: boolean;
  activeDetail: SessionDetailTarget | null;
  onOpenDetail: (detail: SessionDetailTarget) => void;
  onCloseDetail: () => void;
  onInspectRequests: (patch: Partial<UsageFilterParams>) => void;
  onSessionsMutated?: () => void;
}

type ArchiveFilter = "all" | "active" | "archived";
type ListLayout = "split" | "flat" | "grouped";
type SortField = "updatedAt" | "createdAt" | "tokens";
type SortOrder = "desc" | "asc";
type KimiPendingAction = {
  action: "archive" | "unarchive" | "delete";
  item: SessionListItem;
};

const ARCHIVE_OPTIONS: { value: ArchiveFilter; label: string }[] = [
  { value: "all", label: "全部状态" },
  { value: "active", label: "活跃" },
  { value: "archived", label: "已归档" },
];

const LAYOUT_OPTIONS: { value: ListLayout; label: string }[] = [
  { value: "split", label: "双栏阅读" },
  { value: "flat", label: "表格平铺" },
  { value: "grouped", label: "按工作区" },
];

const SORT_OPTIONS: { value: SortField; label: string }[] = [
  { value: "updatedAt", label: "最近活跃" },
  { value: "createdAt", label: "创建时间" },
  { value: "tokens", label: "Token 量" },
];

const SPLIT_WIDTH_STORAGE = "dm_sessions_split_w";

function loadSplitWidth(): number {
  try {
    const n = Number(localStorage.getItem(SPLIT_WIDTH_STORAGE));
    if (Number.isFinite(n) && n >= 280 && n <= 520) return n;
  } catch {
    /* ignore */
  }
  return 360;
}

const PAGE_SIZES = [
  { value: "25", label: "25 条/页" },
  { value: "50", label: "50 条/页" },
  { value: "100", label: "100 条/页" },
];

export function SessionsPage({
  meta,
  currency,
  fxRate,
  revision,
  readOnly,
  activeDetail,
  onOpenDetail,
  onCloseDetail,
  onInspectRequests,
  onSessionsMutated,
}: SessionsPageProps) {
  const [peerDevice, setPeerDevice] = useState<string>("");
  const [remotePeers, setRemotePeers] = useState<string[]>([]);
  const [tool, setTool] = useState("all");
  const [workspace, setWorkspace] = useState("all");
  const [archiveFilter, setArchiveFilter] = useState<ArchiveFilter>("all");
  const [layout, setLayout] = useState<ListLayout>(() =>
    typeof window !== "undefined" && window.innerWidth >= 1120 ? "split" : "flat",
  );
  const [sortBy, setSortBy] = useState<SortField>("updatedAt");
  const [order, setOrder] = useState<SortOrder>("desc");
  const [splitWidth, setSplitWidth] = useState<number>(loadSplitWidth);
  const [splitTarget, setSplitTarget] = useState<SessionListItem | null>(null);
  const [searchInput, setSearchInput] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [limit, setLimit] = useState(50);
  const [pageIndex, setPageIndex] = useState(0);
  const [refreshNonce, setRefreshNonce] = useState(0);

  const [workspacesFacet, setWorkspacesFacet] = useState<WorkspaceRow[]>([]);
  const [data, setData] = useState<SessionListResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [selectedSession, setSelectedSession] = useState<SessionListItem | null>(null);
  const [preview, setPreview] = useState<SessionPreviewResponse | null>(null);
  const [drawerMessages, setDrawerMessages] = useState<PreviewMessage[]>([]);
  const [drawerStartIndex, setDrawerStartIndex] = useState(0);
  const [drawerHasMore, setDrawerHasMore] = useState(false);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [copiedCmd, setCopiedCmd] = useState(false);

  const [pendingKimi, setPendingKimi] = useState<KimiPendingAction | null>(null);
  const [kimiBusy, setKimiBusy] = useState(false);
  const [kimiNotice, setKimiNotice] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  // Load configured RemoteNode peers for cross-device read-only session browsing
  useEffect(() => {
    fetchJson<{ peers?: { device: string }[] }>("/api/remote-node")
      .then((res) => {
        setRemotePeers((res.peers ?? []).map((p) => p.device).filter(Boolean));
      })
      .catch(() => {
        /* ignore */
      });
  }, [revision]);

  // Load workspace facet options once per revision
  useEffect(() => {
    const controller = new AbortController();
    fetchUsageQuery({ range: "all" }, controller.signal)
      .then((res) => {
        if (!controller.signal.aborted) {
          setWorkspacesFacet(res.workspaces ?? []);
        }
      })
      .catch(() => {
        /* ignore */
      });
    return () => controller.abort();
  }, [revision]);

  useEffect(() => {
    if (!selectedSession) {
      setPreview(null);
      setDrawerMessages([]);
      setDrawerStartIndex(0);
      setDrawerHasMore(false);
      return undefined;
    }
    const controller = new AbortController();
    setPreviewLoading(true);
    setDrawerMessages([]);
    fetchSessionPreview(selectedSession.tool, selectedSession.sessionId, {
      limit: 60,
      sessionScope: selectedSession.sessionScope,
      peerDevice: peerDevice || undefined,
      signal: controller.signal,
    })
      .then((res) => {
        if (!controller.signal.aborted) {
          setPreview(res);
          setDrawerMessages(res.messages);
          setDrawerStartIndex(res.startIndex ?? 0);
          setDrawerHasMore(Boolean(res.hasMoreBefore));
          setPreviewLoading(false);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setPreview(null);
          setDrawerMessages([]);
          setPreviewLoading(false);
        }
      });
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setSelectedSession(null);
    };
    window.addEventListener("keydown", onKey);
    return () => {
      controller.abort();
      window.removeEventListener("keydown", onKey);
    };
  }, [selectedSession, peerDevice]);

  const handleLoadOlderDrawer = useCallback(() => {
    if (!selectedSession || loadingOlder || !drawerHasMore || drawerStartIndex <= 0) return;
    setLoadingOlder(true);
    fetchSessionPreview(selectedSession.tool, selectedSession.sessionId, {
      limit: 60,
      before: drawerStartIndex,
      sessionScope: selectedSession.sessionScope,
      peerDevice: peerDevice || undefined,
    })
      .then((res) => {
        setDrawerMessages((prev) => [...res.messages, ...prev]);
        setDrawerStartIndex(res.startIndex ?? 0);
        setDrawerHasMore(Boolean(res.hasMoreBefore));
        setLoadingOlder(false);
      })
      .catch(() => setLoadingOlder(false));
  }, [selectedSession, loadingOlder, drawerHasMore, drawerStartIndex, peerDevice]);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedSearch(searchInput), 220);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  useEffect(() => {
    setPageIndex(0);
    setSelectedSession(null);
  }, [peerDevice, tool, workspace, archiveFilter, debouncedSearch, sortBy, order, limit]);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    const archived =
      archiveFilter === "active" ? false : archiveFilter === "archived" ? true : undefined;
    fetchSessions(
      {
        tool: tool === "all" ? undefined : tool,
        workspace: workspace === "all" ? undefined : workspace,
        archived,
        q: debouncedSearch || undefined,
        sortBy,
        order,
        limit,
        offset: pageIndex * limit,
        peerDevice: peerDevice || undefined,
      },
      controller.signal,
    )
      .then((res) => {
        if (!controller.signal.aborted) {
          setData(res);
          setSplitTarget((prev) => {
            if (!res.items.length) return null;
            if (prev) {
              const stillThere = res.items.find(
                (x) =>
                  x.tool === prev.tool &&
                  x.sessionId === prev.sessionId &&
                  x.sessionScope === prev.sessionScope,
              );
              if (stillThere) return stillThere;
            }
            return res.items[0] ?? null;
          });
          setLoading(false);
        }
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) {
          setError(err instanceof Error ? err.message : "加载会话列表失败");
          setLoading(false);
        }
      });
    return () => controller.abort();
  }, [
    peerDevice,
    tool,
    workspace,
    archiveFilter,
    debouncedSearch,
    sortBy,
    order,
    limit,
    pageIndex,
    revision,
    refreshNonce,
  ]);

  const handleStartSplitResize = (e: React.MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = splitWidth;
    const onMove = (ev: MouseEvent) => {
      const next = Math.min(520, Math.max(280, startW + (ev.clientX - startX)));
      setSplitWidth(next);
      try {
        localStorage.setItem(SPLIT_WIDTH_STORAGE, String(next));
      } catch {
        /* ignore */
      }
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const handleDeleteEmptyKimiWorkspace = async (workspaceId: string) => {
    if (readOnly || peerDevice || kimiBusy) return;
    setKimiBusy(true);
    setKimiNotice(null);
    try {
      await deleteKimiWorkspace({ workspaceId, force: false, confirm: true });
      setKimiNotice({ kind: "ok", text: `已清理空 Kimi 工作区「${workspaceId}」` });
      setRefreshNonce((n) => n + 1);
      onSessionsMutated?.();
    } catch (err: unknown) {
      setKimiNotice({
        kind: "error",
        text: `清理工作区失败：${err instanceof Error ? err.message : "工作区非空或权限不足"}`,
      });
    } finally {
      setKimiBusy(false);
    }
  };

  const toolOptions = useMemo(() => {
    const counts = data?.toolCounts ?? {};
    const list: { value: string; label: string; icon?: React.ReactNode }[] = [
      { value: "all", label: "全部工具" },
    ];
    for (const item of meta?.tools ?? []) {
      if (item.id === "cursor") continue;
      const c = counts[item.id];
      list.push({
        value: item.id,
        label: c != null ? `${item.label} (${fmtInt(c)})` : item.label,
        icon: <ProviderMark tool={item.id} label={item.label} size={14} />,
      });
    }
    return list;
  }, [meta, data?.toolCounts]);

  const workspaceOptions = useMemo(() => {
    const opts: { value: string; label: string }[] = [{ value: "all", label: "全部工作区" }];
    const seen = new Set<string>();
    const sorted = [...workspacesFacet].sort((a, b) => b.totalTokens - a.totalTokens);
    for (const ws of sorted) {
      if (!ws.workspaceKey || seen.has(ws.workspaceKey)) continue;
      seen.add(ws.workspaceKey);
      opts.push({
        value: ws.workspaceKey,
        label: ws.workspaceName || ws.workspaceKey,
      });
    }
    for (const item of data?.items ?? []) {
      if (item.workspaceKey && !seen.has(item.workspaceKey)) {
        seen.add(item.workspaceKey);
        opts.push({
          value: item.workspaceKey,
          label: item.workspaceName || item.workspaceKey,
        });
      }
    }
    return opts;
  }, [workspacesFacet, data]);

  const items = data?.items ?? [];
  const total = data?.total ?? 0;
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const startIdx = total === 0 ? 0 : pageIndex * limit + 1;
  const endIdx = Math.min(total, pageIndex * limit + items.length);

  const groupedItems = useMemo(() => {
    const map = new Map<string, { name: string; key: string; rows: SessionListItem[] }>();
    for (const item of items) {
      const k = item.workspaceKey || "__unknown__";
      const existing = map.get(k);
      if (existing) {
        existing.rows.push(item);
      } else {
        map.set(k, {
          key: k,
          name: item.workspaceName || "未知工作区",
          rows: [item],
        });
      }
    }
    return Array.from(map.values());
  }, [items]);

  const confirmKimiAction = async () => {
    if (!pendingKimi || kimiBusy) return;
    setKimiBusy(true);
    setKimiNotice(null);
    const { action, item } = pendingKimi;
    try {
      if (action === "archive") {
        await archiveKimiSession({
          sessionId: item.sessionId,
          workspaceId: item.kimiWorkspaceId,
          confirm: true,
        });
        setKimiNotice({ kind: "ok", text: `已归档 Kimi 会话 ${item.sessionId}` });
      } else if (action === "unarchive") {
        await unarchiveKimiSession({
          sessionId: item.sessionId,
          workspaceId: item.kimiWorkspaceId,
          confirm: true,
        });
        setKimiNotice({ kind: "ok", text: `已取消归档 Kimi 会话 ${item.sessionId}` });
      } else {
        await deleteKimiSession({
          sessionId: item.sessionId,
          workspaceId: item.kimiWorkspaceId,
          status: item.archived ? "archived" : "active",
          confirm: true,
        });
        setKimiNotice({ kind: "ok", text: `已永久删除 Kimi 会话 ${item.sessionId}` });
        if (selectedSession?.sessionId === item.sessionId) setSelectedSession(null);
        if (activeDetail?.sessionId === item.sessionId) onCloseDetail();
      }
      setPendingKimi(null);
      setRefreshNonce((n) => n + 1);
      onSessionsMutated?.();
    } catch (err: unknown) {
      setKimiNotice({
        kind: "error",
        text: `操作失败：${err instanceof Error ? err.message : "未知错误"}`,
      });
    } finally {
      setKimiBusy(false);
    }
  };

  const openFullDetail = (item: SessionListItem) => {
    setSelectedSession(null);
    onOpenDetail({
      tool: item.tool,
      sessionId: item.sessionId,
      sessionScope: item.sessionScope,
      peerDevice: peerDevice || undefined,
      item,
    });
  };

  // Enrich activeDetail with loaded item metadata if navigated directly by URL
  const enrichedDetail: SessionDetailTarget | null = useMemo(() => {
    if (!activeDetail) return null;
    if (activeDetail.item) return activeDetail;
    const matched = items.find(
      (it) =>
        it.tool === activeDetail.tool &&
        it.sessionId === activeDetail.sessionId &&
        (!activeDetail.sessionScope || it.sessionScope === activeDetail.sessionScope),
    );
    return matched ? { ...activeDetail, item: matched } : activeDetail;
  }, [activeDetail, items]);

  const confirmModal = pendingKimi ? (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="确认 Kimi 会话操作"
      onClick={() => (!kimiBusy ? setPendingKimi(null) : undefined)}
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-md rounded-lg border border-border bg-card p-5 shadow-panel"
      >
        <h3 className="text-sm font-semibold text-foreground">
          {pendingKimi.action === "delete"
            ? "确认永久删除 Kimi 会话？"
            : pendingKimi.action === "archive"
              ? "确认归档 Kimi 会话？"
              : "确认取消归档 Kimi 会话？"}
        </h3>
        <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
          {pendingKimi.action === "delete"
            ? "此操作会直接删除本地 Kimi 会话目录并清理索引，删除后无法撤销。"
            : pendingKimi.action === "archive"
              ? "会将该会话移动到 Kimi 归档目录（.kcd-archive），可随时取消归档恢复。"
              : "会将该会话从归档目录恢复到活跃会话目录。"}
        </p>
        <div className="mt-3 rounded-md border border-border/70 bg-secondary/35 px-3 py-2 text-[11px] text-muted-foreground">
          <div className="truncate font-medium text-foreground">
            {pendingKimi.item.title || "未命名会话"}
          </div>
          <div className="mt-0.5 truncate font-mono">Session: {pendingKimi.item.sessionId}</div>
          {pendingKimi.item.kimiWorkspaceId ? (
            <div className="truncate font-mono">Workspace: {pendingKimi.item.kimiWorkspaceId}</div>
          ) : null}
        </div>
        <div className="mt-4 flex items-center justify-end gap-2">
          <button
            type="button"
            disabled={kimiBusy}
            onClick={() => setPendingKimi(null)}
            className="h-8 rounded-md border border-border/80 bg-card px-3 text-xs text-foreground hover:bg-secondary disabled:opacity-50"
          >
            取消
          </button>
          <button
            type="button"
            disabled={kimiBusy}
            onClick={confirmKimiAction}
            className={`h-8 rounded-md px-3 text-xs font-medium transition-opacity disabled:opacity-50 ${
              pendingKimi.action === "delete"
                ? "bg-destructive text-destructive-foreground hover:opacity-90"
                : "bg-primary text-primary-foreground hover:opacity-90"
            }`}
          >
            {kimiBusy
              ? "执行中..."
              : pendingKimi.action === "delete"
                ? "确认永久删除"
                : pendingKimi.action === "archive"
                  ? "确认归档"
                  : "确认恢复"}
          </button>
        </div>
      </div>
    </div>
  ) : null;

  if (enrichedDetail) {
    return (
      <>
        {kimiNotice ? (
          <div
            className={`mb-3 flex items-center justify-between rounded-lg border px-4 py-2.5 text-xs ${
              kimiNotice.kind === "error"
                ? "border-destructive/40 bg-destructive/10 text-destructive"
                : "border-primary/40 bg-primary/10 text-foreground"
            }`}
          >
            <span>{kimiNotice.text}</span>
            <button
              type="button"
              onClick={() => setKimiNotice(null)}
              className="text-muted-foreground hover:text-foreground"
            >
              <IconClose size={12} />
            </button>
          </div>
        ) : null}
        <SessionDetailView
          target={enrichedDetail}
          currency={currency}
          fxRate={fxRate}
          readOnly={readOnly || Boolean(enrichedDetail.peerDevice)}
          onBack={onCloseDetail}
          onInspectRequests={onInspectRequests}
          onKimiAction={(action, item) => setPendingKimi({ action, item })}
        />
        {confirmModal}
      </>
    );
  }

  const renderSessionRow = (item: SessionListItem) => {
    const stamp = item.updatedAt ?? item.createdAt ?? 0;
    const isKimiWritable =
      !readOnly && !peerDevice && item.tool === "kimi-code" && (item.isLocal ?? true);
    return (
      <tr
        key={`${item.tool}-${item.sessionId}-${item.sessionScope ?? item.workspaceKey}`}
        onClick={() => setSelectedSession(item)}
        className="cursor-pointer transition-colors hover:bg-secondary/50"
        title="点击快速预览正文；点击右侧按钮进入独立详情页"
      >
        <td className="max-w-[320px] py-2.5 pl-4 pr-3">
          <div className="flex items-center gap-2">
            <ProviderMark tool={item.tool} label={item.toolLabel} size={16} />
            <span className="truncate font-medium text-foreground">
              {item.title || "未命名会话"}
            </span>
            {item.archived ? (
              <span className="shrink-0 rounded bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground">
                已归档
              </span>
            ) : null}
          </div>
          <div className="mt-0.5 flex items-center gap-2 pl-4 text-[10px] text-muted-foreground">
            <span>{item.toolLabel}</span>
            <span>·</span>
            <span className="truncate font-mono">{item.sessionId}</span>
          </div>
        </td>
        <td className="max-w-[180px] py-2.5 px-3">
          <span
            className="inline-flex max-w-full items-center gap-1.5 text-muted-foreground"
            title={item.workspaceKey || item.workspaceName}
          >
            <IconFolder size={12} className="shrink-0 opacity-75" />
            <span className="truncate">{item.workspaceName || "未知工作区"}</span>
          </span>
        </td>
        <td className="max-w-[150px] py-2.5 px-3">
          <span className="block truncate text-muted-foreground">
            {item.primaryModel || "—"}
          </span>
        </td>
        <td className="whitespace-nowrap py-2.5 px-3 text-right text-muted-foreground num">
          {stamp > 0 ? fmtShortTime(stamp) : "—"}
        </td>
        <td className="whitespace-nowrap py-2.5 px-3 text-right num">
          <div className="text-foreground">{fmtInt(item.requests)} 次</div>
          <div className="text-[10px] text-muted-foreground">
            缓存 {fmtPct(item.cacheHitRate)}
          </div>
        </td>
        <td className="whitespace-nowrap py-2.5 px-3 text-right font-medium text-foreground num">
          {fmtTokensCompact(item.totalTokens)}
        </td>
        <td className="whitespace-nowrap py-2.5 px-3 text-right font-medium text-foreground num">
          {fmtMoney(item.costCny, currency, fxRate)}
        </td>
        <td
          className="whitespace-nowrap py-2.5 pl-2 pr-4 text-right"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="inline-flex items-center gap-1">
            <button
              type="button"
              onClick={() => openFullDetail(item)}
              className="rounded border border-border/80 bg-card px-2 py-1 text-[11px] text-foreground transition-colors hover:bg-secondary"
            >
              详情
            </button>
            {isKimiWritable ? (
              <button
                type="button"
                onClick={() =>
                  setPendingKimi({ action: item.archived ? "unarchive" : "archive", item })
                }
                className="rounded border border-border/80 bg-card px-2 py-1 text-[11px] text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
              >
                {item.archived ? "恢复" : "归档"}
              </button>
            ) : null}
          </div>
        </td>
      </tr>
    );
  };

  const drawerTotalCount =
    preview?.totalMessages ?? preview?.messageCount ?? drawerMessages.length;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <IconSearch
              size={13}
              className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground"
            />
            <input
              type="text"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="搜索标题、会话 ID 或工作区..."
              className="h-8 w-60 rounded-md border border-border/80 bg-card pl-8 pr-7 text-xs text-foreground outline-none transition-colors placeholder:text-muted-foreground/70 focus:border-primary"
            />
            {searchInput ? (
              <button
                type="button"
                aria-label="清除搜索"
                onClick={() => setSearchInput("")}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
              >
                <IconClose size={12} />
              </button>
            ) : null}
          </div>

          {remotePeers.length > 0 ? (
            <select
              aria-label="切换设备来源"
              value={peerDevice}
              onChange={(e) => setPeerDevice(e.target.value)}
              className="h-8 rounded-md border border-border/80 bg-card px-2.5 text-xs text-foreground outline-none focus:border-primary"
            >
              <option value="">本机会话</option>
              {remotePeers.map((dev) => (
                <option key={dev} value={dev}>
                  远端只读 · {dev}
                </option>
              ))}
            </select>
          ) : null}

          <SingleSelect
            ariaLabel="筛选工具"
            value={tool}
            onChange={setTool}
            options={toolOptions}
            className="w-[148px]"
          />
          <SingleSelect
            ariaLabel="筛选工作区"
            value={workspace}
            onChange={setWorkspace}
            options={workspaceOptions}
            className="w-[172px]"
          />
          <SegmentedTabs
            value={archiveFilter}
            onChange={setArchiveFilter}
            options={ARCHIVE_OPTIONS}
          />
          <SingleSelect
            ariaLabel="排序字段"
            value={sortBy}
            onChange={(val) => setSortBy((val as SortField) || "updatedAt")}
            options={SORT_OPTIONS}
            className="w-[116px]"
          />
          <button
            type="button"
            onClick={() => setOrder((prev) => (prev === "desc" ? "asc" : "desc"))}
            title="切换升序 / 降序"
            className="h-8 rounded-md border border-border/80 bg-card px-2 text-xs text-muted-foreground hover:bg-secondary hover:text-foreground"
          >
            {order === "desc" ? "↓ 降序" : "↑ 升序"}
          </button>
          <SegmentedTabs
            value={layout}
            onChange={setLayout}
            options={LAYOUT_OPTIONS}
          />
        </div>

        <div className="flex items-center gap-2">
          <span className="t-caption num">共 {fmtInt(total)} 个索引会话</span>
          <SingleSelect
            ariaLabel="每页条数"
            value={String(limit)}
            onChange={(val) => setLimit(Number(val) || 50)}
            options={PAGE_SIZES}
            className="w-[104px]"
            align="right"
          />
        </div>
      </div>

      {kimiNotice ? (
        <div
          className={`flex items-center justify-between rounded-lg border px-4 py-2.5 text-xs ${
            kimiNotice.kind === "error"
              ? "border-destructive/40 bg-destructive/10 text-destructive"
              : "border-primary/40 bg-primary/10 text-foreground"
          }`}
        >
          <span>{kimiNotice.text}</span>
          <button
            type="button"
            onClick={() => setKimiNotice(null)}
            className="text-muted-foreground hover:text-foreground"
          >
            <IconClose size={12} />
          </button>
        </div>
      ) : null}

      {error ? (
        <div className="rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-xs text-destructive">
          查询失败：{error}
        </div>
      ) : null}

      {layout === "split" ? (
        <div className="flex flex-col gap-3 lg:h-[calc(100vh-195px)] lg:min-h-[540px] lg:flex-row lg:gap-0 lg:overflow-hidden lg:rounded-lg lg:border lg:border-border/70 lg:bg-card/60">
          {/* Master List Pane */}
          <aside
            style={{ width: `${splitWidth}px` }}
            className="flex w-full shrink-0 flex-col border-border/70 bg-card/80 max-lg:!w-full max-lg:rounded-lg max-lg:border lg:h-full lg:border-r"
          >
            <div className="flex-1 divide-y divide-border/45 overflow-y-auto">
              {loading && items.length === 0 ? (
                Array.from({ length: 8 }).map((_, idx) => (
                  <div key={idx} className="p-3">
                    <div className="skeleton h-10 w-full" />
                  </div>
                ))
              ) : items.length === 0 ? (
                <div className="py-14 text-center text-xs text-muted-foreground">
                  暂无匹配的会话索引
                </div>
              ) : (
                items.map((item) => {
                  const active =
                    splitTarget?.tool === item.tool &&
                    splitTarget?.sessionId === item.sessionId &&
                    splitTarget?.sessionScope === item.sessionScope;
                  const stamp = item.updatedAt ?? item.createdAt ?? 0;
                  return (
                    <button
                      key={`${item.tool}-${item.sessionId}-${item.sessionScope ?? item.workspaceKey}`}
                      type="button"
                      onClick={() => setSplitTarget(item)}
                      className={`block w-full px-3 py-2.5 text-left transition-colors ${
                        active
                          ? "bg-primary/12 ring-1 ring-inset ring-primary/35"
                          : "hover:bg-secondary/50"
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <ProviderMark tool={item.tool} label={item.toolLabel} size={14} />
                          <span className="truncate text-xs font-medium text-foreground">
                            {item.title || "未命名会话"}
                          </span>
                        </div>
                        <span className="shrink-0 text-[10px] text-muted-foreground num">
                          {stamp ? fmtShortTime(stamp) : "—"}
                        </span>
                      </div>
                      <div className="mt-1 flex items-center justify-between gap-2 text-[10px] text-muted-foreground num">
                        <span className="truncate">{item.workspaceName || item.toolLabel}</span>
                        <span className="shrink-0">
                          {fmtTokensCompact(item.totalTokens)} · {fmtMoney(item.costCny, currency, fxRate)}
                        </span>
                      </div>
                    </button>
                  );
                })
              )}
            </div>
            <div className="flex items-center justify-between border-t border-border/60 bg-secondary/20 px-3 py-2 text-[11px] text-muted-foreground num">
              <span>
                {total > 0 ? `${fmtInt(startIdx)}–${fmtInt(endIdx)} / ${fmtInt(total)}` : "0 条"}
              </span>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  disabled={pageIndex === 0}
                  onClick={() => setPageIndex((p) => Math.max(0, p - 1))}
                  className="inline-flex h-6 w-6 items-center justify-center rounded border border-border/70 bg-card hover:bg-secondary disabled:opacity-40"
                >
                  <IconChevronLeft size={12} />
                </button>
                <button
                  type="button"
                  disabled={pageIndex + 1 >= totalPages}
                  onClick={() => setPageIndex((p) => p + 1)}
                  className="inline-flex h-6 w-6 items-center justify-center rounded border border-border/70 bg-card hover:bg-secondary disabled:opacity-40"
                >
                  <IconChevronRight size={12} />
                </button>
              </div>
            </div>
          </aside>

          {/* Resizable Drag Divider (Desktop >= 1024px) */}
          <div
            role="separator"
            aria-orientation="vertical"
            onMouseDown={handleStartSplitResize}
            title="左右拖拽调整会话列表宽度"
            className="hidden w-1 shrink-0 cursor-col-resize bg-transparent transition-colors hover:bg-primary/40 lg:block"
          />

          {/* Detail Pane */}
          <div className="min-w-0 flex-1 overflow-y-auto p-3.5">
            {splitTarget ? (
              <SessionDetailView
                target={{
                  tool: splitTarget.tool,
                  sessionId: splitTarget.sessionId,
                  sessionScope: splitTarget.sessionScope,
                  peerDevice: peerDevice || undefined,
                  item: splitTarget,
                }}
                currency={currency}
                fxRate={fxRate}
                readOnly={readOnly || Boolean(peerDevice)}
                embedded
                onBack={() => setSplitTarget(null)}
                onInspectRequests={onInspectRequests}
                onKimiAction={(action, item) => setPendingKimi({ action, item })}
              />
            ) : (
              <div className="flex h-full min-h-[280px] items-center justify-center text-xs text-muted-foreground">
                在左侧选择一条会话以实时浏览正文与用量指标
              </div>
            )}
          </div>
        </div>
      ) : (
      <section className="overflow-hidden rounded-lg border border-border/70 bg-card/80 shadow-card">
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-xs">
            <thead>
              <tr className="border-b border-border/70 bg-secondary/35 text-left text-[11px] text-muted-foreground">
                <th className="py-2.5 pl-4 pr-3 font-medium">会话</th>
                <th className="py-2.5 px-3 font-medium">工作区</th>
                <th className="py-2.5 px-3 font-medium">主力模型</th>
                <th className="py-2.5 px-3 text-right font-medium">更新时间</th>
                <th className="py-2.5 px-3 text-right font-medium">请求 / 缓存</th>
                <th className="py-2.5 px-3 text-right font-medium">Token</th>
                <th className="py-2.5 px-3 text-right font-medium">预估费用</th>
                <th className="py-2.5 pl-2 pr-4 text-right font-medium">操作</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/45">
              {loading && items.length === 0 ? (
                Array.from({ length: 8 }).map((_, idx) => (
                  <tr key={idx}>
                    <td colSpan={8} className="px-4 py-3">
                      <div className="skeleton h-5 w-full" />
                    </td>
                  </tr>
                ))
              ) : items.length === 0 ? (
                <tr>
                  <td colSpan={8} className="py-14 text-center text-xs text-muted-foreground">
                    暂无匹配的本地会话索引
                  </td>
                </tr>
              ) : layout === "grouped" ? (
                groupedItems.map((group) => (
                  <Fragment key={group.key}>
                    <tr className="bg-secondary/25">
                      <td
                        colSpan={8}
                        className="px-4 py-2 text-[11px] font-medium text-muted-foreground"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="inline-flex items-center gap-1.5 text-foreground">
                            <IconFolder size={12} />
                            <span>{group.name}</span>
                          </span>
                          <div className="flex items-center gap-2">
                            <span className="num">{fmtInt(group.rows.length)} 个会话</span>
                            {!readOnly &&
                            !peerDevice &&
                            group.rows.every((r) => r.tool === "kimi-code" && r.kimiWorkspaceId) ? (
                              <button
                                type="button"
                                onClick={() => {
                                  const wsId = group.rows[0]?.kimiWorkspaceId;
                                  if (wsId) void handleDeleteEmptyKimiWorkspace(wsId);
                                }}
                                className="rounded border border-border/70 px-1.5 py-0.5 text-[10px] text-muted-foreground hover:border-destructive/40 hover:text-destructive"
                              >
                                尝试清理空工作区
                              </button>
                            ) : null}
                          </div>
                        </div>
                      </td>
                    </tr>
                    {group.rows.map(renderSessionRow)}
                  </Fragment>
                ))
              ) : (
                items.map(renderSessionRow)
              )}
            </tbody>
          </table>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 bg-secondary/20 px-4 py-2.5 text-xs">
          <span className="text-muted-foreground num">
            {total > 0
              ? `第 ${fmtInt(startIdx)}–${fmtInt(endIdx)} 条，共 ${fmtInt(total)} 条`
              : "共 0 条会话"}
          </span>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={pageIndex === 0 || loading}
              onClick={() => setPageIndex((p) => Math.max(0, p - 1))}
              className="inline-flex h-7 items-center gap-1 rounded-md border border-border/80 bg-card px-2.5 text-xs text-foreground transition-colors hover:bg-secondary disabled:opacity-40"
            >
              <IconChevronLeft size={13} />
              <span>上一页</span>
            </button>
            <span className="px-2 text-muted-foreground num">
              {pageIndex + 1} / {totalPages}
            </span>
            <button
              type="button"
              disabled={pageIndex + 1 >= totalPages || loading}
              onClick={() => setPageIndex((p) => Math.min(totalPages - 1, p + 1))}
              className="inline-flex h-7 items-center gap-1 rounded-md border border-border/80 bg-card px-2.5 text-xs text-foreground transition-colors hover:bg-secondary disabled:opacity-40"
            >
              <span>下一页</span>
              <IconChevronRight size={13} />
            </button>
          </div>
        </div>
      </section>
      )}

      {/* Quick Session Preview Drawer */}
      {selectedSession ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="会话预览"
          onClick={() => setSelectedSession(null)}
          className="fixed inset-0 z-50 flex justify-end bg-black/55 backdrop-blur-xs"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="flex h-full w-full max-w-2xl flex-col border-l border-border bg-card shadow-panel"
          >
            <div className="flex items-start justify-between gap-3 border-b border-border/70 px-5 py-4">
              <div className="min-w-0">
                <div className="flex items-center gap-2 text-xs text-muted-foreground">
                  <ProviderMark tool={selectedSession.tool} label={selectedSession.toolLabel} size={16} />
                  <span>{selectedSession.toolLabel}</span>
                  <span>·</span>
                  <span className="truncate">{selectedSession.workspaceName || "未知工作区"}</span>
                </div>
                <h3 className="mt-1 truncate text-base font-semibold text-foreground">
                  {selectedSession.title || "未命名会话"}
                </h3>
                <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-muted-foreground num">
                  <span>{fmtTokensCompact(selectedSession.totalTokens)} Token</span>
                  <span>·</span>
                  <span>{fmtMoney(selectedSession.costCny, currency, fxRate)}</span>
                  <span>·</span>
                  <span>{fmtInt(selectedSession.requests)} 请求</span>
                  <span>·</span>
                  <span>缓存 {fmtPct(selectedSession.cacheHitRate)}</span>
                </div>
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => openFullDetail(selectedSession)}
                  className="h-7 rounded-md border border-border/80 bg-secondary/40 px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-secondary"
                >
                  全屏详情 →
                </button>
                <button
                  type="button"
                  aria-label="关闭抽屉"
                  onClick={() => setSelectedSession(null)}
                  className="rounded-md p-1 text-muted-foreground hover:bg-secondary hover:text-foreground"
                >
                  <IconClose size={16} />
                </button>
              </div>
            </div>

            <div className="flex-1 overflow-y-auto px-5 py-4">
              {previewLoading ? (
                <div className="space-y-3">
                  <div className="skeleton h-16 w-4/5" />
                  <div className="skeleton ml-auto h-20 w-4/5" />
                  <div className="skeleton h-16 w-3/4" />
                </div>
              ) : !preview || !preview.available ? (
                <div className="rounded-lg border border-dashed border-border/70 p-6 text-center text-xs text-muted-foreground">
                  <p className="font-medium text-foreground">当前会话暂不支持正文文本预览</p>
                  <p className="mt-1">
                    {preview?.reason === "binary_or_unsupported_format"
                      ? "未找到可读的明文 transcript，DoraMonitor 仅索引元数据与用量。"
                      : "未找到对应的本地原始日志文件。"}
                  </p>
                  {preview?.sourcePath ? (
                    <p className="mt-2 break-all font-mono text-[10px] opacity-80">
                      {preview.sourcePath}
                    </p>
                  ) : null}
                </div>
              ) : drawerMessages.length === 0 ? (
                <div className="py-12 text-center text-xs text-muted-foreground">
                  日志中未提取到可显示的文本消息
                </div>
              ) : (
                <div className="space-y-3">
                  {drawerHasMore ? (
                    <div className="flex items-center justify-between gap-2 rounded-md bg-secondary/50 px-3 py-1.5 text-[11px] text-muted-foreground">
                      <span>
                        共 {fmtInt(drawerTotalCount)} 条消息，当前显示后 {drawerMessages.length} 条
                      </span>
                      <button
                        type="button"
                        disabled={loadingOlder}
                        onClick={handleLoadOlderDrawer}
                        className="rounded border border-border/80 bg-card px-2 py-0.5 text-[11px] font-medium text-foreground hover:bg-secondary disabled:opacity-50"
                      >
                        {loadingOlder ? "加载中..." : "加载更早消息"}
                      </button>
                    </div>
                  ) : null}
                  {drawerMessages.map((msg, idx) => {
                    const isUser = msg.role === "user";
                    const msgKey = msg.index ?? drawerStartIndex + idx;
                    return (
                      <div
                        key={msgKey}
                        className={`rounded-lg border px-3.5 py-2.5 text-xs ${
                          isUser
                            ? "border-primary/30 bg-primary/10"
                            : "border-border/70 bg-secondary/35"
                        }`}
                      >
                        <div className="mb-1 flex items-center justify-between gap-2 text-[10px] text-muted-foreground">
                          <span className="font-semibold uppercase tracking-wide text-foreground">
                            #{msgKey + 1} · {isUser ? "User" : "Assistant"}
                          </span>
                          {msg.time > 0 ? (
                            <span className="num">{fmtFullTime(msg.time)}</span>
                          ) : null}
                        </div>
                        <SafeMarkdown text={msg.text} />
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 bg-secondary/20 px-5 py-3 text-xs">
              <div className="flex flex-wrap items-center gap-1.5">
                {preview?.resumeCommand ? (
                  <button
                    type="button"
                    onClick={() => {
                      navigator.clipboard
                        ?.writeText(preview.resumeCommand || "")
                        .then(() => {
                          setCopiedCmd(true);
                          window.setTimeout(() => setCopiedCmd(false), 1600);
                        })
                        .catch(() => {
                          /* ignore */
                        });
                    }}
                    title={preview.resumeCommand}
                    className="h-8 rounded-md border border-border/80 bg-card px-2.5 text-xs text-foreground hover:bg-secondary"
                  >
                    {copiedCmd ? "已复制命令" : "复制续聊命令"}
                  </button>
                ) : null}
                {!readOnly &&
                selectedSession.tool === "kimi-code" &&
                (selectedSession.isLocal ?? true) ? (
                  <>
                    <button
                      type="button"
                      onClick={() =>
                        setPendingKimi({
                          action: selectedSession.archived ? "unarchive" : "archive",
                          item: selectedSession,
                        })
                      }
                      className="h-8 rounded-md border border-border/80 bg-card px-2.5 text-xs text-foreground hover:bg-secondary"
                    >
                      {selectedSession.archived ? "取消归档" : "归档"}
                    </button>
                    <button
                      type="button"
                      onClick={() => setPendingKimi({ action: "delete", item: selectedSession })}
                      className="h-8 rounded-md border border-destructive/40 bg-destructive/10 px-2.5 text-xs text-destructive hover:bg-destructive/20"
                    >
                      删除
                    </button>
                  </>
                ) : null}
              </div>
              <button
                type="button"
                onClick={() => {
                  const target = selectedSession;
                  setSelectedSession(null);
                  onInspectRequests({
                    range: "all",
                    tool: target.tool,
                    session: target.sessionId,
                    sessionScope: target.sessionScope,
                  });
                }}
                className="h-8 rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90"
              >
                精确请求明细 →
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {confirmModal}
    </div>
  );
}
