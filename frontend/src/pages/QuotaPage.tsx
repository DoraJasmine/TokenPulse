import { hasQuotaIdentity } from "../lib/quotaIdentity";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { Modal } from "../components/Modal";
import { Button } from "../components/Button";
import {
  IconChevronDown,
  IconChevronRight,
  IconClock,
  IconCoins,
  IconMonitor,
  IconRefresh,
  IconClose,
} from "../components/Icons";
import { HoverCard } from "../components/HoverCard";
import { Input } from "../components/Input";
import { PlanTierBadge } from "../components/PlanTierBadge";
import { ProviderMark } from "../components/ProviderMark";
import { SettingRow } from "../components/SettingRow";
import { QuotaDetails } from "../components/quota/QuotaDetails";
import { QuotaRemainingBar } from "../components/quota/QuotaLinearMeter";
import {
  DeviceBadge,
  DeviceChipList,
  QuotaLoadError as LoadError,
  dateLabel,
  quotaDetailWindows,
  rememberQuotaEntry as rememberQuota,
  useQuotaRequest,
} from "../components/quota/quotaShared";
import { SegmentedTabs } from "../components/SegmentedControl";
import { Switch } from "../components/Switch";
import {
  fetchSettings,
  registerHiddenCachePruner,
  saveAppSettings,
  WAKE_EVENT,
} from "../lib/api";
import { fmtBalance, fmtFullTime, fmtTokensCompact } from "../lib/format";
import {
  groupProviderWindows,
  hasQuotaReading,
  isBurnFasterThanPace,
  isOneTimeWindow,
  normalizeDeviceLabels,
  ompReadingSummary,
  partitionProviderWindows,
  resolveQuotaLevel,
  resolveUnavailableStatus,
  resolveWindowFreshness,
  selectFresherResetCredits,
  unavailableUrgencyRank,
  windowPaceRemaining,
} from "../lib/quotaPresentation";
import { collectResetsAhead, formatCompactCountdown } from "../lib/visualStats";
import {
  clampQuotaPercent,
  canonicalCardVisibilityKey,
  setQuotaCardVisible,
  fetchQuota,
  fetchRemoteQuotaConfig,
  historicalCardKey,
  isHistoricalProvider,
  isQuotaCardHidden,
  accountVisibilityKeys,
  providerCardId,
  quotaError,
  quotaMessage,
  quotaPercent,
  quotaWindowLabel,
  removeHistoricalQuotaAccount,
  saveRemoteQuotaConfig,
} from "../lib/quota";
import type {
  OmpAccountState,
  ProviderQuota,
  QuotaBalance,
  QuotaDevice,
  QuotaSnapshot,
  QuotaToolState,
  QuotaWindow,
  QuotaWindowAmounts,
  RemoteQuotaConfig,
} from "../lib/quota";
import type { AppSettingsPatchPayload, AppSettingsRedacted } from "../types";

type QuotaProps = { readOnly: boolean };
type SaveSettings = (patch: AppSettingsPatchPayload, refresh?: boolean) => Promise<boolean>;

const PANEL = "tp-well p-5";

// Module-level cache so navigating back to QuotaPage or switching device filters renders in 0ms.
const quotaSnapshotCache = new Map<string, QuotaSnapshot>();
let quotaSnapshotMounted = 0;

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

function useQuotaSnapshot(deviceFilter = "all") {
  const cacheKey = deviceFilter;
  const cached = quotaSnapshotCache.get(cacheKey) ?? null;
  const forceRefreshNextRef = useRef(false);
  const [seq, setSeq] = useState(0);
  const load = useCallback(
    async (signal: AbortSignal) => {
      const doRefresh = forceRefreshNextRef.current;
      forceRefreshNextRef.current = false;
      const snap = await fetchQuota(doRefresh, signal, { device: deviceFilter });
      if (!signal.aborted) rememberQuota(quotaSnapshotCache, cacheKey, snap, 12);
      return snap;
    },
    [seq, deviceFilter, cacheKey],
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

function RefreshButton({ loading, onClick }: { loading: boolean; onClick: () => void }) {
  return (
    <Button variant="surface" size="md" disabled={loading} onClick={onClick}>
      <IconRefresh size={13} className={loading ? "icon-spin" : ""} />
      <span>{loading ? "正在刷新" : "刷新额度"}</span>
    </Button>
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
  // A one-time balance does not reset; it runs out.
  const verb = isOneTimeWindow(window.kind) ? "到期" : "重置";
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
            isOneTimeWindow(window.kind) ? "已到期" : "已过重置时间"
          ) : Number.isFinite(reset) ? (
            <time dateTime={window.resetsAt ?? undefined}>{formatCompactCountdown(reset, now)}后{verb}</time>
          ) : (
            `未提供${verb}时间`
          )}
        </span>
        {children}
      </div>
    </div>
  );
}

function formatPercentStem(pct: number): string {
  const formatted = quotaPercent(pct);
  return formatted.endsWith("%") ? formatted.slice(0, -1) : formatted;
}

/** The amounts a window's percentage was computed from, such as `90.63M / 100.00M token`. */
function windowAmountText(amounts: QuotaWindowAmounts): string {
  const unit = amounts.unit ? ` ${amounts.unit}` : "";
  return `${fmtTokensCompact(amounts.used)} / ${fmtTokensCompact(amounts.total)}${unit}`;
}

function QuotaWindowCore({
  window,
  provider,
  now,
  labelText,
  fullLabelText,
  labelClassName,
  historical = false,
  compactValue = false,
  revision,
}: {
  window: QuotaWindow;
  provider?: ProviderQuota;
  now: number;
  labelText: string;
  fullLabelText?: string;
  labelClassName?: string;
  historical?: boolean;
  compactValue?: boolean;
  revision?: string;
}) {
  const used = clampQuotaPercent(window.usedPercent);
  const remaining = Math.max(0, 100 - used);
  const fullLabel = fullLabelText ?? quotaWindowLabel(window.kind, window.label);
  // A one-time balance does not reset; it runs out.
  const verb = isOneTimeWindow(window.kind) ? "到期" : "重置";
  const reset = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
  const freshness = resolveWindowFreshness(window, provider ?? { reason: null }, now);
  const historicalExpired = historical && freshness.expired;
  const level = resolveQuotaLevel(used, freshness.expired);
  const pace =
    historical || freshness.expired ? null : windowPaceRemaining(window.kind, window.resetsAt, now);
  const burnFast = !historical && !freshness.expired && isBurnFasterThanPace(remaining, pace);
  const valueTone =
    historicalExpired || freshness.expired
      ? "text-muted-foreground"
      : historical
        ? "text-foreground/85"
        : level === "bad"
          ? "text-destructive"
          : level === "warn"
            ? "text-warning"
            : "text-foreground";
  const ariaLabel = historicalExpired
    ? `${fullLabel}已过重置，待切回刷新`
    : `${fullLabel}剩余 ${quotaPercent(remaining)}，已用 ${quotaPercent(used)}`;

  const valueDisplay = (
    <span
      tabIndex={0}
      className="inline-flex cursor-default items-baseline gap-1 rounded outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
    >
      <span
        className={`num inline-flex items-baseline ${compactValue ? "tp-qnum-sm" : "tp-qnum"} ${valueTone}`}
      >
        {historicalExpired ? (
          "—"
        ) : (
          <>
            <span>{formatPercentStem(remaining)}</span>
            <span className="tp-qunit ml-[2px]">{compactValue ? "%" : "% 剩余"}</span>
          </>
        )}
      </span>
    </span>
  );

  return (
    <div className={`flex min-w-0 flex-col gap-1.5 ${freshness.expired && !historicalExpired ? "opacity-70" : ""}`}>
      <div className="flex min-h-[16px] items-center justify-between gap-2">
        <span
          className={`truncate text-[11px] font-medium leading-4 text-muted-foreground ${labelClassName ?? ""}`}
          title={fullLabel}
        >
          {labelText}
        </span>
        <span
          className={`num shrink-0 whitespace-nowrap text-[10.5px] leading-4 ${
            freshness.expired && !historicalExpired ? "text-warning" : "text-muted-foreground"
          }`}
          title={dateLabel(window.resetsAt)}
        >
          {historicalExpired ? (
            "待刷新"
          ) : freshness.expired ? (
            isOneTimeWindow(window.kind) ? "已到期" : "已过重置"
          ) : Number.isFinite(reset) ? (
            <time dateTime={window.resetsAt ?? undefined}>
              {formatCompactCountdown(reset, now)}后{verb}
            </time>
          ) : (
            "—"
          )}
        </span>
      </div>

      <div className="flex items-baseline justify-between gap-2">
        <HoverCard
          className="relative z-[1] inline-flex min-w-0"
          widthClassName="w-[244px] max-w-[90vw]"
          openDelayMs={180}
          trigger={valueDisplay}
          content={
            <dl className="num grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-[11px]">
              <dt className="text-muted-foreground">窗口</dt>
              <dd className="text-right font-medium text-foreground">{fullLabel}</dd>
              <dt className="text-muted-foreground">剩余 / 已用</dt>
              <dd className="text-right text-foreground">
                {historicalExpired ? "已过重置" : `${quotaPercent(remaining)} / ${quotaPercent(used)}`}
              </dd>
              {window.amounts ? (
                <>
                  <dt className="text-muted-foreground">已用 / 总量</dt>
                  <dd className="text-right text-foreground">{windowAmountText(window.amounts)}</dd>
                </>
              ) : null}
              <dt className="text-muted-foreground">{verb}时刻</dt>
              <dd className="text-right text-foreground">{dateLabel(window.resetsAt)}</dd>
              {pace != null ? (
                <>
                  <dt className="text-muted-foreground">时间进度应剩</dt>
                  <dd className={`text-right ${burnFast ? "font-medium text-warning" : "text-foreground"}`}>
                    {quotaPercent(pace)}
                    {burnFast ? "（消耗偏快）" : ""}
                  </dd>
                </>
              ) : null}
            </dl>
          }
        />
        {burnFast ? (
          <span
            className="shrink-0 text-[10.5px] font-medium text-warning"
            title="当前消耗快于时间均匀进度"
          >
            偏快
          </span>
        ) : null}
      </div>

      <QuotaRemainingBar
        usedPercent={used}
        expired={freshness.expired}
        empty={historicalExpired}
        paceRemaining={pace}
        ariaLabel={ariaLabel}
      />
    </div>
  );
}

