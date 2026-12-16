import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import { Button } from "../Button";
import { SingleSelect } from "../FilterDropdown";
import { HoverCard } from "../HoverCard";
import { IconClose } from "../Icons";
import { PlanTierBadge } from "../PlanTierBadge";
import { ProviderMark } from "../ProviderMark";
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

export function QuotaDetails({
  data,
  provider,
  initialWindowKind,
  onWindowChange,
  onClose,
}: {
  data: QuotaSnapshot;
  provider: ProviderQuota;
  initialWindowKind?: string | null;
  onWindowChange?: (windowKind: string | null) => void;
  onClose: () => void;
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
  const hours: QuotaHours = range === "6" ? 6 : range === "24" ? 24 : range === "168" ? 168 : 720;

  const deviceId = provider.device || "local";
  const sampleCacheKey = `${deviceId}|${provider.provider}|${provider.accountKey}|${selected?.value ?? ""}|${hours}`;
  const cachedSamples = quotaSamplesCache.get(sampleCacheKey) ?? null;
  const loadSamples = useCallback(
    async (signal: AbortSignal) => {
      if (!selected?.value) return { samples: [], fetchedAt: Date.now() };
      const samples = await fetchQuotaSamples(
        { provider: provider.provider, accountKey: provider.accountKey, window: selected.value },
        hours,
        signal,
        { device: deviceId },
      );
      samples.sort((a, b) => Date.parse(a.sampledAt) - Date.parse(b.sampledAt));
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
  const changeEvents = useMemo(() => deriveChangeEvents(rawSamples ?? []), [rawSamples]);
  const summary = useMemo(
    () => (rawSamples ? summarizeQuotaSamples(rawSamples, changeEvents) : null),
    [rawSamples, changeEvents],
  );

  return (
    <section
      id="quota-account-details"
      className="tp-well space-y-4 p-4"
      aria-label={`${provider.label}额度变化趋势`}
    >
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-border/50 pb-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <ProviderMark tool={provider.tool} size={17} />
          <h2 className="text-sm font-semibold text-foreground">{provider.label} · 变化趋势</h2>
          <PlanTierBadge tool={provider.tool} planType={provider.planType} />
          {isHistorical ? (
            <span className="rounded-full bg-foreground/[0.06] px-2 py-0.5 text-[10.5px] font-medium text-muted-foreground">
              {provider.accountState === "switched" ? "已切换 · 只读历史" : "历史缓存"}
            </span>
          ) : null}
          <DeviceBadge provider={provider} />
          <HoverCard
            className="inline-flex"
            widthClassName="w-[300px] max-w-[90vw]"
            trigger={
              <span
                tabIndex={0}
                className="cursor-default truncate rounded bg-secondary px-1.5 py-0.5 font-mono text-[10.5px] text-muted-foreground outline-none hover:text-foreground focus-visible:text-foreground focus-visible:ring-2 focus-visible:ring-primary/40"
              >
                {provider.accountKey.length > 18
                  ? `${provider.accountKey.slice(0, 8)}…${provider.accountKey.slice(-6)}`
                  : provider.accountKey}
              </span>
            }
            content={
              <dl className="num grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-[11px]">
                <dt className="text-muted-foreground">账号标识</dt>
                <dd className="break-all text-right font-mono text-foreground">{provider.accountKey}</dd>
                <dt className="text-muted-foreground">当前设备</dt>
                <dd className="text-right text-foreground">{provider.deviceLabel || deviceId}</dd>
              </dl>
            }
          />
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {selected && windows.length > 1 ? (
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
          ) : null}
          <Button variant="surface" size="md" onClick={onClose} title="收起变化趋势面板">
            <IconClose size={12} />
            <span>收起</span>
          </Button>
        </div>
      </header>

      {!selected ? <p className="t-caption">没有可查看的额度窗口。</p> : null}

      {selected ? (
        <Fragment key={`${deviceId}:${selected.value}`}>
          <QuotaTrendPanel
            metric={metric}
            onMetricChange={setMetric}
            range={range}
            onRangeChange={setRange}
            hours={hours}
            samples={rawSamples}
            fetchedAt={samplesReq.data?.fetchedAt ?? null}
            summary={summary}
            loading={samplesReq.loading}
            error={samplesReq.error}
            retry={samplesReq.retry}
          />

          <QuotaChangeRecordsDisclosure samples={rawSamples ?? []} changeEvents={changeEvents} />
        </Fragment>
      ) : null}
    </section>
  );
}
