import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  Currency,
  SessionListItem,
  SessionListResponse,
  SessionPreviewResponse,
  UsageFilterParams,
  UsageMeta,
} from "../types";
import {
  archiveKimiSession,
  deleteKimiSession,
  deleteKimiWorkspace,
  fetchJson,
  fetchSessionPreview,
  fetchSessions,
  registerHiddenCachePruner,
  unarchiveKimiSession,
} from "../lib/api";
import {
  fmtFullTime,
  fmtInt,
  fmtMoney,
  fmtPct,
  fmtShortTime,
  fmtTokensCompact,
  isUnpriced,
  unpricedNote,
} from "../lib/format";
import {
  buildThreadedSessionEntries,
  childGroupLabel,
  groupOrphanThreadedEntries,
  isSubSessionRow,
  originTagClass,
  sessionOriginMeta,
  shortSessionId,
  type SessionDisplayEntry,
  type ThreadedSessionEntry,
} from "../lib/sessionsTree";
import {
  SubsessionCache,
  fetchChildSessionsBatch,
  mergeUniqueSessions,
  type SubsessionBucket,
} from "../lib/subsessionLoader";
import { AnimatedCollapse } from "../components/AnimatedCollapse";
import { Button } from "../components/Button";
import { EmptyState } from "../components/EmptyState";
import { FilterDropdown, SingleSelect, type FilterOption } from "../components/FilterDropdown";
import { Input } from "../components/Input";
import { MiddleTruncate } from "../components/MiddleTruncate";
import { Modal } from "../components/Modal";
import { ProviderMark } from "../components/ProviderMark";
import { SegmentedTabs } from "../components/SegmentedControl";
import type { SessionDetailTarget } from "../components/SessionDetailView";
import { toast } from "../components/Toast";
import {
  IconCheck,
  IconChevronLeft,
  IconChevronRight,
  IconClose,
  IconCopy,
  IconFolder,
  IconGitBranch,
  IconMonitor,
  IconRefresh,
  IconSearch,
  IconSessions,
  IconSwarm,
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
type HierarchyFilter = "all" | "with-subs" | "sub-only";
type ViewMode = "time" | "project";
type SortField = "updatedAt" | "createdAt" | "tokens";
type SortOrder = "desc" | "asc";
type KimiPendingAction =
  | { action: "archive" | "unarchive" | "delete"; item: SessionListItem }
  | { action: "cleanup"; workspaceId: string };

function cleanPreviewExcerpt(raw: string): string {
  const withoutWrappers = raw
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, " ")
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, " ")
    .replace(/<\/?USER_REQUEST>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ");
  return withoutWrappers
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/```[\s\S]*?```/g, " [代码片段] ")
    .replace(/^\s*#{1,6}\s+/gm, "")
    .replace(/^\s*---+\s*$/gm, " ")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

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
  { value: "all", label: "全部" },
  { value: "active", label: "活跃" },
  { value: "archived", label: "已归档" },
];

