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
  type CalibrationAction,
  type ProviderQuota,
  type QuotaDevice,
  type QuotaHours,
  type QuotaSnapshot,
  type QuotaToolOption,
} from "../../lib/quota";
import { deriveChangeEvents, summarizeQuotaSamples } from "../../lib/quotaTrend";
import { QuotaCalibrationSection } from "./QuotaCalibrationSection";
import { QuotaCapacityPanel } from "./QuotaCapacityPanel";
import { CalibrationHistoryDisclosure, QuotaChangeRecordsDisclosure } from "./QuotaRecordsSection";
import {
  DeviceBadge,
  METRIC_MODES,
  quotaDetailWindows,
  quotaSamplesCache,
  rememberQuotaEntry,
  trackQuotaSamplesMount,
  TREND_RANGES,
  useQuotaRequest,
  type MoneyDisplay,
} from "./quotaShared";
import { QuotaTrendPanel } from "./QuotaTrendPanel";

export function QuotaDetails({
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
  useEffect(() => trackQuotaSamplesMount(), []);

  const [selection, setSelection] = useState<string | null>(initialWindowKind ?? null);
  useEffect(() => {
    if (initialWindowKind) {
      setSelection(initialWindowKind);
    }
  }, [initialWindowKind]);

  const windows = quotaDetailWindows(data, provider);
  const selected = windows.find((item) => item.value === selection) ?? windows[0];
  const isLocal = !provider.device || provider.device === "local";
  const isHistorical = isHistoricalProvider(provider);
  const capacity = data.capacity[provider.accountKey]?.targets;
  const active = isLocal && !isHistorical
    ? data.activeCalibrations.find(
        (session) =>
          session.provider === provider.provider &&
          session.accountKey === provider.accountKey &&
          session.window === selected?.value,
      )
    : undefined;
  const liveWindow = provider.windows.find((window) => window.kind === selected?.value);
  const current =
    isLocal && !isHistorical && provider.available && provider.reason !== "stale" && Boolean(liveWindow);

  const scopeOptions = useMemo(() => {
    const out = [{ value: "all", label: "全部已同步设备" }];
    for (const d of devices) {
      out.push({ value: d.id, label: d.id === "local" ? "仅本机" : `仅 ${d.label}` });
    }
    return out;
  }, [devices]);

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
      className="tp-well space-y-5 p-5"
      aria-label={`${provider.label}额度详情`}
    >
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-border/50 pb-3.5">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <ProviderMark tool={provider.tool} size={17} />
          <h2 className="text-sm font-semibold text-foreground">{provider.label} · 变化趋势与额度测算</h2>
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
          <Button variant="surface" size="md" onClick={onClose} title="收起趋势与测算面板">
            <IconClose size={12} />
            <span>收起</span>
          </Button>
        </div>
      </header>

      {!selected ? <p className="t-caption">没有可查看的额度窗口。</p> : null}

      {selected ? (
        <Fragment key={`${deviceId}:${selected.value}`}>
          <div className="tp-qdetail-container">
            <div className="tp-qdetail-grid">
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

              <QuotaCapacityPanel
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
            </div>
          </div>

          <QuotaCalibrationSection
            provider={provider}
            selectedWindow={selected.value}
            isLocal={isLocal}
            hasCapacity={Boolean(capacity)}
            active={active}
            liveWindow={liveWindow}
            current={current}
            locked={locked}
            now={now}
            onCalibration={onCalibration}
          />

          <QuotaChangeRecordsDisclosure samples={rawSamples ?? []} changeEvents={changeEvents} />

          {isLocal ? (
            <CalibrationHistoryDisclosure
              provider={provider.provider}
              accountKey={provider.accountKey}
              window={selected.value}
              device="local"
              revision={data.fetchedAt}
            />
          ) : null}
        </Fragment>
      ) : null}
    </section>
  );
}
