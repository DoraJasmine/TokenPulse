import { useEffect, useState } from "react";
import { clampQuotaPercent, fetchQuotaSamples, type QuotaSample } from "../../lib/quota";
import { resolveQuotaLevel } from "../../lib/quotaPresentation";
import { quotaSamplesCache, rememberQuotaEntry } from "./quotaShared";

interface QuotaMicroSparklineProps {
  provider: string;
  accountKey: string;
  windowKind: string;
  device: string;
  usedPercent: number;
  expired?: boolean;
  revision?: string;
}

const SPARK_W = 54;
const SPARK_H = 18;
const MAX_POINTS = 16;

function downsampleRemaining(samples: readonly QuotaSample[]): number[] {
  if (samples.length < 2) return [];
  const sorted = [...samples].sort(
    (a, b) => Date.parse(a.sampledAt) - Date.parse(b.sampledAt),
  );
  const vals = sorted.map((s) => Math.max(0, 100 - clampQuotaPercent(s.usedPercent)));
  if (vals.length <= MAX_POINTS) return vals;
  const out: number[] = [];
  for (let i = 0; i < MAX_POINTS; i++) {
    const idx = Math.round((i * (vals.length - 1)) / (MAX_POINTS - 1));
    out.push(vals[idx]!);
  }
  return out;
}

const inFlightSparkline = new Map<string, Promise<QuotaSample[]>>();
let sparklineActiveCount = 0;
const SPARKLINE_MAX_CONCURRENT = 4;
const sparklineWaiters: Array<() => void> = [];

function scheduleSparklineFetch<T>(task: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const start = () => {
      sparklineActiveCount += 1;
      task()
        .then(resolve, reject)
        .finally(() => {
          sparklineActiveCount = Math.max(0, sparklineActiveCount - 1);
          const next = sparklineWaiters.shift();
          next?.();
        });
    };
    if (sparklineActiveCount < SPARKLINE_MAX_CONCURRENT) {
      start();
    } else {
      sparklineWaiters.push(start);
    }
  });
}

/**
 * Compact 54x18 inline 24h remaining-quota sparkline for Direction A cards.
 * Shares `quotaSamplesCache` with `QuotaDetails` so opening full trend is instantaneous.
 */
export function QuotaMicroSparkline({
  provider,
  accountKey,
  windowKind,
  device,
  usedPercent,
  expired = false,
  revision,
}: QuotaMicroSparklineProps) {
  const cacheKey = `${device}|${provider}|${accountKey}|${windowKind}|24`;
  const [samples, setSamples] = useState<QuotaSample[] | null>(
    () => quotaSamplesCache.get(cacheKey)?.samples ?? null,
  );

  useEffect(() => {
    const cached = quotaSamplesCache.get(cacheKey);
    const matchesRevision = cached ? cached.revision === revision : false;
    if (cached) {
      setSamples(cached.samples);
      if (matchesRevision && Date.now() - cached.fetchedAt < 55_000) return;
    } else {
      // Clear stale line from previous window immediately while the new key loads.
      setSamples(null);
    }

    let cancelled = false;
    const reqKey = `${cacheKey}|${revision ?? ""}`;
    let pending = inFlightSparkline.get(reqKey);
    if (!pending) {
      pending = scheduleSparklineFetch(() =>
        fetchQuotaSamples(
          { provider, accountKey, window: windowKind },
          24,
          new AbortController().signal,
          { device },
        ).then((list) => {
          list.sort((a, b) => Date.parse(a.sampledAt) - Date.parse(b.sampledAt));
          rememberQuotaEntry(
            quotaSamplesCache,
            cacheKey,
            { samples: list, fetchedAt: Date.now(), revision },
            48,
          );
          return list;
        }),
      ).finally(() => {
        inFlightSparkline.delete(reqKey);
      });
      inFlightSparkline.set(reqKey, pending);
    }

    pending
      .then((list) => {
        if (!cancelled) setSamples(list);
      })
      .catch(() => {
        /* Sparkline is progressive enhancement; fail silently without noisy chrome */
      });
    return () => {
      cancelled = true;
    };
  }, [cacheKey, provider, accountKey, windowKind, device, revision]);

  if (!samples || samples.length < 2) return null;
  const pts = downsampleRemaining(samples);
  if (pts.length < 2) return null;

  const level = resolveQuotaLevel(usedPercent, expired);
  const stroke = expired
    ? "hsl(var(--muted-foreground) / 0.65)"
    : level === "bad"
      ? "hsl(var(--destructive))"
      : level === "warn"
        ? "hsl(var(--warning))"
        : "hsl(var(--success))";

  const coords = pts.map((v, i) => [
    2 + ((SPARK_W - 4) * i) / (pts.length - 1),
    SPARK_H - 2 - ((SPARK_H - 4) * Math.max(0, Math.min(100, v))) / 100,
  ] as const);

  const linePath = coords
    .map(([x, y], i) => `${i === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`)
    .join(" ");
  const last = coords[coords.length - 1]!;
  const first = coords[0]!;
  const areaPath = `${linePath} L${last[0].toFixed(1)},${SPARK_H} L${first[0].toFixed(1)},${SPARK_H} Z`;

  return (
    <svg
      width={SPARK_W}
      height={SPARK_H}
      viewBox={`0 0 ${SPARK_W} ${SPARK_H}`}
      aria-hidden="true"
      className="shrink-0 overflow-visible"
    >
      <path d={areaPath} fill={stroke} fillOpacity={0.12} />
      <path
        d={linePath}
        fill="none"
        stroke={stroke}
        strokeWidth={1.4}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <circle cx={last[0]} cy={last[1]} r={2} fill={stroke} />
    </svg>
  );
}
