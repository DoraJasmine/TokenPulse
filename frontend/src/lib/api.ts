import { useCallback, useEffect, useState } from "react";
import { createRequestActivity } from "./requestActivity";
import type {
  AppSettingsPatchPayload,
  AppSettingsRedacted,
  EventConnectionState,
  ExtensionsInventory,
  HealthResponse,
  McpHealthResult,
  RecordsPageResponse,
  SavePricingPayload,
  SessionListResponse,
  SessionPreviewResponse,
  SettingsResponse,
  SkillDetail,
  SourceRootInfo,
  ThemeMode,
  UsageFilterParams,
  UsageMeta,
  UsageQueryResponse,
  WslDistrosResponse,
} from "../types";

export async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  if (!response.ok) {
    let code = `HTTP ${response.status}`;
    try {
      const body = (await response.json()) as { error?: string };
      if (body?.error) code = body.error;
    } catch {
      /* ignore */
    }
    throw new Error(code);
  }
  return (await response.json()) as T;
}

type UsageQueryFilter = Omit<UsageFilterParams, "range"> & {
  range: UsageFilterParams["range"] | "90d";
  view?: "full" | "daily";
};

export function buildUsageSearchParams(filter: UsageQueryFilter): URLSearchParams {
  const params = new URLSearchParams();
  if (filter.day) {
    params.set("day", filter.day);
  } else if (filter.range === "custom") {
    if (filter.from != null) {
      params.set("from", String(Math.floor(filter.from)));
      if (filter.to != null) params.set("to", String(Math.floor(filter.to)));
    } else {
      if (filter.start) params.set("start", filter.start);
      if (filter.end) params.set("end", filter.end);
    }
  } else {
    params.set("range", filter.range);
  }
  if (filter.tool && filter.tool !== "all") params.set("tool", filter.tool);
  if (filter.model && filter.model !== "all") params.set("model", filter.model);
  if (filter.workspace && filter.workspace !== "all") params.set("workspace", filter.workspace);
  if (filter.device) params.set("device", filter.device);
  if (filter.session) params.set("session", filter.session);
  if (filter.sessionScope) params.set("sessionScope", filter.sessionScope);
  if (filter.prev) params.set("prev", "1");
  if (filter.view) params.set("view", filter.view);
  return params;
}

export function fetchHealth(signal?: AbortSignal): Promise<HealthResponse> {
  return fetchJson<HealthResponse>("/api/health", { signal });
}

export function fetchUsageMeta(signal?: AbortSignal): Promise<UsageMeta> {
  return fetchJson<UsageMeta>("/api/usage/meta", { signal });
}

export function fetchUsageQuery(
  filter: UsageQueryFilter,
  signal?: AbortSignal,
): Promise<UsageQueryResponse> {
  const params = buildUsageSearchParams(filter);
  return fetchJson<UsageQueryResponse>(`/api/usage/query?${params.toString()}`, { signal });
}

export function fetchUsageRecords(
  filter: UsageFilterParams,
  options: { limit: number; after?: string; offset?: number; signal?: AbortSignal },
): Promise<RecordsPageResponse> {
  const params = buildUsageSearchParams(filter);
  params.set("limit", String(options.limit));
  if (options.after) {
    params.set("after", options.after);
  } else if (options.offset && options.offset > 0) {
    params.set("offset", String(options.offset));
  }
  return fetchJson<RecordsPageResponse>(`/api/usage/records?${params.toString()}`, {
    signal: options.signal,
  });
}

export function triggerUsageRefresh(): Promise<{ ok: boolean; queued: boolean }> {
  return fetchJson<{ ok: boolean; queued: boolean }>("/api/usage/refresh", { method: "POST" });
}

