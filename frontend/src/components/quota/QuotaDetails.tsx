import { useCallback, useEffect, useMemo, useState } from "react";
import { Button } from "../Button";
import { SingleSelect } from "../FilterDropdown";
import { HoverCard } from "../HoverCard";
import { IconCheck, IconClose, IconCopy } from "../Icons";
import { MiddleTruncate } from "../MiddleTruncate";
import { PlanTierBadge } from "../PlanTierBadge";
import { ProviderMark } from "../ProviderMark";
import { SegmentedTabs } from "../SegmentedControl";
import { toast } from "../Toast";
import {
  fetchQuotaSamples,
  isHistoricalProvider,
  type ProviderQuota,
  type QuotaHours,
  type QuotaSnapshot,
} from "../../lib/quota";
import { deriveChangeEvents, summarizeQuotaSamples } from "../../lib/quotaTrend";
import { QuotaChangeRecordsDisclosure } from "./QuotaRecordsSection";
import {
  DeviceBadge,
  METRIC_MODES,
  quotaDetailWindows,
  quotaSamplesCache,
  rememberQuotaEntry,
  trackQuotaSamplesMount,
  TREND_RANGES,
  useQuotaRequest,
} from "./quotaShared";
import { QuotaTrendPanel } from "./QuotaTrendPanel";

/** Compact range labels for the single-row card toolbar (same values as TREND_RANGES). */
const RANGE_TABS: readonly { value: (typeof TREND_RANGES)[number]["value"]; label: string }[] = [
  { value: "6", label: "6h" },
  { value: "24", label: "24h" },
  { value: "168", label: "7 天" },
  { value: "720", label: "30 天" },
];

