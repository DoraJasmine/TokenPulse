import { useEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { AppTab, Currency, EventConnectionState, ThemeMode, UsageMeta } from "../types";
import type { SettingsSection } from "../lib/routing";
import { fmtRelativeIso } from "../lib/format";
import { useI18n } from "../lib/i18n";
import { useDropdownMenu } from "./useDropdownMenu";
import {
  desktopClose,
  desktopIsMaximized,
  desktopMinimize,
  desktopStartDragging,
  desktopToggleMaximize,
  getDesktopPlatform,
  getDesktopVersion,
  isDesktopRuntime,
} from "../lib/desktop";
import { AnimatedCollapse } from "./AnimatedCollapse";
import { MiddleTruncate } from "./MiddleTruncate";
import { ProviderMark } from "./ProviderMark";
import {
  BrandMark,
  IconBlocks,
  IconCheck,
  IconChevronLeft,
  IconChevronRight,
  IconInsights,
  IconMonitor,
  IconMoon,
  IconOverview,
  IconPanelLeftClose,
  IconPanelLeftOpen,
  IconRefresh,
  IconSearch,
  IconSessions,
  IconSettings,
  IconSun,
} from "./Icons";

const SETTINGS_SUB_ITEMS: {
  id: SettingsSection;
  labelZh: string;
  labelEn: string;
  icon: typeof IconSettings;
}[] = [
  { id: "general", labelZh: "通用与外观", labelEn: "General", icon: IconSettings },
  { id: "prices", labelZh: "模型定价", labelEn: "Pricing", icon: IconMonitor },
  { id: "tools", labelZh: "工具与数据源", labelEn: "Tools & Sources", icon: IconBlocks },
  { id: "sync", labelZh: "多设备与远程", labelEn: "Devices & Remote", icon: IconRefresh },
  { id: "integrations", labelZh: "CC Switch 桥接", labelEn: "CC Switch Bridge", icon: IconCheck },
];

interface DesktopShellProps {
  activeTab: AppTab;
  activeSettingsSection?: SettingsSection;
  outdatedRemoteCount?: number;
  breadcrumbSub?: string | null;
  onTabChange: (
    tab: AppTab,
    extra?: { extensionsSection?: "mcp" | "skills"; settingsSection?: SettingsSection },
  ) => void;
  canGoBack: boolean;
  canGoForward: boolean;
  onGoBack: () => void;
  onGoForward: () => void;
  sidebarCollapsed: boolean;
  onToggleSidebar: () => void;
  currency: Currency;
  onToggleCurrency: () => void;
  theme: ThemeMode;
  onCycleTheme: () => void;
  health: { status: "checking" } | { status: "ready"; pid: number } | { status: "unavailable" };
  eventState: EventConnectionState;
  meta: UsageMeta | null;
  refreshing: boolean;
  onRefresh: () => void;
  onOpenCommandPalette: () => void;
  updateVersion?: string | null;
  onOpenUpdate?: () => void;
  fullHeight?: boolean;
  children: ReactNode;
}

interface NavGroup {
  label: string;
  items: {
    key: string;
    id: AppTab;
    label: string;
    shortcut: string;
    icon: typeof IconOverview;
  }[];
}

export function DesktopShell({
  activeTab,
  activeSettingsSection = "general",
  outdatedRemoteCount = 0,
  breadcrumbSub,
  onTabChange,
  canGoBack,
  canGoForward,
  onGoBack,
  onGoForward,
  sidebarCollapsed,
  onToggleSidebar,
  currency,
  onToggleCurrency,
  theme,
  onCycleTheme,
  health,
  eventState,
  meta,
  refreshing,
  onRefresh,
  onOpenCommandPalette,
  updateVersion,
  onOpenUpdate,
  fullHeight = false,
  children,
}: DesktopShellProps) {
  const { lang, toggleLang, t } = useI18n();
  const isDesktop = isDesktopRuntime();
  const platform = getDesktopPlatform();
  const version = getDesktopVersion();
  const showWinControls = isDesktop && platform !== "macos";
  const isMacDesktop = isDesktop && platform === "macos";

  const [maximized, setMaximized] = useState(false);
  const [statusOpen, setStatusOpen] = useState(false);
  const [settingsExpanded, setSettingsExpanded] = useState(activeTab === "settings");
  const {
    containerRef: statusContainerRef,
    triggerRef: statusTriggerRef,
    menuRef: statusMenuRef,
    onKeyDown: onStatusKeyDown,
  } = useDropdownMenu(statusOpen, setStatusOpen, "dialog");

  // Auto-expand settings sub-items when navigating into Settings, auto-collapse when leaving
  useEffect(() => {
    setSettingsExpanded(activeTab === "settings");
  }, [activeTab]);

  useEffect(() => {
    if (!showWinControls) return undefined;
    let active = true;
    const syncMax = () => {
      desktopIsMaximized()
        .then((val) => {
          if (active) setMaximized(val);
        })
        .catch(() => {});
    };
    syncMax();
    window.addEventListener("resize", syncMax);
    return () => {
      active = false;
      window.removeEventListener("resize", syncMax);
    };
  }, [showWinControls]);

  const navGroups: NavGroup[] = [
    {
      label: lang === "en" ? "Monitor" : "监控观测",
      items: [
        { key: "usage", id: "usage", label: t("nav_usage"), shortcut: "1", icon: IconInsights },
        { key: "quota", id: "quota", label: t("nav_quota"), shortcut: "2", icon: IconMonitor },
      ],
    },
    {
      label: lang === "en" ? "Assets" : "资产与会话",
      items: [
        { key: "sessions", id: "sessions", label: t("nav_sessions"), shortcut: "3", icon: IconSessions },
        { key: "extensions", id: "extensions", label: t("nav_extensions"), shortcut: "4", icon: IconBlocks },
      ],
    },
    {
      label: lang === "en" ? "System" : "系统",
      items: [{ key: "settings", id: "settings", label: t("nav_settings"), shortcut: ",", icon: IconSettings }],
    },
  ];

  const isNavActive = (item: NavGroup["items"][number]) => item.id === activeTab;
  const outdatedRemoteTitle =
    lang === "en"
      ? `${outdatedRemoteCount} remote ${outdatedRemoteCount === 1 ? "device needs" : "devices need"} an update`
      : `${outdatedRemoteCount} 台远端设备待更新`;

  const activeNavLabel =
    navGroups.flatMap((g) => g.items).find(isNavActive)?.label ?? t("nav_usage");

  const statusBadge: Record<string, { label: string; dot: string }> = {
    ready: { label: t("status_ready"), dot: "bg-success" },
    "read-only": { label: t("status_readonly"), dot: "bg-primary" },
    unavailable: { label: t("status_unavailable"), dot: "bg-muted-foreground/40" },
    pending: { label: t("status_pending"), dot: "bg-warning" },
    error: { label: t("status_error"), dot: "bg-destructive" },
  };

  const errorTools = (meta?.tools ?? []).filter((tool) => tool.status === "error");
  const liveDotClass =
    health.status === "unavailable" || errorTools.length > 0
      ? "bg-destructive"
      : eventState === "connected"
        ? "bg-success"
        : "bg-warning";

  const deviceCount = meta?.devices?.length ?? 1;
  const sidebarLabel = lang === "en"
    ? sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar"
    : sidebarCollapsed ? "展开侧边栏" : "折叠侧边栏";
  const syncLabel = lang === "en" ? "Devices & sync status" : "设备与同步状态";

  const handleTitlebarMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!isDesktop || e.button !== 0) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest("button, input, a, [data-no-drag='true']")) return;
    if (e.detail === 2) {
      desktopToggleMaximize()
        .then(setMaximized)
        .catch(() => {});
    } else {
      desktopStartDragging();
    }
  };

  return (
    <div className="flex h-screen w-full flex-col overflow-hidden bg-background text-foreground select-none">
      <a href="#main-content" className="sr-only focus:not-sr-only focus:fixed focus:left-2 focus:top-2 focus:z-50 focus:rounded-md focus:bg-primary focus:px-3 focus:py-2 focus:text-primary-foreground">
        跳至主内容
      </a>
      {/* Zone 1: Integrated Custom Titlebar (40px) */}
      <header
        data-tauri-drag-region
        onMouseDown={handleTitlebarMouseDown}
        className="flex h-10 shrink-0 items-center justify-between border-b border-border/55 bg-sidebar"
      >
        <div
          className={`flex min-w-0 items-center gap-1.5 ${isMacDesktop ? "pl-[76px]" : "pl-2.5"}`}
        >
          <button
            type="button"
            onClick={onToggleSidebar}
            aria-expanded={!sidebarCollapsed}
            aria-label={sidebarLabel}
            title={`${sidebarLabel} (Ctrl+B)`}
            className="inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 motion-safe:active:scale-[0.96]"
          >
            {sidebarCollapsed ? <IconPanelLeftOpen size={14} /> : <IconPanelLeftClose size={14} />}
          </button>

          <div className="flex items-center gap-0.5">
            <button
              type="button"
              disabled={!canGoBack}
              onClick={onGoBack}
              aria-label={lang === "en" ? "Back" : "后退"}
              title={lang === "en" ? "Back (Alt+←)" : "后退 (Alt+←)"}
              className="inline-flex h-6 w-6 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:opacity-30"
            >
              <IconChevronLeft size={13} />
            </button>
            <button
              type="button"
              disabled={!canGoForward}
              onClick={onGoForward}
              aria-label={lang === "en" ? "Forward" : "前进"}
              title={lang === "en" ? "Forward (Alt+→)" : "前进 (Alt+→)"}
              className="inline-flex h-6 w-6 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:opacity-30"
            >
              <IconChevronRight size={13} />
            </button>
          </div>

          <div className="ml-1 flex min-w-0 items-center gap-1.5 text-xs">
            <span className="font-semibold text-foreground">TokenPulse</span>
            <span className="text-muted-foreground/50">/</span>
            <span className="truncate font-medium text-muted-foreground">{activeNavLabel}</span>
            {breadcrumbSub ? (
              <>
                <span className="text-muted-foreground/50">/</span>
                <MiddleTruncate
                  text={breadcrumbSub}
                  maxChars={32}
                  className="max-w-[220px] text-foreground/85"
                />
              </>
            ) : null}
            {meta?.readOnly ? (
              <span className="ml-1 rounded bg-primary/15 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                {t("readonly")}
              </span>
            ) : null}
          </div>
        </div>

        {/* Center Command Palette Trigger */}
        <button
          type="button"
          onClick={onOpenCommandPalette}
          aria-label={t("command_palette")}
          title={`${t("command_palette")} (Ctrl+K)`}
          className="hidden h-7 w-64 items-center justify-between rounded-md border border-border/80 bg-background/70 px-2.5 text-xs text-muted-foreground transition-colors hover:border-primary/40 hover:bg-secondary/70 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 md:flex lg:w-80"
        >
          <span className="inline-flex items-center gap-1.5 truncate">
            <IconSearch size={12} />
            <span className="truncate">
              {lang === "en" ? "Search" : "搜索或跳转"}
            </span>
          </span>
          <kbd className="rounded border border-border/80 bg-secondary/70 px-1 py-0.5 font-mono text-[10px]">
            {platform === "macos" ? "⌘K" : "Ctrl K"}
          </kbd>
        </button>

        {/* Right: Quick refresh + Windows/Linux native window controls */}
        <div className="flex h-full items-center">
          <button
            type="button"
            onClick={onOpenCommandPalette}
            aria-label={t("command_palette")}
            title={`${t("command_palette")} (Ctrl+K)`}
            className="mr-1 inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 md:hidden"
          >
            <IconSearch size={13} />
          </button>

          <button
            type="button"
            disabled={refreshing || Boolean(meta?.readOnly)}
            onClick={onRefresh}
            aria-label={refreshing ? t("rescanning") : t("rescan_now")}
            title={refreshing ? t("rescanning") : `${t("rescan_now")} (Ctrl+R)`}
            className="mr-1.5 inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:opacity-40"
          >
            <IconRefresh size={13} className={refreshing ? "icon-spin text-primary" : ""} />
          </button>

          {showWinControls ? (
            <div className="flex h-full items-stretch">
              <button
                type="button"
                aria-label="Minimize"
                onClick={desktopMinimize}
                className="inline-flex h-full w-11 items-center justify-center text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/40"
              >
                <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
                  <path d="M1 5.5h8" stroke="currentColor" strokeWidth="1.2" />
                </svg>
              </button>
              <button
                type="button"
                aria-label={maximized ? "Restore" : "Maximize"}
                onClick={() => {
                  desktopToggleMaximize()
                    .then(setMaximized)
                    .catch(() => {});
                }}
                className="inline-flex h-full w-11 items-center justify-center text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/40"
              >
                {maximized ? (
                  <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
                    <rect
                      x="1.5"
                      y="3"
                      width="5.5"
                      height="5.5"
                      stroke="currentColor"
                      strokeWidth="1.1"
                    />
                    <path
                      d="M3 3V1.5h5.5V7H7"
                      stroke="currentColor"
                      strokeWidth="1.1"
                    />
                  </svg>
                ) : (
                  <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
                    <rect
                      x="1.5"
                      y="1.5"
                      width="7"
                      height="7"
                      stroke="currentColor"
                      strokeWidth="1.1"
                    />
                  </svg>
                )}
              </button>
              <button
                type="button"
                aria-label="Close"
                onClick={desktopClose}
                className="inline-flex h-full w-11 items-center justify-center text-muted-foreground transition-colors hover:bg-destructive hover:text-destructive-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/40"
              >
                <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
                  <path
                    d="M2 2l6 6M8 2l-6 6"
                    stroke="currentColor"
                    strokeWidth="1.2"
                    strokeLinecap="round"
                  />
                </svg>
              </button>
            </div>
          ) : null}
        </div>
      </header>

      {/* Middle Area: Zone 2 (Left Sidebar) + Zone 3 (Main Viewport) */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* Zone 2: Collapsible Grouped Sidebar — icons keep fixed X/Y coordinates across fold/expand */}
        <aside
          className={`flex shrink-0 flex-col overflow-hidden border-r border-border/55 bg-sidebar transition-[width] duration-[280ms] [transition-timing-function:cubic-bezier(0.32,0.72,0,1)] motion-reduce:transition-none ${
            sidebarCollapsed ? "w-[56px]" : "w-[200px]"
          }`}
        >
          <div className="flex h-[46px] shrink-0 items-center gap-2.5 overflow-hidden px-[17px] pt-2 pb-1">
            <span className="shrink-0">
              <BrandMark size={22} />
            </span>
            <div
              aria-hidden={sidebarCollapsed}
              className={`min-w-0 overflow-hidden transition-opacity motion-reduce:transition-none ${
                sidebarCollapsed
                  ? "pointer-events-none opacity-0 duration-100"
                  : "opacity-100 duration-150 delay-75"
              }`}
            >
              <div className="truncate whitespace-nowrap text-xs font-semibold text-foreground">
                TokenPulse
              </div>
              <div className="num truncate whitespace-nowrap text-[10px] text-muted-foreground">
                {deviceCount > 1
                  ? lang === "en"
                    ? `${deviceCount} devices synced`
                    : `${deviceCount} 台设备已汇总`
                  : lang === "en"
                    ? "Local workspace"
                    : "本机观测工作台"}
              </div>
            </div>
          </div>

          <nav aria-label="Main navigation" className="flex-1 space-y-2.5 overflow-x-hidden overflow-y-auto px-2 py-2">
            {navGroups.map((group, groupIdx) => (
              <div key={group.label} className="space-y-0.5">
                <div className="relative flex h-6 items-center px-[12.5px]">
                  <span
                    aria-hidden={sidebarCollapsed}
                    className={`whitespace-nowrap text-[11px] font-medium text-muted-foreground/80 transition-opacity motion-reduce:transition-none ${
                      sidebarCollapsed
                        ? "pointer-events-none opacity-0 duration-100"
                        : "opacity-100 duration-150 delay-75"
                    }`}
                  >
                    {group.label}
                  </span>
                  {groupIdx > 0 ? (
                    <span
                      aria-hidden="true"
                      className={`pointer-events-none absolute inset-x-2 top-1/2 border-t border-border/50 transition-opacity duration-150 motion-reduce:transition-none ${
                        sidebarCollapsed ? "opacity-100" : "opacity-0"
                      }`}
                    />
                  ) : null}
                </div>
                {group.items.map((item) => {
                  const { key, id, label, shortcut, icon: Icon } = item;
                  const active = isNavActive(item);
                  const isSettingsItem = id === "settings";
                  const showSettingsChildren = isSettingsItem && settingsExpanded && !sidebarCollapsed;
                  const railTooltip =
                    isSettingsItem && outdatedRemoteCount > 0
                      ? `${label} · ${outdatedRemoteTitle} (Ctrl+${shortcut})`
                      : `${label} (Ctrl+${shortcut})`;
                  return (
                    <div key={key} className="space-y-0.5">
                      <button
                        type="button"
                        aria-current={active ? "page" : undefined}
                        aria-label={sidebarCollapsed ? railTooltip : undefined}
                        aria-expanded={isSettingsItem && !sidebarCollapsed ? showSettingsChildren : undefined}
                        onClick={() => {
                          if (isSettingsItem) {
                            if (activeTab === "settings") {
                              setSettingsExpanded((prev) => !prev);
                            } else {
                              setSettingsExpanded(true);
                              onTabChange("settings", { settingsSection: activeSettingsSection });
                            }
                            return;
                          }
                          onTabChange(id);
                        }}
                        title={sidebarCollapsed ? railTooltip : undefined}
                        className={`group relative flex h-8 w-full touch-manipulation items-center overflow-hidden rounded-md pl-[12.5px] pr-2.5 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/40 ${
                          active
                            ? "bg-primary/[0.12] font-medium text-foreground"
                            : "text-muted-foreground hover:bg-secondary/70 hover:text-foreground"
                        }`}
                      >
                        <span
                          aria-hidden="true"
                          className={`absolute left-0 top-1.5 bottom-1.5 w-[2.5px] rounded-r bg-primary transition-[opacity,transform] duration-150 motion-reduce:transition-none ${
                            active ? "scale-y-100 opacity-100" : "scale-y-50 opacity-0"
                          }`}
                        />
                        <span className="relative inline-flex shrink-0 items-center justify-center">
                          <Icon
                            size={15}
                            className={
                              active ? "text-primary" : "text-muted-foreground transition-colors group-hover:text-foreground"
                            }
                          />
                          {sidebarCollapsed && isSettingsItem && outdatedRemoteCount > 0 ? (
                            <span
                              aria-hidden="true"
                              className="absolute -right-1 -top-1 h-2 w-2 rounded-full bg-warning ring-2 ring-sidebar"
                            />
                          ) : null}
                        </span>
                        <span
                          aria-hidden={sidebarCollapsed}
                          className={`ml-2.5 flex min-w-0 flex-1 items-center justify-between transition-opacity motion-reduce:transition-none ${
                            sidebarCollapsed
                              ? "pointer-events-none opacity-0 duration-100"
                              : "opacity-100 duration-150 delay-75"
                          }`}
                        >
                          <span className="truncate whitespace-nowrap">{label}</span>
                          {isSettingsItem ? (
                            <span className="num flex shrink-0 items-center gap-1.5">
                              {outdatedRemoteCount > 0 && !showSettingsChildren ? (
                                <span
                                  title={outdatedRemoteTitle}
                                  className="num rounded-full bg-warning/15 px-1.5 py-0.5 text-[10px] font-medium text-warning"
                                >
                                  {outdatedRemoteCount}
                                </span>
                              ) : null}
                              <IconChevronRight
                                size={12}
                                className={`text-muted-foreground/80 transition-transform duration-200 motion-reduce:transition-none ${
                                  showSettingsChildren ? "rotate-90" : ""
                                }`}
                              />
                            </span>
                          ) : (
                            <span
                              aria-hidden="true"
                              className="num ml-2 shrink-0 font-mono text-[10px] text-muted-foreground/60 opacity-0 transition-opacity group-hover:opacity-100"
                            >
                              ^{shortcut}
                            </span>
                          )}
                        </span>
                      </button>

                      {isSettingsItem ? (
                        <AnimatedCollapse open={showSettingsChildren}>
                          <div className="ml-3 space-y-0.5 border-l border-border/70 pl-2 pt-0.5">
                            {SETTINGS_SUB_ITEMS.map((sub) => {
                              const SubIcon = sub.icon;
                              const showCount = sub.id === "sync" && outdatedRemoteCount > 0;
                              const subActive =
                                activeTab === "settings" && activeSettingsSection === sub.id;
                              return (
                                <button
                                  key={sub.id}
                                  type="button"
                                  onClick={() =>
                                    onTabChange("settings", { settingsSection: sub.id })
                                  }
                                  aria-current={subActive ? "page" : undefined}
                                  className={`flex w-full items-center justify-between gap-1.5 rounded-md px-2 py-1.5 text-left text-[11.5px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/40 ${
                                    subActive
                                      ? "bg-accent font-medium text-accent-foreground"
                                      : "text-muted-foreground hover:bg-secondary/70 hover:text-foreground"
                                  }`}
                                >
                                  <span className="flex min-w-0 items-center gap-1.5">
                                    <SubIcon size={13} className="shrink-0" />
                                    <span className="truncate whitespace-nowrap">
                                      {lang === "en" ? sub.labelEn : sub.labelZh}
                                    </span>
                                  </span>
                                  {showCount ? (
                                    <span
                                      title={outdatedRemoteTitle}
                                      className="num shrink-0 rounded-full bg-warning/15 px-1 py-0.5 text-[10px] font-medium text-warning"
                                    >
                                      {outdatedRemoteCount}
                                    </span>
                                  ) : null}
                                </button>
                              );
                            })}
                          </div>
                        </AnimatedCollapse>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            ))}
          </nav>

          {/* Compact sidebar bottom summary */}
          <div className="border-t border-border/60 p-2">
            <button
              type="button"
              onClick={() => onTabChange("settings")}
              aria-label={sidebarCollapsed ? syncLabel : undefined}
              title={sidebarCollapsed ? syncLabel : undefined}
              className="flex h-11 w-full items-center gap-2.5 overflow-hidden rounded-md bg-secondary/45 pl-[16px] pr-2 text-left text-[11px] text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/40"
            >
              <span className={`h-2 w-2 shrink-0 rounded-full ${liveDotClass}`} />
              <div
                aria-hidden={sidebarCollapsed}
                className={`min-w-0 flex-1 overflow-hidden transition-opacity motion-reduce:transition-none ${
                  sidebarCollapsed
                    ? "pointer-events-none opacity-0 duration-100"
                    : "opacity-100 duration-150 delay-75"
                }`}
              >
                <div className="num truncate whitespace-nowrap font-medium text-foreground/90">
                  {errorTools.length > 0
                    ? lang === "en"
                      ? `${errorTools.length} source error(s)`
                      : `${errorTools.length} 个数据源异常`
                    : lang === "en"
                      ? `${(meta?.tools ?? []).filter((x) => x.status === "ready").length} tools ready`
                      : `${(meta?.tools ?? []).filter((x) => x.status === "ready").length} 个工具就绪`}
                </div>
                <div className="num truncate whitespace-nowrap text-[10px] text-muted-foreground">
                  {fmtRelativeIso(meta?.scannedAt)}
                </div>
              </div>
            </button>
          </div>
        </aside>

        {/* Zone 3: Independent Scrollable Main Viewport */}
        <main
          id="main-content"
          tabIndex={-1}
          className={`min-w-0 flex-1 select-text focus:outline-none ${
            fullHeight ? "flex flex-col overflow-hidden" : "overflow-y-auto [scrollbar-gutter:stable]"
          }`}
        >
          {fullHeight ? (
            <div className="flex h-full min-h-0 w-full flex-col overflow-hidden">{children}</div>
          ) : (
            <div className="mx-auto w-full max-w-[1680px] px-5 py-4">{children}</div>
          )}
        </main>
      </div>

      {/* Zone 4: Compact Bottom Status Bar (28px) */}
      <footer className="flex h-7 shrink-0 items-center justify-between border-t border-border/55 bg-sidebar/80 px-3 text-[11px] text-muted-foreground">
        <div className="flex min-w-0 items-center gap-3">
          {/* Upward Service & Device Diagnostics Popover */}
          <div ref={statusContainerRef} onKeyDown={onStatusKeyDown} className="relative">
            <button
              ref={statusTriggerRef}
              type="button"
              aria-expanded={statusOpen}
              aria-haspopup="dialog"
              onClick={() => setStatusOpen((prev) => !prev)}
              className="inline-flex h-[22px] items-center gap-1.5 rounded px-1.5 transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
            >
              <span className={`h-1.5 w-1.5 rounded-full ${liveDotClass}`} />
              <span aria-live="polite" className="num truncate">
                {errorTools.length > 0
                  ? `${errorTools.length} ${t("sources_error_suffix")}`
                  : eventState === "connected"
                    ? `${t("live")} · ${fmtRelativeIso(meta?.scannedAt)}`
                    : eventState === "reconnecting"
                      ? t("reconnecting")
                      : t("connecting")}
              </span>
            </button>

            {statusOpen && typeof document !== "undefined"
              ? createPortal(
                  <div
                    ref={statusMenuRef}
                    role="dialog"
                    aria-label={t("service_status")}
                    className="tp-well tp-popover-panel fixed z-[80] max-h-[min(75dvh,var(--menu-height,75dvh))] w-[22rem] max-w-[min(92vw,var(--menu-available))] overflow-y-auto overscroll-contain p-3.5 text-xs shadow-panel select-text"
                  >
                    <div className="mb-2.5 flex items-center justify-between gap-2">
                      <span className="font-semibold text-foreground">{t("service_status")}</span>
                      <div className="flex items-center gap-2">
                        <span className="num text-[11px] text-muted-foreground">
                          {health.status === "ready" ? `PID ${health.pid}` : health.status}
                        </span>
                        <button
                          type="button"
                          disabled={refreshing || Boolean(meta?.readOnly)}
                          onClick={onRefresh}
                          className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] text-foreground transition-colors hover:bg-secondary disabled:opacity-45"
                        >
                          <IconRefresh size={11} className={refreshing ? "icon-spin text-primary" : ""} />
                          <span>{refreshing ? t("rescanning") : t("rescan_now")}</span>
                        </button>
                      </div>
                    </div>

                    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5 border-t border-border/60 py-2.5 text-[11px]">
                      <dt className="text-muted-foreground">{t("service_url")}</dt>
                      <dd className="num truncate text-right font-mono text-foreground">
                        {window.location.origin}
                      </dd>
                      <dt className="text-muted-foreground">{t("live_channel")}</dt>
                      <dd className="text-right text-foreground">
                        {eventState === "connected"
                          ? t("sse_connected")
                          : eventState === "reconnecting"
                            ? t("reconnecting")
                            : t("connecting")}
                      </dd>
                      <dt className="text-muted-foreground">{t("last_scan")}</dt>
                      <dd className="num text-right text-foreground">{fmtRelativeIso(meta?.scannedAt)}</dd>
                    </dl>

                    {(meta?.tools?.length ?? 0) > 0 ? (
                      <div className="divide-y divide-border/60 border-t border-border/60">
                        {(meta?.tools ?? []).map((tool) => {
                          const badge = statusBadge[tool.status] ?? {
                            label: tool.status,
                            dot: "bg-muted-foreground/40",
                          };
                          return (
                            <div
                              key={tool.id}
                              className="flex items-center justify-between gap-2 py-1.5 text-[11px]"
                            >
                              <div className="flex min-w-0 items-center gap-1.5">
                                <ProviderMark tool={tool.id} label={tool.label} size={13} />
                                <span className="truncate text-foreground">{tool.label}</span>
                              </div>
                              <span className="inline-flex shrink-0 items-center gap-1 text-[10px] text-muted-foreground">
                                <span className={`h-1.5 w-1.5 rounded-full ${badge.dot}`} />
                                {badge.label}
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    ) : null}
                  </div>,
                  document.body,
                )
              : null}
          </div>

          <span className="hidden text-muted-foreground/70 sm:inline num">
            1 USD = {(meta?.fxRate && meta.fxRate > 0 ? meta.fxRate : 6.67).toFixed(2)} CNY
          </span>
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={onToggleCurrency}
            aria-label={lang === "en" ? `Switch currency (${currency})` : `切换币种（当前 ${currency}）`}
            title={lang === "en" ? "Switch currency" : "切换币种"}
            className="h-[20px] rounded px-1.5 font-mono text-[10px] font-medium transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
          >
            {currency}
          </button>
          <button
            type="button"
            onClick={toggleLang}
            aria-label={lang === "en" ? "Switch language" : "切换语言"}
            title={lang === "en" ? "Switch language" : "切换语言"}
            className="h-[20px] rounded px-1.5 text-[10px] font-medium transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
          >
            {lang === "zh-CN" ? "中" : "EN"}
          </button>
          <button
            type="button"
            onClick={onCycleTheme}
            aria-label={t("cycle_theme")}
            title={t("cycle_theme")}
            className="inline-flex h-[20px] items-center gap-1 rounded px-1.5 text-[10px] hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
          >
            {theme === "dark" ? (
              <IconMoon size={11} />
            ) : theme === "light" ? (
              <IconSun size={11} />
            ) : (
              <IconMonitor size={11} />
            )}
            <span className="hidden sm:inline">{theme}</span>
          </button>
          {updateVersion && onOpenUpdate ? (
            <button
              type="button"
              onClick={onOpenUpdate}
              title={`发现新版本 v${updateVersion}，点击查看并更新`}
              className="ml-1 inline-flex h-[20px] items-center gap-1 rounded bg-primary/15 px-1.5 font-mono text-[10px] font-semibold text-primary hover:bg-primary/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
            >
              <span className="num">↑ 新版本 v{updateVersion}</span>
            </button>
          ) : (
            <span className="num ml-1 hidden font-mono text-[10px] text-muted-foreground/65 sm:inline">
              v{version}
            </span>
          )}
        </div>
      </footer>
    </div>
  );
}
