import { hasQuotaIdentity } from "../lib/quotaIdentity";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, FormEvent, KeyboardEvent, ReactNode } from "react";
import { AnimatedCollapse } from "../components/AnimatedCollapse";
import { Modal } from "../components/Modal";
import { Button } from "../components/Button";
import {
  IconChevronRight,
  IconClock,
  IconCoins,
  IconMonitor,
  IconRefresh,
  IconClose,
} from "../components/Icons";
import { EmptyState } from "../components/EmptyState";
import { HoverCard } from "../components/HoverCard";
import { useDelayedFlag } from "../hooks/useDelayedFlag";
import { Input } from "../components/Input";
import { MiddleTruncate } from "../components/MiddleTruncate";
import { PlanTierBadge } from "../components/PlanTierBadge";
import { ProviderMark } from "../components/ProviderMark";
import { SettingRow } from "../components/SettingRow";
import { toast } from "../components/Toast";
import { QuotaDetails } from "../components/quota/QuotaDetails";
import { QuotaRemainingBar } from "../components/quota/QuotaLinearMeter";
import { QuotaResetTimeline } from "../components/quota/QuotaResetTimeline";
import {
  DeviceBadge,
  DeviceChipList,
  QuotaLoadError as LoadError,
  dateLabel,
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
import { fmtBalance, fmtTokensCompact, toolColor } from "../lib/format";
import {
  groupProviderWindows,
  hasQuotaReading,
  isBurnFasterThanPace,
  isOneTimeWindow,
  normalizeDeviceLabels,
  ompReadingSummary,
  partitionProviderWindows,
  planQuotaGrid,
  quotaGridUnitsForWidth,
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

function RefreshButton({
  loading,
  disabled = false,
  onClick,
}: {
  loading: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <Button
      variant="surface"
      size="md"
      disabled={loading || disabled}
      title={disabled ? "只读模式不支持刷新" : undefined}
      onClick={onClick}
    >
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
          <strong className="font-semibold text-foreground">剩余 {quotaPercent(remaining)}</strong>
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
}: {
  window: QuotaWindow;
  provider?: Pick<ProviderQuota, "reason">;
  now: number;
  labelText: string;
  fullLabelText?: string;
  labelClassName?: string;
  historical?: boolean;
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
      <span className={`num t-quota-value inline-flex items-baseline ${valueTone}`}>
        {historicalExpired ? (
          "—"
        ) : (
          <>
            <span>{formatPercentStem(remaining)}</span>
            <span className="t-quota-unit ml-[1px]">%</span>
          </>
        )}
      </span>
      {!historicalExpired ? (
        <span className="text-[10px] leading-[14px] text-muted-foreground">剩余</span>
      ) : null}
    </span>
  );

  return (
    <div className={freshness.expired && !historicalExpired ? "opacity-75" : undefined}>
      <div
        className={`truncate text-[11px] font-medium leading-4 tracking-[0.01em] text-muted-foreground ${labelClassName ?? ""}`}
        title={fullLabel}
      >
        {fullLabelText && fullLabelText !== labelText ? (
          <>
            <span className="tp-qg-full-label">{fullLabelText}</span>
            <span className="tp-qg-short-label">{labelText}</span>
          </>
        ) : (
          labelText
        )}
      </div>
      <div className="mb-1.5 mt-0.5 flex items-baseline justify-between gap-2">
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
        {!historicalExpired ? (
          <span className="num shrink-0 whitespace-nowrap text-[11px] leading-4 text-muted-foreground/70 transition-colors duration-150 group-hover/qcard:text-muted-foreground [@container_qwin_(max-width:135px)]:hidden">
            已用 {quotaPercent(used)}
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
      <div
        className={`num mt-1.5 flex min-w-0 items-center justify-between gap-1.5 whitespace-nowrap text-[11px] leading-4 ${
          historicalExpired
            ? "text-muted-foreground"
            : freshness.expired
              ? "text-warning"
              : "text-foreground/70"
        }`}
        title={dateLabel(window.resetsAt)}
      >
        <span className="flex min-w-0 items-center gap-1">
          <IconClock size={11} className="shrink-0 text-muted-foreground" />
          <span className="truncate">
            {historicalExpired ? (
              "已过重置 · 待切回刷新"
            ) : freshness.expired ? (
              isOneTimeWindow(window.kind) ? "已到期" : "已过重置时间"
            ) : Number.isFinite(reset) ? (
              <time dateTime={window.resetsAt ?? undefined}>
                {formatCompactCountdown(reset, now)}后{verb}
              </time>
            ) : (
              `未提供${verb}时间`
            )}
          </span>
        </span>
        {burnFast ? (
          <span
            className="inline-flex shrink-0 items-center gap-1 text-[10px] font-medium leading-[14px] text-warning"
            title="当前消耗快于时间均匀进度"
          >
            <span className="h-1.5 w-1.5 rounded-full bg-warning" aria-hidden="true" />
            <span>偏快</span>
          </span>
        ) : null}
      </div>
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
  const customLabel = balance.label?.trim() || "";
  const customCaption = balance.caption?.trim() || "";
  const customDetails = balance.details && balance.details.length > 0 ? balance.details : null;
  const empty = customLabel ? total < 0 : total <= 0;
  const parts: string[] = [];
  if (balance.toppedUp != null) parts.push(`充值 ${fmtBalance(currency, balance.toppedUp)}`);
  if (balance.granted != null) parts.push(`赠送 ${fmtBalance(currency, balance.granted)}`);
  const caption = customCaption
    ? customCaption
    : empty
      ? "余额已用尽，充值后继续可用"
      : parts.length > 0
        ? parts.join(" · ")
        : "用完后需充值";
  const label = customLabel || (sole ? "余额" : `${currency} 余额`);
  const valueText = fmtBalance(currency, total);

  if (sole && !customLabel && (balance.toppedUp != null || balance.granted != null)) {
    const topped = balance.toppedUp != null ? Math.max(0, balance.toppedUp) : null;
    const granted = balance.granted != null ? Math.max(0, balance.granted) : null;
    const hasSplit = topped != null && granted != null && topped + granted > 0;
    const totalRef = hasSplit ? Math.max(total, topped + granted) : 0;
    const toppedPct = hasSplit && totalRef > 0 ? Math.min(100, (topped / totalRef) * 100) : 0;
    const grantedPct = hasSplit && totalRef > 0 ? Math.min(100 - toppedPct, (granted / totalRef) * 100) : 0;
    const otherPct = hasSplit ? Math.max(0, 100 - toppedPct - grantedPct) : 0;
    const splitLabel = hasSplit
      ? `余额构成：充值 ${Math.round(toppedPct)}%，赠送 ${Math.round(grantedPct)}%${
          otherPct >= 1 ? `，其他 ${Math.round(otherPct)}%` : ""
        }`
      : undefined;

    return (
      <div
        className="tp-quota-windows"
        role="group"
        aria-label={`${label} ${valueText}`}
      >
        <div className="tp-quota-window">
          <div className="truncate text-[11px] font-medium leading-4 tracking-[0.01em] text-muted-foreground">
            可用余额
          </div>
          <div className="mb-1.5 mt-0.5 flex h-5 items-baseline justify-between gap-2">
            <HoverCard
              className="relative z-[1] inline-flex min-w-0"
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
                      <dd className="text-right text-foreground">
                        {fmtBalance(currency, balance.toppedUp)}
                      </dd>
                    </>
                  ) : null}
                  {balance.granted != null ? (
                    <>
                      <dt className="text-muted-foreground">赠送余额</dt>
                      <dd className="text-right text-foreground">
                        {fmtBalance(currency, balance.granted)}
                      </dd>
                    </>
                  ) : null}
                </dl>
              }
            />
          </div>
          {/* Match QuotaWindowCore's 4px meter slot so balance cards keep the exact 70px rhythm. */}
          <div aria-hidden="true" className="h-1 w-full" />
          <div className="mt-1.5 flex min-w-0 items-center gap-1 whitespace-nowrap text-[11px] leading-4 text-muted-foreground">
            <IconCoins size={11} className="shrink-0" />
            <span className="truncate">{empty ? "余额已用尽" : "实时账本接口"}</span>
          </div>
        </div>
        <div className="tp-quota-window">
          <div className="truncate text-[11px] font-medium leading-4 tracking-[0.01em] text-muted-foreground">
            余额构成
          </div>
          <div className="num mb-1.5 mt-0.5 flex h-5 items-baseline justify-between gap-2 text-[12px] leading-5">
            <span className="text-[11px] text-muted-foreground">充值余额</span>
            <span className="font-semibold text-foreground">
              {balance.toppedUp != null ? fmtBalance(currency, balance.toppedUp) : "—"}
            </span>
          </div>
          {hasSplit ? (
            <div
              aria-label={splitLabel}
              title={splitLabel}
              className="tp-well-sub flex h-1 w-full overflow-hidden rounded-full"
            >
              {toppedPct > 0 ? (
                <span className="h-full bg-primary/65" style={{ width: `${toppedPct}%` }} />
              ) : null}
              {grantedPct > 0 ? (
                <span className="h-full bg-foreground/30" style={{ width: `${grantedPct}%` }} />
              ) : null}
              {otherPct > 0 ? (
                <span className="h-full bg-muted-foreground/25" style={{ width: `${otherPct}%` }} />
              ) : null}
            </div>
          ) : (
            <div aria-hidden="true" className="h-1 w-full" />
          )}
          <div className="num mt-1.5 flex items-baseline justify-between gap-2 whitespace-nowrap text-[11px] leading-4 text-muted-foreground">
            <span>赠送余额</span>
            <span className="text-foreground/80">
              {balance.granted != null ? fmtBalance(currency, balance.granted) : "—"}
            </span>
          </div>
        </div>
      </div>
    );
  }

  const limit =
    balance.limit != null && Number.isFinite(balance.limit) && balance.limit > 0
      ? balance.limit
      : null;
  const limitText = limit != null ? fmtBalance(currency, limit) : null;
  const usedPercent =
    limit != null ? Math.max(0, Math.min(100, ((limit - Math.max(0, total)) / limit) * 100)) : null;
  const level = usedPercent != null ? resolveQuotaLevel(usedPercent, false) : "ok";
  const valueTone =
    empty || (usedPercent != null && level === "bad")
      ? "text-destructive"
      : usedPercent != null && level === "warn"
        ? "text-warning"
        : "text-foreground";
  const ariaLabel =
    limitText != null && usedPercent != null
      ? `${label}剩余 ${valueText} / ${limitText}，已用 ${quotaPercent(usedPercent)}`
      : `${label} ${valueText}`;

  return (
    <div className="tp-quota-window" role="group" aria-label={ariaLabel}>
      <div
        className="truncate text-[11px] font-medium leading-4 tracking-[0.01em] text-muted-foreground"
        title={label}
      >
        {label}
      </div>
      <div className="mb-1.5 mt-0.5 flex h-5 items-baseline justify-between gap-2">
        <HoverCard
          className="relative z-[1] inline-flex min-w-0"
          widthClassName="w-[260px] max-w-[90vw]"
          openDelayMs={180}
          trigger={
            <span
              tabIndex={0}
              className="inline-flex cursor-default items-baseline gap-1 rounded outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
            >
              <span className={`num t-quota-value inline-flex items-baseline ${valueTone}`}>
                {valueText}
              </span>
              {limitText != null ? (
                <span className="num whitespace-nowrap text-[11px] leading-4 text-muted-foreground">
                  / {limitText}
                </span>
              ) : null}
            </span>
          }
          content={
            customDetails ? (
              <dl className="num grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-[11px]">
                {usedPercent != null && limitText != null ? (
                  <>
                    <dt className="text-muted-foreground">剩余 / 总额</dt>
                    <dd className="text-right font-medium text-foreground">
                      {valueText} / {limitText}（已用 {quotaPercent(usedPercent)}）
                    </dd>
                  </>
                ) : null}
                {customDetails.map((row, idx) => (
                  <Fragment key={`${row.label}:${idx}`}>
                    <dt className="truncate text-muted-foreground">{row.label}</dt>
                    <dd className="text-right font-medium text-foreground">{row.value}</dd>
                  </Fragment>
                ))}
              </dl>
            ) : (
              <dl className="num grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-[11px]">
                <dt className="text-muted-foreground">币种</dt>
                <dd className="text-right font-medium text-foreground">{currency}</dd>
                <dt className="text-muted-foreground">可用余额</dt>
                <dd className="text-right text-foreground">{valueText}</dd>
                {limitText != null && usedPercent != null ? (
                  <>
                    <dt className="text-muted-foreground">总额 / 已用</dt>
                    <dd className="text-right text-foreground">
                      {limitText}（已用 {quotaPercent(usedPercent)}）
                    </dd>
                  </>
                ) : null}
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
            )
          }
        />
        {usedPercent != null ? (
          <span className="num shrink-0 whitespace-nowrap text-[11px] leading-4 text-muted-foreground/70 transition-colors duration-150 group-hover/qcard:text-muted-foreground [@container_qwin_(max-width:175px)]:hidden">
            已用 {quotaPercent(usedPercent)}
          </span>
        ) : null}
      </div>
      {usedPercent != null ? (
        <QuotaRemainingBar usedPercent={usedPercent} ariaLabel={ariaLabel} />
      ) : (
        <div aria-hidden="true" className="h-1 w-full" />
      )}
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
    <div role="group" aria-label={explanation} title={explanation}>
      <div
        className="truncate text-[11px] font-medium leading-4 tracking-[0.01em] text-muted-foreground"
        title={fullLabelText}
      >
        <span className="tp-qg-full-label">{fullLabelText}</span>
        <span className="tp-qg-short-label">{labelText}</span>
      </div>
      <div className="mb-1.5 mt-0.5 flex h-5 items-center">
        <span className="text-[11px] font-medium leading-5 text-muted-foreground/75">暂未上报</span>
      </div>
      <div className="flex h-1 w-full items-center">
        <div
          aria-hidden="true"
          className="tp-quota-track-dashed h-[2px] w-full rounded-full"
        />
      </div>
      <div className="mt-1.5 truncate text-[11px] leading-4 text-muted-foreground/70">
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
}: {
  window: QuotaWindow;
  provider?: Pick<ProviderQuota, "reason">;
  now: number;
  historical?: boolean;
}) {
  return (
    <div className="tp-quota-window">
      <QuotaWindowCore
        window={window}
        provider={provider}
        now={now}
        labelText={quotaWindowLabel(window.kind, window.label)}
        historical={historical}
      />
    </div>
  );
}

const QUOTA_SOURCES: Record<string, string> = {
  wham: "Codex OAuth",
  rollout: "Codex 会话记录",
  oauth: "本地 OAuth",
  "api-key": "API 密钥",
  "bss-openapi": "BssOpenApi",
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
      className="num inline-flex cursor-default items-center gap-1 whitespace-nowrap rounded px-1 py-0.5 text-[11px] text-muted-foreground outline-none transition-colors hover:bg-foreground/[0.045] focus-visible:ring-2 focus-visible:ring-primary/40"
    >
      <span>重置卡</span>
      <strong className="font-semibold text-foreground/90">×{rc.availableCount}</strong>
      {expiring > 0 ? (
        <span className="inline-flex items-center gap-1 font-medium text-warning">
          <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-warning" />
          <span>{expiring} 临期</span>
        </span>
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
  const badgeDot = historical ? "bg-muted-foreground/55" : freshness.dot;
  const badgeTone = historical ? "text-muted-foreground" : freshness.textTone;
  const detailText = historical
    ? `上次采集于 ${fetchedLabel}。检测到该工具已切换至其他账号，系统保留了此账号的只读快照；切回登录后将自动恢复实时刷新。`
    : freshness.detail;
  const cardStatusSurface =
    variant !== "card"
      ? ""
      : "h-[18px] rounded-md px-1.5 transition-colors hover:bg-foreground/[0.045]";
  const isLiveDot = !historical && (badgeText === "实时" || badgeText === "跨端实时");
  const statusTrigger = (
    <span
      tabIndex={0}
      className={`inline-flex cursor-default items-center gap-1 whitespace-nowrap text-[11px] font-medium leading-4 outline-none focus-visible:ring-2 focus-visible:ring-primary/40 ${cardStatusSurface} ${badgeTone}`}
    >
      <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${badgeDot}${isLiveDot ? " tp-live-dot" : ""}`} />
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
          <div className="flex min-h-6 items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <h3 className="truncate text-[13px] font-semibold leading-[18px] text-foreground">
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
  readOnly = false,
}: {
  provider: ProviderQuota;
  now: number;
  onRetry: () => void;
  loading: boolean;
  readOnly?: boolean;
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
        className="shrink-0 rounded font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-45"
        onClick={(e) => {
          e.stopPropagation();
          if (!readOnly) onRetry();
        }}
        disabled={loading || readOnly}
        title={readOnly ? "只读模式不支持刷新" : undefined}
      >
        重试
      </button>
    </div>
  );
}

function useAccountsGridUnits(containerEl: HTMLDivElement | null): 2 | 4 | 6 | 8 {
  const [units, setUnits] = useState<2 | 4 | 6 | 8>(4);
  useEffect(() => {
    if (!containerEl || typeof ResizeObserver === "undefined") return;
    const sync = (width: number) => {
      const next = quotaGridUnitsForWidth(width);
      setUnits((prev) => (prev === next ? prev : next));
    };
    sync(containerEl.getBoundingClientRect().width);
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width;
      if (typeof width === "number" && width > 0) sync(width);
    });
    observer.observe(containerEl);
    return () => observer.disconnect();
  }, [containerEl]);
  return units;
}

function activateQuotaCard(event: KeyboardEvent<HTMLElement>) {
  if (event.target !== event.currentTarget || (event.key !== "Enter" && event.key !== " ")) return;
  event.preventDefault();
  if (!event.repeat) event.currentTarget.click();
}

export function QuotaPage({ readOnly }: QuotaProps) {
  const quota = useQuotaSnapshot("all");
  const now = useClock();
  const settings = useQuotaRequest(fetchSettings, "加载额度设置失败。");
  const [savedApp, setSavedApp] = useState<AppSettingsRedacted | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedWindowKind, setSelectedWindowKind] = useState<string | null>(null);
  const [expandedSecondaryCards, setExpandedSecondaryCards] = useState<Record<string, boolean>>({});
  const [showDuplicateAccounts, setShowDuplicateAccounts] = useState(false);
  const [showUnavailable, setShowUnavailable] = useState(false);
  const [showAllUnconfigured, setShowAllUnconfigured] = useState(false);
  const [confirmRemoveHistorical, setConfirmRemoveHistorical] = useState<ProviderQuota | null>(null);
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const app = savedApp ?? settings.data?.app;
  const isReadOnly = readOnly || settings.data?.readOnly === true;
  const locked = isReadOnly || pending;
  const data = quota.data;

  const devices: QuotaDevice[] = useMemo(() => data?.devices ?? [], [data?.devices]);

  // Keep trend panel collapsed by default so quota cards and settings below stay visible.
  const activeProvider = useMemo(() => {
    if (!selectedId) return undefined;
    const all = [...(data?.providers ?? []), ...(data?.historicalProviders ?? [])];
    return all.find((p) => providerCardId(p) === selectedId);
  }, [data?.providers, data?.historicalProviders, selectedId]);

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

  const [accountsContainerEl, setAccountsContainerEl] = useState<HTMLDivElement | null>(null);
  const accountsUnitsPerRow = useAccountsGridUnits(accountsContainerEl);

  // Timeline strictly tracks active accounts — switched historical accounts never enter resets ahead.
  const resetsAheadItems = useMemo(
    () => collectResetsAhead(primaryConfigured, now),
    [primaryConfigured, now],
  );
  const { layoutClass, timelineClass } = quotaPrimaryLayout(
    displayEntries.length,
    resetsAheadItems.length > 0,
  );
  const plannedGrid = useMemo(
    () =>
      planQuotaGrid(displayEntries, accountsUnitsPerRow, ({ provider }) => {
        const cardId = providerCardId(provider);
        const { primary: pWin, secondary: sWin } = partitionProviderWindows(provider.windows);
        const vis = expandedSecondaryCards[cardId] ? [...pWin, ...sWin] : pWin;
        return groupProviderWindows(provider.tool, vis).mode === "grouped" ? 4 : 2;
      }),
    [displayEntries, accountsUnitsPerRow, expandedSecondaryCards],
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
      toast.success(success, { id: "quota-settings-notice" });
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
    setSelectedId(cardId);
    setSelectedWindowKind(windowKind);
    window.requestAnimationFrame(() => {
      document.getElementById("quota-account-details")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    });
  }, []);

  const toggleSecondaryWindows = useCallback((cardId: string) => {
    setExpandedSecondaryCards((prev) => ({ ...prev, [cardId]: !prev[cardId] }));
  }, []);

  const showInitialQuotaSkeleton = useDelayedFlag(quota.loading && !data, 200, 400);

  return (
    <div className="space-y-5">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="tp-page-h1">官方额度</h1>
          <p className="t-caption">统一查看本机、WSL 与同步对端的官方额度、重置倒计时与变化趋势。</p>
        </div>
        <div className="flex flex-wrap items-center gap-2.5">
          {data && (
            <time className="t-caption num" dateTime={data.fetchedAt}>
              更新于 {dateLabel(data.fetchedAt)}
            </time>
          )}
          <RefreshButton
            loading={quota.loading}
            disabled={isReadOnly}
            onClick={() => {
              if (!isReadOnly) quota.refresh();
            }}
          />
        </div>
      </header>

      {quota.error && <LoadError message={quota.error} retry={() => quota.refresh(!isReadOnly)} />}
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

      {showInitialQuotaSkeleton && !data && (
        <div
          role="status"
          aria-busy="true"
          aria-label="正在加载额度"
          className="grid min-w-0 grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3"
        >
          {Array.from({ length: 3 }).map((_, idx) => (
            <div key={idx} className="tp-well space-y-3.5 p-4">
              <div className="flex items-center gap-2.5">
                <div className="skeleton h-8 w-8 rounded-lg" />
                <div className="flex-1 space-y-1.5">
                  <div className="skeleton h-3.5 w-28" />
                  <div className="skeleton h-2.5 w-40" />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3 pt-1">
                <div className="space-y-1.5">
                  <div className="skeleton h-2.5 w-14" />
                  <div className="skeleton h-4 w-16" />
                  <div className="skeleton h-1.5 w-full rounded-full" />
                </div>
                <div className="space-y-1.5">
                  <div className="skeleton h-2.5 w-14" />
                  <div className="skeleton h-4 w-16" />
                  <div className="skeleton h-1.5 w-full rounded-full" />
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
      {data && displayEntries.length === 0 && unconfiguredProviders.length === 0 && (
        <EmptyState
          size="page"
          icon={<IconMonitor size={20} />}
          title="当前没有可显示的额度账号"
          description="可在下方「额度配置」中启用本地检测、填写 API 密钥，或手动刷新重新探测。"
          action={
            !isReadOnly ? (
              <Button variant="primary" size="md" disabled={quota.loading} onClick={() => quota.refresh()}>
                <IconRefresh size={13} className={quota.loading ? "icon-spin" : ""} />
                <span>立即探测</span>
              </Button>
            ) : undefined
          }
          secondaryAction={
            <Button
              variant="surface"
              size="md"
              onClick={() => {
                const config = document.getElementById("quota-config");
                config?.scrollIntoView({ behavior: "smooth", block: "start" });
              }}
            >
              前往额度配置
            </Button>
          }
        />
      )}

      {data && displayEntries.length > 0 && (() => {
        const renderQuotaCard = (
          {
            provider,
            sharedDevices,
          }: {
            provider: ProviderQuota;
            sharedDevices: string[];
          },
          span: 2 | 4,
        ) => {
          const cardId = providerCardId(provider);
          const historical = isHistoricalProvider(provider);
          const active = activeProvider ? providerCardId(activeProvider) === cardId : false;
          const { primary: primaryWindows, secondary: secondaryWindows } = partitionProviderWindows(
            provider.windows,
          );
          const secondaryExpanded = Boolean(expandedSecondaryCards[cardId]);
          const visibleWindows = secondaryExpanded ? [...primaryWindows, ...secondaryWindows] : primaryWindows;
          // Money an account still holds. Such a card has no windows, and so no trend.
          const balances = provider.balances ?? [];
          const hasTrend = visibleWindows.length > 0;
          const cardStyle = {
            "--tc": toolColor(provider.tool) ?? "var(--tool-fallback)",
          } as CSSProperties;

          const windowLayout = groupProviderWindows(provider.tool, visibleWindows);
          const balanceList = (className: string) => (
            <div className={className} data-single={balances.length === 1 ? "true" : undefined}>
              {balances.map((balance, idx) => (
                <BalanceTile
                  key={`${balance.currency}:${idx}`}
                  balance={balance}
                  sole={balances.length === 1}
                />
              ))}
            </div>
          );
          const detailActionLabel = active
            ? `收起 ${provider.label} 变化趋势`
            : historical
              ? `查看 ${provider.label} 历史快照与趋势`
              : `展开 ${provider.label} 变化趋势`;

          const cardTrigger = (
            <button
              type="button"
              aria-label={detailActionLabel}
              aria-expanded={active}
              aria-controls={active ? "quota-account-details" : undefined}
              data-quota-detail-trigger={cardId}
              title={active ? "收起趋势" : historical ? "查看历史趋势" : "展开变化趋势"}
              onClick={() => {
                setSelectedWindowKind(null);
                setSelectedId((prev) => (prev === cardId ? null : cardId));
              }}
              className={`tp-quota-card-trigger inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md transition-colors after:absolute after:inset-0 after:content-[''] focus-visible:outline-none ${
                active
                  ? "text-primary"
                  : "text-muted-foreground/75 group-hover/qcard:text-primary"
              }`}
            >
              <IconChevronRight
                size={14}
                className={`transition-transform motion-reduce:transition-none ${active ? "rotate-90" : ""}`}
              />
            </button>
          );

          const row2Right = (
            <>
              {!historical ? <ResetCreditsChip provider={provider} /> : null}
              {!historical && provider.creditsBalance != null && provider.creditsBalance > 0 ? (
                <span className="num text-[10px] text-foreground/80">
                  积分 {provider.creditsBalance.toLocaleString("zh-CN")}
                </span>
              ) : null}
              {secondaryWindows.length > 0 ? (
                <button
                  type="button"
                  aria-expanded={secondaryExpanded}
                  onClick={(event) => {
                    event.stopPropagation();
                    toggleSecondaryWindows(cardId);
                  }}
                  className="num inline-flex h-4 items-center gap-0.5 rounded px-1 text-[10px] text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                >
                  <IconChevronRight
                    size={10}
                    className={`transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none ${
                      secondaryExpanded ? "rotate-90" : ""
                    }`}
                  />
                  <span>{secondaryExpanded ? "收起" : `+${secondaryWindows.length} 窗`}</span>
                </button>
              ) : null}
              {historical ? (
                <span className="inline-flex items-center gap-1 transition-opacity duration-150 [@media(hover:hover)_and_(pointer:fine)]:opacity-60 [@media(hover:hover)_and_(pointer:fine)]:group-hover/qcard:opacity-100 [@media(hover:hover)_and_(pointer:fine)]:group-focus-within/qcard:opacity-100">
                  <button
                    type="button"
                    disabled={locked}
                    onClick={(event) => {
                      event.stopPropagation();
                      handleHideHistorical(provider);
                    }}
                    className="inline-flex h-4 items-center rounded px-1 text-[10px] text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:opacity-45"
                  >
                    隐藏
                  </button>
                  <button
                    type="button"
                    disabled={locked}
                    onClick={(event) => {
                      event.stopPropagation();
                      setConfirmRemoveHistorical(provider);
                    }}
                    className="inline-flex h-4 items-center rounded px-1 text-[10px] text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:opacity-45"
                  >
                    移除
                  </button>
                </span>
              ) : null}
            </>
          );

          return (
            <article
              key={cardId}
              data-units={span}
              style={cardStyle}
              className={`group/qcard tp-quota-card flex min-w-0 flex-col gap-3 p-4 ${
                hasTrend ? "cursor-pointer" : "cursor-default"
              } ${historical ? "tp-quota-card-historical" : ""} ${
                active ? "tp-well ring-1 ring-primary/55" : hasTrend ? "tp-well-interactive" : "tp-well"
              }`}
            >
              <header className="flex items-start justify-between gap-2">
                <ProviderHeading
                  provider={provider}
                  sharedDevices={sharedDevices}
                  now={now}
                  variant="card"
                  cardControl={hasTrend ? cardTrigger : undefined}
                  row2Right={row2Right}
                  onRetry={isReadOnly ? undefined : () => quota.refresh()}
                  loading={quota.loading}
                />
              </header>
              {!hasTrend ? balanceList("tp-quota-windows") : null}
              {hasTrend && windowLayout.mode === "grouped" ? (
                <div className="space-y-2.5">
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
                              labelText="5 小时"
                              fullLabelText={`${grp.label} · 5 小时`}
                              labelClassName="tp-qg-period"
                              historical={historical}
                            />
                          ) : (
                            <MissingQuotaSlot
                              labelText="5 小时"
                              fullLabelText={`${grp.label} · 5 小时`}
                            />
                          )}
                        </div>
                        <div className="tp-qg-cell tp-qg-cell-r">
                          {grp.slotWeekly ? (
                            <QuotaWindowCore
                              window={grp.slotWeekly}
                              provider={provider}
                              now={now}
                              labelText="每周"
                              fullLabelText={`${grp.label} · 每周`}
                              labelClassName="tp-qg-period"
                              historical={historical}
                            />
                          ) : (
                            <MissingQuotaSlot
                              labelText="每周"
                              fullLabelText={`${grp.label} · 每周`}
                            />
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                  {windowLayout.extraWindows.length > 0 ? (
                    <div
                      className="tp-quota-windows border-t border-border/50 pt-2.5"
                      data-single={windowLayout.extraWindows.length === 1 ? "true" : undefined}
                    >
                      {windowLayout.extraWindows.map((window, idx) => (
                        <QuotaWindowTile
                          key={`${window.kind}:${window.label ?? ""}:${idx}`}
                          window={window}
                          provider={provider}
                          now={now}
                          historical={historical}
                        />
                      ))}
                    </div>
                  ) : null}
                </div>
              ) : hasTrend && windowLayout.mode !== "grouped" ? (
                <div
                  className="tp-quota-windows"
                  data-single={windowLayout.windows.length === 1 ? "true" : undefined}
                >
                  {windowLayout.windows.map((window, idx) => (
                    <QuotaWindowTile
                      key={`${window.kind}:${window.label ?? ""}:${idx}`}
                      window={window}
                      provider={provider}
                      now={now}
                      historical={historical}
                    />
                  ))}
                </div>
              ) : null}
              {hasTrend && balances.length > 0
                ? balanceList("tp-quota-windows border-t border-border/50 pt-2.5")
                : null}
            </article>
          );
        };

        const fillerRanked =
          plannedGrid.fillerSpan >= 2 && unconfiguredProviders.length > 0
            ? unconfiguredProviders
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
                )
            : [];
        const topUnready = fillerRanked[0] ?? null;

        return (
          <div className="min-w-0 space-y-4 [container:quota/inline-size]">
            <div className={layoutClass}>
              <div ref={setAccountsContainerEl} className="min-w-0 [container:accounts/inline-size]">
                <div
                  className="tp-accounts-grid"
                  data-single-card={plannedGrid.items.length === 1 && !topUnready ? "true" : undefined}
                >
                  {plannedGrid.items.map(({ card, span }) => renderQuotaCard(card, span))}
                  {topUnready ? (
                    <div
                      data-units={plannedGrid.fillerSpan >= 6 ? "6" : plannedGrid.fillerSpan >= 4 ? "4" : "2"}
                      className="tp-well flex flex-col justify-between gap-3 p-4 sm:px-[18px] sm:py-[15px]"
                      aria-label="未就绪的额度来源"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="t-label">未就绪的额度来源</span>
                        <span className="num rounded-full bg-foreground/[0.06] px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
                          {fillerRanked.length} 项
                        </span>
                      </div>
                      <div className="flex items-center justify-between gap-3 border-t border-border/50 pt-3">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <ProviderMark tool={topUnready.provider.tool} size={15} />
                            <strong className="text-xs font-semibold text-foreground">
                              {topUnready.provider.label}
                            </strong>
                            <span className="text-[11px] text-muted-foreground">
                              {topUnready.status.label}
                            </span>
                          </div>
                          <p className="mt-1 truncate text-[11px] text-muted-foreground">
                            {topUnready.status.hint}
                          </p>
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5">
                          {fillerRanked.length > 1 ? (
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => setShowUnavailable((prev) => !prev)}
                            >
                              {showUnavailable ? "收起" : "全部"}
                            </Button>
                          ) : null}
                          <Button
                            variant="surface"
                            size="sm"
                            disabled={quota.loading || isReadOnly}
                            title={isReadOnly ? "只读模式不支持刷新" : undefined}
                            onClick={() => {
                              if (!isReadOnly) quota.refresh();
                            }}
                          >
                            重试
                          </Button>
                        </div>
                      </div>
                    </div>
                  ) : null}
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

            {hiddenHistorical.length > 0 ? (
              <div className="tp-well flex flex-wrap items-center justify-between gap-2 px-3.5 py-2 text-xs text-muted-foreground">
                <span className="num">已隐藏 {hiddenHistorical.length} 个历史切换账号卡片</span>
                <button
                  type="button"
                  disabled={locked}
                  onClick={handleRestoreHiddenHistorical}
                  className="shrink-0 text-[11px] font-medium text-primary hover:underline disabled:opacity-45"
                >
                  恢复显示
                </button>
              </div>
            ) : null}

          {duplicateConfigured.length > 0 ? (
            <div className="tp-well overflow-hidden">
              <button
                type="button"
                aria-expanded={showDuplicateAccounts}
                onClick={() => setShowDuplicateAccounts((prev) => !prev)}
                className="flex w-full items-center justify-between gap-2 px-3.5 py-2 text-left text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/40"
              >
                <span className="flex items-center gap-1.5">
                  <IconChevronRight
                    size={13}
                    className={`shrink-0 transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none ${
                      showDuplicateAccounts ? "rotate-90" : ""
                    }`}
                  />
                  <span className="num">
                    已自动折叠 {duplicateConfigured.length} 张同账号设备卡片（与上方共享同一官方额度）
                  </span>
                </span>
                <span className="shrink-0 text-[11px] font-medium text-primary">
                  {showDuplicateAccounts ? "收起" : "展开单独查看"}
                </span>
              </button>
              <AnimatedCollapse open={showDuplicateAccounts}>
                <div className="grid gap-3 border-t border-border/45 p-3 sm:grid-cols-2 xl:grid-cols-3">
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
                        tabIndex={0}
                        onKeyDown={activateQuotaCard}
                        className={`flex min-w-0 cursor-pointer flex-col gap-2.5 rounded-lg p-3.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 ${
                          active ? "bg-primary/5" : "hover:bg-well-strong/60"
                        }`}
                      >
                        <header className="flex items-start justify-between gap-2">
                          <ProviderHeading provider={provider} now={now} />
                        </header>
                        <ProviderStatus
                          provider={provider}
                          now={now}
                          loading={quota.loading}
                          readOnly={isReadOnly}
                          onRetry={() => quota.refresh()}
                        />
                        {provider.windows.map((window, idx) => (
                          <WindowBar key={`${window.kind}:${window.label ?? ""}:${idx}`} window={window} provider={provider} now={now} />
                        ))}
                      </article>
                    );
                  })}
                </div>
              </AnimatedCollapse>
            </div>
          ) : null}
          </div>
        );
      })()}

      {data &&
        unconfiguredProviders.length > 0 &&
        !(plannedGrid.fillerSpan >= 2 && unconfiguredProviders.length === 1) &&
        !(plannedGrid.fillerSpan >= 2 && !showUnavailable) && (() => {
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
        const primaryUnconfiguredRows = unconfiguredRows.slice(0, 3);
        const extraUnconfiguredRows = unconfiguredRows.slice(3);
        const primaryVisibleRows = [...urgentRows, ...primaryUnconfiguredRows];

        const previewTools = Array.from(
          new Map(ranked.map((r) => [r.provider.tool, r.provider.label])).entries(),
        ).slice(0, 5);

        const renderUnavailableRow = ({
          provider,
          status,
          rank,
        }: {
          provider: ProviderQuota;
          status: ReturnType<typeof resolveUnavailableStatus>;
          rank: number;
        }) => {
          const cardId = providerCardId(provider);
          const active = activeProvider ? providerCardId(activeProvider) === cardId : false;
          const reasonHint = provider.reason ? quotaMessage(provider.reason) : status.hint;
          const badgeTone =
            rank === 0
              ? "bg-destructive/15 text-destructive"
              : rank === 1 || status.tone === "warning"
                ? "bg-warning/15 text-warning"
                : "bg-foreground/[0.07] text-muted-foreground";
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
                active ? "bg-primary/5" : "hover:bg-foreground/[0.035]"
              }`}
            >
              <button
                type="button"
                aria-expanded={active}
                aria-label={`查看 ${provider.label} 详情`}
                onClick={() => setSelectedId((prev) => (prev === cardId ? null : cardId))}
                className="tp-quota-card-trigger absolute inset-0 rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
              />
              <div className="pointer-events-none relative min-w-0">
                <div className="flex min-w-0 flex-wrap items-center gap-[7px]">
                  <ProviderMark tool={provider.tool} size={15} />
                  <span className="truncate text-xs font-medium text-foreground">
                    {provider.label}
                  </span>
                  {devices.length > 1 ? <DeviceBadge provider={provider} /> : null}
                  <span className="pointer-events-auto relative z-[1]">
                    <HoverCard
                      widthClassName="w-[260px] max-w-[90vw]"
                      trigger={
                        <span
                          tabIndex={0}
                          className={`rounded-full px-2 py-0.5 text-[10px] font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 ${badgeTone}`}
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
                  </span>
                </div>
                <p
                  className="t-caption mt-0.5 truncate pl-[22px]"
                  title={reasonHint}
                >
                  {reasonHint}
                </p>
              </div>
              <div className="relative z-[1]">
                {showConfigure ? (
                  <Button
                    size="sm"
                    variant="surface"
                    onClick={() => {
                      const config = document.getElementById("quota-config");
                      config?.scrollIntoView({ behavior: "smooth", block: "start" });
                      config?.querySelector<HTMLElement>("h2, button:not(:disabled), input:not(:disabled)")
                        ?.focus({ preventScroll: true });
                    }}
                  >
                    去配置
                  </Button>
                ) : (
                  <Button
                    size="sm"
                    variant="surface"
                    disabled={quota.loading || isReadOnly}
                    title={isReadOnly ? "只读模式不支持刷新" : undefined}
                    onClick={() => {
                      if (!isReadOnly) quota.refresh();
                    }}
                  >
                    重试
                  </Button>
                )}
              </div>
            </div>
          );
        };

        return (
          <section
            className="tp-well px-4 py-1"
            aria-label="未就绪的额度来源"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 py-2">
              <button
                type="button"
                aria-expanded={showUnavailable}
                onClick={() => setShowUnavailable((prev) => !prev)}
                className="group flex min-w-0 flex-1 items-center gap-2 rounded-md py-0.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
              >
                <IconChevronRight
                  size={13}
                  className={`shrink-0 text-muted-foreground transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none ${
                    showUnavailable ? "rotate-90" : ""
                  }`}
                />
                <h2 className="t-label">未就绪的额度来源</h2>
                <span className="t-caption num">
                  {ranked.length} 项 · 按紧迫度排序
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
                {showUnavailable && extraUnconfiguredRows.length > 0 && showAllUnconfigured ? (
                  <button
                    type="button"
                    onClick={() => setShowAllUnconfigured(false)}
                    className="rounded px-1 text-[11px] font-medium text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                  >
                    收起未配置项
                  </button>
                ) : null}
                <Button
                  size="sm"
                  onClick={() => setShowUnavailable((prev) => !prev)}
                  className="text-muted-foreground hover:text-foreground"
                >
                  {showUnavailable ? "收起" : "展开"}
                </Button>
              </div>
            </div>

            <AnimatedCollapse open={showUnavailable}>
              <div className="divide-y divide-border/50 border-t border-border/50">
                {primaryVisibleRows.map(renderUnavailableRow)}
              </div>

              {extraUnconfiguredRows.length > 0 ? (
                <>
                  <AnimatedCollapse open={showAllUnconfigured}>
                    <div className="divide-y divide-border/50 border-t border-border/50">
                      {extraUnconfiguredRows.map(renderUnavailableRow)}
                    </div>
                  </AnimatedCollapse>
                  {!showAllUnconfigured ? (
                    <div className="border-t border-border/50 py-2">
                      <button
                        type="button"
                        aria-expanded={showAllUnconfigured}
                        onClick={() => setShowAllUnconfigured(true)}
                        className="num rounded text-[11px] font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                      >
                        展开其余 {extraUnconfiguredRows.length} 个未配置来源
                      </button>
                    </div>
                  ) : null}
                </>
              ) : null}
            </AnimatedCollapse>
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
          onClose={() => {
            const closingCardId = providerCardId(activeProvider);
            setSelectedId(null);
            setSelectedWindowKind(null);
            window.requestAnimationFrame(() => {
              document
                .querySelector<HTMLButtonElement>(`[data-quota-detail-trigger="${CSS.escape(closingCardId)}"]`)
                ?.focus({ preventScroll: true });
            });
          }}
        />
      )}

      <section id="quota-config" className={`${PANEL} w-full scroll-mt-16 space-y-4`} aria-label="额度配置" aria-busy={settings.loading}>
        {settings.error && <LoadError message={settings.error} retry={settings.retry} />}
        {settings.loading && !app && (
          <header>
            <h2 tabIndex={-1} className="text-sm font-semibold focus-visible:ring-2 focus-visible:ring-primary/40">额度配置</h2>
            <p className="t-caption mt-1">正在加载设置…</p>
          </header>
        )}
        {!settings.loading && !settings.error && !app && (
          <header>
            <h2 tabIndex={-1} className="text-sm font-semibold focus-visible:ring-2 focus-visible:ring-primary/40">额度配置</h2>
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
            onRemoteUpdated={() => quota.refresh(!isReadOnly)}
          />
        )}
      </section>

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
              <Button
                variant="surface"
                size="md"
                onClick={() => setConfirmRemoveHistorical(null)}
              >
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
  const [aliyunLabel, setAliyunLabel] = useState(app.aliyunQuota?.label ?? "");
  const [aliyunAccessKeyId, setAliyunAccessKeyId] = useState("");
  const [aliyunAccessKeySecret, setAliyunAccessKeySecret] = useState("");
  const [aliyunRemoval, setAliyunRemoval] = useState(false);
  const [stableMinHeight, setStableMinHeight] = useState<number | null>(null);
  const remoteConfigCacheRef = useRef<Map<string, RemoteQuotaConfig>>(new Map());
  const lastDisplayedConfigRef = useRef<RemoteQuotaConfig | null>(null);
  const configBodyRef = useRef<HTMLDivElement>(null);

  const isRemote = targetDevice !== "local";
  const activeDeviceLabel =
    targetDevice === "local"
      ? "本机"
      : (remoteDevices.find((d) => d.id === targetDevice)?.label ?? targetDevice);

  useEffect(() => {
    const onResize = () => setStableMinHeight(null);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  useEffect(() => {
    if (!remoteSaving && targetDevice !== "local" && !remoteDevices.some((d) => d.id === targetDevice)) {
      setTargetDevice("local");
    }
  }, [targetDevice, remoteDevices, remoteSaving]);

  useEffect(() => {
    setDefaultKey("");
    setEditing(null);
    setKimiRemoval(null);
    setAliyunAccessKeyId("");
    setAliyunAccessKeySecret("");
    setAliyunRemoval(false);
    if (targetDevice === "local") {
      setAliyunLabel(app.aliyunQuota?.label ?? "");
      setRemoteConfig(null);
      setRemoteError(null);
      setRemoteLoading(false);
      return;
    }
    const cached = remoteConfigCacheRef.current.get(targetDevice) ?? null;
    if (cached) {
      setRemoteConfig(cached);
    }
    const controller = new AbortController();
    setRemoteLoading(true);
    setRemoteError(null);
    fetchRemoteQuotaConfig(targetDevice, controller.signal)
      .then((cfg) => {
        if (!controller.signal.aborted) {
          remoteConfigCacheRef.current.set(targetDevice, cfg);
          setRemoteConfig(cfg);
          setAliyunLabel(cfg.aliyunQuota?.label ?? "");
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
        setRemoteConfig(cached);
        setRemoteLoading(false);
      });
    return () => controller.abort();
  }, [targetDevice]);

  const activeConfig: RemoteQuotaConfig | null = isRemote ? remoteConfig : app;
  if (activeConfig) {
    lastDisplayedConfigRef.current = activeConfig;
  }
  const renderedConfig: RemoteQuotaConfig | null =
    activeConfig ?? (isRemote && remoteLoading ? (lastDisplayedConfigRef.current ?? app) : null);
  const isTransitioningDevice = isRemote && remoteLoading && !remoteConfig;
  const effectiveDisabled = disabled || remoteLoading || remoteSaving || !activeConfig;
  const named = renderedConfig?.kimiQuotaAccounts.find((account) => account.accountKey === editing);
  const supportsRemoteDisplay =
    !isRemote || !remoteConfig || Array.isArray(remoteConfig.hiddenQuotaTools);
  const displayTools = isRemote
    ? (remoteConfig?.quotaTools ?? (isTransitioningDevice ? (renderedConfig?.quotaTools ?? quotaTools) : []))
    : quotaTools;
  const displayOmpAccounts = isRemote
    ? (remoteConfig?.ompAccounts ?? (isTransitioningDevice ? (renderedConfig?.ompAccounts ?? ompAccounts) : []))
    : ompAccounts;
  const hiddenTools = (isRemote ? renderedConfig?.hiddenQuotaTools : app.hiddenQuotaTools) ?? [];
  const hiddenCards = (isRemote ? renderedConfig?.hiddenQuotaCards : app.hiddenQuotaCards) ?? [];

  const saveForTarget: SaveSettings = useCallback(
    async (patch, refresh = true) => {
      if (!isRemote) {
        return save(patch, refresh);
      }
      setRemoteSaving(true);
      setRemoteError(null);
      try {
        const updated = await saveRemoteQuotaConfig(targetDevice, patch as Record<string, unknown>);
        remoteConfigCacheRef.current.set(targetDevice, updated);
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

  async function saveAliyun(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const label = aliyunLabel.trim();
    const accessKeyId = aliyunAccessKeyId.trim();
    const accessKeySecret = aliyunAccessKeySecret.trim();
    setAliyunAccessKeyId("");
    setAliyunAccessKeySecret("");
    const aliyunConfigured = Boolean(renderedConfig?.aliyunQuota?.configured);
    if (!aliyunConfigured && (!accessKeyId || !accessKeySecret)) {
      return;
    }
    const payload: { label?: string; accessKeyId?: string; accessKeySecret?: string } = { label };
    if (accessKeyId) payload.accessKeyId = accessKeyId;
    if (accessKeySecret) payload.accessKeySecret = accessKeySecret;
    await saveForTarget({ aliyunQuota: payload });
  }

  async function clearAliyun() {
    setAliyunLabel("");
    setAliyunAccessKeyId("");
    setAliyunAccessKeySecret("");
    await saveForTarget({ clearAliyunQuota: true });
  }

  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-start justify-between gap-3 border-b border-border/50 pb-3.5">
        <div className="min-w-0">
          <h2 tabIndex={-1} className="text-sm font-semibold focus-visible:ring-2 focus-visible:ring-primary/40">额度配置</h2>
          <p className="t-caption mt-0.5">
            支持按设备分别配置 Codex OAuth、agy CLI 兜底、阿里云百炼与 Kimi API 密钥；密钥仅保存在对应设备本地，不会回传显示。
          </p>
        </div>
        {remoteDevices.length > 0 && (
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <span className="t-caption whitespace-nowrap">配置设备</span>
            <SegmentedTabs
              value={targetDevice}
              onChange={(next) => {
                if (remoteSaving || next === targetDevice) return;
                const currentHeight = configBodyRef.current?.offsetHeight ?? 0;
                if (currentHeight > 0) {
                  setStableMinHeight((prev) => Math.max(prev ?? 0, currentHeight));
                }
                setDefaultKey("");
                setRemoteConfig(next === "local" ? null : (remoteConfigCacheRef.current.get(next) ?? null));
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

      <div
        ref={configBodyRef}
        aria-busy={isRemote && remoteLoading}
        style={stableMinHeight ? { minHeight: `${stableMinHeight}px` } : undefined}
        className="space-y-4"
      >
        {isRemote && (
          <p className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
            <span>
              当前正在配置远端设备 <strong className="text-foreground">{activeDeviceLabel}</strong> 的额度采集选项
            </span>
            {remoteLoading && (
              <span role="status" className="t-caption text-primary">
                正在读取配置…
              </span>
            )}
          </p>
        )}
        {remoteError && (
          <p role="alert" className="rounded-md border border-warning/35 bg-warning/10 px-3 py-2 text-xs text-warning">
            {remoteError}
          </p>
        )}

        {renderedConfig && (
          <div
            className={`tp-qconfig-container transition-opacity duration-150 ${
              isRemote && remoteLoading ? "opacity-60" : ""
            }`}
          >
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
                        checked={renderedConfig.codexQuotaOauth}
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
                        checked={Boolean(renderedConfig.enableAgyCliQuota)}
                        disabled={effectiveDisabled}
                        onCheckedChange={(checked) => void saveForTarget({ enableAgyCliQuota: checked })}
                      />
                    }
                  />
                </div>

                <section
                  className="space-y-2.5 border-t border-border/50 pt-3.5"
                  aria-label="阿里云百炼余额配置"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-[11px] font-semibold tracking-[0.04em] text-muted-foreground">
                      阿里云百炼余额（{activeDeviceLabel}）
                    </h3>
                    <HoverCard
                      widthClassName="w-[320px] max-w-[90vw]"
                      trigger={
                        <span
                          tabIndex={0}
                          className="cursor-default rounded bg-secondary px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-primary/40"
                        >
                          RAM 权限说明
                        </span>
                      }
                      content={
                        <div className="space-y-1.5 text-[11px] leading-relaxed text-muted-foreground">
                          <p>
                            请使用阿里云只读 RAM 子用户 AccessKey，切勿使用主账号密钥。支持授予系统策略{" "}
                            <code className="font-mono text-foreground">AliyunBSSReadOnlyAccess</code>{" "}
                            或最小只读策略：
                          </p>
                          <p className="font-mono text-[10.5px] text-foreground">
                            bss:DescribeAcccount（三个 c）· bss:DescribeCoupons
                          </p>
                          <p>仅向 business.aliyuncs.com 发送只读签名请求，不会回传明文 Secret。</p>
                        </div>
                      }
                    />
                  </div>
                  <p className="t-caption">
                    {renderedConfig.aliyunQuota?.configured
                      ? `已配置只读凭据（${renderedConfig.aliyunQuota.accessKeyIdMasked || "已保存"}），将在额度页以单卡片展示可用额度与代金券余额。`
                      : "未配置时不显示卡片；填入只读 RAM AccessKey 后将直连费用中心 BssOpenApi 查询可用额度与代金券余额。"}
                  </p>
                  <form className="space-y-2" onSubmit={saveAliyun}>
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      <Input
                        inputSize="lg"
                        aria-label="阿里云百炼显示名称"
                        type="text"
                        autoComplete="off"
                        placeholder="显示名称（默认：阿里云百炼）"
                        value={aliyunLabel}
                        onChange={(event) => setAliyunLabel(event.target.value)}
                        disabled={effectiveDisabled}
                      />
                      <Input
                        inputSize="lg"
                        aria-label="阿里云 AccessKey ID"
                        type="text"
                        autoComplete="off"
                        spellCheck={false}
                        placeholder={
                          renderedConfig.aliyunQuota?.configured
                            ? `留空保持 ${renderedConfig.aliyunQuota.accessKeyIdMasked}`
                            : "AccessKey ID（LTAI 开头）"
                        }
                        value={aliyunAccessKeyId}
                        onChange={(event) => setAliyunAccessKeyId(event.target.value)}
                        disabled={effectiveDisabled}
                      />
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <Input
                        inputSize="lg"
                        aria-label="阿里云 AccessKey Secret"
                        type="password"
                        autoComplete="off"
                        spellCheck={false}
                        placeholder={
                          renderedConfig.aliyunQuota?.configured
                            ? "留空保持已保存的 AccessKey Secret"
                            : "输入只读 RAM AccessKey Secret"
                        }
                        value={aliyunAccessKeySecret}
                        onChange={(event) => setAliyunAccessKeySecret(event.target.value)}
                        className="min-w-[200px] flex-1"
                        disabled={effectiveDisabled}
                      />
                      <Button
                        variant="primary"
                        size="lg"
                        type="submit"
                        disabled={
                          effectiveDisabled ||
                          (!renderedConfig.aliyunQuota?.configured &&
                            (!aliyunAccessKeyId.trim() || !aliyunAccessKeySecret.trim()))
                        }
                      >
                        保存凭据
                      </Button>
                      {renderedConfig.aliyunQuota?.configured && (
                        <Button
                          variant="surface"
                          size="lg"
                          type="button"
                          disabled={effectiveDisabled}
                          onClick={() => setAliyunRemoval(true)}
                        >
                          清除
                        </Button>
                      )}
                    </div>
                  </form>
                </section>
              </div>

              <div className="tp-qconfig-col-right space-y-3">
                <h3 className="text-[11px] font-semibold tracking-[0.04em] text-muted-foreground">
                  Kimi Code 账号与密钥（{activeDeviceLabel}）
                </h3>
                <form className="space-y-2 border-b border-border/50 pb-3.5" onSubmit={saveDefault}>
                  <div className="space-y-0.5">
                    <div className="text-xs font-medium text-foreground">默认账号</div>
                    <p className="t-caption">
                      {renderedConfig.hasKimiApiKey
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
                    {renderedConfig.hasKimiApiKey && (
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
                  {renderedConfig.kimiQuotaAccounts.length > 0 && (
                    <ul className="divide-y divide-border/50 border-t border-border/50">
                      {renderedConfig.kimiQuotaAccounts.map((account) => (
                        <li
                          key={account.accountKey}
                          className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs"
                        >
                          <span className="flex min-w-0 items-baseline gap-1.5">
                            <strong className="shrink-0">{account.label}</strong>
                            <span className="inline-flex min-w-0 items-baseline gap-1 font-mono text-muted-foreground">
                              <MiddleTruncate text={account.accountKey} maxChars={24} className="min-w-0" />
                              <span className="shrink-0">
                                · {account.hasApiKey ? "已设置密钥" : "未设置密钥"}
                              </span>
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
                    existing={renderedConfig.kimiQuotaAccounts}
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
      </div>
      {aliyunRemoval && (
        <Modal
          labelledBy="aliyun-removal-title"
          describedBy="aliyun-removal-description"
          widthClassName="max-w-[420px]"
          panelClassName="space-y-4 p-5"
          onClose={() => setAliyunRemoval(false)}
        >
          <h2 id="aliyun-removal-title" className="text-sm font-semibold">
            清除阿里云百炼余额凭据
          </h2>
          <p id="aliyun-removal-description" className="break-all text-xs leading-relaxed text-muted-foreground">
            将清除「{activeDeviceLabel}」上保存的阿里云 RAM AccessKey ID 与 Secret，并停止查询阿里云余额。如需恢复，重新填写凭据即可。
          </p>
          <div className="flex justify-end gap-2">
            <Button variant="surface" onClick={() => setAliyunRemoval(false)}>取消</Button>
            <Button
              variant="primary"
              disabled={effectiveDisabled}
              onClick={() => {
                setAliyunRemoval(false);
                void clearAliyun();
              }}
            >
              确认清除
            </Button>
          </div>
        </Modal>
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
  if (tool.provider === "aliyun") return "尚未配置阿里云只读 AccessKey。";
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
