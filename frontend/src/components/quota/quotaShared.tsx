import { useEffect, useState } from "react";
import { Button } from "../Button";
import { HoverCard } from "../HoverCard";
import { IconMonitor, IconServer, IconTerminal } from "../Icons";
import { registerHiddenCachePruner } from "../../lib/api";
import { fmtFullTime } from "../../lib/format";
import { quotaError, quotaWindowLabel, type ProviderQuota, type QuotaSample } from "../../lib/quota";
import type { Currency } from "../../types";

export type MoneyDisplay = { currency: Currency; fxRate: number };
export type DetailRequest = {
  provider: string;
  accountKey: string;
  window: string;
  device: string;
  revision: string;
};

export const RECORD_PAGE = 20;
export const DETAIL_CELL = "whitespace-nowrap px-3 py-2 text-left";

export const TREND_RANGES = [
  { value: "6", label: "6 小时" },
  { value: "24", label: "24 小时" },
  { value: "168", label: "7 天" },
  { value: "720", label: "30 天" },
] as const;

export const METRIC_MODES = [
  { value: "remaining", label: "剩余比例" },
  { value: "used", label: "已用比例" },
] as const;

export const LOG_MODES = [
  { value: "changes", label: "仅看变化点" },
  { value: "all", label: "全部采样" },
] as const;

export const quotaSamplesCache = new Map<
  string,
  { samples: QuotaSample[]; fetchedAt: number; revision?: string }
>();

let quotaSamplesPrunerMounted = 0;

export function trackQuotaSamplesMount() {
  quotaSamplesPrunerMounted += 1;
  return () => {
    quotaSamplesPrunerMounted = Math.max(0, quotaSamplesPrunerMounted - 1);
  };
}

registerHiddenCachePruner(
  () => quotaSamplesPrunerMounted > 0,
  () => {
    quotaSamplesCache.clear();
  },
  true,
);

export function rememberQuotaEntry<T>(cache: Map<string, T>, key: string, value: T, limit: number) {
  cache.delete(key);
  cache.set(key, value);
  if (cache.size > limit) cache.delete(cache.keys().next().value!);
}

export function useQuotaRequest<T>(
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
  const fetching =
    state?.cacheKey !== cacheKey || state.load !== load || state.revision !== revision || state.attempt !== attempt;
  // Keep previous valid data visible while switching keys (e.g. 24h -> 7d) so panels don't collapse and jump scroll.
  const resolvedData =
    (state?.cacheKey === cacheKey ? state.data : null) ??
    initialData ??
    (fetching ? state?.data ?? null : null);
  return {
    data: resolvedData,
    error: fetching ? null : state.error,
    loading: fetching && resolvedData === null,
    refreshing: fetching,
    retry: () => setAttempt((value) => value + 1),
  };
}

export function dateLabel(iso: string | null) {
  const time = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(time) ? fmtFullTime(time) : "—";
}

export function durationLabel(startIso: string, endIso: string): string {
  const s = Date.parse(startIso);
  const e = Date.parse(endIso);
  if (!Number.isFinite(s) || !Number.isFinite(e) || e <= s) return "—";
  const mins = Math.round((e - s) / 60_000);
  if (mins < 60) return `${mins} 分钟`;
  const h = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem > 0 ? `${h} 小时 ${rem} 分` : `${h} 小时`;
}

export function QuotaLoadError({ message, retry }: { message: string; retry?: () => void }) {
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/35 bg-destructive/10 px-3 py-2 text-xs text-destructive"
    >
      <span>{message}</span>
      {retry && (
        <Button variant="surface" size="sm" onClick={retry}>
          重试
        </Button>
      )}
    </div>
  );
}

function DeviceChipIcon({ label }: { label: string }) {
  const lower = label.trim().toLowerCase();
  if (label === "本机" || lower === "local") {
    return <IconMonitor size={10} className="shrink-0 opacity-75" />;
  }
  if (lower.includes("wsl") || lower.includes("ubuntu") || lower.includes("arch") || lower.includes("debian")) {
    return <IconTerminal size={10} className="shrink-0 opacity-75" />;
  }
  return <IconServer size={10} className="shrink-0 opacity-75" />;
}

