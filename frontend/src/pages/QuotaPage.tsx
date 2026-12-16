import { hasQuotaIdentity } from "../lib/quotaIdentity";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, FormEvent, ReactNode } from "react";
import { Button } from "../components/Button";
import {
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconClock,
  IconClose,
  IconRefresh,
  IconSettings,
} from "../components/Icons";
import { SingleSelect } from "../components/FilterDropdown";
import { HoverCard } from "../components/HoverCard";
import { PlanTierBadge } from "../components/PlanTierBadge";
import { ProviderMark } from "../components/ProviderMark";
import { QuotaRemainingBar } from "../components/quota/QuotaLinearMeter";
import { QuotaResetTimeline } from "../components/quota/QuotaResetTimeline";
import { SegmentedTabs } from "../components/SegmentedControl";
import { Switch } from "../components/Switch";
import {
  fetchSettings,
  registerHiddenCachePruner,
  saveAppSettings,
  WAKE_EVENT,
} from "../lib/api";
import { fmtFullTime, fmtMoney, fmtShortTime, fmtTokensCompact, toolColor } from "../lib/format";
import {
  groupProviderWindows,
  isBurnFasterThanPace,
  isSameQuotaResetWindow,
  normalizeDeviceLabels,
  partitionProviderWindows,
  quotaPrimaryLayout,
  resolveQuotaLevel,
  resolveUnavailableStatus,
  resolveWindowFreshness,
  selectFresherResetCredits,
  unavailableUrgencyRank,
  windowPaceRemaining,
} from "../lib/quotaPresentation";
import { collectResetsAhead, formatCompactCountdown } from "../lib/visualStats";
import {
  CACHE_TARGETS,
  calibrateQuota,
  clampQuotaPercent,
  confidenceBadge,
  fetchQuota,
  fetchQuotaHistory,
  fetchQuotaSamples,
  fetchRemoteQuotaConfig,
  isQuotaCardHidden,
  overviewEstimate,
  providerCardId,
  quotaError,
  quotaMessage,
  quotaPercent,
  quotaWindowLabel,
  saveQuotaEstimationSources,
  saveRemoteQuotaConfig,
} from "../lib/quota";
import type {
  CalibrationAction,
  CapacityTarget,
  ProviderQuota,
  QuotaDevice,
  QuotaEstimationSourceConfig,
  QuotaHours,
  QuotaSample,
  QuotaSnapshot,
  QuotaToolOption,
  QuotaWindow,
  RemoteQuotaConfig,
} from "../lib/quota";
import type { AppSettingsPatchPayload, AppSettingsRedacted, Currency } from "../types";

type MoneyDisplay = { currency: Currency; fxRate: number };
type QuotaProps = MoneyDisplay & { readOnly: boolean };
type SaveSettings = (patch: AppSettingsPatchPayload, refresh?: boolean) => Promise<boolean>;

const PANEL = "tp-well p-5";
const BUTTON =
  "tp-tool-btn tp-tool-btn-surface inline-flex min-h-7 items-center justify-center gap-1.5 px-2.5 py-1 text-xs disabled:cursor-not-allowed disabled:opacity-45";
const PRIMARY_BUTTON =
  "inline-flex min-h-8 items-center justify-center gap-1.5 rounded-md bg-primary px-3 py-1 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-45";
const INPUT =
  "h-8 min-w-0 rounded-md border border-border/80 bg-card px-2.5 text-xs text-foreground outline-none focus:border-primary disabled:opacity-45";
const CELL = "whitespace-nowrap px-3 py-2 text-left";
const RECORD_PAGE = 20;

// Module-level caches so navigating back to QuotaPage or switching device filters renders in 0ms.
const quotaSnapshotCache = new Map<string, QuotaSnapshot>();
const quotaSamplesCache = new Map<string, { samples: QuotaSample[]; fetchedAt: number }>();
let quotaSnapshotMounted = 0;

registerHiddenCachePruner(
  () => quotaSnapshotMounted > 0,
  () => {
    quotaSamplesCache.clear();
  },
  true,
);

registerHiddenCachePruner(
  () => quotaSnapshotMounted > 0,
  (force) => {
    if (force) quotaSnapshotCache.clear();
    while (quotaSnapshotCache.size > 1) {
      const oldest = quotaSnapshotCache.keys().next().value;
      if (oldest === undefined) break;
      quotaSnapshotCache.delete(oldest);
    }
  },
);

function rememberQuota<T>(cache: Map<string, T>, key: string, value: T, limit: number) {
  cache.delete(key);
  cache.set(key, value);
  if (cache.size > limit) cache.delete(cache.keys().next().value!);
}

function useQuotaRequest<T>(
  load: (signal: AbortSignal) => Promise<T>,
  fallback: string,
  revision?: string,
  cacheKey = "",
  initialData?: T | null,
) {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<{
    cacheKey: string;
    load: typeof load;
    revision?: string;
    attempt: number;
    data: T | null;
    error: string | null;
  } | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    load(controller.signal).then(
      (data) => {
        if (!controller.signal.aborted) setState({ cacheKey, load, revision, attempt, data, error: null });
      },
      (error: unknown) => {
        if (!controller.signal.aborted) {
          setState((previous) => ({
            cacheKey,
            load,
            revision,
            attempt,
            data: previous?.cacheKey === cacheKey ? previous.data : null,
            error: quotaError(error, fallback),
          }));
        }
      },
    );
    return () => controller.abort();
  }, [attempt, cacheKey, fallback, load, revision]);
  const fetching = state?.cacheKey !== cacheKey || state.load !== load || state.revision !== revision || state.attempt !== attempt;
  const resolvedData = (state?.cacheKey === cacheKey ? state.data : null) ?? initialData ?? null;
  return {
    data: resolvedData,
    error: fetching ? null : state.error,
    loading: fetching && resolvedData === null,
    refreshing: fetching,
    retry: () => setAttempt((value) => value + 1),
  };
}

function useQuotaSnapshot(deviceFilter = "all", deviceScope = "all") {
  const cacheKey = `${deviceFilter}|${deviceScope}`;
  const cached = quotaSnapshotCache.get(cacheKey) ?? null;
  const forceRefreshNextRef = useRef(false);
  const [seq, setSeq] = useState(0);
  const load = useCallback(
    async (signal: AbortSignal) => {
      const doRefresh = forceRefreshNextRef.current;
      forceRefreshNextRef.current = false;
      const snap = await fetchQuota(doRefresh, signal, { device: deviceFilter, deviceScope });
      if (!signal.aborted) rememberQuota(quotaSnapshotCache, cacheKey, snap, 12);
      return snap;
    },
    [seq, deviceFilter, deviceScope, cacheKey],
  );
  useEffect(() => {
    quotaSnapshotMounted += 1;
    const triggerBackgroundReload = () => {
      setSeq((s) => s + 1);
    };
    const onSse = (event: Event) => {
      const detail = (event as CustomEvent<{ type?: string }>).detail;
      if (detail?.type === "quota-updated") {
        triggerBackgroundReload();
      }
    };
    const onWake = () => {
      triggerBackgroundReload();
    };
    const timer = window.setInterval(() => {
      if (!document.hidden) {
        triggerBackgroundReload();
      }
    }, 60_000);
    window.addEventListener("dm:sse", onSse);
    window.addEventListener(WAKE_EVENT, onWake);
    return () => {
      quotaSnapshotMounted = Math.max(0, quotaSnapshotMounted - 1);
      window.clearInterval(timer);
      window.removeEventListener("dm:sse", onSse);
      window.removeEventListener(WAKE_EVENT, onWake);
    };
  }, []);
  const snapshot = useQuotaRequest(load, "加载额度失败。", undefined, cacheKey, cached);
  return {
    ...snapshot,
    loading: snapshot.refreshing,
    initialLoading: snapshot.loading,
    refresh: (refresh = true) => {
      if (refresh) forceRefreshNextRef.current = true;
      setSeq((s) => s + 1);
    },
  };
}

function useClock() {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (!document.hidden) setNow(Date.now());
    }, 30_000);
    const onVisibilityChange = () => {
      if (!document.hidden) setNow(Date.now());
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, []);
  return now;
}

function dateLabel(iso: string | null) {
  const time = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(time) ? fmtFullTime(time) : "—";
}

function durationLabel(startIso: string, endIso: string): string {
  const s = Date.parse(startIso);
  const e = Date.parse(endIso);
  if (!Number.isFinite(s) || !Number.isFinite(e) || e <= s) return "—";
  const mins = Math.round((e - s) / 60_000);
  if (mins < 60) return `${mins} 分钟`;
  const h = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem > 0 ? `${h} 小时 ${rem} 分` : `${h} 小时`;
}

function LoadError({ message, retry }: { message: string; retry?: () => void }) {
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/35 bg-destructive/10 px-3 py-2 text-xs text-destructive"
    >
      <span>{message}</span>
      {retry && (
        <button type="button" className={BUTTON} onClick={retry}>
          重试
        </button>
      )}
    </div>
  );
}

function RefreshButton({ loading, onClick }: { loading: boolean; onClick: () => void }) {
  return (
    <button type="button" className={BUTTON} disabled={loading} onClick={onClick}>
      <IconRefresh size={13} className={loading ? "icon-spin" : ""} />
      {loading ? "正在刷新" : "刷新额度"}
    </button>
  );
}

function WindowBar({
  window,
  provider,
  now,
  children,
}: {
  window: QuotaWindow;
  provider?: Pick<ProviderQuota, "reason">;
  now: number;
  children?: ReactNode;
}) {
  const used = clampQuotaPercent(window.usedPercent);
  const remaining = 100 - used;
  const label = quotaWindowLabel(window.kind, window.label);
  const reset = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
  const freshness = resolveWindowFreshness(window, provider ?? { reason: null }, now);
  return (
    <div className={`min-w-0 space-y-1.5 [&>[role=progressbar]]:h-1.5 ${freshness.expired ? "opacity-75" : ""}`}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 text-xs">
        <span className="num min-w-0 break-words font-medium text-foreground">{label}</span>
        <span className="num ml-auto inline-flex items-baseline gap-2 whitespace-nowrap">
          <strong className="font-bold text-foreground">剩余 {quotaPercent(remaining)}</strong>
          <span className="text-[11px] text-muted-foreground">已用 {quotaPercent(used)}</span>
        </span>
      </div>
      <QuotaRemainingBar
        usedPercent={used}
        expired={freshness.expired}
        ariaLabel={`${label}剩余额度`}
      />
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <span
          className={`t-caption num ${freshness.expired ? "text-warning" : ""}`}
          title={dateLabel(window.resetsAt)}
        >
          {freshness.expired ? (
            "已过重置时间"
          ) : Number.isFinite(reset) ? (
            <time dateTime={window.resetsAt ?? undefined}>{formatCompactCountdown(reset, now)}后重置</time>
          ) : (
            "未提供重置时间"
          )}
        </span>
        {children}
      </div>
    </div>
  );
}

function QuotaWindowCore({
  window,
  provider,
  now,
  estimate,
  money,
  labelText,
  labelClassName,
}: {
  window: QuotaWindow;
  provider?: Pick<ProviderQuota, "reason">;
  now: number;
  estimate: CapacityTarget | null | undefined;
  money: MoneyDisplay;
  labelText: string;
  labelClassName?: string;
}) {
  const used = clampQuotaPercent(window.usedPercent);
  const remaining = Math.max(0, 100 - used);
  const fullLabel = quotaWindowLabel(window.kind, window.label);
  const reset = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
  const freshness = resolveWindowFreshness(window, provider ?? { reason: null }, now);
  const level = resolveQuotaLevel(used, freshness.expired);
  const pace = freshness.expired ? null : windowPaceRemaining(window.kind, window.resetsAt, now);
  const burnFast = !freshness.expired && isBurnFasterThanPace(remaining, pace);
  const valueTone =
    freshness.expired
      ? "text-muted-foreground"
      : level === "bad"
        ? "text-destructive"
        : level === "warn"
          ? "text-warning"
          : "text-foreground";
  const eqText = estimate ? estimateLabel(estimate, money) : null;

  return (
    <div className={freshness.expired ? "opacity-75" : undefined}>
      <div className={`truncate text-[11.5px] text-muted-foreground ${labelClassName ?? ""}`} title={fullLabel}>
        {labelText}
      </div>
      <div className="mb-[8px] mt-[4px] flex items-baseline gap-1">
        <span
          className={`num text-[24px] font-semibold leading-none tracking-[-0.025em] ${valueTone}`}
        >
          {quotaPercent(remaining)}
        </span>
        <span className="t-caption">剩余</span>
        <span className="tp-quota-used-label t-micro num ml-auto whitespace-nowrap">
          已用 {quotaPercent(used)}
        </span>
      </div>
      <QuotaRemainingBar
        usedPercent={used}
        expired={freshness.expired}
        paceRemaining={pace}
        ariaLabel={`${fullLabel}剩余额度`}
      />
      <div
        className={`num mt-[8px] flex min-w-0 items-center gap-[5px] whitespace-nowrap text-[11.5px] ${
          freshness.expired ? "text-warning" : "text-foreground/80"
        }`}
        title={dateLabel(window.resetsAt)}
      >
        <IconClock size={13} className="shrink-0 text-muted-foreground" />
        <span className="truncate">
          {freshness.expired ? (
            "已过重置时间"
          ) : Number.isFinite(reset) ? (
            <time dateTime={window.resetsAt ?? undefined}>
              {formatCompactCountdown(reset, now)}后重置
            </time>
          ) : (
            "未提供重置时间"
          )}
        </span>
      </div>
      {burnFast ? (
        <div className="t-micro num mt-[3px] truncate pl-[18px]">
          <span
            className="text-warning"
            title={
              eqText && estimate
                ? `消耗快于时间进度 · 等效 ${eqText}（置信度 ${estimate.confidenceScore} 分）`
                : "当前消耗快于时间均匀进度"
            }
          >
            消耗快于时间进度
          </span>
        </div>
      ) : eqText && estimate ? (
        <div className="t-micro num mt-[3px] truncate pl-[18px]">
          <span title={`置信度 ${estimate.confidenceScore} 分`}>等效 {eqText}</span>
        </div>
      ) : null}
    </div>
  );
}

