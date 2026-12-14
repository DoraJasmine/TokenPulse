import { useEffect, useMemo, useRef, useState } from "react";
import type {
  Currency,
  SessionListItem,
  SessionListResponse,
  UsageFilterParams,
  UsageMeta,
} from "../types";
import {
  archiveKimiSession,
  deleteKimiSession,
  deleteKimiWorkspace,
  fetchJson,
  fetchSessions,
  unarchiveKimiSession,
} from "../lib/api";
import {
  fmtFullTime,
  fmtInt,
  fmtMoney,
  fmtShortTime,
  fmtTokensCompact,
} from "../lib/format";
import { FilterDropdown, SingleSelect, type FilterOption } from "../components/FilterDropdown";
import { HoverCard } from "../components/HoverCard";
import { ProviderMark } from "../components/ProviderMark";
import {
  SessionDetailView,
  type SessionDetailTarget,
} from "../components/SessionDetailView";
import {
  IconChevronDown,
  IconChevronLeft,
  IconChevronRight,
  IconClose,
  IconFolder,
  IconMonitor,
  IconRefresh,
  IconSearch,
  IconTrash,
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

type ArchiveFilter = "active" | "archived" | "all";
type ViewMode = "time" | "project";
type SortField = "updatedAt" | "createdAt" | "tokens";
type SortOrder = "desc" | "asc";
type KimiPendingAction = {
  action: "archive" | "unarchive" | "delete";
  item: SessionListItem;
};

const STATUS_OPTIONS: { value: ArchiveFilter; label: string }[] = [
  { value: "active", label: "活跃" },
  { value: "archived", label: "已归档" },
  { value: "all", label: "全部状态" },
];

const SORT_OPTIONS: { value: SortField; label: string }[] = [
  { value: "updatedAt", label: "最近活跃" },
  { value: "createdAt", label: "创建时间" },
  { value: "tokens", label: "Token 量" },
];

const PAGE_SIZES = [
  { value: "50", label: "50 条/页" },
  { value: "100", label: "100 条/页" },
  { value: "200", label: "200 条/页" },
];

function formatRelativeTime(ts?: number | null): string {
  if (!ts) return "—";
  const diff = Date.now() - ts;
  if (diff < 60_000) return "刚刚";
  const mins = Math.floor(diff / 60_000);
  if (mins < 60) return `${mins} 分钟前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} 天前`;
  return fmtShortTime(ts);
}

// Module-level session store so route switches render instantaneously without blank spinners.
const sessionsPageStore: {
  remotePeers: string[];
  lastSig: string | null;
  data: SessionListResponse | null;
} = {
  remotePeers: [],
  lastSig: null,
  data: null,
};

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
  const [selectedDevices, setSelectedDevices] = useState<string[]>([]);
  const [remotePeers, setRemotePeers] = useState<string[]>(() => sessionsPageStore.remotePeers);
  const [peerWarnings, setPeerWarnings] = useState<string[]>([]);
  const [selectedTools, setSelectedTools] = useState<string[]>([]);
  const [statusFilter, setStatusFilter] = useState<ArchiveFilter>("all");
  const [viewMode, setViewMode] = useState<ViewMode>("project");
  const [sortBy, setSortBy] = useState<SortField>("updatedAt");
  const [order, setOrder] = useState<SortOrder>("desc");
  const [searchInput, setSearchInput] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [limit, setLimit] = useState(100);
  const devicesKey = selectedDevices.join(",");
  const toolsKey = selectedTools.join(",");
  const filterSig = `${devicesKey}|${toolsKey}|${statusFilter}|${debouncedSearch}|${sortBy}|${order}|${limit}`;
  const [pageState, setPageState] = useState<{ key: string; page: number }>({
    key: filterSig,
    page: 0,
  });
  const pageIndex = pageState.key === filterSig ? pageState.page : 0;
  const setPageIndex = (updater: number | ((prev: number) => number)) => {
    setPageState((prev) => {
      const base = prev.key === filterSig ? prev.page : 0;
      const next = typeof updater === "function" ? updater(base) : updater;
      return { key: filterSig, page: next };
    });
  };
  const [refreshNonce, setRefreshNonce] = useState(0);
  const forceRefreshRef = useRef(false);
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(() => new Set());
  const [groupVisibleCounts, setGroupVisibleCounts] = useState<Record<string, number>>({});

  const [data, setData] = useState<SessionListResponse | null>(() =>
    sessionsPageStore.lastSig === filterSig ? sessionsPageStore.data : null,
  );
  const [loading, setLoading] = useState(() => sessionsPageStore.data === null);
  const [syncingCount, setSyncingCount] = useState(0);
  const [error, setError] = useState<string | null>(null);

  const [pendingKimi, setPendingKimi] = useState<KimiPendingAction | null>(null);
  const [kimiBusy, setKimiBusy] = useState(false);
  const [kimiNotice, setKimiNotice] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    fetchJson<{ peers?: { device: string; enabled?: boolean }[] }>("/api/remote-node", {
      signal: controller.signal,
    })
      .then((res) => {
        if (!controller.signal.aborted) {
          const next = (res.peers ?? [])
            .filter((p) => p.enabled !== false)
            .map((p) => p.device)
            .filter(Boolean);
          sessionsPageStore.remotePeers = next;
          setRemotePeers((prev) =>
            prev.length === next.length && prev.every((v, i) => v === next[i]) ? prev : next,
          );
        }
      })
      .catch(() => {});
    return () => controller.abort();
  }, [revision]);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedSearch(searchInput), 200);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  useEffect(() => {
    if (!pendingKimi) return undefined;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !kimiBusy) {
        e.preventDefault();
        setPendingKimi(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [pendingKimi, kimiBusy]);

  const deviceOptions = useMemo<FilterOption[]>(() => {
    return [
      {
        value: "local",
        label: "本机",
        icon: <IconMonitor size={12} className="text-muted-foreground" />,
      },
      ...remotePeers.map((dev) => ({
        value: `peer:${dev}`,
        label: dev,
        badge: "只读",
        icon: <IconMonitor size={12} className="text-primary" />,
      })),
    ];
  }, [remotePeers]);

  useEffect(() => {
    const controller = new AbortController();
    const forceRefresh = forceRefreshRef.current;
    forceRefreshRef.current = false;
    const hasWarmData = sessionsPageStore.data !== null && sessionsPageStore.lastSig === filterSig;
    if (!hasWarmData) {
      setLoading(true);
    }
    setError(null);
    setPeerWarnings([]);
    const archived =
      statusFilter === "active" ? false : statusFilter === "archived" ? true : undefined;
    const toolParam = selectedTools.length > 0 ? selectedTools.join(",") : undefined;
    const targets =
      selectedDevices.length > 0
        ? selectedDevices
        : ["local", ...remotePeers.map((dev) => `peer:${dev}`)];

    const fetchTarget = async (
      target: string,
      reqLimit: number,
      reqOffset: number,
    ): Promise<SessionListResponse> => {
      const peerName = target.startsWith("peer:") ? target.slice(5) : undefined;
      try {
        const res = await fetchSessions(
          {
            tool: toolParam,
            archived,
            q: debouncedSearch || undefined,
            sortBy,
            order,
            limit: reqLimit,
            offset: reqOffset,
            peerDevice: peerName,
            refresh: forceRefresh && Boolean(peerName) ? true : undefined,
          },
          controller.signal,
        );
        return {
          ...res,
          items: (res.items ?? []).map((it) =>
            peerName
              ? { ...it, peerDevice: peerName, deviceLabel: peerName, isLocal: false }
              : it,
          ),
        };
      } catch (err) {
        // Fallback for older remote peers that only accept a single `tool` param
        if (peerName && selectedTools.length > 1 && !controller.signal.aborted) {
          const fallback = await fetchSessions(
            {
              archived,
              q: debouncedSearch || undefined,
              sortBy,
              order,
              limit: 200,
              offset: 0,
              peerDevice: peerName,
            },
            controller.signal,
          );
          const wanted = new Set(selectedTools);
          const kept = (fallback.items ?? [])
            .filter((it) => wanted.has(it.tool))
            .map((it) => ({ ...it, peerDevice: peerName, deviceLabel: peerName, isLocal: false }));
          return {
            ...fallback,
            items: kept,
            total: kept.length,
          };
        }
        throw err;
      }
    };

    const fetchTargetUpTo = async (
      target: string,
      maxNeeded: number,
    ): Promise<SessionListResponse> => {
      const first = await fetchTarget(target, Math.min(2000, maxNeeded), 0);
      const items = [...(first.items ?? [])];
      const targetCap = Math.min(first.total ?? items.length, maxNeeded);
      // Gracefully page through older remote peers that still cap `limit` at 200.
      if (items.length > 0 && items.length < targetCap) {
        const pageStep = items.length;
        for (let off = items.length; off < targetCap && !controller.signal.aborted; off += pageStep) {
          const next = await fetchTarget(target, Math.min(pageStep, targetCap - off), off);
          const batch = next.items ?? [];
          if (batch.length === 0) break;
          items.push(...batch);
          if (batch.length < pageStep) break;
        }
      }
      return { ...first, items };
    };

    const runProgressiveMerge = (maxPerDevice: number, sliceWindow: { start: number; size: number } | null) => {
      const settledMap = new Map<string, SessionListResponse>();
      const failedSet = new Set<string>();
      let remaining = targets.length;
      setSyncingCount(targets.length > 1 ? targets.length : 0);

      const flush = (isFinal: boolean) => {
        if (controller.signal.aborted) return;
        const mergedItems: SessionListItem[] = [];
        const mergedToolCounts: Record<string, number> = {};
        let mergedTotal = 0;

        for (const t of targets) {
          const res = settledMap.get(t);
          if (!res) continue;
          mergedItems.push(...(res.items ?? []));
          mergedTotal += res.total ?? 0;
          for (const [k, v] of Object.entries(res.toolCounts ?? {})) {
            mergedToolCounts[k] = (mergedToolCounts[k] ?? 0) + v;
          }
        }

        mergedItems.sort((a, b) => {
          let cmp = 0;
          if (sortBy === "tokens") {
            cmp = a.totalTokens - b.totalTokens;
          } else if (sortBy === "createdAt") {
            cmp = (a.createdAt ?? a.updatedAt ?? 0) - (b.createdAt ?? b.updatedAt ?? 0);
          } else {
            cmp = (a.updatedAt ?? a.createdAt ?? 0) - (b.updatedAt ?? b.createdAt ?? 0);
          }
          return order === "asc" ? cmp : -cmp;
        });

        const failed = [...failedSet];
        setPeerWarnings(failed);

        if (settledMap.size > 0) {
          const nextData: SessionListResponse = sliceWindow
            ? {
                items: mergedItems.slice(sliceWindow.start, sliceWindow.start + sliceWindow.size),
                total: mergedTotal,
                toolCounts: mergedToolCounts,
                limit: sliceWindow.size,
                offset: sliceWindow.start,
              }
            : {
                items: mergedItems,
                total: mergedTotal,
                toolCounts: mergedToolCounts,
                limit: mergedItems.length,
                offset: 0,
              };
          sessionsPageStore.lastSig = filterSig;
          sessionsPageStore.data = nextData;
          setData(nextData);
          setLoading(false);
        } else if (isFinal) {
          setError("所有设备的会话列表均无法加载");
          setData(null);
          setLoading(false);
        }
        if (isFinal) {
          setSyncingCount(0);
        } else {
          setSyncingCount(remaining);
        }
      };

      for (const target of targets) {
        fetchTargetUpTo(target, maxPerDevice)
          .then((res) => {
            if (controller.signal.aborted) return;
            settledMap.set(target, res);
            remaining -= 1;
            flush(remaining === 0);
          })
          .catch(() => {
            if (controller.signal.aborted) return;
            failedSet.add(target.startsWith("peer:") ? target.slice(5) : "本机");
            remaining -= 1;
            flush(remaining === 0);
          });
      }
    };

    if (viewMode === "project") {
      // Load full workspace coverage per device (up to 2000 sessions/device) progressively.
      runProgressiveMerge(2000, null);
    } else if (targets.length === 1) {
      setSyncingCount(0);
      fetchTarget(targets[0]!, limit, pageIndex * limit)
        .then((res) => {
          if (!controller.signal.aborted) {
            sessionsPageStore.lastSig = filterSig;
            sessionsPageStore.data = res;
            setData(res);
            setLoading(false);
          }
        })
        .catch((err: unknown) => {
          if (!controller.signal.aborted) {
            setError(err instanceof Error ? err.message : "加载会话列表失败");
            setLoading(false);
          }
        });
    } else {
      const mergeFetchLimit = Math.min(2000, Math.max(limit, (pageIndex + 1) * limit));
      runProgressiveMerge(mergeFetchLimit, { start: pageIndex * limit, size: limit });
    }

    return () => controller.abort();
  }, [
    devicesKey,
    remotePeers,
    toolsKey,
    statusFilter,
    debouncedSearch,
    viewMode,
    sortBy,
    order,
    limit,
    pageIndex,
    revision,
    refreshNonce,
    filterSig,
  ]);

  const items = useMemo(() => data?.items ?? [], [data]);
  const total = data?.total ?? 0;
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const startIdx = total === 0 ? 0 : pageIndex * limit + 1;
  const endIdx = Math.min(total, (pageIndex + 1) * limit);

  const allToolsTotalCount = useMemo(
    () => Object.values(data?.toolCounts ?? {}).reduce((sum, n) => sum + n, 0),
    [data?.toolCounts],
  );

  const toolOptions = useMemo<FilterOption[]>(() => {
    const counts = data?.toolCounts ?? {};
    const list: FilterOption[] = [];
    for (const item of meta?.tools ?? []) {
      if (item.id === "cursor") continue;
      const c = counts[item.id] ?? 0;
      list.push({
        value: item.id,
        label: item.label,
        rightText: fmtInt(c),
        icon: <ProviderMark tool={item.id} label={item.label} size={14} />,
      });
    }
    return list;
  }, [meta, data?.toolCounts]);

  const projectGroups = useMemo(() => {
    const map = new Map<
      string,
      {
        key: string;
        name: string;
        path: string;
        devices: string[];
        totalTokens: number;
        totalCostCny: number;
        latestAt: number;
        sessions: SessionListItem[];
      }
    >();
    for (const row of items) {
      const devLabel = row.peerDevice || row.deviceLabel || (row.isLocal === false ? "WSL" : "本机");
      const key = `${row.workspaceKey || "__default__"}::${devLabel}`;
      let group = map.get(key);
      if (!group) {
        group = {
          key,
          name: row.workspaceName || row.workspaceKey || "未分组工作区",
          path: row.workspaceKey && row.workspaceKey !== row.workspaceName ? row.workspaceKey : "",
          devices: [devLabel],
          totalTokens: 0,
          totalCostCny: 0,
          latestAt: 0,
          sessions: [],
        };
        map.set(key, group);
      }
      if (!group.devices.includes(devLabel)) group.devices.push(devLabel);
      group.sessions.push(row);
      group.totalTokens += row.totalTokens;
      group.totalCostCny += row.costCny;
      const ts = row.updatedAt ?? row.createdAt ?? 0;
      if (ts > group.latestAt) group.latestAt = ts;
    }
    return [...map.values()].sort((a, b) =>
      sortBy === "tokens"
        ? order === "asc"
          ? a.totalTokens - b.totalTokens
          : b.totalTokens - a.totalTokens
        : order === "asc"
          ? a.latestAt - b.latestAt
          : b.latestAt - a.latestAt,
    );
  }, [items, sortBy, order]);

  const toggleGroup = (key: string) => {
    setExpandedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const openFullDetail = (item: SessionListItem) => {
    onOpenDetail({
      tool: item.tool,
      sessionId: item.sessionId,
      sessionScope: item.sessionScope,
      peerDevice: item.peerDevice || undefined,
      item,
    });
  };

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
        setKimiNotice({ kind: "ok", text: `已归档 Kimi 会话「${item.title || item.sessionId}」` });
      } else if (action === "unarchive") {
        await unarchiveKimiSession({
          sessionId: item.sessionId,
          workspaceId: item.kimiWorkspaceId,
          confirm: true,
        });
        setKimiNotice({ kind: "ok", text: `已恢复 Kimi 会话「${item.title || item.sessionId}」` });
      } else {
        await deleteKimiSession({
          sessionId: item.sessionId,
          workspaceId: item.kimiWorkspaceId,
          status: item.archived ? "archived" : "active",
          confirm: true,
        });
        setKimiNotice({ kind: "ok", text: `已永久删除 Kimi 会话「${item.title || item.sessionId}」` });
        if (activeDetail && activeDetail.sessionId === item.sessionId) {
          onCloseDetail();
        }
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

  const handleDeleteEmptyKimiWorkspace = async (workspaceId: string) => {
    if (readOnly || kimiBusy) return;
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

  const enrichedDetail: SessionDetailTarget | null = useMemo(() => {
    if (!activeDetail) return null;
    if (activeDetail.item) return activeDetail;
    const matched = items.find(
      (r) =>
        r.tool === activeDetail.tool &&
        r.sessionId === activeDetail.sessionId &&
        (!activeDetail.sessionScope || r.sessionScope === activeDetail.sessionScope),
    );
    return matched ? { ...activeDetail, item: matched } : activeDetail;
  }, [activeDetail, items]);

  const confirmModal = pendingKimi ? (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="确认 Kimi 会话操作"
      onClick={() => (!kimiBusy ? setPendingKimi(null) : undefined)}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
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
            onClick={() => void confirmKimiAction()}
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

  // Detail view (full width, legacy style: click any session -> dedicated detail page)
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

  const renderSessionListItem = (row: SessionListItem, indented = false) => {
    const stamp = row.updatedAt ?? row.createdAt ?? 0;
    const isKimiWritable =
      !readOnly && !row.peerDevice && row.tool === "kimi-code" && (row.isLocal ?? true);
    const devLabel = row.peerDevice || row.deviceLabel || (row.isLocal === false ? "WSL" : "本机");
    const cachePct = `${(row.cacheHitRate * 100).toFixed(1)}%`;

    const hoverDetail = (
      <div className="space-y-2">
        <div className="flex items-start justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <ProviderMark tool={row.tool} label={row.toolLabel} size={15} />
            <span className="break-words text-xs font-semibold text-foreground">
              {row.title || row.sessionId}
            </span>
          </div>
          <span
            className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${
              devLabel === "本机"
                ? "bg-secondary text-muted-foreground"
                : "bg-primary/15 text-primary"
            }`}
          >
            {devLabel}
          </span>
        </div>
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 border-t border-border/60 pt-2 text-[11px]">
          <dt className="text-muted-foreground">工具</dt>
          <dd className="text-foreground">
            {row.toolLabel}
            {row.archived ? "（已归档）" : ""}
          </dd>
          {row.primaryModel ? (
            <>
              <dt className="text-muted-foreground">主模型</dt>
              <dd className="font-mono text-foreground">{row.primaryModel}</dd>
            </>
          ) : null}
          {row.workspaceName || row.workspaceKey ? (
            <>
              <dt className="text-muted-foreground">工作区</dt>
              <dd className="break-all font-mono text-[10px] text-foreground">
                {row.workspaceKey || row.workspaceName}
              </dd>
            </>
          ) : null}
          <dt className="text-muted-foreground">会话 ID</dt>
          <dd className="break-all font-mono text-[10px] text-foreground">{row.sessionId}</dd>
          {row.createdAt ? (
            <>
              <dt className="text-muted-foreground">创建时间</dt>
              <dd className="num text-foreground">{fmtFullTime(row.createdAt)}</dd>
            </>
          ) : null}
          {row.updatedAt ? (
            <>
              <dt className="text-muted-foreground">最近活跃</dt>
              <dd className="num text-foreground">{fmtFullTime(row.updatedAt)}</dd>
            </>
          ) : null}
          <dt className="text-muted-foreground">请求 / 费用</dt>
          <dd className="num text-foreground">
            {fmtInt(row.requests)} 次请求 · {fmtMoney(row.costCny, currency, fxRate)}
          </dd>
          <dt className="text-muted-foreground">Token 明细</dt>
          <dd className="num text-foreground">
            总计 {fmtTokensCompact(row.totalTokens)}（输入 {fmtTokensCompact(row.inputOther)} · 缓存读{" "}
            {fmtTokensCompact(row.inputCacheRead)} · 输出 {fmtTokensCompact(row.output)} · 命中率{" "}
            {cachePct}）
          </dd>
        </dl>
      </div>
    );

    return (
      <li
        key={`${row.peerDevice ?? "local"}:${row.tool}:${row.sessionScope ?? ""}:${row.sessionId}`}
        className={`flex items-center justify-between gap-3 py-3 transition-colors hover:bg-secondary/45 ${
          indented ? "pl-10 pr-4" : "px-4"
        }`}
      >
        <HoverCard
          className="min-w-0 flex-1"
          widthClassName="w-[380px] max-w-[92vw]"
          content={hoverDetail}
          trigger={
            <button
              type="button"
              onClick={() => openFullDetail(row)}
              className="flex w-full min-w-0 flex-col gap-1 text-left"
            >
              <div className="flex items-baseline justify-between gap-3">
                <span className="inline-flex min-w-0 items-center gap-2">
                  <ProviderMark tool={row.tool} label={row.toolLabel} size={15} />
                  <span className="truncate text-sm font-medium text-foreground">
                    {row.title || row.sessionId}
                  </span>
                  {!indented ? (
                    <span
                      className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                        devLabel === "本机"
                          ? "bg-secondary/80 text-muted-foreground"
                          : devLabel.startsWith("WSL")
                            ? "bg-primary/15 text-primary"
                            : "bg-accent text-accent-foreground"
                      }`}
                    >
                      {devLabel}
                    </span>
                  ) : null}
                  {row.archived ? (
                    <span className="shrink-0 rounded bg-secondary px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                      已归档
                    </span>
                  ) : null}
                </span>
                <div className="flex shrink-0 items-center gap-2.5 num">
                  {row.totalTokens > 0 ? (
                    <span className="rounded bg-secondary/80 px-1.5 py-0.5 text-[11px] text-foreground/85">
                      {fmtTokensCompact(row.totalTokens)} tok
                    </span>
                  ) : null}
                  <span className="text-[11px] text-muted-foreground">
                    {stamp ? fmtShortTime(stamp) : "—"}
                  </span>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 pl-[23px] text-[11px] text-muted-foreground">
                <span>{row.toolLabel}</span>
                {!indented && row.workspaceName ? (
                  <span className="truncate font-mono opacity-85">{row.workspaceName}</span>
                ) : null}
                {row.primaryModel ? (
                  <span className="truncate opacity-75">· {row.primaryModel}</span>
                ) : null}
                {row.costCny > 0 ? (
                  <span className="num opacity-75">· {fmtMoney(row.costCny, currency, fxRate)}</span>
                ) : null}
              </div>
            </button>
          }
        />

        {isKimiWritable ? (
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              disabled={kimiBusy}
              onClick={() =>
                setPendingKimi({ action: row.archived ? "unarchive" : "archive", item: row })
              }
              title={row.archived ? "取消归档" : "归档"}
              className="rounded-md px-2 py-1 text-[11px] text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground disabled:opacity-45"
            >
              {row.archived ? "恢复" : "归档"}
            </button>
            <button
              type="button"
              disabled={kimiBusy}
              onClick={() => setPendingKimi({ action: "delete", item: row })}
              title="删除会话"
              aria-label="删除会话"
              className="inline-flex h-7 w-7 items-center justify-center rounded-md text-destructive/80 transition-colors hover:bg-destructive/15 hover:text-destructive disabled:opacity-45"
            >
              <IconTrash size={13} />
            </button>
          </div>
        ) : null}
      </li>
    );
  };

  return (
    <div className="flex flex-col gap-4 pb-6">
      <section className="overflow-hidden rounded-lg border border-border/75 bg-card/85 shadow-card">
        {/* Card Header (legacy style) */}
        <div className="flex flex-col gap-2 border-b border-border/60 px-5 py-4 sm:flex-row sm:items-start sm:justify-between">
          <div>
            <h1 className="text-base font-semibold tracking-tight text-foreground">会话历史</h1>
            <p className="mt-1 text-xs text-muted-foreground">
              统一浏览本机与已配对设备的 AI 编程会话；点击任意条目进入独立对话详情与目录导览
            </p>
          </div>
          <div className="flex items-center gap-2">
            {syncingCount > 0 ? (
              <span className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-secondary/50 px-2 py-0.5 text-[11px] text-muted-foreground">
                <IconRefresh size={11} className="icon-spin text-primary" />
                <span>同步远端中…</span>
              </span>
            ) : null}
            <span className="text-xs text-muted-foreground num">共 {fmtInt(total)} 个会话</span>
            <button
              type="button"
              disabled={loading || syncingCount > 0}
              onClick={() => {
                forceRefreshRef.current = true;
                setRefreshNonce((n) => n + 1);
              }}
              className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border/80 bg-card px-3 text-xs text-foreground transition-colors hover:bg-secondary disabled:opacity-45"
            >
              <IconRefresh size={13} className={loading || syncingCount > 0 ? "icon-spin text-primary" : ""} />
              <span>刷新</span>
            </button>
          </div>
        </div>

        <div className="flex flex-col gap-3 p-4">
          {/* Ordered Filter Bar matching legacy: Device -> Tool -> Status -> Sort -> Search -> By Time / By Project */}
          <div className="flex flex-col gap-2 lg:flex-row lg:items-center lg:justify-between">
            <div className="flex flex-1 flex-wrap items-center gap-2">
              {remotePeers.length > 0 ? (
                <FilterDropdown
                  ariaLabel="设备来源"
                  allLabel="全部设备"
                  options={deviceOptions}
                  value={selectedDevices}
                  onChange={(next) => {
                    setSelectedDevices(next);
                    setExpandedGroups(new Set());
                  }}
                  triggerIcon={<IconMonitor size={12} className="text-muted-foreground" />}
                  triggerClassName="min-w-[132px] max-w-[200px]"
                />
              ) : null}

              <FilterDropdown
                ariaLabel="筛选工具"
                allLabel="全部工具"
                allRightText={allToolsTotalCount > 0 ? fmtInt(allToolsTotalCount) : undefined}
                options={toolOptions}
                value={selectedTools}
                onChange={setSelectedTools}
                triggerClassName="min-w-[164px] max-w-[220px]"
              />

              <SingleSelect
                ariaLabel="会话状态"
                value={statusFilter}
                onChange={(val) => setStatusFilter((val as ArchiveFilter) || "all")}
                options={STATUS_OPTIONS}
                className="w-[112px]"
              />

              <div className="flex items-center gap-1">
                <SingleSelect
                  ariaLabel="排序字段"
                  value={sortBy}
                  onChange={(val) => setSortBy((val as SortField) || "updatedAt")}
                  options={SORT_OPTIONS}
                  className="w-[114px]"
                />
                <button
                  type="button"
                  onClick={() => setOrder((d) => (d === "desc" ? "asc" : "desc"))}
                  title={order === "desc" ? "降序（点击切升序）" : "升序（点击切降序）"}
                  className="h-8 rounded-md border border-border/80 bg-card px-2 text-xs text-muted-foreground hover:bg-secondary hover:text-foreground"
                >
                  {order === "desc" ? "↓" : "↑"}
                </button>
              </div>

              <div className="relative min-w-[200px] flex-1 max-w-sm">
                <IconSearch
                  size={13}
                  className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground"
                />
                <input
                  type="text"
                  value={searchInput}
                  onChange={(e) => setSearchInput(e.target.value)}
                  placeholder="搜索会话标题、ID 或项目路径..."
                  className="h-8 w-full rounded-md border border-border/80 bg-background pl-8 pr-7 text-xs text-foreground outline-none placeholder:text-muted-foreground/70 focus:border-primary"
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
            </div>

            {/* By Time / By Project segmented switch */}
            <div className="inline-flex shrink-0 items-center self-start rounded-lg border border-border bg-secondary/55 p-0.5 text-xs">
              <button
                type="button"
                onClick={() => setViewMode("time")}
                className={`rounded-md px-3 py-1 transition-colors ${
                  viewMode === "time"
                    ? "bg-background font-medium text-foreground shadow-sm"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                按时间
              </button>
              <button
                type="button"
                onClick={() => setViewMode("project")}
                className={`rounded-md px-3 py-1 transition-colors ${
                  viewMode === "project"
                    ? "bg-background font-medium text-foreground shadow-sm"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                按项目
              </button>
            </div>
          </div>

          {peerWarnings.length > 0 ? (
            <div className="rounded-md border border-warning/40 bg-warning/10 px-3.5 py-2 text-xs text-warning">
              部分远程设备暂不可达（已展示其余设备会话）：{peerWarnings.join("、")}
            </div>
          ) : null}

          {kimiNotice ? (
            <div
              className={`flex items-center justify-between rounded-md border px-3.5 py-2 text-xs ${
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
            <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3.5 py-2.5 text-xs text-destructive">
              查询失败：{error}
            </div>
          ) : null}

          {/* Clean list container */}
          <div className="overflow-hidden rounded-lg border border-border/75 bg-background/40">
            {loading && items.length === 0 ? (
              <div className="space-y-2.5 p-4">
                {Array.from({ length: 8 }).map((_, i) => (
                  <div key={i} className="skeleton h-12 w-full" />
                ))}
              </div>
            ) : items.length === 0 ? (
              <div className="py-16 text-center text-xs text-muted-foreground">
                暂无匹配的会话记录
              </div>
            ) : viewMode === "project" ? (
              <ul className="divide-y divide-border/70">
                {projectGroups.map((group) => {
                  const isOpen = debouncedSearch.trim().length > 0 || expandedGroups.has(group.key);
                  const canCleanEmptyKimi =
                    !readOnly &&
                    group.sessions.every(
                      (r) =>
                        !r.peerDevice &&
                        r.tool === "kimi-code" &&
                        Boolean(r.kimiWorkspaceId) &&
                        r.archived,
                    );
                  return (
                    <li key={group.key}>
                      <div className="flex items-center justify-between gap-3 px-4 py-3 transition-colors hover:bg-secondary/40">
                        <button
                          type="button"
                          onClick={() => toggleGroup(group.key)}
                          aria-expanded={isOpen}
                          className="flex min-w-0 flex-1 items-center justify-between gap-3 text-left"
                        >
                          <div className="flex min-w-0 items-center gap-2">
                            {isOpen ? (
                              <IconChevronDown size={14} className="shrink-0 text-muted-foreground" />
                            ) : (
                              <IconChevronRight size={14} className="shrink-0 text-muted-foreground" />
                            )}
                            <IconFolder size={14} className="shrink-0 text-muted-foreground/80" />
                            <span className="truncate text-sm font-medium text-foreground">
                              {group.name}
                            </span>
                            {group.devices.map((devLabel) => (
                              <span
                                key={devLabel}
                                className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                                  devLabel === "本机"
                                    ? "bg-secondary/80 text-muted-foreground"
                                    : devLabel.startsWith("WSL")
                                      ? "bg-primary/15 text-primary"
                                      : "bg-accent text-accent-foreground"
                                }`}
                              >
                                {devLabel}
                              </span>
                            ))}
                            {group.path ? (
                              <span
                                className="hidden truncate font-mono text-xs text-muted-foreground sm:inline"
                                title={group.path}
                              >
                                {group.path}
                              </span>
                            ) : null}
                          </div>
                          <div className="flex shrink-0 items-center gap-2.5 num">
                            {group.totalTokens > 0 ? (
                              <span className="rounded bg-secondary px-1.5 py-0.5 text-[11px] text-foreground/85">
                                {fmtTokensCompact(group.totalTokens)} tok
                              </span>
                            ) : null}
                            <span className="text-xs text-muted-foreground">
                              {fmtInt(group.sessions.length)} 个会话 · {formatRelativeTime(group.latestAt)}
                            </span>
                          </div>
                        </button>
                        {canCleanEmptyKimi ? (
                          <button
                            type="button"
                            onClick={() => {
                              const wsId = group.sessions[0]?.kimiWorkspaceId;
                              if (wsId) void handleDeleteEmptyKimiWorkspace(wsId);
                            }}
                            className="shrink-0 rounded border border-border/70 px-2 py-0.5 text-[10px] text-muted-foreground hover:border-destructive/40 hover:text-destructive"
                          >
                            清理空工作区
                          </button>
                        ) : null}
                      </div>

                      {isOpen ? (
                        <ul className="divide-y divide-border/50 border-t border-border/50 bg-secondary/15">
                          {group.sessions
                            .slice(0, groupVisibleCounts[group.key] ?? 50)
                            .map((row) => renderSessionListItem(row, true))}
                          {group.sessions.length > (groupVisibleCounts[group.key] ?? 50) ? (
                            <li className="px-4 py-2.5 text-center">
                              <button
                                type="button"
                                onClick={() =>
                                  setGroupVisibleCounts((prev) => ({
                                    ...prev,
                                    [group.key]: (prev[group.key] ?? 50) + 100,
                                  }))
                                }
                                className="inline-flex h-7 items-center gap-1 rounded-md border border-border/80 bg-card px-3 text-xs text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
                              >
                                展开更多（还有{" "}
                                {fmtInt(
                                  group.sessions.length - (groupVisibleCounts[group.key] ?? 50),
                                )}{" "}
                                个会话）
                              </button>
                            </li>
                          ) : null}
                        </ul>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            ) : (
              <ul className="divide-y divide-border/70">
                {items.map((row) => renderSessionListItem(row, false))}
              </ul>
            )}
          </div>

          {/* Pagination Footer */}
          {viewMode === "project" ? (
            <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-xs text-muted-foreground num">
              <span>
                共 {fmtInt(projectGroups.length)} 个工作区 · 已聚合 {fmtInt(items.length)}
                {total > items.length ? ` / ${fmtInt(total)}` : ""} 个会话
              </span>
              {total > items.length ? (
                <span>单设备最多聚合最近 2,000 条会话，可通过搜索或切换设备精准查看</span>
              ) : null}
            </div>
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-xs">
              <div className="flex items-center gap-2 text-muted-foreground num">
                <span>
                  {total > 0
                    ? `第 ${fmtInt(startIdx)}–${fmtInt(endIdx)} 条，共 ${fmtInt(total)} 条`
                    : "共 0 条"}
                </span>
                <SingleSelect
                  ariaLabel="每页条数"
                  value={String(limit)}
                  onChange={(val) => setLimit(Number(val) || 100)}
                  options={PAGE_SIZES}
                  className="w-[100px]"
                />
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={pageIndex === 0 || loading}
                  onClick={() => setPageIndex((p) => Math.max(0, p - 1))}
                  className="inline-flex h-7 items-center gap-1 rounded-md border border-border/80 bg-card px-2.5 text-foreground hover:bg-secondary disabled:opacity-40"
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
                  className="inline-flex h-7 items-center gap-1 rounded-md border border-border/80 bg-card px-2.5 text-foreground hover:bg-secondary disabled:opacity-40"
                >
                  <span>下一页</span>
                  <IconChevronRight size={13} />
                </button>
              </div>
            </div>
          )}
        </div>
      </section>

      {confirmModal}
    </div>
  );
}
