import { useEffect, useRef, useState } from "react";
import type { AppTab, Currency, EventConnectionState, ThemeMode, UsageMeta } from "../types";
import { fmtRelativeIso } from "../lib/format";
import { ProviderMark } from "./ProviderMark";
import {
  BrandMark,
  IconBlocks,
  IconInsights,
  IconMonitor,
  IconMoon,
  IconOverview,
  IconRefresh,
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
}

const NAV_ITEMS: { id: AppTab; label: string; icon: typeof IconOverview }[] = [
  { id: "overview", label: "总览", icon: IconOverview },
  { id: "insights", label: "洞察", icon: IconInsights },
  { id: "quota", label: "额度", icon: IconMonitor },
  { id: "sessions", label: "会话", icon: IconSessions },
  { id: "extensions", label: "扩展", icon: IconBlocks },
  { id: "settings", label: "设置", icon: IconSettings },
];

const STATUS_BADGE: Record<string, { label: string; dot: string }> = {
  ready: { label: "就绪", dot: "bg-success" },
  "read-only": { label: "只读", dot: "bg-primary" },
  unavailable: { label: "未安装", dot: "bg-muted-foreground/40" },
  pending: { label: "待扫描", dot: "bg-warning" },
  error: { label: "异常", dot: "bg-destructive" },
};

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
}: ShellHeaderProps) {
  const [statusOpen, setStatusOpen] = useState(false);
  const popoverRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!statusOpen) return undefined;
    const onPointerDown = (event: MouseEvent) => {
      if (popoverRef.current && !popoverRef.current.contains(event.target as Node)) {
        setStatusOpen(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  }, [statusOpen]);

  const errorTools = (meta?.tools ?? []).filter((tool) => tool.status === "error");
  const liveDotClass =
    health.status === "unavailable" || errorTools.length > 0
      ? "bg-destructive"
      : eventState === "connected"
        ? "bg-success"
        : "bg-warning";

  const themeTitle =
    theme === "dark" ? "主题：暗色（点击切换亮色）" : theme === "light" ? "主题：亮色（点击跟随系统）" : "主题：跟随系统（点击切换暗色）";

  return (
    <header className="sticky top-0 z-40 border-b border-border/70 bg-background/85 backdrop-blur-md">
      <div className="mx-auto flex min-h-13 max-w-[1360px] flex-wrap items-center justify-between gap-x-3 gap-y-2 px-4 py-2 sm:px-6">
        <div className="flex min-w-0 flex-wrap items-center gap-x-5 gap-y-2">
          <div className="flex items-center gap-2.5">
            <BrandMark size={24} />
            <div className="flex items-baseline gap-1.5">
              <span className="text-sm font-semibold tracking-tight text-foreground">DoraMonitor</span>
              {meta?.readOnly ? (
                <span className="rounded bg-primary/15 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                  只读
                </span>
              ) : null}
            </div>
          </div>

          <nav aria-label="主导航" className="flex items-center gap-1 rounded-lg bg-secondary/70 p-0.5">
            {NAV_ITEMS.map(({ id, label, icon: Icon }) => {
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
          {/* Live service status pill + popover */}
          <div ref={popoverRef} className="relative">
            <button
              type="button"
              onClick={() => setStatusOpen((prev) => !prev)}
              className="inline-flex h-8 items-center gap-2 rounded-md border border-border/80 bg-card/80 px-2.5 text-xs text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
              title="查看本地服务与 8 工具采集状态"
            >
              <span className={`h-2 w-2 rounded-full ${liveDotClass}`} />
              <span className="hidden sm:inline">
                {errorTools.length > 0
                  ? `${errorTools.length} 个来源异常`
                  : eventState === "connected"
                    ? `实时 · ${fmtRelativeIso(meta?.scannedAt)}`
                    : eventState === "reconnecting"
                      ? "重连中"
                      : "连接中"}
              </span>
            </button>

            {statusOpen ? (
              <div className="absolute right-0 top-10 z-50 w-80 rounded-lg border border-border bg-card p-3.5 text-xs shadow-panel">
                <div className="mb-2.5 flex items-center justify-between">
                  <span className="font-semibold text-foreground">本地服务状态</span>
                  <span className="num text-[11px] text-muted-foreground">
                    {health.status === "ready" ? `PID ${health.pid}` : health.status}
                  </span>
                </div>
                <dl className="mb-3 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5 rounded-md bg-secondary/50 p-2.5 text-[11px]">
                  <dt className="text-muted-foreground">服务地址</dt>
                  <dd className="truncate text-right font-mono text-foreground">{window.location.origin}</dd>
                  <dt className="text-muted-foreground">实时通道</dt>
                  <dd className="text-right text-foreground">
                    {eventState === "connected" ? "SSE 已连接" : eventState === "reconnecting" ? "重连中" : "连接中"}
                  </dd>
                  <dt className="text-muted-foreground">最近扫描</dt>
                  <dd className="text-right text-foreground">{fmtRelativeIso(meta?.scannedAt)}</dd>
                  <dt className="text-muted-foreground">参考汇率</dt>
                  <dd className="num text-right text-foreground">1 USD = {(meta?.fxRate ?? 6.67).toFixed(2)} CNY</dd>
                </dl>
                <div className="mb-1.5 text-[11px] font-medium text-muted-foreground">数据源状态</div>
                <div className="space-y-1">
                  {(meta?.tools ?? []).map((source) => {
                    const badge = STATUS_BADGE[source.status] ?? STATUS_BADGE.pending!;
                    return (
                      <div key={source.id} className="flex items-center justify-between py-0.5">
                        <div className="flex items-center gap-2">
                          <ProviderMark tool={source.id} label={source.label} size={15} />
                          <span className="text-foreground">{source.label}</span>
                        </div>
                        <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
                          {typeof source.sessions === "number" && source.sessions > 0 ? (
                            <span className="num">{source.sessions} 会话</span>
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
              </div>
            ) : null}
          </div>

          <button
            type="button"
            onClick={onRefresh}
            disabled={refreshing || Boolean(meta?.readOnly)}
            title="立即扫描本地用量日志"
            className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-border/80 bg-card/80 text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground disabled:opacity-45"
          >
            <IconRefresh size={14} className={refreshing ? "animate-spin text-primary" : ""} />
          </button>

          <button
            type="button"
            onClick={onToggleCurrency}
            title="切换显示币种（CNY / USD）"
            className="inline-flex h-8 items-center rounded-md border border-border/80 bg-card/80 px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
          >
            {currency === "CNY" ? "¥ CNY" : "$ USD"}
          </button>

          <button
            type="button"
            onClick={onCycleTheme}
            title={themeTitle}
            className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-border/80 bg-card/80 text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
          >
            {theme === "light" ? <IconSun size={14} /> : theme === "dark" ? <IconMoon size={14} /> : <IconMonitor size={14} />}
          </button>
        </div>
      </div>
    </header>
  );
}
