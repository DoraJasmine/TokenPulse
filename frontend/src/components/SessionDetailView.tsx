import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  Currency,
  PreviewMessage,
  SessionListItem,
  SessionPreviewResponse,
  UsageFilterParams,
} from "../types";
import { fetchSessionPreview, fetchSessions } from "../lib/api";
import {
  cleanPromptSnippet,
  deriveSessionDisplayTitle,
  partitionSessionContext,
} from "../lib/sessionContext";
import { sessionOriginMeta, shortSessionId } from "../lib/sessionsTree";
import {
  fetchChildSessionsBatch,
  mergeUniqueSessions,
  type SubsessionBucket,
} from "../lib/subsessionLoader";
import { Button } from "./Button";
import { HoverCard } from "./HoverCard";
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
  IconCopy,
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

interface EntryItem {
  msg: PreviewMessage;
  key: number;
}

interface TurnGroup {
  id: number;
  items: EntryItem[];
}

function roleLabel(role: string): string {
  if (role === "user") return "你";
  if (role === "tool") return "工具";
  if (role === "system") return "系统";
  return "助手";
}

function isAuxiliaryRole(role: string): boolean {
  return role === "tool" || role === "system";
}

function groupIntoTurns(entries: readonly EntryItem[]): TurnGroup[] {
  const turns: TurnGroup[] = [];
  for (const entry of entries) {
    if (entry.msg.role === "user" || turns.length === 0) {
      turns.push({ id: entry.key, items: [entry] });
    } else {
      turns[turns.length - 1]!.items.push(entry);
    }
  }
  return turns;
}

