import { useEffect, useMemo, useRef, useState } from "react";
import { fmtInt } from "../../lib/format";
import { computeQuestionHueIndex, filterTocPrompts } from "../../lib/readingPrefs";
import { IconClose, IconPanelLeftClose, IconSearch } from "../Icons";

export interface TocPromptItem {
  key: number;
  promptIndex: number;
  label: string;
  timeText: string;
}

interface SessionTocSidebarProps {
  items: readonly TocPromptItem[];
  activeKey: number | null;
  hasMoreBefore: boolean;
  onSelect: (key: number) => void;
  onCollapse: () => void;
  isDrawer?: boolean;
  closeButtonRef?: React.RefObject<HTMLButtonElement | null>;
}

export function SessionTocSidebar({
  items,
  activeKey,
  hasMoreBefore,
  onSelect,
  onCollapse,
  isDrawer = false,
  closeButtonRef,
}: SessionTocSidebarProps) {
  const [filter, setFilter] = useState("");
  const listRef = useRef<HTMLElement>(null);
  const filtering = filter.trim().length > 0;

  const visibleItems = useMemo(() => filterTocPrompts(items, filter), [items, filter]);

  // Keep the active question visible inside the TOC scroll viewport only.
  useEffect(() => {
    if (activeKey == null) return;
    const list = listRef.current;
    if (!list) return;
    const btn = list.querySelector<HTMLElement>(`[data-toc-key="${activeKey}"]`);
    if (!btn) return;
    const top = btn.offsetTop;
    const bottom = top + btn.offsetHeight;
    if (top < list.scrollTop) {
      list.scrollTop = Math.max(0, top - 8);
    } else if (bottom > list.scrollTop + list.clientHeight) {
      list.scrollTop = bottom - list.clientHeight + 8;
    }
  }, [activeKey]);

  const countLabel = filtering
    ? `匹配 ${fmtInt(visibleItems.length)} / ${fmtInt(items.length)} 条提问`
    : hasMoreBefore
      ? `已加载 ${fmtInt(items.length)} 条提问`
      : `共 ${fmtInt(items.length)} 条提问`;

  return (
    <div className="flex h-full min-h-0 w-full flex-col bg-[hsl(var(--well))]">
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 px-3 py-2">
        <div className="min-w-0">
          <div className="truncate text-[12.5px] font-semibold text-foreground">提问目录</div>
          <div className="num truncate text-[10.5px] text-muted-foreground">{countLabel}</div>
        </div>
        <button
          ref={closeButtonRef}
          type="button"
          onClick={onCollapse}
          aria-label={isDrawer ? "关闭提问目录" : "折叠提问目录"}
          title={isDrawer ? "关闭提问目录 (Esc)" : "折叠提问目录"}
          className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
        >
          {isDrawer ? <IconClose size={14} /> : <IconPanelLeftClose size={14} />}
        </button>
      </div>

      <div className="shrink-0 border-b border-border/50 px-2.5 py-2">
        <div className="relative flex items-center">
          <IconSearch
            size={12}
            className="pointer-events-none absolute left-2.5 text-muted-foreground"
          />
          <input
            type="search"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            onKeyDown={(e) => {
              // First Escape clears the filter; second closes the drawer/sidebar.
              if (e.key !== "Escape" || !filter) return;
              e.preventDefault();
              e.stopPropagation();
              setFilter("");
            }}
            placeholder="筛选提问…"
            aria-label="筛选提问目录"
            title="多个词用空格分隔，全部命中才显示；仅匹配提问预览"
            className="h-7 w-full rounded-[var(--control-radius)] border border-border/75 bg-background pl-7 pr-6 text-xs text-foreground transition-colors placeholder:text-muted-foreground/70 focus-visible:border-primary/75 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/25"
          />
          {filter ? (
            <button
              type="button"
              aria-label="清除提问筛选"
              onClick={() => setFilter("")}
              className="absolute right-1.5 inline-flex h-5 w-5 items-center justify-center rounded text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
            >
              <IconClose size={11} />
            </button>
          ) : null}
        </div>
        {filtering ? (
          <p className="mt-1 px-0.5 text-[10px] text-muted-foreground">
            仅筛选提问预览，全文搜索请按 Ctrl+F
          </p>
        ) : null}
      </div>

      <nav
        ref={listRef}
        aria-label="提问列表"
        className="thin-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain px-1.5 py-2"
      >
        {visibleItems.length === 0 ? (
          <p className="px-2 py-6 text-center text-xs text-muted-foreground">没有匹配的提问</p>
        ) : (
          visibleItems.map((item) => {
            const isActive = item.key === activeKey;
            const hue = computeQuestionHueIndex(item.promptIndex - 1);
            return (
              <button
                key={item.key}
                type="button"
                data-toc-key={item.key}
                aria-current={isActive ? "location" : undefined}
                title={item.label}
                onClick={() => onSelect(item.key)}
                className={`mb-0.5 flex w-full items-start gap-2 rounded-r-md border-l-[3px] px-2 py-1.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 ${
                  isActive
                    ? "border-primary bg-primary/[0.08] text-foreground"
                    : "border-transparent text-muted-foreground hover:bg-foreground/[0.04] hover:text-foreground"
                }`}
              >
                <span
                  data-q-hue={hue}
                  className={`tp-q-badge num mt-0.5 inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-full px-1 font-mono text-[10px] font-medium ${
                    isActive ? "opacity-100" : "opacity-80"
                  }`}
                >
                  {item.promptIndex}
                </span>
                <span className="min-w-0 flex-1">
                  <span
                    className={`line-clamp-2 break-words text-[12px] leading-[17px] ${
                      isActive ? "font-medium text-foreground" : ""
                    }`}
                  >
                    {item.label}
                  </span>
                  {item.timeText ? (
                    <span className="num mt-0.5 block text-[10px] text-muted-foreground/85">
                      {item.timeText}
                    </span>
                  ) : null}
                </span>
              </button>
            );
          })
        )}
      </nav>
    </div>
  );
}
