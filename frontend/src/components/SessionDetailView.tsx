import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  Currency,
  PreviewMessage,
  SessionListItem,
  SessionPreviewResponse,
  UsageFilterParams,
} from "../types";
import { fetchSessionPreview, fetchSessions } from "../lib/api";
import { sessionOriginMeta, shortSessionId } from "../lib/sessionsTree";
import {
  fetchChildSessionsBatch,
  mergeUniqueSessions,
  type SubsessionBucket,
} from "../lib/subsessionLoader";
import { Button } from "./Button";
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
import { ProviderMark } from "./ProviderMark";
import { SegmentedTabs } from "./SegmentedControl";
import { SafeMarkdown } from "./SafeMarkdown";
import { hasOpenModal } from "./Modal";
import {
  IconChevronDown,
  IconChevronLeft,
  IconChevronRight,
  IconClose,
  IconGitBranch,
  IconSearch,
} from "./Icons";

export interface SessionDetailTarget {
  tool: string;
  sessionId: string;
  sessionScope?: string;
  peerDevice?: string;
  item?: SessionListItem;
}

interface SessionDetailViewProps {
  target: SessionDetailTarget;
  currency: Currency;
  fxRate: number;
  revision?: string;
  readOnly: boolean;
  embedded?: boolean;
  knownSessions?: SessionListItem[];
  onBack: () => void;
  onSelectSession?: (detail: SessionDetailTarget) => void;
  onInspectRequests: (patch: Partial<UsageFilterParams>) => void;
  onKimiAction?: (action: "archive" | "unarchive" | "delete", item: SessionListItem) => void;
}

const PAGE_LIMIT = 80;

