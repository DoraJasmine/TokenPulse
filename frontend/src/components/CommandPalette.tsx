import { useEffect, useMemo, useRef, useState } from "react";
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
  onNavigate: (tab: AppTab, extra?: { extensionsSection?: "mcp" | "skills"; settingsSection?: "general" | "sync" | "about" }) => void;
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
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);

  useEffect(() => {
    if (open) {
      setQuery("");
      setActiveIndex(0);
      window.setTimeout(() => inputRef.current?.focus(), 0);
    }
  }, [open]);

  const commands = useMemo<CommandItem[]>(() => {
    const navGroup = lang === "en" ? "Navigation" : "导航";
    const actGroup = lang === "en" ? "Actions" : "操作";
    const toolGroup = lang === "en" ? "Tools" : "工具";
    const nav: CommandItem[] = [
      {
        id: "nav-overview",
        group: navGroup,
        label: t("nav_overview"),
        hint: "/",
        keywords: "overview home 总览 首页",
        run: () => onNavigate("overview"),
      },
      {
        id: "nav-insights",
        group: navGroup,
        label: t("nav_insights"),
        hint: "/usage",
        keywords: "insights usage logs 洞察 用量 请求明细",
        run: () => onNavigate("insights"),
      },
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
        id: "nav-mcp",
        group: navGroup,
        label: `${t("nav_extensions")} · MCP`,
        hint: "/extensions",
        keywords: "extensions mcp servers 扩展",
        run: () => onNavigate("extensions", { extensionsSection: "mcp" }),
      },
      {
        id: "nav-skills",
        group: navGroup,
        label: `${t("nav_extensions")} · Skills`,
        hint: "/extensions?section=skills",
        keywords: "extensions skills 技能",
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
        label: `${t("nav_settings")} · ${lang === "en" ? "About" : "关于"}`,
        hint: "/settings?section=about",
        keywords: "about version update license 关于 版本 更新",
        run: () => onNavigate("settings", { settingsSection: "about" }),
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

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  useEffect(() => {
    if (!open) return;
    itemRefs.current[activeIndex]?.scrollIntoView({ block: "nearest" });
  }, [open, activeIndex, filtered.length]);

  if (!open) return null;

  const execute = (item: CommandItem) => {
    onClose();
    item.run();
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={t("command_palette")}
      onClick={onClose}
      className="fixed inset-0 z-[70] flex items-start justify-center bg-black/55 px-4 pt-[12vh] backdrop-blur-sm"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            onClose();
          } else if (e.key === "ArrowDown") {
            e.preventDefault();
            setActiveIndex((idx) => (filtered.length > 0 ? (idx + 1) % filtered.length : 0));
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setActiveIndex((idx) =>
              filtered.length > 0 ? (idx - 1 + filtered.length) % filtered.length : 0,
            );
          } else if (e.key === "Enter" && filtered[activeIndex]) {
            e.preventDefault();
            execute(filtered[activeIndex]!);
          }
        }}
        className="w-full max-w-lg overflow-hidden rounded-xl border border-border bg-card shadow-panel"
      >
        <div className="flex items-center gap-2 border-b border-border/70 px-3.5 py-2.5">
          <IconSearch size={14} className="shrink-0 text-muted-foreground" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("command_placeholder")}
            className="w-full bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground/70"
          />
          <button
            type="button"
            aria-label="Close"
            onClick={onClose}
            className="rounded p-1 text-muted-foreground hover:bg-secondary hover:text-foreground"
          >
            <IconClose size={13} />
          </button>
        </div>

        <div className="max-h-80 overflow-y-auto p-1.5">
          {filtered.length === 0 ? (
            <div className="py-8 text-center text-xs text-muted-foreground">
              {t("command_empty")}
            </div>
          ) : (
            filtered.map((item, idx) => (
              <button
                key={item.id}
                ref={(el) => {
                  itemRefs.current[idx] = el;
                }}
                type="button"
                onMouseEnter={() => setActiveIndex(idx)}
                onClick={() => execute(item)}
                className={`flex w-full items-center justify-between gap-2 rounded-md px-3 py-2 text-left text-xs transition-colors ${
                  idx === activeIndex
                    ? "bg-accent text-accent-foreground"
                    : "text-foreground hover:bg-secondary/60"
                }`}
              >
                <div className="flex items-center gap-2">
                  <span className="rounded bg-secondary/70 px-1.5 py-0.5 text-[10px] text-muted-foreground">
                    {item.group}
                  </span>
                  <span className="font-medium">{item.label}</span>
                </div>
                {item.hint ? (
                  <span className="font-mono text-[10px] text-muted-foreground">{item.hint}</span>
                ) : null}
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