const HIERARCHY_OPTIONS: { value: HierarchyFilter; label: string }[] = [
  { value: "all", label: "全部层级" },
  { value: "with-subs", label: "含子会话" },
  { value: "sub-only", label: "仅子代理" },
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

const INITIAL_PROJECT_ROWS = 12;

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

function sessionRowKey(row: Pick<SessionListItem, "peerDevice" | "tool" | "sessionScope" | "sessionId">): string {
  return `${row.peerDevice ?? "local"}:${row.tool}:${row.sessionScope ?? ""}:${row.sessionId}`;
}

// Module-level session caches so route switches & preview clicks render immediately.
const sessionsPageStore: {
  remotePeers: string[];
  lastSig: string | null;
  data: SessionListResponse | null;
  previewCache: Map<string, SessionPreviewResponse>;
  childrenCache: SubsessionCache;
} = {
  remotePeers: [],
  lastSig: null,
  data: null,
  previewCache: new Map(),
  childrenCache: new SubsessionCache(),
};
let sessionsPageMounted = 0;

registerHiddenCachePruner(() => sessionsPageMounted > 0, () => {
  sessionsPageStore.remotePeers = [];
  sessionsPageStore.lastSig = null;
  sessionsPageStore.data = null;
  sessionsPageStore.previewCache.clear();
  sessionsPageStore.childrenCache.clear();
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
  const [hierarchyFilter, setHierarchyFilter] = useState<HierarchyFilter>("all");
  const [viewMode, setViewMode] = useState<ViewMode>("project");
  const [sortBy, setSortBy] = useState<SortField>("updatedAt");
  const [order, setOrder] = useState<SortOrder>("desc");
  const [searchInput, setSearchInput] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [limit, setLimit] = useState(100);

  const targets = useMemo(
    () => (selectedDevices.length ? selectedDevices : ["local", ...remotePeers.map((dev) => `peer:${dev}`)]),
    [selectedDevices, remotePeers],
  );
  const filterSig = JSON.stringify([
    targets,
    selectedTools,
    statusFilter,
    hierarchyFilter,
    debouncedSearch,
    sortBy,
    order,
    limit,
    viewMode,
  ]);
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
  const childCacheVersion = `${revision}:${refreshNonce}`;
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(() => new Set());
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(() => new Set());
  const [toggledParents, setToggledParents] = useState<Record<string, boolean>>({});
  const [groupVisibleCounts, setGroupVisibleCounts] = useState<Record<string, number>>({});
  const [fetchedChildrenMap, setFetchedChildrenMap] = useState<Record<string, SubsessionBucket>>({});
  const [loadingChildrenMap, setLoadingChildrenMap] = useState<Record<string, boolean>>({});
  const [childrenErrorMap, setChildrenErrorMap] = useState<Record<string, string>>({});
  const inFlightChildrenRef = useRef<Map<string, AbortController>>(new Map());

  const [selectedRowKey, setSelectedRowKey] = useState<string | null>(null);
  const [previewData, setPreviewData] = useState<SessionPreviewResponse | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewRetrySeq, setPreviewRetrySeq] = useState(0);
  const [copiedKey, setCopiedKey] = useState<"resume" | "id" | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const previewRef = useRef<HTMLElement | null>(null);

  const cacheKey = `${filterSig}:${pageIndex}`;
  const [result, setResult] = useState(() => ({
    key: sessionsPageStore.lastSig,
    data: sessionsPageStore.data,
  }));
  const data = result.data;
  const [loading, setLoading] = useState(() => !data);
  const [syncingCount, setSyncingCount] = useState(0);
  const [error, setError] = useState<string | null>(null);

  const [pendingKimi, setPendingKimi] = useState<KimiPendingAction | null>(null);
  const [kimiBusy, setKimiBusy] = useState(false);
  const [kimiNotice, setKimiNotice] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  useEffect(() => {
    sessionsPageMounted += 1;
    const inflight = inFlightChildrenRef.current;
    return () => {
      sessionsPageMounted = Math.max(0, sessionsPageMounted - 1);
      if (copyTimerRef.current != null) window.clearTimeout(copyTimerRef.current);
      for (const ctrl of inflight.values()) ctrl.abort();
      inflight.clear();
    };
  }, []);

  // Invalidate both module-level and component-level sub-session caches when live revision advances.
  useEffect(() => {
    if (!sessionsPageStore.childrenCache.syncVersion(childCacheVersion)) return;
    for (const ctrl of inFlightChildrenRef.current.values()) ctrl.abort();
    inFlightChildrenRef.current.clear();
    sessionsPageStore.previewCache.clear();
    setFetchedChildrenMap({});
    setLoadingChildrenMap({});
    setChildrenErrorMap({});
  }, [childCacheVersion]);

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

  const deviceOptions = useMemo<FilterOption[]>(
    () => [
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
    ],
    [remotePeers],
  );

  useEffect(() => {
    const controller = new AbortController();
    const forceRefresh = forceRefreshRef.current;
    forceRefreshRef.current = false;
    const hasWarmSnapshot = Boolean(sessionsPageStore.data);
    setLoading(!hasWarmSnapshot);
    const setData = (next: SessionListResponse | null) => {
      sessionsPageStore.lastSig = cacheKey;
      sessionsPageStore.data = next;
      setResult({ key: cacheKey, data: next });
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
      const hierarchyParam = hierarchyFilter !== "all" ? hierarchyFilter : undefined;
      const fetchPage = (
        start: number,
        size: number,
        tool?: string,
        hierarchy?: "with-subs" | "sub-only",
      ) =>
        fetchSessions(
          {
            tool,
            hierarchy,
            archived,
            q: debouncedSearch || undefined,
            sortBy,
            order,
            limit: Math.min(2000, size),
            offset: start,
            peerDevice,
            refresh: forceRefresh && peerDevice && start === offset ? true : undefined,
          },
          controller.signal,
        );

      let page: SessionListResponse;
      let legacy = false;
      const hasKettuTool = selectedTools.some((t) => t.includes("@kettu:"));
      try {
        page = await fetchPage(offset, count, toolParam, hierarchyParam);
      } catch (err) {
        if (controller.signal.aborted) {
          throw err;
        }
        const errText = err instanceof Error ? err.message : String(err);
        if (peerDevice && hasKettuTool && errText.includes("invalid_tool")) {
          // Older remote peers do not recognize `@kettu:` tool keys yet; avoid
          // misreporting the whole device as offline or masquerading base rows.
          return { items: [], total: 0, toolCounts: {}, toolLabels: {}, offset, limit: count };
        }
        if (!peerDevice || (selectedTools.length < 2 && !hierarchyParam)) {
          throw err;
        }
        legacy = true;
        page = await fetchPage(0, 200);
      }
      const items: SessionListItem[] = [];
      let cursor = legacy ? 0 : offset;
      let matches = 0;
      const matchesLegacy = (item: SessionListItem) => {
        if (selectedTools.length > 0 && !selectedTools.includes(item.tool)) return false;
        if (hierarchyParam === "sub-only") return isSubSessionRow(item);
        if (hierarchyParam === "with-subs") return (item.subsessionCount ?? 0) > 0;
        return true;
      };
      while (true) {
        controller.signal.throwIfAborted();
        for (const item of page.items) {
          if (legacy && (!matchesLegacy(item) || matches++ < offset)) continue;
          if (items.length < count) {
            items.push(
              peerDevice ? { ...item, peerDevice, deviceLabel: peerDevice, isLocal: false } : item,
            );
          }
        }
        cursor += page.items.length;
        if (cursor >= page.total || (!legacy && items.length >= count)) break;
        if (!page.items.length) throw new Error("设备返回的会话分页不完整");
        page = legacy
          ? await fetchPage(cursor, 200)
          : await fetchPage(cursor, count - items.length, toolParam, hierarchyParam);
      }
      return { ...page, items, total: legacy ? matches : page.total, offset, limit: count };
    };

    const runProgressiveMerge = (
      maxPerDevice: number,
      sliceWindow: { start: number; size: number } | null,
    ) => {
      const settledMap = new Map<string, SessionListResponse>();
      const failedSet = new Set<string>();
      let remaining = targets.length;
      let graceElapsed = false;
      setSyncingCount(targets.length > 1 ? targets.length : 0);

      const flush = (isFinal: boolean) => {
        if (controller.signal.aborted) return;
        const mergedItems: SessionListItem[] = [];
        const mergedToolCounts: Record<string, number> = {};
        const mergedToolLabels: Record<string, string> = {};
        let mergedTotal = 0;

        for (const t of targets) {
          const res = settledMap.get(t);
          if (!res) continue;
          for (const item of res.items) mergedItems.push(item);
          mergedTotal += res.total ?? 0;
          for (const [k, v] of Object.entries(res.toolCounts ?? {})) {
            mergedToolCounts[k] = (mergedToolCounts[k] ?? 0) + v;
          }
          for (const [k, label] of Object.entries(res.toolLabels ?? {})) {
            if (!mergedToolLabels[k]) mergedToolLabels[k] = label;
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

        setPeerWarnings([...failedSet]);

        if (settledMap.size > 0) {
          const nextData: SessionListResponse = sliceWindow
            ? {
                items: mergedItems.slice(sliceWindow.start, sliceWindow.start + sliceWindow.size),
                total: mergedTotal,
                toolCounts: mergedToolCounts,
                toolLabels: mergedToolLabels,
                limit: sliceWindow.size,
                offset: sliceWindow.start,
              }
            : {
                items: mergedItems,
                total: mergedTotal,
                toolCounts: mergedToolCounts,
                toolLabels: mergedToolLabels,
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
        setSyncingCount(isFinal ? 0 : remaining);
      };

      const graceTimer =
        hasWarmSnapshot && targets.length > 1
          ? window.setTimeout(() => {
              graceElapsed = true;
              if (settledMap.size > 0 && remaining > 0) flush(false);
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
  }, [cacheKey, targets, selectedTools, statusFilter, hierarchyFilter, debouncedSearch, viewMode, sortBy, order, limit, pageIndex, revision, refreshNonce]);

  const items = useMemo(() => data?.items ?? [], [data]);
  const total = data?.total ?? 0;
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const startIdx = total === 0 ? 0 : pageIndex * limit + 1;
  const endIdx = Math.min(total, (pageIndex + 1) * limit);

  // Merge lazily fetched cross-page child sessions into lookup for selection & preview.
  const allKnownItems = useMemo(() => {
    const map = new Map<string, SessionListItem>();
    for (const row of items) map.set(sessionRowKey(row), row);
    for (const bucket of Object.values(fetchedChildrenMap)) {
      for (const child of bucket.items) {
        const k = sessionRowKey(child);
        if (!map.has(k)) map.set(k, child);
      }
    }
    return [...map.values()];
  }, [items, fetchedChildrenMap]);

  const bySessionId = useMemo(() => {
    const map = new Map<string, SessionListItem>();
    for (const row of allKnownItems) {
      map.set(`${row.peerDevice ?? "local"}:${row.sessionId}`, row);
    }
    return map;
  }, [allKnownItems]);

  const subsessionStats = useMemo(() => {
    let subRows = 0;
    let parentsWithSubs = 0;
    const childParentIds = new Set<string>();
    for (const row of items) {
      if (isSubSessionRow(row)) {
        subRows += 1;
        if (row.parentSessionId) childParentIds.add(`${row.peerDevice ?? "local"}:${row.parentSessionId}`);
      }
    }
    for (const row of items) {
      const idKey = `${row.peerDevice ?? "local"}:${row.sessionId}`;
      if ((row.subsessionCount ?? 0) > 0 || childParentIds.has(idKey)) {
        parentsWithSubs += 1;
      }
    }
    return { subRows, parentsWithSubs };
  }, [items]);

  const loadMissingChildren = useCallback(
    (parent: SessionListItem, opts?: { force?: boolean; loadMore?: boolean }) => {
      const pKey = `${parent.peerDevice ?? "local"}:${parent.sessionId}`;
      sessionsPageStore.childrenCache.syncVersion(childCacheVersion);
      const cached = sessionsPageStore.childrenCache.get(pKey);
      if (!opts?.force && !opts?.loadMore && cached) {
        setFetchedChildrenMap((prev) => (prev[pKey] === cached ? prev : { ...prev, [pKey]: cached }));
        return;
      }
      if (opts?.loadMore && cached && !cached.hasMore) {
        return;
      }
      const existingCtrl = inFlightChildrenRef.current.get(pKey);
      if (existingCtrl) {
        if (!opts?.force) return;
        existingCtrl.abort();
      }
      const controller = new AbortController();
      inFlightChildrenRef.current.set(pKey, controller);
      const requestVersion = childCacheVersion;
      setChildrenErrorMap((prev) => {
        if (!(pKey in prev)) return prev;
        const next = { ...prev };
        delete next[pKey];
        return next;
      });
      setLoadingChildrenMap((prev) => ({ ...prev, [pKey]: true }));

      fetchChildSessionsBatch({
        parentSessionId: parent.sessionId,
        peerDevice: parent.peerDevice || undefined,
        startOffset: opts?.loadMore && cached ? cached.nextOffset : 0,
        existingItems: opts?.loadMore && cached ? cached.items : [],
        pageSize: 100,
        maxPages: 5,
        fetcher: fetchSessions,
        signal: controller.signal,
      })
        .then((bucket) => {
          if (
            controller.signal.aborted ||
            sessionsPageStore.childrenCache.currentVersion() !== requestVersion
          ) {
            return;
          }
          sessionsPageStore.childrenCache.set(pKey, bucket);
          setFetchedChildrenMap((prev) => ({ ...prev, [pKey]: bucket }));
        })
        .catch((err: unknown) => {
          if (controller.signal.aborted) return;
          const msg = err instanceof Error && err.message ? err.message : "加载子会话失败";
          setChildrenErrorMap((prev) => ({ ...prev, [pKey]: msg }));
        })
        .finally(() => {
          if (inFlightChildrenRef.current.get(pKey) === controller) {
            inFlightChildrenRef.current.delete(pKey);
          }
          setLoadingChildrenMap((prev) => {
            if (!prev[pKey]) return prev;
            const next = { ...prev };
            delete next[pKey];
            return next;
          });
        });
    },
    [childCacheVersion],
  );

  const mergeChildrenForParent = useCallback(
    (parent: SessionListItem, inlineChildren: SessionListItem[]): SessionListItem[] => {
      const pKey = `${parent.peerDevice ?? "local"}:${parent.sessionId}`;
      const extra = fetchedChildrenMap[pKey]?.items ?? sessionsPageStore.childrenCache.get(pKey)?.items ?? [];
      if (extra.length === 0) return inlineChildren;
      return mergeUniqueSessions(inlineChildren, extra);
    },
    [fetchedChildrenMap],
  );

  // Build threaded time-view entries and apply hierarchy filter.
  const timeEntries = useMemo(() => {
    if (hierarchyFilter === "sub-only") {
      return items
        .filter((row) => isSubSessionRow(row))
        .map((row) => ({ row, children: [] as SessionListItem[], childNodes: [] as ThreadedSessionEntry[] }));
    }
    const threaded = buildThreadedSessionEntries(items);
    if (hierarchyFilter === "with-subs") {
      return threaded.filter(
        (entry) => entry.children.length > 0 || (entry.row.subsessionCount ?? 0) > 0,
      );
    }
    return threaded;
  }, [items, hierarchyFilter]);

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
        subCount: number;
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
          subCount: 0,
          sessions: [],
        };
        map.set(key, group);
      }
      if (!group.devices.includes(devLabel)) group.devices.push(devLabel);
      group.sessions.push(row);
      group.totalTokens += row.totalTokens;
      group.totalCostCny += row.costCny;
      if (isSubSessionRow(row)) group.subCount += 1;
      const ts =
        sortBy === "createdAt"
          ? (row.createdAt ?? row.updatedAt ?? 0)
          : (row.updatedAt ?? row.createdAt ?? 0);
      if (ts > group.latestAt) group.latestAt = ts;
    }

    return [...map.values()]
      .map((group) => {
        const entries =
          hierarchyFilter === "sub-only"
            ? group.sessions
                .filter((row) => isSubSessionRow(row))
                .map((row) => ({ row, children: [] as SessionListItem[], childNodes: [] as ThreadedSessionEntry[] }))
            : buildThreadedSessionEntries(group.sessions).filter((entry) =>
                hierarchyFilter === "with-subs"
                  ? entry.children.length > 0 || (entry.row.subsessionCount ?? 0) > 0
                  : true,
              );
        return { ...group, entries };
      })
      .filter((group) => group.entries.length > 0)
      .sort((a, b) =>
        sortBy === "tokens"
          ? order === "asc"
            ? a.totalTokens - b.totalTokens
            : b.totalTokens - a.totalTokens
          : order === "asc"
            ? a.latestAt - b.latestAt
            : b.latestAt - a.latestAt,
      );
  }, [items, sortBy, order, hierarchyFilter]);

  // Resolve currently selected session for the right Quick-Preview panel (default: none selected).
  const selectedSession = useMemo<SessionListItem | null>(() => {
    if (!selectedRowKey) return null;
    return allKnownItems.find((row) => sessionRowKey(row) === selectedRowKey) ?? null;
  }, [selectedRowKey, allKnownItems]);

  // Children of the selected session (for the right Quick-Preview panel).
  const selectedChildren = useMemo(() => {
    if (!selectedSession) return [];
    const inline = allKnownItems.filter(
      (row) =>
        row.parentSessionId === selectedSession.sessionId &&
        (row.peerDevice ?? undefined) === (selectedSession.peerDevice ?? undefined),
    );
    return mergeChildrenForParent(selectedSession, inline);
  }, [selectedSession, allKnownItems, mergeChildrenForParent]);

  // Ensure cross-page children load when a parent with `subsessionCount` is selected.
  useEffect(() => {
    if (!selectedSession) return;
    const expected = selectedSession.subsessionCount ?? 0;
    const pKey = `${selectedSession.peerDevice ?? "local"}:${selectedSession.sessionId}`;
    if (
      expected > selectedChildren.length &&
      !fetchedChildrenMap[pKey] &&
      !loadingChildrenMap[pKey] &&
      !childrenErrorMap[pKey]
    ) {
      loadMissingChildren(selectedSession);
    }
  }, [
    selectedSession,
    selectedChildren.length,
    fetchedChildrenMap,
    loadingChildrenMap,
    childrenErrorMap,
    loadMissingChildren,
    childCacheVersion,
  ]);

  // Keep expanded parent branches hydrated after live revision invalidation.
  useEffect(() => {
    const entries =
      viewMode === "project"
        ? projectGroups.flatMap((g) => g.entries)
        : timeEntries;
    for (const entry of entries) {
      const rowKey = sessionRowKey(entry.row);
      const expected = entry.row.subsessionCount ?? 0;
      if (expected <= entry.children.length) continue;
      if (!toggledParents[rowKey]) continue;
      const pKey = `${entry.row.peerDevice ?? "local"}:${entry.row.sessionId}`;
      if (!fetchedChildrenMap[pKey] && !loadingChildrenMap[pKey] && !childrenErrorMap[pKey]) {
        loadMissingChildren(entry.row);
      }
    }
  }, [
    viewMode,
    projectGroups,
    timeEntries,
    toggledParents,
    fetchedChildrenMap,
    loadingChildrenMap,
    childrenErrorMap,
    loadMissingChildren,
    childCacheVersion,
  ]);

  // Fetch compact 4-message preview for the selected session.
  useEffect(() => {
    if (!selectedSession) {
      setPreviewData(null);
      setPreviewLoading(false);
      setPreviewError(null);
      return;
    }
    const pKey = sessionRowKey(selectedSession);
    const cached = sessionsPageStore.previewCache.get(pKey);
    if (cached && previewRetrySeq === 0) {
      setPreviewData(cached);
      setPreviewLoading(false);
      setPreviewError(null);
      return;
    }
    const controller = new AbortController();
    setPreviewLoading(true);
    setPreviewError(null);
    fetchSessionPreview(selectedSession.tool, selectedSession.sessionId, {
      limit: 4,
      sessionScope: selectedSession.sessionScope,
      peerDevice: selectedSession.peerDevice || undefined,
      signal: controller.signal,
    })
      .then((res) => {
        if (controller.signal.aborted) return;
        sessionsPageStore.previewCache.set(pKey, res);
        setPreviewData(res);
        setPreviewLoading(false);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setPreviewData(null);
        setPreviewError(err instanceof Error ? err.message : "加载对话速览失败");
        setPreviewLoading(false);
      });
    return () => controller.abort();
  }, [selectedSession, previewRetrySeq]);

  const allToolsTotalCount = useMemo(
    () => Object.values(data?.toolCounts ?? {}).reduce((sum, n) => sum + n, 0),
    [data?.toolCounts],
  );

  const toolOptions = useMemo<FilterOption[]>(() => {
    const counts = data?.toolCounts ?? {};
    const labels = data?.toolLabels ?? {};
    const list: FilterOption[] = [];
    const seen = new Set<string>();
    for (const item of meta?.tools ?? []) {
      if (item.id === "cursor") continue;
      seen.add(item.id);
      const c = counts[item.id] ?? 0;
      const label = labels[item.id] || item.label;
      list.push({
        value: item.id,
        label,
        rightText: fmtInt(c),
        icon: <ProviderMark tool={item.id} label={label} size={14} />,
      });
    }
    for (const [id, c] of Object.entries(counts)) {
      if (id === "cursor" || seen.has(id)) continue;
      const label = labels[id] || id;
      list.push({
        value: id,
        label,
        rightText: fmtInt(c),
        icon: <ProviderMark tool={id} label={label} size={14} />,
      });
    }
    return list;
  }, [meta, data?.toolCounts, data?.toolLabels]);

  const isGroupOpen = (key: string, index: number) => {
    if (debouncedSearch.trim().length > 0 || hierarchyFilter !== "all") {
      return !collapsedGroups.has(key);
    }
    if (index === 0) return !collapsedGroups.has(key);
    return expandedGroups.has(key);
  };

  const toggleGroup = (key: string, index: number) => {
    const currentlyOpen = isGroupOpen(key, index);
    if (currentlyOpen) {
      setCollapsedGroups((prev) => new Set(prev).add(key));
      setExpandedGroups((prev) => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    } else {
      setExpandedGroups((prev) => new Set(prev).add(key));
      setCollapsedGroups((prev) => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    }
  };

  const isParentExpanded = (rowKey: string, hasChildren: boolean, hasInlineChildren: boolean) => {
    if (!hasChildren) return false;
    if (rowKey in toggledParents) return Boolean(toggledParents[rowKey]);
    return hasInlineChildren && (statusFilter === "archived" || debouncedSearch.trim().length > 0);
  };

  const toggleParent = (row: SessionListItem, rowKey: string, currentlyExpanded: boolean) => {
    const nextOpen = !currentlyExpanded;
    setToggledParents((prev) => ({ ...prev, [rowKey]: nextOpen }));
    if (nextOpen && (row.subsessionCount ?? 0) > 0) {
      loadMissingChildren(row);
    }
  };

  const handleSelectRow = (row: SessionListItem) => {
    setSelectedRowKey(sessionRowKey(row));
    setPreviewRetrySeq(0);
    if (window.innerWidth < 1280) {
      window.requestAnimationFrame(() => {
        previewRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      });
    }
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

  const handleCopyText = (text: string, label: string, kind: "resume" | "id") => {
    navigator.clipboard
      ?.writeText(text)
      .then(() => {
        if (copyTimerRef.current != null) window.clearTimeout(copyTimerRef.current);
        setCopiedKey(kind);
        toast.success(label, { id: `sessions-copy-${kind}` });
        copyTimerRef.current = window.setTimeout(() => {
          copyTimerRef.current = null;
          setCopiedKey(null);
        }, 1800);
      })
      .catch(() => {
        toast.error("复制到剪贴板失败", { id: "sessions-copy-err" });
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
        const msg = `已清理空 Kimi 工作区「${workspaceId}」`;
        setKimiNotice({ kind: "ok", text: msg });
        toast.success(msg, { id: "kimi-session-action" });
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
        const msg = `已${verb} Kimi 会话「${item.title || item.sessionId}」`;
        setKimiNotice({ kind: "ok", text: msg });
        toast.success(msg, { id: "kimi-session-action" });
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
    const matched = allKnownItems.find(
      (r) =>
        r.peerDevice === activeDetail.peerDevice &&
        r.tool === activeDetail.tool &&
        r.sessionId === activeDetail.sessionId &&
        (!activeDetail.sessionScope || r.sessionScope === activeDetail.sessionScope),
    );
    return matched ? { ...activeDetail, item: matched } : activeDetail;
  }, [activeDetail, allKnownItems]);

  // Token composition percentages for the right Quick-Preview panel.
  // Keep all hooks strictly above early returns so opening SessionDetailView preserves hook order.
  const selectedComposition = useMemo(() => {
    if (!selectedSession || selectedSession.totalTokens <= 0) return null;
    const sum =
      selectedSession.inputCacheRead +
      selectedSession.inputCacheCreation +
      selectedSession.inputOther +
      selectedSession.output;
    if (sum <= 0) return null;
    return {
      cacheRead: (selectedSession.inputCacheRead / sum) * 100,
      cacheWrite: (selectedSession.inputCacheCreation / sum) * 100,
      input: (selectedSession.inputOther / sum) * 100,
      output: (selectedSession.output / sum) * 100,
    };
  }, [selectedSession]);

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
        <Button variant="surface" size="md" disabled={kimiBusy} onClick={() => setPendingKimi(null)}>
          取消
        </Button>
        <Button
          variant={pendingKimi.action === "delete" || pendingKimi.action === "cleanup" ? "danger" : "primary"}
          size="md"
          disabled={kimiBusy || readOnly}
          onClick={() => void confirmKimiAction()}
        >
          {kimiBusy ? "执行中…" : kimiActions[pendingKimi.action].confirm}
        </Button>
      </div>
    </Modal>
  ) : null;

  const kimiBanner =
    !pendingKimi && kimiNotice ? (
      <div
        role={kimiNotice.kind === "error" ? "alert" : "status"}
        className={`flex shrink-0 items-center justify-between gap-2 px-4 py-2 text-xs ${
          enrichedDetail
            ? "border-b border-border/60 bg-[hsl(var(--well))]"
            : "tp-well"
        } ${kimiNotice.kind === "error" ? "text-destructive" : "text-success"}`}
      >
        <span>{kimiNotice.text}</span>
        <button
          type="button"
          aria-label="关闭操作提示"
          onClick={() => setKimiNotice(null)}
          className="rounded text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
        >
          <IconClose size={12} />
        </button>
      </div>
    ) : null;

  if (enrichedDetail) {
    return (
      <div className="flex h-full min-h-0 flex-col overflow-hidden">
        {kimiBanner}
        <Suspense fallback={<div role="status" className="p-4 text-xs text-muted-foreground">加载中…</div>}>
          <SessionDetailView
            key={JSON.stringify([
              enrichedDetail.peerDevice,
              enrichedDetail.tool,
              enrichedDetail.sessionId,
              enrichedDetail.sessionScope,
            ])}
            target={enrichedDetail}
            currency={currency}
            fxRate={fxRate}
            revision={childCacheVersion}
            readOnly={readOnly || Boolean(enrichedDetail.peerDevice)}
            knownSessions={allKnownItems}
            onBack={onCloseDetail}
            onSelectSession={(nextTarget) => onOpenDetail(nextTarget)}
            onInspectRequests={onInspectRequests}
            onKimiAction={(action, item) => requestKimiAction({ action, item })}
          />
        </Suspense>
        {confirmModal}
      </div>
    );
  }

  const renderThreadedRow = (entry: ThreadedSessionEntry, hideWorkspace = false) => {
    const { row } = entry;
    const rowKey = sessionRowKey(row);
    const pKey = `${row.peerDevice ?? "local"}:${row.sessionId}`;
    const childBucket = fetchedChildrenMap[pKey] ?? sessionsPageStore.childrenCache.get(pKey);
    const mergedChildren = mergeChildrenForParent(row, entry.children);
    const totalSubCount = Math.max(
      mergedChildren.length,
      childBucket?.total ?? 0,
      row.subsessionCount ?? 0,
    );
    const hasSubs = totalSubCount > 0;
    const expanded = isParentExpanded(rowKey, hasSubs, entry.children.length > 0);
    const isSelected = selectedSession ? sessionRowKey(selectedSession) === rowKey : false;
    const origin = sessionOriginMeta(row);
    const stamp = row.updatedAt ?? row.createdAt ?? 0;
    const devLabel = row.peerDevice || row.deviceLabel || (row.isLocal === false ? "WSL" : "本机");
    const loadingKids = Boolean(loadingChildrenMap[pKey]);
    const childError = childrenErrorMap[pKey];

    return (
      <div key={rowKey} className="border-b border-border/45 last:border-b-0">
        <div
          data-selected={isSelected ? "true" : undefined}
          className="tp-session-row relative"
        >
          <button
            type="button"
            aria-pressed={isSelected}
            aria-label={`选择会话 ${row.title || row.threadSource || row.sessionId}`}
            onClick={() => handleSelectRow(row)}
            onDoubleClick={() => openFullDetail(row)}
            className="absolute inset-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/45"
          />
          {/* Col 1: Tool + Title + Short ID + Sub-Session Trigger */}
          <div className="pointer-events-none relative flex min-w-0 items-center gap-2.5">
            <ProviderMark tool={row.tool} label={row.toolLabel} size={16} />
            <div className="min-w-0 flex-1">
              <div className="flex min-w-0 items-center gap-1.5">
                {origin ? (
                  <span className={`tp-tag ${originTagClass(origin.tone)}`}>
                    {origin.tone === "swarm" ? (
                      <IconSwarm size={11} className="shrink-0" />
                    ) : (
                      <IconGitBranch size={9} />
                    )}
                    <span>{origin.label}</span>
                  </span>
                ) : null}
                <span className="truncate text-[13px] font-medium text-foreground">
                  {row.title || row.threadSource || row.sessionId}
                </span>
                <span className="shrink-0 font-mono text-[10.5px] text-muted-foreground/75">
                  {shortSessionId(row.sessionId)}
                </span>
                {row.archived ? (
                  <span className="tp-tag tp-tag-soft">归档</span>
                ) : null}
                {!hideWorkspace && devLabel !== "本机" ? (
                  <span className="tp-tag tp-tag-soft">{devLabel}</span>
                ) : null}
              </div>

              <div className="num mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] text-muted-foreground">
                <span className="truncate">{row.primaryModel || row.toolLabel}</span>
                {!hideWorkspace && row.workspaceName ? (
                  <span className="truncate font-mono opacity-80">· {row.workspaceName}</span>
                ) : null}
                {!row.hostOnly ? (
                  <>
                    <span>· {fmtInt(row.requests)} 请求</span>
                    {row.totalTokens > 0 ? (
                      <span>· 缓存 {fmtPct(row.cacheHitRate)}</span>
                    ) : null}
                  </>
                ) : (
                  <span>· 宿主会话</span>
                )}
                {row.parentSessionId ? (() => {
                  const parentLookup = bySessionId.get(
                    `${row.peerDevice ?? "local"}:${row.parentSessionId}`,
                  );
                  const parentName =
                    row.parentTitle || parentLookup?.title || shortSessionId(row.parentSessionId);
                  const parentShort = shortSessionId(row.parentSessionId);
                  return (
                    <button
                      type="button"
                      title={`点击定位父会话：${parentName} (${parentShort})`}
                      onClick={() => {
                        if (parentLookup) {
                          handleSelectRow(parentLookup);
                        } else {
                          onOpenDetail({
                            tool: row.parentTool || row.tool,
                            sessionId: row.parentSessionId!,
                            peerDevice: row.peerDevice || undefined,
                          });
                        }
                      }}
                      className="pointer-events-auto relative z-[1] inline-flex max-w-[260px] items-center gap-1 rounded px-1.5 py-[1px] text-[10.5px] font-medium text-primary/90 transition-colors hover:bg-primary/10 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/45"
                    >
                      <span className="shrink-0 opacity-75">↳ 所属</span>
                      <span className="truncate">{parentName}</span>
                      {parentName !== parentShort ? (
                        <span className="shrink-0 font-mono text-[10px] opacity-70">{parentShort}</span>
                      ) : null}
                    </button>
                  );
                })() : null}
                {hasSubs ? (
                  <button
                    type="button"
                    aria-expanded={expanded}
                    onClick={() => toggleParent(row, rowKey, expanded)}
                    className="pointer-events-auto relative z-[1] ml-0.5 inline-flex items-center gap-1 rounded-full bg-primary/12 px-2 py-[1px] text-[10.5px] font-medium text-accent-foreground transition-colors hover:bg-primary/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/45"
                  >
                    {mergedChildren.length > 0 &&
                    mergedChildren.every((c) => sessionOriginMeta(c)?.tone === "swarm") ? (
                      <IconSwarm size={10} className="shrink-0" />
                    ) : (
                      <IconGitBranch size={10} />
                    )}
                    <span>{childGroupLabel(mergedChildren, totalSubCount)}</span>
                    <IconChevronRight
                      size={10}
                      className={`transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none ${
                        expanded ? "rotate-90" : ""
                      }`}
                    />
                  </button>
                ) : null}
              </div>
            </div>
          </div>

          {/* Col 2: Cost */}
          <div className="pointer-events-none relative num hidden text-right text-xs text-muted-foreground sm:block">
            {row.hostOnly
              ? "—"
              : isUnpriced(row)
                ? "未定价"
                : row.costCny > 0
                  ? fmtMoney(row.costCny, currency, fxRate)
                  : "—"}
          </div>

          {/* Col 3: Total Tokens */}
          <div className="pointer-events-none relative num text-right text-[12.5px] font-semibold text-foreground">
            {row.hostOnly ? "—" : fmtTokensCompact(row.totalTokens)}
          </div>

          {/* Col 4: Relative Time */}
          <div
            className="pointer-events-none relative num hidden text-right text-[11px] text-muted-foreground sm:block"
            title={stamp ? fmtFullTime(stamp) : undefined}
          >
            {formatRelativeTime(stamp)}
          </div>
        </div>

        {/* Indented Sub-Sessions / Sub-Agents Tree Branch */}
        {hasSubs ? (
          <AnimatedCollapse open={expanded}>
            <div className="tp-subsession-branch" role="group" aria-label={`${row.title || row.sessionId} 的子会话`}>
              {childError ? (
                <div
                  role="alert"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-[11px] text-destructive"
                >
                  <span>加载子会话失败：{childError}</span>
                  <Button
                    variant="surface"
                    size="sm"
                    disabled={loadingKids}
                    onClick={() => loadMissingChildren(row, { force: true })}
                  >
                    重试
                  </Button>
                </div>
              ) : null}
              {loadingKids && mergedChildren.length === 0 ? (
                <div className="py-1.5" role="status" aria-busy="true">
                  <div className="skeleton h-8 w-full rounded-lg" />
                </div>
              ) : !childError && mergedChildren.length === 0 ? (
                <div className="px-2 py-1.5 text-[11px] text-muted-foreground">
                  子会话在当前筛选范围外，点击右侧速览或刷新查看全部。
                </div>
              ) : (
                mergedChildren.map((child) => {
                  const cKey = sessionRowKey(child);
                  const cPKey = `${child.peerDevice ?? "local"}:${child.sessionId}`;
                  const cNode = entry.childNodes.find((n) => sessionRowKey(n.row) === cKey);
                  const cInlineKids = cNode?.children ?? [];
                  const cBucket = fetchedChildrenMap[cPKey] ?? sessionsPageStore.childrenCache.get(cPKey);
                  const cMergedKids = mergeChildrenForParent(child, cInlineKids);
                  const cTotalSubs = Math.max(
                    cMergedKids.length,
                    cBucket?.total ?? 0,
                    child.subsessionCount ?? 0,
                  );
                  const cHasSubs = cTotalSubs > 0;
                  const cExpanded = isParentExpanded(cKey, cHasSubs, cInlineKids.length > 0);
                  const cSelected = selectedSession ? sessionRowKey(selectedSession) === cKey : false;
                  const cOrigin = sessionOriginMeta(child) ?? {
                    label: "子代理",
                    tone: "primary" as const,
                    isSub: true,
                  };
                  const cStamp = child.updatedAt ?? child.createdAt ?? 0;

                  return (
                    <div key={cKey} className="min-w-0">
                      <div
                        data-selected={cSelected ? "true" : undefined}
                        className="tp-subsession-row relative"
                      >
                        <button
                          type="button"
                          aria-pressed={cSelected}
                          aria-label={`选择会话 ${child.title || child.threadSource || child.sessionId}`}
                          onClick={() => handleSelectRow(child)}
                          onDoubleClick={() => openFullDetail(child)}
                          className="absolute inset-0 cursor-pointer rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/45"
                        />
                        <div className="pointer-events-none relative flex min-w-0 items-center gap-2">
                          <span className={`tp-tag ${originTagClass(cOrigin.tone)}`}>
                            {cOrigin.tone === "swarm" ? (
                              <IconSwarm size={11} className="shrink-0" />
                            ) : (
                              <IconGitBranch size={9} />
                            )}
                            <span>{cOrigin.label}</span>
                          </span>
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              <span className="truncate text-xs font-medium text-foreground">
                                {child.title || child.threadSource || child.sessionId}
                              </span>
                              <span className="shrink-0 font-mono text-[10px] text-muted-foreground/75">
                                {shortSessionId(child.sessionId)}
                              </span>
                            </div>
                            <div className="num flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[10.5px] text-muted-foreground">
                              <span className="truncate">{child.primaryModel || child.toolLabel}</span>
                              {!child.hostOnly ? <span>· {fmtInt(child.requests)} 请求</span> : null}
                              {cHasSubs ? (
                                <button
                                  type="button"
                                  aria-expanded={cExpanded}
                                  onClick={() => toggleParent(child, cKey, cExpanded)}
                                  className="pointer-events-auto relative z-[1] ml-0.5 inline-flex items-center gap-1 rounded-full bg-primary/12 px-1.5 py-[1px] text-[10px] font-medium text-accent-foreground transition-colors hover:bg-primary/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/45"
                                >
                                  {cMergedKids.length > 0 &&
                                  cMergedKids.every((k) => sessionOriginMeta(k)?.tone === "swarm") ? (
                                    <IconSwarm size={10} className="shrink-0" />
                                  ) : (
                                    <IconGitBranch size={9} />
                                  )}
                                  <span>{childGroupLabel(cMergedKids, cTotalSubs)}</span>
                                  <IconChevronRight
                                    size={9}
                                    className={`transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none ${
                                      cExpanded ? "rotate-90" : ""
                                    }`}
                                  />
                                </button>
                              ) : null}
                            </div>
                          </div>
                        </div>

                        <div className="pointer-events-none relative num hidden text-right text-[11px] text-muted-foreground sm:block">
                          {child.hostOnly
                            ? "—"
                            : isUnpriced(child)
                              ? "未定价"
                              : child.costCny > 0
                                ? fmtMoney(child.costCny, currency, fxRate)
                                : "—"}
                        </div>

                        <div className="pointer-events-none relative num text-right text-xs font-semibold text-foreground">
                          {child.hostOnly ? "—" : fmtTokensCompact(child.totalTokens)}
                        </div>

                        <div
                          className="pointer-events-none relative num hidden text-right text-[10.5px] text-muted-foreground sm:block"
                          title={cStamp ? fmtFullTime(cStamp) : undefined}
                        >
                          {formatRelativeTime(cStamp)}
                        </div>
                      </div>

                      {cHasSubs ? (
                        <AnimatedCollapse open={cExpanded}>
                          <div className="tp-subsession-branch" role="group" aria-label={`${child.title || child.sessionId} 的子项`}>
                            {cMergedKids.length === 0 && loadingChildrenMap[cPKey] ? (
                              <div className="py-1" role="status" aria-busy="true">
                                <div className="skeleton h-7 w-full rounded-lg" />
                              </div>
                            ) : (
                              cMergedKids.map((grand) => {
                                const gKey = sessionRowKey(grand);
                                const gSelected = selectedSession ? sessionRowKey(selectedSession) === gKey : false;
                                const gOrigin = sessionOriginMeta(grand) ?? {
                                  label: "子代理",
                                  tone: "primary" as const,
                                  isSub: true,
                                };
                                const gStamp = grand.updatedAt ?? grand.createdAt ?? 0;
                                return (
                                  <button
                                    key={gKey}
                                    type="button"
                                    data-selected={gSelected ? "true" : undefined}
                                    onClick={() => handleSelectRow(grand)}
                                    onDoubleClick={() => openFullDetail(grand)}
                                    className="tp-subsession-row focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/45"
                                  >
                                    <div className="flex min-w-0 items-center gap-2">
                                      <span className={`tp-tag ${originTagClass(gOrigin.tone)}`}>
                                        {gOrigin.tone === "swarm" ? (
                                          <IconSwarm size={11} className="shrink-0" />
                                        ) : (
                                          <IconGitBranch size={9} />
                                        )}
                                        <span>{gOrigin.label}</span>
                                      </span>
                                      <div className="min-w-0 flex-1">
                                        <div className="flex items-center gap-1.5">
                                          <span className="truncate text-xs font-medium text-foreground">
                                            {grand.title || grand.threadSource || grand.sessionId}
                                          </span>
                                          <span className="shrink-0 font-mono text-[10px] text-muted-foreground/75">
                                            {shortSessionId(grand.sessionId)}
                                          </span>
                                        </div>
                                        <div className="num truncate text-[10.5px] text-muted-foreground">
                                          {grand.primaryModel || grand.toolLabel}
                                          {!grand.hostOnly ? ` · ${fmtInt(grand.requests)} 请求` : ""}
                                        </div>
                                      </div>
                                    </div>
                                    <div className="num hidden text-right text-[11px] text-muted-foreground sm:block">
                                      {grand.hostOnly
                                        ? "—"
                                        : isUnpriced(grand)
                                          ? "未定价"
                                          : grand.costCny > 0
                                            ? fmtMoney(grand.costCny, currency, fxRate)
                                            : "—"}
                                    </div>
                                    <div className="num text-right text-xs font-semibold text-foreground">
                                      {grand.hostOnly ? "—" : fmtTokensCompact(grand.totalTokens)}
                                    </div>
                                    <div
                                      className="num hidden text-right text-[10.5px] text-muted-foreground sm:block"
                                      title={gStamp ? fmtFullTime(gStamp) : undefined}
                                    >
                                      {formatRelativeTime(gStamp)}
                                    </div>
                                  </button>
                                );
                              })
                            )}
                          </div>
                        </AnimatedCollapse>
                      ) : null}
                    </div>
                  );
                })
              )}
              {childBucket?.hasMore ? (
                <div className="num flex items-center justify-between gap-2 px-2 py-1.5 text-[11px] text-muted-foreground">
                  <span>
                    已加载 {fmtInt(mergedChildren.length)} / {fmtInt(totalSubCount)} 项
                  </span>
                  <Button
                    variant="surface"
                    size="sm"
                    disabled={loadingKids}
                    onClick={() => loadMissingChildren(row, { loadMore: true })}
                  >
                    {loadingKids ? "加载中…" : "加载更多"}
                  </Button>
                </div>
              ) : null}
            </div>
          </AnimatedCollapse>
        ) : null}
      </div>
    );
  };

  const selectedOrigin = selectedSession ? sessionOriginMeta(selectedSession) : null;
  const selectedParent =
    selectedSession?.parentSessionId
      ? bySessionId.get(`${selectedSession.peerDevice ?? "local"}:${selectedSession.parentSessionId}`) ?? null
      : null;
  const selectedIsKimiWritable = Boolean(
    selectedSession &&
      !readOnly &&
      !selectedSession.peerDevice &&
      selectedSession.tool === "kimi-code" &&
      (selectedSession.isLocal ?? true),
  );

  const deviceSummaryText =
    remotePeers.length > 0 ? `本机与 ${remotePeers.slice(0, 2).join("、")}${remotePeers.length > 2 ? " 等" : ""}` : "本机";

  const hasVisibleList = viewMode === "project" ? projectGroups.length > 0 : timeEntries.length > 0;

  return (
    <div className="space-y-4 pb-6">
      {kimiBanner}

      {/* Direction A Page Header */}
      <header className="tp-page-head">
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-2.5 gap-y-1">
          <h1 className="tp-page-h1">会话历史</h1>
          <span className="num text-xs text-muted-foreground">
            {hierarchyFilter === "sub-only"
              ? `${fmtInt(total)} 个子代理会话`
              : hierarchyFilter === "with-subs"
                ? `${fmtInt(total)} 个含子会话的会话`
                : `${fmtInt(total)} 个会话${
                    subsessionStats.subRows > 0
                      ? total > items.length
                        ? ` · 本页含 ${fmtInt(subsessionStats.subRows)} 个子代理`
                        : ` · 含 ${fmtInt(subsessionStats.subRows)} 个子代理会话`
                      : ""
                  }`}
            {" · "}
            {deviceSummaryText}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {syncingCount > 0 ? (
            <span className="tp-tag tp-tag-soft">
              <IconRefresh size={10} className="icon-spin text-primary" />
              <span>同步远端中…</span>
            </span>
          ) : null}
          <Button
            variant="surface"
            size="md"
            disabled={loading || syncingCount > 0}
            onClick={() => {
              forceRefreshRef.current = true;
              sessionsPageStore.childrenCache.clear();
              setRefreshNonce((n) => n + 1);
            }}
          >
            <IconRefresh size={12} className={loading || syncingCount > 0 ? "icon-spin text-primary" : ""} />
            <span>刷新</span>
          </Button>
        </div>
      </header>

      {/* Canvas Filter Bar */}
      <div className="tp-canvas-bar">
        <div className="flex flex-wrap items-center gap-2">
          {remotePeers.length > 0 ? (
            <FilterDropdown
              ariaLabel="设备来源"
              allLabel="全部设备"
              options={deviceOptions}
              value={selectedDevices}
              onChange={setSelectedDevices}
              triggerIcon={<IconMonitor size={12} className="text-muted-foreground" />}
              triggerClassName="max-w-[164px] shrink-0"
            />
          ) : null}

          <FilterDropdown
            ariaLabel="筛选工具"
            allLabel={allToolsTotalCount > 0 ? `全部工具 (${fmtInt(allToolsTotalCount)})` : "全部工具"}
            options={toolOptions}
            value={selectedTools}
            onChange={setSelectedTools}
            triggerClassName="max-w-[176px] shrink-0"
          />

          <SegmentedTabs<ArchiveFilter>
            ariaLabel="归档状态"
            value={statusFilter}
            onChange={setStatusFilter}
            options={STATUS_OPTIONS}
          />

          <SingleSelect
            variant="filter"
            ariaLabel="层级筛选"
            value={hierarchyFilter}
            onChange={(val) => setHierarchyFilter(val as HierarchyFilter)}
            options={HIERARCHY_OPTIONS}
          />

          <div className="inline-flex items-center gap-0.5">
            <SingleSelect
              variant="filter"
              ariaLabel="排序方式"
              value={sortBy}
              onChange={(val) => setSortBy(val as SortField)}
              options={SORT_OPTIONS}
            />
            <Button
              variant="filter"
              size="md"
              aria-label={order === "desc" ? "当前降序，点击切换升序" : "当前升序，点击切换降序"}
              title={order === "desc" ? "降序" : "升序"}
              onClick={() => setOrder((prev) => (prev === "desc" ? "asc" : "desc"))}
              className="w-7 justify-center px-0 font-mono"
            >
              {order === "desc" ? "↓" : "↑"}
            </Button>
          </div>

          <div className="relative w-full sm:w-[216px]">
            <Input
              inputSize="md"
              type="search"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape" && searchInput) {
                  e.preventDefault();
                  setSearchInput("");
                  setDebouncedSearch("");
                }
              }}
              spellCheck={false}
              autoComplete="off"
              leadingIcon={<IconSearch size={12} />}
              wrapperClassName="w-full"
              aria-label="搜索会话标题、短 ID、工作区或子代理"
              placeholder="搜索标题、短 ID 或工作区…"
              className="pr-7"
            />
            {searchInput ? (
              <button
                type="button"
                aria-label="清除搜索"
                onClick={() => {
                  setSearchInput("");
                  setDebouncedSearch("");
                }}
                className="absolute right-2 top-1/2 -translate-y-1/2 rounded text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
              >
                <IconClose size={12} />
              </button>
            ) : null}
          </div>
        </div>

        <SegmentedTabs<ViewMode>
          ariaLabel="会话分组视图"
          value={viewMode}
          onChange={setViewMode}
          options={[
            { value: "time", label: "按时间" },
            { value: "project", label: "按项目" },
          ]}
        />
      </div>

      {/* Peer Warning & Error Banners */}
      {peerWarnings.length > 0 ? (
        <div role="alert" className="tp-well border border-warning/35 px-4 py-2.5 text-xs text-warning">
          部分远程设备会话暂不可达（已展示其余设备）：{peerWarnings.join("、")}
        </div>
      ) : null}

      {error ? (
        <div
          role="alert"
          className="tp-well flex flex-wrap items-center justify-between gap-2 border border-destructive/30 px-4 py-3 text-xs text-destructive"
        >
          <span>加载会话历史失败：{error}</span>
          <Button variant="surface" size="sm" onClick={() => setRefreshNonce((n) => n + 1)}>
            重试
          </Button>
        </div>
      ) : null}

      {/* Loading Skeleton */}
      {loading && !data ? (
        <div
          role="status"
          aria-busy="true"
          aria-label="正在加载会话历史"
          className="tp-well space-y-2 p-4"
        >
          {Array.from({ length: 7 }).map((_, i) => (
            <div key={i} className="skeleton h-12 w-full rounded-lg" />
          ))}
        </div>
      ) : null}

      {/* Empty State */}
      {data && !hasVisibleList ? (
        <div role="status" aria-live="polite" aria-busy={loading} className={loading ? "opacity-60 transition-opacity duration-150" : undefined}>
          <EmptyState
            size="page"
            icon={<IconSessions size={20} />}
            title={
              debouncedSearch.trim()
                ? `没有匹配「${debouncedSearch.trim()}」的会话`
                : total === 0
                  ? "暂无已索引的会话记录"
                  : "当前筛选条件下没有匹配的会话"
            }
            description={
              hierarchyFilter !== "all"
                ? "当前范围内未发现符合该层级的子代理或主会话，可切换回「全部层级」查看。"
                : debouncedSearch.trim()
                  ? "请检查关键词拼写，或清除工具与归档状态筛选。"
                  : total === 0
                    ? "当受支持的本地或远端 AI 编程工具产生新会话后，将自动索引并展示在此处。"
                    : "尝试清除关键词或调整工具 / 状态筛选条件。"
            }
            action={
              selectedTools.length > 0 || statusFilter !== "all" || hierarchyFilter !== "all" || searchInput ? (
                <Button
                  variant="surface"
                  size="md"
                  onClick={() => {
                    setSelectedTools([]);
                    setStatusFilter("all");
                    setHierarchyFilter("all");
                    setSearchInput("");
                    setDebouncedSearch("");
                  }}
                >
                  清除全部筛选
                </Button>
              ) : undefined
            }
          />
        </div>
      ) : null}

      {/* Direction A Main Workspace (full width until a row is clicked) */}
      {hasVisibleList ? (
        <div
          aria-busy={loading}
          className={`grid grid-cols-1 items-start gap-[18px] transition-opacity duration-150 ${
            loading ? "opacity-60" : ""
          } ${selectedSession ? "xl:grid-cols-[minmax(0,1.5fr)_396px]" : ""}`}
        >
          {/* Left: Airy Linear-Grade List + Sub-Session Tree */}
          <div className="flex min-w-0 flex-col gap-3.5">
            {viewMode === "project" ? (
              projectGroups.map((group, idx) => {
                const open = isGroupOpen(group.key, idx);
                const visibleLimit = groupVisibleCounts[group.key] ?? INITIAL_PROJECT_ROWS;
                const shownEntries = group.entries.slice(0, visibleLimit);
                const remainingEntries = group.entries.length - shownEntries.length;

                return (
                  <section key={group.key} className="tp-well overflow-hidden">
                    <button
                      type="button"
                      aria-expanded={open}
                      onClick={() => toggleGroup(group.key, idx)}
                      className="flex w-full flex-wrap items-center justify-between gap-2 px-[18px] py-3 text-left transition-colors hover:bg-foreground/[0.025] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/40"
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        <IconChevronRight
                          size={13}
                          className={`shrink-0 text-muted-foreground transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none ${
                            open ? "rotate-90" : ""
                          }`}
                        />
                        <IconFolder size={14} className="shrink-0 text-primary/85" />
                        <strong className="truncate text-[13px] font-semibold text-foreground">
                          {group.name}
                        </strong>
                        {group.path ? (
                          <MiddleTruncate
                            text={group.path}
                            maxChars={42}
                            className="hidden max-w-[260px] font-mono text-[11px] text-muted-foreground md:inline"
                          />
                        ) : null}
                        {group.devices.some((d) => d !== "本机") ? (
                          <span className="tp-tag tp-tag-soft">{group.devices.join(" / ")}</span>
                        ) : null}
                      </div>
                      <span className="num flex shrink-0 items-center gap-1.5 text-[11.5px] text-muted-foreground">
                        <strong className="font-semibold text-foreground">
                          {fmtTokensCompact(group.totalTokens)}
                        </strong>
                        <span>Token · {fmtInt(group.sessions.length)} 会话</span>
                        {group.subCount > 0 ? (
                          <span className="tp-tag tp-tag-primary">
                            <IconGitBranch size={9} />
                            <span>{fmtInt(group.subCount)} 子代理</span>
                          </span>
                        ) : null}
                      </span>
                    </button>

                    <AnimatedCollapse open={open}>
                      <div className="border-t border-border/50">
                        {(hierarchyFilter === "sub-only"
                          ? shownEntries.map((entry): SessionDisplayEntry => ({ kind: "thread", entry }))
                          : groupOrphanThreadedEntries(shownEntries)
                        ).map((display) => {
                          if (display.kind === "thread") {
                            return renderThreadedRow(display.entry, true);
                          }
                          const parentShort = shortSessionId(display.parentSessionId);
                          const parentName = display.parentTitle || parentShort;
                          const orphanAllSwarm =
                            display.entries.length > 0 &&
                            display.entries.every((e) => sessionOriginMeta(e.row)?.tone === "swarm");
                          return (
                            <div
                              key={`orphan:${display.key}`}
                              className="border-b border-border/45 last:border-b-0"
                            >
                              <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2 text-[11.5px] text-muted-foreground">
                                <span className="flex min-w-0 items-center gap-2">
                                  <IconGitBranch size={12} className="shrink-0 text-muted-foreground/80" />
                                  <span className="truncate font-medium text-foreground/85">
                                    所属主会话：{parentName}
                                  </span>
                                  {parentName !== parentShort ? (
                                    <span className="shrink-0 font-mono text-[10.5px] text-muted-foreground">
                                      {parentShort}
                                    </span>
                                  ) : null}
                                  <span
                                    className={`tp-tag ${
                                      orphanAllSwarm ? originTagClass("swarm") : "tp-tag-soft"
                                    } num`}
                                  >
                                    {orphanAllSwarm ? <IconSwarm size={11} className="shrink-0" /> : null}
                                    <span>
                                      {childGroupLabel(
                                        display.entries.map((e) => e.row),
                                        display.entries.length,
                                      )}
                                    </span>
                                  </span>
                                </span>
                                <button
                                  type="button"
                                  onClick={() =>
                                    onOpenDetail({
                                      tool: display.parentTool,
                                      sessionId: display.parentSessionId,
                                      peerDevice: display.peerDevice,
                                    })
                                  }
                                  className="shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium text-primary hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/45"
                                >
                                  打开主会话 →
                                </button>
                              </div>
                              <div className="tp-subsession-branch" role="group" aria-label={`所属 ${parentName} 的子会话`}>
                                {display.entries.map((entry) => renderThreadedRow(entry, true))}
                              </div>
                            </div>
                          );
                        })}
                        {remainingEntries > 0 ? (
                          <div className="border-t border-border/45 px-4 py-2 text-center">
                            <button
                              type="button"
                              onClick={() =>
                                setGroupVisibleCounts((prev) => ({
                                  ...prev,
                                  [group.key]: visibleLimit + 25,
                                }))
                              }
                              className="num rounded text-[11.5px] font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                            >
                              展开更多（剩余 {fmtInt(remainingEntries)}{" "}
                              {hierarchyFilter === "sub-only"
                                ? "个子代理会话"
                                : hierarchyFilter === "with-subs"
                                  ? "个含子会话"
                                  : "个主会话"}
                              ）
                            </button>
                          </div>
                        ) : null}
                      </div>
                    </AnimatedCollapse>
                  </section>
                );
              })
            ) : (
              <section className="tp-well">
                <div className="hidden grid-cols-[minmax(0,1fr)_76px_84px_86px] items-center gap-3 rounded-t-[var(--radius)] border-b border-border/45 bg-[hsl(var(--table-head))] px-[18px] py-2 text-[11px] font-medium text-muted-foreground sm:grid">
                  <span>会话标题 · 短 ID · 模型 / 子代理</span>
                  <span className="text-right">估算费用</span>
                  <span className="text-right">Token</span>
                  <span className="text-right">最近活跃</span>
                </div>
                <div>
                  {(hierarchyFilter === "sub-only"
                    ? timeEntries.map((entry): SessionDisplayEntry => ({ kind: "thread", entry }))
                    : groupOrphanThreadedEntries(timeEntries)
                  ).map((display) => {
                    if (display.kind === "thread") {
                      return renderThreadedRow(display.entry, false);
                    }
                    const parentShort = shortSessionId(display.parentSessionId);
                    const parentName = display.parentTitle || parentShort;
                    const orphanAllSwarm =
                      display.entries.length > 0 &&
                      display.entries.every((e) => sessionOriginMeta(e.row)?.tone === "swarm");
                    return (
                      <div
                        key={`orphan:${display.key}`}
                        className="border-b border-border/45 last:border-b-0"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2 text-[11.5px] text-muted-foreground">
                          <span className="flex min-w-0 items-center gap-2">
                            <IconGitBranch size={12} className="shrink-0 text-muted-foreground/80" />
                            <span className="truncate font-medium text-foreground/85">
                              所属主会话：{parentName}
                            </span>
                            {parentName !== parentShort ? (
                              <span className="shrink-0 font-mono text-[10.5px] text-muted-foreground">
                                {parentShort}
                              </span>
                            ) : null}
                            <span
                              className={`tp-tag ${
                                orphanAllSwarm ? originTagClass("swarm") : "tp-tag-soft"
                              } num`}
                            >
                              {orphanAllSwarm ? <IconSwarm size={11} className="shrink-0" /> : null}
                              <span>
                                {childGroupLabel(
                                  display.entries.map((e) => e.row),
                                  display.entries.length,
                                )}
                              </span>
                            </span>
                          </span>
                          <button
                            type="button"
                            onClick={() =>
                              onOpenDetail({
                                tool: display.parentTool,
                                sessionId: display.parentSessionId,
                                peerDevice: display.peerDevice,
                              })
                            }
                            className="shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium text-primary hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/45"
                          >
                            打开主会话 →
                          </button>
                        </div>
                        <div className="tp-subsession-branch" role="group" aria-label={`所属 ${parentName} 的子会话`}>
                          {display.entries.map((entry) => renderThreadedRow(entry, false))}
                        </div>
                      </div>
                    );
                  })}
                </div>

                {/* Pagination Footer */}
                {total > limit || pageIndex > 0 ? (
                  <div className="num flex flex-wrap items-center justify-between gap-2 border-t border-border/50 px-4 py-2.5 text-[11px] text-muted-foreground">
                    <span>
                      第 {fmtInt(startIdx)}–{fmtInt(endIdx)} 条 / 共 {fmtInt(total)} 条
                    </span>
                    <div className="flex items-center gap-2">
                      <SingleSelect
                        ariaLabel="每页条数"
                        value={String(limit)}
                        onChange={(val) => setLimit(Number(val))}
                        options={PAGE_SIZES}
                        className="min-w-[88px]"
                      />
                      <Button
                        variant="surface"
                        size="sm"
                        disabled={pageIndex === 0}
                        aria-label="上一页"
                        onClick={() => setPageIndex((p) => Math.max(0, p - 1))}
                      >
                        <IconChevronLeft size={12} />
                      </Button>
                      <span className="px-1 text-foreground">
                        {pageIndex + 1} / {totalPages}
                      </span>
                      <Button
                        variant="surface"
                        size="sm"
                        disabled={pageIndex + 1 >= totalPages}
                        aria-label="下一页"
                        onClick={() => setPageIndex((p) => Math.min(totalPages - 1, p + 1))}
                      >
                        <IconChevronRight size={12} />
                      </Button>
                    </div>
                  </div>
                ) : null}
              </section>
            )}
          </div>

          {/* Right: Sticky Quick-Preview Panel */}
          {selectedSession ? (
            <aside
              ref={previewRef}
              aria-label="会话速览面板"
              className="tp-well page-enter flex min-w-0 flex-col gap-3 px-5 py-[18px] xl:sticky top-14 [.shell-sidebar_&]:top-0 xl:max-h-[calc(100dvh-208px)] xl:[.shell-sidebar_&]:max-h-[calc(100dvh-204px)]"
            >
              {/* Header */}
              <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/45 pb-2.5">
                <span className="flex min-w-0 items-center gap-1.5 font-semibold text-foreground">
                  <ProviderMark tool={selectedSession.tool} label={selectedSession.toolLabel} size={15} />
                  <span className="truncate text-xs">{selectedSession.toolLabel}</span>
                  {selectedOrigin ? (
                    <span className={`tp-tag ${originTagClass(selectedOrigin.tone)}`}>
                      {selectedOrigin.tone === "swarm" ? (
                        <IconSwarm size={11} className="shrink-0" />
                      ) : (
                        <IconGitBranch size={9} />
                      )}
                      <span>{selectedOrigin.label}</span>
                    </span>
                  ) : null}
                </span>
                <div className="flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    title={`点击复制完整会话 ID：${selectedSession.sessionId}`}
                    aria-label={copiedKey === "id" ? "已复制会话 ID" : `复制完整会话 ID ${selectedSession.sessionId}`}
                    onClick={() => handleCopyText(selectedSession.sessionId, "已复制会话 ID", "id")}
                    className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                  >
                    <span>{shortSessionId(selectedSession.sessionId)}</span>
                    {copiedKey === "id" ? (
                      <IconCheck size={10} className="text-success" />
                    ) : (
                      <IconCopy size={10} className="opacity-65" />
                    )}
                  </button>
                  <span className="text-[11px] text-muted-foreground/75">
                    ·{" "}
                    {selectedSession.peerDevice ||
                      selectedSession.deviceLabel ||
                      (selectedSession.isLocal === false ? "WSL" : "本机")}
                  </span>
                  <button
                    type="button"
                    aria-label="关闭速览面板"
                    onClick={() => setSelectedRowKey(null)}
                    className="inline-flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                  >
                    <IconClose size={12} />
                  </button>
                </div>
              </div>

              {/* Parent Session Jump Banner (when inspecting a sub-session/sub-agent) */}
              {selectedSession.parentSessionId ? (
                <button
                  type="button"
                  onClick={() => {
                    if (selectedParent) {
                      handleSelectRow(selectedParent);
                    } else {
                      onOpenDetail({
                        tool: selectedSession.parentTool || selectedSession.tool,
                        sessionId: selectedSession.parentSessionId!,
                        peerDevice: selectedSession.peerDevice || undefined,
                      });
                    }
                  }}
                  className="flex w-full items-center justify-between gap-2 rounded-lg bg-primary/10 px-3 py-2 text-left text-[11px] text-accent-foreground transition-colors hover:bg-primary/16 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/45"
                >
                  <span className="flex min-w-0 items-center gap-1.5">
                    <IconGitBranch size={11} className="shrink-0" />
                    <span className="truncate font-medium">
                      所属主会话：
                      {selectedSession.parentTitle ||
                        selectedParent?.title ||
                        shortSessionId(selectedSession.parentSessionId)}
                    </span>
                    <span className="shrink-0 font-mono text-[10px] opacity-75">
                      {shortSessionId(selectedSession.parentSessionId)}
                    </span>
                  </span>
                  <span className="shrink-0 font-mono text-[10px] opacity-85">跳转 →</span>
                </button>
              ) : null}

              {/* Title */}
              <div key={sessionRowKey(selectedSession)} className="page-enter shrink-0 space-y-1">
                <h2 className="break-words text-[14px] font-semibold leading-[1.45] text-foreground">
                  {selectedSession.title || selectedSession.threadSource || selectedSession.sessionId}
                </h2>
                <div className="num flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground">
                  {selectedSession.primaryModel ? <span>{selectedSession.primaryModel}</span> : null}
                  {selectedSession.workspaceKey || selectedSession.workspaceName ? (
                    <span className="inline-flex min-w-0 max-w-full items-center gap-1 font-mono opacity-85">
                      <span>·</span>
                      <MiddleTruncate
                        text={selectedSession.workspaceKey || selectedSession.workspaceName || ""}
                        maxChars={34}
                        className="min-w-0"
                      />
                    </span>
                  ) : null}
                  {selectedSession.updatedAt ? (
                    <span>· {fmtFullTime(selectedSession.updatedAt)}</span>
                  ) : null}
                </div>
              </div>

              {/* 2-Column Stat Summary */}
              <div className="num grid shrink-0 grid-cols-2 gap-2.5 border-y border-border/45 py-2.5">
                <div>
                  <div className="text-[10.5px] text-muted-foreground">总 Token</div>
                  <strong className="mt-0.5 block text-[16px] font-semibold text-foreground">
                    {selectedSession.hostOnly ? "—" : fmtTokensCompact(selectedSession.totalTokens)}
                  </strong>
                </div>
                <div>
                  <div className="text-[10.5px] text-muted-foreground">估算费用</div>
                  <strong className="mt-0.5 block text-[16px] font-semibold text-foreground">
                    {selectedSession.hostOnly
                      ? "—"
                      : isUnpriced(selectedSession)
                        ? "未定价"
                        : fmtMoney(selectedSession.costCny, currency, fxRate)}
                  </strong>
                  {!selectedSession.hostOnly && (selectedSession.unpricedRequests ?? 0) > 0 ? (
                    <span className="text-[10px] text-muted-foreground">
                      {unpricedNote(selectedSession.unpricedRequests ?? 0)}
                    </span>
                  ) : null}
                </div>
              </div>

              {/* Token Composition Bar */}
              {selectedComposition ? (
                <div className="shrink-0 space-y-1">
                  <div className="num flex items-center justify-between text-[10.5px] text-muted-foreground">
                    <span>
                      {fmtInt(selectedSession.requests)} 请求 · 缓存命中{" "}
                      <strong className="font-semibold text-success">
                        {fmtPct(selectedSession.cacheHitRate)}
                      </strong>
                    </span>
                    <span>
                      读 {Math.round(selectedComposition.cacheRead)}% · 出 {Math.round(selectedComposition.output)}%
                    </span>
                  </div>
                  <div className="tp-comp-bar" aria-hidden="true">
                    {selectedComposition.cacheRead > 0 ? (
                      <span style={{ width: `${selectedComposition.cacheRead}%`, background: "var(--token-cache-read)" }} />
                    ) : null}
                    {selectedComposition.cacheWrite > 0 ? (
                      <span style={{ width: `${selectedComposition.cacheWrite}%`, background: "var(--token-cache-write)" }} />
                    ) : null}
                    {selectedComposition.input > 0 ? (
                      <span style={{ width: `${selectedComposition.input}%`, background: "var(--token-input)" }} />
                    ) : null}
                    {selectedComposition.output > 0 ? (
                      <span style={{ width: `${selectedComposition.output}%`, background: "var(--token-output)" }} />
                    ) : null}
                  </div>
                </div>
              ) : null}

              {/* Primary Actions (always visible above the fold, no scrolling needed) */}
              <div className="shrink-0 space-y-2 border-t border-border/45 pt-2.5">
                <div className="flex items-center gap-2">
                  <Button
                    variant="primary"
                    size="lg"
                    className="flex-1 justify-center"
                    onClick={() => openFullDetail(selectedSession)}
                  >
                    打开完整对话
                  </Button>
                  {previewData?.resumeCommand ? (
                    <Button
                      variant="surface"
                      size="lg"
                      title={previewData.resumeCommand}
                      onClick={() => handleCopyText(previewData.resumeCommand!, "已复制续聊命令", "resume")}
                    >
                      {copiedKey === "resume" ? (
                        <>
                          <IconCheck size={12} className="text-success" />
                          <span>已复制</span>
                        </>
                      ) : (
                        <>
                          <IconCopy size={12} />
                          <span>续聊</span>
                        </>
                      )}
                    </Button>
                  ) : null}
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <button
                    type="button"
                    onClick={() =>
                      onInspectRequests({
                        range: "all",
                        tool: selectedSession.tool,
                        device: selectedSession.peerDevice
                          ? `peer:${selectedSession.peerDevice}`
                          : selectedSession.device || "local",
                        session: selectedSession.sessionId,
                        sessionScope: selectedSession.sessionScope,
                      })
                    }
                    className="rounded text-[11px] font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                  >
                    查看精确请求日志 →
                  </button>
                  {selectedIsKimiWritable ? (
                    <div className="flex items-center gap-1">
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={kimiBusy}
                        onClick={() =>
                          requestKimiAction({
                            action: selectedSession.archived ? "unarchive" : "archive",
                            item: selectedSession,
                          })
                        }
                      >
                        {selectedSession.archived ? "恢复" : "归档"}
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={kimiBusy}
                        aria-label="删除 Kimi 会话"
                        onClick={() => requestKimiAction({ action: "delete", item: selectedSession })}
                        className="text-destructive hover:bg-destructive/12 hover:text-destructive"
                      >
                        <IconTrash size={12} />
                      </Button>
                    </div>
                  ) : null}
                </div>
              </div>

              {/* Scrollable Body: Sub-Sessions (Sub-Agents) + Recent Message Excerpts */}
              <div className="thin-scroll flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain border-t border-border/45 pt-2.5 pr-0.5">
                {(() => {
                  const selPKey = `${selectedSession.peerDevice ?? "local"}:${selectedSession.sessionId}`;
                  const selBucket =
                    fetchedChildrenMap[selPKey] ?? sessionsPageStore.childrenCache.get(selPKey);
                  const selLoading = Boolean(loadingChildrenMap[selPKey]);
                  const selError = childrenErrorMap[selPKey];
                  const selTotal = Math.max(
                    selectedChildren.length,
                    selBucket?.total ?? 0,
                    selectedSession.subsessionCount ?? 0,
                  );
                  if (selTotal === 0 && !selLoading && !selError) return null;
                  return (
                    <div className="space-y-1.5 border-b border-border/45 pb-2.5">
                      <div className="flex items-center justify-between text-[11px]">
                        <span className="inline-flex items-center gap-1.5 font-semibold text-foreground">
                          <IconGitBranch size={11} className="text-primary" />
                          <span>
                            子会话 / 子代理（
                            {selBucket?.hasMore
                              ? `${fmtInt(selectedChildren.length)} / ${fmtInt(selTotal)}`
                              : fmtInt(selTotal)}
                            ）
                          </span>
                        </span>
                        {selectedChildren.length > 0 ? (
                          <span className="num text-[10.5px] text-muted-foreground">
                            +{fmtTokensCompact(selectedChildren.reduce((s, c) => s + c.totalTokens, 0))} Token
                          </span>
                        ) : null}
                      </div>
                      {selError ? (
                        <div
                          role="alert"
                          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-2.5 py-2 text-[11px] text-destructive"
                        >
                          <span>加载子会话失败：{selError}</span>
                          <Button
                            variant="surface"
                            size="sm"
                            disabled={selLoading}
                            onClick={() => loadMissingChildren(selectedSession, { force: true })}
                          >
                            重试
                          </Button>
                        </div>
                      ) : null}
                      {selLoading && selectedChildren.length === 0 ? (
                        <div className="space-y-1.5" role="status" aria-busy="true">
                          <div className="skeleton h-8 w-full rounded-lg" />
                        </div>
                      ) : selectedChildren.length > 0 ? (
                        <div className="flex flex-col gap-1">
                          {selectedChildren.map((child) => {
                            const cOrigin = sessionOriginMeta(child) ?? {
                              label: "子代理",
                              tone: "primary" as const,
                              isSub: true,
                            };
                            return (
                              <button
                                key={sessionRowKey(child)}
                                type="button"
                                onClick={() => handleSelectRow(child)}
                                onDoubleClick={() => openFullDetail(child)}
                                className="flex w-full items-center justify-between gap-2 rounded-lg bg-foreground/[0.03] px-2.5 py-1.5 text-left text-[11.5px] transition-colors hover:bg-foreground/[0.065] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                              >
                                <div className="flex min-w-0 items-center gap-1.5">
                                  <span className={`tp-tag ${originTagClass(cOrigin.tone)}`}>
                                    {cOrigin.tone === "swarm" ? (
                                      <IconSwarm size={11} className="shrink-0" />
                                    ) : null}
                                    <span>{cOrigin.label}</span>
                                  </span>
                                  <span className="truncate font-medium text-foreground">
                                    {child.title || child.threadSource || shortSessionId(child.sessionId)}
                                  </span>
                                </div>
                                <span className="num shrink-0 font-semibold text-muted-foreground">
                                  {fmtTokensCompact(child.totalTokens)}
                                </span>
                              </button>
                            );
                          })}
                        </div>
                      ) : null}
                      {selBucket?.hasMore ? (
                        <div className="flex justify-end pt-0.5">
                          <Button
                            variant="surface"
                            size="sm"
                            disabled={selLoading}
                            onClick={() => loadMissingChildren(selectedSession, { loadMore: true })}
                          >
                            {selLoading ? "加载中…" : `加载更多（剩余 ${fmtInt(selTotal - selectedChildren.length)}）`}
                          </Button>
                        </div>
                      ) : null}
                    </div>
                  );
                })()}

                {/* Recent Sanitized Message Excerpts */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between text-[11px] font-medium text-muted-foreground">
                    <span>近期对话摘录（脱敏）</span>
                    {previewData?.totalMessages ? (
                      <span className="num">共 {fmtInt(previewData.totalMessages)} 条</span>
                    ) : null}
                  </div>
                  {previewLoading ? (
                    <div className="space-y-2" role="status" aria-busy="true">
                      <div className="skeleton h-12 w-full rounded-lg" />
                      <div className="skeleton h-14 w-full rounded-lg" />
                    </div>
                  ) : previewError ? (
                    <div role="alert" className="space-y-2 rounded-lg border border-border/60 p-3 text-[11px] text-muted-foreground">
                      <div>加载对话摘录失败：{previewError}</div>
                      <Button variant="surface" size="sm" onClick={() => setPreviewRetrySeq((n) => n + 1)}>
                        重试
                      </Button>
                    </div>
                  ) : previewData?.available && previewData.messages.length > 0 ? (
                    <div className="flex flex-col gap-2">
                      {previewData.messages
                        .slice(selectedChildren.length > 0 ? -3 : -4)
                        .map((msg, idx) => {
                          const excerpt = cleanPreviewExcerpt(msg.text) || msg.text;
                          return (
                            <div
                              key={msg.index ?? idx}
                              data-role={msg.role === "user" ? "user" : "assistant"}
                              className="tp-msg-card"
                            >
                              <div className="mb-1 flex items-center justify-between text-[10px] font-semibold text-muted-foreground">
                                <span>{msg.role === "user" ? "用户" : selectedSession.primaryModel || "助手"}</span>
                                {msg.time > 0 ? <span className="num font-normal">{formatRelativeTime(msg.time)}</span> : null}
                              </div>
                              <p className="line-clamp-3 break-words text-foreground/90">{excerpt}</p>
                            </div>
                          );
                        })}
                    </div>
                  ) : (
                    <p className="rounded-lg bg-foreground/[0.025] px-3 py-3 text-[11px] leading-relaxed text-muted-foreground">
                      当前会话暂无可读正文摘录，仍可查看完整元数据与精确请求日志。
                    </p>
                  )}
                </div>
              </div>
            </aside>
          ) : null}
        </div>
      ) : null}

      {confirmModal}
    </div>
  );
}
