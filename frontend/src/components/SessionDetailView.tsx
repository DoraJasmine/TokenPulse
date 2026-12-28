import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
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
import {
  computeQuestionHueIndex,
  DEFAULT_READING_PREFS,
  loadReadingPrefs,
  READING_GAP_MAP,
  READING_WIDTH_MAP,
  saveReadingPrefs,
  type ReadingPrefs,
  type ReadingSpacing,
  type ReadingViewMode,
  type ReadingWidth,
} from "../lib/readingPrefs";
import { originTagClass, sessionOriginMeta, shortSessionId } from "../lib/sessionsTree";
import {
  fetchChildSessionsBatch,
  mergeUniqueSessions,
  type SubsessionBucket,
} from "../lib/subsessionLoader";
import { AnimatedCollapse } from "./AnimatedCollapse";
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
import { Input } from "./Input";
import { MiddleTruncate } from "./MiddleTruncate";
import { ProviderMark } from "./ProviderMark";
import { SegmentedTabs } from "./SegmentedControl";
import { SafeMarkdown } from "./SafeMarkdown";
import { Switch } from "./Switch";
import { toast } from "./Toast";
import { hasOpenModal } from "./Modal";
import { SessionTocSidebar, type TocPromptItem } from "./session/SessionTocSidebar";
import {
  SessionPositionRail,
  type PositionRailMarker,
} from "./session/SessionPositionRail";
import {
  IconArrowDown,
  IconArrowUp,
  IconCheck,
  IconChevronDown,
  IconChevronLeft,
  IconChevronRight,
  IconClose,
  IconCopy,
  IconGitBranch,
  IconMaximize,
  IconMinimize,
  IconMoreHorizontal,
  IconPanelLeftClose,
  IconPanelLeftOpen,
  IconRefresh,
  IconSearch,
  IconSessions,
  IconSwarm,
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
const LONG_MSG_THRESHOLD_PX = 560;

interface EntryItem {
  msg: PreviewMessage;
  key: number;
  listIndex: number;
  promptOrdinal?: number;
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

function useIsLongElement(
  ref: React.RefObject<HTMLDivElement | null>,
  depKey: string,
): boolean {
  const [isLong, setIsLong] = useState(false);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) {
      setIsLong(false);
      return undefined;
    }
    const check = () => {
      const next = el.scrollHeight > LONG_MSG_THRESHOLD_PX;
      setIsLong((prev) => (prev === next ? prev : next));
    };
    check();
    const observer = new ResizeObserver(check);
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref, depKey]);

  return isLong;
}

function copyText(text: string, onDone: () => void): void {
  if (!text) return;
  navigator.clipboard
    ?.writeText(text)
    .then(onDone)
    .catch(() => {
      /* ignore clipboard denials */
    });
}

function StepperRow({
  label,
  value,
  display,
  min,
  max,
  step,
  onChange,
}: {
  label: string;
  value: number;
  display: string;
  min: number;
  max: number;
  step: number;
  onChange: (next: number) => void;
}) {
  const clamp = (n: number) =>
    Number(Math.max(min, Math.min(max, n)).toFixed(2));
  return (
    <div className="flex items-center justify-between gap-3 py-1">
      <span className="text-xs text-muted-foreground">{label}</span>
      <div className="flex items-center gap-1">
        <Button
          variant="surface"
          size="sm"
          disabled={value <= min}
          aria-label={`减小${label}`}
          onClick={() => onChange(clamp(value - step))}
          className="w-6 justify-center px-0 font-mono"
        >
          −
        </Button>
        <span className="num w-10 text-center font-mono text-[11px] text-foreground">
          {display}
        </span>
        <Button
          variant="surface"
          size="sm"
          disabled={value >= max}
          aria-label={`增大${label}`}
          onClick={() => onChange(clamp(value + step))}
          className="w-6 justify-center px-0 font-mono"
        >
          +
        </Button>
      </div>
    </div>
  );
}

