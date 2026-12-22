import type { SessionListItem } from "../types.ts";

export interface OriginMeta {
  label: string;
  tone: "primary" | "amber" | "soft";
  isSub: boolean;
}

export interface ThreadedSessionEntry {
  row: SessionListItem;
  children: SessionListItem[];
}

export function shortSessionId(id: string): string {
  const cleaned = id.replace(/^(session_|sess_|agent-)/i, "");
  return `#${cleaned.slice(0, 7)}`;
}

export function sessionOriginMeta(
  row: Pick<SessionListItem, "sessionOrigin" | "threadSource" | "parentSessionId">,
): OriginMeta | null {
  const src = (row.threadSource ?? "").toLowerCase();
  const org = (row.sessionOrigin ?? "").toLowerCase();
  if (src.includes("guardian") || org === "guardian") {
    return { label: "复核子线程", tone: "amber", isSub: true };
  }
  if (org === "subagent" || src.includes("subagent") || src.includes("thread_spawn")) {
    return { label: "子代理", tone: "primary", isSub: true };
  }
  if (org === "fork") {
    return { label: "分支会话", tone: "soft", isSub: true };
  }
  if (org === "routine") {
    return { label: "定时任务", tone: "soft", isSub: false };
  }
  if (row.parentSessionId) {
    return { label: "子会话", tone: "primary", isSub: true };
  }
  return null;
}

export function isSubSessionRow(
  row: Pick<SessionListItem, "sessionOrigin" | "threadSource" | "parentSessionId">,
): boolean {
  const meta = sessionOriginMeta(row);
  return Boolean(row.parentSessionId || meta?.isSub);
}

export function buildThreadedSessionEntries(list: SessionListItem[]): ThreadedSessionEntry[] {
  const idKeyOf = (item: SessionListItem) => `${item.peerDevice ?? "local"}:${item.sessionId}`;
  const present = new Set(list.map(idKeyOf));
  const childrenByParent = new Map<string, SessionListItem[]>();
  const roots: SessionListItem[] = [];

  for (const row of list) {
    const parentKey = row.parentSessionId
      ? `${row.peerDevice ?? "local"}:${row.parentSessionId}`
      : null;
    if (parentKey && parentKey !== idKeyOf(row) && present.has(parentKey)) {
      const bucket = childrenByParent.get(parentKey);
      if (bucket) bucket.push(row);
      else childrenByParent.set(parentKey, [row]);
    } else {
      roots.push(row);
    }
  }

  const visited = new Set<string>();
  const collectDescendants = (parentKey: string): SessionListItem[] => {
    const out: SessionListItem[] = [];
    const stack = [...(childrenByParent.get(parentKey) ?? [])];
    while (stack.length > 0) {
      const child = stack.shift();
      if (!child) continue;
      const childKey = idKeyOf(child);
      if (visited.has(childKey)) continue;
      visited.add(childKey);
      out.push(child);
      const grandChildren = childrenByParent.get(childKey);
      if (grandChildren?.length) {
        stack.unshift(...grandChildren);
      }
    }
    return out;
  };

  const entries: ThreadedSessionEntry[] = [];
  for (const row of roots) {
    const rk = idKeyOf(row);
    if (visited.has(rk)) continue;
    visited.add(rk);
    entries.push({ row, children: collectDescendants(rk) });
  }
  // Surface cycle-only components instead of silently dropping them.
  for (const row of list) {
    const rk = idKeyOf(row);
    if (visited.has(rk)) continue;
    visited.add(rk);
    entries.push({ row, children: collectDescendants(rk) });
  }
  return entries;
}
