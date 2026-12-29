import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Modal } from "./Modal";
import type { AppTab, UsageMeta } from "../types";
import { useI18n } from "../lib/i18n";
import { IconClose, IconSearch } from "./Icons";

export interface CommandItem {
  id: string;
  group: string;
  label: string;
  hint?: string;
  keywords?: string;
  run: () => void;
}

interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  meta: UsageMeta | null;
  onNavigate: (tab: AppTab, extra?: { extensionsSection?: "mcp" | "skills"; settingsSection?: "general" | "sync" }) => void;
  onJumpUsageSection?: (section: "logs" | "heatmap" | "workspaces") => void;
  onFilterTool: (toolId: string) => void;
  onRefresh: () => void;
  onCopyFilterLink: () => void;
  onToggleCurrency: () => void;
  onCycleTheme: () => void;
  onToggleLang: () => void;
}

export function CommandPalette({
  open,
  onClose,
  meta,
  onNavigate,
  onJumpUsageSection,
  onFilterTool,
  onRefresh,
  onCopyFilterLink,
  onToggleCurrency,
  onCycleTheme,
  onToggleLang,
}: CommandPaletteProps) {
  const { lang, t } = useI18n();
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listId = useId();

  useEffect(() => {
    if (open) {
      setQuery("");
      setActiveIndex(0);
    }
  }, [open]);

  const commands = useMemo<CommandItem[]>(() => {
    const navGroup = lang === "en" ? "Navigation" : "导航";
    const actGroup = lang === "en" ? "Actions" : "操作";
    const toolGroup = lang === "en" ? "Tools" : "工具";
    const nav: CommandItem[] = [
      {
        id: "nav-usage",
        group: navGroup,
        label: t("nav_usage"),
        hint: "/usage",
        keywords: "usage overview insights home logs 用量 总览 洞察 首页 请求明细",
        run: () => onNavigate("usage"),
      },
      ...(onJumpUsageSection
        ? [
            {
              id: "nav-usage-logs",
              group: navGroup,
              label: `${t("nav_usage")} › ${lang === "en" ? "Request Logs" : "请求日志"}`,
              hint: "#details",
              keywords: "usage logs requests table 用量 请求日志 明细",
              run: () => onJumpUsageSection("logs"),
            },
            {
              id: "nav-usage-heatmap",
              group: navGroup,
              label: `${t("nav_usage")} › ${lang === "en" ? "Activity Heatmap" : "活动热力图"}`,
              hint: "#heatmap",
              keywords: "usage heatmap activity 90d 用量 热力图 活动",
              run: () => onJumpUsageSection("heatmap"),
            },
            {
              id: "nav-usage-workspaces",
              group: navGroup,
              label: `${t("nav_usage")} › ${lang === "en" ? "Workspaces" : "工作区"}`,
              hint: "#workspaces",
              keywords: "usage workspace projects 用量 工作区 项目",
              run: () => onJumpUsageSection("workspaces"),
            },
          ]
        : []),
      {
        id: "nav-quota",
        group: navGroup,
        label: t("nav_quota"),
        hint: "/quota",
        keywords: "quota capacity limits 额度 配额",
        run: () => onNavigate("quota"),
      },
      {
        id: "nav-sessions",
        group: navGroup,
        label: t("nav_sessions"),
        hint: "/sessions",
        keywords: "sessions history chat 会话 记录",
        run: () => onNavigate("sessions"),
      },
      {
        id: "nav-extensions-mcp",
        group: navGroup,
        label: `${t("nav_extensions")} · MCP`,
        hint: "/extensions",
        keywords: "extensions mcp servers 拓展 扩展 服务器",
        run: () => onNavigate("extensions", { extensionsSection: "mcp" }),
      },
      {
        id: "nav-extensions-skills",
        group: navGroup,
        label: `${t("nav_extensions")} · Skills`,
        hint: "/extensions?section=skills",
        keywords: "extensions skills local skills 拓展 扩展 技能 本地",
        run: () => onNavigate("extensions", { extensionsSection: "skills" }),
      },
      {
        id: "nav-settings",
        group: navGroup,
        label: t("nav_settings"),
        hint: "/settings",
        keywords: "settings pricing wsl 设置 价格",
        run: () => onNavigate("settings", { settingsSection: "general" }),
      },
      {
        id: "nav-sync",
        group: navGroup,
        label: `${t("nav_settings")} · ${lang === "en" ? "Sync" : "同步"}`,
        hint: "/settings?section=sync",
        keywords: "sync multi device 同步 多设备 ssh remote 远程",
        run: () => onNavigate("settings", { settingsSection: "sync" }),
      },
      {
        id: "nav-about",
        group: navGroup,
        label: `${t("nav_settings")} · ${lang === "en" ? "About & Updates" : "关于与更新"}`,
        hint: "/settings",
        keywords: "about version update license 关于 版本 更新",
        run: () => onNavigate("settings", { settingsSection: "general" }),
      },
    ];

    const actions: CommandItem[] = [
      {
        id: "act-rescan",
        group: actGroup,
        label: t("rescan_now"),
        keywords: "rescan refresh scan 重扫 刷新",
        run: onRefresh,
      },
      {
        id: "act-copy-link",
        group: actGroup,
        label: t("copy_filter_link"),
        keywords: "copy link share filter url 复制 链接 分享",
        run: onCopyFilterLink,
      },
      {
        id: "act-currency",
        group: actGroup,
        label: t("switch_currency"),
        keywords: "currency cny usd 币种 美元 人民币",
        run: onToggleCurrency,
      },
      {
        id: "act-theme",
        group: actGroup,
        label: t("cycle_theme"),
        keywords: "theme dark light system 主题 暗色 亮色",
        run: onCycleTheme,
      },
      {
        id: "act-lang",
        group: actGroup,
        label: t("switch_lang"),
        keywords: "language english chinese i18n 语言 英文 中文",
        run: onToggleLang,
      },
    ];

    const tools: CommandItem[] = (meta?.tools ?? []).map((tool) => ({
      id: `tool-${tool.id}`,
      group: toolGroup,
      label: `${tool.label}`,
      hint: tool.status,
      keywords: `${tool.id} ${tool.label} tool filter`,
      run: () => onFilterTool(tool.id),
    }));

    return [...nav, ...actions, ...tools];
  }, [
    lang,
    meta,
    t,
    onNavigate,
    onJumpUsageSection,
    onFilterTool,
    onRefresh,
    onCopyFilterLink,
    onToggleCurrency,
    onCycleTheme,
    onToggleLang,
  ]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return commands;
    return commands.filter(
      (item) =>
        item.label.toLowerCase().includes(q) ||
        (item.hint ?? "").toLowerCase().includes(q) ||
        (item.keywords ?? "").toLowerCase().includes(q),
    );
  }, [commands, query]);

  const groupedFiltered = useMemo(() => {
    const groups: Array<{ name: string; items: Array<{ item: CommandItem; index: number }> }> = [];
    const byName = new Map<string, Array<{ item: CommandItem; index: number }>>();
    filtered.forEach((item, index) => {
      let bucket = byName.get(item.group);
      if (!bucket) {
        bucket = [];
        byName.set(item.group, bucket);
        groups.push({ name: item.group, items: bucket });
      }
      bucket.push({ item, index });
    });
    return groups;
  }, [filtered]);

  const activeId = filtered[activeIndex] ? `${listId}-${activeIndex}` : undefined;
  useEffect(() => {
    if (open && activeId) document.getElementById(activeId)?.scrollIntoView({ block: "nearest" });
  }, [open, activeId, query]);

  const execute = (item: CommandItem) => {
    onClose();
    item.run();
  };

  return (
    <Modal
      open={open}
      ariaLabel={t("command_palette")}
      onClose={onClose}
      align="top"
      initialFocusRef={inputRef}
    >
      <div className="flex max-h-[90dvh] flex-col">
        <div className="flex items-center gap-2 border-b border-border/45 px-3.5 py-2.5">
          <IconSearch size={14} className="shrink-0 text-muted-foreground" />
          <input
            ref={inputRef}
            type="text"
            role="combobox"
            aria-label={t("command_palette")}
            aria-autocomplete="list"
            aria-expanded={open}
            aria-controls={listId}
            aria-activedescendant={activeId}
            autoComplete="off"
            spellCheck={false}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setActiveIndex(0);
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || !filtered.length) return;
              if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault();
                const step = e.key === "ArrowDown" ? 1 : -1;
                setActiveIndex((idx) => (idx + step + filtered.length) % filtered.length);
              } else if (e.key === "Enter" && filtered[activeIndex]) {
                e.preventDefault();
                execute(filtered[activeIndex]);
              }
            }}
            placeholder={t("command_placeholder")}
            className="min-w-0 flex-1 rounded-[var(--control-inner-radius)] bg-transparent px-1.5 py-1 text-xs text-foreground outline-none placeholder:text-muted-foreground/70 focus-visible:ring-2 focus-visible:ring-primary/40"
          />
          <kbd
            aria-hidden="true"
            className="hidden shrink-0 rounded border border-border/55 bg-well-sub px-1.5 py-0.5 font-mono text-[10px] leading-none text-muted-foreground sm:inline-block"
          >
            Esc
          </kbd>
          <button
            type="button"
            aria-label={lang === "en" ? "Close" : "关闭"}
            onClick={onClose}
            className="rounded-[var(--control-inner-radius)] p-1 text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
          >
            <IconClose size={13} />
          </button>
        </div>

        <div id={listId} role="listbox" aria-label={t("command_palette")} className="max-h-80 overflow-y-auto overscroll-contain p-1.5">
          {filtered.length === 0 ? (
            <div role="option" aria-disabled="true" aria-selected="false" className="py-8 text-center text-xs text-muted-foreground">
              {t("command_empty")}
            </div>
          ) : (
            groupedFiltered.map((group) => (
              <div key={group.name} role="group" aria-label={group.name} className="mb-1 last:mb-0">
                <div className="t-micro px-2.5 pb-1 pt-2 font-semibold tracking-[0.02em] text-muted-foreground/80">
                  {group.name}
                </div>
                {group.items.map(({ item, index: idx }) => (
                  <button
                    key={item.id}
                    id={`${listId}-${idx}`}
                    role="option"
                    aria-selected={idx === activeIndex}
                    tabIndex={-1}
                    type="button"
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => execute(item)}
                    className={`flex w-full items-center justify-between gap-2 rounded-[var(--control-inner-radius)] px-2.5 py-2 text-left text-xs transition-colors ${
                      idx === activeIndex
                        ? "bg-accent text-accent-foreground"
                        : "text-foreground hover:bg-foreground/[0.03]"
                    }`}
                  >
                    <span className="truncate font-medium">{item.label}</span>
                    {item.hint ? (
                      <span className="num shrink-0 font-mono text-[10px] text-muted-foreground">
                        {item.hint}
                      </span>
                    ) : null}
                  </button>
                ))}
              </div>
            ))
          )}
        </div>

        <div className="flex items-center justify-between gap-3 border-t border-border/45 px-3 py-1.5 text-[11px] text-muted-foreground">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="inline-flex items-center gap-1">
              <kbd className="rounded border border-border/55 bg-well-sub px-1 py-0.5 font-mono text-[10px] leading-none">
                ↑↓
              </kbd>
              <span>{lang === "en" ? "Navigate" : "导航"}</span>
            </span>
            <span className="inline-flex items-center gap-1">
              <kbd className="rounded border border-border/55 bg-well-sub px-1 py-0.5 font-mono text-[10px] leading-none">
                ↵
              </kbd>
              <span>{lang === "en" ? "Run" : "执行"}</span>
            </span>
            <span className="inline-flex items-center gap-1">
              <kbd className="rounded border border-border/55 bg-well-sub px-1 py-0.5 font-mono text-[10px] leading-none">
                Esc
              </kbd>
              <span>{lang === "en" ? "Close" : "关闭"}</span>
            </span>
          </div>
          {filtered.length > 0 ? (
            <span className="num shrink-0 text-[10px] text-muted-foreground/80">
              {lang === "en" ? `${filtered.length} items` : `${filtered.length} 项`}
            </span>
          ) : null}
        </div>
      </div>
    </Modal>
  );
}