export function fetchSessions(
  params: {
    tool?: string;
    workspace?: string;
    parentSessionId?: string;
    hierarchy?: "all" | "with-subs" | "sub-only";
    archived?: boolean;
    q?: string;
    sortBy?: "updatedAt" | "createdAt" | "tokens";
    order?: "asc" | "desc";
    limit?: number;
    offset?: number;
    peerDevice?: string;
    refresh?: boolean;
  },
  signal?: AbortSignal,
): Promise<SessionListResponse> {
  const sp = new URLSearchParams();
  if (params.tool && params.tool !== "all") sp.set("tool", params.tool);
  if (params.workspace && params.workspace !== "all") sp.set("workspace", params.workspace);
  if (params.parentSessionId && params.parentSessionId.trim()) {
    sp.set("parentSessionId", params.parentSessionId.trim());
  }
  if (params.hierarchy && params.hierarchy !== "all") {
    sp.set("hierarchy", params.hierarchy);
  }
  if (typeof params.archived === "boolean") sp.set("archived", String(params.archived));
  if (params.q && params.q.trim()) sp.set("q", params.q.trim());
  if (params.sortBy) sp.set("sortBy", params.sortBy);
  if (params.order) sp.set("order", params.order);
  if (params.limit) sp.set("limit", String(params.limit));
  if (params.offset && params.offset > 0) sp.set("offset", String(params.offset));
  if (params.refresh) sp.set("refresh", "1");
  const base = params.peerDevice
    ? `/api/remote-node/peer/${encodeURIComponent(params.peerDevice)}/sessions`
    : "/api/sessions";
  return fetchJson<SessionListResponse>(`${base}?${sp.toString()}`, { signal });
}

export function fetchSettings(signal?: AbortSignal): Promise<SettingsResponse> {
  return fetchJson<SettingsResponse>("/api/settings", { signal });
}

export function fetchWslDistros(signal?: AbortSignal): Promise<WslDistrosResponse> {
  return fetchJson<WslDistrosResponse>("/api/wsl/distros", { signal });
}

export function saveWslSettings(payload: {
  includeWsl: boolean;
  wslDistros?: string[];
  skipSyncedDistros?: boolean;
}): Promise<{
  ok: boolean;
  reloaded: boolean;
  app: AppSettingsRedacted;
  sources: SourceRootInfo[];
}> {
  return fetchJson("/api/settings/wsl", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

export function saveAppSettings(payload: AppSettingsPatchPayload): Promise<{
  ok: boolean;
  reloaded: boolean;
  app: AppSettingsRedacted;
  sources: SourceRootInfo[];
}> {
  return fetchJson("/api/settings/app", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

export function savePricingSettings(
  payload: SavePricingPayload,
): Promise<{ ok: boolean; fxRate: number; customPrices: SavePricingPayload["customPrices"] }> {
  return fetchJson("/api/settings/pricing", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

export function saveUiSettings(payload: {
  hiddenTools: string[];
  workspaceAliases: Record<string, string>;
}): Promise<{ ok: boolean; hiddenTools: string[]; workspaceAliases: Record<string, string> }> {
  return fetchJson("/api/settings/ui", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

export function fetchWorkspaceAliases(
  signal?: AbortSignal,
): Promise<{ aliases: Record<string, string> }> {
  return fetchJson("/api/workspace-aliases", { signal });
}

export function saveWorkspaceAliases(
  aliases: Record<string, string>,
): Promise<{ ok: boolean; workspaceAliases: Record<string, string> }> {
  return fetchJson("/api/workspace-aliases", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(aliases),
  });
}

export function fetchSessionPreview(
  tool: string,
  sessionId: string,
  options: {
    limit?: number;
    before?: number;
    sessionScope?: string;
    peerDevice?: string;
    signal?: AbortSignal;
  } = {},
): Promise<SessionPreviewResponse> {
  const sp = new URLSearchParams({
    tool,
    sessionId,
    limit: String(options.limit ?? 80),
  });
  if (options.before != null) sp.set("before", String(options.before));
  if (options.sessionScope) sp.set("sessionScope", options.sessionScope);
  const base = options.peerDevice
    ? `/api/remote-node/peer/${encodeURIComponent(options.peerDevice)}/sessions/preview`
    : "/api/sessions/preview";
  return fetchJson<SessionPreviewResponse>(`${base}?${sp.toString()}`, {
    signal: options.signal,
  });
}

export function archiveKimiSession(payload: {
  sessionId: string;
  workspaceId?: string | null;
  confirm: true;
}): Promise<{ ok: boolean; archived: boolean; workspaceId: string; sessionId: string }> {
  return fetchJson("/api/sessions/kimi/archive", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      sessionId: payload.sessionId,
      workspaceId: payload.workspaceId || undefined,
      confirm: payload.confirm,
    }),
  });
}

export function unarchiveKimiSession(payload: {
  sessionId: string;
  workspaceId?: string | null;
  confirm: true;
}): Promise<{ ok: boolean; archived: boolean; workspaceId: string; sessionId: string }> {
  return fetchJson("/api/sessions/kimi/unarchive", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      sessionId: payload.sessionId,
      workspaceId: payload.workspaceId || undefined,
      confirm: payload.confirm,
    }),
  });
}

export function deleteKimiSession(payload: {
  sessionId: string;
  workspaceId?: string | null;
  status?: "active" | "archived";
  confirm: true;
}): Promise<{ ok: boolean; deleted: boolean; workspaceId: string; sessionId: string }> {
  return fetchJson("/api/sessions/kimi/delete", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      sessionId: payload.sessionId,
      workspaceId: payload.workspaceId || undefined,
      status: payload.status,
      confirm: payload.confirm,
    }),
  });
}