function QuotaWindowTile({
  window,
  provider,
  now,
  estimate,
  money,
}: {
  window: QuotaWindow;
  provider?: Pick<ProviderQuota, "reason">;
  now: number;
  estimate: CapacityTarget | null | undefined;
  money: MoneyDisplay;
}) {
  return (
    <div className="tp-quota-window">
      <QuotaWindowCore
        window={window}
        provider={provider}
        now={now}
        estimate={estimate}
        money={money}
        labelText={quotaWindowLabel(window.kind, window.label)}
      />
    </div>
  );
}

const QUOTA_SOURCES: Record<string, string> = {
  wham: "Codex OAuth",
  rollout: "Codex 会话记录",
  oauth: "本地 OAuth",
  "api-key": "API 密钥",
  "hub-rpc": "Antigravity Hub",
  "wsl-ide-hub-rpc": "WSL 本地 Antigravity IDE",
  "cli-hub-rpc": "Antigravity CLI 服务",
  "agy-cli": "agy CLI",
  "remote-node": "跨端实时",
  "sync-peer": "同步对端",
};

function DeviceBadge({ provider }: { provider: ProviderQuota }) {
  const isRemote = provider.device && provider.device !== "local";
  const label = provider.deviceLabel || (isRemote ? provider.device : "本机");
  const isLive = provider.source === "remote-node";
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium ${
        isRemote
          ? isLive
            ? "bg-primary/12 text-primary"
            : "bg-secondary text-muted-foreground"
          : "bg-secondary/80 text-muted-foreground"
      }`}
    >
      {label}
      {isRemote ? (isLive ? " · 实时" : " · 同步") : ""}
    </span>
  );
}

type QuotaFreshness = {
  kind: "live" | "cached" | "expired" | "unavailable";
  badge: string;
  dot: string;
  textTone: string;
  detail: string;
  showBanner: boolean;
};

function resolveQuotaFreshness(provider: ProviderQuota, now: number): QuotaFreshness {
  if (!provider.available || provider.windows.length === 0) {
    const status = resolveUnavailableStatus(provider.reason, { tool: provider.tool });
    return {
      kind: "unavailable",
      badge: status.label,
      dot: status.tone === "warning" ? "bg-warning" : "bg-muted-foreground/50",
      textTone: status.tone === "warning" ? "text-warning" : "text-muted-foreground",
      detail: provider.reason ? quotaMessage(provider.reason) : status.hint,
      showBanner: true,
    };
  }
  const fetchedMs = provider.fetchedAt ? Date.parse(provider.fetchedAt) : Number.NaN;
  const ageMs = Number.isFinite(fetchedMs) ? Math.max(0, now - fetchedMs) : null;
  const isCachedFallback =
    provider.reason === "stale" || Boolean(provider.reason?.startsWith("cached"));
  const resetTimestamps = provider.windows
    .map((w) => (w.resetsAt ? Date.parse(w.resetsAt) : Number.NaN))
    .filter((t) => Number.isFinite(t));
  const hasExpiredWindow = resetTimestamps.some((t) => t <= now);
  const allWindowsExpired =
    resetTimestamps.length === provider.windows.length &&
    resetTimestamps.length > 0 &&
    resetTimestamps.every((t) => t <= now);
  const fetchedLabel = provider.fetchedAt ? dateLabel(provider.fetchedAt) : "未知时间";

  if (allWindowsExpired) {
    return {
      kind: "expired",
      badge: "已过期",
      dot: "bg-destructive",
      textTone: "text-destructive",
      detail: `采集于 ${fetchedLabel}，全部额度窗口已过重置时间，当前为历史快照`,
      showBanner: true,
    };
  }
  if (isCachedFallback) {
    const cachedCause = provider.reason?.startsWith("cached_")
      ? resolveUnavailableStatus(provider.reason, { tool: provider.tool })
      : null;
    const hint = cachedCause
      ? `缓存于 ${fetchedLabel}（${cachedCause.hint}）`
      : provider.provider === "kimi"
        ? `缓存于 ${fetchedLabel}（Kimi 凭证约 15 分钟过期，下次在 Kimi CLI 发送请求后自动刷新）`
        : provider.provider === "antigravity"
          ? `缓存于 ${fetchedLabel}（当前未连上实时服务，打开 Antigravity 后将自动刷新）`
          : `缓存于 ${fetchedLabel}，本次实时拉取失败，当前展示为上次缓存值`;
    return {
      kind: "cached",
      badge: cachedCause ? `缓存 · ${cachedCause.label}` : "缓存",
      dot: "bg-warning",
      textTone: "text-warning",
      detail: hint,
      showBanner: true,
    };
  }
  if (hasExpiredWindow) {
    return {
      kind: "cached",
      badge: "部分过期",
      dot: "bg-warning",
      textTone: "text-warning",
      detail: `采集于 ${fetchedLabel}，部分短周期窗口已过重置时间，其余窗口仍有效`,
      showBanner: false,
    };
  }
  if (ageMs == null) {
    return {
      kind: "cached",
      badge: "缓存",
      dot: "bg-warning",
      textTone: "text-muted-foreground",
      detail: "当前展示历史缓存快照，尚无最新校验时刻",
      showBanner: false,
    };
  }
  const staleThresholdMs = provider.source === "rollout" ? 60 * 60_000 : 25 * 60_000;
  if (ageMs > staleThresholdMs || provider.source === "sync-peer") {
    const mins = Math.round(ageMs / 60_000);
    const ago = mins >= 120 ? `${Math.round(mins / 60)} 小时前` : `${mins} 分钟前`;
    if (provider.source === "sync-peer" || ageMs > staleThresholdMs) {
      return {
        kind: "cached",
        badge: provider.source === "sync-peer" ? "同步快照" : "缓存",
        dot: "bg-warning",
        textTone: "text-muted-foreground",
        detail: `上次更新于 ${fetchedLabel}（${ago}），期间未获取到更新的实时响应`,
        showBanner: false,
      };
    }
  }
  return {
    kind: "live",
    badge: "实时",
    dot: "bg-success",
    textTone: "text-muted-foreground",
    detail: `已于 ${fetchedLabel} 实时校验，当前额度数据有效`,
    showBanner: false,
  };
}

function ResetCreditsChip({ provider }: { provider: ProviderQuota }) {
  const rc = provider.resetCredits;
  if (!rc) return null;
  const expiring = rc.expiringWithin7d ?? 0;
  const detailHint =
    rc.detailState === "partial"
      ? "部分重置卡明细暂不同步，已保留最新可用总数。"
      : rc.detailState === "sign_in_expired"
        ? "登录状态已失效，到期明细暂不可用，请重新登录 Codex。"
        : rc.detailState === "unavailable"
          ? "到期明细暂时拉取失败，稍后将自动重试。"
          : null;
  const nextExpiry = rc.nextExpiryAt ? dateLabel(rc.nextExpiryAt) : null;

  const trigger = (
    <span
      tabIndex={0}
      className="num inline-flex cursor-default items-center gap-1.5 rounded-md px-1.5 py-0.5 text-[11px] text-foreground/90 outline-none hover:bg-secondary/70 focus-visible:ring-1 focus-visible:ring-primary/50"
    >
      <span className="text-muted-foreground">重置卡</span>
      <strong className="font-semibold text-foreground">{rc.availableCount} 张</strong>
      {expiring > 0 ? (
        <span className="rounded bg-warning/15 px-1.5 py-0.5 text-[10px] font-medium text-warning">
          {expiring} 张 7 日内过期
        </span>
      ) : nextExpiry ? (
        <span className="text-[10px] text-muted-foreground">最近 {nextExpiry.split(" ")[0]} 到期</span>
      ) : null}
    </span>
  );

  return (
    <HoverCard
      className="inline-flex min-w-0"
      widthClassName="w-[290px] max-w-[92vw]"
      trigger={trigger}
      content={
        <div className="num space-y-1.5 text-[11px]">
          <div className="flex items-center justify-between gap-2 border-b border-border/50 pb-1">
            <span className="font-semibold text-foreground">Codex 重置卡</span>
            <strong className="text-foreground">{rc.availableCount} 张可用</strong>
          </div>
          {rc.expires && rc.expires.length > 0 ? (
            <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
              {rc.expires.map((bucket, idx) => (
                <Fragment key={`${bucket.expiresAt ?? "never"}:${idx}`}>
                  <dt className="font-medium text-foreground">{bucket.count} 张</dt>
                  <dd className="text-right text-muted-foreground">
                    {bucket.expiresAt ? `${dateLabel(bucket.expiresAt)} 过期` : "永久有效"}
                  </dd>
                </Fragment>
              ))}
            </dl>
          ) : rc.availableCount === 0 ? (
            <p className="text-muted-foreground">当前账户暂无未使用的重置卡。</p>
          ) : null}
          {detailHint ? <p className="text-warning">{detailHint}</p> : null}
          <p className="border-t border-border/40 pt-1 text-[10px] text-muted-foreground">
            观测于 {dateLabel(rc.observedAt)} · 仅只读展示
          </p>
        </div>
      }
    />
  );
}

function ProviderHeading({
  provider,
  sharedDevices,
  now,
  variant = "compact",
}: {
  provider: ProviderQuota;
  sharedDevices?: readonly string[];
  now: number;
  variant?: "card" | "compact";
}) {
  const freshness = resolveQuotaFreshness(provider, now);
  const source = provider.source && (QUOTA_SOURCES[provider.source] ?? provider.source);
  const devices = normalizeDeviceLabels(sharedDevices?.length ? sharedDevices : [provider.deviceLabel || provider.device || "本机"]);
  const deviceSummary = devices.join(" / ");
  const subtitle = `${devices.length > 1 ? `同账号 · ${deviceSummary}` : deviceSummary}${source ? ` · ${source}` : ""}`;
  const statusTrigger = (
    <span
      tabIndex={0}
      className={`inline-flex cursor-default items-center gap-1.5 whitespace-nowrap text-[11px] font-medium outline-none focus-visible:underline ${
        variant === "card" ? "rounded-full bg-foreground/[0.055] px-2 py-0.5" : ""
      } ${freshness.textTone}`}
    >
      <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${freshness.dot}`} />
      <span>{freshness.badge}</span>
    </span>
  );
  const statusCard = (
    <HoverCard
      className="inline-flex shrink-0"
      widthClassName="w-[290px] max-w-[90vw]"
      trigger={statusTrigger}
      content={
        <div className="num space-y-1.5 text-[11px]">
          <p className="leading-relaxed text-foreground">{freshness.detail}</p>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 border-t border-border/50 pt-1.5 num">
            <dt className="text-muted-foreground">设备</dt>
            <dd className="break-words text-right text-foreground">{deviceSummary}</dd>
            <dt className="text-muted-foreground">账号</dt>
            <dd className="break-all text-right font-mono text-foreground">{provider.accountKey}</dd>
            {source ? (
              <>
                <dt className="text-muted-foreground">来源</dt>
                <dd className="text-right text-foreground">{source}</dd>
              </>
            ) : null}
            {provider.fetchedAt ? (
              <>
                <dt className="text-muted-foreground">采集时刻</dt>
                <dd className="text-right text-foreground">{dateLabel(provider.fetchedAt)}</dd>
              </>
            ) : null}
            {provider.source === "rollout" && !provider.resetCredits ? (
              <>
                <dt className="text-muted-foreground">提示</dt>
                <dd className="text-right text-muted-foreground">开启 Codex OAuth 后可同步余额与重置卡数量</dd>
              </>
            ) : null}
          </dl>
        </div>
      }
    />
  );

  if (variant === "card") {
    return (
      <div className="num grid min-w-0 flex-1 grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-[11px]">
        <span className="tp-quota-icon-tile" aria-hidden="true">
          <ProviderMark tool={provider.tool} size={17} />
        </span>
        <div className="min-w-0">
          <div className="flex min-h-[18px] flex-wrap items-center gap-x-[7px] gap-y-1">
            <h3 className="text-sm font-semibold tracking-[-0.01em] text-foreground">
              {provider.label}
            </h3>
            <PlanTierBadge tool={provider.tool} planType={provider.planType} responsiveCompact />
          </div>
          <p className="mt-0.5 truncate text-[11px] text-muted-foreground" title={subtitle}>
            {subtitle}
          </p>
        </div>
        {statusCard}
      </div>
    );
  }

  return (
    <div className="num min-w-0 flex-1 space-y-1">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1">
          <ProviderMark tool={provider.tool} size={16} />
          <h3 className="truncate text-sm font-semibold text-foreground">{provider.label}</h3>
          <PlanTierBadge tool={provider.tool} planType={provider.planType} />
        </div>
        {statusCard}
      </div>
      <p className="truncate pl-[22px] text-[11px] text-muted-foreground">
        {subtitle}
      </p>
    </div>
  );
}

function ProviderStatus({
  provider,
  now,
  onRetry,
  loading,
}: {
  provider: ProviderQuota;
  now: number;
  onRetry: () => void;
  loading: boolean;
}) {
  const freshness = resolveQuotaFreshness(provider, now);
  if (!freshness.showBanner && !provider.reason) return null;
  if (!freshness.showBanner && provider.reason === "stale") return null;
  if (freshness.kind === "live" && !provider.reason) return null;
  const message =
    freshness.kind === "expired" || freshness.kind === "cached"
      ? freshness.detail
      : provider.reason
        ? quotaMessage(provider.reason)
        : "暂无官方额度窗口。";
  return (
    <div className={`num flex flex-wrap items-center justify-between gap-2 text-[11px] ${freshness.textTone}`}>
      <span className="min-w-0 flex-1 leading-relaxed">{message}</span>
      <button
        type="button"
        className="shrink-0 font-medium text-primary hover:underline disabled:opacity-45"
        onClick={(e) => {
          e.stopPropagation();
          onRetry();
        }}
        disabled={loading}
      >
        重试
      </button>
    </div>
  );
}

function estimateLabel(target: CapacityTarget, money: MoneyDisplay) {
  if (target.fullWindowCostCny != null) return fmtMoney(target.fullWindowCostCny, money.currency, money.fxRate);
  if (target.fullWindowTokens != null) return `${fmtTokensCompact(target.fullWindowTokens)} Token`;
  return "—";
}

