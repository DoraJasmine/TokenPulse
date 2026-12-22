import type { SessionListItem, SessionListResponse } from "../types.ts";

export interface SubsessionBucket {
  items: SessionListItem[];
  total: number;
  hasMore: boolean;
  nextOffset: number;
}

export type ChildSessionFetcher = (
  params: {
    parentSessionId: string;
    peerDevice?: string;
    sortBy: "updatedAt";
    order: "desc";
    limit: number;
    offset: number;
  },
  signal?: AbortSignal,
) => Promise<SessionListResponse>;

export function subsessionItemKey(
  item: Pick<SessionListItem, "peerDevice" | "tool" | "sessionScope" | "sessionId">,
): string {
  return `${item.peerDevice ?? "local"}:${item.tool}:${item.sessionScope ?? ""}:${item.sessionId}`;
}

export function normalizePeerChild(
  item: SessionListItem,
  peerDevice?: string,
): SessionListItem {
  if (!peerDevice) return item;
  return {
    ...item,
    peerDevice,
    deviceLabel: peerDevice,
    isLocal: false,
  };
}

export function mergeUniqueSessions(
  base: readonly SessionListItem[],
  incoming: readonly SessionListItem[],
): SessionListItem[] {
  const seen = new Set<string>();
  const out: SessionListItem[] = [];
  for (const item of base) {
    const key = subsessionItemKey(item);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(item);
    }
  }
  for (const item of incoming) {
    const key = subsessionItemKey(item);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(item);
    }
  }
  return out;
}

/**
 * Revision-scoped cache for cross-page sub-session batches.
 * Invalidates automatically whenever the live ledger revision or manual refresh token advances.
 */
export class SubsessionCache {
  private version: string | null = null;
  private entries = new Map<string, SubsessionBucket>();

  syncVersion(nextVersion: string): boolean {
    if (this.version === nextVersion) return false;
    this.version = nextVersion;
    this.entries.clear();
    return true;
  }

  currentVersion(): string | null {
    return this.version;
  }

  get(key: string): SubsessionBucket | undefined {
    return this.entries.get(key);
  }

  set(key: string, bucket: SubsessionBucket): void {
    this.entries.set(key, bucket);
  }

  clear(): void {
    this.entries.clear();
  }
}

export interface FetchChildBatchOptions {
  parentSessionId: string;
  peerDevice?: string;
  startOffset?: number;
  existingItems?: readonly SessionListItem[];
  pageSize?: number;
  maxPages?: number;
  fetcher: ChildSessionFetcher;
  signal?: AbortSignal;
}

/**
 * Fetches child sessions for a parent, automatically continuing across pages up to `maxPages`
 * (e.g. 5 × 100 = 500 items) and exposing `hasMore` + `nextOffset` for explicit Load More
 * when a parent has more than `pageSize * maxPages` sub-agents.
 *
 * Never swallows fetch errors so callers can surface `role="alert"` and retry affordances.
 */
export async function fetchChildSessionsBatch(
  options: FetchChildBatchOptions,
): Promise<SubsessionBucket> {
  const {
    parentSessionId,
    peerDevice,
    startOffset = 0,
    existingItems = [],
    pageSize = 100,
    maxPages = 5,
    fetcher,
    signal,
  } = options;

  let merged = [...existingItems];
  let offset = startOffset;
  let total = merged.length;
  let pagesFetched = 0;
  let lastPageCount = 0;

  while (pagesFetched < maxPages) {
    signal?.throwIfAborted();
    const res = await fetcher(
      {
        parentSessionId,
        peerDevice,
        sortBy: "updatedAt",
        order: "desc",
        limit: pageSize,
        offset,
      },
      signal,
    );
    signal?.throwIfAborted();
    const normalized = res.items.map((item) => normalizePeerChild(item, peerDevice));
    merged = mergeUniqueSessions(merged, normalized);
    lastPageCount = res.items.length;
    offset += lastPageCount;
    total = Math.max(res.total ?? 0, merged.length);
    pagesFetched += 1;

    if (lastPageCount === 0 || offset >= total) {
      break;
    }
  }

  const hasMore = lastPageCount > 0 && offset < total;
  return {
    items: merged,
    total,
    hasMore,
    nextOffset: offset,
  };
}