export function SessionDetailView({
  target,
  currency,
  fxRate,
  revision,
  readOnly,
  embedded = false,
  knownSessions = [],
  onBack,
  onSelectSession,
  onInspectRequests,
  onKimiAction,
}: SessionDetailViewProps) {
  const [preview, setPreview] = useState<SessionPreviewResponse | null>(null);
  const [messages, setMessages] = useState<PreviewMessage[]>([]);
  const [startIndex, setStartIndex] = useState(0);
  const [hasMoreBefore, setHasMoreBefore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [olderError, setOlderError] = useState<string | null>(null);
  const [childBucket, setChildBucket] = useState<SubsessionBucket | null>(null);
  const [childrenLoading, setChildrenLoading] = useState(false);
  const [childrenLoadingMore, setChildrenLoadingMore] = useState(false);
  const [childrenError, setChildrenError] = useState<string | null>(null);
  const [childrenRetrySeq, setChildrenRetrySeq] = useState(0);
  const [childrenOpen, setChildrenOpen] = useState(true);
  const toolbarRef = useRef<HTMLDivElement>(null);

  const [viewMode, setViewMode] = useState<"markdown" | "plain">("markdown");
  const [roleFilter, setRoleFilter] = useState<"all" | "user">("all");
  const [showToc, setShowToc] = useState(true);
  const [searchQuery, setSearchQuery] = useState("");
  const [activeMatchPos, setActiveMatchPos] = useState(0);
  const [copiedCmd, setCopiedCmd] = useState(false);

  const msgRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  const bottomRef = useRef<HTMLDivElement>(null);
  const olderAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    olderAbortRef.current?.abort();
    olderAbortRef.current = null;
    setLoadingOlder(false);
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    setPreview(null);
    setOlderError(null);
    setMessages([]);
    setStartIndex(0);
    setHasMoreBefore(false);
    fetchSessionPreview(target.tool, target.sessionId, {
      limit: PAGE_LIMIT,
      sessionScope: target.sessionScope,
      peerDevice: target.peerDevice,
      signal: controller.signal,
    })
      .then((res) => {
        if (!controller.signal.aborted) {
          setPreview(res);
          setMessages(res.messages);
          setStartIndex(res.startIndex ?? 0);
          setHasMoreBefore(Boolean(res.hasMoreBefore));
          setLoading(false);
        }
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) {
          setError(err instanceof Error ? err.message : "加载会话正文失败");
          setLoading(false);
        }
      });
    return () => {
      controller.abort();
      olderAbortRef.current?.abort();
      olderAbortRef.current = null;
    };
  }, [target.tool, target.sessionId, target.sessionScope, target.peerDevice]);

  const handleLoadOlder = useCallback(() => {
    if (loadingOlder || !hasMoreBefore || startIndex <= 0) return;
    olderAbortRef.current?.abort();
    const controller = new AbortController();
    olderAbortRef.current = controller;
    setLoadingOlder(true);
    setOlderError(null);
    fetchSessionPreview(target.tool, target.sessionId, {
      limit: PAGE_LIMIT,
      before: startIndex,
      sessionScope: target.sessionScope,
      peerDevice: target.peerDevice,
      signal: controller.signal,
    })
      .then((res) => {
        if (controller.signal.aborted) return;
        setMessages((prev) => [...res.messages, ...prev]);
        setStartIndex(res.startIndex ?? 0);
        setHasMoreBefore(Boolean(res.hasMoreBefore));
        setLoadingOlder(false);
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) {
          setOlderError(err instanceof Error && err.message ? err.message : "请稍后重试");
          setLoadingOlder(false);
        }
      });
  }, [
    loadingOlder,
    hasMoreBefore,
    startIndex,
    target.tool,
    target.sessionId,
    target.sessionScope,
    target.peerDevice,
  ]);

  const allEntries = useMemo(
    () => messages.map((msg, idx) => ({ msg, key: msg.index ?? startIndex + idx })),
    [messages, startIndex],
  );

  const visibleEntries = useMemo(
    () =>
      roleFilter === "all"
        ? allEntries
        : allEntries.filter(({ msg }) => msg.role === "user"),
    [allEntries, roleFilter],
  );

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const matchedIndices = useMemo(() => {
    if (!normalizedQuery) return [];
    const hits: number[] = [];
    for (const { msg, key } of visibleEntries) {
      if (msg.text.toLowerCase().includes(normalizedQuery)) {
        hits.push(key);
      }
    }
    return hits;
  }, [visibleEntries, normalizedQuery]);

  const scrollToMessage = useCallback((msgKey: number) => {
    const el = msgRefs.current.get(msgKey);
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }, []);

  useEffect(() => {
    setActiveMatchPos(0);
    if (normalizedQuery && matchedIndices.length > 0) {
      scrollToMessage(matchedIndices[0]!);
    }
  }, [normalizedQuery, matchedIndices, scrollToMessage]);

  useEffect(() => {
    if (embedded) return undefined;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || hasOpenModal()) return;
      const el = e.target;
      if (
        el instanceof HTMLElement &&
        (el.tagName === "INPUT" ||
          el.tagName === "TEXTAREA" ||
          el.tagName === "SELECT" ||
          el.isContentEditable)
      ) {
        return;
      }
      e.preventDefault();
      onBack();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [embedded, onBack]);

  const jumpMatch = (delta: number) => {
    if (matchedIndices.length === 0) return;
    const nextPos = (activeMatchPos + delta + matchedIndices.length) % matchedIndices.length;
    setActiveMatchPos(nextPos);
    scrollToMessage(matchedIndices[nextPos]!);
  };

  const handleOutlineClick = (msgKey: number, isUser: boolean) => {
    if (roleFilter === "user" && !isUser) {
      setRoleFilter("all");
      window.requestAnimationFrame(() => scrollToMessage(msgKey));
    } else {
      scrollToMessage(msgKey);
    }
  };

  const handleCopyResume = () => {
    const cmd = preview?.resumeCommand;
    if (!cmd) return;
    navigator.clipboard
      ?.writeText(cmd)
      .then(() => {
        setCopiedCmd(true);
        window.setTimeout(() => setCopiedCmd(false), 1800);
      })
      .catch(() => {
        /* ignore */
      });
  };

  const item = target.item;

  const knownParent = useMemo(() => {
    const pid = item?.parentSessionId;
    if (!pid) return null;
    return (
      knownSessions.find(
        (s) => s.sessionId === pid && (s.peerDevice ?? undefined) === (target.peerDevice ?? undefined),
      ) ?? null
    );
  }, [item?.parentSessionId, knownSessions, target.peerDevice]);

  const knownChildren = useMemo(
    () =>
      knownSessions.filter(
        (s) =>
          s.parentSessionId === target.sessionId &&
          (s.peerDevice ?? undefined) === (target.peerDevice ?? undefined),
      ),
    [knownSessions, target.sessionId, target.peerDevice],
  );

  const hasItemMeta = Boolean(item);
  const expectedSubCount = item?.subsessionCount ?? 0;

  useEffect(() => {
    if (hasItemMeta && expectedSubCount === 0 && knownChildren.length === 0) {
      setChildBucket(null);
      setChildrenLoading(false);
      setChildrenError(null);
      return;
    }
    const controller = new AbortController();
    setChildrenLoading(true);
    setChildrenError(null);
    fetchChildSessionsBatch({
      parentSessionId: target.sessionId,
      peerDevice: target.peerDevice,
      pageSize: 100,
      maxPages: 5,
      fetcher: fetchSessions,
      signal: controller.signal,
    })
      .then((bucket) => {
        if (controller.signal.aborted) return;
        setChildBucket(bucket);
        setChildrenLoading(false);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setChildrenError(err instanceof Error && err.message ? err.message : "加载子会话失败");
        setChildrenLoading(false);
      });
    return () => controller.abort();
  }, [
    target.sessionId,
    target.peerDevice,
    hasItemMeta,
    expectedSubCount,
    knownChildren.length,
    revision,
    childrenRetrySeq,
  ]);

  const handleLoadMoreChildren = useCallback(() => {
    if (!childBucket?.hasMore || childrenLoadingMore) return;
    setChildrenLoadingMore(true);
    setChildrenError(null);
    fetchChildSessionsBatch({
      parentSessionId: target.sessionId,
      peerDevice: target.peerDevice,
      startOffset: childBucket.nextOffset,
      existingItems: childBucket.items,
      pageSize: 100,
      maxPages: 5,
      fetcher: fetchSessions,
    })
      .then((nextBucket) => {
        setChildBucket(nextBucket);
      })
      .catch((err: unknown) => {
        setChildrenError(err instanceof Error && err.message ? err.message : "加载更多子会话失败");
      })
      .finally(() => {
        setChildrenLoadingMore(false);
      });
  }, [childBucket, childrenLoadingMore, target.sessionId, target.peerDevice]);

  const childSessions = useMemo(
    () => mergeUniqueSessions(childBucket?.items ?? [], knownChildren),
    [childBucket, knownChildren],
  );
  const childTotal = Math.max(
    childSessions.length,
    childBucket?.total ?? 0,
    item?.subsessionCount ?? 0,
  );

  const originMeta = item ? sessionOriginMeta(item) : null;
  const totalCount = preview?.totalMessages ?? preview?.messageCount ?? messages.length;
  const hasTranscript = Boolean(preview?.available && messages.length > 0);
  const Title = embedded ? "h2" : "h1";

  // The search controls wrap as the shell narrows or the match count appears.
  useEffect(() => {
    const toolbar = toolbarRef.current;
    const container = toolbar?.parentElement;
    if (!toolbar || !container) return;
    const observer = new ResizeObserver(() => {
      container.style.setProperty("--transcript-toolbar", `${toolbar.offsetHeight}px`);
    });
    observer.observe(toolbar);
    return () => observer.disconnect();
  }, [hasTranscript]);
  const canManageKimi =
    !readOnly && target.tool === "kimi-code" && Boolean(item) && (item?.isLocal ?? true) && Boolean(onKimiAction);

  return (
    <div className="space-y-4">
      {/* Header & breadcrumbs */}
      <div className="tp-well flex flex-wrap items-start justify-between gap-3 px-4 py-3.5">
        <div className="min-w-0 flex-[1_1_22rem] space-y-1">
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            {!embedded ? (
              <button
                type="button"
                onClick={onBack}
                className="inline-flex items-center gap-1 rounded-md border border-border/80 bg-secondary/40 px-2 py-1 text-xs font-medium text-foreground transition-colors hover:bg-secondary"
              >
                <IconChevronLeft size={13} />
                <span>返回会话列表</span>
              </button>
            ) : null}
            <ProviderMark tool={target.tool} label={item?.toolLabel ?? target.tool} size={16} />
            <span className="font-medium text-foreground">{item?.toolLabel ?? target.tool}</span>
            {item?.workspaceName ? (
              <>
                <span>·</span>
                <span className="truncate">{item.workspaceName}</span>
              </>
            ) : null}
            {(() => {
              const devLabel =
                target.peerDevice ||
                item?.deviceLabel ||
                (item?.isLocal === false ? "WSL" : "本机");
              return (
                <span
                  className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                    devLabel === "本机"
                      ? "bg-secondary/80 text-muted-foreground"
                      : devLabel.startsWith("WSL")
                        ? "bg-primary/15 text-primary"
                        : "bg-accent text-accent-foreground"
                  }`}
                >
                  {devLabel}
                </span>
              );
            })()}
            {originMeta ? (
              <span
                className={`tp-tag ${
                  originMeta.tone === "amber"
                    ? "tp-tag-amber"
                    : originMeta.tone === "primary"
                      ? "tp-tag-primary"
                      : "tp-tag-soft"
                }`}
              >
                <IconGitBranch size={10} />
                <span>{originMeta.label}</span>
              </span>
            ) : null}
            {item?.archived ? (
              <span className="tp-tag tp-tag-soft">已归档</span>
            ) : null}
          </div>

          {item?.parentSessionId && onSelectSession ? (
            <button
              type="button"
              onClick={() =>
                onSelectSession({
                  tool: knownParent?.tool ?? target.tool,
                  sessionId: item.parentSessionId!,
                  sessionScope: knownParent?.sessionScope,
                  peerDevice: target.peerDevice,
                  item: knownParent ?? undefined,
                })
              }
              className="inline-flex max-w-full items-center gap-1.5 rounded-md bg-primary/10 px-2.5 py-1 text-[11px] font-medium text-accent-foreground transition-colors hover:bg-primary/16 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
            >
              <IconGitBranch size={11} className="shrink-0" />
              <span className="truncate">
                隶属于父会话：{knownParent?.title || shortSessionId(item.parentSessionId)}
              </span>
              <span className="shrink-0 font-mono text-[10px] opacity-80">
                {shortSessionId(item.parentSessionId)}
              </span>
            </button>
          ) : null}

          <Title className="break-words text-base font-semibold text-foreground">
            {item?.title || target.sessionId}
          </Title>

          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground num">
            <span className="break-all font-mono">ID: {target.sessionId}</span>
            {item ? (
              item.hostOnly ? (
                <>
                  <span>·</span>
                  <span>暂无可关联用量</span>
                </>
              ) : (
                <>
                  <span>·</span>
                  <span>{fmtTokensCompact(item.totalTokens)} Token</span>
                  <span>·</span>
                  <span>
                    {isUnpriced(item)
                      ? "未定价"
                      : fmtMoney(item.costCny, currency, fxRate)}
                    {!isUnpriced(item) && (item.unpricedRequests ?? 0) > 0 ? (
                      <span className="ml-1 opacity-75">
                        （{unpricedNote(item.unpricedRequests ?? 0)}）
                      </span>
                    ) : null}
                  </span>
                  <span>·</span>
                  <span>{fmtInt(item.requests)} 请求</span>
                  <span>·</span>
                  <span>缓存 {fmtPct(item.cacheHitRate)}</span>
                </>
              )
            ) : null}
            {preview?.sourceKind === "desktop_host" ? (
              <>
                <span>·</span>
                <span>正文来源：桌面宿主</span>
              </>
            ) : null}
            {hasTranscript ? (
              <>
                <span>·</span>
                <span>
                  已加载 {fmtInt(messages.length)} / {fmtInt(totalCount)} 条消息
                </span>
              </>
            ) : null}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {preview?.resumeCommand ? (
            <button
              type="button"
              onClick={handleCopyResume}
              title={preview.resumeCommand}
              className="h-8 rounded-md border border-border/80 bg-secondary/40 px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-secondary"
            >
              {copiedCmd ? "已复制续聊命令" : "复制续聊命令"}
            </button>
          ) : null}

          {canManageKimi && item ? (
            <>
              <button
                type="button"
                onClick={() => onKimiAction?.(item.archived ? "unarchive" : "archive", item)}
                className="h-8 rounded-md border border-border/80 bg-card px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-secondary"
              >
                {item.archived ? "取消归档" : "归档"}
              </button>
              <button
                type="button"
                onClick={() => onKimiAction?.("delete", item)}
                className="h-8 rounded-md border border-destructive/40 bg-destructive/10 px-2.5 text-xs font-medium text-destructive transition-colors hover:bg-destructive/20"
              >
                删除会话
              </button>
            </>
          ) : null}

          <button
            type="button"
            onClick={() =>
              onInspectRequests({
                range: "all",
                tool: target.tool,
                device: target.peerDevice ? `peer:${target.peerDevice}` : target.item?.device || "local",
                session: target.sessionId,
                sessionScope: target.sessionScope,
              })
            }
            className="h-8 rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90"
          >
            精确请求日志 →
          </button>
        </div>
      </div>

      {/* Sub-Sessions / Sub-Agents Strip */}
      {childTotal > 0 || childrenLoading || childrenError ? (
        <section className="tp-well overflow-hidden" aria-label="子会话与子代理">
          <button
            type="button"
            aria-expanded={childrenOpen}
            onClick={() => setChildrenOpen((v) => !v)}
            className="flex w-full items-center justify-between gap-2 px-4 py-2.5 text-left text-xs transition-colors hover:bg-foreground/[0.025]"
          >
            <span className="flex items-center gap-2 font-medium text-foreground">
              {childrenOpen ? <IconChevronDown size={13} /> : <IconChevronRight size={13} />}
              <IconGitBranch size={13} className="text-primary" />
              <span>子会话 / 子代理</span>
              <span className="tp-tag tp-tag-primary num">
                {childBucket?.hasMore
                  ? `${fmtInt(childSessions.length)} / ${fmtInt(childTotal)}`
                  : fmtInt(childTotal)}
              </span>
            </span>
            {childSessions.length > 0 ? (
              <span className="num text-[11px] text-muted-foreground">
                子代理合计{" "}
                <strong className="font-semibold text-foreground">
                  {fmtTokensCompact(childSessions.reduce((sum, c) => sum + c.totalTokens, 0))}
                </strong>{" "}
                Token
              </span>
            ) : null}
          </button>
          {childrenOpen ? (
            <div className="divide-y divide-border/45 border-t border-border/50">
              {childrenError ? (
                <div
                  role="alert"
                  className="flex flex-wrap items-center justify-between gap-2 bg-destructive/10 px-4 py-2.5 text-xs text-destructive"
                >
                  <span>加载子会话失败：{childrenError}</span>
                  <Button
                    variant="surface"
                    size="sm"
                    disabled={childrenLoading || childrenLoadingMore}
                    onClick={() => setChildrenRetrySeq((n) => n + 1)}
                  >
                    重试
                  </Button>
                </div>
              ) : null}
              {childrenLoading && childSessions.length === 0 ? (
                <div className="p-3" role="status" aria-busy="true">
                  <div className="skeleton h-9 w-full rounded-lg" />
                </div>
              ) : null}
              {childSessions.map((child) => {
                const origin = sessionOriginMeta(child) ?? {
                  label: "子代理",
                  tone: "primary" as const,
                  isSub: true,
                };
                const stamp = child.updatedAt ?? child.createdAt ?? 0;
                return (
                  <button
                    key={`${child.peerDevice ?? "local"}:${child.tool}:${child.sessionId}`}
                    type="button"
                    disabled={!onSelectSession}
                    onClick={() =>
                      onSelectSession?.({
                        tool: child.tool,
                        sessionId: child.sessionId,
                        sessionScope: child.sessionScope,
                        peerDevice: child.peerDevice || undefined,
                        item: child,
                      })
                    }
                    className="grid w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-3 px-4 py-2.5 text-left text-xs transition-colors hover:bg-foreground/[0.03] disabled:cursor-default sm:grid-cols-[minmax(0,1fr)_82px_86px_92px]"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <ProviderMark tool={child.tool} label={child.toolLabel} size={14} />
                      <span
                        className={`tp-tag ${
                          origin.tone === "amber"
                            ? "tp-tag-amber"
                            : origin.tone === "primary"
                              ? "tp-tag-primary"
                              : "tp-tag-soft"
                        }`}
                      >
                        {origin.label}
                      </span>
                      <span className="truncate font-medium text-foreground">
                        {child.title || child.threadSource || child.sessionId}
                      </span>
                      <span className="shrink-0 font-mono text-[10.5px] text-muted-foreground">
                        {shortSessionId(child.sessionId)}
                      </span>
                    </div>
                    <span className="num hidden text-right text-muted-foreground sm:inline">
                      {child.costCny > 0 ? fmtMoney(child.costCny, currency, fxRate) : "—"}
                    </span>
                    <span className="num text-right font-semibold text-foreground">
                      {fmtTokensCompact(child.totalTokens)}
                    </span>
                    <span className="num hidden text-right text-[11px] text-muted-foreground sm:inline">
                      {stamp ? fmtShortTime(stamp) : "—"}
                    </span>
                  </button>
                );
              })}
              {childBucket?.hasMore ? (
                <div className="num flex items-center justify-between gap-2 px-4 py-2.5 text-[11px] text-muted-foreground">
                  <span>
                    已加载 {fmtInt(childSessions.length)} / {fmtInt(childTotal)} 个子代理
                  </span>
                  <Button
                    variant="surface"
                    size="sm"
                    disabled={childrenLoadingMore}
                    onClick={handleLoadMoreChildren}
                  >
                    {childrenLoadingMore ? "加载中…" : "加载更多子会话"}
                  </Button>
                </div>
              ) : null}
            </div>
          ) : null}
        </section>
      ) : null}

      {/* Sticky Controls: only shown when readable transcript messages exist */}
      {hasTranscript ? (
        <div ref={toolbarRef} className="sticky top-14 z-20 flex flex-wrap items-center justify-between gap-2.5 border-y border-border/70 bg-[hsl(var(--table-head))] px-3 py-2.5 [.shell-sidebar_&]:top-0">
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <IconSearch
                size={13}
                className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground"
              />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && matchedIndices.length > 0) {
                    e.preventDefault();
                    jumpMatch(e.shiftKey ? -1 : 1);
                  }
                }}
                aria-label="搜索已加载的会话正文"
                placeholder="在已加载正文中搜索（Enter 跳转）…"
                className="h-8 w-64 max-w-full rounded-md border border-border/80 bg-card pl-8 pr-7 text-xs text-foreground transition-colors placeholder:text-muted-foreground/70 focus-visible:ring-2 focus-visible:ring-primary/40"
              />
              {searchQuery ? (
                <button
                  type="button"
                  aria-label="清除页内搜索"
                  onClick={() => setSearchQuery("")}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                >
                  <IconClose size={12} />
                </button>
              ) : null}
            </div>

            {normalizedQuery ? (
              <div className="flex items-center gap-1.5 text-xs text-muted-foreground num">
                <span>
                  {matchedIndices.length > 0
                    ? `${activeMatchPos + 1} / ${matchedIndices.length} 条命中`
                    : "0 条命中"}
                </span>
                <button
                  type="button"
                  disabled={matchedIndices.length === 0}
                  onClick={() => jumpMatch(-1)}
                  className="h-7 rounded border border-border/80 bg-card px-2 text-xs text-foreground hover:bg-secondary disabled:opacity-40"
                >
                  上一处
                </button>
                <button
                  type="button"
                  disabled={matchedIndices.length === 0}
                  onClick={() => jumpMatch(1)}
                  className="h-7 rounded border border-border/80 bg-card px-2 text-xs text-foreground hover:bg-secondary disabled:opacity-40"
                >
                  下一处
                </button>
              </div>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <SegmentedTabs<"all" | "user">
              ariaLabel="消息角色筛选"
              value={roleFilter}
              onChange={setRoleFilter}
              options={[
                { value: "all", label: "全部消息" },
                { value: "user", label: "仅提问" },
              ]}
            />
            <SegmentedTabs<"markdown" | "plain">
              ariaLabel="正文显示模式"
              value={viewMode}
              onChange={setViewMode}
              options={[
                { value: "markdown", label: "安全 Markdown" },
                { value: "plain", label: "纯文本" },
              ]}
            />
            {messages.length > 6 ? (
              <button
                type="button"
                onClick={() => bottomRef.current?.scrollIntoView({ behavior: "smooth" })}
                className="h-8 rounded-md border border-border/80 bg-card px-2.5 text-xs text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
              >
                滚到最新 ↓
              </button>
            ) : null}
            <button
              type="button"
              onClick={() => setShowToc((v) => !v)}
              className="hidden h-8 rounded-md border border-border/80 bg-card px-2.5 text-xs text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground lg:inline-flex lg:items-center"
            >
              {showToc ? "隐藏大纲" : "显示大纲"}
            </button>
          </div>
        </div>
      ) : null}

      {/* Main transcript + outline */}
      <div className={`grid gap-4 ${hasTranscript && showToc ? "lg:grid-cols-[minmax(0,1fr)_240px]" : ""}`}>
        <div className="min-w-0 space-y-3">
          {loading ? (
            <div className="space-y-3">
              <div className="skeleton h-20 w-4/5" />
              <div className="skeleton ml-auto h-24 w-4/5" />
              <div className="skeleton h-20 w-3/4" />
            </div>
          ) : error ? (
            <div role="alert" className="tp-well px-4 py-3 text-xs text-destructive">
              加载失败：{error}
            </div>
          ) : !preview?.available ? (
            <div className="tp-well p-8 text-center text-xs text-muted-foreground">
              <p className="font-medium text-foreground">当前会话暂不支持正文文本预览</p>
              <p className="mt-1">
                {preview?.reason === "summary_only_no_transcript"
                  ? "仅检测到会话摘要记录，未找到可读的明文对话日志或关联桌面宿主正文。"
                  : preview?.reason === "host_only_no_messages"
                    ? "该会话仅存在桌面宿主元数据，暂无可展示的消息正文。"
                    : preview?.reason === "binary_or_unsupported_format"
                      ? "未找到可读的明文 transcript，TokenPulse 仅索引元数据与用量。"
                      : "未找到对应的本地原始日志文件。"}
              </p>
              {preview?.sourcePath ? (
                <p className="mt-2 break-all font-mono text-[10px] opacity-80">
                  {preview.sourcePath}
                </p>
              ) : null}
            </div>
          ) : messages.length === 0 ? (
            <div className="tp-well py-14 text-center text-xs text-muted-foreground">
              日志中未提取到可显示的文本消息
            </div>
          ) : (
            <section className="tp-well divide-y divide-border/60">
              <h2 className="sr-only">会话正文</h2>
              {hasMoreBefore ? (
                <div className="flex flex-wrap items-center justify-center gap-2 p-3">
                  {olderError ? <span role="alert" className="text-xs text-destructive">加载更早消息失败：{olderError}</span> : null}
                  <button
                    type="button"
                    disabled={loadingOlder}
                    onClick={handleLoadOlder}
                    className="num h-8 rounded-md border border-border/80 px-4 text-xs font-medium text-foreground transition-colors hover:bg-secondary disabled:opacity-50"
                  >
                    {loadingOlder ? "正在加载更早消息…" : olderError ? "重试" : `加载更早消息（前方还有 ${fmtInt(startIndex)} 条）`}
                  </button>
                </div>
              ) : null}

              {visibleEntries.map(({ msg, key: msgKey }) => {
                const isUser = msg.role === "user";
                const isActiveHit = matchedIndices[activeMatchPos] === msgKey;
                return (
                  <div
                    key={msgKey}
                    ref={(node) => {
                      if (node) msgRefs.current.set(msgKey, node);
                      else msgRefs.current.delete(msgKey);
                    }}
                    className="px-4 py-4 text-xs"
                  >
                    <div className={`mx-auto max-w-[78ch] border-l-2 pl-3 [overflow-wrap:anywhere] ${
                      isActiveHit ? "border-warning" : isUser ? "border-primary/50" : "border-transparent"
                    }`}>
                      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 text-[10px] text-muted-foreground">
                        <div className="flex items-center gap-2">
                          <span className="num font-mono">#{msgKey + 1}</span>
                          <span className={`rounded px-1.5 py-0.5 font-semibold uppercase tracking-wide ${
                            isUser ? "bg-primary/10 text-primary" : "bg-secondary text-foreground"
                          }`}>
                            {isUser ? "User" : msg.role === "tool" ? "Tool" : msg.role === "system" ? "System" : "Assistant"}
                          </span>
                        </div>
                        {msg.time > 0 ? <span className="num">{fmtFullTime(msg.time)}</span> : null}
                      </div>
                      {viewMode === "markdown" ? (
                        <SafeMarkdown text={msg.text} highlight={searchQuery} />
                      ) : (
                        <pre className="whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-foreground">
                          {msg.text}
                        </pre>
                      )}
                    </div>
                  </div>
                );
              })}
              <div ref={bottomRef} />
            </section>
          )}
        </div>

        {/* Right sticky message outline */}
        {hasTranscript && showToc ? (
          <aside className="hidden lg:block">
            <div className="tp-well sticky top-[calc(3.5rem+var(--transcript-toolbar,0px)+1rem)] p-3 [.shell-sidebar_&]:top-[calc(var(--transcript-toolbar,0px)+1rem)]">
              <div className="mb-2 flex items-center justify-between text-[11px] font-medium text-muted-foreground">
                <h2>消息大纲</h2>
                <span className="num">{fmtInt(allEntries.length)} 条</span>
              </div>
              {allEntries.length === 0 ? (
                <p className="py-4 text-center text-[11px] text-muted-foreground">暂无消息</p>
              ) : (
                <div className="max-h-[calc(100dvh-var(--transcript-toolbar,0px)-9rem)] space-y-1 overflow-y-auto overscroll-contain pr-1">
                  {allEntries.map(({ msg, key: msgKey }) => {
                    const isUser = msg.role === "user";
                    const isHit = normalizedQuery.length > 0 && matchedIndices.includes(msgKey);
                    const snippet = msg.text.replace(/\s+/g, " ").trim().slice(0, 42);
                    return (
                      <button
                        key={msgKey}
                        type="button"
                        onClick={() => handleOutlineClick(msgKey, isUser)}
                        className={`flex w-full items-start gap-1.5 rounded px-2 py-1.5 text-left text-[11px] transition-colors hover:bg-secondary/70 ${
                          isHit ? "bg-warning/15 text-foreground" : "text-muted-foreground"
                        }`}
                      >
                        <span
                          className={`mt-1 h-1.5 w-1.5 shrink-0 rounded-full ${
                            isUser ? "bg-primary" : "bg-muted-foreground/60"
                          }`}
                        />
                        <span className="min-w-0 flex-1 truncate">
                          <span className="num mr-1 font-mono text-[10px] opacity-75">#{msgKey + 1}</span>
                          {snippet || "(空)"}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </aside>
        ) : null}
      </div>
    </div>
  );
}
