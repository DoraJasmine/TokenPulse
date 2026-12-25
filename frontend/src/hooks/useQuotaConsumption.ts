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
  tools?: string[];
  revision?: string;
}

interface CachedConsumption {
  items: QuotaConsumptionItem[];
  filteredByTools: boolean;
}

const consumptionCache = new Map<string, CachedConsumption>();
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
  filteredByTools: boolean;
  hiddenQuotaCards: string[];
  animate: boolean;
  updating: boolean;
  error: boolean;
} {
  const toolsKey = useMemo(
    () => (params.tools ?? []).filter(Boolean).slice().sort().join(","),
    [params.tools],
  );
  // Precedence: explicit `day` drill-down overrides custom `from`/`to` and parent `range`.
  const resolved = useMemo(() => {
    const tools = toolsKey ? toolsKey.split(",") : undefined;
    if (params.day) {
      return {
        device: params.device,
        day: params.day,
        range: undefined,
        from: undefined,
        to: undefined,
        tools,
      };
    }
    return {
      device: params.device,
      day: undefined,
      range: params.range && params.range !== "custom" ? params.range : undefined,
      from: params.from ?? undefined,
      to: params.to ?? undefined,
      tools,
    };
  }, [params.device, params.day, params.range, params.from, params.to, toolsKey]);

  const queryKey = JSON.stringify([
    params.boundary,
    resolved.device,
    resolved.range ?? "",
    resolved.day ?? "",
    resolved.from ?? null,
    resolved.to ?? null,
    toolsKey,
  ]);
  const [state, setState] = useState(() => {
    const cached = consumptionCache.get(queryKey);
    return {
      key: queryKey,
      boundary: params.boundary,
      items: cached?.items ?? [],
      filteredByTools: cached?.filteredByTools ?? Boolean(toolsKey),
      animate: false,
    };
  });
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
        const filteredByTools = Boolean(res.filteredByTools ?? toolsKey);
        consumptionCache.delete(queryKey);
        consumptionCache.set(queryKey, { items: next, filteredByTools });
        while (consumptionCache.size > MAX_CONSUMPTION_CACHE) {
          const oldest = consumptionCache.keys().next().value;
          if (oldest === undefined) break;
          consumptionCache.delete(oldest);
        }
        params.commitAux(controller.signal, () => {
          if (controller.signal.aborted || seq !== requestSeq.current) return;
          window.clearTimeout(hint);
          const visible = !document.hidden;
          setState((previous) => ({
            key: queryKey,
            boundary: params.boundary,
            items: next,
            filteredByTools,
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

  const sameBoundary = state.boundary === params.boundary;
  const matched = sameBoundary && state.key === queryKey;
  const cached = matched ? undefined : consumptionCache.get(queryKey);
  return {
    items: matched
      ? state.items
      : (cached?.items ?? (sameBoundary ? state.items : [])),
    filteredByTools: matched
      ? state.filteredByTools
      : (cached?.filteredByTools ??
        (sameBoundary ? state.filteredByTools : Boolean(toolsKey))),
    hiddenQuotaCards,
    animate: matched ? state.animate : false,
    updating: (matched ? updating : !cached) && !error,
    error,
  };
}
