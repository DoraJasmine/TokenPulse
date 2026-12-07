import { useEffect, useRef, useState } from "react";
import { fetchUsageQuery } from "@/lib/backend";

/** Canonical identity of a usage query (ignores perRange/day etc.). */
export function facetKey(p) {
  return JSON.stringify([p?.range, p?.from, p?.to, p?.tool, p?.workspace, p?.model, p?.device]);
}

/**
 * Faceted usage payload for filter menus: counts shown next to every option
 * must NOT shrink when that same dimension is already narrowed (selecting one
 * tool must not hide the other tools' usage), and must not blank out or show a
 * narrowed result while a query reloads (stale-while-revalidate).
 *
 * - The main query result (`fallback`, tagged with `fallbackKey`) is only
 *   adopted when it was fetched with exactly the facet params; otherwise
 *   (e.g. right after un-selecting the only tool, before the reload returns)
 *   the previous facet stays on screen.
 * - When the main query can't serve as the facet, `params` are fetched.
 */
export function useFacetUsage({
  enabled = true,
  params,
  fallback,
  fallbackKey,
  pendingKey = null,
  refreshKey,
}) {
  const [facet, setFacet] = useState(null);
  const seq = useRef(0);
  const loadedSig = useRef(null);
  const key = facetKey(params);
  const sig = `${key}|${refreshKey ?? ""}`;
  const canUseFallback = !!fallback && fallbackKey === key;

  useEffect(() => {
    if (!enabled || !canUseFallback) return;
    seq.current += 1; // drop any in-flight fetch of the same/older facet
    loadedSig.current = sig;
    setFacet(fallback);
  }, [enabled, canUseFallback, fallback, sig]);

  useEffect(() => {
    if (!enabled || canUseFallback) return undefined;
    // Main usageQuery with identical params is already in flight — wait for it instead of duplicating.
    if (pendingKey && key === pendingKey) return undefined;
    if (loadedSig.current === sig) return undefined;
    const s = ++seq.current;
    fetchUsageQuery(params)
      .then((d) => {
        if (seq.current === s) {
          loadedSig.current = sig;
          setFacet(d);
        }
      })
      .catch(() => {});
    return undefined;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, canUseFallback, key, pendingKey, sig]);

  if (!enabled) return null;
  return canUseFallback ? fallback : facet;
}
