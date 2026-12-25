import type { SessionListItem } from "../types.ts";

export interface OriginMeta {
  label: string;
  tone: "primary" | "amber" | "soft" | "swarm";
  isSub: boolean;
}

const ORIGIN_TAG_CLASS: Record<OriginMeta["tone"], string> = {
  swarm: "tp-tag-swarm",
  primary: "tp-tag-primary",
  amber: "tp-tag-amber",
  soft: "tp-tag-soft",
};

export function originTagClass(tone: OriginMeta["tone"]): string {
  return ORIGIN_TAG_CLASS[tone];
}

export interface ThreadedSessionEntry {
  row: SessionListItem;
  /** Direct children (non-recursive) for counts and merging with fetched batches. */
  children: SessionListItem[];
  /** Recursive child tree nodes preserving nesting depth (parent -> subsession -> subagent). */
  childNodes: ThreadedSessionEntry[];
}

export interface OrphanParentGroup {
  kind: "orphan-group";
  key: string;
  parentSessionId: string;
  parentTool: string;
  parentTitle: string | null;
  peerDevice?: string;
  entries: ThreadedSessionEntry[];
}

export type SessionDisplayEntry =
  | { kind: "thread"; entry: ThreadedSessionEntry }
  | OrphanParentGroup;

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
  if (org === "swarm" || src.includes("swarm")) {
    return { label: "Swarm", tone: "swarm", isSub: true };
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
    return { label: "子会话", tone: "soft", isSub: true };
  }
  return null;
}

export function isSubSessionRow(
  row: Pick<SessionListItem, "sessionOrigin" | "threadSource" | "parentSessionId">,
): boolean {
  const meta = sessionOriginMeta(row);
  return Boolean(row.parentSessionId || meta?.isSub);
}

/**
 * Formats direct child counts honestly without labeling cross-session branches as sub-agents.
 */
export function childGroupLabel(
  directChildren: readonly Pick<SessionListItem, "sessionOrigin" | "threadSource" | "parentSessionId">[],
  totalSubCount: number,
): string {
  if (directChildren.length === 0) {
    return `${totalSubCount} 子项`;
  }
  let subSessions = 0;
  let subAgents = 0;
  let swarmWorkers = 0;
  let other = 0;
  for (const child of directChildren) {
    const meta = sessionOriginMeta(child);
    if (meta?.label === "Swarm") {
      swarmWorkers += 1;
    } else if (meta?.label === "子代理" || meta?.label === "复核子线程") {
      subAgents += 1;
    } else if (meta?.label === "子会话" || meta?.label === "分支会话") {
      subSessions += 1;
    } else {
      other += 1;
    }
  }
  const counted = subSessions + subAgents + swarmWorkers + other;
  if (totalSubCount > counted) {
    return `${totalSubCount} 子项`;
  }
  const parts: string[] = [];
  if (subSessions > 0) parts.push(`${subSessions} 子会话`);
  if (subAgents > 0) parts.push(`${subAgents} 子代理`);
  if (swarmWorkers > 0) parts.push(`${swarmWorkers} Swarm`);
  if (other > 0) parts.push(`${other} 子项`);
  return parts.length > 0 ? parts.join(" · ") : `${totalSubCount} 子项`;
}

function baseToolKey(tool: string): string {
  const idx = tool.indexOf("@kettu:");
  return idx > 0 ? tool.slice(0, idx) : tool;
}

function sessionNodeKey(item: SessionListItem): string {
  return `${item.peerDevice ?? "local"}:${item.tool}:${item.sessionScope ?? ""}:${item.sessionId}`;
}

function resolveParentNodeKey(
  child: SessionListItem,
  byNodeKey: Map<string, SessionListItem>,
  byHostId: Map<string, SessionListItem[]>,
): string | null {
  const pid = child.parentSessionId?.trim();
  if (!pid || pid === child.sessionId) return null;
  const device = child.peerDevice ?? "local";
  // 1. Strict native match: same device, tool, and scope.
  const nativeCandidate = `${device}:${child.tool}:${child.sessionScope ?? ""}:${pid}`;
  if (byNodeKey.has(nativeCandidate)) return nativeCandidate;
  // 2. Host-linked / cross-tool match (non-WSL only).
  if (child.hostLinked || child.hostOnly || (child.parentTool && child.parentTool !== child.tool)) {
    const desiredTool = child.parentTool || child.tool;
    const desiredBase = baseToolKey(desiredTool);
    const candidates = (byHostId.get(`${device}:${pid}`) ?? []).filter(
      (c) => !(c.sessionScope ?? "").toLowerCase().startsWith("\\\\wsl"),
    );
    const exactTool =
      candidates.find((c) => c.tool === desiredTool) ??
      candidates.find((c) => baseToolKey(c.tool) === desiredBase);
    if (exactTool) return sessionNodeKey(exactTool);
  }
  return null;
}