/** Money an account still holds. A balance has no ceiling to fill, so it has no bar. */
function BalanceTile({
  balance,
  sole,
}: {
  balance: QuotaBalance;
  /** The card carries this balance only, so its label needs no currency. */
  sole: boolean;
}) {
  const currency = balance.currency.trim().toUpperCase() || "CNY";
  const total = Number.isFinite(balance.total) ? balance.total : 0;
  const empty = total <= 0;
  const parts: string[] = [];
  if (balance.toppedUp != null) parts.push(`充值 ${fmtBalance(currency, balance.toppedUp)}`);
  if (balance.granted != null) parts.push(`赠送 ${fmtBalance(currency, balance.granted)}`);
  const caption = empty
    ? "余额已用尽，充值后继续可用"
    : parts.length > 0
      ? parts.join(" · ")
      : "用完后需充值";
  const label = sole ? "余额" : `${currency} 余额`;
  const valueText = fmtBalance(currency, total);

  return (
    <div className="tp-quota-window" role="group" aria-label={`${label} ${valueText}`}>
      <div
        className="truncate text-[11px] font-medium leading-4 tracking-[0.01em] text-muted-foreground"
        title={label}
      >
        {label}
      </div>
      <HoverCard
        className="relative z-[1] mb-1.5 mt-0.5 inline-flex min-w-0"
        widthClassName="w-[244px] max-w-[90vw]"
        openDelayMs={180}
        trigger={
          <span
            tabIndex={0}
            className="inline-flex cursor-default items-baseline gap-1 rounded outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
          >
            <span
              className={`num t-quota-value inline-flex items-baseline ${empty ? "text-destructive" : "text-foreground"}`}
            >
              {valueText}
            </span>
          </span>
        }
        content={
          <dl className="num grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-[11px]">
            <dt className="text-muted-foreground">币种</dt>
            <dd className="text-right font-medium text-foreground">{currency}</dd>
            <dt className="text-muted-foreground">可用余额</dt>
            <dd className="text-right text-foreground">{valueText}</dd>
            {balance.toppedUp != null ? (
              <>
                <dt className="text-muted-foreground">充值余额</dt>
                <dd className="text-right text-foreground">{fmtBalance(currency, balance.toppedUp)}</dd>
              </>
            ) : null}
            {balance.granted != null ? (
              <>
                <dt className="text-muted-foreground">赠送余额</dt>
                <dd className="text-right text-foreground">{fmtBalance(currency, balance.granted)}</dd>
              </>
            ) : null}
          </dl>
        }
      />
      <div
        className={`num mt-1.5 flex min-w-0 items-center gap-1 whitespace-nowrap text-[11px] leading-4 ${
          empty ? "text-destructive" : "text-foreground/70"
        }`}
        title={caption}
      >
        <IconCoins size={11} className="shrink-0 text-muted-foreground" />
        <span className="truncate">{caption}</span>
      </div>
    </div>
  );
}

function MissingQuotaSlot({
  labelText,
  fullLabelText,
}: {
  labelText: string;
  fullLabelText: string;
}) {
  const explanation = `${fullLabelText}：数据源未返回该窗口；暂未上报不代表 0%，也不影响其他窗口的额度状态。`;
  return (
    <div role="group" aria-label={explanation} title={explanation} className="flex min-w-0 flex-col gap-2">
      <div className="flex min-h-[18px] items-center">
        <span className="truncate text-[11.5px] font-medium leading-4 text-muted-foreground" title={fullLabelText}>
          {labelText}
        </span>
      </div>
      <div className="flex h-[26px] items-center">
        <span className="text-[14px] font-medium text-muted-foreground">暂未上报</span>
      </div>
      <div className="flex h-1.5 w-full items-center" role="img" aria-label="暂未上报，不代表 0%">
        <div aria-hidden="true" className="tp-quota-track-dashed h-[3px] w-full rounded-full" />
      </div>
      <div className="truncate text-[10.5px] leading-4 text-muted-foreground">
        数据源未返回该窗口
      </div>
    </div>
  );
}

