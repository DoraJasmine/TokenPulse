import { useEffect, useMemo, useRef, useState } from "react";
import { fetchQuotaConsumption, type QuotaConsumptionItem } from "../lib/quota";
import { fetchSettings, registerHiddenCachePruner } from "../lib/api";

export interface QuotaConsumptionParams {
  boundary: string;
  commitAux: (signal: AbortSignal, commit: () => void) => void;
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
  animate: boolean;
  updating: boolean;
  error: boolean;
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
    params.boundary,
    resolved.device,
    resolved.range ?? "",
    resolved.day ?? "",
    resolved.from ?? null,
    resolved.to ?? null,
  ]);
  const [state, setState] = useState(() => ({
    key: queryKey,
    boundary: params.boundary,
    items: consumptionCache.get(queryKey) ?? [],
    animate: false,
  }));
  const requestSeq = useRef(0);
  const [updating, setUpdating] = useState(false);
  const [error, setError] = useState(false);
  const [hiddenQuotaCards, setHiddenQuotaCards] = useState<string[]>(() => cachedHiddenCards);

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
    const seq = ++requestSeq.current;
    const controller = new AbortController();
    setUpdating(false);
    setError(false);
    const hint = window.setTimeout(() => setUpdating(true), 500);
    fetchQuotaConsumption(resolved, controller.signal)
      .then((res) => {
        if (controller.signal.aborted || seq !== requestSeq.current) return;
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
        params.commitAux(controller.signal, () => {
          window.clearTimeout(hint);
          const visible = !document.hidden;
          setState((previous) => ({
            key: queryKey,
            boundary: params.boundary,
            items: next,
            animate: visible && previous.key !== queryKey && previous.boundary === params.boundary,
          }));
          setUpdating(false);
        });
      })
      .catch(() => {
        if (controller.signal.aborted || seq !== requestSeq.current) return;
        window.clearTimeout(hint);
        setUpdating(false);
        setError(true);
      });
    return () => {
      window.clearTimeout(hint);
      controller.abort();
    };
  }, [queryKey, resolved, params.revision, params.boundary, params.commitAux]);

  return {
    items: state.boundary === params.boundary ? state.items : [],
    hiddenQuotaCards,
    animate: state.animate,
    updating,
    error,
  };
}