export function QuotaOverview({ currency, fxRate }: QuotaProps) {
  const quota = useQuotaSnapshot("all", "all");
  const now = useClock();
  const data = quota.data;
  const providers = data?.providers.filter((provider) => !isQuotaCardHidden(data.hiddenQuotaCards, provider));
  return (
    <section className={`${PANEL} space-y-3`} aria-label="额度限制" aria-busy={quota.loading}>
      <header className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="t-label">额度限制</h2>
          <p className="t-caption">多设备官方剩余额度 · 等效估算仅显示达到置信度门槛的结果</p>
        </div>
        <RefreshButton loading={quota.loading} onClick={() => quota.refresh()} />
      </header>
      {quota.error && <LoadError message={quota.error} retry={() => quota.refresh()} />}
      {quota.loading && !quota.data && <p className="t-caption">正在加载额度…</p>}
      {providers?.length === 0 && <p className="t-caption">没有在首页显示的额度卡片。</p>}
      {providers && providers.length > 0 && (
        <div className="grid gap-3 sm:grid-cols-2">
          {providers.map((provider) => {
            const targets = data?.capacity[provider.accountKey]?.targets ?? [];
            return (
              <article key={providerCardId(provider)} className="min-w-0 space-y-3 border-t border-border/60 pt-3">
                <ProviderHeading provider={provider} now={now} />
                <ProviderStatus provider={provider} now={now} loading={quota.loading} onRetry={() => quota.refresh()} />
                {provider.windows.map((window, idx) => {
                  const estimate = overviewEstimate(provider.tool, window.kind, targets);
                  return (
                    <WindowBar key={`${window.kind}:${window.label ?? ""}:${idx}`} window={window} provider={provider} now={now}>
                      {estimate && (
                        <span className="t-caption num">
                          全窗口等效 {estimateLabel(estimate, { currency, fxRate })} · {estimate.confidenceScore} 分
                        </span>
                      )}
                    </WindowBar>
                  );
                })}
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}

const CALIBRATION_NOTICES: Record<CalibrationAction, string> = {
  start: "已记录测算起点，请正常使用一段时间后点击「结束并测算」。",
  end: "测算已结束并计入等效容量。",
  cancel: "已取消本次测算。",
};

function quotaDetailWindows(snapshot: QuotaSnapshot, provider: ProviderQuota) {
  const windows = new Map(provider.windows.map((window) => [window.kind, quotaWindowLabel(window.kind, window.label)]));
  for (const target of snapshot.capacity[provider.accountKey]?.targets ?? []) {
    if (!windows.has(target.window)) windows.set(target.window, quotaWindowLabel(target.window));
  }
  for (const session of snapshot.activeCalibrations) {
    if (session.accountKey === provider.accountKey && !windows.has(session.window)) {
      windows.set(session.window, quotaWindowLabel(session.window));
    }
  }
  return Array.from(windows, ([value, label]) => ({ value, label }));
}

export function QuotaPage({ currency, fxRate, readOnly }: QuotaProps) {
  const [deviceFilter, setDeviceFilter] = useState<string>("all");
  const [deviceScope, setDeviceScope] = useState<string>("all");
  const quota = useQuotaSnapshot(deviceFilter, deviceScope);
  const now = useClock();
  const settings = useQuotaRequest(fetchSettings, "加载额度设置失败。");
  const [savedApp, setSavedApp] = useState<AppSettingsRedacted | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedWindowKind, setSelectedWindowKind] = useState<string | null>(null);
  const [expandedSecondaryCards, setExpandedSecondaryCards] = useState<Record<string, boolean>>({});
  const [showDuplicateAccounts, setShowDuplicateAccounts] = useState(false);
  const [showAllUnconfigured, setShowAllUnconfigured] = useState(false);
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const app = savedApp ?? settings.data?.app;
  const locked = readOnly || settings.data?.readOnly === true || pending;
  const data = quota.data;

  const devices: QuotaDevice[] = useMemo(() => data?.devices ?? [], [data?.devices]);
  const availableTools: QuotaToolOption[] = useMemo(
    () =>
      data?.availableTools ?? [
        { id: "claude-code", label: "Claude Code" },
        { id: "codex", label: "Codex" },
        { id: "kimi-code", label: "Kimi Code" },
        { id: "omp", label: "Oh My Pi" },
        { id: "antigravity", label: "Antigravity" },
        { id: "cursor", label: "Cursor" },
        { id: "zcode", label: "ZCode" },
        { id: "dsh", label: "dsh" },
      ],
    [data?.availableTools],
  );
  const deviceTabs = useMemo(() => {
    const opts: { value: string; label: string }[] = [{ value: "all", label: "全部设备" }];
    for (const d of devices) {
      const suffix = d.source === "remote-node" ? " (实时)" : d.source === "sync" ? " (同步)" : "";
      opts.push({ value: d.id, label: `${d.label}${suffix}` });
    }
    return opts;
  }, [devices]);

  // Keep trend & estimation panel collapsed by default so quota cards and settings below stay visible.
  const activeProvider = useMemo(() => {
    if (!selectedId) return undefined;
    const list = data?.providers ?? [];
    return list.find((p) => providerCardId(p) === selectedId);
  }, [data?.providers, selectedId]);

  const { primaryConfigured, duplicateConfigured, unconfiguredProviders } = useMemo(() => {
    const list = data?.providers ?? [];
    const configured: ProviderQuota[] = [];
    const unconfigured: ProviderQuota[] = [];
    for (const p of list) {
      if (p.available && p.windows.length > 0) {
        configured.push(p);
      } else {
        unconfigured.push(p);
      }
    }

    // Group same official account across devices (e.g. local + wsl sharing the same OpenAI / Kimi / Antigravity ID)
    // and collapse duplicate device cards by default.
    const groups = new Map<string, ProviderQuota[]>();
    const order: string[] = [];
    for (const p of configured) {
      const hasIdentity = hasQuotaIdentity(p.accountKey);
      const gKey = hasIdentity ? `${p.provider}::${p.accountKey}` : providerCardId(p);
      let bucket = groups.get(gKey);
      if (!bucket) {
        bucket = [];
        groups.set(gKey, bucket);
        order.push(gKey);
      }
      bucket.push(p);
    }

    const primary: { provider: ProviderQuota; sharedDevices: string[] }[] = [];
    const primaryByIdentity = new Map<string, { provider: ProviderQuota; sharedDevices: string[] }>();
    const duplicates: ProviderQuota[] = [];
    for (const gKey of order) {
      const bucket = groups.get(gKey)!;
      if (bucket.length === 1) {
        const entry = { provider: bucket[0]!, sharedDevices: [] as string[] };
        primary.push(entry);
        primaryByIdentity.set(gKey, entry);
        continue;
      }
      const sorted = [...bucket].sort((a, b) => {
        const rank = (p: ProviderQuota) => {
          const f = resolveQuotaFreshness(p, now).kind;
          return f === "live" ? 3 : f === "cached" ? 2 : f === "expired" ? 1 : 0;
        };
        const rDiff = rank(b) - rank(a);
        if (rDiff !== 0) return rDiff;
        const aLocal = a.device === "local" ? 1 : 0;
        const bLocal = b.device === "local" ? 1 : 0;
        if (aLocal !== bLocal) return bLocal - aLocal;
        const ta = a.fetchedAt ? Date.parse(a.fetchedAt) : 0;
        const tb = b.fetchedAt ? Date.parse(b.fetchedAt) : 0;
        return tb - ta;
      });
      const sharedDevices = normalizeDeviceLabels(
        sorted.map((p) => p.deviceLabel || (p.device === "local" ? "本机" : p.device || "远端")),
      );
      const representative = {
        ...sorted[0]!,
        planType: sorted[0]!.planType ?? sorted.find((p) => p.planType)?.planType ?? null,
        creditsBalance: sorted[0]!.creditsBalance ?? sorted.find((p) => p.creditsBalance != null)?.creditsBalance ?? null,
        resetCredits: selectFresherResetCredits(sorted) ?? sorted[0]!.resetCredits ?? null,
      };
      const entry = { provider: representative, sharedDevices };
      primary.push(entry);
      primaryByIdentity.set(gKey, entry);
      duplicates.push(...sorted.slice(1));
    }

    // If an unavailable/expired card on another device shares the EXACT same official accountKey
    // as an already-available card, fold it into that same-account group instead of showing noise.
    const visibleUnconfigured: ProviderQuota[] = [];
    for (const u of unconfigured) {
      const hasIdentity = hasQuotaIdentity(u.accountKey);
      const match = hasIdentity ? primaryByIdentity.get(`${u.provider}::${u.accountKey}`) : undefined;
      if (match) {
        const devLabel = u.deviceLabel || (u.device === "local" ? "本机" : u.device || "远端");
        const primaryLabel =
          match.provider.deviceLabel ||
          (match.provider.device === "local" ? "本机" : match.provider.device || "远端");
        match.sharedDevices = normalizeDeviceLabels([...match.sharedDevices, primaryLabel, devLabel]);
        duplicates.push(u);
      } else {
        visibleUnconfigured.push(u);
      }
    }

    return {
      primaryConfigured: primary,
      duplicateConfigured: duplicates,
      unconfiguredProviders: visibleUnconfigured,
    };
  }, [data?.providers, now]);

  const resetsAheadItems = useMemo(
    () => collectResetsAhead(primaryConfigured, now, Math.max(6, Math.min(10, primaryConfigured.length * 2 + 2))),
    [primaryConfigured, now],
  );
  const { layoutClass, cardsClass, timelineClass } = quotaPrimaryLayout(
    primaryConfigured.length,
    resetsAheadItems.length > 0,
  );

  async function mutate(operation: () => Promise<void>, success: string, fallback: string) {
    if (locked || pendingRef.current) return false;
    pendingRef.current = true;
    setPending(true);
    setFailure(null);
    setNotice(null);
    try {
      await operation();
      setNotice(success);
      return true;
    } catch (error) {
      setFailure(quotaError(error, fallback));
      return false;
    } finally {
      pendingRef.current = false;
      setPending(false);
    }
  }

  const save: SaveSettings = (patch, refresh = true) =>
    mutate(
      async () => {
        const result = await saveAppSettings(patch);
        setSavedApp(result.app);
        if (refresh) quota.refresh();
      },
      "已保存额度设置。",
      "保存额度设置失败。",
    );

  function handleSaveEstimationSources(accountKey: string, nextDevices: string[], nextTools: string[]) {
    return mutate(
      async () => {
        await saveQuotaEstimationSources(accountKey, nextDevices, nextTools);
        quota.refresh(false);
      },
      "已更新额度测算来源并重新计算。",
      "保存测算来源失败。",
    );
  }

  function runCalibration(action: CalibrationAction, provider: ProviderQuota, window: string) {
    void mutate(
      async () => {
        await calibrateQuota(action, { provider: provider.provider, accountKey: provider.accountKey, window });
        quota.refresh(false);
      },
      CALIBRATION_NOTICES[action],
      "提交测算失败。",
    );
  }

  const handleSelectTimelineWindow = useCallback((cardId: string, windowKind: string) => {
    setSelectedId(cardId);
    setSelectedWindowKind(windowKind);
    window.requestAnimationFrame(() => {
      document.getElementById("quota-account-details")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    });
  }, []);

  const toggleSecondaryWindows = useCallback((cardId: string) => {
    setExpandedSecondaryCards((prev) => ({ ...prev, [cardId]: !prev[cardId] }));
  }, []);

  return (
    <div className="space-y-5">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold tracking-tight">额度观测与测算</h1>
          <p className="t-caption">统一查看本机、WSL 与同步对端的官方额度、变化曲线、变化记录及等效容量测算。</p>
        </div>
        <div className="flex flex-wrap items-center gap-2.5">
          {devices.length > 1 && (
            <SegmentedTabs value={deviceFilter} onChange={setDeviceFilter} options={deviceTabs} />
          )}
          {data && (
            <time className="t-caption num" dateTime={data.fetchedAt}>
              更新于 {dateLabel(data.fetchedAt)}
            </time>
          )}
          <RefreshButton loading={quota.loading} onClick={() => quota.refresh()} />
        </div>
      </header>

      {quota.error && <LoadError message={quota.error} retry={() => quota.refresh()} />}
      {data?.sampleError && (
        <div role="alert" className="rounded-lg border border-warning/40 bg-warning/10 px-4 py-2.5 text-xs text-warning">
          后台额度采样写入异常：{data.sampleError}（展示为最近缓存快照，请检查数据目录权限或磁盘空间）
        </div>
      )}
      {failure && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/35 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          <span>{failure}</span>
          <button
            type="button"
            aria-label="关闭错误提示"
            onClick={() => setFailure(null)}
            className="rounded p-0.5 text-destructive/80 hover:bg-destructive/15 hover:text-destructive"
          >
            <IconClose size={12} />
          </button>
        </div>
      )}
      {notice && (
        <div
          role="status"
          className="flex items-center justify-between gap-2 rounded-md border border-success/35 bg-success/10 px-3 py-1.5 text-xs text-success"
        >
          <span>{notice}</span>
          <button
            type="button"
            aria-label="关闭提示"
            onClick={() => setNotice(null)}
            className="rounded p-0.5 text-success/80 hover:bg-success/15 hover:text-success"
          >
            <IconClose size={12} />
          </button>
        </div>
      )}

      {quota.loading && !data && (
        <p className="t-caption" role="status">
          正在加载额度…
        </p>
      )}
      {data?.providers.length === 0 && <p className="t-caption">当前筛选设备下没有可显示的额度账号。</p>}

      {data && primaryConfigured.length > 0 && (
        <div className="min-w-0 space-y-4 [container:quota/inline-size]">
          <div className={layoutClass}>
            <div className="min-w-0 [container:accounts/inline-size]">
              <div className={cardsClass}>
                {primaryConfigured.map(({ provider, sharedDevices }) => {
                  const cardId = providerCardId(provider);
                  const active = activeProvider ? providerCardId(activeProvider) === cardId : false;
                  const targets = data.capacity[provider.accountKey]?.targets ?? [];
                  const { primary: primaryWindows, secondary: secondaryWindows } = partitionProviderWindows(
                    provider.windows,
                  );
                  const secondaryExpanded = Boolean(expandedSecondaryCards[cardId]);
                  const visibleWindows = secondaryExpanded ? [...primaryWindows, ...secondaryWindows] : primaryWindows;
                  const cardStyle = {
                    "--tc": toolColor(provider.tool) ?? "var(--tool-fallback)",
                  } as CSSProperties;

                  const windowLayout = groupProviderWindows(provider.tool, visibleWindows);

                  return (
                    <article
                      key={cardId}
                      style={cardStyle}
                      onClick={() => {
                        setSelectedWindowKind(null);
                        setSelectedId((prev) => (prev === cardId ? null : cardId));
                      }}
                      className={`tp-quota-card tp-quota-card-glow flex min-w-0 cursor-pointer flex-col gap-3 px-4 pb-3.5 pt-4 ${
                        active ? "tp-well ring-2 ring-primary/50" : "tp-well-interactive"
                      }`}
                    >
                      <header className="flex items-start justify-between gap-2.5">
                        <ProviderHeading
                          provider={provider}
                          sharedDevices={sharedDevices}
                          now={now}
                          variant="card"
                        />
                      </header>
                      <ProviderStatus
                        provider={provider}
                        now={now}
                        loading={quota.loading}
                        onRetry={() => quota.refresh()}
                      />
                      {windowLayout.mode === "grouped" ? (
                        <div className="space-y-3">
                          <div className="tp-quota-grouped">
                            <div className="tp-qg-corner" aria-hidden="true" />
                            <div className="tp-qg-col-head">5 小时</div>
                            <div className="tp-qg-col-head">每周</div>
                            {windowLayout.groups.map((grp, gi) => (
                              <div key={grp.key} className={`tp-qg-row ${gi > 0 ? "tp-qg-row-sep" : ""}`}>
                                <div className="tp-qg-name">{grp.label}</div>
                                <div className="tp-qg-cell">
                                  {grp.slot5h ? (
                                    <QuotaWindowCore
                                      window={grp.slot5h}
                                      provider={provider}
                                      now={now}
                                      estimate={overviewEstimate(provider.tool, grp.slot5h.kind, targets)}
                                      money={{ currency, fxRate }}
                                      labelText="5 小时"
                                      labelClassName="tp-qg-period"
                                    />
                                  ) : (
                                    <span className="t-caption">—</span>
                                  )}
                                </div>
                                <div className="tp-qg-cell tp-qg-cell-r">
                                  {grp.slotWeekly ? (
                                    <QuotaWindowCore
                                      window={grp.slotWeekly}
                                      provider={provider}
                                      now={now}
                                      estimate={overviewEstimate(provider.tool, grp.slotWeekly.kind, targets)}
                                      money={{ currency, fxRate }}
                                      labelText="每周"
                                      labelClassName="tp-qg-period"
                                    />
                                  ) : (
                                    <span className="t-caption">—</span>
                                  )}
                                </div>
                              </div>
                            ))}
                          </div>
                          {windowLayout.extraWindows.length > 0 ? (
                            <div
                              className="tp-quota-windows border-t border-border/50 pt-3"
                              data-single={windowLayout.extraWindows.length === 1 ? "true" : undefined}
                            >
                              {windowLayout.extraWindows.map((window, idx) => (
                                <QuotaWindowTile
                                  key={`${window.kind}:${window.label ?? ""}:${idx}`}
                                  window={window}
                                  provider={provider}
                                  now={now}
                                  estimate={overviewEstimate(provider.tool, window.kind, targets)}
                                  money={{ currency, fxRate }}
                                />
                              ))}
                            </div>
                          ) : null}
                        </div>
                      ) : (
                        <div
                          className="tp-quota-windows"
                          data-single={windowLayout.windows.length === 1 ? "true" : undefined}
                        >
                          {windowLayout.windows.map((window, idx) => {
                            const estimate = overviewEstimate(provider.tool, window.kind, targets);
                            return (
                              <QuotaWindowTile
                                key={`${window.kind}:${window.label ?? ""}:${idx}`}
                                window={window}
                                provider={provider}
                                now={now}
                                estimate={estimate}
                                money={{ currency, fxRate }}
                              />
                            );
                          })}
                        </div>
                      )}
                      <footer className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                        <div
                          className="num flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px] text-muted-foreground"
                          onClick={(event) => event.stopPropagation()}
                        >
                          <ResetCreditsChip provider={provider} />
                          {provider.creditsBalance != null && provider.creditsBalance > 0 ? (
                            <span className="num text-[11px] text-foreground/85">
                              积分余额 {provider.creditsBalance.toLocaleString("zh-CN")}
                            </span>
                          ) : null}
                          {secondaryWindows.length > 0 ? (
                            <Button
                              variant="ghost"
                              size="sm"
                              aria-expanded={secondaryExpanded}
                              onClick={(event) => {
                                event.stopPropagation();
                                toggleSecondaryWindows(cardId);
                              }}
                              className="text-[11px] text-muted-foreground hover:text-foreground"
                            >
                              {secondaryExpanded ? (
                                <IconChevronDown size={12} />
                              ) : (
                                <IconChevronRight size={12} />
                              )}
                              <span>
                                {secondaryExpanded ? "收起" : "另有"} {secondaryWindows.length} 个窗口
                              </span>
                            </Button>
                          ) : null}
                        </div>
                        <Button
                          variant="ghost"
                          size="sm"
                          active={active}
                          aria-expanded={active}
                          aria-controls={active ? "quota-account-details" : undefined}
                          data-quota-detail-trigger={cardId}
                          onClick={(event) => {
                            event.stopPropagation();
                            setSelectedWindowKind(null);
                            setSelectedId((prev) => (prev === cardId ? null : cardId));
                          }}
                          className={`ml-auto shrink-0 text-[11px] ${
                            active ? "text-primary" : "text-muted-foreground/85 hover:text-primary"
                          }`}
                        >
                          <span>{active ? "收起测算" : "趋势与测算"}</span>
                          <IconChevronRight
                            size={12}
                            className={`transition-transform ${active ? "rotate-90" : ""}`}
                          />
                        </Button>
                      </footer>
                    </article>
                  );
                })}
              </div>
            </div>
            {resetsAheadItems.length > 0 ? (
              <QuotaResetTimeline
                items={resetsAheadItems}
                now={now}
                className={timelineClass}
                selectedCardId={selectedId}
                selectedWindowKind={selectedWindowKind}
                onSelectWindow={handleSelectTimelineWindow}
              />
            ) : null}
          </div>

          {duplicateConfigured.length > 0 ? (
            <div className="tp-well overflow-hidden">
              <button
                type="button"
                aria-expanded={showDuplicateAccounts}
                onClick={() => setShowDuplicateAccounts((prev) => !prev)}
                className="flex w-full items-center justify-between gap-2 px-3.5 py-2 text-left text-xs text-muted-foreground transition-colors hover:text-foreground"
              >
                <span className="flex items-center gap-1.5">
                  {showDuplicateAccounts ? (
                    <IconChevronDown size={13} className="shrink-0" />
                  ) : (
                    <IconChevronRight size={13} className="shrink-0" />
                  )}
                  <span className="num">
                    已自动折叠 {duplicateConfigured.length} 张同账号设备卡片（与上方共享同一官方额度）
                  </span>
                </span>
                <span className="shrink-0 text-[11px] text-primary">
                  {showDuplicateAccounts ? "收起" : "展开单独查看"}
                </span>
              </button>
              {showDuplicateAccounts ? (
                <div className="grid gap-3 border-t border-border/60 p-3 sm:grid-cols-2 xl:grid-cols-3">
                  {duplicateConfigured.map((provider) => {
                    const cardId = providerCardId(provider);
                    const active = activeProvider ? providerCardId(activeProvider) === cardId : false;
                    return (
                      <article
                        key={cardId}
                        onClick={() => {
                          setSelectedWindowKind(null);
                          setSelectedId((prev) => (prev === cardId ? null : cardId));
                        }}
                        className={`flex min-w-0 cursor-pointer flex-col gap-2.5 p-3.5 transition-all ${
                          active ? "bg-primary/5" : "hover:bg-well-strong/60"
                        }`}
                      >
                        <header className="flex items-start justify-between gap-2">
                          <ProviderHeading provider={provider} now={now} />
                        </header>
                        <ProviderStatus provider={provider} now={now} loading={quota.loading} onRetry={() => quota.refresh()} />
                        {provider.windows.map((window, idx) => (
                          <WindowBar key={`${window.kind}:${window.label ?? ""}:${idx}`} window={window} provider={provider} now={now} />
                        ))}
                      </article>
                    );
                  })}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      )}

      {data && unconfiguredProviders.length > 0 && (() => {
        const ranked = unconfiguredProviders
          .map((provider) => {
            const status = resolveUnavailableStatus(provider.reason, { tool: provider.tool });
            return {
              provider,
              status,
              rank: unavailableUrgencyRank(status.code),
            };
          })
          .sort(
            (a, b) =>
              a.rank - b.rank ||
              a.provider.label.localeCompare(b.provider.label),
          );
        const urgentRows = ranked.filter((r) => r.rank < 3);
        const unconfiguredRows = ranked.filter((r) => r.rank >= 3);
        const hiddenUnconfiguredCount =
          !showAllUnconfigured && unconfiguredRows.length > 3
            ? unconfiguredRows.length - 3
            : 0;
        const visibleRows = [
          ...urgentRows,
          ...(hiddenUnconfiguredCount > 0 ? unconfiguredRows.slice(0, 3) : unconfiguredRows),
        ];

        return (
          <section
            className="tp-well px-4 py-1"
            aria-label="未就绪的额度来源"
          >
            <div className="flex flex-wrap items-baseline justify-between gap-2 pb-1.5 pt-2.5">
              <div className="flex flex-wrap items-baseline gap-2">
                <h2 className="t-label">未就绪的额度来源</h2>
                <span className="t-caption num">
                  {ranked.length} 项 · 按紧迫度排序
                </span>
              </div>
              {unconfiguredRows.length > 3 && showAllUnconfigured ? (
                <button
                  type="button"
                  onClick={() => setShowAllUnconfigured(false)}
                  className="text-[11px] font-medium text-muted-foreground hover:text-foreground"
                >
                  收起未配置项
                </button>
              ) : null}
            </div>

            <div className="divide-y divide-border/50">
              {visibleRows.map(({ provider, status, rank }) => {
                const cardId = providerCardId(provider);
                const active = activeProvider ? providerCardId(activeProvider) === cardId : false;
                const reasonHint = provider.reason ? quotaMessage(provider.reason) : status.hint;
                const badgeTone =
                  rank === 0
                    ? "bg-destructive/15 text-destructive"
                    : rank === 1 || status.tone === "warning"
                      ? "bg-warning/15 text-warning"
                      : "bg-foreground/[0.07] text-muted-foreground";
                const isUnconfigured = rank >= 3;

                return (
                  <div
                    key={cardId}
                    onClick={() => setSelectedId((prev) => (prev === cardId ? null : cardId))}
                    className={`-mx-2 grid cursor-pointer grid-cols-[minmax(0,1fr)_auto] items-center gap-3 rounded-lg px-2 py-2.5 transition-colors ${
                      active ? "bg-primary/5" : "hover:bg-foreground/[0.035]"
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="flex min-w-0 flex-wrap items-center gap-[7px]">
                        <ProviderMark tool={provider.tool} size={15} />
                        <span className="truncate text-[12.5px] font-medium text-foreground">
                          {provider.label}
                        </span>
                        {devices.length > 1 ? <DeviceBadge provider={provider} /> : null}
                        <HoverCard
                          widthClassName="w-[260px] max-w-[90vw]"
                          trigger={
                            <span
                              tabIndex={0}
                              onClick={(e) => e.stopPropagation()}
                              className={`rounded-full px-2 py-0.5 text-[10.5px] font-medium outline-none ${badgeTone}`}
                            >
                              {status.label}
                            </span>
                          }
                          content={
                            <div className="space-y-1 text-[11px]">
                              <p className="font-semibold text-foreground">
                                {provider.label} · {status.label}
                              </p>
                              <p className="leading-relaxed text-muted-foreground">{reasonHint}</p>
                            </div>
                          }
                        />
                      </div>
                      <p
                        className="t-caption mt-0.5 truncate pl-[22px]"
                        title={reasonHint}
                      >
                        {status.hint}
                      </p>
                    </div>
                    <div onClick={(e) => e.stopPropagation()}>
                      {isUnconfigured ? (
                        <Button
                          size="sm"
                          variant="surface"
                          onClick={() => {
                            document
                              .getElementById("quota-config")
                              ?.scrollIntoView({ behavior: "smooth", block: "start" });
                          }}
                        >
                          去配置
                        </Button>
                      ) : (
                        <Button
                          size="sm"
                          variant="surface"
                          disabled={quota.loading}
                          onClick={() => quota.refresh()}
                        >
                          重试
                        </Button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>

            {hiddenUnconfiguredCount > 0 ? (
              <div className="border-t border-border/50 py-2">
                <button
                  type="button"
                  onClick={() => setShowAllUnconfigured(true)}
                  className="num text-[11px] font-medium text-primary hover:underline"
                >
                  展开其余 {hiddenUnconfiguredCount} 个未配置来源
                </button>
              </div>
            ) : null}
          </section>
        );
      })()}

      {data && activeProvider && (
        <QuotaDetails
          key={providerCardId(activeProvider)}
          data={data}
          provider={activeProvider}
          initialWindowKind={selectedWindowKind}
          onWindowChange={setSelectedWindowKind}
          devices={devices}
          availableTools={availableTools}
          deviceScope={deviceScope}
          onDeviceScopeChange={setDeviceScope}
          onSaveEstimationSources={handleSaveEstimationSources}
          money={{ currency, fxRate }}
          now={now}
          locked={locked || quota.loading || !!quota.error}
          onCalibration={runCalibration}
          onClose={() => {
            const closingCardId = providerCardId(activeProvider);
            setSelectedId(null);
            setSelectedWindowKind(null);
            window.requestAnimationFrame(() => {
              document
                .querySelector<HTMLButtonElement>(`[data-quota-detail-trigger="${CSS.escape(closingCardId)}"]`)
                ?.focus();
            });
          }}
        />
      )}

      <section id="quota-config" className={`${PANEL} mx-auto w-full max-w-[1120px] space-y-4`} aria-label="额度配置" aria-busy={settings.loading}>
        <header>
          <h2 className="text-sm font-semibold">额度配置</h2>
          <p className="t-caption">
            支持按设备分别配置 Codex OAuth、agy CLI 兜底与 Kimi API 密钥；密钥仅保存在对应设备本地，不会回传显示。
          </p>
        </header>
        {settings.error && <LoadError message={settings.error} retry={settings.retry} />}
        {settings.loading && !app && <p className="t-caption">正在加载设置…</p>}
        {!settings.loading && !settings.error && !app && <p className="t-caption">当前服务未提供额度配置。</p>}
        {app && (
          <QuotaConfiguration
            app={app}
            remoteDevices={(data?.devices ?? []).filter((d) => d.id !== "local" && d.source === "remote-node")}
            disabled={locked}
            save={save}
            onRemoteUpdated={() => quota.refresh()}
          />
        )}
      </section>
    </div>
  );
}

function QuotaDetails({
  data,
  provider,
  initialWindowKind,
  onWindowChange,
  devices,
  availableTools,
  deviceScope,
  onDeviceScopeChange,
  onSaveEstimationSources,
  money,
  now,
  locked,
  onCalibration,
  onClose,
}: {
  data: QuotaSnapshot;
  provider: ProviderQuota;
  initialWindowKind?: string | null;
  onWindowChange?: (windowKind: string | null) => void;
  devices: QuotaDevice[];
  availableTools: QuotaToolOption[];
  deviceScope: string;
  onDeviceScopeChange: (scope: string) => void;
  onSaveEstimationSources: (accountKey: string, devices: string[], tools: string[]) => Promise<boolean>;
  money: MoneyDisplay;
  now: number;
  locked: boolean;
  onCalibration: (action: CalibrationAction, provider: ProviderQuota, window: string) => void;
  onClose: () => void;
}) {
  const [selection, setSelection] = useState<string | null>(initialWindowKind ?? null);
  useEffect(() => {
    if (initialWindowKind) {
      setSelection(initialWindowKind);
    }
  }, [initialWindowKind]);
  const windows = quotaDetailWindows(data, provider);
  const selected = windows.find((item) => item.value === selection) ?? windows[0];
  const isLocal = !provider.device || provider.device === "local";
  const capacity = data.capacity[provider.accountKey]?.targets;
  const active = isLocal
    ? data.activeCalibrations.find(
        (session) =>
          session.provider === provider.provider &&
          session.accountKey === provider.accountKey &&
          session.window === selected?.value,
      )
    : undefined;
  const liveWindow = provider.windows.find((window) => window.kind === selected?.value);
  const current = isLocal && provider.available && provider.reason !== "stale" && Boolean(liveWindow);
  const scopeOptions = useMemo(() => {
    const out = [{ value: "all", label: "全部已同步设备" }];
    for (const d of devices) {
      out.push({ value: d.id, label: d.id === "local" ? "仅本机" : `仅 ${d.label}` });
    }
    return out;
  }, [devices]);

  return (
    <section id="quota-account-details" className={`${PANEL} space-y-5`} aria-label={`${provider.label}额度详情`}>
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-border/60 pb-3">
        <div className="space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <ProviderMark tool={provider.tool} size={16} />
            <h2 className="text-sm font-semibold">{provider.label} · 变化趋势与额度测算</h2>
            <DeviceBadge provider={provider} />
          </div>
          <p className="t-caption break-all font-mono">{provider.accountKey}</p>
        </div>
        <div className="flex items-center gap-2">
          {selected && windows.length > 1 && (
            <SingleSelect
              ariaLabel="额度窗口"
              value={selected.value}
              onChange={(next) => {
                setSelection(next);
                onWindowChange?.(next);
              }}
              options={windows}
              className="min-w-[100px]"
              align="right"
            />
          )}
          <button
            type="button"
            onClick={onClose}
            className={BUTTON}
            title="收起趋势与测算面板"
          >
            <IconClose size={12} />
            <span>收起</span>
          </button>
        </div>
      </header>

      {!selected && <p className="t-caption">没有可查看的额度窗口。</p>}

      {selected && (
        <Fragment key={`${provider.device ?? "local"}:${selected.value}`}>
          <QuotaWindowRecords
            provider={provider.provider}
            accountKey={provider.accountKey}
            window={selected.value}
            device={provider.device || "local"}
            revision={data.fetchedAt}
          />

          <CapacityTable
            key={provider.accountKey}
            providerLabel={provider.label}
            window={selected.label}
            targets={capacity?.filter((item) => item.window === selected.value)}
            money={money}
            devices={devices}
            availableTools={availableTools}
            savedSources={data.estimationSources?.[provider.accountKey]}
            locked={locked}
            deviceScope={deviceScope}
            scopeOptions={scopeOptions}
            onDeviceScopeChange={onDeviceScopeChange}
            onSaveSources={(nextDevices, nextTools) =>
              onSaveEstimationSources(provider.accountKey, nextDevices, nextTools)
            }
          />

          <section className="space-y-2.5 border-t border-border/60 pt-4" aria-label="手动测算">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-xs font-semibold text-foreground">手动校准测算</h3>
                <p className="t-caption">
                  记录精确起点与终点，结合区间内真实 Token 消耗校准等效容量（需持续 ≥5 分钟、消耗 ≥1% 且 ≥10K Token）。
                </p>
              </div>
            </div>
            {!isLocal ? (
              <p className="rounded-md bg-secondary/50 px-3 py-2 text-xs text-muted-foreground">
                当前正在查看对端设备（{provider.deviceLabel || provider.device}）的只读额度快照；如需发起手动测算，请在本机卡片或对端主机上操作。
              </p>
            ) : capacity || active ? (
              <div className="flex flex-wrap items-center gap-2.5">
                {active ? (
                  <>
                    <button
                      type="button"
                      className={PRIMARY_BUTTON}
                      disabled={locked || !current}
                      onClick={() => onCalibration("end", provider, selected.value)}
                    >
                      结束并结算测算
                    </button>
                    <button
                      type="button"
                      className={BUTTON}
                      disabled={locked}
                      onClick={() => onCalibration("cancel", provider, selected.value)}
                    >
                      取消测算
                    </button>
                    <div className="flex flex-wrap items-center gap-2 rounded-md bg-primary/10 px-2.5 py-1 text-xs text-foreground num">
                      <span>起点：{dateLabel(active.startedAt)}</span>
                      <span>·</span>
                      <span>
                        已用 {quotaPercent(active.startUsedPercent)}
                        {liveWindow ? ` → ${quotaPercent(liveWindow.usedPercent)}` : ""}
                      </span>
                      {liveWindow && (
                        <>
                          <span>·</span>
                          <span className="font-medium text-primary">
                            Δ {(liveWindow.usedPercent - active.startUsedPercent) >= 0 ? "+" : ""}
                            {quotaPercent(liveWindow.usedPercent - active.startUsedPercent)}
                          </span>
                        </>
                      )}
                      <span>·</span>
                      <span className="text-muted-foreground">
                        已持续 {durationLabel(active.startedAt, new Date(now).toISOString())}
                      </span>
                    </div>
                  </>
                ) : (
                  <button
                    type="button"
                    className={PRIMARY_BUTTON}
                    disabled={locked || !current}
                    onClick={() => onCalibration("start", provider, selected.value)}
                  >
                    设为测算起点
                  </button>
                )}
                {!current && <p className="t-caption">开始或结束测算需要当前可用的最新官方额度。</p>}
              </div>
            ) : (
              <p className="t-caption">此账号/窗口暂不支持归属本机用量测算。</p>
            )}
          </section>

          {isLocal && (
            <CalibrationHistory
              provider={provider.provider}
              accountKey={provider.accountKey}
              window={selected.value}
              device="local"
              revision={data.fetchedAt}
            />
          )}
        </Fragment>
      )}
    </section>
  );
}

const TREND_RANGES = [
  { value: "6", label: "6 小时" },
  { value: "24", label: "24 小时" },
  { value: "168", label: "7 天" },
  { value: "720", label: "30 天" },
] as const;

const METRIC_MODES = [
  { value: "remaining", label: "剩余比例" },
  { value: "used", label: "已用比例" },
] as const;

const LOG_MODES = [
  { value: "changes", label: "仅看变化点" },
  { value: "all", label: "全部采样" },
] as const;

type DetailRequest = { provider: string; accountKey: string; window: string; device: string; revision: string };

interface ChangeEventRow {
  sampledAt: string;
  prevUsed: number | null;
  usedPercent: number;
  delta: number | null;
  isReset: boolean;
  resetsAt: string | null;
  source: string;
  device?: string;
}

function deriveChangeEvents(samples: readonly QuotaSample[]): ChangeEventRow[] {
  const rows: ChangeEventRow[] = [];
  let prev: QuotaSample | null = null;
  for (const s of samples) {
    const used = clampQuotaPercent(s.usedPercent);
    const prevUsed = prev ? clampQuotaPercent(prev.usedPercent) : null;
    const isReset = Boolean(
      prev &&
        !isSameQuotaResetWindow(
          { usedPercent: prev.usedPercent, resetsAt: prev.resetsAt },
          { usedPercent: used, resetsAt: s.resetsAt },
        ),
    );
    const changed = !prev || isReset || (prevUsed !== null && Math.abs(used - prevUsed) >= 0.05);
    if (changed) {
      rows.push({
        sampledAt: s.sampledAt,
        prevUsed,
        usedPercent: used,
        delta: prevUsed !== null ? (isReset ? used : used - prevUsed) : null,
        isReset,
        resetsAt: s.resetsAt,
        source: s.source,
        device: s.device,
      });
    }
    prev = s;
  }
  return rows;
}

function QuotaWindowRecords({ provider, accountKey, window, device, revision }: DetailRequest) {
  const [range, setRange] = useState<(typeof TREND_RANGES)[number]["value"]>("24");
  const [metric, setMetric] = useState<(typeof METRIC_MODES)[number]["value"]>("remaining");
  const hours: QuotaHours = range === "6" ? 6 : range === "24" ? 24 : range === "168" ? 168 : 720;
  return (
    <section className="space-y-3" aria-label="额度变化曲线与变化记录">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-xs font-semibold text-foreground">额度变化趋势与记录</h3>
          <p className="t-caption">实心圆点标示真实变化时刻，橙色虚线标示额度窗口重置分界。</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <SegmentedTabs value={metric} onChange={setMetric} options={METRIC_MODES} />
          <SegmentedTabs value={range} onChange={setRange} options={TREND_RANGES} />
        </div>
      </div>
      <QuotaSamples
        key={`${device}:${range}`}
        provider={provider}
        accountKey={accountKey}
        window={window}
        device={device}
        revision={revision}
        hours={hours}
        metric={metric}
      />
    </section>
  );
}

function QuotaSamples({
  provider,
  accountKey,
  window,
  device,
  revision,
  hours,
  metric,
}: DetailRequest & { hours: QuotaHours; metric: "remaining" | "used" }) {
  const [logMode, setLogMode] = useState<(typeof LOG_MODES)[number]["value"]>("changes");
  const [limit, setLimit] = useState(RECORD_PAGE);
  const [logsOpen, setLogsOpen] = useState(false);
  const sampleCacheKey = `${device ?? "local"}|${provider}|${accountKey}|${window}|${hours}`;
  const cachedSamples = quotaSamplesCache.get(sampleCacheKey) ?? null;
  const load = useCallback(
    async (signal: AbortSignal) => {
      const samples = await fetchQuotaSamples({ provider, accountKey, window }, hours, signal, { device });
      samples.sort((a, b) => Date.parse(a.sampledAt) - Date.parse(b.sampledAt));
      const entry = { samples, fetchedAt: Date.now() };
      if (!signal.aborted) rememberQuota(quotaSamplesCache, sampleCacheKey, entry, 24);
      return entry;
    },
    [provider, accountKey, window, device, hours, sampleCacheKey],
  );
  const { data, error, loading, retry } = useQuotaRequest(
    load,
    "加载额度采样失败。",
    revision,
    sampleCacheKey,
    cachedSamples,
  );

  const changeEvents = useMemo(() => deriveChangeEvents(data?.samples ?? []), [data?.samples]);
  const summary = useMemo(() => {
    const samples = data?.samples ?? [];
    if (samples.length === 0) return null;
    const latest = samples[samples.length - 1]!;
    let totalConsumed = 0;
    let resets = 0;
    let changes = 0;
    let segStart = clampQuotaPercent(samples[0]!.usedPercent);
    let segEnd = segStart;
    for (let i = 1; i < samples.length; i += 1) {
      const prev = samples[i - 1]!;
      const curr = samples[i]!;
      const currUsed = clampQuotaPercent(curr.usedPercent);
      const isReset = !isSameQuotaResetWindow(
        { usedPercent: prev.usedPercent, resetsAt: prev.resetsAt },
        { usedPercent: currUsed, resetsAt: curr.resetsAt },
      );
      if (isReset) {
        totalConsumed += Math.max(0, segEnd - segStart);
        resets += 1;
        segStart = 0;
        segEnd = currUsed;
      } else if (currUsed > segEnd) {
        segEnd = currUsed;
      }
    }
    totalConsumed += Math.max(0, segEnd - segStart);
    for (const ev of changeEvents) {
      if (ev.delta != null && ev.delta > 0) {
        changes += 1;
      }
    }
    return {
      latestRemaining: 100 - clampQuotaPercent(latest.usedPercent),
      totalConsumed,
      resets,
      changes,
      sampleCount: samples.length,
    };
  }, [data?.samples, changeEvents]);

  const displayedEvents = useMemo(() => [...changeEvents].reverse(), [changeEvents]);
  const displayedRaw = useMemo(() => [...(data?.samples ?? [])].reverse(), [data?.samples]);

  return (
    <div className="space-y-3" aria-busy={loading}>
      {error && <LoadError message={error} retry={retry} />}
      {loading && !data && <p className="t-caption">正在加载采样…</p>}

      {summary && (
        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
          <div className="rounded-lg border border-border/60 bg-secondary/25 px-3 py-2">
            <div className="text-[11px] text-muted-foreground">最新剩余</div>
            <div className="mt-0.5 text-sm font-semibold num text-foreground">
              {quotaPercent(summary.latestRemaining)}
            </div>
          </div>
          <div className="rounded-lg border border-border/60 bg-secondary/25 px-3 py-2">
            <div className="text-[11px] text-muted-foreground">时段累计消耗</div>
            <div className="mt-0.5 text-sm font-semibold num text-foreground">
              +{quotaPercent(summary.totalConsumed)}
            </div>
          </div>
          <div className="rounded-lg border border-border/60 bg-secondary/25 px-3 py-2">
            <div className="text-[11px] text-muted-foreground">消耗变化次数</div>
            <div className="mt-0.5 text-sm font-semibold num text-foreground">{summary.changes} 次</div>
          </div>
          <div className="rounded-lg border border-border/60 bg-secondary/25 px-3 py-2">
            <div className="text-[11px] text-muted-foreground">窗口重置 / 采样数</div>
            <div className="mt-0.5 text-sm font-semibold num text-foreground">
              {summary.resets} 次 · {summary.sampleCount} 点
            </div>
          </div>
        </div>
      )}

      {data && <QuotaTrend samples={data.samples} hours={hours} now={data.fetchedAt} metric={metric} />}

      {data && data.samples.length > 0 && (
        <div className="rounded-lg border border-border/70">
          <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5">
            <button
              type="button"
              aria-expanded={logsOpen}
              onClick={() => setLogsOpen((prev) => !prev)}
              className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-xs font-semibold text-foreground hover:text-primary"
            >
              {logsOpen ? (
                <IconChevronDown size={14} className="shrink-0 text-muted-foreground" />
              ) : (
                <IconChevronRight size={14} className="shrink-0 text-muted-foreground" />
              )}
              <span>额度变化记录</span>
              <span className="font-normal text-muted-foreground num">
                （{logMode === "changes" ? `${changeEvents.length} 条变化` : `${data.samples.length} 条原始采样`}）
              </span>
            </button>
            <div className="flex items-center gap-2">
              {logsOpen ? (
                <SegmentedTabs
                  value={logMode}
                  onChange={(v) => {
                    setLogMode(v);
                    setLimit(RECORD_PAGE);
                  }}
                  options={LOG_MODES}
                />
              ) : (
                <button
                  type="button"
                  onClick={() => setLogsOpen(true)}
                  className="text-[11px] text-muted-foreground hover:text-foreground"
                >
                  展开查看
                </button>
              )}
            </div>
          </div>

          {logsOpen ? (
            <div className="space-y-2 border-t border-border/60 p-3">
              {logMode === "changes" ? (
                <div className="overflow-x-auto rounded-md border border-border/60">
                  <table className="w-full text-xs num">
                    <thead className="bg-secondary/60 text-muted-foreground">
                      <tr>
                        <th scope="col" className={CELL}>时间</th>
                        <th scope="col" className={CELL}>已用变化</th>
                        <th scope="col" className={CELL}>剩余比例</th>
                        <th scope="col" className={CELL}>变动幅度</th>
                        <th scope="col" className={CELL}>来源</th>
                        <th scope="col" className={CELL}>重置时间</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border/50">
                      {displayedEvents.slice(0, limit).map((row, idx) => (
                        <tr key={`${row.sampledAt}:${idx}`} className="hover:bg-secondary/20">
                          <td className={CELL}>
                            <time dateTime={row.sampledAt}>{dateLabel(row.sampledAt)}</time>
                          </td>
                          <td className={CELL}>
                            {row.prevUsed != null ? (
                              <>
                                <span className="text-muted-foreground">{quotaPercent(row.prevUsed)}</span>
                                <span className="mx-1 text-muted-foreground">→</span>
                                <strong className="text-foreground">{quotaPercent(row.usedPercent)}</strong>
                              </>
                            ) : (
                              <strong className="text-foreground">{quotaPercent(row.usedPercent)}</strong>
                            )}
                          </td>
                          <td className={CELL}>{quotaPercent(100 - row.usedPercent)}</td>
                          <td className={CELL}>
                            {row.isReset ? (
                              <span className="rounded bg-success/15 px-1.5 py-0.5 text-[11px] font-medium text-success">
                                窗口已重置
                              </span>
                            ) : row.delta != null && row.delta > 0 ? (
                              <span className="rounded bg-warning/15 px-1.5 py-0.5 text-[11px] font-medium text-warning">
                                +{quotaPercent(row.delta)}
                              </span>
                            ) : row.delta != null && row.delta < 0 ? (
                              <span className="rounded bg-secondary px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground">
                                回调 {quotaPercent(row.delta)}
                              </span>
                            ) : (
                              <span className="text-muted-foreground">初始点</span>
                            )}
                          </td>
                          <td className={`${CELL} text-muted-foreground`}>
                            {row.source === "manual-calibration" ? "手动测算" : row.source === "sync-peer" ? "同步对端" : "自动采样"}
                          </td>
                          <td className={`${CELL} text-muted-foreground`}>{dateLabel(row.resetsAt)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <ul className="divide-y divide-border/50 rounded-md border border-border/60 px-3">
                  {displayedRaw.slice(0, limit).map((sample, index) => (
                    <li
                      key={`${sample.sampledAt}:${index}`}
                      className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 py-1.5 text-xs text-muted-foreground"
                    >
                      <time dateTime={sample.sampledAt}>{dateLabel(sample.sampledAt)}</time>
                      <span className="num">
                        已用 {quotaPercent(sample.usedPercent)} · 剩余 {quotaPercent(100 - sample.usedPercent)} ·{" "}
                        {sample.source === "manual-calibration" ? "手动测算" : "自动采样"} · 重置 {dateLabel(sample.resetsAt)}
                      </span>
                    </li>
                  ))}
                </ul>
              )}

              {limit < (logMode === "changes" ? displayedEvents.length : displayedRaw.length) && (
                <button type="button" className={BUTTON} onClick={() => setLimit(limit + RECORD_PAGE)}>
                  加载更多记录
                </button>
              )}
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}

const PLOT_WIDTH = 720;
const PLOT_HEIGHT = 152;
const PLOT_GAP_MS = 15 * 60_000;

interface TrendPoint {
  time: number;
  used: number;
  remaining: number;
  delta: number | null;
  resetsAt: string | null;
  source: string;
  isReset: boolean;
  isChange: boolean;
  x: number;
  y: number;
}

function buildTrendGeometry(
  samples: readonly QuotaSample[],
  start: number,
  end: number,
  metric: "remaining" | "used",
) {
  const points: TrendPoint[] = [];
  const resetXs: number[] = [];
  const segments: { line: string; area: string }[] = [];
  let segLine = "";
  let segStartX = 0;
  let segLastX = 0;

  const span = Math.max(1, end - start);
  let prev: { time: number; used: number; resetsAt: string | null; x: number; y: number } | undefined;

  const flushSeg = () => {
    if (segLine) {
      segments.push({
        line: segLine,
        area: `${segLine}L${segLastX.toFixed(1)},${PLOT_HEIGHT}L${segStartX.toFixed(1)},${PLOT_HEIGHT}Z`,
      });
      segLine = "";
    }
  };

  for (const sample of samples) {
    const time = Date.parse(sample.sampledAt);
    if (!Number.isFinite(time) || time < start || time > end) continue;
    const used = clampQuotaPercent(sample.usedPercent);
    const remaining = 100 - used;
    const x = ((time - start) / span) * PLOT_WIDTH;
    const valuePct = metric === "remaining" ? remaining : used;
    const y = ((100 - valuePct) / 100) * PLOT_HEIGHT;

    const isReset = Boolean(
      prev &&
        !isSameQuotaResetWindow(
          { usedPercent: prev.used, resetsAt: prev.resetsAt },
          { usedPercent: used, resetsAt: sample.resetsAt },
        ),
    );
    const isChange = !prev || isReset || Math.abs(used - prev.used) >= 0.05;
    const delta = prev ? (isReset ? used : used - prev.used) : null;

    if (isReset) resetXs.push(x);

    const broken = !prev || time - prev.time > Math.max(PLOT_GAP_MS, span / 24) || isReset;
    if (broken || !prev) {
      flushSeg();
      segStartX = x;
      segLastX = x;
      segLine = `M${x.toFixed(1)},${y.toFixed(1)}h0.1`;
    } else if (Math.abs(y - prev.y) > 0.05) {
      segLine += `H${x.toFixed(1)}V${y.toFixed(1)}`;
      segLastX = x;
    } else if (Math.abs(x - prev.x) > 0.05) {
      segLine += `H${x.toFixed(1)}`;
      segLastX = x;
    }

    points.push({
      time,
      used,
      remaining,
      delta,
      resetsAt: sample.resetsAt,
      source: sample.source,
      isReset,
      isChange,
      x,
      y,
    });
    prev = { time, used, resetsAt: sample.resetsAt, x, y };
  }
  flushSeg();

  return { points, resetXs, segments };
}

function QuotaTrend({
  samples,
  hours,
  now,
  metric,
}: {
  samples: QuotaSample[];
  hours: QuotaHours;
  now: number;
  metric: "remaining" | "used";
}) {
  const start = now - hours * 3_600_000;
  const { points, resetXs, segments } = useMemo(
    () => buildTrendGeometry(samples, start, now, metric),
    [samples, start, now, metric],
  );
  const changePoints = useMemo(() => points.filter((p) => p.isChange).slice(-80), [points]);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  if (points.length === 0) {
    return (
      <div className="rounded-lg border border-dashed border-border/80 bg-secondary/20 px-4 py-6 text-center text-xs text-muted-foreground">
        所选 {hours === 720 ? "30 天" : hours === 168 ? "7 天" : `${hours} 小时`} 内暂无额度采样点。后台每分钟自动采样，也可点击右上角「刷新额度」立即记录一点。
      </div>
    );
  }
  const hovered = hoverIdx != null ? points[hoverIdx] ?? null : null;
  const handleMove = (event: React.MouseEvent<SVGSVGElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
    const targetX = ratio * PLOT_WIDTH;
    let lo = 0;
    let hi = points.length - 1;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (points[mid]!.x < targetX) lo = mid + 1;
      else hi = mid;
    }
    const best = lo > 0 && targetX - points[lo - 1]!.x <= points[lo]!.x - targetX ? lo - 1 : lo;
    setHoverIdx(best);
  };

  const midTime = Math.round((start + now) / 2);

  return (
    <figure className="space-y-2 rounded-lg border border-border/70 bg-secondary/15 p-3.5">
      <div className="flex min-h-6 flex-wrap items-center justify-between gap-2">
        <figcaption className="text-xs font-medium text-muted-foreground">
          {metric === "remaining" ? "官方额度剩余比例（%）" : "官方额度已用比例（%）"}
        </figcaption>
        {hovered ? (
          <span className="inline-flex flex-wrap items-center gap-1.5 rounded-md bg-secondary px-2.5 py-0.5 text-[11px] text-foreground num">
            <span>{fmtFullTime(hovered.time)}</span>
            <span>·</span>
            <span>
              剩余 <strong>{quotaPercent(hovered.remaining)}</strong> / 已用 {quotaPercent(hovered.used)}
            </span>
            {hovered.isReset ? (
              <span className="font-medium text-success">· 窗口重置</span>
            ) : hovered.delta != null && hovered.delta > 0 ? (
              <span className="font-medium text-warning">· +{quotaPercent(hovered.delta)}</span>
            ) : null}
          </span>
        ) : (
          <span className="t-caption">将鼠标移至曲线上查看逐点详情</span>
        )}
      </div>

      <div className="flex items-stretch gap-2.5">
        <div
          aria-hidden
          className="flex h-36 flex-col justify-between text-right text-[10px] leading-none text-muted-foreground num"
        >
          <span>100%</span>
          <span>50%</span>
          <span>0%</span>
        </div>
        <svg
          role="img"
          aria-label={`过去 ${hours} 小时官方额度变化趋势`}
          viewBox={`-2 -4 ${PLOT_WIDTH + 4} ${PLOT_HEIGHT + 8}`}
          preserveAspectRatio="none"
          onMouseMove={handleMove}
          onMouseLeave={() => setHoverIdx(null)}
          className="h-36 min-w-0 flex-1 cursor-crosshair overflow-visible text-primary"
        >
          <defs>
            <linearGradient id="quota-area-grad" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="currentColor" stopOpacity="0.24" />
              <stop offset="100%" stopColor="currentColor" stopOpacity="0.02" />
            </linearGradient>
          </defs>
          {[0, PLOT_HEIGHT * 0.25, PLOT_HEIGHT * 0.5, PLOT_HEIGHT * 0.75, PLOT_HEIGHT].map((y) => (
            <path
              key={y}
              d={`M0,${y}H${PLOT_WIDTH}`}
              className="stroke-border/70"
              strokeDasharray={y === 0 || y === PLOT_HEIGHT ? undefined : "3 3"}
              vectorEffect="non-scaling-stroke"
            />
          ))}
          {resetXs.map((rx, idx) => (
            <line
              key={`${rx}:${idx}`}
              x1={rx}
              x2={rx}
              y1={0}
              y2={PLOT_HEIGHT}
              className="stroke-warning/75"
              strokeDasharray="4 3"
              strokeWidth={1.25}
              vectorEffect="non-scaling-stroke"
            />
          ))}
          {segments.map((seg, idx) => (
            <g key={idx}>
              <path d={seg.area} fill="url(#quota-area-grad)" />
              <path
                d={seg.line}
                fill="none"
                stroke="currentColor"
                strokeWidth={2}
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
            </g>
          ))}
          {changePoints.map((p, idx) => (
              <circle
                key={`${p.time}:${idx}`}
                cx={p.x}
                cy={p.y}
                r={p.isReset ? 3.5 : 2.6}
                className={p.isReset ? "fill-warning" : "fill-primary"}
                vectorEffect="non-scaling-stroke"
              />
            ))}
          {hovered && (
            <g>
              <line
                x1={hovered.x}
                x2={hovered.x}
                y1={0}
                y2={PLOT_HEIGHT}
                stroke="currentColor"
                strokeOpacity={0.5}
                strokeDasharray="3 3"
                strokeWidth={1}
                vectorEffect="non-scaling-stroke"
              />
              <circle
                cx={hovered.x}
                cy={hovered.y}
                r={4.5}
                className="fill-card stroke-primary"
                strokeWidth={2}
                vectorEffect="non-scaling-stroke"
              />
            </g>
          )}
        </svg>
      </div>
      <div className="flex justify-between pl-9 text-[10px] text-muted-foreground num">
        <span>{fmtShortTime(start)}</span>
        <span>{fmtShortTime(midTime)}</span>
        <span>{fmtShortTime(now)}</span>
      </div>
    </figure>
  );
}

function CapacityTable({
  providerLabel,
  window,
  targets,
  money,
  devices,
  availableTools,
  savedSources,
  locked,
  deviceScope,
  scopeOptions,
  onDeviceScopeChange,
  onSaveSources,
}: {
  providerLabel: string;
  window: string;
  targets?: CapacityTarget[];
  money: MoneyDisplay;
  devices: QuotaDevice[];
  availableTools: QuotaToolOption[];
  savedSources?: QuotaEstimationSourceConfig;
  locked: boolean;
  deviceScope: string;
  scopeOptions: { value: string; label: string }[];
  onDeviceScopeChange: (scope: string) => void;
  onSaveSources: (devices: string[], tools: string[]) => Promise<boolean>;
}) {
  const formatMoney = (value: number) => fmtMoney(value, money.currency, money.fxRate);
  const maxIntervals = targets?.reduce((acc, t) => Math.max(acc, t.sampleCount), 0) ?? 0;

  const [configOpen, setConfigOpen] = useState(false);
  const [draftDevices, setDraftDevices] = useState<string[]>([]);
  const [draftTools, setDraftTools] = useState<string[]>([]);

  const hasCustomDevices = (savedSources?.devices?.length ?? 0) > 0;
  const hasCustomTools = (savedSources?.tools?.length ?? 0) > 0;
  const hasCustom = hasCustomDevices || hasCustomTools;

  const deviceLabelOf = (id: string) =>
    id === "local" ? "本机" : devices.find((d) => d.id === id)?.label ?? id;
  const toolLabelOf = (id: string) =>
    availableTools.find((t) => t.id === id)?.label ?? id;

  const summaryText = hasCustom
    ? [
        hasCustomDevices
          ? `设备：${savedSources!.devices.map(deviceLabelOf).join("、")}`
          : "设备：全部",
        hasCustomTools
          ? `工具：${savedSources!.tools.map(toolLabelOf).join("、")}`
          : "工具：自动识别",
      ].join(" · ")
    : "来源：默认（全部设备 · 自动识别工具）";

  const toggleDraftDevice = (id: string) => {
    setDraftDevices((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  };

  const toggleDraftTool = (id: string) => {
    setDraftTools((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  };

  return (
    <section className="space-y-3 border-t border-border/60 pt-4" aria-label="等效额度测算">
      <div className="flex flex-wrap items-start justify-between gap-2.5">
        <div className="space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-xs font-semibold text-foreground">等效额度测算 · {window}</h3>
            {targets ? (
              <span
                className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                  hasCustom
                    ? "bg-primary/12 text-primary"
                    : "bg-secondary text-muted-foreground"
                }`}
              >
                {summaryText}
              </span>
            ) : null}
          </div>
          <p className="t-caption">
            {targets
              ? "按 85% / 90% / 95% / 98% 四档缓存命中率反推完整 100% 窗口的等效刊例价与 Token 总量（推测值，不代表官方固定上限）。"
              : "此账号暂未关联可归属用量，不提供等效容量测算。"}
          </p>
        </div>

        {targets ? (
          <div className="flex flex-wrap items-center gap-2">
            {!hasCustomDevices && devices.length > 1 ? (
              <SingleSelect
                ariaLabel="临时切换测算设备范围"
                value={deviceScope}
                onChange={onDeviceScopeChange}
                options={scopeOptions}
                className="min-w-[136px]"
                align="right"
              />
            ) : null}
            <button
              type="button"
              aria-expanded={configOpen}
              onClick={() => {
                if (!configOpen) {
                  setDraftDevices(savedSources?.devices ?? []);
                  setDraftTools(savedSources?.tools ?? []);
                }
                setConfigOpen(!configOpen);
              }}
              className={`inline-flex h-8 items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium transition-colors ${
                configOpen || hasCustom
                  ? "border-primary/40 bg-primary/10 text-primary hover:bg-primary/15"
                  : "border-border/80 bg-card text-foreground hover:bg-secondary"
              }`}
            >
              <IconSettings size={13} />
              <span>测算来源设置</span>
            </button>
          </div>
        ) : null}
      </div>

      {targets && configOpen ? (
        <div className="space-y-3.5 rounded-lg border border-primary/35 bg-secondary/20 p-4 text-xs">
          <div className="flex items-start justify-between gap-2">
            <div>
              <div className="font-semibold text-foreground">
                自定义「{providerLabel}」测算来源
              </div>
              <p className="mt-0.5 text-[11px] text-muted-foreground">
                当同一套官方额度在多台设备或多个工具（例如本机 + WSL、Kimi Code + Oh My Pi）共同消耗时，可在此勾选实际消耗该额度的设备与工具，自动测算与手动校准均会按此配置汇总。
              </p>
            </div>
            <button
              type="button"
              aria-label="收起测算来源设置"
              onClick={() => setConfigOpen(false)}
              className="rounded p-1 text-muted-foreground hover:bg-secondary hover:text-foreground"
            >
              <IconClose size={13} />
            </button>
          </div>

          <div className="space-y-1.5">
            <div className="text-[11px] font-medium text-foreground">
              1. 参与测算的设备（多选；全不选表示全部设备）
            </div>
            <div className="flex flex-wrap gap-1.5">
              <button
                type="button"
                disabled={locked}
                onClick={() => setDraftDevices([])}
                className={`h-7 rounded-md border px-2.5 text-[11px] font-medium transition-colors ${
                  draftDevices.length === 0
                    ? "border-primary bg-primary text-primary-foreground"
                    : "border-border/80 bg-card text-muted-foreground hover:bg-secondary hover:text-foreground"
                }`}
              >
                全部设备（默认）
              </button>
              {devices.map((dev) => {
                const selected = draftDevices.includes(dev.id);
                return (
                  <button
                    key={dev.id}
                    type="button"
                    disabled={locked}
                    onClick={() => toggleDraftDevice(dev.id)}
                    className={`inline-flex h-7 items-center gap-1 rounded-md border px-2.5 text-[11px] font-medium transition-colors ${
                      selected
                        ? "border-primary bg-primary/15 text-primary"
                        : "border-border/80 bg-card text-foreground hover:bg-secondary"
                    }`}
                  >
                    {selected ? <IconCheck size={11} /> : null}
                    <span>{dev.label}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="space-y-1.5">
            <div className="text-[11px] font-medium text-foreground">
              2. 参与测算的工具（多选；全不选表示按服务商自动归属）
            </div>
            <div className="flex flex-wrap gap-1.5">
              <button
                type="button"
                disabled={locked}
                onClick={() => setDraftTools([])}
                className={`h-7 rounded-md border px-2.5 text-[11px] font-medium transition-colors ${
                  draftTools.length === 0
                    ? "border-primary bg-primary text-primary-foreground"
                    : "border-border/80 bg-card text-muted-foreground hover:bg-secondary hover:text-foreground"
                }`}
              >
                自动识别（默认）
              </button>
              {availableTools.map((tool) => {
                const selected = draftTools.includes(tool.id);
                return (
                  <button
                    key={tool.id}
                    type="button"
                    disabled={locked}
                    onClick={() => toggleDraftTool(tool.id)}
                    className={`inline-flex h-7 items-center gap-1.5 rounded-md border px-2.5 text-[11px] font-medium transition-colors ${
                      selected
                        ? "border-primary bg-primary/15 text-primary"
                        : "border-border/80 bg-card text-foreground hover:bg-secondary"
                    }`}
                  >
                    <ProviderMark tool={tool.id} label={tool.label} size={13} />
                    <span>{tool.label}</span>
                    {selected ? <IconCheck size={11} /> : null}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 border-t border-border/50 pt-2.5">
            <button
              type="button"
              disabled={locked}
              onClick={() => {
                void onSaveSources(draftDevices, draftTools).then((ok) => {
                  if (ok) setConfigOpen(false);
                });
              }}
              className={PRIMARY_BUTTON}
            >
              保存并重新测算
            </button>
            <button
              type="button"
              disabled={locked || (draftDevices.length === 0 && draftTools.length === 0 && !hasCustom)}
              onClick={() => {
                setDraftDevices([]);
                setDraftTools([]);
                void onSaveSources([], []).then((ok) => {
                  if (ok) setConfigOpen(false);
                });
              }}
              className={BUTTON}
            >
              恢复默认
            </button>
            <button
              type="button"
              onClick={() => setConfigOpen(false)}
              className="h-8 rounded-md px-2.5 text-xs text-muted-foreground hover:bg-secondary hover:text-foreground"
            >
              收起
            </button>
          </div>
        </div>
      ) : null}

      {targets && maxIntervals === 0 && (
        <div className="rounded-md border border-border/70 bg-secondary/35 px-3 py-2 text-xs text-muted-foreground">
          目前还没有积累到有效的额度递增区间（至少需要同一窗口内出现 1 次额度百分比上涨及对应的本地/对端用量记录）。保持工具正常使用，或使用下方「手动校准测算」加速积累高置信度样本。
        </div>
      )}

      {(() => {
        const baseline =
          targets?.find((item) => item.fullWindowCostCny != null) ?? targets?.[0] ?? null;
        const badge = baseline
          ? confidenceBadge(baseline.confidenceScore, baseline.sampleCount)
          : null;
        return (
          <div className="space-y-3">
            {/* Shared window-level metrics shown once (cost, confidence, interval count) */}
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
              <div className="rounded-lg border border-border/60 bg-secondary/25 px-3.5 py-2.5">
                <div className="text-[11px] text-muted-foreground">100% 窗口等效金额</div>
                <div className="mt-1 flex flex-wrap items-baseline gap-1.5 num">
                  {baseline?.fullWindowCostCny != null ? (
                    <>
                      <span className="text-base font-semibold text-foreground">
                        {formatMoney(baseline.fullWindowCostCny)}
                      </span>
                      {baseline.lowCostCny != null && baseline.highCostCny != null ? (
                        <span className="text-[11px] text-muted-foreground">
                          ({formatMoney(baseline.lowCostCny)}–{formatMoney(baseline.highCostCny)})
                        </span>
                      ) : null}
                    </>
                  ) : (
                    <span className="text-sm text-muted-foreground">—</span>
                  )}
                </div>
              </div>

              <div className="rounded-lg border border-border/60 bg-secondary/25 px-3.5 py-2.5">
                <div className="text-[11px] text-muted-foreground">置信度评级</div>
                <div className="mt-1 flex items-center gap-2">
                  {badge ? (
                    <span
                      className={`inline-flex rounded px-2 py-0.5 text-xs font-medium ${badge.tone}`}
                    >
                      {badge.label}
                    </span>
                  ) : (
                    <span className="text-sm text-muted-foreground">—</span>
                  )}
                </div>
              </div>

              <div className="rounded-lg border border-border/60 bg-secondary/25 px-3.5 py-2.5">
                <div className="text-[11px] text-muted-foreground">有效校准区间</div>
                <div className="mt-1 text-base font-semibold num text-foreground">
                  {baseline?.sampleCount != null ? `${baseline.sampleCount} 个` : "—"}
                </div>
              </div>
            </div>

            {/* Derived equivalent tokens per cache-hit assumption */}
            <div className="space-y-1.5">
              <div className="text-[11px] text-muted-foreground">
                基于上述等效金额，在不同缓存命中率假设下折算的等效 Token 容量
              </div>
              <div className="grid grid-cols-2 gap-2.5 lg:grid-cols-4">
                {CACHE_TARGETS.map((rate) => {
                  const target = targets?.find((item) => item.cacheHitRate === rate);
                  return (
                    <div
                      key={rate}
                      className="border-t border-border/60 py-2.5"
                    >
                      <div className="flex items-center justify-between gap-1 text-[11px] text-muted-foreground">
                        <span>缓存命中假设</span>
                        <span className="rounded bg-secondary px-1.5 py-0.5 font-medium num text-foreground">
                          {quotaPercent(rate * 100)}
                        </span>
                      </div>
                      <div className="mt-1.5 text-sm font-semibold num text-foreground">
                        {target?.fullWindowTokens != null
                          ? fmtTokensCompact(target.fullWindowTokens)
                          : "—"}
                      </div>
                      <div className="mt-0.5 text-[11px] num text-muted-foreground">
                        {target?.low != null && target?.high != null
                          ? `${fmtTokensCompact(target.low)} – ${fmtTokensCompact(target.high)}`
                          : "样本不足"}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        );
      })()}
    </section>
  );
}

function CalibrationHistory({ provider, accountKey, window, revision }: DetailRequest) {
  const [limit, setLimit] = useState(RECORD_PAGE);
  const [open, setOpen] = useState(false);
  const load = useCallback(
    (signal: AbortSignal) => fetchQuotaHistory({ provider, accountKey, window }, signal),
    [provider, accountKey, window],
  );
  const { data, error, loading, retry } = useQuotaRequest(
    load, "加载测算历史失败。", revision, JSON.stringify([provider, accountKey, window]),
  );
  return (
    <section
      className="rounded-lg border border-border/70"
      aria-label="测算历史"
      aria-busy={loading}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((prev) => !prev)}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-xs font-semibold text-foreground hover:text-primary"
        >
          {open ? (
            <IconChevronDown size={14} className="shrink-0 text-muted-foreground" />
          ) : (
            <IconChevronRight size={14} className="shrink-0 text-muted-foreground" />
          )}
          <span>测算结算历史</span>
          <span className="font-normal text-muted-foreground num">
            （{loading && !data ? "加载中…" : `${data?.length ?? 0} 条记录`}）
          </span>
        </button>
        {!open ? (
          <button
            type="button"
            onClick={() => setOpen(true)}
            className="text-[11px] text-muted-foreground hover:text-foreground"
          >
            展开查看
          </button>
        ) : null}
      </div>

      {open ? (
        <div className="space-y-2.5 border-t border-border/60 p-3">
          {error && <LoadError message={error} retry={retry} />}
          {loading && !data && <p className="t-caption">正在加载测算历史…</p>}
          {data?.length === 0 && (
            <p className="t-caption">
              此窗口暂无已结算测算记录（窗口消耗 ≥10% 或持续 ≥1 小时消耗 ≥4% 时自动记账）。
            </p>
          )}
          {data && data.length > 0 && (
            <div className="overflow-x-auto rounded-md border border-border/60">
              <table className="w-full text-xs num">
                <thead className="bg-secondary/60 text-muted-foreground">
                  <tr>
                    <th scope="col" className={CELL}>触发方式</th>
                    <th scope="col" className={CELL}>观测区间</th>
                    <th scope="col" className={CELL}>时长</th>
                    <th scope="col" className={CELL}>已用变化</th>
                    <th scope="col" className={CELL}>消耗幅度</th>
                    <th scope="col" className={CELL}>区间 Token</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/50">
                  {data.slice(0, limit).map((item) => (
                    <tr key={item.id} className="hover:bg-secondary/20">
                      <td className={CELL}>
                        <span
                          className={`rounded px-1.5 py-0.5 text-[11px] font-medium ${
                            item.source === "auto"
                              ? "bg-secondary text-muted-foreground"
                              : "bg-primary/15 text-primary"
                          }`}
                        >
                          {item.source === "auto" ? "自动锚点" : "手动测算"}
                        </span>
                      </td>
                      <td className={CELL}>
                        {dateLabel(item.startedAt)} → {dateLabel(item.endedAt)}
                      </td>
                      <td className={`${CELL} text-muted-foreground`}>
                        {durationLabel(item.startedAt, item.endedAt)}
                      </td>
                      <td className={CELL}>
                        {quotaPercent(item.startUsedPercent)} → {quotaPercent(item.endUsedPercent)}
                      </td>
                      <td className={`${CELL} font-medium text-warning`}>+{quotaPercent(item.deltaPercent)}</td>
                      <td className={`${CELL} text-muted-foreground`}>
                        {item.totalTokens != null ? fmtTokensCompact(item.totalTokens) : "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {data && limit < data.length && (
            <button type="button" className={BUTTON} onClick={() => setLimit(limit + RECORD_PAGE)}>
              显示更多历史
            </button>
          )}
        </div>
      ) : null}
    </section>
  );
}

function QuotaConfiguration({
  app,
  remoteDevices,
  disabled,
  save,
  onRemoteUpdated,
}: {
  app: AppSettingsRedacted;
  remoteDevices: QuotaDevice[];
  disabled: boolean;
  save: SaveSettings;
  onRemoteUpdated: () => void;
}) {
  const [targetDevice, setTargetDevice] = useState<string>("local");
  const [remoteConfig, setRemoteConfig] = useState<RemoteQuotaConfig | null>(null);
  const [remoteLoading, setRemoteLoading] = useState(false);
  const [remoteSaving, setRemoteSaving] = useState(false);
  const [remoteError, setRemoteError] = useState<string | null>(null);
  const [defaultKey, setDefaultKey] = useState("");
  const [editing, setEditing] = useState<string | null>(null);

  const isRemote = targetDevice !== "local";
  const activeDeviceLabel =
    targetDevice === "local"
      ? "本机"
      : (remoteDevices.find((d) => d.id === targetDevice)?.label ?? targetDevice);

  useEffect(() => {
    if (!remoteSaving && targetDevice !== "local" && !remoteDevices.some((d) => d.id === targetDevice)) {
      setTargetDevice("local");
    }
  }, [targetDevice, remoteDevices, remoteSaving]);

  useEffect(() => {
    setDefaultKey("");
    setEditing(null);
    if (targetDevice === "local") {
      setRemoteConfig(null);
      setRemoteError(null);
      setRemoteLoading(false);
      return;
    }
    const controller = new AbortController();
    setRemoteLoading(true);
    setRemoteError(null);
    fetchRemoteQuotaConfig(targetDevice, controller.signal)
      .then((cfg) => {
        if (!controller.signal.aborted) {
          setRemoteConfig(cfg);
          setRemoteLoading(false);
        }
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        const msg = err instanceof Error ? err.message : "";
        if (/404|405|remote_read_only/i.test(msg)) {
          setRemoteError("该远端设备版本较旧，请先在「设置 → 多设备与远程」点击「更新远端」后再远程修改额度配置。");
        } else {
          setRemoteError(quotaError(err, "无法读取远端设备的额度配置。"));
        }
        setRemoteConfig(null);
        setRemoteLoading(false);
      });
    return () => controller.abort();
  }, [targetDevice]);

  const activeConfig: RemoteQuotaConfig | null = isRemote ? remoteConfig : app;
  const effectiveDisabled = disabled || remoteLoading || remoteSaving || !activeConfig;
  const named = activeConfig?.kimiQuotaAccounts.find((account) => account.accountKey === editing);

  const saveForTarget: SaveSettings = useCallback(
    async (patch) => {
      if (!isRemote) {
        return save(patch);
      }
      setRemoteSaving(true);
      setRemoteError(null);
      try {
        const updated = await saveRemoteQuotaConfig(targetDevice, patch as Record<string, unknown>);
        setRemoteConfig(updated);
        onRemoteUpdated();
        return true;
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : "";
        if (/404|405|remote_read_only/i.test(msg)) {
          setRemoteError("该远端设备版本较旧，请先在「设置 → 多设备与远程」点击「更新远端」后再修改。");
        } else {
          setRemoteError(quotaError(err, "保存远端设备额度配置失败。"));
        }
        return false;
      } finally {
        setRemoteSaving(false);
      }
    },
    [isRemote, targetDevice, save, onRemoteUpdated],
  );

  async function saveDefault(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const kimiApiKey = defaultKey.trim();
    setDefaultKey("");
    if (kimiApiKey) await saveForTarget({ kimiApiKey });
  }

  async function clearDefault() {
    setDefaultKey("");
    await saveForTarget({ clearKimiApiKey: true });
  }

  async function removeAccount(accountKey: string) {
    if ((await saveForTarget({ removeKimiQuotaAccount: accountKey })) && editing === accountKey) {
      setEditing(null);
    }
  }

  return (
    <div className="space-y-4">
      {remoteDevices.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex flex-wrap items-center gap-1 rounded-lg border border-border/70 bg-secondary/40 p-1">
            {[
              { id: "local", label: "本机" },
              ...remoteDevices.map((d) => ({ id: d.id, label: d.label || d.id })),
            ].map((item) => {
              const active = targetDevice === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  disabled={remoteSaving}
                  onClick={() => {
                    if (active || remoteSaving) return;
                    setDefaultKey("");
                    setRemoteConfig(null);
                    setTargetDevice(item.id);
                  }}
                  className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                    active
                      ? "bg-card text-foreground shadow-sm"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  {item.label}
                </button>
              );
            })}
          </div>
          {isRemote && (
            <span className="text-[11px] text-muted-foreground">
              当前正在配置远端设备 <strong className="text-foreground">{activeDeviceLabel}</strong> 的额度采集选项
            </span>
          )}
        </div>
      )}

      {isRemote && remoteLoading && <p className="t-caption">正在读取 {activeDeviceLabel} 的额度配置…</p>}
      {remoteError && (
        <p role="alert" className="rounded-md border border-warning/35 bg-warning/10 px-3 py-2 text-xs text-warning">
          {remoteError}
        </p>
      )}

      {activeConfig && (
        <>
          <div className="space-y-1">
            <div className="flex items-center justify-between gap-3">
              <span className="text-xs font-medium text-foreground">
                允许使用 Codex OAuth 查询官方额度
              </span>
              <Switch
                aria-label="允许使用 Codex OAuth 查询官方额度"
                checked={activeConfig.codexQuotaOauth}
                disabled={effectiveDisabled}
                onCheckedChange={(checked) => void saveForTarget({ codexQuotaOauth: checked })}
              />
            </div>
            <p className="t-caption">未开启时仅从 {activeDeviceLabel} 本地 Codex 会话记录读取。</p>
          </div>
          <div className="space-y-1 border-t border-border/60 pt-3">
            <div className="flex items-center justify-between gap-3">
              <span className="text-xs font-medium text-foreground">
                允许通过 agy CLI 兜底查询 Antigravity 额度（实验性）
              </span>
              <Switch
                aria-label="允许通过 agy CLI 兜底查询 Antigravity 额度"
                checked={Boolean(activeConfig.enableAgyCliQuota)}
                disabled={effectiveDisabled}
                onCheckedChange={(checked) => void saveForTarget({ enableAgyCliQuota: checked })}
              />
            </div>
            <p className="t-caption">
              仅在 {activeDeviceLabel} 没有可用的本地 IDE 或 CLI 额度时查询。WSL 中由宿主 IDE 启动的远程语言服务不代表 WSL 登录。单次调用较慢（约 10 秒）且会发起远端请求，已内置 15 分钟冷却与串行互斥，默认关闭以降低风控风险。
            </p>
          </div>
          <form className="space-y-2 border-t border-border/60 pt-3" onSubmit={saveDefault}>
            <div>
              <h3 className="t-label">Kimi 默认账号（{activeDeviceLabel}）</h3>
              <p className="t-caption">
                {activeConfig.hasKimiApiKey
                  ? "已设置 API 密钥（自动通过 /me 识别同账号并显示会员等级）。"
                  : "未设置 API 密钥，将尝试使用本地 OAuth。"}
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              <input
                aria-label="Kimi 默认账号 API 密钥"
                type="password"
                autoComplete="new-password"
                placeholder="输入新的 API 密钥"
                value={defaultKey}
                onChange={(event) => setDefaultKey(event.target.value)}
                className={`${INPUT} w-60`}
                disabled={effectiveDisabled}
              />
              <button type="submit" className={BUTTON} disabled={effectiveDisabled || !defaultKey.trim()}>
                保存密钥
              </button>
              {activeConfig.hasKimiApiKey && (
                <button
                  type="button"
                  className={BUTTON}
                  disabled={effectiveDisabled}
                  onClick={() => void clearDefault()}
                >
                  清除密钥
                </button>
              )}
            </div>
          </form>
          <section className="space-y-2 border-t border-border/60 pt-3" aria-label="Kimi 命名账号">
            <div>
              <h3 className="t-label">Kimi 命名账号（{activeDeviceLabel}）</h3>
              <p className="t-caption">为其他 Kimi API 密钥配置独立的额度卡片和采样历史。</p>
            </div>
            {activeConfig.kimiQuotaAccounts.length > 0 && (
              <ul className="divide-y divide-border/50 rounded-md border border-border/60 px-3">
                {activeConfig.kimiQuotaAccounts.map((account) => (
                  <li
                    key={account.accountKey}
                    className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs"
                  >
                    <span className="break-all">
                      <strong>{account.label}</strong>{" "}
                      <span className="font-mono text-muted-foreground">
                        {account.accountKey} · {account.hasApiKey ? "已设置密钥" : "未设置密钥"}
                      </span>
                    </span>
                    <span className="flex gap-2">
                      <button
                        type="button"
                        className={BUTTON}
                        disabled={effectiveDisabled}
                        onClick={() => setEditing(account.accountKey)}
                      >
                        编辑
                      </button>
                      <button
                        type="button"
                        className={BUTTON}
                        disabled={effectiveDisabled}
                        onClick={() => void removeAccount(account.accountKey)}
                      >
                        移除
                      </button>
                    </span>
                  </li>
                ))}
              </ul>
            )}
            <NamedAccountForm
              key={`${targetDevice}:${named ? `edit:${named.accountKey}` : "create"}`}
              account={named}
              existing={activeConfig.kimiQuotaAccounts}
              disabled={effectiveDisabled}
              save={saveForTarget}
              onCancel={() => setEditing(null)}
            />
          </section>
        </>
      )}
    </div>
  );
}

type NamedAccount = AppSettingsRedacted["kimiQuotaAccounts"][number];

function NamedAccountForm({
  account,
  existing,
  disabled,
  save,
  onCancel,
}: {
  account?: NamedAccount;
  existing: readonly NamedAccount[];
  disabled: boolean;
  save: SaveSettings;
  onCancel: () => void;
}) {
  const [accountKey, setAccountKey] = useState(account?.accountKey ?? "");
  const [label, setLabel] = useState(account?.label ?? "");
  const [apiKey, setApiKey] = useState("");
  const key = accountKey.trim();
  const conflict = !account && (key === "default" || existing.some((item) => item.accountKey === key));
  const valid = /^[a-z0-9._-]{1,64}$/.test(key) && !conflict;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const apiKeyValue = apiKey.trim();
    setApiKey("");
    if (!valid || (!account && !apiKeyValue)) return;
    if (
      await save({
        kimiQuotaAccount: {
          accountKey: key,
          label: label.trim(),
          ...(apiKeyValue ? { apiKey: apiKeyValue } : {}),
        },
      })
    ) {
      onCancel();
      setAccountKey("");
      setLabel("");
    }
  }

  return (
    <form className="space-y-2" onSubmit={submit}>
      <div className="flex flex-wrap items-center gap-2">
        <input
          aria-label="Kimi 账号标识"
          placeholder="账号标识（如 work）"
          value={accountKey}
          onChange={(event) => setAccountKey(event.target.value)}
          maxLength={64}
          className={`${INPUT} w-40`}
          disabled={disabled || !!account}
          autoComplete="off"
        />
        <input
          aria-label="Kimi 账号名称"
          placeholder="显示名称（可选）"
          value={label}
          onChange={(event) => setLabel(event.target.value)}
          className={`${INPUT} w-40`}
          disabled={disabled}
        />
        <input
          aria-label="Kimi 命名账号 API 密钥"
          placeholder={account ? "留空保留当前密钥" : "API 密钥"}
          type="password"
          autoComplete="new-password"
          value={apiKey}
          onChange={(event) => setApiKey(event.target.value)}
          className={`${INPUT} w-52`}
          disabled={disabled}
        />
        <button
          type="submit"
          className={BUTTON}
          disabled={disabled || !valid || (!account && !apiKey.trim())}
        >
          {account ? "保存账号" : "添加账号"}
        </button>
        {account && (
          <button type="button" className={BUTTON} disabled={disabled} onClick={() => { setApiKey(""); onCancel(); }}>
            取消编辑
          </button>
        )}
      </div>
      {!account && (
        <p className="t-caption">
          {conflict
            ? "此标识已被使用或保留。"
            : "标识可用小写字母、数字、点、下划线或连字符，不超过 64 个字符。"}
        </p>
      )}
    </form>
  );
}
