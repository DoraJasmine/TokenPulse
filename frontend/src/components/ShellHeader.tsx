import { useEffect, useRef, useState } from "react";
import type { AppTab, Currency, EventConnectionState, ThemeMode, UsageMeta } from "../types";
import { fmtRelativeIso } from "../lib/format";
import { useI18n } from "../lib/i18n";
import { ProviderMark } from "./ProviderMark";
import {
  BrandMark,
  IconBlocks,
  IconInsights,
  IconMonitor,
  IconMoon,
  IconOverview,
  IconRefresh,
  IconSearch,
  IconSessions,
  IconSettings,
  IconSun,
} from "./Icons";

interface ShellHeaderProps {
  activeTab: AppTab;
  onTabChange: (tab: AppTab) => void;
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
}

export function ShellHeader({
  activeTab,
  onTabChange,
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
}: ShellHeaderProps) {
  const { lang, toggleLang, t } = useI18n();
  const [statusOpen, setStatusOpen] = useState(false);
  const popoverRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!statusOpen) return undefined;
    const onPointerDown = (event: MouseEvent) => {
      if (popoverRef.current && !popoverRef.current.contains(event.target as Node)) {
        setStatusOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setStatusOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [statusOpen]);

  const navItems: { id: AppTab; label: string; icon: typeof IconOverview }[] = [
    { id: "overview", label: t("nav_overview"), icon: IconOverview },
    { id: "insights", label: t("nav_insights"), icon: IconInsights },
    { id: "quota", label: t("nav_quota"), icon: IconMonitor },
    { id: "sessions", label: t("nav_sessions"), icon: IconSessions },
    { id: "extensions", label: t("nav_extensions"), icon: IconBlocks },
    { id: "settings", label: t("nav_settings"), icon: IconSettings },
  ];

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

  const themeTitle =
    theme === "dark"
      ? t("cycle_theme")
      : theme === "light"
        ? t("cycle_theme")
        : t("cycle_theme");

  return (
    <header className="sticky top-0 z-40 border-b border-border/70 bg-background/85 backdrop-blur-md">
      <div className="mx-auto flex min-h-[52px] max-w-[1360px] flex-wrap items-center justify-between gap-x-3 gap-y-2 px-4 py-2 sm:px-6">
        <div className="flex min-w-0 flex-wrap items-center gap-x-5 gap-y-2">
          <div className="flex items-center gap-2.5">
            <BrandMark size={24} />
            <div className="flex items-baseline gap-1.5">
              <span className="text-sm font-semibold tracking-tight text-foreground">
                DoraMonitor
              </span>
              {meta?.readOnly ? (
                <span className="rounded bg-primary/15 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                  {t("readonly")}
                </span>
              ) : null}
            </div>
          </div>

          <nav
            aria-label="Main navigation"
            className="flex flex-wrap items-center gap-1 rounded-lg bg-secondary/70 p-0.5"
          >
            {navItems.map(({ id, label, icon: Icon }) => {
              const active = activeTab === id;
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => onTabChange(id)}
                  className={
                    active
                      ? "inline-flex items-center gap-1.5 rounded-md border border-primary/35 bg-primary/10 px-3 py-1.5 text-xs font-semibold text-foreground shadow-sm transition-colors"
                      : "inline-flex items-center gap-1.5 rounded-md border border-transparent px-3 py-1.5 text-xs font-normal text-muted-foreground transition-colors hover:bg-background/70 hover:text-foreground"
                  }
                >
                  <Icon size={14} />
                  <span>{label}</span>
                </button>
              );
            })}
          </nav>
        </div>

        <div className="flex items-center gap-1.5">
          {/* Command Palette trigger (Ctrl+K / Cmd+K) */}
          <button
            type="button"
            onClick={onOpenCommandPalette}
            title={`${t("command_palette")} (Ctrl+K)`}
            className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border/80 bg-card/80 px-2.5 text-xs text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
          >
            <IconSearch size={13} />
            <span className="hidden md:inline">{t("command_palette")}</span>
            <kbd className="hidden rounded border border-border/80 bg-secondary/70 px-1 py-0.5 font-mono text-[10px] md:inline">
              ⌘K
            </kbd>
          </button>

          {/* Live service & per-device tool status pill + popover */}
          <div ref={popoverRef} className="relative">
            <button
              type="button"
              aria-expanded={statusOpen}
              onClick={() => setStatusOpen((prev) => !prev)}
              className="inline-flex h-8 items-center gap-2 rounded-md border border-border/80 bg-card/80 px-2.5 text-xs text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
              title={t("devices_and_sources")}
            >
              <span className={`h-2 w-2 rounded-full ${liveDotClass}`} />
              <span className="hidden sm:inline">
                {errorTools.length > 0
                  ? `${errorTools.length} ${t("sources_error_suffix")}`
                  : eventState === "connected"
                    ? `${t("live")} · ${fmtRelativeIso(meta?.scannedAt)}`
                    : eventState === "reconnecting"
                      ? t("reconnecting")
                      : t("connecting")}
              </span>
            </button>

            {statusOpen ? (
              <div className="absolute right-0 top-10 z-50 w-[22rem] max-w-[92vw] rounded-lg border border-border bg-card p-3.5 text-xs shadow-panel">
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
                      className="inline-flex items-center gap-1 rounded border border-border/80 bg-secondary/50 px-2 py-0.5 text-[11px] text-foreground transition-colors hover:bg-secondary disabled:opacity-45"
                    >
                      <IconRefresh size={11} className={refreshing ? "animate-spin text-primary" : ""} />
                      <span>{refreshing ? t("rescanning") : t("rescan_now")}</span>
                    </button>
                  </div>
                </div>

                <dl className="mb-3 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5 rounded-md bg-secondary/50 p-2.5 text-[11px]">
                  <dt className="text-muted-foreground">{t("service_url")}</dt>
                  <dd className="truncate text-right font-mono text-foreground">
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
                  <dd className="text-right text-foreground">{fmtRelativeIso(meta?.scannedAt)}</dd>
                  <dt className="text-muted-foreground">{t("fx_rate")}</dt>
                  <dd className="num text-right text-foreground">
                    1 USD = {(meta?.fxRate ?? 6.67).toFixed(2)} CNY
                  </dd>
                </dl>

                {/* Per-device status */}
                {(meta?.devices?.length ?? 0) > 0 ? (
                  <div className="mb-3">
                    <div className="mb-1.5 text-[11px] font-medium text-muted-foreground">
                      {t("devices_and_sources")}
                    </div>
                    <div className="space-y-1 rounded-md border border-border/60 bg-secondary/25 p-2">
                      {(meta?.devices ?? []).map((dev) => {
                        const kindLabel =
                          dev.kind === "wsl"
                            ? t("device_wsl")
                            : dev.kind === "peer"
                              ? t("device_peer")
                              : t("device_local");
                        const avail = dev.available !== false;
                        return (
                          <div
                            key={dev.id}
                            className="flex items-center justify-between gap-2 text-[11px]"
                          >
                            <div className="flex min-w-0 items-center gap-1.5">
                              <span
                                className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                                  avail ? "bg-success" : "bg-muted-foreground/45"
                                }`}
                              />
                              <span className="truncate font-medium text-foreground">
                                {dev.id === "local" ? t("device_local") : dev.label}
                              </span>
                              <span className="rounded bg-secondary px-1 py-0.2 text-[9px] text-muted-foreground">
                                {kindLabel}
                              </span>
                            </div>
                            <span className="shrink-0 text-[10px] text-muted-foreground">
                              {dev.coveredSources && dev.coveredSources.length > 0
                                ? `${t("covered_by_sync")} (${dev.coveredSources.length})`
                                : avail
                                  ? t("device_available")
                                  : t("device_offline")}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ) : null}

                {/* 8-tool source installation status */}
                <div className="space-y-1">
                  {(meta?.tools ?? []).map((source) => {
                    const badge = statusBadge[source.status] ?? statusBadge.pending!;
                    return (
                      <div key={source.id} className="flex items-center justify-between py-0.5">
                        <div className="flex items-center gap-2">
                          <ProviderMark tool={source.id} label={source.label} size={15} />
                          <span className="text-foreground">{source.label}</span>
                        </div>
                        <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
                          {typeof source.sessions === "number" && source.sessions > 0 ? (
                            <span className="num">
                              {source.sessions} {t("sessions_unit")}
                            </span>
                          ) : null}
                          <span className="inline-flex items-center gap-1">
                            <span className={`h-1.5 w-1.5 rounded-full ${badge.dot}`} />
                            {badge.label}
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>

                {/* Explicit update channel notice */}
                <div className="mt-3 rounded-md border border-border/60 bg-secondary/30 p-2 text-[10px] leading-relaxed text-muted-foreground">
                  <div className="font-medium text-foreground">{t("update_channel_title")}</div>
                  <p className="mt-0.5">{t("update_channel_unavailable")}</p>
                </div>
              </div>
            ) : null}
          </div>

          <button
            type="button"
            onClick={onRefresh}
            disabled={refreshing || Boolean(meta?.readOnly)}
            title={t("rescan_now")}
            className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-border/80 bg-card/80 text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground disabled:opacity-45"
          >
            <IconRefresh size={14} className={refreshing ? "animate-spin text-primary" : ""} />
          </button>

          <button
            type="button"
            onClick={onToggleCurrency}
            title={t("switch_currency")}
            className="inline-flex h-8 items-center rounded-md border border-border/80 bg-card/80 px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
          >
            {currency === "CNY" ? "¥ CNY" : "$ USD"}
          </button>

          <button
            type="button"
            onClick={toggleLang}
            title={t("switch_lang")}
            className="inline-flex h-8 items-center rounded-md border border-border/80 bg-card/80 px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
          >
            {lang === "zh-CN" ? "中" : "EN"}
          </button>

          <button
            type="button"
            onClick={onCycleTheme}
            title={themeTitle}
            className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-border/80 bg-card/80 text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
          >
            {theme === "light" ? (
              <IconSun size={14} />
            ) : theme === "dark" ? (
              <IconMoon size={14} />
            ) : (
              <IconMonitor size={14} />
            )}
          </button>
        </div>
      </div>
    </header>
  );
}
