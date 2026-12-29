import { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { AppTab, Currency, EventConnectionState, ThemeMode, UsageMeta } from "../types";
import { fmtRelativeIso } from "../lib/format";
import { useI18n } from "../lib/i18n";
import { Button } from "./Button";
import { ProviderMark } from "./ProviderMark";
import { useDropdownMenu } from "./useDropdownMenu";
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
  const navRef = useRef<HTMLElement>(null);
  const navIndicatorRef = useRef<HTMLSpanElement>(null);
  const navPositionedRef = useRef(false);
  const {
    containerRef: statusContainerRef,
    triggerRef: statusTriggerRef,
    menuRef: statusMenuRef,
    onKeyDown: onStatusKeyDown,
  } = useDropdownMenu(statusOpen, setStatusOpen, "dialog");

  useLayoutEffect(() => {
    const nav = navRef.current;
    const indicator = navIndicatorRef.current;
    if (!nav || !indicator) return;
    let rafId: number | null = null;
    const measure = () => {
      const active = nav.querySelector<HTMLButtonElement>('button[aria-current="page"]');
      if (!active || !active.offsetWidth) {
        indicator.hidden = true;
        navPositionedRef.current = false;
        delete indicator.dataset.ready;
        return;
      }
      const { offsetLeft, offsetTop, offsetWidth, offsetHeight } = active;
      indicator.style.transform = `translate3d(${offsetLeft}px, ${offsetTop - 2}px, 0)`;
      indicator.style.width = `${offsetWidth}px`;
      indicator.style.height = `${offsetHeight}px`;
      indicator.hidden = false;
      if (!navPositionedRef.current) {
        navPositionedRef.current = true;
        rafId = window.requestAnimationFrame(() => {
          indicator.dataset.ready = "true";
        });
      }
    };
    measure();
    if (typeof ResizeObserver === "undefined") {
      return () => {
        if (rafId !== null) window.cancelAnimationFrame(rafId);
      };
    }
    const observer = new ResizeObserver(measure);
    observer.observe(nav);
    for (const button of nav.querySelectorAll("button")) observer.observe(button);
    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      observer.disconnect();
    };
  }, [activeTab, lang]);

  const navItems: { id: AppTab; label: string; icon: typeof IconOverview }[] = [
    { id: "usage", label: t("nav_usage"), icon: IconInsights },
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

  const statusText = errorTools.length > 0
    ? `${errorTools.length} ${t("sources_error_suffix")}`
    : eventState === "connected"
      ? `${t("live")} · ${fmtRelativeIso(meta?.scannedAt)}`
      : eventState === "reconnecting" ? t("reconnecting") : t("connecting");

  return (
    <header className="sticky top-0 z-40 border-b border-border/50 bg-background">
      <a href="#main-content" className="sr-only focus:not-sr-only focus:fixed focus:left-2 focus:top-2 focus:z-50 focus:rounded-md focus:bg-primary focus:px-3 focus:py-2 focus:text-primary-foreground">
        跳至主内容
      </a>
      <div className="mx-auto flex min-h-14 max-w-[1360px] flex-wrap items-center justify-between gap-x-3 gap-y-2 px-4 py-2 sm:px-6">
        <div className="flex min-w-0 flex-wrap items-center gap-x-5 gap-y-2">
          <div className="flex items-center gap-2.5">
            <BrandMark size={24} />
            <div className="flex items-baseline gap-1.5">
              <span className="text-sm font-semibold text-foreground">
                TokenPulse
              </span>
              {meta?.readOnly ? (
                <span className="rounded bg-primary/15 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                  {t("readonly")}
                </span>
              ) : null}
            </div>
          </div>

          <nav
            ref={navRef}
            aria-label="Main navigation"
            className="tp-tray relative flex flex-wrap items-center gap-0.5"
          >
            <span
              ref={navIndicatorRef}
              aria-hidden="true"
              hidden
              className="tp-segmented-indicator"
            />
            {navItems.map(({ id, label, icon: Icon }) => {
              const active = activeTab === id;
              return (
                <button
                  key={id}
                  type="button"
                  aria-current={active ? "page" : undefined}
                  onClick={() => onTabChange(id)}
                  className={`relative z-[1] inline-grid touch-manipulation place-items-center whitespace-nowrap px-3 py-1 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 motion-safe:transition-[color,transform] motion-safe:active:scale-[0.98] ${
                    active
                      ? "font-medium text-foreground"
                      : "font-normal text-muted-foreground hover:text-foreground"
                  }`}
                >
                  {/* Reserve medium-weight width so switching tabs never shifts neighbors. */}
                  <span
                    aria-hidden="true"
                    className="pointer-events-none invisible col-start-1 row-start-1 inline-flex select-none items-center gap-1.5 font-medium"
                  >
                    <Icon size={14} />
                    <span>{label}</span>
                  </span>
                  <span className="col-start-1 row-start-1 inline-flex items-center gap-1.5">
                    <Icon
                      size={14}
                      className={active ? "text-primary" : "text-current"}
                    />
                    <span>{label}</span>
                  </span>
                </button>
              );
            })}
          </nav>
        </div>

        <div className="flex items-center gap-1.5">
          {/* Command Palette trigger (Ctrl+K / Cmd+K) */}
          <Button
            variant="surface"
            onClick={onOpenCommandPalette}
            aria-label={t("command_palette")}
            title={`${t("command_palette")} (Ctrl+K)`}
          >
            <IconSearch size={13} className="opacity-75" />
            <span className="hidden md:inline">{t("command_palette")}</span>
            <kbd className="hidden rounded border border-border/55 bg-foreground/[0.045] px-1 py-0.5 font-mono text-[10px] text-muted-foreground/85 md:inline">
              ⌘K
            </kbd>
          </Button>

          {/* Live service & per-device tool status pill + popover */}
          <div ref={statusContainerRef} onKeyDown={onStatusKeyDown} className="relative">
            <Button
              ref={statusTriggerRef}
              variant="surface"
              active={statusOpen}
              aria-expanded={statusOpen}
              aria-haspopup="dialog"
              aria-label={`${t("devices_and_sources")}：${statusText}`}
              onClick={() => setStatusOpen((prev) => !prev)}
              title={t("devices_and_sources")}
            >
              <span className={`h-2 w-2 rounded-full ${liveDotClass}`} />
              <span aria-live="polite" className="num sr-only sm:not-sr-only">{statusText}</span>
            </Button>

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
                    <Button
                      variant="surface"
                      disabled={refreshing || Boolean(meta?.readOnly)}
                      onClick={onRefresh}
                      size="sm"
                    >
                      <IconRefresh size={11} className={refreshing ? "icon-spin text-primary" : ""} />
                      <span>{refreshing ? t("rescanning") : t("rescan_now")}</span>
                    </Button>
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
                  <dt className="text-muted-foreground">{t("fx_rate")}</dt>
                  <dd className="num text-right text-foreground">
                    1 USD = {(meta?.fxRate && meta.fxRate > 0 ? meta.fxRate : 6.67).toFixed(2)} CNY
                  </dd>
                </dl>

                {/* Per-device status */}
                {(meta?.devices?.length ?? 0) > 0 ? (
                  <div className="border-t border-border/60 pt-2.5">
                    <div className="mb-1.5 text-[11px] font-medium text-muted-foreground">
                      {t("devices_and_sources")}
                    </div>
                    <div className="divide-y divide-border/60">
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
                            className="flex items-center justify-between gap-2 py-1.5 text-[11px]"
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
                              <span className="rounded bg-secondary px-1 py-0.5 text-[9px] text-muted-foreground">
                                {kindLabel}
                              </span>
                            </div>
                            <span className="num shrink-0 text-[10px] text-muted-foreground">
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

                <div className="divide-y divide-border/60 border-t border-border/60">
                  {(meta?.tools ?? []).map((source) => {
                    const badge = statusBadge[source.status] ?? statusBadge.pending!;
                    return (
                      <div key={source.id} className="flex items-center justify-between py-1.5">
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
                <div className="mt-2 border-t border-border/60 pt-2 text-[10px] leading-relaxed text-muted-foreground">
                  <div className="font-medium text-foreground">{t("update_channel_title")}</div>
                  <p className="mt-0.5">{t("update_channel_summary")}</p>
                </div>
                  </div>,
                  document.body,
                )
              : null}
          </div>

          <Button
            variant="surface"
            onClick={onRefresh}
            disabled={refreshing || Boolean(meta?.readOnly)}
            aria-label={refreshing ? t("rescanning") : t("rescan_now")}
            title={t("rescan_now")}
          >
            <IconRefresh size={14} className={refreshing ? "icon-spin text-primary" : ""} />
          </Button>

          <Button
            variant="surface"
            onClick={onToggleCurrency}
            aria-label={t("switch_currency")}
            title={t("switch_currency")}
          >
            {currency === "CNY" ? "¥ CNY" : "$ USD"}
          </Button>

          <Button
            variant="surface"
            onClick={toggleLang}
            aria-label={t("switch_lang")}
            title={t("switch_lang")}
          >
            {lang === "zh-CN" ? "中" : "EN"}
          </Button>

          <Button
            variant="surface"
            onClick={onCycleTheme}
            aria-label={t("cycle_theme")}
            title={t("cycle_theme")}
          >
            {theme === "light" ? (
              <IconSun size={14} />
            ) : theme === "dark" ? (
              <IconMoon size={14} />
            ) : (
              <IconMonitor size={14} />
            )}
          </Button>
        </div>
      </div>
    </header>
  );
}