export function DeviceChip({ label, offline = false }: { label: string; offline?: boolean }) {
  const isLocal = label === "本机" || label.trim().toLowerCase() === "local";
  const text = isLocal ? "本机" : label;
  return (
    <span
      className="tp-device-chip"
      data-local={isLocal ? "true" : undefined}
      data-offline={offline ? "true" : undefined}
      title={text}
    >
      <DeviceChipIcon label={text} />
      <span className="max-w-[96px] truncate">{text}</span>
    </span>
  );
}

export function DeviceChipList({
  devices,
  sourceLabel,
  fetchedLabel,
  historical = false,
  className = "",
}: {
  devices: readonly string[];
  sourceLabel?: string | null;
  fetchedLabel?: string | null;
  historical?: boolean;
  className?: string;
}) {
  const uniqueDevices = Array.from(new Set(devices.filter(Boolean)));
  const visible = uniqueDevices.slice(0, 2);
  const overflow = uniqueDevices.length - visible.length;

  const trigger =
    uniqueDevices.length === 1 ? (
      <span
        tabIndex={0}
        title={uniqueDevices[0]}
        className={`inline-flex min-w-0 cursor-default items-center gap-1 rounded py-0.5 text-[11px] font-medium leading-4 outline-none focus-visible:ring-2 focus-visible:ring-primary/40 ${
          historical ? "text-muted-foreground/75" : "text-muted-foreground"
        }`}
      >
        <DeviceChipIcon label={uniqueDevices[0]!} />
        <span className="max-w-[96px] truncate">
          {uniqueDevices[0]!.trim().toLowerCase() === "local" ? "本机" : uniqueDevices[0]}
        </span>
      </span>
    ) : (
      <span
        tabIndex={0}
        className="inline-flex min-w-0 cursor-default items-center gap-1 rounded outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
      >
        {visible.map((dev, idx) => (
          <span
            key={dev}
            className={
              idx === 1
                ? "inline-flex [@container_acard_(max-width:320px)]:hidden [@container_qcard_(max-width:220px)]:hidden"
                : "inline-flex"
            }
          >
            <DeviceChip label={dev} offline={historical} />
          </span>
        ))}
        {overflow > 0 ? (
          <>
            <span className="inline-flex [@container_acard_(max-width:320px)]:hidden [@container_qcard_(max-width:220px)]:hidden">
              <span className="tp-device-chip num">+{overflow}</span>
            </span>
            <span className="hidden [@container_acard_(max-width:320px)]:inline-flex [@container_qcard_(max-width:220px)]:inline-flex">
              <span className="tp-device-chip num">+{overflow + 1}</span>
            </span>
          </>
        ) : uniqueDevices.length === 2 ? (
          <span className="hidden [@container_acard_(max-width:320px)]:inline-flex [@container_qcard_(max-width:220px)]:inline-flex">
            <span className="tp-device-chip num">+1</span>
          </span>
        ) : null}
      </span>
    );

  return (
    <HoverCard
      className={`relative z-[1] inline-flex shrink-0 ${className}`.trim()}
      widthClassName="w-[260px] max-w-[90vw]"
      trigger={trigger}
      content={
        <div className="num space-y-1.5 text-[11px]">
          <p className="leading-relaxed text-foreground">
            {uniqueDevices.length > 1
              ? `同一官方账号在 ${uniqueDevices.length} 台设备登录，共享此额度池。`
              : historical
                ? "历史切换账号的本机离线快照。"
                : "当前账号在此设备采集。"}
          </p>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 border-t border-border/50 pt-1.5">
            <dt className="text-muted-foreground">设备</dt>
            <dd className="break-words text-right text-foreground">{uniqueDevices.join(" / ")}</dd>
            {sourceLabel ? (
              <>
                <dt className="text-muted-foreground">来源</dt>
                <dd className="text-right text-foreground">{sourceLabel}</dd>
              </>
            ) : null}
            {fetchedLabel ? (
              <>
                <dt className="text-muted-foreground">上次采集</dt>
                <dd className="text-right text-foreground">{fetchedLabel}</dd>
              </>
            ) : null}
          </dl>
        </div>
      }
    />
  );
}

export function DeviceBadge({ provider }: { provider: ProviderQuota }) {
  const isRemote = provider.device && provider.device !== "local";
  const label = provider.deviceLabel || (isRemote ? provider.device : "本机") || "本机";
  return <DeviceChip label={label} />;
}

export function quotaDetailWindows(provider: ProviderQuota) {
  return provider.windows.map((window) => ({
    value: window.kind,
    label: quotaWindowLabel(window.kind, window.label),
  }));
}