export function deleteKimiWorkspace(payload: {
  workspaceId: string;
  force?: boolean;
  confirm: true;
}): Promise<{ ok: boolean; deleted: boolean; workspaceId: string }> {
  return fetchJson("/api/sessions/kimi/delete-workspace", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

export function fetchExtensions(
  signal?: AbortSignal,
  refresh = false,
): Promise<ExtensionsInventory> {
  return fetchJson<ExtensionsInventory>(refresh ? "/api/extensions?refresh=1" : "/api/extensions", {
    signal,
  });
}

export function upsertMcpServer(payload: {
  tool: string;
  name: string;
  scope?: "global" | "project";
  projectPath?: string;
  transport: string;
  target: string;
  args?: string[];
  env?: Record<string, string>;
  preserveEnvKeys?: string[];
  headers?: Record<string, string>;
  preserveHeaderKeys?: string[];
  disabled?: boolean;
}): Promise<{ ok: boolean; tool: string; name: string }> {
  return fetchJson("/api/extensions/mcp/upsert", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

export function toggleMcpServer(payload: {
  tool: string;
  name: string;
  scope?: string;
  projectPath?: string | null;
  disabled: boolean;
}): Promise<{ ok: boolean; disabled: boolean }> {
  return fetchJson("/api/extensions/mcp/toggle", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

export function deleteMcpServer(payload: {
  tool: string;
  name: string;
  scope?: string;
  projectPath?: string | null;
  confirm: true;
}): Promise<{ ok: boolean; deleted: boolean }> {
  return fetchJson("/api/extensions/mcp/delete", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

export function probeMcpHealth(payload: {
  tool: string;
  name: string;
  scope?: string;
  projectPath?: string | null;
  timeoutMs?: number;
}): Promise<McpHealthResult> {
  return fetchJson<McpHealthResult>("/api/extensions/mcp/health", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

export function fetchSkillContent(
  tool: string,
  dirName: string,
  path?: string,
  signal?: AbortSignal,
): Promise<SkillDetail> {
  const sp = new URLSearchParams({ tool, dirName });
  if (path && path.trim()) sp.set("path", path.trim());
  return fetchJson<SkillDetail>(`/api/extensions/skills/content?${sp.toString()}`, { signal });
}

export function saveSkill(payload: {
  tool: string;
  dirName: string;
  content?: string;
  name?: string;
  description?: string;
  body?: string;
}): Promise<{ ok: boolean; tool: string; dirName: string }> {
  return fetchJson("/api/extensions/skills/save", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

export function distributeSkill(payload: {
  sourceTool: string;
  dirName: string;
  targetTools: string[];
  overwrite?: boolean;
}): Promise<{ ok: boolean; copiedTo: string[] }> {
  return fetchJson("/api/extensions/skills/distribute", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

export function importSkillFromDir(payload: {
  sourcePath: string;
  targetTool?: string;
  dirName?: string;
  overwrite?: boolean;
}): Promise<{ ok: boolean; tool: string; dirName: string; name: string; path: string }> {
  return fetchJson("/api/extensions/skills/import", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

export function deleteSkill(payload: {
  tool: string;
  dirName: string;
  confirm: true;
}): Promise<{ ok: boolean; deleted: boolean }> {
  return fetchJson("/api/extensions/skills/delete", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

export function isToolHiddenForDevice(
  hiddenTools: string[] | undefined,
  toolId: string,
  device = "local",
): boolean {
  if (!hiddenTools || hiddenTools.length === 0) return false;
  if (device === "local" && hiddenTools.includes(toolId)) return true;
  return hiddenTools.includes(`${device}:${toolId}`);
}

export function resolveActiveDevices(
  device: string | undefined,
  meta: UsageMeta | null,
): string[] {
  if (device === undefined) return ["local"];
  if (device === "all") {
    const ids = (meta?.devices ?? []).map((d) => d.id);
    return ids.length > 0 ? ids : ["local"];
  }
  const picked = device.split(",").map((s) => s.trim()).filter(Boolean);
  return picked.length > 0 ? picked : ["local"];
}

export function isToolHiddenInActiveDevices(
  hiddenTools: string[] | undefined,
  toolId: string,
  activeDevices: string[],
): boolean {
  if (!hiddenTools || hiddenTools.length === 0 || activeDevices.length === 0) return false;
  return activeDevices.every((dev) => isToolHiddenForDevice(hiddenTools, toolId, dev));
}

/** Resolve effective `tool` query param respecting hiddenTools when user selected "all" (or empty multi-select). */
export function resolveVisibleToolFilter(
  selectedTools: string | string[],
  meta: UsageMeta | null,
): string | undefined {
  if (Array.isArray(selectedTools)) {
    if (selectedTools.length > 0) return selectedTools.join(",");
  } else if (selectedTools && selectedTools !== "all") {
    return selectedTools;
  }
  const hidden = meta?.hiddenTools ?? [];
  if (hidden.length === 0 || !meta?.tools?.length) return undefined;
  const visible = meta.tools
    .map((t) => t.id)
    .filter((id) => !isToolHiddenForDevice(hidden, id, "local"));
  return visible.length > 0 ? visible.join(",") : "__hidden__";
}

export const WAKE_EVENT = "dm:wake";
export const PRUNE_CACHES_EVENT = "dm:prune-caches";

const WAKE_RECONNECT_MS = 15_000;
const HIDDEN_PRUNE_DELAY_MS = 1500;
const hiddenPruners = new Set<(force?: boolean) => void>();

// Device scope changes invalidate even the mounted page and its last warm entry.
export function clearDeviceCaches() {
  for (const prune of hiddenPruners) prune(true);
}

if (typeof window !== "undefined") {
  window.addEventListener(PRUNE_CACHES_EVENT, () => {
    for (const prune of hiddenPruners) {
      try {
        prune();
      } catch {
        /* ignore */
      }
    }
  });
}

export function registerHiddenCachePruner(
  isMounted: () => boolean,
  prune: (force?: boolean) => void,
  pruneWhenMounted = false,
): void {
  hiddenPruners.add((force) => {
    if (force || pruneWhenMounted || !isMounted()) {
      prune(force);
    }
  });
}

export const requestActivity = createRequestActivity(Date.now());

export function useLiveEvents(): {
  health: { status: "checking" } | { status: "ready"; pid: number } | { status: "unavailable" };
  eventState: EventConnectionState;
  revision: string;
} {
  const [health, setHealth] = useState<
    { status: "checking" } | { status: "ready"; pid: number } | { status: "unavailable" }
  >({ status: "checking" });
  const [eventState, setEventState] = useState<EventConnectionState>("connecting");
  const [revision, setRevision] = useState("");

  useEffect(() => {
    let disposed = false;
    let healthController: AbortController | null = null;
    let stream: EventSource | null = null;
    let hiddenAt: number | null =
      typeof document !== "undefined" && document.hidden ? Date.now() : null;
    let pruneTimer: number | undefined;

    const refreshHealth = () => {
      healthController?.abort();
      const controller = new AbortController();
      healthController = controller;
      fetchHealth(controller.signal)
        .then((data) => {
          if (!disposed && !controller.signal.aborted && data.ok) {
            setHealth({ status: "ready", pid: data.pid });
          }
        })
        .catch(() => {
          if (!disposed && !controller.signal.aborted) {
            setHealth({ status: "unavailable" });
          }
        });
    };

    const applyRevision = (event: MessageEvent<string>) => {
      try {
        const payload = JSON.parse(event.data) as { revision?: unknown };
        if (typeof payload.revision === "string") {
          setRevision(payload.revision);
        }
      } catch {
        /* ignore */
      }
    };

    const connectStream = () => {
      stream?.close();
      const next = new EventSource("/api/events");
      next.addEventListener("hello", (event) => {
        setEventState("connected");
        applyRevision(event as MessageEvent<string>);
        setHealth((prev) => {
          if (prev.status !== "ready") refreshHealth();
          return prev;
        });
      });
      next.addEventListener("usage-updated", (event) => {
        requestActivity.noteUsageUpdate(Date.now());
        setEventState("connected");
        applyRevision(event as MessageEvent<string>);
      });
      for (const evtName of [
        "sync-progress",
        "sync-updated",
        "extensions-updated",
        "config-updated",
        "quota-updated",
      ] as const) {
        next.addEventListener(evtName, (event) => {
          setEventState("connected");
          let detailData: unknown = null;
          try {
            detailData = JSON.parse((event as MessageEvent<string>).data);
          } catch {
            detailData = (event as MessageEvent<string>).data;
          }
          window.dispatchEvent(
            new CustomEvent("dm:sse", { detail: { type: evtName, data: detailData } }),
          );
        });
      }
      next.addEventListener("error", () => {
        setEventState("reconnecting");
      });
      stream = next;
    };

    const onVisibilityChange = () => {
      if (typeof document === "undefined" || disposed) return;
      if (document.hidden) {
        hiddenAt ??= Date.now();
        window.clearTimeout(pruneTimer);
        pruneTimer = window.setTimeout(() => {
          if (!disposed && document.hidden) {
            window.dispatchEvent(new CustomEvent(PRUNE_CACHES_EVENT));
          }
        }, HIDDEN_PRUNE_DELAY_MS);
        return;
      }

      window.clearTimeout(pruneTimer);
      pruneTimer = undefined;
      const hiddenMs = hiddenAt != null ? Math.max(0, Date.now() - hiddenAt) : 0;
      hiddenAt = null;

      if (!stream || stream.readyState !== EventSource.OPEN || hiddenMs >= WAKE_RECONNECT_MS) {
        setEventState("connecting");
        connectStream();
        refreshHealth();
      }
      if (hiddenMs >= WAKE_RECONNECT_MS) {
        window.dispatchEvent(new CustomEvent(WAKE_EVENT, { detail: { hiddenMs } }));
      }
    };

    refreshHealth();
    connectStream();
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }

    return () => {
      disposed = true;
      window.clearTimeout(pruneTimer);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
      healthController?.abort();
      stream?.close();
    };
  }, []);

  return { health, eventState, revision };
}

function isLightMode(mode: ThemeMode): boolean {
  if (mode === "light") return true;
  if (mode === "system" && typeof window !== "undefined") {
    return window.matchMedia("(prefers-color-scheme: light)").matches;
  }
  return false;
}

export function useTheme(): { theme: ThemeMode; cycleTheme: () => void } {
  const [theme, setTheme] = useState<ThemeMode>(() => {
    try {
      const saved = localStorage.getItem("dm_theme");
      if (saved === "dark" || saved === "light" || saved === "system") return saved;
    } catch {
      /* ignore */
    }
    return "system";
  });

  const apply = useCallback((mode: ThemeMode) => {
    if (typeof document !== "undefined") {
      const light = isLightMode(mode);
      document.documentElement.classList.toggle("light", light);
      document.documentElement.classList.toggle("dark", !light);
    }
  }, []);

  useEffect(() => {
    apply(theme);
    if (theme !== "system" || typeof window === "undefined") return undefined;
    const mq = window.matchMedia("(prefers-color-scheme: light)");
    const listener = () => apply("system");
    mq.addEventListener("change", listener);
    return () => mq.removeEventListener("change", listener);
  }, [theme, apply]);

  const cycleTheme = useCallback(() => {
    setTheme((prev) => {
      const next: ThemeMode = prev === "dark" ? "light" : prev === "light" ? "system" : "dark";
      try {
        localStorage.setItem("dm_theme", next);
      } catch {
        /* ignore */
      }
      return next;
    });
  }, []);

  return { theme, cycleTheme };
}
