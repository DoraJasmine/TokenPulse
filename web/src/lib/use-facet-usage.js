import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { fetchUsageQuery } from "@/lib/backend";

/** Canonical identity of a usage query (ignores perRange/day etc.). */
export function facetKey(p) {
  return JSON.stringify([p?.range, p?.from, p?.to, p?.tool, p?.workspace, p?.model, p?.device]);
}

/**
 * Faceted usage payload for filter menus. Counts next to every option must
 * not shrink when that same dimension is already narrowed.
 *
 * The query key matches the main usage query (`["usage", "query", params]`),
 * so a facet that asks for the same params shares one in-flight request.
 * When the main result was fetched with exactly these params, `fallback` is
 * used and this query stays disabled.
 */
export function useFacetUsage({
  enabled = true,
  params,
  fallback,
  fallbackKey,
}) {
  const key = facetKey(params);
  const canUseFallback = !!fallback && fallbackKey === key;
  const query = useQuery({
    queryKey: ["usage", "query", params],
    queryFn: ({ signal }) => fetchUsageQuery(params, { signal }),
    enabled: Boolean(enabled) && !canUseFallback,
    placeholderData: keepPreviousData,
  });
  if (!enabled) return null;
  if (canUseFallback) return fallback;
  return query.data ?? null;
}