export function QuotaDetails({
  data,
  provider,
  initialWindowKind,
  onWindowChange,
  onClose,
  embedded = false,
}: {
  data: QuotaSnapshot;
  provider: ProviderQuota;
  initialWindowKind?: string | null;
  onWindowChange?: (windowKind: string | null) => void;
  onClose: () => void;
  embedded?: boolean;
}) {
  useEffect(() => trackQuotaSamplesMount(), []);

  const [selection, setSelection] = useState<string | null>(initialWindowKind ?? null);
  useEffect(() => {
    if (initialWindowKind) {
      setSelection(initialWindowKind);
    }
  }, [initialWindowKind]);

  const windows = quotaDetailWindows(provider);
  const selected = windows.find((item) => item.value === selection) ?? windows[0];
  const isHistorical = isHistoricalProvider(provider);

  const [range, setRange] = useState<(typeof TREND_RANGES)[number]["value"]>("24");
  const [metric, setMetric] = useState<(typeof METRIC_MODES)[number]["value"]>("remaining");
  const [recordsOpen, setRecordsOpen] = useState(false);
  const [copiedKey, setCopiedKey] = useState(false);
  const hours: QuotaHours = range === "6" ? 6 : range === "24" ? 24 : range === "168" ? 168 : 720;

  const deviceId = provider.device || "local";
  const sampleCacheKey = `${deviceId}|${provider.provider}|${provider.accountKey}|${selected?.value ?? ""}|${hours}`;
  const cachedSamples = quotaSamplesCache.get(sampleCacheKey) ?? null;
  const loadSamples = useCallback(
    async (signal: AbortSignal) => {
      if (!selected?.value) return { samples: [], fetchedAt: Date.now() };
      const raw = await fetchQuotaSamples(
        { provider: provider.provider, accountKey: provider.accountKey, window: selected.value },
        hours,
        signal,
        { device: deviceId },
      );
      const samples = raw
        .filter((s) => {
          const t = Date.parse(s.sampledAt);
          return Number.isFinite(t) && t > 0 && Number.isFinite(s.usedPercent) && s.usedPercent >= 0;
        })
        .sort((a, b) => Date.parse(a.sampledAt) - Date.parse(b.sampledAt));
      const entry = { samples, fetchedAt: Date.now() };
      if (!signal.aborted) rememberQuotaEntry(quotaSamplesCache, sampleCacheKey, entry, 24);
      return entry;
    },
    [provider.provider, provider.accountKey, selected?.value, deviceId, hours, sampleCacheKey],
  );
  const samplesReq = useQuotaRequest(
    loadSamples,
    "加载额度采样失败。",
    data.fetchedAt,
    sampleCacheKey,
    cachedSamples,
  );

  const rawSamples = samplesReq.data?.samples ?? null;
  const changeEvents = useMemo(
    () => deriveChangeEvents(rawSamples ?? [], selected?.value),
    [rawSamples, selected?.value],
  );
  const summary = useMemo(
    () => (rawSamples ? summarizeQuotaSamples(rawSamples, changeEvents, selected?.value) : null),
    [rawSamples, changeEvents, selected?.value],
  );

  const handleCopyAccountKey = () => {
    navigator.clipboard
      ?.writeText(provider.accountKey)
      .then(() => {
        setCopiedKey(true);
        toast.success("已复制账号标识", { id: "quota-copy-account-key" });
        window.setTimeout(() => setCopiedKey(false), 1600);
      })
      .catch(() => {});
  };

  return (
    <section
      id="quota-account-details"
      className={
        embedded
          ? "tp-qdetail page-enter border-t border-border/50 px-5 py-4"
          : "tp-well tp-qdetail page-enter p-4"
      }
      aria-label={`${provider.label}额度变化趋势`}
    >
      {/* One toolbar row: identity on the left, every view control + collapse on the right. */}
      <header className="tp-qdetail-head">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <ProviderMark tool={provider.tool} size={16} />
          <h2 className="flex items-baseline gap-1.5 whitespace-nowrap text-[13px] font-semibold text-foreground">
            {provider.label}
            <span className="font-normal text-muted-foreground">额度趋势</span>
          </h2>
          <PlanTierBadge tool={provider.tool} planType={provider.planType} />
          {isHistorical ? (
            <span className="rounded-full bg-foreground/[0.06] px-2 py-0.5 text-[10.5px] font-medium text-muted-foreground">
              {provider.accountState === "switched" ? "已切换 · 只读历史" : "历史缓存"}
            </span>
          ) : null}
          <DeviceBadge provider={provider} />
          <HoverCard
            className="inline-flex min-w-0"
            widthClassName="w-[300px] max-w-[90vw]"
            trigger={
              <button
                type="button"
                onClick={handleCopyAccountKey}
                aria-label={copiedKey ? "已复制账号标识" : `复制账号标识 ${provider.accountKey}`}
                className="inline-flex max-w-[180px] items-center gap-1 rounded px-1.5 py-0.5 font-mono text-[10.5px] text-muted-foreground outline-none transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:text-foreground focus-visible:ring-2 focus-visible:ring-primary/40"
              >
                <MiddleTruncate text={provider.accountKey} maxChars={18} className="min-w-0" />
                {copiedKey ? (
                  <IconCheck size={10} className="shrink-0 text-success" />
                ) : (
                  <IconCopy size={10} className="shrink-0 opacity-65" />
                )}
              </button>
            }
            content={
              <dl className="num grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-[11px]">
                <dt className="text-muted-foreground">账号标识</dt>
                <dd className="break-all text-right font-mono text-foreground">{provider.accountKey}</dd>
                <dt className="text-muted-foreground">当前设备</dt>
                <dd className="text-right text-foreground">{provider.deviceLabel || deviceId}</dd>
                <dt className="text-muted-foreground">操作</dt>
                <dd className="text-right text-primary">{copiedKey ? "已复制到剪贴板" : "点击标识一键复制"}</dd>
              </dl>
            }
          />
        </div>

        <div className="tp-qdetail-controls">
          {selected && windows.length > 1 ? (
            <SingleSelect
              ariaLabel="额度窗口"
              value={selected.value}
              onChange={(next) => {
                setSelection(next);
                onWindowChange?.(next);
              }}
              options={windows}
              className="min-w-[112px]"
              align="right"
            />
          ) : null}
          {selected ? (
            <>
              <SegmentedTabs
                ariaLabel="显示比例"
                value={metric}
                onChange={setMetric}
                options={METRIC_MODES}
              />
              <SegmentedTabs ariaLabel="时间范围" value={range} onChange={setRange} options={RANGE_TABS} />
            </>
          ) : null}
          <span className="mx-0.5 hidden h-4 w-px bg-border sm:block" aria-hidden="true" />
          <Button variant="ghost" size="md" onClick={onClose} title="收起变化趋势面板">
            <IconClose size={12} />
            <span>收起</span>
          </Button>
        </div>
      </header>

      {!selected ? <p className="t-caption pt-4">没有可查看的额度窗口。</p> : null}

      {selected ? (
        <div
          aria-busy={samplesReq.refreshing}
          className={samplesReq.refreshing && rawSamples ? "opacity-70 transition-opacity duration-150" : undefined}
        >
          <QuotaTrendPanel
            windowKind={selected?.value}
            metric={metric}
            hours={hours}
            samples={rawSamples}
            fetchedAt={samplesReq.data?.fetchedAt ?? null}
            summary={summary}
            changeEvents={changeEvents}
            recordsOpen={recordsOpen}
            onToggleRecords={() => setRecordsOpen((v) => !v)}
            loading={samplesReq.loading}
            error={samplesReq.error}
            retry={samplesReq.retry}
          />

          <QuotaChangeRecordsDisclosure
            samples={rawSamples ?? []}
            changeEvents={changeEvents}
            open={recordsOpen}
            onClose={() => setRecordsOpen(false)}
          />
        </div>
      ) : null}
    </section>
  );
}