function QuotaWindowTile({
  window,
  provider,
  now,
  historical = false,
  revision,
}: {
  window: QuotaWindow;
  provider?: ProviderQuota;
  now: number;
  historical?: boolean;
  revision?: string;
}) {
  return (
    <div className="tp-quota-window">
      <QuotaWindowCore
        window={window}
        provider={provider}
        now={now}
        labelText={quotaWindowLabel(window.kind, window.label)}
        historical={historical}
        revision={revision}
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
  "omp-history": "omp 额度记录",
  "zcode-log": "ZCode 额度记录",
};

/**
 * Sources that only record what a tool observed while it was in use, by source
 * tag, with the name shown on the card. Such a reading arrives every so often
 * rather than every minute, so it stays "recent" for longer than a probe.
 */
const RECORDED_SOURCES: Record<string, string> = {
  "omp-history": "omp",
  "zcode-log": "ZCode",
};
const RECORDED_STALE_MS = 2 * 60 * 60_000;

type QuotaFreshness = {
  kind: "live" | "cached" | "expired" | "unavailable";
  badge: string;
  dot: string;
  textTone: string;
  detail: string;
  showBanner: boolean;
};

function resolveQuotaFreshness(provider: ProviderQuota, now: number): QuotaFreshness {
  if (!hasQuotaReading(provider)) {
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
    provider.freshness === "cached" ||
    provider.reason === "stale" ||
    Boolean(provider.reason?.startsWith("cached"));
  const resetTimestamps = provider.windows
    .map((w) => (w.resetsAt ? Date.parse(w.resetsAt) : Number.NaN))
    .filter((t) => Number.isFinite(t));
  const hasExpiredWindow = resetTimestamps.some((t) => t <= now);
  const allWindowsExpired =
    provider.freshness === "expired" ||
    (resetTimestamps.length === provider.windows.length &&
      resetTimestamps.length > 0 &&
      resetTimestamps.every((t) => t <= now));
  const fetchedLabel = provider.fetchedAt ? dateLabel(provider.fetchedAt) : "未知时间";

  if (allWindowsExpired) {
    // A plan that grants its balance once does not start again.
    const planExpired = provider.windows.every((w) => isOneTimeWindow(w.kind));
    return {
      kind: "expired",
      badge: planExpired ? "已到期" : "已过期",
      dot: "bg-destructive",
      textTone: "text-destructive",
      detail: planExpired
        ? `采集于 ${fetchedLabel}，套餐已到期，当前为历史快照`
        : `采集于 ${fetchedLabel}，全部额度窗口已过重置时间，当前为历史快照`,
      showBanner: true,
    };
  }
  if (isCachedFallback) {
    const rawError =
      provider.lastError ??
      (provider.reason?.startsWith("cached_") ? provider.reason.slice("cached_".length) : null);
    const cachedCause = rawError ? resolveUnavailableStatus(rawError, { tool: provider.tool }) : null;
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
  const recorded = provider.source ? RECORDED_SOURCES[provider.source] : undefined;
  const isSyncPeer = provider.transportSource === "sync-peer" || provider.source === "sync-peer";
  const staleThresholdMs =
    provider.source === "rollout" ? 60 * 60_000 : recorded ? RECORDED_STALE_MS : 25 * 60_000;
  if (ageMs > staleThresholdMs || isSyncPeer) {
    const mins = Math.round(ageMs / 60_000);
    const ago = mins >= 120 ? `${Math.round(mins / 60)} 小时前` : `${mins} 分钟前`;
    if (isSyncPeer || ageMs > staleThresholdMs) {
      return {
        kind: "cached",
        badge: isSyncPeer ? "同步快照" : "缓存",
        dot: "bg-warning",
        textTone: "text-muted-foreground",
        detail: recorded
          ? `${recorded} 上次记录于 ${fetchedLabel}（${ago}），之后的使用量尚未反映`
          : `上次更新于 ${fetchedLabel}（${ago}），期间未获取到更新的实时响应`,
        showBanner: false,
      };
    }
  }
  return {
    kind: "live",
    badge: recorded ? `${recorded} 记录` : "实时",
    dot: "bg-success",
    textTone: "text-muted-foreground",
    detail: recorded
      ? `${recorded} 于 ${fetchedLabel} 记录，之后的使用量尚未反映`
      : `已于 ${fetchedLabel} 实时校验，当前额度数据有效`,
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

  const trigger = (
    <span
      tabIndex={0}
      className="tp-device-chip num cursor-default outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
    >
      <span>重置卡</span>
      <strong className="font-semibold text-foreground">×{rc.availableCount}</strong>
      {expiring > 0 ? (
        <span className="text-warning">· {expiring} 临期</span>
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
            <strong className="num text-foreground">{rc.availableCount} 张可用</strong>
          </div>
          {rc.expires && rc.expires.length > 0 ? (
            <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
              {rc.expires.map((bucket, idx) => (
                <Fragment key={`${bucket.expiresAt ?? "never"}:${idx}`}>
                  <dt className="num font-medium text-foreground">{bucket.count} 张</dt>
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
  cardControl,
  row2Right,
  onRetry,
  loading,
}: {
  provider: ProviderQuota;
  sharedDevices?: readonly string[];
  now: number;
  variant?: "card" | "compact";
  cardControl?: ReactNode;
  row2Right?: ReactNode;
  onRetry?: () => void;
  loading?: boolean;
}) {
  const historical = isHistoricalProvider(provider);
  const freshness = resolveQuotaFreshness(provider, now);
  const source = provider.source && (QUOTA_SOURCES[provider.source] ?? provider.source);
  const devices = normalizeDeviceLabels(
    sharedDevices?.length ? sharedDevices : [provider.deviceLabel || provider.device || "本机"],
  );
  const deviceSummary = devices.join(" / ");
  const fetchedLabel = provider.fetchedAt ? dateLabel(provider.fetchedAt) : "未知时间";
  const subtitle = historical
    ? `上次采集于 ${fetchedLabel}${deviceSummary ? ` · ${deviceSummary}` : ""}`
    : `${devices.length > 1 ? `同账号 · ${deviceSummary}` : deviceSummary}${source ? ` · ${source}` : ""}`;
  const badgeText = historical
    ? provider.accountState === "switched"
      ? "已切换"
      : "历史缓存"
    : freshness.badge;
  const badgeDot = historical
    ? "tp-dot-muted"
    : freshness.kind === "live"
      ? "tp-dot-success"
      : freshness.kind === "expired"
        ? "tp-dot-danger"
        : freshness.kind === "cached"
          ? "tp-dot-warning"
          : "tp-dot-muted";
  const badgeTone = historical
    ? "text-muted-foreground"
    : freshness.kind === "live"
      ? "text-success"
      : freshness.textTone;
  const detailText = historical
    ? `上次采集于 ${fetchedLabel}。检测到该工具已切换至其他账号，系统保留了此账号的只读快照；切回登录后将自动恢复实时刷新。`
    : freshness.detail;
  const statusTrigger = (
    <span
      tabIndex={0}
      className={`inline-flex cursor-default items-center gap-1.5 whitespace-nowrap rounded text-[11px] font-medium leading-4 outline-none focus-visible:ring-2 focus-visible:ring-primary/40 ${badgeTone}`}
    >
      <span className={`tp-dot ${badgeDot}`} />
      <span>{badgeText}</span>
    </span>
  );
  const statusCard = (
    <HoverCard
      className="relative z-[1] inline-flex shrink-0"
      widthClassName="w-[290px] max-w-[90vw]"
      trigger={statusTrigger}
      content={
        <div className="num space-y-1.5 text-[11px]">
          <p className="leading-relaxed text-foreground">{detailText}</p>
          <dl className="num grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 border-t border-border/50 pt-1.5">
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
            {!historical && provider.source === "rollout" && !provider.resetCredits ? (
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
    const showRetryIcon = !historical && freshness.showBanner && onRetry;
    return (
      <div className="num flex min-w-0 flex-1 items-center gap-2.5">
        <span className="tp-quota-icon-tile" aria-hidden="true">
          <ProviderMark tool={provider.tool} size={20} />
        </span>
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex min-h-[18px] items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <h3 className="truncate text-[13px] font-semibold leading-[18px] tracking-[-0.01em] text-foreground">
                {provider.label}
              </h3>
              <PlanTierBadge tool={provider.tool} planType={provider.planType} responsiveCompact />
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {statusCard}
              {showRetryIcon ? (
                <button
                  type="button"
                  aria-label={`重试刷新 ${provider.label}`}
                  title="重试刷新额度"
                  disabled={loading}
                  onClick={(event) => {
                    event.stopPropagation();
                    onRetry();
                  }}
                  className="relative z-[1] inline-flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-foreground/[0.08] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:opacity-45"
                >
                  <IconRefresh size={12} className={loading ? "icon-spin" : ""} />
                </button>
              ) : null}
              {cardControl}
            </div>
          </div>
          <div className="flex min-h-[16px] flex-wrap items-center justify-between gap-x-2 gap-y-1">
            <div className="flex min-w-0 max-w-full items-center gap-1.5">
              <DeviceChipList
                devices={devices}
                sourceLabel={source}
                fetchedLabel={fetchedLabel}
                historical={historical}
                className="max-w-full"
              />
            </div>
            {row2Right ? (
              <div className="relative z-[1] flex shrink-0 items-center gap-1.5">{row2Right}</div>
            ) : null}
          </div>
        </div>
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
  if (isHistoricalProvider(provider)) return null;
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

export function QuotaPage({ readOnly }: QuotaProps) {
  const quota = useQuotaSnapshot("all");
  const now = useClock();
  const settings = useQuotaRequest(fetchSettings, "加载额度设置失败。");
  const [savedApp, setSavedApp] = useState<AppSettingsRedacted | null>(null);
  const [quotaTab, setQuotaTab] = useState<"monitor" | "config">("monitor");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detailDismissed, setDetailDismissed] = useState(false);
  const [selectedWindowKind, setSelectedWindowKind] = useState<string | null>(null);
  const [expandedSecondaryCards, setExpandedSecondaryCards] = useState<Record<string, boolean>>({});
  const [showHistoricalSection, setShowHistoricalSection] = useState(false);
  const [showDuplicateAccounts, setShowDuplicateAccounts] = useState(false);
  const [showUnavailable, setShowUnavailable] = useState(false);
  const [showAllUnconfigured, setShowAllUnconfigured] = useState(false);
  const [showResetsSchedule, setShowResetsSchedule] = useState(false);
  const [confirmRemoveHistorical, setConfirmRemoveHistorical] = useState<ProviderQuota | null>(null);
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const app = savedApp ?? settings.data?.app;
  const locked = readOnly || settings.data?.readOnly === true || pending;
  const data = quota.data;

  const devices: QuotaDevice[] = useMemo(() => data?.devices ?? [], [data?.devices]);

  const hiddenHistoricalCards = useMemo(
    () => app?.hiddenHistoricalQuotaCards ?? data?.hiddenHistoricalQuotaCards ?? [],
    [app?.hiddenHistoricalQuotaCards, data?.hiddenHistoricalQuotaCards],
  );
  // Account-level hiding uses the same list the usage page honours, so both agree.
  const hiddenCards = useMemo(
    () => app?.hiddenQuotaCards ?? data?.hiddenQuotaCards ?? [],
    [app?.hiddenQuotaCards, data?.hiddenQuotaCards],
  );

  const { primaryConfigured, duplicateConfigured, unconfiguredProviders } = useMemo(() => {
    const list = (data?.providers ?? []).filter((p) => !isQuotaCardHidden(hiddenCards, p));
    const configured: ProviderQuota[] = [];
    const unconfigured: ProviderQuota[] = [];
    for (const p of list) {
      if (hasQuotaReading(p)) {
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
        const ta = a.fetchedAt ? Date.parse(a.fetchedAt) : 0;
        const tb = b.fetchedAt ? Date.parse(b.fetchedAt) : 0;
        if (ta !== tb) return tb - ta;
        const aLocal = a.device === "local" ? 1 : 0;
        const bLocal = b.device === "local" ? 1 : 0;
        return bLocal - aLocal;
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
  }, [data?.providers, hiddenCards, now]);

  const { visibleHistorical, hiddenHistorical } = useMemo(() => {
    const activeIdentities = new Set(
      primaryConfigured.map(({ provider }) => historicalCardKey(provider)),
    );
    const hiddenSet = new Set(hiddenHistoricalCards);
    const visible: { provider: ProviderQuota; sharedDevices: string[] }[] = [];
    const hidden: ProviderQuota[] = [];
    for (const item of data?.historicalProviders ?? []) {
      const key = historicalCardKey(item);
      if (activeIdentities.has(key)) continue;
      if (hiddenSet.has(key)) {
        hidden.push(item);
      } else {
        visible.push({ provider: item, sharedDevices: [] });
      }
    }
    return { visibleHistorical: visible, hiddenHistorical: hidden };
  }, [data?.historicalProviders, primaryConfigured, hiddenHistoricalCards]);

  const displayEntries = useMemo(
    () => [...primaryConfigured, ...visibleHistorical],
    [primaryConfigured, visibleHistorical],
  );

  // Resolve currently selected account strictly from explicit user click (default: none selected).
  const activeProvider = useMemo(() => {
    if (!selectedId) return undefined;
    const all = [...(data?.providers ?? []), ...(data?.historicalProviders ?? [])];
    return all.find((p) => providerCardId(p) === selectedId);
  }, [data?.providers, data?.historicalProviders, selectedId]);

  const activeCardId = activeProvider ? providerCardId(activeProvider) : null;
  const activeDetailWindowKind = useMemo(() => {
    if (selectedWindowKind) return selectedWindowKind;
    if (!activeProvider) return null;
    return quotaDetailWindows(activeProvider)[0]?.value ?? null;
  }, [selectedWindowKind, activeProvider]);

  // Timeline strictly tracks active accounts — switched historical accounts never enter resets ahead.
  const resetsAheadItems = useMemo(
    () => collectResetsAhead(primaryConfigured, now),
    [primaryConfigured, now],
  );

  const pulseSummary = useMemo(() => {
    let validWindows = 0;
    const alerts: { key: string; label: string; remaining: number; level: "bad" | "warn" }[] = [];
    for (const { provider } of primaryConfigured) {
      for (const w of provider.windows) {
        const freshness = resolveWindowFreshness(w, provider, now);
        if (!freshness.expired) validWindows += 1;
        const used = clampQuotaPercent(w.usedPercent);
        const remaining = Math.max(0, 100 - used);
        const level = resolveQuotaLevel(used, freshness.expired);
        if (!freshness.expired && (level === "bad" || level === "warn")) {
          alerts.push({
            key: `${providerCardId(provider)}:${w.kind}`,
            label:
              provider.tool === "antigravity"
                ? quotaWindowLabel(w.kind, w.label)
                : `${provider.label} ${quotaWindowLabel(w.kind, w.label)}`,
            remaining,
            level,
          });
        }
      }
    }
    alerts.sort((a, b) => a.remaining - b.remaining);
    return {
      activeAccounts: primaryConfigured.length,
      validWindows,
      nearestReset: resetsAheadItems[0] ?? null,
      alerts: alerts.slice(0, 3),
    };
  }, [primaryConfigured, resetsAheadItems, now]);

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

  function handleHideHistorical(provider: ProviderQuota) {
    const key = historicalCardKey(provider);
    const next = Array.from(new Set([...hiddenHistoricalCards, key]));
    const cardId = providerCardId(provider);
    if (selectedId === cardId) {
      setSelectedId(null);
      setSelectedWindowKind(null);
    }
    void save({ hiddenHistoricalQuotaCards: next }, false);
  }

  function handleRestoreHiddenHistorical() {
    void save({ hiddenHistoricalQuotaCards: [] }, false);
  }

  function handleConfirmRemoveHistorical() {
    const target = confirmRemoveHistorical;
    if (!target) return;
    setConfirmRemoveHistorical(null);
    const cardId = providerCardId(target);
    void mutate(
      async () => {
        await removeHistoricalQuotaAccount(target.provider, target.accountKey);
        if (selectedId === cardId) {
          setSelectedId(null);
          setSelectedWindowKind(null);
        }
        quota.refresh(false);
      },
      "已移除历史账号快照（未影响历史采样与会话记录）。",
      "移除历史账号快照失败。",
    );
  }

  const handleSelectTimelineWindow = useCallback((cardId: string, windowKind: string) => {
    setDetailDismissed(false);
    setSelectedId(cardId);
    setSelectedWindowKind(windowKind);
    window.requestAnimationFrame(() => {
      document.getElementById("quota-account-details")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    });
  }, []);

  const toggleSecondaryWindows = useCallback((cardId: string) => {
    setExpandedSecondaryCards((prev) => ({ ...prev, [cardId]: !prev[cardId] }));
  }, []);

  const renderAccountRow = (
    {
      provider,
      sharedDevices,
    }: {
      provider: ProviderQuota;
      sharedDevices: string[];
    },
  ) => {
    const cardId = providerCardId(provider);
    const historical = isHistoricalProvider(provider);
    const active = activeCardId === cardId;
    const { primary: primaryWindows, secondary: secondaryWindows } = partitionProviderWindows(
      provider.windows,
    );
    const secondaryExpanded = Boolean(expandedSecondaryCards[cardId]);
    const visibleWindows = secondaryExpanded ? [...primaryWindows, ...secondaryWindows] : primaryWindows;
    const balances = provider.balances ?? [];
    const hasTrend = visibleWindows.length > 0;
    const freshness = resolveQuotaFreshness(provider, now);
    const showMultipleDevices = devices.length > 1 || sharedDevices.length > 1;
    const windowLayout = groupProviderWindows(provider.tool, visibleWindows);
    const source = provider.source && (QUOTA_SOURCES[provider.source] ?? provider.source);
    const devList = normalizeDeviceLabels(
      sharedDevices.length ? sharedDevices : [provider.deviceLabel || provider.device || "本机"],
    );
    const deviceSummary = devList.join(" / ");
    const fetchedLabel = provider.fetchedAt ? dateLabel(provider.fetchedAt) : "未知时间";
    const statusDot = historical
      ? "tp-dot-muted"
      : freshness.kind === "live"
        ? "tp-dot-success"
        : freshness.kind === "expired"
          ? "tp-dot-danger"
          : freshness.kind === "cached"
            ? "tp-dot-warning"
            : "tp-dot-muted";
    const statusText = historical
      ? provider.accountState === "switched"
        ? "已切换"
        : "历史"
      : freshness.badge;
    const statusTone = historical
      ? "text-muted-foreground"
      : freshness.kind === "live"
        ? "text-success"
        : freshness.textTone;

    const detailActionLabel = active
      ? `收起 ${provider.label} 变化趋势`
      : historical
        ? `查看 ${provider.label} 历史快照与趋势`
        : `展开 ${provider.label} 变化趋势`;

    const metricCols: 1 | 2 | 4 =
      windowLayout.mode === "grouped"
        ? 4
        : windowLayout.windows.length >= 2
          ? 2
          : 1;

    return (
      <div key={cardId}>
        <div
          data-selected={active ? "true" : undefined}
          data-interactive={hasTrend ? "true" : undefined}
          className="tp-account-row group/qrow"
        >
          {hasTrend ? (
            <button
              type="button"
              aria-label={detailActionLabel}
              aria-expanded={active}
              aria-controls={active ? "quota-account-details" : undefined}
              data-quota-detail-trigger={cardId}
              onClick={() => {
                setSelectedWindowKind(null);
                if (active) {
                  setSelectedId(null);
                  setDetailDismissed(true);
                } else {
                  setDetailDismissed(false);
                  setSelectedId(cardId);
                }
              }}
              className="tp-quota-card-trigger absolute inset-0 cursor-pointer focus-visible:outline-none"
            />
          ) : null}

          {/* Col 1: Account identity (frameless mark + title + muted tier + secondary actions) */}
          <div className="pointer-events-none relative flex min-w-0 items-start gap-2.5">
            <ProviderMark tool={provider.tool} size={18} className="mt-0.5 shrink-0" />
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                <h3 className="truncate text-[13px] font-semibold leading-[18px] tracking-[-0.01em] text-foreground">
                  {provider.label}
                </h3>
                <PlanTierBadge tool={provider.tool} planType={provider.planType} compact />
              </div>
              <div className="pointer-events-auto relative z-[1] flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-muted-foreground">
                {showMultipleDevices ? (
                  <DeviceChipList devices={devList} />
                ) : null}
                {!historical ? <ResetCreditsChip provider={provider} /> : null}
                {!historical && provider.creditsBalance != null && provider.creditsBalance > 0 ? (
                  <span className="num text-[10.5px] text-foreground/80">
                    积分 {provider.creditsBalance.toLocaleString("zh-CN")}
                  </span>
                ) : null}
                {secondaryWindows.length > 0 ? (
                  <button
                    type="button"
                    aria-expanded={secondaryExpanded}
                    onClick={() => toggleSecondaryWindows(cardId)}
                    className="num inline-flex items-center gap-0.5 rounded px-1 text-[10.5px] text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                  >
                    {secondaryExpanded ? <IconChevronDown size={10} /> : <IconChevronRight size={10} />}
                    <span>{secondaryExpanded ? "收起" : `+${secondaryWindows.length} 窗`}</span>
                  </button>
                ) : null}
                {historical ? (
                  <>
                    <button
                      type="button"
                      disabled={locked}
                      onClick={() => handleHideHistorical(provider)}
                      className="rounded px-1 text-[10.5px] text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:opacity-45"
                    >
                      隐藏
                    </button>
                    <button
                      type="button"
                      disabled={locked}
                      onClick={() => setConfirmRemoveHistorical(provider)}
                      className="rounded px-1 text-[10.5px] text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:opacity-45"
                    >
                      移除
                    </button>
                  </>
                ) : null}
              </div>
            </div>
          </div>

          {/* Col 2: Adaptive heterogeneous metrics (single wide bar / twin / quad dual-family / balance) */}
          <div className="pointer-events-none relative min-w-0 tp-account-metrics-wrap">
            {!hasTrend && balances.length > 0 ? (
              <div className="flex flex-wrap items-baseline gap-x-6 gap-y-2">
                {balances.map((balance, idx) => {
                  const currency = balance.currency.trim().toUpperCase() || "CNY";
                  const total = Number.isFinite(balance.total) ? balance.total : 0;
                  const empty = total <= 0;
                  const parts: string[] = [];
                  if (balance.toppedUp != null) parts.push(`充值 ${fmtBalance(currency, balance.toppedUp)}`);
                  if (balance.granted != null) parts.push(`赠送 ${fmtBalance(currency, balance.granted)}`);
                  return (
                    <div key={`${balance.currency}:${idx}`} className="num flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
                      <span className="text-[11px] font-medium text-muted-foreground">
                        {balances.length === 1 ? "可用余额" : `${currency} 余额`}
                      </span>
                      <strong className={`t-display ${empty ? "text-destructive" : "text-foreground"}`}>
                        {fmtBalance(currency, total)}
                      </strong>
                      {parts.length > 0 ? (
                        <span className="text-[11px] text-muted-foreground">{parts.join(" · ")}</span>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            ) : hasTrend && windowLayout.mode === "grouped" ? (
              <div className="tp-account-metrics" data-cols="4">
                {windowLayout.groups.map((grp, gIdx) => (
                  <Fragment key={grp.key}>
                    <div
                      className={`min-w-0 space-y-1 ${gIdx > 0 ? "tp-account-family-divider" : ""}`}
                    >
                      <div className="flex items-center gap-1 text-[10.5px] font-medium text-muted-foreground">
                        <ProviderMark
                          tool={grp.key === "gemini" ? "gemini" : "claude-code"}
                          label={grp.label}
                          size={11}
                        />
                        <span>{grp.label} · 5 小时</span>
                      </div>
                      {grp.slot5h ? (
                        <QuotaWindowCore
                          window={grp.slot5h}
                          provider={provider}
                          now={now}
                          labelText="5 小时"
                          fullLabelText={`${grp.label} · 5 小时`}
                          labelClassName="sr-only"
                          historical={historical}
                          compactValue
                          revision={data?.fetchedAt}
                        />
                      ) : (
                        <MissingQuotaSlot
                          labelText="5 小时"
                          fullLabelText={`${grp.label} · 5 小时`}
                        />
                      )}
                    </div>
                    <div className="tp-account-metric-cell min-w-0 space-y-1">
                      <div className="flex items-center gap-1 text-[10.5px] font-medium text-muted-foreground">
                        <span>{grp.label} · 每周</span>
                      </div>
                      {grp.slotWeekly ? (
                        <QuotaWindowCore
                          window={grp.slotWeekly}
                          provider={provider}
                          now={now}
                          labelText="每周"
                          fullLabelText={`${grp.label} · 每周`}
                          labelClassName="sr-only"
                          historical={historical}
                          compactValue
                          revision={data?.fetchedAt}
                        />
                      ) : (
                        <MissingQuotaSlot
                          labelText="每周"
                          fullLabelText={`${grp.label} · 每周`}
                        />
                      )}
                    </div>
                  </Fragment>
                ))}
              </div>
            ) : hasTrend && windowLayout.mode !== "grouped" ? (
              <div className="tp-account-metrics" data-cols={String(metricCols)}>
                {windowLayout.windows.map((window, idx) => (
                  <div
                    key={`${window.kind}:${window.label ?? ""}:${idx}`}
                    className={idx > 0 ? "tp-account-metric-cell min-w-0" : "min-w-0"}
                  >
                    <QuotaWindowCore
                      window={window}
                      provider={provider}
                      now={now}
                      labelText={quotaWindowLabel(window.kind, window.label)}
                      historical={historical}
                      revision={data?.fetchedAt}
                    />
                  </div>
                ))}
              </div>
            ) : null}
            {hasTrend && balances.length > 0 ? (
              <div className="mt-2.5 flex flex-wrap items-baseline gap-x-4 gap-y-1 border-t border-border/40 pt-2 text-[11px] text-muted-foreground num">
                {balances.map((balance, idx) => (
                  <span key={`${balance.currency}:${idx}`}>
                    余额 <strong className="font-semibold text-foreground">{fmtBalance(balance.currency, balance.total)}</strong>
                  </span>
                ))}
              </div>
            ) : null}
          </div>

          {/* Col 3: Status + optional retry + chevron */}
          <div className="tp-account-status pointer-events-auto relative z-[1]">
            <HoverCard
              className="inline-flex shrink-0 justify-end"
              widthClassName="w-[280px] max-w-[90vw]"
              trigger={
                <span
                  tabIndex={0}
                  className={`inline-flex cursor-default items-center gap-1.5 whitespace-nowrap rounded text-[11px] font-medium outline-none focus-visible:ring-2 focus-visible:ring-primary/40 ${statusTone}`}
                >
                  <span className={`tp-dot ${statusDot}`} />
                  <span>{statusText}</span>
                </span>
              }
              content={
                <div className="num space-y-1.5 text-[11px]">
                  <p className="leading-relaxed text-foreground">
                    {historical
                      ? `上次采集于 ${fetchedLabel}，检测到已切换账号，保留只读快照。`
                      : freshness.detail}
                  </p>
                  <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 border-t border-border/50 pt-1.5">
                    <dt className="text-muted-foreground">设备</dt>
                    <dd className="text-right text-foreground">{deviceSummary}</dd>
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
                        <dd className="text-right text-foreground">{fetchedLabel}</dd>
                      </>
                    ) : null}
                  </dl>
                </div>
              }
            />
            {!historical && freshness.showBanner ? (
              <button
                type="button"
                aria-label={`重试刷新 ${provider.label}`}
                title="重试刷新额度"
                disabled={quota.loading}
                onClick={() => quota.refresh()}
                className="inline-flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:opacity-45"
              >
                <IconRefresh size={12} className={quota.loading ? "icon-spin" : ""} />
              </button>
            ) : (
              <span className="h-6 w-6" aria-hidden="true" />
            )}
            {hasTrend ? (
              <span
                aria-hidden="true"
                className={`pointer-events-none inline-flex h-5 w-5 items-center justify-center text-muted-foreground/70 transition-transform motion-reduce:transition-none ${
                  active ? "rotate-90 text-primary" : "group-hover/qrow:text-foreground"
                }`}
              >
                <IconChevronRight size={14} />
              </span>
            ) : (
              <span className="h-5 w-5" aria-hidden="true" />
            )}
          </div>
        </div>

        {/* In-place embedded trend panel (hairline-separated, ZERO nested .tp-well) */}
        {active && data ? (
          <QuotaDetails
            key={cardId}
            data={data}
            provider={provider}
            initialWindowKind={selectedWindowKind}
            onWindowChange={setSelectedWindowKind}
            embedded
            onClose={() => {
              setSelectedId(null);
              setDetailDismissed(true);
              setSelectedWindowKind(null);
              window.requestAnimationFrame(() => {
                document
                  .querySelector<HTMLButtonElement>(
                    `[data-quota-detail-trigger="${CSS.escape(cardId)}"]`,
                  )
                  ?.focus();
              });
            }}
          />
        ) : null}
      </div>
    );
  };

  const deviceScopeText = useMemo(() => {
    const labels = normalizeDeviceLabels(
      devices.map((d) => d.label || (d.id === "local" ? "本机" : d.id)),
    );
    if (labels.length <= 1) return "本机实时观测";
    return `${labels.slice(0, 3).join("与")}${labels.length > 3 ? `等 ${labels.length} 台设备` : ""}自动去重`;
  }, [devices]);

  return (
    <div className="space-y-4 pb-6">
      <header className="tp-page-head">
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-2.5 gap-y-1">
          <h1 className="tp-page-h1">官方额度</h1>
          <span className="num text-xs text-muted-foreground">
            {deviceScopeText}
            {data?.fetchedAt ? ` · 更新于 ${dateLabel(data.fetchedAt)}` : ""}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <SegmentedTabs<"monitor" | "config">
            ariaLabel="官方额度视图切换"
            value={quotaTab}
            onChange={setQuotaTab}
            options={[
              { value: "monitor", label: "实时监控" },
              { value: "config", label: "采集与密钥" },
            ]}
          />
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

      {quotaTab === "config" ? (
        <section
          id="quota-config"
          className={`${PANEL} max-w-[1060px] scroll-mt-16 space-y-4`}
          aria-label="采集与密钥配置"
          aria-busy={settings.loading}
        >
          {settings.error && <LoadError message={settings.error} retry={settings.retry} />}
          {settings.loading && !app && (
            <div className="space-y-3" role="status" aria-busy="true">
              <div className="skeleton h-5 w-44" />
              <div className="skeleton h-14 w-full" />
              <div className="skeleton h-14 w-full" />
            </div>
          )}
          {!settings.loading && !settings.error && !app && (
            <header>
              <h2 tabIndex={-1} className="text-sm font-semibold focus-visible:ring-2 focus-visible:ring-primary/40">
                采集与密钥配置
              </h2>
              <p className="t-caption mt-1">当前服务未提供额度配置。</p>
            </header>
          )}
          {app && (
            <QuotaConfiguration
              app={app}
              remoteDevices={(data?.devices ?? []).filter((d) => d.id !== "local" && d.source === "remote-node")}
              quotaTools={data?.quotaTools ?? []}
              ompAccounts={data?.ompAccounts ?? []}
              disabled={locked}
              save={save}
              onRemoteUpdated={() => quota.refresh()}
            />
          )}
        </section>
      ) : (
        <>
          {/* Loading Skeleton State */}
          {quota.initialLoading && !data ? (
            <div className="tp-well divide-y divide-border/50" role="status" aria-busy="true" aria-label="正在加载官方额度">
              <div className="skeleton m-4 h-14 rounded-lg" />
              <div className="skeleton m-4 h-14 rounded-lg" />
              <div className="skeleton m-4 h-14 rounded-lg" />
            </div>
          ) : null}

          {/* Empty State */}
          {data && displayEntries.length === 0 && unconfiguredProviders.length === 0 ? (
            <section className="tp-well flex flex-col items-center justify-center gap-2.5 px-6 py-14 text-center">
              <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-foreground/[0.05] text-muted-foreground">
                <IconMonitor size={20} />
              </div>
              <h2 className="text-sm font-semibold text-foreground">暂无可显示的官方额度账号</h2>
              <p className="max-w-md text-xs leading-relaxed text-muted-foreground">
                登录 Codex / Antigravity / Kimi Code 等本地编程工具，或在「采集与密钥」中配置官方额度策略后即可实时观测。
              </p>
              <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
                <Button variant="primary" size="lg" onClick={() => setQuotaTab("config")}>
                  前往采集与密钥
                </Button>
                <Button variant="surface" size="lg" disabled={quota.loading} onClick={() => quota.refresh()}>
                  <IconRefresh size={13} className={quota.loading ? "icon-spin" : ""} />
                  <span>重新检测</span>
                </Button>
              </div>
            </section>
          ) : null}

          {/* Ambient L0 Status Line (concise, zero decorative explanation text) */}
          {data && primaryConfigured.length > 0 ? (
            <div className="num flex flex-wrap items-center gap-x-4 gap-y-1 px-0.5 text-xs text-muted-foreground">
              <span className="inline-flex items-center gap-1.5">
                <span className="tp-dot tp-dot-success" />
                <strong className="font-semibold text-foreground">{pulseSummary.activeAccounts}</strong> 个活跃账号
                {pulseSummary.validWindows > 0 ? (
                  <>
                    <span>·</span>
                    <strong className="font-semibold text-foreground">{pulseSummary.validWindows}</strong> 个有效窗口
                  </>
                ) : null}
              </span>
              {pulseSummary.nearestReset ? (
                <span className="inline-flex items-center gap-1.5">
                  <IconClock size={12} className="shrink-0 opacity-75" />
                  <span>最近重置</span>
                  <strong className="font-semibold text-foreground">
                    {formatCompactCountdown(pulseSummary.nearestReset.resetAtMs, now)}后
                  </strong>
                  <span>
                    （{pulseSummary.nearestReset.toolLabel} {pulseSummary.nearestReset.windowLabel}）
                  </span>
                </span>
              ) : null}
              {pulseSummary.alerts.length > 0 ? (
                <span className="inline-flex flex-wrap items-center gap-1.5">
                  <span
                    className={`tp-dot ${
                      pulseSummary.alerts[0]!.level === "bad" ? "tp-dot-danger" : "tp-dot-warning"
                    }`}
                  />
                  {pulseSummary.alerts.map((al, idx) => (
                    <Fragment key={al.key}>
                      {idx > 0 ? <span className="opacity-45">·</span> : null}
                      <strong
                        className={`font-semibold ${
                          al.level === "bad" ? "text-destructive" : "text-warning"
                        }`}
                      >
                        {al.label} {quotaPercent(al.remaining)}
                      </strong>
                    </Fragment>
                  ))}
                </span>
              ) : null}
            </div>
          ) : null}

          {/* Single L1 Account Quota Matrix (no orphan holes, no right-rail canyon, no nested wells) */}
          {data && (displayEntries.length > 0 || unconfiguredProviders.length > 0) ? (
            <section className="tp-well tp-account-matrix overflow-hidden" aria-label="账户额度矩阵">
              {primaryConfigured.length > 0 ? (
                <div className="divide-y divide-border/50">
                  {primaryConfigured.map((entry) => renderAccountRow(entry))}
                </div>
              ) : null}

              {/* Historical switched accounts disclosure footer */}
              {visibleHistorical.length > 0 ? (
                <div className={primaryConfigured.length > 0 ? "border-t border-border/50" : ""}>
                  <button
                    type="button"
                    aria-expanded={showHistoricalSection}
                    onClick={() => setShowHistoricalSection((prev) => !prev)}
                    className="flex w-full items-center justify-between gap-2 px-[18px] py-2.5 text-left text-xs text-muted-foreground transition-colors hover:bg-foreground/[0.025] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/40"
                  >
                    <span className="flex items-center gap-1.5">
                      {showHistoricalSection ? (
                        <IconChevronDown size={13} className="shrink-0" />
                      ) : (
                        <IconChevronRight size={13} className="shrink-0" />
                      )}
                      <span className="num">
                        历史切换账号 <strong className="font-semibold text-foreground">{visibleHistorical.length}</strong> 项（只读快照）
                      </span>
                    </span>
                    <span className="shrink-0 text-[11px] font-medium text-primary">
                      {showHistoricalSection ? "收起" : "展开"}
                    </span>
                  </button>
                  {showHistoricalSection ? (
                    <div className="divide-y divide-border/45 border-t border-border/45">
                      {visibleHistorical.map((entry) => renderAccountRow(entry))}
                    </div>
                  ) : null}
                </div>
              ) : null}

              {hiddenHistorical.length > 0 ? (
                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/50 px-[18px] py-2 text-xs text-muted-foreground">
                  <span className="num">已隐藏 {hiddenHistorical.length} 个历史切换账号快照</span>
                  <button
                    type="button"
                    disabled={locked}
                    onClick={handleRestoreHiddenHistorical}
                    className="shrink-0 rounded text-[11px] font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:opacity-45"
                  >
                    恢复显示
                  </button>
                </div>
              ) : null}

              {duplicateConfigured.length > 0 ? (
                <div className="border-t border-border/50">
                  <button
                    type="button"
                    aria-expanded={showDuplicateAccounts}
                    onClick={() => setShowDuplicateAccounts((prev) => !prev)}
                    className="flex w-full items-center justify-between gap-2 px-[18px] py-2.5 text-left text-xs text-muted-foreground transition-colors hover:bg-foreground/[0.025] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/40"
                  >
                    <span className="flex items-center gap-1.5">
                      {showDuplicateAccounts ? (
                        <IconChevronDown size={13} className="shrink-0" />
                      ) : (
                        <IconChevronRight size={13} className="shrink-0" />
                      )}
                      <span className="num">
                        已折叠同账号设备 <strong className="font-semibold text-foreground">{duplicateConfigured.length}</strong> 项
                      </span>
                    </span>
                    <span className="shrink-0 text-[11px] font-medium text-primary">
                      {showDuplicateAccounts ? "收起" : "展开"}
                    </span>
                  </button>
                  {showDuplicateAccounts ? (
                    <div className="divide-y divide-border/45 border-t border-border/45 px-4 py-1">
                      {duplicateConfigured.map((provider) => {
                        const cardId = providerCardId(provider);
                        const active = activeCardId === cardId;
                        return (
                          <div
                            key={cardId}
                            className={`relative -mx-2 flex min-w-0 flex-col gap-2 rounded-lg px-3.5 py-2.5 transition-colors ${
                              active ? "bg-primary/5" : "hover:bg-foreground/[0.03]"
                            }`}
                          >
                            <button
                              type="button"
                              aria-expanded={active}
                              aria-label={`查看 ${provider.label} 详情`}
                              onClick={() => {
                                setDetailDismissed(false);
                                setSelectedWindowKind(null);
                                setSelectedId((prev) => (prev === cardId ? null : cardId));
                              }}
                              className="after:absolute after:inset-0 rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                            />
                            <div className="pointer-events-none relative flex items-start justify-between gap-2">
                              <ProviderHeading provider={provider} now={now} />
                            </div>
                            <div className="relative z-[1]">
                              <ProviderStatus
                                provider={provider}
                                now={now}
                                loading={quota.loading}
                                onRetry={() => quota.refresh()}
                              />
                            </div>
                            <div className="pointer-events-none relative space-y-1.5">
                              {provider.windows.map((window, idx) => (
                                <WindowBar
                                  key={`${window.kind}:${window.label ?? ""}:${idx}`}
                                  window={window}
                                  provider={provider}
                                  now={now}
                                />
                              ))}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  ) : null}
                </div>
              ) : null}

              {/* Unavailable sources as matrix footer disclosure */}
              {unconfiguredProviders.length > 0 && (() => {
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
                const previewTools = Array.from(
                  new Map(ranked.map((r) => [r.provider.tool, r.provider.label])).entries(),
                ).slice(0, 5);

                return (
                  <div className={primaryConfigured.length > 0 || visibleHistorical.length > 0 ? "border-t border-border/50" : ""}>
                    <div className="flex flex-wrap items-center justify-between gap-2 px-[18px] py-2.5">
                      <button
                        type="button"
                        aria-expanded={showUnavailable}
                        onClick={() => setShowUnavailable((prev) => !prev)}
                        className="flex min-w-0 flex-1 items-center gap-2 rounded py-0.5 text-left text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                      >
                        {showUnavailable ? (
                          <IconChevronDown size={13} className="shrink-0" />
                        ) : (
                          <IconChevronRight size={13} className="shrink-0" />
                        )}
                        <span className="num">
                          未就绪来源 <strong className="font-semibold text-foreground">{ranked.length}</strong> 项
                        </span>
                        {!showUnavailable && previewTools.length > 0 ? (
                          <span className="ml-1 inline-flex items-center gap-1" aria-hidden="true">
                            {previewTools.map(([tool, label]) => (
                              <ProviderMark key={tool} tool={tool} label={label} size={13} />
                            ))}
                          </span>
                        ) : null}
                      </button>
                      <div className="flex items-center gap-2">
                        {showUnavailable && unconfiguredRows.length > 3 && showAllUnconfigured ? (
                          <button
                            type="button"
                            onClick={() => setShowAllUnconfigured(false)}
                            className="rounded text-[11px] font-medium text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                          >
                            收起未配置项
                          </button>
                        ) : null}
                        <span className="text-[11px] text-primary">
                          {showUnavailable ? "收起" : "展开"}
                        </span>
                      </div>
                    </div>

                    {showUnavailable ? (
                      <>
                        <div className="divide-y divide-border/45 border-t border-border/45 px-[18px]">
                          {visibleRows.map(({ provider, status, rank }) => {
                            const cardId = providerCardId(provider);
                            const active = activeCardId === cardId;
                            const canInspect =
                              provider.windows.length > 0 || (provider.balances?.length ?? 0) > 0;
                            const reasonHint = provider.reason ? quotaMessage(provider.reason) : status.hint;
                            const badgeTone =
                              rank === 0
                                ? "text-destructive"
                                : rank === 1 || status.tone === "warning"
                                  ? "text-warning"
                                  : "text-muted-foreground";
                            const toolMeta = data?.quotaTools?.find((t) => t.provider === provider.provider);
                            const hasConfigSection =
                              toolMeta?.capabilities?.configurable ??
                              (provider.provider === "openai" ||
                                provider.provider === "kimi" ||
                                provider.provider === "antigravity");
                            const showConfigure = rank >= 3 && hasConfigSection;

                            return (
                              <div
                                key={cardId}
                                className={`relative -mx-2 grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 rounded-lg px-2 py-2.5 transition-colors ${
                                  active && canInspect ? "bg-primary/5" : "hover:bg-foreground/[0.028]"
                                }`}
                              >
                                {canInspect ? (
                                  <button
                                    type="button"
                                    aria-expanded={active}
                                    aria-label={`查看 ${provider.label} 详情`}
                                    onClick={() => {
                                      setDetailDismissed(false);
                                      setSelectedId((prev) => (prev === cardId ? null : cardId));
                                    }}
                                    className="tp-quota-card-trigger absolute inset-0 rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                                  />
                                ) : null}
                                <div className={`${canInspect ? "pointer-events-none " : ""}relative min-w-0`}>
                                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                                    <ProviderMark tool={provider.tool} size={15} />
                                    <span className="truncate text-[12.5px] font-medium text-foreground">
                                      {provider.label}
                                    </span>
                                    {devices.length > 1 ? <DeviceBadge provider={provider} /> : null}
                                    <span className={`text-[11px] font-medium ${badgeTone}`}>
                                      {status.label}
                                    </span>
                                  </div>
                                  <p className="t-caption mt-0.5 truncate pl-[23px]" title={reasonHint}>
                                    {reasonHint}
                                  </p>
                                </div>
                                <div className="relative z-[1]">
                                  {showConfigure ? (
                                    <Button size="sm" variant="surface" onClick={() => setQuotaTab("config")}>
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
                          <div className="border-t border-border/45 px-[18px] py-2">
                            <button
                              type="button"
                              onClick={() => setShowAllUnconfigured(true)}
                              className="num rounded text-[11px] font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                            >
                              展开其余 {hiddenUnconfiguredCount} 个未配置来源
                            </button>
                          </div>
                        ) : null}
                      </>
                    ) : null}
                  </div>
                );
              })()}
            </section>
          ) : null}

          {/* Full-width collapsible Reset Schedule directly below the matrix (no vertical canyon) */}
          {data && resetsAheadItems.length > 0 ? (
            <section className="tp-well overflow-hidden" aria-label="未来 7 天重置日程">
              <button
                type="button"
                aria-expanded={showResetsSchedule}
                onClick={() => setShowResetsSchedule((prev) => !prev)}
                className="flex w-full items-center justify-between gap-2 px-[18px] py-2.5 text-left text-xs text-muted-foreground transition-colors hover:bg-foreground/[0.025] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/40"
              >
                <span className="flex min-w-0 flex-wrap items-center gap-2">
                  {showResetsSchedule ? (
                    <IconChevronDown size={13} className="shrink-0" />
                  ) : (
                    <IconChevronRight size={13} className="shrink-0" />
                  )}
                  <span className="font-medium text-foreground">即将重置</span>
                  <span className="num">未来 7 天 · {resetsAheadItems.length} 项</span>
                  {!showResetsSchedule && resetsAheadItems[0] ? (
                    <span className="num truncate opacity-80">
                      · 最近：{formatCompactCountdown(resetsAheadItems[0].resetAtMs, now)}后（
                      {resetsAheadItems[0].toolLabel} {resetsAheadItems[0].windowLabel}）
                    </span>
                  ) : null}
                </span>
                <span className="shrink-0 text-[11px] font-medium text-primary">
                  {showResetsSchedule ? "收起" : "展开"}
                </span>
              </button>
              {showResetsSchedule ? (
                <div className="divide-y divide-border/45 border-t border-border/50 px-[18px]">
                  {resetsAheadItems.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => handleSelectTimelineWindow(item.cardId, item.windowKind)}
                      className="grid w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-4 py-2.5 text-left text-xs transition-colors hover:bg-foreground/[0.028] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 sm:grid-cols-[120px_minmax(0,1fr)_auto]"
                    >
                      <span className="num font-medium text-foreground">
                        {formatCompactCountdown(item.resetAtMs, now)}后
                      </span>
                      <span className="flex min-w-0 items-center gap-2 text-muted-foreground">
                        <ProviderMark tool={item.tool} label={item.toolLabel} size={14} />
                        <span className="truncate text-foreground">{item.toolLabel}</span>
                        <span className="truncate">{item.windowLabel}</span>
                      </span>
                      <span className="num text-right text-[11px] text-muted-foreground" title={fmtFullTime(item.resetAtMs)}>
                        剩余 {quotaPercent(item.remainingPercent)}
                      </span>
                    </button>
                  ))}
                </div>
              ) : null}
            </section>
          ) : null}
        </>
      )}

      {confirmRemoveHistorical && (
        <Modal
          labelledBy="remove-historical-quota-title"
          describedBy="remove-historical-quota-description"
          widthClassName="max-w-[420px]"
          panelClassName="p-5"
          onClose={() => setConfirmRemoveHistorical(null)}
        >
          <div className="space-y-4">
            <div className="space-y-1.5">
              <h2 id="remove-historical-quota-title" className="text-sm font-semibold text-foreground">
                移除历史账号快照
              </h2>
              <p id="remove-historical-quota-description" className="text-xs leading-relaxed text-muted-foreground">
                仅移除{" "}
                <strong className="text-foreground">
                  {confirmRemoveHistorical.label}
                  {confirmRemoveHistorical.planType ? ` (${confirmRemoveHistorical.planType})` : ""}
                </strong>{" "}
                的本地缓存快照卡片，不会删除历史采样、请求日志或登录凭据。日后切回该账号登录时会自动重新记录。
              </p>
            </div>
            <div className="flex justify-end gap-2">
              <Button variant="surface" size="md" onClick={() => setConfirmRemoveHistorical(null)}>
                取消
              </Button>
              <Button
                variant="primary"
                size="md"
                disabled={locked}
                onClick={handleConfirmRemoveHistorical}
              >
                确认移除
              </Button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}

function QuotaConfiguration({
  app,
  remoteDevices,
  quotaTools,
  ompAccounts,
  disabled,
  save,
  onRemoteUpdated,
}: {
  app: AppSettingsRedacted;
  remoteDevices: QuotaDevice[];
  quotaTools: QuotaToolState[];
  ompAccounts: OmpAccountState[];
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
  const [kimiRemoval, setKimiRemoval] = useState<"default" | NamedAccount | null>(null);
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
    setKimiRemoval(null);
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
  const supportsRemoteDisplay =
    !isRemote || Array.isArray(remoteConfig?.hiddenQuotaTools);
  const displayTools = isRemote ? (remoteConfig?.quotaTools ?? []) : quotaTools;
  const displayOmpAccounts = isRemote ? (remoteConfig?.ompAccounts ?? []) : ompAccounts;
  const hiddenTools = (isRemote ? remoteConfig?.hiddenQuotaTools : app.hiddenQuotaTools) ?? [];
  const hiddenCards = (isRemote ? remoteConfig?.hiddenQuotaCards : app.hiddenQuotaCards) ?? [];

  const saveForTarget: SaveSettings = useCallback(
    async (patch, refresh = true) => {
      if (!isRemote) {
        return save(patch, refresh);
      }
      setRemoteSaving(true);
      setRemoteError(null);
      try {
        const updated = await saveRemoteQuotaConfig(targetDevice, patch as Record<string, unknown>);
        setRemoteConfig(updated);
        if (refresh) onRemoteUpdated();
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
      <header className="flex flex-wrap items-start justify-between gap-3 border-b border-border/50 pb-3.5">
        <div className="min-w-0">
          <h2 tabIndex={-1} className="text-sm font-semibold focus-visible:ring-2 focus-visible:ring-primary/40">额度配置</h2>
          <p className="t-caption mt-0.5">
            支持按设备分别配置 Codex OAuth、agy CLI 兜底与 Kimi API 密钥；密钥仅保存在对应设备本地，不会回传显示。
          </p>
        </div>
        {remoteDevices.length > 0 && (
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <span className="t-caption whitespace-nowrap">配置设备</span>
            <SegmentedTabs
              value={targetDevice}
              onChange={(next) => {
                if (remoteSaving || next === targetDevice) return;
                setDefaultKey("");
                setRemoteConfig(null);
                setTargetDevice(next);
              }}
              options={[
                { value: "local", label: "本机" },
                ...remoteDevices.map((d) => ({ value: d.id, label: d.label || d.id })),
              ]}
            />
          </div>
        )}
      </header>

      {isRemote && (
        <p className="text-[11px] text-muted-foreground">
          当前正在配置远端设备 <strong className="text-foreground">{activeDeviceLabel}</strong> 的额度采集选项
        </p>
      )}
      {isRemote && remoteLoading && <p className="t-caption py-1">正在读取 {activeDeviceLabel} 的额度配置…</p>}
      {remoteError && (
        <p role="alert" className="rounded-md border border-warning/35 bg-warning/10 px-3 py-2 text-xs text-warning">
          {remoteError}
        </p>
      )}

      {activeConfig && (
        <div className="tp-qconfig-container">
          <div className="tp-qconfig-grid">
            <div className="min-w-0 space-y-1">
              <h3 className="text-[11px] font-semibold tracking-[0.04em] text-muted-foreground">
                官方额度采集
              </h3>
              <div className="divide-y divide-border/50">
                <SettingRow
                  title="允许使用 Codex OAuth 查询官方额度"
                  description={`未开启时仅从 ${activeDeviceLabel} 本地 Codex 会话记录读取。`}
                  control={
                    <Switch
                      aria-label="允许使用 Codex OAuth 查询官方额度"
                      checked={activeConfig.codexQuotaOauth}
                      disabled={effectiveDisabled}
                      onCheckedChange={(checked) => void saveForTarget({ codexQuotaOauth: checked })}
                    />
                  }
                />
                <SettingRow
                  title={
                    <span className="inline-flex flex-wrap items-center gap-1.5">
                      <span>允许通过 agy CLI 兜底查询 Antigravity 额度（实验性）</span>
                      <HoverCard
                        widthClassName="w-[300px] max-w-[90vw]"
                        trigger={
                          <span
                            tabIndex={0}
                            className="cursor-default rounded bg-secondary px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-primary/40"
                          >
                            机制说明
                          </span>
                        }
                        content={
                          <p className="text-[11px] leading-relaxed text-muted-foreground">
                            WSL 中由宿主 IDE 启动的远程语言服务不代表 WSL 登录；开启后在无本地 IDE/CLI 额度时以 agy CLI 兜底，单次约 10 秒并已内置 15 分钟冷却与串行互斥，默认关闭以降低风控风险。
                          </p>
                        }
                      />
                    </span>
                  }
                  description={`仅在 ${activeDeviceLabel} 无可用本地 IDE 或 CLI 额度时兜底查询（15 分钟冷却，默认关闭）。`}
                  control={
                    <Switch
                      aria-label="允许通过 agy CLI 兜底查询 Antigravity 额度"
                      checked={Boolean(activeConfig.enableAgyCliQuota)}
                      disabled={effectiveDisabled}
                      onCheckedChange={(checked) => void saveForTarget({ enableAgyCliQuota: checked })}
                    />
                  }
                />
              </div>
            </div>

            <div className="tp-qconfig-col-right space-y-3">
              <h3 className="text-[11px] font-semibold tracking-[0.04em] text-muted-foreground">
                Kimi Code 账号与密钥（{activeDeviceLabel}）
              </h3>
              <form className="space-y-2 border-b border-border/50 pb-3.5" onSubmit={saveDefault}>
                <div className="space-y-0.5">
                  <div className="text-xs font-medium text-foreground">默认账号</div>
                  <p className="t-caption">
                    {activeConfig.hasKimiApiKey
                      ? "已设置 API 密钥（自动通过 /me 识别同账号并显示会员等级）。"
                      : "未设置 API 密钥，将尝试使用本地 OAuth。"}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2 pt-0.5">
                  <Input
                    inputSize="lg"
                    aria-label="Kimi 默认账号 API 密钥"
                    type="password"
                    autoComplete="off"
spellCheck={false}
                    placeholder="输入新的 API 密钥"
                    value={defaultKey}
                    onChange={(event) => setDefaultKey(event.target.value)}
                    className="min-w-[200px] flex-1"
                    disabled={effectiveDisabled}
                  />
                  <Button
                    variant="primary"
                    size="lg"
                    type="submit"
                    disabled={effectiveDisabled || !defaultKey.trim()}
                  >
                    保存密钥
                  </Button>
                  {activeConfig.hasKimiApiKey && (
                    <Button
                      variant="surface"
                      size="lg"
                      type="button"
                      disabled={effectiveDisabled}
                      onClick={() => setKimiRemoval("default")}
                    >
                      清除密钥
                    </Button>
                  )}
                </div>
              </form>
              <section className="space-y-2.5" aria-label="Kimi 命名账号">
                <div>
                  <div className="text-xs font-medium text-foreground">命名账号</div>
                  <p className="t-caption">为其他 Kimi API 密钥配置独立的额度卡片和采样历史。</p>
                </div>
                {activeConfig.kimiQuotaAccounts.length > 0 && (
                  <ul className="divide-y divide-border/50 border-t border-border/50">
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
                          <Button
                            variant="surface"
                            size="sm"
                            disabled={effectiveDisabled}
                            onClick={() => setEditing(account.accountKey)}
                          >
                            编辑
                          </Button>
                          <Button
                            variant="surface"
                            size="sm"
                            disabled={effectiveDisabled}
                            onClick={() => setKimiRemoval(account)}
                          >
                            移除
                          </Button>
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
            </div>
          </div>
          {isRemote && remoteConfig && !supportsRemoteDisplay && (
            <section className="space-y-1 border-t border-border/50 pt-3.5" aria-label="额度显示">
              <h3 className="text-[11px] font-semibold tracking-[0.04em] text-muted-foreground">
                额度显示与 omp 额度
              </h3>
              <p className="t-caption">
                该远端设备版本较旧，暂不支持远程修改显示开关。请先在「设置 → 多设备与远程」点击「更新远端」。
              </p>
            </section>
          )}
          {supportsRemoteDisplay && displayTools.length > 0 && (
            <section className="space-y-2 border-t border-border/50 pt-3.5" aria-label="额度显示">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h3 className="text-[11px] font-semibold tracking-[0.04em] text-muted-foreground">
                  额度显示
                </h3>
                <p className="t-caption">
                  {isRemote
                    ? `仅影响「${activeDeviceLabel}」的显示，不影响采集与共享。`
                    : "仅影响本机的显示，不影响采集与多端共享。"}
                </p>
              </div>
              <div className="grid grid-cols-[repeat(auto-fill,minmax(230px,1fr))] gap-x-6 gap-y-0.5">
                {displayTools.map((tool) => {
                  const statusText = quotaToolStatusText(tool);
                  const enabled = !hiddenTools.includes(tool.provider);
                  return (
                    <div
                      key={tool.provider}
                      className="flex min-w-0 items-center justify-between gap-3 border-b border-border/45 py-2.5"
                    >
                      <div className="flex min-w-0 items-center gap-2.5">
                        <ProviderMark tool={tool.tool} label={tool.label} size={16} />
                        <div className="min-w-0">
                          <div className="truncate text-xs font-medium text-foreground">
                            {tool.label}
                          </div>
                          <p className="t-caption truncate" title={statusText}>
                            {statusText}
                          </p>
                        </div>
                      </div>
                      <Switch
                        aria-label={`显示 ${tool.label} 的额度`}
                        checked={enabled}
                        disabled={effectiveDisabled}
                        onCheckedChange={(checked) =>
                          void saveForTarget(
                            {
                              hiddenQuotaTools: checked
                                ? hiddenTools.filter((id) => id !== tool.provider)
                                : Array.from(new Set([...hiddenTools, tool.provider])),
                            },
                            !isRemote,
                          )
                        }
                      />
                    </div>
                  );
                })}
              </div>
            </section>
          )}
          {supportsRemoteDisplay && displayOmpAccounts.length > 0 && (
            <section className="space-y-2 border-t border-border/50 pt-3.5" aria-label="omp 额度">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h3 className="text-[11px] font-semibold tracking-[0.04em] text-muted-foreground">
                  omp 额度
                </h3>
                <p className="t-caption">
                  与官方额度同账号时自动取较新的一份，每账号仅显示一张卡片。
                </p>
              </div>
              <div className="grid grid-cols-[repeat(auto-fill,minmax(260px,1fr))] gap-x-6 gap-y-0.5">
                {displayOmpAccounts.map((account) => {
                  const tool =
                    displayTools.find((entry) => entry.provider === account.provider)?.tool ??
                    account.provider;
                  const identity = {
                    provider: account.provider,
                    tool,
                    accountKey: account.accountKey,
                  };
                  const ompSiblingIdentities = displayOmpAccounts.map((entry) => ({
                    provider: entry.provider,
                    tool:
                      displayTools.find((t) => t.provider === entry.provider)?.tool ??
                      entry.provider,
                    accountKey: entry.accountKey,
                  }));
                  const summaryText = ompReadingSummary(account.status, dateLabel(account.recordedAt));
                  return (
                    <div
                      key={`${account.provider}:${account.accountKey}`}
                      className="flex min-w-0 items-center justify-between gap-3 border-b border-border/45 py-2.5"
                    >
                      <div className="flex min-w-0 items-center gap-2.5">
                        <ProviderMark tool={tool} label={account.label} size={16} />
                        <div className="min-w-0">
                          <div className="truncate text-xs font-medium text-foreground">
                            {account.label}
                          </div>
                          <p className="t-caption num truncate" title={summaryText}>
                            {summaryText}
                          </p>
                        </div>
                      </div>
                      <Switch
                        aria-label={`显示 ${account.label} 账号的额度`}
                        checked={!isQuotaCardHidden(hiddenCards, identity)}
                        disabled={effectiveDisabled}
                        onCheckedChange={(checked) =>
                          void saveForTarget(
                            {
                              hiddenQuotaCards: setQuotaCardVisible(
                                hiddenCards,
                                identity,
                                ompSiblingIdentities,
                                checked,
                              ),
                            },
                            !isRemote,
                          )
                        }
                      />
                    </div>
                  );
                })}
              </div>
            </section>
          )}
        </div>
      )}
      {kimiRemoval && (
        <Modal
          labelledBy="kimi-removal-title"
          describedBy="kimi-removal-description"
          widthClassName="max-w-[420px]"
          panelClassName="space-y-4 p-5"
          onClose={() => setKimiRemoval(null)}
        >
          <h2 id="kimi-removal-title" className="text-sm font-semibold">
            {kimiRemoval === "default" ? "清除 Kimi 默认账号密钥" : "移除 Kimi 命名账号"}
          </h2>
          <p id="kimi-removal-description" className="break-all text-xs leading-relaxed text-muted-foreground">
            {kimiRemoval === "default"
              ? `将清除「${activeDeviceLabel}」上保存的 Kimi 默认 API 密钥。`
              : `将从「${activeDeviceLabel}」移除账号「${kimiRemoval.label}」（${kimiRemoval.accountKey}）及其保存的 API 密钥。`}
            如需恢复额度查询，需重新输入密钥。
          </p>
          <div className="flex justify-end gap-2">
            <Button variant="surface" onClick={() => setKimiRemoval(null)}>取消</Button>
            <Button
              variant="primary"
              disabled={effectiveDisabled}
              onClick={() => {
                setKimiRemoval(null);
                if (kimiRemoval === "default") void clearDefault();
                else void removeAccount(kimiRemoval.accountKey);
              }}
            >
              {kimiRemoval === "default" ? "确认清除" : "确认移除"}
            </Button>
          </div>
        </Modal>
      )}
    </div>
  );
}

function quotaToolStatusText(tool: QuotaToolState): string {
  if (tool.status === "available") return "有可用的额度卡片。";
  if (tool.status === "unavailable") return "有额度卡片，但当前都不可用。";
  // A provider without a CLI of its own only has the readings omp records.
  if (tool.tool === tool.provider) return "omp 的记录中暂时没有这个账号。";
  return "未检测到登录或密钥。";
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
      <div className="grid gap-2 sm:grid-cols-2">
        <Input
          inputSize="lg"
          mono
          aria-label="Kimi 账号标识"
spellCheck={false}
          placeholder="账号标识（如 work）"
          value={accountKey}
          onChange={(event) => setAccountKey(event.target.value)}
          maxLength={64}
          invalid={!account && accountKey.length > 0 && !valid}
          disabled={disabled || !!account}
          autoComplete="off"
        />
        <Input
          inputSize="lg"
          aria-label="Kimi 账号名称"
          placeholder="显示名称（可选）"
          value={label}
          onChange={(event) => setLabel(event.target.value)}
          disabled={disabled}
        />
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Input
          inputSize="lg"
          aria-label="Kimi 命名账号 API 密钥"
          placeholder={account ? "留空保留当前密钥" : "API 密钥"}
          type="password"
          autoComplete="off"
spellCheck={false}
          value={apiKey}
          onChange={(event) => setApiKey(event.target.value)}
          className="min-w-[200px] flex-1"
          disabled={disabled}
        />
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="primary"
            size="lg"
            type="submit"
            disabled={disabled || !valid || (!account && !apiKey.trim())}
          >
            {account ? "保存账号" : "添加账号"}
          </Button>
          {account && (
            <Button
              variant="surface"
              size="lg"
              disabled={disabled}
              onClick={() => {
                setApiKey("");
                onCancel();
              }}
            >
              取消编辑
            </Button>
          )}
        </div>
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
