import { SegmentedTabs } from "../components/SegmentedControl";
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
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
  registerHiddenCachePruner,
  unarchiveKimiSession,
} from "../lib/api";
import {
  fmtFullTime,
  fmtInt,
  fmtMoney,
  fmtShortTime,
  fmtTokensCompact,
  isUnpriced,
  unpricedNote,
} from "../lib/format";
import { FilterDropdown, SingleSelect, type FilterOption } from "../components/FilterDropdown";
import { HoverCard } from "../components/HoverCard";
import { Modal } from "../components/Modal";
import { ProviderMark } from "../components/ProviderMark";
import type { SessionDetailTarget } from "../components/SessionDetailView";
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

const SessionDetailView = lazy(() =>
  import("../components/SessionDetailView").then((m) => ({ default: m.SessionDetailView })),
);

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
type KimiPendingAction =
  | { action: "archive" | "unarchive" | "delete"; item: SessionListItem }
  | { action: "cleanup"; workspaceId: string };

const kimiActions = {
  cleanup: {
    title: "确认清理空 Kimi 工作区？",
    description: "将删除本地空工作区目录并清理索引。若工作区非空，将停止清理。",
    confirm: "确认清理",
  },
  delete: {
    title: "确认永久删除 Kimi 会话？",
    description: "此操作会直接删除本地 Kimi 会话目录并清理索引，删除后无法撤销。",
    confirm: "确认永久删除",
  },
  archive: {
    title: "确认归档 Kimi 会话？",
    description: "会将该会话移动到 Kimi 归档目录（.kcd-archive），可随时取消归档恢复。",
    confirm: "确认归档",
  },
  unarchive: {
    title: "确认取消归档 Kimi 会话？",
    description: "会将该会话从归档目录恢复到活跃会话目录。",
    confirm: "确认恢复",
  },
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
function sessionOriginLabel(origin?: string | null, threadSource?: string | null): string | null {
  const src = (threadSource ?? "").toLowerCase();
  if (src.includes("guardian")) return "复核子线程";
  const org = (origin ?? "").toLowerCase();
  if (org === "subagent") return "子代理";
  if (org === "fork") return "分支会话";
  if (org === "routine") return "定时任务";
  return null;
}

interface ThreadedSessionEntry {
  row: SessionListItem;
  children: SessionListItem[];
}

function buildThreadedSessionEntries(list: SessionListItem[]): ThreadedSessionEntry[] {
  const keyOf = (item: SessionListItem) => `${item.peerDevice ?? "local"}:${item.sessionId}`;
  const present = new Set(list.map(keyOf));
  const childrenByParent = new Map<string, SessionListItem[]>();
  const roots: SessionListItem[] = [];

  for (const row of list) {
    const parentKey = row.parentSessionId
      ? `${row.peerDevice ?? "local"}:${row.parentSessionId}`
      : null;
    if (parentKey && parentKey !== keyOf(row) && present.has(parentKey)) {
      const bucket = childrenByParent.get(parentKey);
      if (bucket) bucket.push(row);
      else childrenByParent.set(parentKey, [row]);
    } else {
      roots.push(row);
    }
  }

  const visited = new Set<string>();
  const collectDescendants = (parentKey: string): SessionListItem[] => {
    const out: SessionListItem[] = [];
    const stack = [...(childrenByParent.get(parentKey) ?? [])];
    while (stack.length > 0) {
      const child = stack.shift();
      if (!child) continue;
      const childKey = keyOf(child);
      if (visited.has(childKey)) continue;
      visited.add(childKey);
      out.push(child);
      const grandChildren = childrenByParent.get(childKey);
      if (grandChildren?.length) {
        stack.unshift(...grandChildren);
      }
    }
    return out;
  };

  const entries: ThreadedSessionEntry[] = [];
  for (const row of roots) {
    const rootKey = keyOf(row);
    if (visited.has(rootKey)) continue;
    visited.add(rootKey);
    entries.push({ row, children: collectDescendants(rootKey) });
  }
  // Surface any cycle-only components instead of silently dropping them.
  for (const row of list) {
    const k = keyOf(row);
    if (visited.has(k)) continue;
    visited.add(k);
    entries.push({ row, children: collectDescendants(k) });
  }
  return entries;
}

const sessionsPageStore: {
  remotePeers: string[];
  lastSig: string | null;
  data: SessionListResponse | null;
} = {
  remotePeers: [],
  lastSig: null,
  data: null,
};
let sessionsPageMounted = 0;

registerHiddenCachePruner(() => sessionsPageMounted > 0, () => {
  sessionsPageStore.remotePeers = [];
  sessionsPageStore.lastSig = null;
  sessionsPageStore.data = null;
});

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
  const targets = useMemo(
    () => selectedDevices.length ? selectedDevices : ["local", ...remotePeers.map((dev) => `peer:${dev}`)],
    [selectedDevices, remotePeers],
  );
  const filterSig = JSON.stringify([targets, selectedTools, statusFilter, debouncedSearch, sortBy, order, limit, viewMode]);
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
  const [expandedParents, setExpandedParents] = useState<Set<string>>(() => new Set());
  const [groupVisibleCounts, setGroupVisibleCounts] = useState<Record<string, number>>({});

  const cacheKey = `${filterSig}:${pageIndex}`;
  const [result, setResult] = useState(() => ({
    key: sessionsPageStore.lastSig, data: sessionsPageStore.data,
  }));
  // Keep previous snapshot visible across filter transitions and SSE refreshes to prevent list flicker.
  const data = result.data;
  const [loading, setLoading] = useState(() => !data);
  const [syncingCount, setSyncingCount] = useState(0);
  const [error, setError] = useState<string | null>(null);

  const [pendingKimi, setPendingKimi] = useState<KimiPendingAction | null>(null);
  const [kimiBusy, setKimiBusy] = useState(false);
  const [kimiNotice, setKimiNotice] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  useEffect(() => {
    sessionsPageMounted += 1;
    return () => {
      sessionsPageMounted = Math.max(0, sessionsPageMounted - 1);
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    fetchJson<{ peers?: { device: string; enabled?: boolean; visible?: boolean }[] }>("/api/remote-node", {
      signal: controller.signal,
    })
      .then((res) => {
        if (!controller.signal.aborted) {
          const next = (res.peers ?? [])
            .filter((p) => p.enabled !== false && p.visible !== false)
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

  const requestKimiAction = (action: KimiPendingAction) => {
    setKimiNotice(null);
    setPendingKimi(action);
  };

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
    const hasWarmSnapshot = Boolean(sessionsPageStore.data);
    setLoading(!hasWarmSnapshot);
    const setData = (data: SessionListResponse | null) => {
      sessionsPageStore.lastSig = cacheKey;
      sessionsPageStore.data = data;
      setResult({ key: cacheKey, data });
    };
    setError(null);
    setPeerWarnings([]);
    const archived =
      statusFilter === "active" ? false : statusFilter === "archived" ? true : undefined;
    const toolParam = selectedTools.length > 0 ? selectedTools.join(",") : undefined;
    const fetchTarget = async (
      target: string,
      count: number,
      offset = 0,
    ): Promise<SessionListResponse> => {
      const peerDevice = target.startsWith("peer:") ? target.slice(5) : undefined;
      const fetchPage = (start: number, size: number, tool?: string) =>
        fetchSessions({
          tool, archived, q: debouncedSearch || undefined, sortBy, order,
          limit: Math.min(2000, size), offset: start, peerDevice,
          refresh: forceRefresh && peerDevice && start === offset ? true : undefined,
        }, controller.signal);

      let page: SessionListResponse;
      let legacy = false;
      try {
        page = await fetchPage(offset, count, toolParam);
      } catch (err) {
        if (!peerDevice || selectedTools.length < 2 || controller.signal.aborted) throw err;
        // Older peers reject multiple tools. Count matches across all pages, retaining only the requested slice.
        legacy = true;
        page = await fetchPage(0, 200);
      }
      const items: SessionListItem[] = [];
      let cursor = legacy ? 0 : offset;
      let matches = 0;
      while (true) {
        controller.signal.throwIfAborted();
        for (const item of page.items) {
          if (legacy && (!selectedTools.includes(item.tool) || matches++ < offset)) continue;
          if (items.length < count) {
            items.push(peerDevice ? { ...item, peerDevice, deviceLabel: peerDevice, isLocal: false } : item);
          }
        }
        cursor += page.items.length;
        if (cursor >= page.total || (!legacy && items.length >= count)) break;
        if (!page.items.length) throw new Error("设备返回的会话分页不完整");
        page = legacy
          ? await fetchPage(cursor, 200)
          : await fetchPage(cursor, count - items.length, toolParam);
      }
      return { ...page, items, total: legacy ? matches : page.total, offset, limit: count };
    };

    const runProgressiveMerge = (maxPerDevice: number, sliceWindow: { start: number; size: number } | null) => {
      const settledMap = new Map<string, SessionListResponse>();
      const failedSet = new Set<string>();
      let remaining = targets.length;
      let graceElapsed = false;
      setSyncingCount(targets.length > 1 ? targets.length : 0);

      const flush = (isFinal: boolean) => {
        if (controller.signal.aborted) return;
        const mergedItems: SessionListItem[] = [];
        const mergedToolCounts: Record<string, number> = {};
        let mergedTotal = 0;

        for (const t of targets) {
          const res = settledMap.get(t);
          if (!res) continue;
          for (const item of res.items) mergedItems.push(item);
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

      // Buffer intermediate single-device results during warm/SSE refreshes so remote workspaces
      // never blink out and jump back in. If a peer stalls beyond 1.8s, fall back to flushing.
      const graceTimer =
        hasWarmSnapshot && targets.length > 1
          ? window.setTimeout(() => {
              graceElapsed = true;
              if (settledMap.size > 0 && remaining > 0) {
                flush(false);
              }
            }, 1800)
          : null;
      const clearGrace = () => {
        if (graceTimer != null) window.clearTimeout(graceTimer);
      };
      controller.signal.addEventListener("abort", clearGrace, { once: true });

      const onTargetSettled = () => {
        const isFinal = remaining === 0;
        if (isFinal) {
          clearGrace();
          flush(true);
        } else if (!hasWarmSnapshot || graceElapsed) {
          flush(false);
        } else {
          setSyncingCount(remaining);
        }
      };

      for (const target of targets) {
        fetchTarget(target, maxPerDevice)
          .then((res) => {
            if (controller.signal.aborted) return;
            settledMap.set(target, res);
            remaining -= 1;
            onTargetSettled();
          })
          .catch(() => {
            if (controller.signal.aborted) return;
            failedSet.add(target.startsWith("peer:") ? target.slice(5) : "本机");
            remaining -= 1;
            onTargetSettled();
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
      const mergeFetchLimit = (pageIndex + 1) * limit;
      runProgressiveMerge(mergeFetchLimit, { start: pageIndex * limit, size: limit });
    }

    return () => controller.abort();
  }, [cacheKey, targets, selectedTools, statusFilter, debouncedSearch, viewMode, sortBy, order,
    limit, pageIndex, revision, refreshNonce]);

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
      const ts =
        sortBy === "createdAt"
          ? (row.createdAt ?? row.updatedAt ?? 0)
          : (row.updatedAt ?? row.createdAt ?? 0);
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
    if (!pendingKimi || kimiBusy || readOnly) return;
    setKimiBusy(true);
    setKimiNotice(null);
    try {
      if (pendingKimi.action === "cleanup") {
        const { workspaceId } = pendingKimi;
        await deleteKimiWorkspace({ workspaceId, force: false, confirm: true });
        setKimiNotice({ kind: "ok", text: `已清理空 Kimi 工作区「${workspaceId}」` });
      } else {
        const { action, item } = pendingKimi;
        const params = { sessionId: item.sessionId, workspaceId: item.kimiWorkspaceId, confirm: true } as const;
        if (action === "archive") {
          await archiveKimiSession(params);
        } else if (action === "unarchive") {
          await unarchiveKimiSession(params);
        } else {
          await deleteKimiSession({ ...params, status: item.archived ? "archived" : "active" });
          if (activeDetail?.sessionId === item.sessionId) onCloseDetail();
        }
        const verb = action === "delete" ? "永久删除" : action === "archive" ? "归档" : "恢复";
        setKimiNotice({ kind: "ok", text: `已${verb} Kimi 会话「${item.title || item.sessionId}」` });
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

  const enrichedDetail: SessionDetailTarget | null = useMemo(() => {
    if (!activeDetail) return null;
    const matched = items.find(
      (r) =>
        r.peerDevice === activeDetail.peerDevice &&
        r.tool === activeDetail.tool &&
        r.sessionId === activeDetail.sessionId &&
        (!activeDetail.sessionScope || r.sessionScope === activeDetail.sessionScope),
    );
    return matched ? { ...activeDetail, item: matched } : activeDetail;
  }, [activeDetail, items]);

  const confirmModal = pendingKimi ? (
    <Modal
      labelledBy="kimi-confirm-title"
      describedBy="kimi-confirm-description"
      onClose={() => setPendingKimi(null)}
      closeDisabled={kimiBusy}
      widthClassName="max-w-md"
      panelClassName="p-5 text-xs"
    >
      <h2 id="kimi-confirm-title" className="text-sm font-semibold text-foreground">
        {kimiActions[pendingKimi.action].title}
      </h2>
      <p id="kimi-confirm-description" className="mt-2 leading-relaxed text-muted-foreground">
        {kimiActions[pendingKimi.action].description}
      </p>
      <div className="mt-3 divide-y divide-border/60 border-y border-border/60 text-[11px] text-muted-foreground">
        {pendingKimi.action === "cleanup" ? (
          <div className="break-all py-2 font-mono">工作区：{pendingKimi.workspaceId}</div>
        ) : (
          <>
            <div className="break-words py-2 font-medium text-foreground">
              {pendingKimi.item.title || "未命名会话"}
            </div>
            <div className="break-all py-2 font-mono">Session: {pendingKimi.item.sessionId}</div>
          </>
        )}
      </div>
      {kimiNotice?.kind === "error" ? (
        <p role="alert" className="mt-3 text-destructive">{kimiNotice.text}</p>
      ) : null}
      <div className="mt-4 flex items-center justify-end gap-2">
        <button
          type="button"
          disabled={kimiBusy}
          onClick={() => setPendingKimi(null)}
          className="h-8 rounded-md border border-border/80 px-3 text-foreground hover:bg-secondary disabled:opacity-50"
        >
          取消
        </button>
        <button
          type="button"
          disabled={kimiBusy || readOnly}
          onClick={() => void confirmKimiAction()}
          className={`h-8 rounded-md px-3 font-medium transition-opacity hover:opacity-90 disabled:opacity-50 ${
            pendingKimi.action === "delete" || pendingKimi.action === "cleanup"
              ? "bg-destructive text-destructive-foreground"
              : "bg-primary text-primary-foreground"
          }`}
        >
          {kimiBusy ? "执行中…" : kimiActions[pendingKimi.action].confirm}
        </button>
      </div>
    </Modal>
  ) : null;

  const notice = !pendingKimi && kimiNotice ? (
    <div
      role={kimiNotice.kind === "error" ? "alert" : "status"}
      className={`flex items-center justify-between gap-2 border-b border-border/60 py-2 text-xs ${
        kimiNotice.kind === "error" ? "text-destructive" : "text-foreground"
      }`}
    >
      <span>{kimiNotice.text}</span>
      <button
        type="button"
        aria-label="关闭操作提示"
        onClick={() => setKimiNotice(null)}
        className="text-muted-foreground hover:text-foreground"
      >
        <IconClose size={12} />
      </button>
    </div>
  ) : null;

  if (enrichedDetail) {
    return (
      <>
        {notice}
        <Suspense fallback={<div role="status" className="p-4 text-xs text-muted-foreground">加载中…</div>}>
          <SessionDetailView
            key={JSON.stringify([enrichedDetail.peerDevice, enrichedDetail.tool, enrichedDetail.sessionId, enrichedDetail.sessionScope])}
            target={enrichedDetail}
            currency={currency}
            fxRate={fxRate}
            readOnly={readOnly || Boolean(enrichedDetail.peerDevice)}
            onBack={onCloseDetail}
            onInspectRequests={onInspectRequests}
            onKimiAction={(action, item) => requestKimiAction({ action, item })}
          />
        </Suspense>
        {confirmModal}
      </>
    );
  }

  const toggleParent = (key: string) => {
    setExpandedParents((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const renderSessionListItem = (
    row: SessionListItem,
    indented = false,
    opts?: { childSessions?: SessionListItem[]; isSubthread?: boolean },
  ) => {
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
          {row.parentSessionId ? (
            <>
              <dt className="text-muted-foreground">父会话 ID</dt>
              <dd className="break-all font-mono text-[10px] text-foreground">
                {row.parentSessionId}
              </dd>
            </>
          ) : null}
          {row.hostLinked || row.hostOnly || row.takeoverLinked ? (
            <>
              <dt className="text-muted-foreground">会话关联</dt>
              <dd className="text-foreground">
                {row.hostOnly
                  ? "桌面宿主会话（暂无可关联用量）"
                  : row.takeoverLinked
                    ? "已关联桌面宿主 · 含跨工具接管"
                    : "已关联桌面宿主元数据与正文"}
              </dd>
            </>
          ) : null}
          {row.hostSessionId && row.hostSessionId !== row.sessionId ? (
            <>
              <dt className="text-muted-foreground">宿主线程 ID</dt>
              <dd className="break-all font-mono text-[10px] text-foreground">
                {row.hostSessionId}
              </dd>
            </>
          ) : null}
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
            {row.hostOnly
              ? "暂无可关联用量"
              : isUnpriced(row)
                ? `${fmtInt(row.requests)} 次请求 · 未定价`
                : `${fmtInt(row.requests)} 次请求 · ${fmtMoney(row.costCny, currency, fxRate)}${(row.unpricedRequests ?? 0) > 0 ? `（${unpricedNote(row.unpricedRequests ?? 0)}）` : ""}`}
          </dd>
          {!row.hostOnly ? (
            <>
              <dt className="text-muted-foreground">Token 明细</dt>
              <dd className="num text-foreground">
                总计 {fmtTokensCompact(row.totalTokens)}（输入 {fmtTokensCompact(row.inputOther)} · 缓存读{" "}
                {fmtTokensCompact(row.inputCacheRead)} · 输出 {fmtTokensCompact(row.output)} · 命中率{" "}
                {cachePct}）
              </dd>
            </>
          ) : null}
        </dl>
      </div>
    );

    const rowKey = `${row.peerDevice ?? "local"}:${row.tool}:${row.sessionScope ?? ""}:${row.sessionId}`;
    const childSessions = opts?.childSessions ?? [];
    const isSubthread = opts?.isSubthread ?? false;
    const parentExpanded =
      childSessions.length > 0 &&
      (statusFilter === "archived" ||
        debouncedSearch.trim().length > 0 ||
        expandedParents.has(rowKey));
    const originBadge = sessionOriginLabel(row.sessionOrigin, row.threadSource);

    return (
      <li key={rowKey} className="list-none">
        <div
          className={`flex flex-wrap items-center gap-x-3 gap-y-1.5 py-3 transition-colors hover:bg-secondary/45 ${
            isSubthread
              ? indented
                ? "pl-16 pr-4"
                : "pl-10 pr-4"
              : indented
                ? "pl-10 pr-4"
                : "px-4"
          }`}
        >
          <HoverCard
            className="min-w-0 flex-[1_1_32rem]"
            widthClassName="w-[380px] max-w-[92vw]"
            content={hoverDetail}
            trigger={
              <button
                type="button"
                onClick={() => openFullDetail(row)}
                className="flex w-full min-w-0 flex-col gap-1 text-left"
              >
                <div className="flex w-full flex-wrap items-center justify-between gap-x-3 gap-y-1">
                  <span className="inline-flex min-w-0 flex-[1_1_22rem] items-center gap-2">
                    <ProviderMark tool={row.tool} label={row.toolLabel} size={15} />
                    <span className="truncate text-sm font-medium text-foreground">
                      {row.title || row.sessionId}
                    </span>
                  </span>
                  <span className="num flex max-w-full flex-wrap items-center gap-x-2 gap-y-1 pl-[23px] sm:pl-0">
                    {originBadge ? (
                      <span className="shrink-0 rounded bg-secondary px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                        {originBadge}
                      </span>
                    ) : null}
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
                    {row.hostOnly ? (
                      <span className="rounded bg-secondary/60 px-1.5 py-0.5 text-[10px] text-muted-foreground">
                        暂无可关联用量
                      </span>
                    ) : row.totalTokens > 0 ? (
                      <span className="rounded bg-secondary/80 px-1.5 py-0.5 text-[11px] text-foreground/85">
                        {fmtTokensCompact(row.totalTokens)} Token
                      </span>
                    ) : null}
                    <span className="text-[11px] text-muted-foreground">
                      {stamp ? fmtShortTime(stamp) : "—"}
                    </span>
                  </span>
                </div>

                <div className="flex w-full flex-wrap items-center gap-x-2.5 gap-y-0.5 pl-[23px] text-[11px] text-muted-foreground">
                  <span>{row.toolLabel}</span>
                  {!indented && row.workspaceName ? (
                    <span className="truncate font-mono opacity-85">{row.workspaceName}</span>
                  ) : null}
                  {row.primaryModel ? (
                    <span className="truncate opacity-75">· {row.primaryModel}</span>
                  ) : null}
                  {isUnpriced(row) ? (
                    <span className="num opacity-75">· 未定价</span>
                  ) : row.costCny > 0 ? (
                    <span
                      className="num opacity-75"
                      title={(row.unpricedRequests ?? 0) > 0 ? unpricedNote(row.unpricedRequests ?? 0) : undefined}
                    >
                      · {fmtMoney(row.costCny, currency, fxRate)}
                    </span>
                  ) : null}
                </div>
              </button>
            }
          />

          {childSessions.length > 0 ? (
            <button
              type="button"
              aria-expanded={parentExpanded}
              onClick={() => toggleParent(rowKey)}
              className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md px-2 text-[11px] text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
            >
              {parentExpanded ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
              <span className="num">{fmtInt(childSessions.length)} 个子线程</span>
            </button>
          ) : null}

          {isKimiWritable ? (
            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                disabled={kimiBusy}
                onClick={() =>
                  requestKimiAction({ action: row.archived ? "unarchive" : "archive", item: row })
                }
                title={row.archived ? "取消归档" : "归档"}
                className="rounded-md px-2 py-1 text-[11px] text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground disabled:opacity-45"
              >
                {row.archived ? "恢复" : "归档"}
              </button>
              <button
                type="button"
                disabled={kimiBusy}
                onClick={() => requestKimiAction({ action: "delete", item: row })}
                title="删除会话"
                aria-label="删除会话"
                className="inline-flex h-7 w-7 items-center justify-center rounded-md text-destructive/80 transition-colors hover:bg-destructive/15 hover:text-destructive disabled:opacity-45"
              >
                <IconTrash size={13} />
              </button>
            </div>
          ) : null}
        </div>
        {parentExpanded ? (
          <ul className="divide-y divide-border/40 border-t border-border/40">
            {childSessions.map((child) =>
              renderSessionListItem(child, indented, { isSubthread: true }),
            )}
          </ul>
        ) : null}
      </li>
    );
  };

  return (
    <div className="flex flex-col gap-4 pb-6">
      <section className="tp-well overflow-hidden">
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
                  aria-label={order === "desc" ? "切换为升序" : "切换为降序"}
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
                  aria-label="搜索会话标题、ID 或项目路径"
                  placeholder="搜索会话标题、ID 或项目路径…"
                  className="h-8 w-full rounded-md border border-border/80 bg-transparent pl-8 pr-7 text-xs text-foreground placeholder:text-muted-foreground/70 focus-visible:ring-2 focus-visible:ring-primary/40"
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

            <SegmentedTabs<ViewMode>
              ariaLabel="会话分组"
              value={viewMode}
              onChange={setViewMode}
              options={[{ value: "time", label: "按时间" }, { value: "project", label: "按项目" }]}
            />
          </div>

          {peerWarnings.length > 0 ? (
            <div className="border-b border-border/60 py-2 text-xs text-warning">
              部分远程设备暂不可达（已展示其余设备会话）：{peerWarnings.join("、")}
            </div>
          ) : null}

          {notice}

          {error ? (
            <div role="alert" className="border-b border-border/60 py-2.5 text-xs text-destructive">
              查询失败：{error}
            </div>
          ) : null}

          {/* Clean list container */}
          <div className="min-w-0 border-t border-border/60">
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
              <ul className="divide-y divide-border/60">
                {projectGroups.map((group) => {
                  const isOpen =
                    statusFilter === "archived" ||
                    debouncedSearch.trim().length > 0 ||
                    expandedGroups.has(group.key);
                  const canCleanEmptyKimi =
                    !readOnly &&
                    group.sessions.every(
                      (r) =>
                        !r.peerDevice &&
                        r.tool === "kimi-code" &&
                        r.isLocal !== false &&
                        Boolean(r.kimiWorkspaceId) &&
                        r.kimiWorkspaceId === group.sessions[0].kimiWorkspaceId &&
                        r.archived,
                    );
                  return (
                    <li key={group.key}>
                      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 transition-colors hover:bg-secondary/40">
                        <button
                          type="button"
                          onClick={() => toggleGroup(group.key)}
                          aria-expanded={isOpen}
                          className="flex min-w-0 flex-[1_1_32rem] flex-wrap items-center justify-between gap-2 text-left"
                        >
                          <div className="flex min-w-0 flex-[1_1_22rem] flex-wrap items-center gap-2">
                            {isOpen ? (
                              <IconChevronDown size={14} className="shrink-0 text-muted-foreground" />
                            ) : (
                              <IconChevronRight size={14} className="shrink-0 text-muted-foreground" />
                            )}
                            <IconFolder size={14} className="shrink-0 text-muted-foreground/80" />
                            <span className="min-w-0 flex-[1_1_10rem] truncate text-sm font-medium text-foreground">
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
                          <div className="num flex flex-wrap items-center gap-2.5">
                            {group.totalTokens > 0 ? (
                              <span className="rounded bg-secondary px-1.5 py-0.5 text-[11px] text-foreground/85">
                                {fmtTokensCompact(group.totalTokens)} Token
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
                            disabled={kimiBusy}
                            onClick={() => {
                              const workspaceId = group.sessions[0].kimiWorkspaceId;
                              if (workspaceId) requestKimiAction({ action: "cleanup", workspaceId });
                            }}
                            className="shrink-0 rounded border border-border/70 px-2 py-0.5 text-[10px] text-muted-foreground hover:border-destructive/40 hover:text-destructive"
                          >
                            清理空工作区
                          </button>
                        ) : null}
                      </div>

                      {isOpen ? (() => {
                        const threaded = buildThreadedSessionEntries(group.sessions);
                        const visibleLimit = groupVisibleCounts[group.key] ?? 50;
                        return (
                          <ul className="divide-y divide-border/50 border-t border-border/50 pl-3">
                            {threaded.slice(0, visibleLimit).map((entry) =>
                              renderSessionListItem(entry.row, true, {
                                childSessions: entry.children,
                              }),
                            )}
                            {threaded.length > visibleLimit ? (
                              <li className="px-4 py-2.5 text-center">
                                <button
                                  type="button"
                                  onClick={() =>
                                    setGroupVisibleCounts((prev) => ({
                                      ...prev,
                                      [group.key]: (prev[group.key] ?? 50) + 100,
                                    }))
                                  }
                                  className="num inline-flex h-7 items-center gap-1 rounded-md border border-border/80 bg-card px-3 text-xs text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
                                >
                                  展开更多（还有 {fmtInt(threaded.length - visibleLimit)} 个会话）
                                </button>
                              </li>
                            ) : null}
                          </ul>
                        );
                      })() : null}
                    </li>
                  );
                })}
              </ul>
            ) : (
              <ul className="divide-y divide-border/60">
                {buildThreadedSessionEntries(items).map((entry) =>
                  renderSessionListItem(entry.row, false, { childSessions: entry.children }),
                )}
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
