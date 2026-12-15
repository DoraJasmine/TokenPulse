import { useEffect, useMemo, useState } from "react";
import { fetchQuotaConsumption, type QuotaConsumptionItem } from "../lib/quota";
import { fetchSettings, registerHiddenCachePruner } from "../lib/api";

export interface QuotaConsumptionParams {
  device?: string;
  range?: string;
  day?: string | null;
  from?: number | null;
  to?: number | null;
  revision?: string;
}

const consumptionCache = new Map<string, QuotaConsumptionItem[]>();
const MAX_CONSUMPTION_CACHE = 24;
let cachedHiddenCards: string[] = [];
let hiddenCardsRevision: string | null = null;
let mountedCount = 0;

registerHiddenCachePruner(
  () => mountedCount > 0,
  () => {
    consumptionCache.clear();
  },
);

export function useQuotaConsumption(params: QuotaConsumptionParams): {
  items: QuotaConsumptionItem[];
  hiddenQuotaCards: string[];
  loading: boolean;
} {
  // Precedence: explicit `day` drill-down overrides custom `from`/`to` and parent `range`.
  const resolved = useMemo(() => {
    if (params.day) {
      return {
        device: params.device,
        day: params.day,
        range: undefined,
        from: undefined,
        to: undefined,
      };
    }
    return {
      device: params.device,
      day: undefined,
      range: params.range && params.range !== "custom" ? params.range : undefined,
      from: params.from ?? undefined,
      to: params.to ?? undefined,
    };
  }, [params.device, params.day, params.range, params.from, params.to]);

  const queryKey = JSON.stringify([
    resolved.device ?? "all",
    resolved.range ?? "",
    resolved.day ?? "",
    resolved.from ?? null,
    resolved.to ?? null,
  ]);
  const [state, setState] = useState<{ key: string; items: QuotaConsumptionItem[] }>(() => ({
    key: queryKey,
    items: consumptionCache.get(queryKey) ?? [],
  }));
  const [hiddenQuotaCards, setHiddenQuotaCards] = useState<string[]>(() => cachedHiddenCards);
  const [loading, setLoading] = useState<boolean>(() => !consumptionCache.has(queryKey));

  useEffect(() => {
    mountedCount += 1;
    return () => {
      mountedCount = Math.max(0, mountedCount - 1);
    };
  }, []);

  useEffect(() => {
    const rev = params.revision ?? "";
    if (hiddenCardsRevision === rev) return undefined;
    const controller = new AbortController();
    fetchSettings(controller.signal)
      .then((res) => {
        if (controller.signal.aborted) return;
        cachedHiddenCards = res.app?.hiddenQuotaCards ?? [];
        hiddenCardsRevision = rev;
        setHiddenQuotaCards(cachedHiddenCards);
      })
      .catch(() => {});
    return () => controller.abort();
  }, [params.revision]);

  useEffect(() => {
    const cached = consumptionCache.get(queryKey);
    if (cached) {
      setState({ key: queryKey, items: cached });
      setLoading(false);
    } else {
      setLoading(true);
    }
    const controller = new AbortController();
    fetchQuotaConsumption(resolved, controller.signal)
      .then((res) => {
        if (controller.signal.aborted) return;
        const next = res.items.filter(
          (item) =>
            item.status === "available" ||
            item.status === "reset" ||
            item.status === "insufficient" ||
            item.status === "no_samples",
        );
        consumptionCache.delete(queryKey);
        consumptionCache.set(queryKey, next);
        while (consumptionCache.size > MAX_CONSUMPTION_CACHE) {
          const oldest = consumptionCache.keys().next().value;
          if (oldest === undefined) break;
          consumptionCache.delete(oldest);
        }
        setState({ key: queryKey, items: next });
        setLoading(false);
      })
      .catch(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [queryKey, resolved, params.revision]);

  return {
    items: state.key === queryKey ? state.items : (consumptionCache.get(queryKey) ?? []),
    hiddenQuotaCards,
    loading,
  };
}