export function buildThreadedSessionEntries(list: SessionListItem[]): ThreadedSessionEntry[] {
  const byNodeKey = new Map<string, SessionListItem>();
  const byHostId = new Map<string, SessionListItem[]>();
  for (const row of list) {
    byNodeKey.set(sessionNodeKey(row), row);
    const hKey = `${row.peerDevice ?? "local"}:${row.sessionId}`;
    const bucket = byHostId.get(hKey);
    if (bucket) bucket.push(row);
    else byHostId.set(hKey, [row]);
  }

  const childrenByParent = new Map<string, SessionListItem[]>();
  const roots: SessionListItem[] = [];
  for (const row of list) {
    const parentKey = resolveParentNodeKey(row, byNodeKey, byHostId);
    const ownKey = sessionNodeKey(row);
    if (parentKey && parentKey !== ownKey) {
      const bucket = childrenByParent.get(parentKey);
      if (bucket) bucket.push(row);
      else childrenByParent.set(parentKey, [row]);
    } else {
      roots.push(row);
    }
  }

  const visited = new Set<string>();
  const buildNode = (row: SessionListItem): ThreadedSessionEntry => {
    const rk = sessionNodeKey(row);
    visited.add(rk);
    const directRaw = childrenByParent.get(rk) ?? [];
    const direct: SessionListItem[] = [];
    const childNodes: ThreadedSessionEntry[] = [];
    for (const child of directRaw) {
      const ck = sessionNodeKey(child);
      if (visited.has(ck)) continue;
      direct.push(child);
      childNodes.push(buildNode(child));
    }
    return { row, children: direct, childNodes };
  };

  const entries: ThreadedSessionEntry[] = [];
  for (const row of roots) {
    if (visited.has(sessionNodeKey(row))) continue;
    entries.push(buildNode(row));
  }
  // Surface cycle-only components instead of silently dropping them.
  for (const row of list) {
    if (visited.has(sessionNodeKey(row))) continue;
    entries.push(buildNode(row));
  }
  return entries;
}

/**
 * When multiple root-level entries share the same missing parent (e.g. parent sits on an older
 * page), group them under a lightweight parent anchor so siblings hang together like a branch.
 */
export function groupOrphanThreadedEntries(
  entries: readonly ThreadedSessionEntry[],
): SessionDisplayEntry[] {
  const counts = new Map<string, number>();
  const groupKeyOf = (row: SessionListItem): string | null => {
    const pid = row.parentSessionId?.trim();
    if (!pid || pid === row.sessionId) return null;
    return `${row.peerDevice ?? "local"}:${baseToolKey(row.parentTool ?? row.tool)}:${pid}`;
  };
  for (const entry of entries) {
    const key = groupKeyOf(entry.row);
    if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  const out: SessionDisplayEntry[] = [];
  const emitted = new Map<string, OrphanParentGroup>();
  for (const entry of entries) {
    const pid = entry.row.parentSessionId?.trim();
    const key = groupKeyOf(entry.row);
    if (key && pid && (counts.get(key) ?? 0) >= 2) {
      const existing = emitted.get(key);
      if (existing) {
        existing.entries.push(entry);
        if (!existing.parentTitle && entry.row.parentTitle) {
          existing.parentTitle = entry.row.parentTitle;
        }
      } else {
        const group: OrphanParentGroup = {
          kind: "orphan-group",
          key,
          parentSessionId: pid,
          parentTool: entry.row.parentTool || entry.row.tool,
          parentTitle: entry.row.parentTitle ?? null,
          peerDevice: entry.row.peerDevice || undefined,
          entries: [entry],
        };
        emitted.set(key, group);
        out.push(group);
      }
    } else {
      out.push({ kind: "thread", entry });
    }
  }
  return out;
}
