import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  Currency,
  PreviewMessage,
  SessionListItem,
  SessionPreviewResponse,
  UsageFilterParams,
} from "../types";
import { fetchSessionPreview } from "../lib/api";
import {
  fmtFullTime,
  fmtInt,
  fmtMoney,
  fmtPct,
  fmtTokensCompact,
} from "../lib/format";
import { ProviderMark } from "./ProviderMark";
import { SafeMarkdown } from "./SafeMarkdown";
import { IconChevronLeft, IconClose, IconSearch } from "./Icons";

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
  readOnly: boolean;
  embedded?: boolean;
  onBack: () => void;
  onInspectRequests: (patch: Partial<UsageFilterParams>) => void;
  onKimiAction?: (action: "archive" | "unarchive" | "delete", item: SessionListItem) => void;
}

const PAGE_LIMIT = 80;

export function SessionDetailView({
  target,
  currency,
  fxRate,
  readOnly,
  embedded = false,
  onBack,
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
      .catch(() => {
        if (!controller.signal.aborted) {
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
      if (e.key !== "Escape") return;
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
  const totalCount = preview?.totalMessages ?? preview?.messageCount ?? messages.length;
  const canManageKimi =
    !readOnly && target.tool === "kimi-code" && Boolean(item) && (item?.isLocal ?? true) && Boolean(onKimiAction);

  return (
    <div className="space-y-4">
      {/* Header & breadcrumbs */}
      <div className="flex flex-wrap items-start justify-between gap-3 rounded-lg border border-border/70 bg-card/90 px-4 py-3.5 shadow-card">
        <div className="min-w-0 flex-1 space-y-1">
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
            {item?.archived ? (
              <span className="rounded bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground">
                已归档
              </span>
            ) : null}
          </div>

          <h2 className="truncate text-base font-semibold text-foreground">
            {item?.title || target.sessionId}
          </h2>

          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground num">
            <span className="font-mono">ID: {target.sessionId}</span>
            {item ? (
              <>
                <span>·</span>
                <span>{fmtTokensCompact(item.totalTokens)} Token</span>
                <span>·</span>
                <span>{fmtMoney(item.costCny, currency, fxRate)}</span>
                <span>·</span>
                <span>{fmtInt(item.requests)} 请求</span>
                <span>·</span>
                <span>缓存 {fmtPct(item.cacheHitRate)}</span>
              </>
            ) : null}
            <span>·</span>
            <span>
              已加载 {fmtInt(messages.length)} / {fmtInt(totalCount)} 条消息
            </span>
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

      {/* Sticky Controls: stays pinned at top while scrolling through long transcripts */}
      <div className="sticky top-14 z-20 -mx-5 flex flex-wrap items-center justify-between gap-2.5 border-y border-border/70 bg-background/95 px-5 py-2.5 shadow-sm backdrop-blur-md [.shell-sidebar_&]:top-0">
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
              placeholder="在已加载正文中搜索（Enter 跳转）..."
              className="h-8 w-64 rounded-md border border-border/80 bg-card pl-8 pr-7 text-xs text-foreground outline-none transition-colors placeholder:text-muted-foreground/70 focus:border-primary"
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
          <div className="flex items-center gap-1 rounded-md border border-border/70 bg-secondary/35 p-0.5 text-xs">
            <button
              type="button"
              onClick={() => setRoleFilter("all")}
              className={`rounded px-2 py-1 transition-colors ${
                roleFilter === "all"
                  ? "bg-card font-medium text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              全部消息
            </button>
            <button
              type="button"
              onClick={() => setRoleFilter("user")}
              className={`rounded px-2 py-1 transition-colors ${
                roleFilter === "user"
                  ? "bg-card font-medium text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              仅提问
            </button>
          </div>
          <div className="flex items-center gap-1 rounded-md border border-border/70 bg-secondary/35 p-0.5 text-xs">
            <button
              type="button"
              onClick={() => setViewMode("markdown")}
              className={`rounded px-2.5 py-1 transition-colors ${
                viewMode === "markdown"
                  ? "bg-card font-medium text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              安全 Markdown
            </button>
            <button
              type="button"
              onClick={() => setViewMode("plain")}
              className={`rounded px-2.5 py-1 transition-colors ${
                viewMode === "plain"
                  ? "bg-card font-medium text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              纯文本
            </button>
          </div>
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

      {error ? (
        <div className="rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-xs text-destructive">
          加载失败：{error}
        </div>
      ) : null}

      {/* Main transcript + outline */}
      <div className={`grid gap-4 ${showToc ? "lg:grid-cols-[minmax(0,1fr)_240px]" : ""}`}>
        <div className="min-w-0 space-y-3">
          {loading ? (
            <div className="space-y-3">
              <div className="skeleton h-20 w-4/5" />
              <div className="skeleton ml-auto h-24 w-4/5" />
              <div className="skeleton h-20 w-3/4" />
            </div>
          ) : !preview || !preview.available ? (
            <div className="rounded-lg border border-dashed border-border/70 bg-card/60 p-8 text-center text-xs text-muted-foreground">
              <p className="font-medium text-foreground">当前会话暂不支持正文文本预览</p>
              <p className="mt-1">
                {preview?.reason === "binary_or_unsupported_format"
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
            <div className="rounded-lg border border-border/70 bg-card/60 py-14 text-center text-xs text-muted-foreground">
              日志中未提取到可显示的文本消息
            </div>
          ) : (
            <>
              {hasMoreBefore ? (
                <div className="flex justify-center">
                  <button
                    type="button"
                    disabled={loadingOlder}
                    onClick={handleLoadOlder}
                    className="h-8 rounded-md border border-border/80 bg-card px-4 text-xs font-medium text-foreground transition-colors hover:bg-secondary disabled:opacity-50"
                  >
                    {loadingOlder
                      ? "正在加载更早消息..."
                      : `加载更早消息（前方还有 ${fmtInt(startIndex)} 条）`}
                  </button>
                </div>
              ) : null}

              {visibleEntries.map(({ msg, key: msgKey }) => {
                const isUser = msg.role === "user";
                const isHit = normalizedQuery.length > 0 && matchedIndices.includes(msgKey);
                const isActiveHit =
                  isHit && matchedIndices[activeMatchPos] === msgKey;
                return (
                  <div
                    key={msgKey}
                    ref={(node) => {
                      if (node) msgRefs.current.set(msgKey, node);
                      else msgRefs.current.delete(msgKey);
                    }}
                    className={`rounded-lg border px-4 py-3 text-xs transition-colors ${
                      isActiveHit
                        ? "border-warning bg-warning/10"
                        : isUser
                          ? "border-primary/30 bg-primary/[0.08]"
                          : "border-border/70 bg-card/90"
                    }`}
                  >
                    <div className="mb-1.5 flex items-center justify-between gap-2 text-[10px] text-muted-foreground">
                      <div className="flex items-center gap-2">
                        <span className="rounded bg-secondary/70 px-1.5 py-0.5 font-mono text-[10px]">
                          #{msgKey + 1}
                        </span>
                        <span className="font-semibold uppercase tracking-wide text-foreground">
                          {isUser ? "User" : "Assistant"}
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
                );
              })}
              <div ref={bottomRef} />
            </>
          )}
        </div>

        {/* Right sticky message outline */}
        {showToc ? (
          <aside className="hidden lg:block">
            <div className="sticky top-4 rounded-lg border border-border/70 bg-card/85 p-3 shadow-card">
              <div className="mb-2 flex items-center justify-between text-[11px] font-medium text-muted-foreground">
                <span>消息大纲</span>
                <span className="num">{fmtInt(allEntries.length)} 条</span>
              </div>
              {allEntries.length === 0 ? (
                <p className="py-4 text-center text-[11px] text-muted-foreground">暂无消息</p>
              ) : (
                <div className="max-h-[68vh] space-y-1 overflow-y-auto pr-1">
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
                          <span className="mr-1 font-mono text-[10px] opacity-75">#{msgKey + 1}</span>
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