function MessageContentBlock({
  msg,
  viewMode,
  searchQuery,
  normalizedQuery,
  forceExpand = false,
  fadeSurfaceClass = "from-[hsl(var(--well))] via-[hsl(var(--well)/0.88)]",
}: {
  msg: PreviewMessage;
  viewMode: ReadingViewMode;
  searchQuery: string;
  normalizedQuery: string;
  forceExpand?: boolean;
  fadeSurfaceClass?: string;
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
  const bodySearchHit = useMemo(() => {
    if (!normalizedQuery) return false;
    if (viewMode === "plain" || !partitioned) {
      return msg.text.toLowerCase().includes(normalizedQuery);
    }
    return partitioned.visibleText.toLowerCase().includes(normalizedQuery);
  }, [normalizedQuery, viewMode, partitioned, msg.text]);

  const [contextOpen, setContextOpen] = useState(false);
  const [expandedLong, setExpandedLong] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  const isLong = useIsLongElement(
    bodyRef,
    `${viewMode}:${partitioned?.visibleText ?? msg.text}`,
  );

  const showFullBody = !isLong || expandedLong || forceExpand || bodySearchHit;

  if (viewMode === "plain" || !partitioned) {
    return (
      <div className="space-y-1.5">
        <div className="relative">
          <div ref={bodyRef} className={showFullBody ? "" : "max-h-[480px] overflow-hidden"}>
            <pre className="tp-reading-prose overflow-x-auto whitespace-pre font-mono">
              {msg.text}
            </pre>
          </div>
          {!showFullBody ? (
            <div
              aria-hidden="true"
              className={`pointer-events-none absolute inset-x-0 bottom-0 h-16 bg-gradient-to-t ${fadeSurfaceClass} to-transparent`}
            />
          ) : null}
        </div>
        {isLong && !forceExpand && !bodySearchHit ? (
          <button
            type="button"
            aria-expanded={expandedLong}
            onClick={() => setExpandedLong((v) => !v)}
            className="inline-flex h-6 items-center gap-1 rounded px-2 -mx-2 text-[11px] font-medium text-primary transition-colors hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
          >
            {expandedLong ? <IconChevronDown size={11} /> : <IconChevronRight size={11} />}
            <span>{expandedLong ? "收起长消息" : "展开全文"}</span>
          </button>
        ) : null}
      </div>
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
            className="flex h-7 w-full items-center justify-between gap-2 text-left text-[11px] text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
          >
            <span className="inline-flex min-w-0 items-center gap-1.5 truncate">
              <IconChevronRight
                size={11}
                className={`shrink-0 transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none ${
                  showContext ? "rotate-90" : ""
                }`}
              />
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
          <AnimatedCollapse open={showContext}>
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
          </AnimatedCollapse>
        </div>
      ) : null}

      {partitioned.visibleText ? (
        <div className="space-y-1.5">
          <div className="relative">
            <div ref={bodyRef} className={showFullBody ? "" : "max-h-[480px] overflow-hidden"}>
              <SafeMarkdown
                text={partitioned.visibleText}
                highlight={searchQuery}
                className="tp-reading-prose min-w-0 space-y-2.5 [overflow-wrap:anywhere]"
              />
            </div>
            {!showFullBody ? (
              <div
                aria-hidden="true"
                className={`pointer-events-none absolute inset-x-0 bottom-0 h-16 bg-gradient-to-t ${fadeSurfaceClass} to-transparent`}
              />
            ) : null}
          </div>
          {isLong && !forceExpand && !bodySearchHit ? (
            <button
              type="button"
              aria-expanded={expandedLong}
              onClick={() => setExpandedLong((v) => !v)}
              className="inline-flex h-6 items-center gap-1 rounded px-2 -mx-2 text-[11px] font-medium text-primary transition-colors hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
            >
              {expandedLong ? <IconChevronDown size={11} /> : <IconChevronRight size={11} />}
              <span>{expandedLong ? "收起长消息" : "展开全文"}</span>
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function UserMessageCard({
  entry,
  viewMode,
  searchQuery,
  normalizedQuery,
  forceExpand,
  globalExpand,
  registerRef,
}: {
  entry: EntryItem;
  viewMode: ReadingViewMode;
  searchQuery: string;
  normalizedQuery: string;
  forceExpand: boolean;
  globalExpand: { expanded: boolean; epoch: number };
  registerRef: (key: number, node: HTMLDivElement | null) => void;
}) {
  const { msg, key, promptOrdinal } = entry;
  const [expanded, setExpanded] = useState(true);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (globalExpand.epoch === 0) return;
    setExpanded(globalExpand.expanded);
  }, [globalExpand.epoch, globalExpand.expanded]);

  const hasSearchHit = useMemo(
    () => Boolean(normalizedQuery && msg.text.toLowerCase().includes(normalizedQuery)),
    [msg.text, normalizedQuery],
  );
  const showExpanded = expanded || forceExpand || hasSearchHit;
  const previewLine = useMemo(() => cleanPromptSnippet(msg.text, 96) || "（用户消息）", [msg.text]);
  const copyPayload = useMemo(() => {
    const { visibleText } = partitionSessionContext(msg.text);
    return (visibleText || msg.text).trim();
  }, [msg.text]);
  const hue = promptOrdinal != null ? computeQuestionHueIndex(promptOrdinal - 1) : 0;

  return (
    <div
      ref={(node) => registerRef(key, node)}
      className="tp-session-msg min-w-0 scroll-mt-4"
    >
      {!showExpanded ? (
        <button
          type="button"
          onClick={() => setExpanded(true)}
          title="展开此提问"
          className="flex w-full items-center gap-2 rounded-[10px] border border-border/55 bg-[hsl(var(--well-sub)/0.55)] px-3.5 py-2 text-left text-[12.5px] text-foreground/85 transition-colors hover:bg-[hsl(var(--well-sub))] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
        >
          {promptOrdinal != null ? (
            <span
              data-q-hue={hue}
              className="tp-q-badge num inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-full px-1 font-mono text-[10px] font-medium"
            >
              {promptOrdinal}
            </span>
          ) : null}
          <IconChevronRight size={12} className="shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate">{previewLine}</span>
          {msg.time > 0 ? (
            <span className="num shrink-0 text-[10.5px] text-muted-foreground">
              {fmtShortTime(msg.time)}
            </span>
          ) : null}
        </button>
      ) : (
        <div className="rounded-[10px] border border-border/55 bg-[hsl(var(--well-sub)/0.52)] px-4 py-3">
          <div className="mb-2 flex flex-wrap items-center gap-2">
            {promptOrdinal != null ? (
              <span
                data-q-hue={hue}
                title={`第 ${promptOrdinal} 个提问`}
                className="tp-q-badge num inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-full px-1 font-mono text-[10px] font-medium"
              >
                {promptOrdinal}
              </span>
            ) : null}
            <span className="text-[11.5px] font-semibold text-foreground/90">你</span>
            {msg.time > 0 ? (
              <span className="num text-[11px] text-muted-foreground">
                {fmtFullTime(msg.time)}
              </span>
            ) : null}
            <div className="ml-auto flex items-center gap-1">
              <button
                type="button"
                onClick={() =>
                  copyText(copyPayload, () => {
                    setCopied(true);
                    window.setTimeout(() => setCopied(false), 1500);
                  })
                }
                className="inline-flex h-6 items-center gap-1 rounded-md border border-border/60 bg-[hsl(var(--well)/0.75)] px-2 text-[11px] text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                title="复制提问内容"
              >
                {copied ? (
                  <>
                    <IconCheck size={11} className="text-success" />
                    <span>已复制</span>
                  </>
                ) : (
                  <>
                    <IconCopy size={11} />
                    <span>复制</span>
                  </>
                )}
              </button>
              <button
                type="button"
                onClick={() => setExpanded(false)}
                className="inline-flex h-6 items-center gap-1 rounded-md border border-border/60 bg-[hsl(var(--well)/0.75)] px-2 text-[11px] text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                title="折叠此提问"
              >
                <IconChevronDown size={11} />
                <span>折叠</span>
              </button>
            </div>
          </div>
          <MessageContentBlock
            msg={msg}
            viewMode={viewMode}
            searchQuery={searchQuery}
            normalizedQuery={normalizedQuery}
            forceExpand={forceExpand}
            fadeSurfaceClass="from-[hsl(var(--well-sub))] via-[hsl(var(--well-sub)/0.85)]"
          />
        </div>
      )}
    </div>
  );
}

function AssistantMessageRow({
  entry,
  toolId,
  toolLabel,
  viewMode,
  searchQuery,
  normalizedQuery,
  forceExpand,
  globalExpand,
  registerRef,
}: {
  entry: EntryItem;
  toolId: string;
  toolLabel: string;
  viewMode: ReadingViewMode;
  searchQuery: string;
  normalizedQuery: string;
  forceExpand: boolean;
  globalExpand: { expanded: boolean; epoch: number };
  registerRef: (key: number, node: HTMLDivElement | null) => void;
}) {
  const { msg, key } = entry;
  const [expanded, setExpanded] = useState(true);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (globalExpand.epoch === 0) return;
    setExpanded(globalExpand.expanded);
  }, [globalExpand.epoch, globalExpand.expanded]);

  const hasSearchHit = useMemo(
    () => Boolean(normalizedQuery && msg.text.toLowerCase().includes(normalizedQuery)),
    [msg.text, normalizedQuery],
  );
  const showExpanded = expanded || forceExpand || hasSearchHit;
  const previewLine = useMemo(() => {
    const raw = msg.text.replace(/\s+/g, " ").trim();
    return raw.length > 120 ? `${raw.slice(0, 120)}…` : raw || "（回复内容）";
  }, [msg.text]);

  return (
    <div
      ref={(node) => registerRef(key, node)}
      className="tp-reply-card tp-session-msg flex min-w-0 items-start gap-3 scroll-mt-4"
    >
      <div className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-[hsl(var(--well-sub))]">
        <ProviderMark tool={toolId} label={toolLabel} size={15} />
      </div>
      <div className="min-w-0 flex-1">
        <div className="mb-1.5 flex items-center gap-2">
          <button
            type="button"
            aria-expanded={showExpanded}
            aria-label={showExpanded ? "折叠此回复" : "展开此回复"}
            onClick={() => setExpanded((v) => !v)}
            className="inline-flex h-5 w-5 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
          >
            {showExpanded ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
          </button>
          <span className="text-[12.5px] font-semibold text-foreground">{toolLabel}</span>
          {msg.time > 0 ? (
            <span className="num text-[11px] text-muted-foreground">
              {fmtFullTime(msg.time)}
            </span>
          ) : null}
          <button
            type="button"
            onClick={() =>
              copyText(msg.text.trim(), () => {
                setCopied(true);
                window.setTimeout(() => setCopied(false), 1500);
              })
            }
            aria-label={copied ? "已复制" : "复制回复"}
            title={copied ? "已复制" : "复制回复"}
            className="tp-reply-copy ml-auto inline-flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
          >
            {copied ? <IconCheck size={12} className="text-success" /> : <IconCopy size={12} />}
          </button>
        </div>
        {!showExpanded ? (
          <button
            type="button"
            onClick={() => setExpanded(true)}
            className="block w-full rounded-md bg-[hsl(var(--well-sub)/0.55)] px-3 py-2 text-left text-xs text-foreground/80 transition-colors hover:bg-[hsl(var(--well-sub))] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
          >
            <span className="line-clamp-2">{previewLine}</span>
          </button>
        ) : (
          <MessageContentBlock
            msg={msg}
            viewMode={viewMode}
            searchQuery={searchQuery}
            normalizedQuery={normalizedQuery}
            forceExpand={forceExpand}
          />
        )}
      </div>
    </div>
  );
}

function AuxiliaryGroup({
  items,
  viewMode,
  searchQuery,
  normalizedQuery,
  registerRef,
}: {
  items: readonly EntryItem[];
  viewMode: ReadingViewMode;
  searchQuery: string;
  normalizedQuery: string;
  registerRef: (key: number, node: HTMLDivElement | null) => void;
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
    <div className="pl-9">
      <div className="border-y border-border/45">
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setOpen((v) => !v)}
          className="flex h-7 w-full items-center justify-between gap-2 text-left text-[11px] text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
        >
          <span className="inline-flex items-center gap-1.5">
            <IconChevronRight
              size={11}
              className={`shrink-0 transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none ${
                expanded ? "rotate-90" : ""
              }`}
            />
            <span className="num">{fmtInt(items.length)} 条工具 / 系统记录</span>
            {hasSearchHit ? (
              <span className="rounded bg-warning/15 px-1.5 py-0.5 text-[10px] font-medium text-warning">
                命中搜索
              </span>
            ) : null}
          </span>
          <span className="text-[10.5px] opacity-80">{expanded ? "收起" : "展开"}</span>
        </button>
        <AnimatedCollapse open={expanded}>
          <div className="divide-y divide-border/35 pb-2">
            {items.map(({ msg, key }) => (
              <div
                key={key}
                ref={(node) => registerRef(key, node)}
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
        </AnimatedCollapse>
      </div>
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
  const [loadingAll, setLoadingAll] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [olderError, setOlderError] = useState<string | null>(null);

  const [childBucket, setChildBucket] = useState<SubsessionBucket | null>(null);
  const [childrenLoading, setChildrenLoading] = useState(false);
  const [childrenLoadingMore, setChildrenLoadingMore] = useState(false);
  const [childrenError, setChildrenError] = useState<string | null>(null);
  const [childrenRetrySeq, setChildrenRetrySeq] = useState(0);

  const [readingPrefs, setReadingPrefs] = useState<ReadingPrefs>(loadReadingPrefs);
  const [activeView, setActiveView] = useState<"messages" | "summary">("messages");
  const [focusMode, setFocusMode] = useState(false);
  const [tocOpenWide, setTocOpenWide] = useState(true);
  const [tocDrawerOpen, setTocDrawerOpen] = useState(false);
  const [findOpen, setFindOpen] = useState(false);
  const [aaOpen, setAaOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [activeMatchPos, setActiveMatchPos] = useState(0);
  const [activePromptKey, setActivePromptKey] = useState<number | null>(null);
  const [forceExpandedKeys, setForceExpandedKeys] = useState<Set<number>>(() => new Set());
  const [globalExpand, setGlobalExpand] = useState({ expanded: true, epoch: 0 });
  const [scrollPct, setScrollPct] = useState(0);
  const [showJumpUp, setShowJumpUp] = useState(false);
  const [showJumpDown, setShowJumpDown] = useState(false);
  const [copiedCmd, setCopiedCmd] = useState(false);
  const [copiedId, setCopiedId] = useState(false);

  const viewportRef = useRef<HTMLDivElement>(null);
  const msgRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  const findInputRef = useRef<HTMLInputElement>(null);
  const findButtonRef = useRef<HTMLButtonElement>(null);
  const aaRef = useRef<HTMLDivElement>(null);
  const aaButtonRef = useRef<HTMLButtonElement>(null);
  const moreRef = useRef<HTMLDivElement>(null);
  const moreButtonRef = useRef<HTMLButtonElement>(null);
  const drawerBtnRef = useRef<HTMLButtonElement>(null);
  const drawerCloseRef = useRef<HTMLButtonElement>(null);
  const olderAbortRef = useRef<AbortController | null>(null);
  const loadAllAbortRef = useRef<AbortController | null>(null);
  const pendingPrependAnchorRef = useRef<{ height: number; top: number } | null>(null);
  const pendingScrollKeyRef = useRef<number | null>(null);

  const registerMsgRef = useCallback((key: number, node: HTMLDivElement | null) => {
    if (node) msgRefs.current.set(key, node);
    else msgRefs.current.delete(key);
  }, []);

  useEffect(() => {
    saveReadingPrefs(readingPrefs);
  }, [readingPrefs]);

  useEffect(() => {
    olderAbortRef.current?.abort();
    olderAbortRef.current = null;
    loadAllAbortRef.current?.abort();
    loadAllAbortRef.current = null;
    setLoadingOlder(false);
    setLoadingAll(false);
    setFocusMode(false);
    setTocDrawerOpen(false);
    setFindOpen(false);
    setAaOpen(false);
    setMoreOpen(false);
    setSearchQuery("");
    setActiveView("messages");
    setActivePromptKey(null);
    setForceExpandedKeys(new Set());
    setGlobalExpand({ expanded: true, epoch: 0 });
    pendingPrependAnchorRef.current = null;
    pendingScrollKeyRef.current = null;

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
      loadAllAbortRef.current?.abort();
    };
  }, [target.tool, target.sessionId, target.sessionScope, target.peerDevice]);

  const handleLoadOlder = useCallback(() => {
    if (loadingOlder || loadingAll || !hasMoreBefore || startIndex <= 0) return;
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
        const vp = viewportRef.current;
        if (vp) {
          pendingPrependAnchorRef.current = { height: vp.scrollHeight, top: vp.scrollTop };
        }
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
    loadingAll,
    hasMoreBefore,
    startIndex,
    target.tool,
    target.sessionId,
    target.sessionScope,
    target.peerDevice,
  ]);

  const handleToggleLoadAll = useCallback(async () => {
    if (loadingAll) {
      loadAllAbortRef.current?.abort("user-stop");
      loadAllAbortRef.current = null;
      setLoadingAll(false);
      return;
    }
    if (!hasMoreBefore || startIndex <= 0) return;
    olderAbortRef.current?.abort();
    const controller = new AbortController();
    loadAllAbortRef.current = controller;
    setLoadingAll(true);
    setOlderError(null);

    const fetchedPages: PreviewMessage[][] = [];
    let cursor: number = startIndex;
    let more: boolean = hasMoreBefore;
    try {
      while (more && cursor > 0 && !controller.signal.aborted) {
        const res = await fetchSessionPreview(target.tool, target.sessionId, {
          limit: PAGE_LIMIT,
          before: cursor,
          sessionScope: target.sessionScope,
          peerDevice: target.peerDevice,
          signal: controller.signal,
        });
        if (controller.signal.aborted) break;
        const nextStart = res.startIndex ?? 0;
        const nextMore = Boolean(res.hasMoreBefore) && nextStart < cursor && res.messages.length > 0;
        if (res.messages.length > 0) {
          fetchedPages.push(res.messages);
        }
        cursor = nextStart;
        more = nextMore;
      }
    } catch (err: unknown) {
      if (!controller.signal.aborted) {
        setOlderError(err instanceof Error && err.message ? err.message : "加载全部消息失败");
      }
    } finally {
      const userStopped = controller.signal.aborted && controller.signal.reason === "user-stop";
      if ((!controller.signal.aborted || userStopped) && fetchedPages.length > 0) {
        const vp = viewportRef.current;
        if (vp) {
          pendingPrependAnchorRef.current = { height: vp.scrollHeight, top: vp.scrollTop };
        }
        fetchedPages.reverse();
        const prepended: PreviewMessage[] = [];
        for (const page of fetchedPages) {
          for (const msg of page) {
            prepended.push(msg);
          }
        }
        setMessages((prev) => [...prepended, ...prev]);
        setStartIndex(cursor);
        setHasMoreBefore(more);
      } else if (!controller.signal.aborted && (cursor !== startIndex || more !== hasMoreBefore)) {
        setStartIndex(cursor);
        setHasMoreBefore(more);
      }
      if (loadAllAbortRef.current === controller) {
        loadAllAbortRef.current = null;
        setLoadingAll(false);
      }
    }
  }, [
    loadingAll,
    hasMoreBefore,
    startIndex,
    target.tool,
    target.sessionId,
    target.sessionScope,
    target.peerDevice,
  ]);

  // Preserve reading position when older messages are prepended above the viewport.
  useLayoutEffect(() => {
    const anchor = pendingPrependAnchorRef.current;
    const vp = viewportRef.current;
    if (!anchor || !vp) return;
    pendingPrependAnchorRef.current = null;
    const delta = vp.scrollHeight - anchor.height;
    if (delta > 0) {
      vp.scrollTop = anchor.top + delta;
    }
  }, [messages]);

  const allEntries = useMemo<EntryItem[]>(() => {
    let promptOrdinal = 0;
    return messages.map((msg, listIndex) => {
      const key = msg.index ?? startIndex + listIndex;
      if (msg.role === "user" && cleanPromptSnippet(msg.text, 56)) {
        promptOrdinal += 1;
        return { msg, key, listIndex, promptOrdinal };
      }
      return { msg, key, listIndex };
    });
  }, [messages, startIndex]);

  const outlinePrompts = useMemo<TocPromptItem[]>(() => {
    const out: TocPromptItem[] = [];
    for (const entry of allEntries) {
      if (entry.msg.role !== "user" || entry.promptOrdinal == null) continue;
      out.push({
        key: entry.key,
        promptIndex: entry.promptOrdinal,
        label: cleanPromptSnippet(entry.msg.text, 64),
        timeText: entry.msg.time > 0 ? fmtShortTime(entry.msg.time) : "",
      });
    }
    return out;
  }, [allEntries]);

  const entryKeyToListIndex = useMemo(() => {
    const map = new Map<number, number>();
    for (const entry of allEntries) map.set(entry.key, entry.listIndex);
    return map;
  }, [allEntries]);

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const matchedEntries = useMemo(() => {
    if (!normalizedQuery) return [];
    return allEntries.filter(({ msg }) => msg.text.toLowerCase().includes(normalizedQuery));
  }, [allEntries, normalizedQuery]);

  const segments = useMemo(() => {
    const out: Array<{ kind: "msg"; entry: EntryItem } | { kind: "aux"; entries: EntryItem[] }> = [];
    for (const entry of allEntries) {
      if (isAuxiliaryRole(entry.msg.role) && readingPrefs.viewMode === "markdown") {
        const last = out[out.length - 1];
        if (last && last.kind === "aux") last.entries.push(entry);
        else out.push({ kind: "aux", entries: [entry] });
      } else {
        out.push({ kind: "msg", entry });
      }
    }
    return out;
  }, [allEntries, readingPrefs.viewMode]);

  const railMarkers = useMemo<PositionRailMarker[]>(() => {
    if (allEntries.length === 0) return [];
    const denom = Math.max(1, allEntries.length - 1);
    return outlinePrompts.map((p) => {
      const idx = entryKeyToListIndex.get(p.key) ?? 0;
      return {
        key: p.key,
        promptIndex: p.promptIndex,
        percent: (idx / denom) * 100,
        label: p.label,
        timeText: p.timeText,
      };
    });
  }, [allEntries.length, outlinePrompts, entryKeyToListIndex]);

  const searchHitPercents = useMemo(() => {
    if (allEntries.length === 0 || matchedEntries.length === 0) return [];
    const denom = Math.max(1, allEntries.length - 1);
    return matchedEntries.map((e) => (e.listIndex / denom) * 100);
  }, [allEntries.length, matchedEntries]);

  const activeSearchPercent = useMemo(() => {
    if (allEntries.length === 0 || matchedEntries.length === 0) return null;
    const active = matchedEntries[activeMatchPos];
    if (!active) return null;
    return (active.listIndex / Math.max(1, allEntries.length - 1)) * 100;
  }, [allEntries.length, matchedEntries, activeMatchPos]);

  const scrollToMessage = useCallback((msgKey: number, switchToMessages = false) => {
    if (switchToMessages) setActiveView("messages");
    setActivePromptKey(msgKey);
    setForceExpandedKeys((prev) => {
      if (prev.has(msgKey)) return prev;
      const next = new Set(prev);
      next.add(msgKey);
      return next;
    });
    pendingScrollKeyRef.current = msgKey;
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (pendingScrollKeyRef.current !== msgKey) return;
        pendingScrollKeyRef.current = null;
        const vp = viewportRef.current;
        const el = msgRefs.current.get(msgKey);
        if (!vp || !el) return;
        const vpRect = vp.getBoundingClientRect();
        const elRect = el.getBoundingClientRect();
        const nextTop = vp.scrollTop + (elRect.top - vpRect.top) - 12;
        const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
        vp.scrollTo({ top: Math.max(0, nextTop), behavior: reduced ? "auto" : "smooth" });
      });
    });
  }, []);

  useEffect(() => {
    setActiveMatchPos(0);
    if (normalizedQuery && matchedEntries.length > 0 && activeView === "messages") {
      scrollToMessage(matchedEntries[0]!.key);
    }
  }, [normalizedQuery, matchedEntries, activeView, scrollToMessage]);

  const jumpMatch = (delta: number) => {
    if (matchedEntries.length === 0) return;
    const nextPos = (activeMatchPos + delta + matchedEntries.length) % matchedEntries.length;
    setActiveMatchPos(nextPos);
    scrollToMessage(matchedEntries[nextPos]!.key);
  };

  const handleJumpPercent = useCallback((percent: number) => {
    const vp = viewportRef.current;
    if (!vp) return;
    const maxScroll = Math.max(0, vp.scrollHeight - vp.clientHeight);
    vp.scrollTo({ top: (Math.max(0, Math.min(100, percent)) / 100) * maxScroll });
  }, []);

  const hasTranscript = Boolean(preview?.available && messages.length > 0);

  // Track inner viewport scroll percent, jump button visibility, and active prompt scroll-spy.
  useEffect(() => {
    const vp = viewportRef.current;
    if (!vp || !hasTranscript || activeView !== "messages") {
      setShowJumpUp(false);
      setShowJumpDown(false);
      setScrollPct(0);
      return undefined;
    }

    let rafId = 0;
    const syncScroll = () => {
      rafId = 0;
      const maxScroll = Math.max(0, vp.scrollHeight - vp.clientHeight);
      setScrollPct(maxScroll > 0 ? (vp.scrollTop / maxScroll) * 100 : 0);
      setShowJumpUp(vp.scrollTop > 180);
      setShowJumpDown(maxScroll - vp.scrollTop > 180);

      if (outlinePrompts.length > 0) {
        const vpTop = vp.getBoundingClientRect().top;
        const threshold = vpTop + 48;
        let candidate = outlinePrompts[0]!.key;
        for (const prompt of outlinePrompts) {
          const el = msgRefs.current.get(prompt.key);
          if (!el) continue;
          if (el.getBoundingClientRect().top <= threshold) {
            candidate = prompt.key;
          } else {
            break;
          }
        }
        setActivePromptKey((prev) => (prev === candidate ? prev : candidate));
      }
    };

    const schedule = () => {
      if (rafId) return;
      rafId = requestAnimationFrame(syncScroll);
    };

    syncScroll();
    vp.addEventListener("scroll", schedule, { passive: true });
    const ro = new ResizeObserver(schedule);
    ro.observe(vp);
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      vp.removeEventListener("scroll", schedule);
      ro.disconnect();
    };
  }, [hasTranscript, activeView, outlinePrompts, segments.length]);

  // Outside click dismiss for Aa and More popovers.
  useEffect(() => {
    if (!aaOpen && !moreOpen) return undefined;
    const onPointerDown = (e: MouseEvent) => {
      const node = e.target as Node;
      if (aaOpen && aaRef.current && !aaRef.current.contains(node)) setAaOpen(false);
      if (moreOpen && moreRef.current && !moreRef.current.contains(node)) setMoreOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  }, [aaOpen, moreOpen]);

  // Narrow-viewport drawer focus management.
  useEffect(() => {
    if (tocDrawerOpen) {
      drawerCloseRef.current?.focus();
    }
  }, [tocDrawerOpen]);

  // Unified keyboard shortcuts: Ctrl/Cmd+F search, layered Escape.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || hasOpenModal()) return;
      if (
        (e.ctrlKey || e.metaKey) &&
        !e.altKey &&
        !e.shiftKey &&
        e.key.toLowerCase() === "f" &&
        hasTranscript
      ) {
        e.preventDefault();
        setActiveView("messages");
        setFindOpen(true);
        requestAnimationFrame(() => {
          findInputRef.current?.focus();
          findInputRef.current?.select();
        });
        return;
      }

      if (e.key !== "Escape") return;
      if (aaOpen) {
        e.preventDefault();
        setAaOpen(false);
        aaButtonRef.current?.focus();
        return;
      }
      if (moreOpen) {
        e.preventDefault();
        setMoreOpen(false);
        moreButtonRef.current?.focus();
        return;
      }
      if (tocDrawerOpen) {
        e.preventDefault();
        setTocDrawerOpen(false);
        drawerBtnRef.current?.focus();
        return;
      }
      if (findOpen) {
        e.preventDefault();
        setFindOpen(false);
        setSearchQuery("");
        findButtonRef.current?.focus();
        return;
      }
      if (focusMode) {
        e.preventDefault();
        setFocusMode(false);
        return;
      }
      if (embedded) return;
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
  }, [hasTranscript, aaOpen, moreOpen, tocDrawerOpen, findOpen, focusMode, embedded, onBack]);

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
  const displayTitle = useMemo(
    () => deriveSessionDisplayTitle(item?.title, target.sessionId, shortId, messages),
    [item?.title, target.sessionId, shortId, messages],
  );
  const toolLabel = item?.toolLabel ?? target.tool;
  const devLabel =
    target.peerDevice || item?.deviceLabel || (item?.isLocal === false ? "WSL" : "本机");
  const parentTitle =
    item?.parentTitle ||
    knownParent?.title ||
    (item?.parentSessionId ? shortSessionId(item.parentSessionId) : "");
  const parentShort = item?.parentSessionId ? shortSessionId(item.parentSessionId) : "";
  const canManageKimi =
    !readOnly &&
    target.tool === "kimi-code" &&
    Boolean(item) &&
    (item?.isLocal ?? true) &&
    Boolean(onKimiAction);

  const activePromptIdx = useMemo(() => {
    if (outlinePrompts.length === 0) return -1;
    if (activePromptKey == null) return 0;
    const found = outlinePrompts.findIndex((p) => p.key === activePromptKey);
    return found === -1 ? 0 : found;
  }, [outlinePrompts, activePromptKey]);
  const activePrompt = activePromptIdx >= 0 ? outlinePrompts[activePromptIdx] : null;

  const progressPct =
    totalCount > 0 ? Math.min(100, Math.round((messages.length / totalCount) * 100)) : 100;

  const workbenchStyle = {
    "--reading-size": `${readingPrefs.size}px`,
    "--reading-leading": String(readingPrefs.leading),
    "--reading-code": `${readingPrefs.code}px`,
    "--reading-width": READING_WIDTH_MAP[readingPrefs.width],
    "--reading-gap": READING_GAP_MAP[readingPrefs.spacing],
  } as CSSProperties;

  return (
    <div
      className="tp-session-workbench relative flex h-full min-h-0 flex-col overflow-hidden"
      data-focus={focusMode ? "true" : undefined}
      data-wrap={readingPrefs.wrap ? "true" : undefined}
      style={workbenchStyle}
    >
      {/* Slim single-row workbench header (~44px) */}
      <header className="flex min-h-[44px] shrink-0 items-center justify-between gap-2 border-b border-border/60 bg-[hsl(var(--well))] px-3 py-1">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          {!embedded && !focusMode ? (
            <button
              type="button"
              onClick={onBack}
              aria-label="返回会话列表"
              title="返回会话列表 (Esc)"
              className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
            >
              <IconChevronLeft size={15} />
            </button>
          ) : null}

          <ProviderMark tool={target.tool} label={toolLabel} size={15} />
          {!focusMode ? (
            <>
              <span className="hidden shrink-0 text-xs text-muted-foreground sm:inline">
                {toolLabel}
              </span>
              <span className="hidden shrink-0 text-xs text-muted-foreground/45 sm:inline">/</span>
              {item?.workspaceName ? (
                <>
                  <MiddleTruncate
                    text={item.workspaceName}
                    maxChars={24}
                    className="hidden max-w-[160px] shrink-0 font-mono text-[11.5px] text-muted-foreground lg:inline"
                  />
                  <span className="hidden shrink-0 text-xs text-muted-foreground/45 lg:inline">
                    /
                  </span>
                </>
              ) : null}
            </>
          ) : null}

          <h1
            title={displayTitle}
            className="min-w-0 truncate text-[13px] font-semibold text-foreground"
          >
            {displayTitle}
          </h1>

          {hasTranscript && (hasMoreBefore || loadingAll) ? (
            <button
              type="button"
              onClick={handleToggleLoadAll}
              title={loadingAll ? "点击中止加载" : "点击加载全部历史消息"}
              className="num inline-flex h-6 shrink-0 items-center gap-1 rounded-md bg-[hsl(var(--well-sub))] px-2 font-mono text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
            >
              {loadingAll ? <IconRefresh size={11} className="icon-spin text-primary" /> : null}
              <span>
                {fmtInt(messages.length)}/{fmtInt(totalCount)}
              </span>
              {loadingAll ? <span className="text-primary">中止</span> : null}
            </button>
          ) : hasTranscript ? (
            <span className="num hidden shrink-0 rounded-md bg-[hsl(var(--well-sub))] px-1.5 py-0.5 font-mono text-[10.5px] text-muted-foreground md:inline">
              {fmtInt(totalCount)}
            </span>
          ) : null}

          {!focusMode && devLabel !== "本机" ? (
            <span className="tp-tag tp-tag-soft hidden shrink-0 xl:inline-flex">{devLabel}</span>
          ) : null}
          {!focusMode && originMeta ? (
            <span className={`tp-tag ${originTagClass(originMeta.tone)} hidden shrink-0 xl:inline-flex`}>
              {originMeta.tone === "swarm" ? (
                <IconSwarm size={11} className="shrink-0" />
              ) : (
                <IconGitBranch size={9} />
              )}
              <span>{originMeta.label}</span>
            </span>
          ) : null}
          {!focusMode && item?.archived ? (
            <span className="tp-tag tp-tag-soft hidden shrink-0 md:inline-flex">已归档</span>
          ) : null}
        </div>

        {/* Right workbench toolbar controls */}
        <div className="flex shrink-0 items-center gap-1">
          {!focusMode && hasTranscript ? (
            <SegmentedTabs<"messages" | "summary">
              ariaLabel="阅读视图"
              value={activeView}
              onChange={(next) => {
                setActiveView(next);
                if (next !== "messages") setFindOpen(false);
              }}
              options={[
                { value: "messages", label: "消息" },
                { value: "summary", label: "提问汇总" },
              ]}
            />
          ) : null}

          {hasTranscript && activeView === "messages" ? (
            <button
              ref={findButtonRef}
              type="button"
              aria-expanded={findOpen}
              aria-label="搜索当前对话"
              title="搜索当前对话 (Ctrl+F)"
              onClick={() => {
                if (findOpen) {
                  setFindOpen(false);
                  setSearchQuery("");
                } else {
                  setFindOpen(true);
                  requestAnimationFrame(() => {
                    findInputRef.current?.focus();
                    findInputRef.current?.select();
                  });
                }
              }}
              className={`inline-flex h-7 w-7 items-center justify-center rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 ${
                findOpen
                  ? "bg-primary/15 text-primary"
                  : "text-muted-foreground hover:bg-secondary hover:text-foreground"
              }`}
            >
              <IconSearch size={14} />
            </button>
          ) : null}

          {hasTranscript && activeView === "messages" && outlinePrompts.length > 0 ? (
            <>
              <button
                type="button"
                aria-expanded={tocOpenWide}
                aria-label="提问目录"
                title={`提问目录 · ${outlinePrompts.length}`}
                onClick={() => setTocOpenWide((v) => !v)}
                className={`tp-sdetail-toc-toggle-wide h-7 items-center gap-1 rounded-md px-2 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 ${
                  tocOpenWide
                    ? "bg-primary/15 font-medium text-primary"
                    : "text-muted-foreground hover:bg-secondary hover:text-foreground"
                }`}
              >
                {tocOpenWide ? <IconPanelLeftClose size={14} /> : <IconPanelLeftOpen size={14} />}
                <span className="num font-mono text-[11px]">{outlinePrompts.length}</span>
              </button>
              <button
                ref={drawerBtnRef}
                type="button"
                aria-expanded={tocDrawerOpen}
                aria-controls="session-toc-drawer"
                aria-label="提问目录"
                title={`提问目录 · ${outlinePrompts.length}`}
                onClick={() => setTocDrawerOpen(true)}
                className="tp-sdetail-toc-toggle-narrow h-7 items-center gap-1 rounded-md px-2 text-xs text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
              >
                <IconPanelLeftOpen size={14} />
                <span className="num font-mono text-[11px]">{outlinePrompts.length}</span>
              </button>
            </>
          ) : null}

          {hasTranscript && activeView === "messages" ? (
            <div ref={aaRef} className="relative">
              <button
                ref={aaButtonRef}
                type="button"
                aria-expanded={aaOpen}
                aria-label="阅读设置"
                title="阅读排版设置"
                onClick={() => {
                  setMoreOpen(false);
                  setAaOpen((v) => !v);
                }}
                className={`inline-flex h-7 items-center justify-center rounded-md px-2 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 ${
                  aaOpen
                    ? "bg-primary/15 text-primary"
                    : "text-muted-foreground hover:bg-secondary hover:text-foreground"
                }`}
              >
                Aa
              </button>
              {aaOpen ? (
                <div className="tp-popover-panel origin-top-right absolute right-0 top-full z-[60] mt-2 w-[272px] max-w-[calc(100vw-2rem)] rounded-[var(--radius)] border border-border bg-popover p-3.5 text-xs text-popover-foreground shadow-[var(--shadow-panel)]">
                  <div className="mb-2.5 flex items-center justify-between border-b border-border/50 pb-2">
                    <span className="font-semibold text-foreground">阅读设置</span>
                    <button
                      type="button"
                      onClick={() => setReadingPrefs(DEFAULT_READING_PREFS)}
                      className="rounded px-1 text-[11px] text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                    >
                      恢复默认
                    </button>
                  </div>
                  <div className="space-y-2.5">
                    <div className="space-y-1">
                      <div className="text-[11px] text-muted-foreground">正文模式</div>
                      <SegmentedTabs<ReadingViewMode>
                        ariaLabel="正文模式"
                        value={readingPrefs.viewMode}
                        onChange={(viewMode) =>
                          setReadingPrefs((prev) => ({ ...prev, viewMode }))
                        }
                        options={[
                          { value: "markdown", label: "Markdown" },
                          { value: "plain", label: "纯文本" },
                        ]}
                      />
                    </div>
                    <div className="space-y-1">
                      <div className="text-[11px] text-muted-foreground">阅读宽度</div>
                      <SegmentedTabs<ReadingWidth>
                        ariaLabel="阅读宽度"
                        value={readingPrefs.width}
                        onChange={(width) => setReadingPrefs((prev) => ({ ...prev, width }))}
                        options={[
                          { value: "narrow", label: "窄" },
                          { value: "medium", label: "适中" },
                          { value: "wide", label: "宽" },
                          { value: "full", label: "全宽" },
                        ]}
                      />
                    </div>
                    <div className="space-y-1">
                      <div className="text-[11px] text-muted-foreground">消息间距</div>
                      <SegmentedTabs<ReadingSpacing>
                        ariaLabel="消息间距"
                        value={readingPrefs.spacing}
                        onChange={(spacing) =>
                          setReadingPrefs((prev) => ({ ...prev, spacing }))
                        }
                        options={[
                          { value: "compact", label: "紧凑" },
                          { value: "normal", label: "标准" },
                          { value: "loose", label: "宽松" },
                        ]}
                      />
                    </div>
                    <div className="border-t border-border/50 pt-2">
                      <StepperRow
                        label="正文字号"
                        value={readingPrefs.size}
                        display={`${readingPrefs.size}px`}
                        min={12}
                        max={20}
                        step={0.5}
                        onChange={(size) => setReadingPrefs((prev) => ({ ...prev, size }))}
                      />
                      <StepperRow
                        label="行间距"
                        value={readingPrefs.leading}
                        display={readingPrefs.leading.toFixed(1)}
                        min={1.4}
                        max={2.1}
                        step={0.1}
                        onChange={(leading) =>
                          setReadingPrefs((prev) => ({ ...prev, leading }))
                        }
                      />
                      <StepperRow
                        label="代码字号"
                        value={readingPrefs.code}
                        display={`${readingPrefs.code}px`}
                        min={11}
                        max={16}
                        step={0.5}
                        onChange={(code) => setReadingPrefs((prev) => ({ ...prev, code }))}
                      />
                    </div>
                    <div className="flex items-center justify-between border-t border-border/50 pt-2.5">
                      <span className="text-xs text-muted-foreground">代码自动换行</span>
                      <Switch
                        checked={readingPrefs.wrap}
                        aria-label="代码自动换行"
                        onCheckedChange={(wrap) =>
                          setReadingPrefs((prev) => ({ ...prev, wrap }))
                        }
                      />
                    </div>
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}

          {hasTranscript ? (
            <button
              type="button"
              aria-pressed={focusMode}
              aria-label={focusMode ? "退出专注阅读" : "专注阅读"}
              title={focusMode ? "退出专注阅读 (Esc)" : "专注阅读"}
              onClick={() => setFocusMode((v) => !v)}
              className={`inline-flex h-7 w-7 items-center justify-center rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 ${
                focusMode
                  ? "bg-primary/15 text-primary"
                  : "text-muted-foreground hover:bg-secondary hover:text-foreground"
              }`}
            >
              {focusMode ? <IconMinimize size={14} /> : <IconMaximize size={14} />}
            </button>
          ) : null}

          {/* More / Session Info Menu */}
          {!focusMode ? (
            <div ref={moreRef} className="relative">
              <button
                ref={moreButtonRef}
                type="button"
                aria-expanded={moreOpen}
                aria-label="更多操作与会话信息"
                title="会话信息与更多操作"
                onClick={() => {
                  setAaOpen(false);
                  setMoreOpen((v) => !v);
                }}
                className={`inline-flex h-7 w-7 items-center justify-center rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 ${
                  moreOpen
                    ? "bg-primary/15 text-primary"
                    : "text-muted-foreground hover:bg-secondary hover:text-foreground"
                }`}
              >
                <IconMoreHorizontal size={15} />
              </button>
              {moreOpen ? (
                <div className="tp-popover-panel origin-top-right thin-scroll absolute right-0 top-full z-[60] mt-2 max-h-[75dvh] w-[320px] max-w-[calc(100vw-2rem)] overflow-y-auto overscroll-contain rounded-[var(--radius)] border border-border bg-popover p-3 text-xs text-popover-foreground shadow-[var(--shadow-panel)]">
                  <div className="space-y-2 border-b border-border/50 pb-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-foreground">会话信息</span>
                      <button
                        type="button"
                        onClick={() =>
                          copyText(target.sessionId, () => {
                            setCopiedId(true);
                            toast.success("已复制会话 ID", { id: "sdetail-copy-id" });
                            window.setTimeout(() => setCopiedId(false), 1600);
                          })
                        }
                        className="num inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-mono text-[10.5px] text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                      >
                        <span>{shortId}</span>
                        {copiedId ? (
                          <span className="inline-flex items-center gap-0.5 text-success">
                            <IconCheck size={10} />
                            已复制
                          </span>
                        ) : (
                          <span className="text-primary">复制</span>
                        )}
                      </button>
                    </div>
                    <div className="font-mono text-[10px] text-muted-foreground">
                      <MiddleTruncate text={target.sessionId} maxChars={44} as="p" />
                    </div>
                    {preview?.sourcePath ? (
                      <div className="font-mono text-[10px] text-muted-foreground/80">
                        <MiddleTruncate text={preview.sourcePath} maxChars={46} as="p" />
                      </div>
                    ) : null}
                    {item ? (
                      item.hostOnly ? (
                        <div className="text-[11px] text-muted-foreground">
                          宿主会话 · 暂无关联用量
                        </div>
                      ) : (
                        <div className="num grid grid-cols-2 gap-x-3 gap-y-1 pt-1 text-[11px]">
                          <div className="text-muted-foreground">
                            Token <span className="font-medium text-foreground">{fmtTokensCompact(item.totalTokens)}</span>
                          </div>
                          <div className="text-muted-foreground">
                            费用{" "}
                            <span className="font-medium text-foreground">
                              {isUnpriced(item) ? "未定价" : fmtMoney(item.costCny, currency, fxRate)}
                            </span>
                            {!isUnpriced(item) && (item.unpricedRequests ?? 0) > 0 ? (
                              <span className="ml-1 opacity-75">
                                ({unpricedNote(item.unpricedRequests ?? 0)})
                              </span>
                            ) : null}
                          </div>
                          <div className="text-muted-foreground">
                            请求 <span className="font-medium text-foreground">{fmtInt(item.requests)}</span>
                          </div>
                          <div className="text-muted-foreground">
                            缓存 <span className="font-medium text-foreground">{fmtPct(item.cacheHitRate)}</span>
                          </div>
                        </div>
                      )
                    ) : null}
                  </div>

                  {item?.parentSessionId && onSelectSession ? (
                    <div className="border-b border-border/50 py-2">
                      <button
                        type="button"
                        onClick={() => {
                          setMoreOpen(false);
                          onSelectSession({
                            tool: knownParent?.tool ?? target.tool,
                            sessionId: item.parentSessionId!,
                            sessionScope: knownParent?.sessionScope,
                            peerDevice: target.peerDevice,
                            item: knownParent ?? undefined,
                          });
                        }}
                        className="flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-left text-[11.5px] font-medium text-primary hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                      >
                        <IconGitBranch size={12} className="shrink-0" />
                        <span className="truncate">所属父会话「{parentTitle}」</span>
                        <span className="ml-auto shrink-0 font-mono text-[10px] opacity-75">
                          {parentShort} →
                        </span>
                      </button>
                    </div>
                  ) : null}

                  {childTotal > 0 || childrenLoading || childrenError ? (
                    <div className="border-b border-border/50 py-2">
                      <div className="mb-1.5 flex items-center justify-between px-1 text-[11px] font-semibold text-foreground">
                        <span className="num">
                          子会话 / 子代理（
                          {childBucket?.hasMore
                            ? `${fmtInt(childSessions.length)}/${fmtInt(childTotal)}`
                            : fmtInt(childTotal)}
                          ）
                        </span>
                      </div>
                      {childrenError ? (
                        <div className="flex items-center justify-between gap-2 px-1 py-1 text-[11px] text-destructive">
                          <span className="truncate">{childrenError}</span>
                          <button
                            type="button"
                            onClick={() => setChildrenRetrySeq((n) => n + 1)}
                            className="shrink-0 rounded text-primary underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                          >
                            重试
                          </button>
                        </div>
                      ) : null}
                      {childrenLoading && childSessions.length === 0 ? (
                        <div className="skeleton h-6 w-full rounded" />
                      ) : null}
                      <div className="max-h-40 space-y-0.5 overflow-y-auto">
                        {childSessions.map((child) => {
                          const origin = sessionOriginMeta(child) ?? {
                            label: "子代理",
                            tone: "primary" as const,
                            isSub: true,
                          };
                          return (
                            <button
                              key={`${child.peerDevice ?? "local"}:${child.tool}:${child.sessionId}`}
                              type="button"
                              disabled={!onSelectSession}
                              onClick={() => {
                                setMoreOpen(false);
                                onSelectSession?.({
                                  tool: child.tool,
                                  sessionId: child.sessionId,
                                  sessionScope: child.sessionScope,
                                  peerDevice: child.peerDevice || undefined,
                                  item: child,
                                });
                              }}
                              className="flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-left text-[11px] transition-colors hover:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:cursor-default"
                            >
                              <ProviderMark tool={child.tool} label={child.toolLabel} size={12} />
                              <span className={`tp-tag ${originTagClass(origin.tone)} shrink-0`}>
                                {origin.tone === "swarm" ? (
                                  <IconSwarm size={11} className="shrink-0" />
                                ) : null}
                                <span>{origin.label}</span>
                              </span>
                              <span className="min-w-0 flex-1 truncate text-foreground">
                                {child.title || child.threadSource || child.sessionId}
                              </span>
                              <span className="num shrink-0 text-[10px] text-muted-foreground">
                                {fmtTokensCompact(child.totalTokens)}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                      {childBucket?.hasMore ? (
                        <button
                          type="button"
                          disabled={childrenLoadingMore}
                          onClick={handleLoadMoreChildren}
                          className="mt-1.5 w-full rounded-md bg-[hsl(var(--well-sub))] py-1 text-[11px] text-primary hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:opacity-50"
                        >
                          {childrenLoadingMore ? "加载中…" : "加载更多子会话"}
                        </button>
                      ) : null}
                    </div>
                  ) : null}

                  <div className="space-y-0.5 pt-2">
                    {hasTranscript ? (
                      <>
                        <button
                          type="button"
                          onClick={() => {
                            setGlobalExpand((prev) => ({ expanded: true, epoch: prev.epoch + 1 }));
                            setMoreOpen(false);
                          }}
                          className="flex h-8 w-full items-center rounded-md px-2 text-left text-xs text-foreground transition-colors hover:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                        >
                          展开全部消息
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setGlobalExpand((prev) => ({ expanded: false, epoch: prev.epoch + 1 }));
                            setMoreOpen(false);
                          }}
                          className="flex h-8 w-full items-center rounded-md px-2 text-left text-xs text-foreground transition-colors hover:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                        >
                          折叠全部消息
                        </button>
                      </>
                    ) : null}
                    <button
                      type="button"
                      onClick={() => {
                        setMoreOpen(false);
                        onInspectRequests({
                          range: "all",
                          tool: target.tool,
                          device: target.peerDevice
                            ? `peer:${target.peerDevice}`
                            : target.item?.device || "local",
                          session: target.sessionId,
                          sessionScope: target.sessionScope,
                        });
                      }}
                      className="flex h-8 w-full items-center rounded-md px-2 text-left text-xs text-foreground transition-colors hover:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                    >
                      查看请求日志
                    </button>
                    {canManageKimi && item ? (
                      <>
                        <button
                          type="button"
                          onClick={() => {
                            setMoreOpen(false);
                            onKimiAction?.(item.archived ? "unarchive" : "archive", item);
                          }}
                          className="flex h-8 w-full items-center rounded-md px-2 text-left text-xs text-foreground transition-colors hover:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                        >
                          {item.archived ? "取消归档" : "归档会话"}
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setMoreOpen(false);
                            onKimiAction?.("delete", item);
                          }}
                          className="flex h-8 w-full items-center rounded-md px-2 text-left text-xs text-destructive transition-colors hover:bg-destructive/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-destructive/40"
                        >
                          删除会话
                        </button>
                      </>
                    ) : null}
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}

          {!focusMode && preview?.resumeCommand ? (
            <Button
              variant="primary"
              size="md"
              onClick={() =>
                copyText(preview.resumeCommand ?? "", () => {
                  setCopiedCmd(true);
                  toast.success("已复制续聊命令", { id: "sdetail-copy-resume" });
                  window.setTimeout(() => setCopiedCmd(false), 1800);
                })
              }
              title={preview.resumeCommand}
            >
              {copiedCmd ? <IconCheck size={12} /> : <IconCopy size={12} />}
              <span className="hidden sm:inline">{copiedCmd ? "已复制" : "复制续聊"}</span>
            </Button>
          ) : null}
        </div>
      </header>

      {/* Hairline progress indicator while older messages remain unloaded */}
      {hasTranscript && hasMoreBefore && messages.length < totalCount ? (
        <div className="h-[2px] w-full shrink-0 overflow-hidden bg-border/30" aria-hidden="true">
          <div
            className="h-full w-full origin-left bg-primary/50 transition-transform duration-200"
            style={{ transform: `scaleX(${Math.max(0, Math.min(1, progressPct / 100))})` }}
          />
        </div>
      ) : null}

      {/* Expandable inline search strip (Ctrl/Cmd+F) */}
      <AnimatedCollapse open={findOpen && hasTranscript && activeView === "messages"} className="shrink-0">
        <div className="flex flex-wrap items-center gap-2 border-b border-border/60 bg-[hsl(var(--table-head))] px-3 py-1.5">
          <div className="relative min-w-[200px] max-w-md flex-1">
            <Input
              ref={findInputRef}
              inputSize="md"
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && matchedEntries.length > 0) {
                  e.preventDefault();
                  jumpMatch(e.shiftKey ? -1 : 1);
                }
              }}
              spellCheck={false}
              autoComplete="off"
              leadingIcon={<IconSearch size={12} />}
              wrapperClassName="w-full"
              aria-label="搜索已加载正文"
              placeholder="搜索已加载的会话正文…"
              className="pr-7"
            />
            {searchQuery ? (
              <button
                type="button"
                aria-label="清除搜索"
                onClick={() => setSearchQuery("")}
                className="absolute right-2 top-1/2 -translate-y-1/2 rounded text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
              >
                <IconClose size={11} />
              </button>
            ) : null}
          </div>
          {normalizedQuery ? (
            <span className="num text-[11px] text-muted-foreground">
              {matchedEntries.length > 0
                ? `${activeMatchPos + 1} / ${matchedEntries.length} 处`
                : "0 命中"}
            </span>
          ) : null}
          <Button
            variant="surface"
            size="sm"
            disabled={matchedEntries.length === 0}
            onClick={() => jumpMatch(-1)}
          >
            上处
          </Button>
          <Button
            variant="surface"
            size="sm"
            disabled={matchedEntries.length === 0}
            onClick={() => jumpMatch(1)}
          >
            下处
          </Button>
          <button
            type="button"
            aria-label="关闭搜索栏"
            onClick={() => {
              setFindOpen(false);
              setSearchQuery("");
              findButtonRef.current?.focus();
            }}
            className="ml-auto inline-flex h-6 w-6 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
          >
            <IconClose size={13} />
          </button>
        </div>
      </AnimatedCollapse>

      {/* Main split workbench area */}
      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        {/* Inline wide-container TOC sidebar */}
        {hasTranscript && activeView === "messages" && tocOpenWide && outlinePrompts.length > 0 ? (
          <aside
            aria-label="提问目录"
            className="tp-sdetail-toc-inline h-full w-[256px] shrink-0 flex-col border-r border-border/60"
          >
            <SessionTocSidebar
              items={outlinePrompts}
              activeKey={activePrompt?.key ?? null}
              hasMoreBefore={hasMoreBefore}
              onSelect={(key) => scrollToMessage(key)}
              onCollapse={() => setTocOpenWide(false)}
            />
          </aside>
        ) : null}

        {/* Narrow-container slide-over TOC drawer */}
        {hasTranscript && activeView === "messages" && tocDrawerOpen && outlinePrompts.length > 0 ? (
          <div
            id="session-toc-drawer"
            role="dialog"
            aria-modal="true"
            aria-label="提问目录"
            className="absolute inset-0 z-40 flex"
          >
            <div className="relative z-10 flex h-full w-[min(300px,86vw)] flex-col border-r border-border shadow-[var(--shadow-panel)]">
              <SessionTocSidebar
                items={outlinePrompts}
                activeKey={activePrompt?.key ?? null}
                hasMoreBefore={hasMoreBefore}
                isDrawer
                closeButtonRef={drawerCloseRef}
                onSelect={(key) => {
                  setTocDrawerOpen(false);
                  scrollToMessage(key);
                }}
                onCollapse={() => {
                  setTocDrawerOpen(false);
                  drawerBtnRef.current?.focus();
                }}
              />
            </div>
            <button
              type="button"
              tabIndex={-1}
              aria-label="关闭提问目录"
              onClick={() => {
                setTocDrawerOpen(false);
                drawerBtnRef.current?.focus();
              }}
              className="flex-1 bg-[var(--overlay-scrim)]"
            />
          </div>
        ) : null}

        {/* Center independent reading pane */}
        <section
          aria-label="会话正文工作区"
          className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-[hsl(var(--well))]"
        >
          {/* Current-question anchor bar */}
          {hasTranscript && activeView === "messages" && outlinePrompts.length > 0 ? (
            <nav
              aria-label="问答导航"
              className="flex h-8 shrink-0 items-center gap-2 border-b border-border/50 bg-[hsl(var(--table-head))] px-3 text-xs text-muted-foreground"
            >
              <button
                type="button"
                disabled={activePromptIdx <= 0}
                onClick={() => {
                  const prev = outlinePrompts[activePromptIdx - 1];
                  if (prev) scrollToMessage(prev.key);
                }}
                className="inline-flex h-6 shrink-0 items-center gap-1 rounded px-1.5 transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:opacity-40"
              >
                <IconArrowUp size={12} />
                <span className="hidden sm:inline">上一问</span>
              </button>
              <button
                type="button"
                disabled={!activePrompt}
                title={activePrompt?.label}
                onClick={() => {
                  if (activePrompt) scrollToMessage(activePrompt.key);
                }}
                className="flex min-w-0 flex-1 items-center justify-center gap-2 truncate rounded px-2 py-0.5 text-center transition-colors hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
              >
                <span className="num shrink-0 font-mono font-medium text-primary">
                  {activePromptIdx + 1} / {outlinePrompts.length}
                </span>
                <span className="truncate">{activePrompt?.label}</span>
              </button>
              <button
                type="button"
                disabled={activePromptIdx + 1 >= outlinePrompts.length}
                onClick={() => {
                  const next = outlinePrompts[activePromptIdx + 1];
                  if (next) scrollToMessage(next.key);
                }}
                className="inline-flex h-6 shrink-0 items-center gap-1 rounded px-1.5 transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:opacity-40"
              >
                <span className="hidden sm:inline">下一问</span>
                <IconArrowDown size={12} />
              </button>
            </nav>
          ) : null}

          {/* Independent scrolling transcript viewport */}
          <div
            ref={viewportRef}
            className={`min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-5 pr-10 sm:px-8 sm:pr-12 ${
              hasTranscript && activeView === "messages" && messages.length > 1
                ? "no-scrollbar"
                : "thin-scroll"
            }`}
          >
            <div className="tp-reading-column">
              {loading ? (
                <div className="space-y-4 py-4">
                  <div className="skeleton h-5 w-1/3" />
                  <div className="skeleton h-20 w-full rounded-[10px]" />
                  <div className="skeleton h-24 w-5/6" />
                  <div className="skeleton h-16 w-4/5 rounded-[10px]" />
                </div>
              ) : error ? (
                <div role="alert" className="rounded-lg border border-destructive/30 bg-destructive/10 px-4 py-3 text-xs text-destructive">
                  加载失败：{error}
                </div>
              ) : !preview?.available ? (
                <div className="flex flex-col items-center justify-center gap-2.5 py-16 text-center text-xs text-muted-foreground">
                  <div
                    aria-hidden="true"
                    className="flex h-11 w-11 items-center justify-center rounded-xl bg-foreground/[0.05] text-muted-foreground"
                  >
                    <IconSessions size={20} />
                  </div>
                  <p className="text-sm font-semibold text-foreground">当前会话暂不支持正文预览</p>
                  <p className="max-w-md leading-relaxed">
                    {preview?.reason === "summary_only_no_transcript"
                      ? "仅检测到会话摘要记录，未找到可读的明文对话日志。"
                      : preview?.reason === "host_only_no_messages"
                        ? "该会话仅存在桌面宿主元数据，暂无可展示的消息正文。"
                        : preview?.reason === "binary_or_unsupported_format"
                          ? "未找到可读的明文日志，TokenPulse 仅索引元数据与用量。"
                          : "未找到对应的本地原始日志文件。"}
                  </p>
                  {preview?.sourcePath ? (
                    <div className="max-w-full px-4 font-mono text-[10.5px] opacity-80">
                      <MiddleTruncate text={preview.sourcePath} maxChars={60} as="p" />
                    </div>
                  ) : null}
                </div>
              ) : messages.length === 0 ? (
                <div className="flex flex-col items-center justify-center gap-2 py-16 text-center text-xs text-muted-foreground">
                  <div
                    aria-hidden="true"
                    className="flex h-11 w-11 items-center justify-center rounded-xl bg-foreground/[0.05] text-muted-foreground"
                  >
                    <IconSessions size={20} />
                  </div>
                  <p className="text-sm font-semibold text-foreground">日志中未提取到可显示的文本消息</p>
                </div>
              ) : activeView === "summary" ? (
                <div className="space-y-2.5">
                  <div className="mb-4 flex items-center justify-between border-b border-border/50 pb-2 text-xs text-muted-foreground">
                    <span className="num">
                      共 {fmtInt(outlinePrompts.length)} 条提问
                      {hasMoreBefore ? `（已加载 ${fmtInt(messages.length)} / ${fmtInt(totalCount)} 条消息）` : ""}
                    </span>
                    {hasMoreBefore ? (
                      <button
                        type="button"
                        onClick={handleToggleLoadAll}
                        className="text-primary hover:underline"
                      >
                        {loadingAll ? "中止加载" : "加载全部历史"}
                      </button>
                    ) : null}
                  </div>
                  {outlinePrompts.map((p) => {
                    const entry = allEntries.find((e) => e.key === p.key);
                    const fullText = entry ? partitionSessionContext(entry.msg.text).visibleText || entry.msg.text : p.label;
                    const hue = computeQuestionHueIndex(p.promptIndex - 1);
                    return (
                      <div
                        key={p.key}
                        className="rounded-[10px] border border-border/50 bg-[hsl(var(--well-sub)/0.45)] px-4 py-3"
                      >
                        <div className="mb-1.5 flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <span
                              data-q-hue={hue}
                              className="tp-q-badge num inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full px-1 font-mono text-[10px] font-medium"
                            >
                              {p.promptIndex}
                            </span>
                            {p.timeText ? (
                              <span className="num text-[11px] text-muted-foreground">
                                {p.timeText}
                              </span>
                            ) : null}
                          </div>
                          <button
                            type="button"
                            onClick={() => scrollToMessage(p.key, true)}
                            className="inline-flex h-6 items-center gap-1 rounded px-2 text-[11px] font-medium text-primary hover:bg-primary/10"
                          >
                            定位到消息 →
                          </button>
                        </div>
                        <p className="tp-reading-prose line-clamp-4 whitespace-pre-wrap break-words text-foreground/90">
                          {fullText.trim()}
                        </p>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <>
                  {hasMoreBefore ? (
                    <div className="mb-4 flex flex-wrap items-center justify-center gap-2">
                      {olderError ? (
                        <span role="alert" className="text-xs text-destructive">
                          加载更早消息失败：{olderError}
                        </span>
                      ) : null}
                      <Button
                        variant="surface"
                        size="md"
                        disabled={loadingOlder || loadingAll}
                        onClick={handleLoadOlder}
                      >
                        {loadingOlder || loadingAll ? (
                          <IconRefresh size={12} className="icon-spin text-primary" />
                        ) : null}
                        <span>
                          {loadingOlder || loadingAll
                            ? "正在加载更早消息…"
                            : olderError
                              ? "重试加载"
                              : `加载更早消息（前方还有 ${fmtInt(startIndex)} 条）`}
                        </span>
                      </Button>
                    </div>
                  ) : (
                    <div className="mb-5 text-center text-[11px] text-muted-foreground/75">
                      — 会话开始 —
                    </div>
                  )}

                  <div className="tp-reading-thread">
                    {segments.map((seg, sIdx) => {
                      if (seg.kind === "aux") {
                        return (
                          <AuxiliaryGroup
                            key={`aux:${seg.entries[0]?.key ?? sIdx}`}
                            items={seg.entries}
                            viewMode={readingPrefs.viewMode}
                            searchQuery={searchQuery}
                            normalizedQuery={normalizedQuery}
                            registerRef={registerMsgRef}
                          />
                        );
                      }
                      const entry = seg.entry;
                      if (entry.msg.role === "user") {
                        return (
                          <UserMessageCard
                            key={entry.key}
                            entry={entry}
                            viewMode={readingPrefs.viewMode}
                            searchQuery={searchQuery}
                            normalizedQuery={normalizedQuery}
                            forceExpand={forceExpandedKeys.has(entry.key)}
                            globalExpand={globalExpand}
                            registerRef={registerMsgRef}
                          />
                        );
                      }
                      return (
                        <AssistantMessageRow
                          key={entry.key}
                          entry={entry}
                          toolId={target.tool}
                          toolLabel={toolLabel}
                          viewMode={readingPrefs.viewMode}
                          searchQuery={searchQuery}
                          normalizedQuery={normalizedQuery}
                          forceExpand={forceExpandedKeys.has(entry.key)}
                          globalExpand={globalExpand}
                          registerRef={registerMsgRef}
                        />
                      );
                    })}
                  </div>

                  <div className="mt-8 pb-4 text-center text-[11px] text-muted-foreground/75">
                    — 会话结束 —
                  </div>
                </>
              )}
            </div>
          </div>

          {/* Right-edge interactive session position rail */}
          {hasTranscript && activeView === "messages" && messages.length > 1 ? (
            <SessionPositionRail
              currentPercent={scrollPct}
              markers={railMarkers}
              activeKey={activePrompt?.key ?? null}
              searchHitPercents={searchHitPercents}
              activeSearchPercent={activeSearchPercent}
              onJumpPercent={handleJumpPercent}
              onSelectMarker={(key) => scrollToMessage(key)}
            />
          ) : null}

          {/* Floating top / bottom jump buttons */}
          {hasTranscript && activeView === "messages" && (showJumpUp || showJumpDown) ? (
            <div className="absolute bottom-5 right-8 z-20 flex flex-col gap-1.5">
              {showJumpUp ? (
                <button
                  type="button"
                  aria-label="跳转到顶部"
                  title="跳转到顶部"
                  onClick={() => viewportRef.current?.scrollTo({ top: 0, behavior: "smooth" })}
                  className="inline-flex h-8 w-8 items-center justify-center rounded-full bg-primary text-primary-foreground shadow-[var(--shadow-panel)] transition-colors hover:bg-primary/90 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
                >
                  <IconArrowUp size={14} />
                </button>
              ) : null}
              {showJumpDown ? (
                <button
                  type="button"
                  aria-label="跳转到底部"
                  title="跳转到底部"
                  onClick={() => {
                    const vp = viewportRef.current;
                    if (vp) vp.scrollTo({ top: vp.scrollHeight, behavior: "smooth" });
                  }}
                  className="inline-flex h-8 w-8 items-center justify-center rounded-full bg-primary text-primary-foreground shadow-[var(--shadow-panel)] transition-colors hover:bg-primary/90 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
                >
                  <IconArrowDown size={14} />
                </button>
              ) : null}
            </div>
          ) : null}
        </section>
      </div>
    </div>
  );
}
