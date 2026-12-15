import type { PricedRequestRecord } from "../types";

type RecordIdentity = Pick<
  PricedRequestRecord,
  | "device" | "tool" | "time" | "nativeId" | "model" | "workspaceKey" | "session"
  | "inputOther" | "inputCacheRead" | "inputCacheCreation" | "output"
>;

const ENTRY_WINDOW_MS = 15_000;
const MAX_SCOPES = 24;
const MAX_KEYS = 1_000;

/** The ordinal only counts identical records, so prepending a different row keeps keys stable. */
export function recordRowKeys(rows: readonly RecordIdentity[]): string[] {
  const counts = new Map<string, number>();
  return rows.map((row) => {
    const identity = row.nativeId
      ? [row.nativeId]
      : [row.model, row.workspaceKey, row.session, row.inputOther, row.inputCacheRead, row.inputCacheCreation, row.output];
    const fingerprint = JSON.stringify([row.device || "local", row.tool, row.time, ...identity]);
    const ordinal = counts.get(fingerprint) ?? 0;
    counts.set(fingerprint, ordinal + 1);
    return `${fingerprint}:${ordinal}`;
  });
}

function remember(keys: Set<string>, key: string) {
  keys.add(key);
  if (keys.size > MAX_KEYS) {
    const oldest = keys.values().next().value;
    if (oldest !== undefined) keys.delete(oldest);
  }
}

export function createRequestActivity(trackingStartedAt: number) {
  let lastUsageUpdate = 0;
  const baselines = new Map<string, { keys: Set<string>; oldestTime: number }>();
  const highlightedKeys = new Set<string>();
  const pendingKeys = new Set<string>();

  return {
    noteUsageUpdate(now: number) {
      lastUsageUpdate = now;
    },

    observePage(scope: string, rows: readonly RecordIdentity[], firstPage: boolean, now: number) {
      const keys = recordRowKeys(rows);
      const pending = new Set<string>();
      if (!firstPage) return { keys, pending };

      const previous = baselines.get(scope);
      const cutoff = Math.max(trackingStartedAt, now - ENTRY_WINDOW_MS);
      rows.forEach(({ time }, index) => {
        const key = keys[index];
        if (highlightedKeys.has(key)) return;
        // Only corroborated arrivals are eligible on a new filter's first load.
        const arrived = previous
          ? !previous.keys.has(key) && time >= previous.oldestTime
          : time >= cutoff && time <= lastUsageUpdate && lastUsageUpdate <= now;
        if (arrived) remember(pendingKeys, key);
        if (pendingKeys.has(key)) pending.add(key);
      });

      baselines.delete(scope);
      if (baselines.size >= MAX_SCOPES) {
        const oldest = baselines.keys().next().value;
        if (oldest !== undefined) baselines.delete(oldest);
      }
      baselines.set(scope, {
        keys: new Set(keys),
        oldestTime: rows.length ? Math.min(...rows.map((row) => row.time)) : 0,
      });
      return { keys, pending };
    },

    markHighlighted(key: string) {
      pendingKeys.delete(key);
      remember(highlightedKeys, key);
    },
  };
}