function MessageContentBlock({
  msg,
  viewMode,
  searchQuery,
  normalizedQuery,
}: {
  msg: PreviewMessage;
  viewMode: "markdown" | "plain";
  searchQuery: string;
  normalizedQuery: string;
}) {
  const partitioned = useMemo(
    () => (viewMode === "markdown" ? partitionSessionContext(msg.text) : null),
    [msg.text, viewMode],
  );
  const contextHit = useMemo(() => {
    if (!normalizedQuery || !partitioned || partitioned.contextBlocks.length === 0) {
      return false;
    }
    return partitioned.contextBlocks.some((b) =>
      b.raw.toLowerCase().includes(normalizedQuery),
    );
  }, [normalizedQuery, partitioned]);
  const [contextOpen, setContextOpen] = useState(false);

  if (viewMode === "plain" || !partitioned) {
    return (
      <pre className="t-transcript whitespace-pre-wrap break-words font-mono text-[12px] leading-[20px]">
        {msg.text}
      </pre>
    );
  }

  const showContext = contextOpen || contextHit;
  const labels = Array.from(new Set(partitioned.contextBlocks.map((b) => b.label))).join(" / ");

  return (
    <div className="space-y-2.5">
      {partitioned.contextBlocks.length > 0 ? (
        <div className="border-y border-border/40">
          <button
            type="button"
            aria-expanded={showContext}
            onClick={() => setContextOpen((v) => !v)}
            className="flex h-8 w-full items-center justify-between gap-2 text-left text-[11px] text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
          >
            <span className="inline-flex min-w-0 items-center gap-1.5 truncate">
              {showContext ? (
                <IconChevronDown size={11} className="shrink-0" />
              ) : (
                <IconChevronRight size={11} className="shrink-0" />
              )}
              <span className="truncate">
                环境上下文 {partitioned.contextBlocks.length} 项 · {labels}
              </span>
              {contextHit ? (
                <span className="shrink-0 rounded bg-warning/15 px-1.5 py-0.5 text-[10px] font-medium text-warning">
                  命中搜索
                </span>
              ) : null}
            </span>
            <span className="shrink-0 text-[10.5px] opacity-80">
              {showContext ? "收起" : "展开"}
            </span>
          </button>
          {showContext ? (
            <div className="space-y-3 pb-3 pt-1">
              {partitioned.contextBlocks.map((block, idx) => (
                <div key={`${block.tag}:${idx}`} className="space-y-1">
                  <div className="font-mono text-[10px] text-muted-foreground">
                    &lt;{block.tag}&gt;
                  </div>
                  <pre className="thin-scroll max-h-60 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] leading-[18px] text-muted-foreground">
                    {block.raw}
                  </pre>
                </div>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      {partitioned.visibleText ? (
        <SafeMarkdown
          text={partitioned.visibleText}
          highlight={searchQuery}
          className="t-transcript max-w-[72ch] space-y-2.5 [overflow-wrap:anywhere]"
        />
      ) : null}
    </div>
  );
}

function AuxiliaryGroup({
  items,
  viewMode,
  searchQuery,
  normalizedQuery,
  msgRefs,
}: {
  items: readonly EntryItem[];
  viewMode: "markdown" | "plain";
  searchQuery: string;
  normalizedQuery: string;
  msgRefs: React.MutableRefObject<Map<number, HTMLDivElement>>;
}) {
  const hasSearchHit = useMemo(
    () =>
      Boolean(
        normalizedQuery &&
          items.some((e) => e.msg.text.toLowerCase().includes(normalizedQuery)),
      ),
    [items, normalizedQuery],
  );
  const [open, setOpen] = useState(false);
  const expanded = open || hasSearchHit;

  return (
    <div className="border-y border-border/40">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setOpen((v) => !v)}
        className="flex h-8 w-full items-center justify-between gap-2 text-left text-[11px] text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
      >
        <span className="inline-flex items-center gap-1.5">
          {expanded ? <IconChevronDown size={11} /> : <IconChevronRight size={11} />}
          <span className="num">{fmtInt(items.length)} 条工具 / 系统记录</span>
          {hasSearchHit ? (
            <span className="rounded bg-warning/15 px-1.5 py-0.5 text-[10px] font-medium text-warning">
              命中搜索
            </span>
          ) : null}
        </span>
        <span className="text-[10.5px] opacity-80">{expanded ? "收起" : "展开"}</span>
      </button>
      {expanded ? (
        <div className="divide-y divide-border/35 pb-2">
          {items.map(({ msg, key }) => (
            <div
              key={key}
              ref={(node) => {
                if (node) msgRefs.current.set(key, node);
                else msgRefs.current.delete(key);
              }}
              className="py-2.5"
            >
              <div className="mb-1 flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                <span>{roleLabel(msg.role)}</span>
                {msg.time > 0 ? <span className="num">{fmtFullTime(msg.time)}</span> : null}
              </div>
              <MessageContentBlock
                msg={msg}
                viewMode={viewMode}
                searchQuery={searchQuery}
                normalizedQuery={normalizedQuery}
              />
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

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
  const [childrenOpen, setChildrenOpen] = useState(false);
  const toolbarRef = useRef<HTMLDivElement>(null);

  const [viewMode, setViewMode] = useState<"markdown" | "plain">("markdown");
  const [roleFilter, setRoleFilter] = useState<"all" | "user">("all");
  const [showToc, setShowToc] = useState(true);
  const [searchQuery, setSearchQuery] = useState("");
  const [activeMatchPos, setActiveMatchPos] = useState(0);
  const [copiedCmd, setCopiedCmd] = useState(false);
  const [copiedId, setCopiedId] = useState(false);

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

  const allEntries = useMemo<EntryItem[]>(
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

  const turns = useMemo(() => groupIntoTurns(visibleEntries), [visibleEntries]);

  // Outline shows only cleaned user prompts (never raw XML context or tool noise).
  const outlinePrompts = useMemo(() => {
    const out: { key: number; label: string; promptIndex: number }[] = [];
    let promptIndex = 0;
    for (const { msg, key } of allEntries) {
      if (msg.role !== "user") continue;
      const snippet = cleanPromptSnippet(msg.text, 56);
      if (!snippet) continue;
      promptIndex += 1;
      out.push({ key, label: snippet, promptIndex });
    }
    return out;
  }, [allEntries]);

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

  const handleCopyId = () => {
    navigator.clipboard
      ?.writeText(target.sessionId)
      .then(() => {
        setCopiedId(true);
        window.setTimeout(() => setCopiedId(false), 1800);
      })
      .catch(() => {
        /* ignore */
      });
  };

  const item = target.item;
  const shortId = shortSessionId(target.sessionId);

  const knownParent = useMemo(() => {
    const pid = item?.parentSessionId;
    if (!pid) return null;
    return (
      knownSessions.find(
        (s) =>
          s.sessionId === pid &&
          (s.peerDevice ?? undefined) === (target.peerDevice ?? undefined),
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
  const displayTitle = useMemo(
    () => deriveSessionDisplayTitle(item?.title, target.sessionId, shortId, messages),
    [item?.title, target.sessionId, shortId, messages],
  );

  // Measure sticky toolbar height so outline sticky offset stays exact across wrapping.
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
    !readOnly &&
    target.tool === "kimi-code" &&
    Boolean(item) &&
    (item?.isLocal ?? true) &&
    Boolean(onKimiAction);

  const devLabel =
    target.peerDevice || item?.deviceLabel || (item?.isLocal === false ? "WSL" : "本机");
  const parentTitle =
    item?.parentTitle || knownParent?.title || (item?.parentSessionId ? shortSessionId(item.parentSessionId) : "");
  const parentShort = item?.parentSessionId ? shortSessionId(item.parentSessionId) : "";

  return (
    <div className="space-y-4">
      {/* Calm flat header directly on --background (zero outer well clutter) */}
      <header className="mx-auto w-full max-w-[1016px] space-y-2.5 pt-1">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-muted-foreground">
            {!embedded ? (
              <Button variant="surface" size="sm" onClick={onBack}>
                <IconChevronLeft size={12} />
                <span>返回</span>
              </Button>
            ) : null}
            <ProviderMark tool={target.tool} label={item?.toolLabel ?? target.tool} size={15} />
            <span className="font-medium text-foreground">{item?.toolLabel ?? target.tool}</span>
            {item?.workspaceName ? (
              <>
                <span className="opacity-45">/</span>
                <span className="truncate font-mono text-[11.5px]">{item.workspaceName}</span>
              </>
            ) : null}
            {devLabel !== "本机" ? <span className="tp-tag tp-tag-soft">{devLabel}</span> : null}
            {originMeta ? (
              <span className="tp-tag tp-tag-soft">
                <IconGitBranch size={9} />
                <span>{originMeta.label}</span>
              </span>
            ) : null}
            {item?.archived ? <span className="tp-tag tp-tag-soft">已归档</span> : null}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {preview?.resumeCommand ? (
              <Button
                variant="primary"
                size="md"
                onClick={handleCopyResume}
                title={preview.resumeCommand}
              >
                <IconCopy size={12} />
                <span>{copiedCmd ? "已复制命令" : "复制续聊"}</span>
              </Button>
            ) : null}
            {canManageKimi && item ? (
              <>
                <Button
                  variant="surface"
                  size="md"
                  onClick={() => onKimiAction?.(item.archived ? "unarchive" : "archive", item)}
                >
                  {item.archived ? "取消归档" : "归档"}
                </Button>
                <Button
                  variant="danger"
                  size="md"
                  onClick={() => onKimiAction?.("delete", item)}
                >
                  删除
                </Button>
              </>
            ) : null}
            <Button
              variant="surface"
              size="md"
              onClick={() =>
                onInspectRequests({
                  range: "all",
                  tool: target.tool,
                  device: target.peerDevice
                    ? `peer:${target.peerDevice}`
                    : target.item?.device || "local",
                  session: target.sessionId,
                  sessionScope: target.sessionScope,
                })
              }
            >
              请求日志
            </Button>
          </div>
        </div>

        <Title className="t-detail-title break-words">{displayTitle}</Title>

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
            className="inline-flex max-w-full items-center gap-1.5 rounded-md px-2 py-1 -mx-2 text-[11.5px] font-medium text-primary transition-colors hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
          >
            <IconGitBranch size={12} className="shrink-0" />
            <span className="truncate">
              子代理 · 属于父会话「{parentTitle}」
            </span>
            <span className="shrink-0 font-mono text-[10.5px] opacity-75">{parentShort} →</span>
          </button>
        ) : null}

        <div className="num flex flex-wrap items-center gap-x-3 gap-y-1 text-[11.5px] text-muted-foreground">
          <HoverCard
            className="inline-flex"
            widthClassName="w-[320px] max-w-[92vw]"
            trigger={
              <button
                type="button"
                onClick={handleCopyId}
                className="inline-flex items-center gap-1 rounded font-mono text-[11px] text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
              >
                <span>{shortId}</span>
                {copiedId ? <span className="text-success">已复制</span> : null}
              </button>
            }
            content={
              <div className="space-y-1.5 text-[11px]">
                <div className="font-medium text-foreground">完整会话 ID（点击复制）</div>
                <div className="break-all font-mono text-muted-foreground">{target.sessionId}</div>
                {preview?.sourcePath ? (
                  <div className="break-all border-t border-border/50 pt-1.5 font-mono text-[10px] text-muted-foreground">
                    {preview.sourcePath}
                  </div>
                ) : null}
              </div>
            }
          />
          {item ? (
            item.hostOnly ? (
              <span>宿主会话 · 暂无关联用量</span>
            ) : (
              <>
                <span>{fmtTokensCompact(item.totalTokens)} Token</span>
                <span>
                  {isUnpriced(item) ? "未定价" : fmtMoney(item.costCny, currency, fxRate)}
                  {!isUnpriced(item) && (item.unpricedRequests ?? 0) > 0 ? (
                    <span className="ml-1 opacity-75">
                      （{unpricedNote(item.unpricedRequests ?? 0)}）
                    </span>
                  ) : null}
                </span>
                <span>{fmtInt(item.requests)} 请求</span>
                <span>缓存 {fmtPct(item.cacheHitRate)}</span>
              </>
            )
          ) : null}
          {hasTranscript ? (
            <span>
              已加载 {fmtInt(messages.length)} / {fmtInt(totalCount)} 条消息
            </span>
          ) : null}
        </div>

        {/* Sub-Sessions Disclosure (flat hairline row, zero nested well) */}
        {childTotal > 0 || childrenLoading || childrenError ? (
          <div className="border-t border-border/50 pt-2">
            <button
              type="button"
              aria-expanded={childrenOpen}
              onClick={() => setChildrenOpen((v) => !v)}
              className="flex w-full items-center justify-between gap-2 py-1 text-left text-xs transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
            >
              <span className="inline-flex items-center gap-2 font-medium text-foreground">
                {childrenOpen ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
                <IconGitBranch size={12} className="text-primary" />
                <span className="num">
                  子会话 / 子代理（
                  {childBucket?.hasMore
                    ? `${fmtInt(childSessions.length)} / ${fmtInt(childTotal)}`
                    : fmtInt(childTotal)}
                  ）
                </span>
              </span>
              {childSessions.length > 0 ? (
                <span className="num text-[11px] text-muted-foreground">
                  合计 {fmtTokensCompact(childSessions.reduce((sum, c) => sum + c.totalTokens, 0))} Token
                </span>
              ) : null}
            </button>
            {childrenOpen ? (
              <div className="mt-1 divide-y divide-border/40 border-t border-border/40">
                {childrenError ? (
                  <div
                    role="alert"
                    className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs text-destructive"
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
                  <div className="py-2" role="status" aria-busy="true">
                    <div className="skeleton h-8 w-full rounded" />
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
                      className="grid w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-3 px-1 py-2 text-left text-xs transition-colors hover:bg-foreground/[0.03] disabled:cursor-default sm:grid-cols-[minmax(0,1fr)_82px_86px_92px]"
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        <ProviderMark tool={child.tool} label={child.toolLabel} size={13} />
                        <span className="tp-tag tp-tag-soft shrink-0">{origin.label}</span>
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
                  <div className="num flex items-center justify-between gap-2 py-2 text-[11px] text-muted-foreground">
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
          </div>
        ) : null}
      </header>

      {/* Single sticky reading toolbar */}
      {hasTranscript ? (
        <div
          ref={toolbarRef}
          className="sticky top-14 z-20 mx-auto flex min-h-[44px] w-full max-w-[1016px] flex-wrap items-center justify-between gap-2 border-y border-border/60 bg-[hsl(var(--table-head))] px-3 py-1.5 [.shell-sidebar_&]:top-0"
        >
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative w-56 max-w-full">
              <IconSearch
                size={12}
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
                placeholder="搜索已加载正文…"
                className="h-7 w-full rounded-[var(--control-radius)] border border-border/80 bg-[hsl(var(--control-surface))] pl-7 pr-7 text-xs text-foreground transition-colors placeholder:text-muted-foreground/70 focus-visible:border-primary/75 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/25"
              />
              {searchQuery ? (
                <button
                  type="button"
                  aria-label="清除搜索"
                  onClick={() => setSearchQuery("")}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                >
                  <IconClose size={11} />
                </button>
              ) : null}
            </div>

            {normalizedQuery ? (
              <div className="num flex items-center gap-1.5 text-[11px] text-muted-foreground">
                <span>
                  {matchedIndices.length > 0
                    ? `${activeMatchPos + 1} / ${matchedIndices.length} 处`
                    : "0 命中"}
                </span>
                <Button
                  variant="surface"
                  size="sm"
                  disabled={matchedIndices.length === 0}
                  onClick={() => jumpMatch(-1)}
                >
                  上处
                </Button>
                <Button
                  variant="surface"
                  size="sm"
                  disabled={matchedIndices.length === 0}
                  onClick={() => jumpMatch(1)}
                >
                  下处
                </Button>
              </div>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <SegmentedTabs<"all" | "user">
              ariaLabel="消息角色筛选"
              value={roleFilter}
              onChange={setRoleFilter}
              options={[
                { value: "all", label: "全部" },
                { value: "user", label: "仅提问" },
              ]}
            />
            <SegmentedTabs<"markdown" | "plain">
              ariaLabel="正文显示模式"
              value={viewMode}
              onChange={setViewMode}
              options={[
                { value: "markdown", label: "Markdown" },
                { value: "plain", label: "纯文本" },
              ]}
            />
            {messages.length > 6 ? (
              <Button
                variant="surface"
                size="md"
                onClick={() => bottomRef.current?.scrollIntoView({ behavior: "smooth" })}
              >
                最新
              </Button>
            ) : null}
            {outlinePrompts.length > 0 ? (
              <Button
                variant="surface"
                size="md"
                className="hidden lg:inline-flex"
                onClick={() => setShowToc((v) => !v)}
              >
                {showToc ? "隐藏大纲" : "提问大纲"}
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* Main transcript + transparent prompt outline */}
      <div
        className="tp-session-detail-grid"
        data-toc={hasTranscript && showToc && outlinePrompts.length > 0 ? "true" : undefined}
      >
        <div className="min-w-0 space-y-3">
          {loading ? (
            <div className="tp-well space-y-3 p-6">
              <div className="skeleton h-5 w-1/3" />
              <div className="skeleton h-16 w-full" />
              <div className="skeleton h-20 w-5/6" />
            </div>
          ) : error ? (
            <div role="alert" className="tp-well px-5 py-4 text-xs text-destructive">
              加载失败：{error}
            </div>
          ) : !preview?.available ? (
            <div className="tp-well px-6 py-10 text-center text-xs text-muted-foreground">
              <p className="font-medium text-foreground">当前会话暂不支持正文预览</p>
              <p className="mt-1">
                {preview?.reason === "summary_only_no_transcript"
                  ? "仅检测到会话摘要记录，未找到可读的明文对话日志。"
                  : preview?.reason === "host_only_no_messages"
                    ? "该会话仅存在桌面宿主元数据，暂无可展示的消息正文。"
                    : preview?.reason === "binary_or_unsupported_format"
                      ? "未找到可读的明文日志，TokenPulse 仅索引元数据与用量。"
                      : "未找到对应的本地原始日志文件。"}
              </p>
              {preview?.sourcePath ? (
                <p className="mt-2 break-all font-mono text-[10.5px] opacity-80">
                  {preview.sourcePath}
                </p>
              ) : null}
            </div>
          ) : messages.length === 0 ? (
            <div className="tp-well py-12 text-center text-xs text-muted-foreground">
              日志中未提取到可显示的文本消息
            </div>
          ) : (
            <section className="tp-well divide-y divide-border/50" aria-label="会话正文">
              {hasMoreBefore ? (
                <div className="flex flex-wrap items-center justify-center gap-2 px-6 py-3">
                  {olderError ? (
                    <span role="alert" className="text-xs text-destructive">
                      加载更早消息失败：{olderError}
                    </span>
                  ) : null}
                  <Button
                    variant="surface"
                    size="md"
                    disabled={loadingOlder}
                    onClick={handleLoadOlder}
                  >
                    {loadingOlder
                      ? "正在加载更早消息…"
                      : olderError
                        ? "重试"
                        : `加载更早消息（前方还有 ${fmtInt(startIndex)} 条）`}
                  </Button>
                </div>
              ) : null}

              {turns.map((turn) => {
                // Segment each turn so consecutive tool/system entries fold cleanly.
                const segments: Array<
                  { kind: "msg"; entry: EntryItem } | { kind: "aux"; entries: EntryItem[] }
                > = [];
                for (const entry of turn.items) {
                  if (isAuxiliaryRole(entry.msg.role) && viewMode === "markdown") {
                    const last = segments[segments.length - 1];
                    if (last && last.kind === "aux") last.entries.push(entry);
                    else segments.push({ kind: "aux", entries: [entry] });
                  } else {
                    segments.push({ kind: "msg", entry });
                  }
                }

                return (
                  <article key={turn.id} className="space-y-5 px-5 py-5 sm:px-6">
                    {segments.map((seg, sIdx) => {
                      if (seg.kind === "aux") {
                        return (
                          <AuxiliaryGroup
                            key={`aux:${seg.entries[0]?.key ?? sIdx}`}
                            items={seg.entries}
                            viewMode={viewMode}
                            searchQuery={searchQuery}
                            normalizedQuery={normalizedQuery}
                            msgRefs={msgRefs}
                          />
                        );
                      }
                      const { msg, key: msgKey } = seg.entry;
                      const isUser = msg.role === "user";
                      return (
                        <div
                          key={msgKey}
                          ref={(node) => {
                            if (node) msgRefs.current.set(msgKey, node);
                            else msgRefs.current.delete(msgKey);
                          }}
                          className={
                            isUser
                              ? "space-y-2 border-l-2 border-primary/70 pl-3.5"
                              : "space-y-2"
                          }
                        >
                          <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                            <span
                              className={`inline-flex items-center rounded px-1.5 py-0.5 text-[10.5px] font-semibold leading-4 ${
                                isUser
                                  ? "bg-primary/10 text-primary"
                                  : "bg-foreground/[0.06] text-foreground/80"
                              }`}
                            >
                              {roleLabel(msg.role)}
                            </span>
                            {msg.time > 0 ? (
                              <span className="num text-[10.5px] opacity-80">
                                {fmtFullTime(msg.time)}
                              </span>
                            ) : null}
                          </div>
                          <MessageContentBlock
                            msg={msg}
                            viewMode={viewMode}
                            searchQuery={searchQuery}
                            normalizedQuery={normalizedQuery}
                          />
                        </div>
                      );
                    })}
                  </article>
                );
              })}
              <div ref={bottomRef} />
            </section>
          )}
        </div>

        {/* High-contrast sticky prompt outline well (cleaned user questions only) */}
        {hasTranscript && showToc && outlinePrompts.length > 0 ? (
          <aside className="hidden lg:block" aria-label="提问大纲">
            <div className="tp-well sticky top-[calc(3.5rem+var(--transcript-toolbar,44px)+0.75rem)] p-3 [.shell-sidebar_&]:top-[calc(var(--transcript-toolbar,44px)+0.75rem)]">
              <div className="mb-2 flex items-center justify-between border-b border-border/50 px-1 pb-2 text-[11.5px] font-semibold text-foreground">
                <h2>提问大纲</h2>
                <span className="num rounded bg-foreground/[0.06] px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                  {fmtInt(outlinePrompts.length)} 轮
                </span>
              </div>
              <nav className="thin-scroll max-h-[calc(100dvh-var(--transcript-toolbar,44px)-9rem)] space-y-1 overflow-y-auto overscroll-contain">
                {outlinePrompts.map(({ key, label, promptIndex }) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => {
                      if (roleFilter !== "user" && roleFilter !== "all") setRoleFilter("all");
                      scrollToMessage(key);
                    }}
                    className="flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left text-[11.5px] leading-4 text-foreground/80 transition-colors hover:bg-accent/60 hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                  >
                    <span className="num mt-0.5 shrink-0 font-mono text-[10px] font-medium text-muted-foreground">
                      #{promptIndex}
                    </span>
                    <span className="line-clamp-2 min-w-0 flex-1">{label}</span>
                  </button>
                ))}
              </nav>
            </div>
          </aside>
        ) : null}
      </div>
    </div>
  );
}
