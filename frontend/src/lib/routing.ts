import type { AppTab, RangePreset } from "../types";
import type { SessionDetailTarget } from "../components/SessionDetailView";

export type ExtensionsSection = "mcp" | "skills";
export type SettingsSection = "general" | "prices" | "tools" | "sync" | "integrations";

const VALID_SETTINGS_SECTIONS: ReadonlySet<string> = new Set([
  "general",
  "prices",
  "tools",
  "sync",
  "integrations",
]);

export interface AppRoute {
  tab: AppTab;
  sessionDetail: SessionDetailTarget | null;
  extensionsSection?: ExtensionsSection;
  settingsSection?: SettingsSection;
}

export interface SharedQueryScope {
  range: RangePreset;
  customFrom: number | null;
  customTo: number | null;
  liveEnd: boolean;
  tools: string[];
  devices: string[];
}

export const SCOPE_STORAGE_KEY = "dm_query_scope";
const VALID_PRESETS: ReadonlySet<string> = new Set([
  "today",
  "24h",
  "7d",
  "14d",
  "30d",
  "all",
  "custom",
]);

function normalizeCustomScope(scope: SharedQueryScope): SharedQueryScope {
  if (scope.range !== "custom") {
    return scope.customFrom !== null || scope.customTo !== null || scope.liveEnd
      ? { ...scope, customFrom: null, customTo: null, liveEnd: false }
      : scope;
  }
  const from = scope.customFrom;
  if (from == null || !Number.isFinite(from) || from < 0) {
    return { ...scope, range: "today", customFrom: null, customTo: null, liveEnd: false };
  }
  const to = scope.customTo;
  if (to == null) {
    return scope.liveEnd ? scope : { ...scope, liveEnd: true };
  }
  if (scope.liveEnd) {
    return { ...scope, customTo: null };
  }
  if (!Number.isFinite(to) || to < 0) {
    return { ...scope, range: "today", customFrom: null, customTo: null, liveEnd: false };
  }
  if (from > to) {
    return { ...scope, customFrom: to, customTo: from, liveEnd: false };
  }
  return scope;
}

export function defaultQueryScope(): SharedQueryScope {
  let range: RangePreset = "today";
  try {
    const raw = localStorage.getItem(SCOPE_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<SharedQueryScope>;
      if (parsed.range && VALID_PRESETS.has(parsed.range)) {
        return normalizeCustomScope({
          range: parsed.range as RangePreset,
          customFrom: typeof parsed.customFrom === "number" ? parsed.customFrom : null,
          customTo: typeof parsed.customTo === "number" ? parsed.customTo : null,
          liveEnd: Boolean(parsed.liveEnd),
          tools: Array.isArray(parsed.tools)
            ? parsed.tools.filter((v): v is string => typeof v === "string" && v.length > 0)
            : [],
          devices: Array.isArray(parsed.devices)
            ? parsed.devices.filter((v): v is string => typeof v === "string" && v.length > 0)
            : [],
        });
      }
    }
    const legacyRange = localStorage.getItem("dm_range");
    if (legacyRange && VALID_PRESETS.has(legacyRange) && legacyRange !== "custom") {
      range = legacyRange as RangePreset;
    }
  } catch {
    /* ignore */
  }
  return {
    range,
    customFrom: null,
    customTo: null,
    liveEnd: false,
    tools: [],
    devices: [],
  };
}

export function saveQueryScope(scope: SharedQueryScope): void {
  const safeScope = normalizeCustomScope(scope);
  try {
    localStorage.setItem(SCOPE_STORAGE_KEY, JSON.stringify(safeScope));
    if (safeScope.range !== "custom") {
      localStorage.setItem("dm_range", safeScope.range);
    }
  } catch {
    /* ignore */
  }
}

export interface UsageUrlExtras {
  day?: string | null;
  ws?: string | null;
  model?: string | null;
  session?: string | null;
}

export function parseRouteAndScope(
  pathname: string,
  search: string,
  fallbackScope: SharedQueryScope,
): { route: AppRoute; scope: SharedQueryScope; day: string | null; extras: UsageUrlExtras } {
  const sp = new URLSearchParams(search);
  let route: AppRoute = { tab: "usage", sessionDetail: null };

  const detailMatch = pathname.match(/^\/sessions\/([^/]+)\/([^/]+)$/);
  if (detailMatch) {
    const peerDevice = sp.get("peerDevice");
    try {
      route = {
        tab: "sessions",
        sessionDetail: {
          tool: decodeURIComponent(detailMatch[1]),
          sessionId: decodeURIComponent(detailMatch[2]),
          sessionScope: sp.get("scope") || undefined,
          ...(peerDevice ? { peerDevice } : {}),
        },
      };
    } catch (error) {
      if (!(error instanceof URIError)) throw error;
      route = { tab: "sessions", sessionDetail: null };
    }
  } else if (pathname === "/" || pathname === "/usage") {
    route = { tab: "usage", sessionDetail: null };
  } else if (pathname === "/quota") {
    route = { tab: "quota", sessionDetail: null };
  } else if (pathname === "/sessions") {
    route = { tab: "sessions", sessionDetail: null };
  } else if (pathname === "/mcp" || pathname === "/tools") {
    route = { tab: "extensions", sessionDetail: null, extensionsSection: "mcp" };
  } else if (pathname === "/skills") {
    route = { tab: "extensions", sessionDetail: null, extensionsSection: "skills" };
  } else if (pathname === "/extensions") {
    const sec = sp.get("section") === "skills" ? "skills" : "mcp";
    route = { tab: "extensions", sessionDetail: null, extensionsSection: sec };
  } else if (pathname === "/sync") {
    route = { tab: "settings", sessionDetail: null, settingsSection: "sync" };
  } else if (pathname === "/settings") {
    const rawSec = sp.get("section") ?? "";
    const sec: SettingsSection = VALID_SETTINGS_SECTIONS.has(rawSec)
      ? (rawSec as SettingsSection)
      : "general";
    route = { tab: "settings", sessionDetail: null, settingsSection: sec };
  }

  const scope: SharedQueryScope = normalizeCustomScope({ ...fallbackScope });
  const rangeParam = sp.get("range");
  const fromParam = sp.get("from");
  const toParam = sp.get("to");
  const parsedFrom = fromParam != null && fromParam.trim() !== "" ? Number(fromParam) : Number.NaN;
  const parsedTo = toParam != null && toParam.trim() !== "" ? Number(toParam) : Number.NaN;
  if (Number.isFinite(parsedFrom) && parsedFrom >= 0) {
    const validTo = Number.isFinite(parsedTo) && parsedTo >= 0 ? parsedTo : null;
    if (validTo != null && parsedFrom > validTo) {
      scope.range = "custom";
      scope.customFrom = validTo;
      scope.customTo = parsedFrom;
      scope.liveEnd = false;
    } else {
      scope.range = "custom";
      scope.customFrom = parsedFrom;
      scope.customTo = validTo;
      scope.liveEnd = validTo == null;
    }
  } else if (rangeParam && VALID_PRESETS.has(rangeParam) && rangeParam !== "custom") {
    scope.range = rangeParam as RangePreset;
    scope.customFrom = null;
    scope.customTo = null;
    scope.liveEnd = false;
  }

  const toolParam = sp.get("tool");
  if (toolParam != null) {
    scope.tools =
      toolParam === "all"
        ? []
        : toolParam
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
  }
  const deviceParam = sp.get("device");
  if (deviceParam != null) {
    scope.devices =
      deviceParam === "all"
        ? []
        : deviceParam
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
  }

  const dayParam = sp.get("day");
  const day = dayParam && /^\d{4}-\d{2}-\d{2}$/.test(dayParam) ? dayParam : null;
  const wsParam = sp.get("ws")?.trim() || null;
  const modelParam = sp.get("model")?.trim() || null;
  const sessionParam = sp.get("session")?.trim() || null;
  return {
    route,
    scope,
    day,
    extras: {
      day,
      ws: wsParam,
      model: modelParam,
      session: sessionParam,
    },
  };
}

/** Serialize route + non-secret query scope into a clean browser path + search string. */
export function serializeRouteUrl(
  route: AppRoute,
  scope: SharedQueryScope,
  extras?: UsageUrlExtras & { includeScope?: boolean },
): string {
  const sp = new URLSearchParams();
  let path = "/usage";
  if (route.tab === "sessions" && route.sessionDetail) {
    path = `/sessions/${encodeURIComponent(route.sessionDetail.tool)}/${encodeURIComponent(
      route.sessionDetail.sessionId,
    )}`;
    if (route.sessionDetail.sessionScope) {
      sp.set("scope", route.sessionDetail.sessionScope);
    }
    if (route.sessionDetail.peerDevice) sp.set("peerDevice", route.sessionDetail.peerDevice);
  } else {
    switch (route.tab) {
      case "usage":
        path = "/usage";
        break;
      case "quota":
        path = "/quota";
        break;
      case "sessions":
        path = "/sessions";
        break;
      case "extensions":
        path = "/extensions";
        if (route.extensionsSection && route.extensionsSection !== "mcp") {
          sp.set("section", route.extensionsSection);
        }
        break;
      case "settings":
        path = "/settings";
        if (route.settingsSection && route.settingsSection !== "general") {
          sp.set("section", route.settingsSection);
        }
        break;
      default:
        path = "/usage";
        break;
    }
  }

  const safeScope = normalizeCustomScope(scope);
  const shouldIncludeScope = extras?.includeScope ?? route.tab === "usage";
  if (shouldIncludeScope) {
    if (safeScope.range === "custom" && safeScope.customFrom != null) {
      sp.set("from", String(Math.floor(safeScope.customFrom)));
      if (!safeScope.liveEnd && safeScope.customTo != null) {
        sp.set("to", String(Math.floor(safeScope.customTo)));
      }
    } else {
      sp.set("range", safeScope.range === "custom" ? "today" : safeScope.range);
    }
    sp.set("tool", safeScope.tools.join(",") || "all");
    sp.set("device", safeScope.devices.join(",") || "all");
    if (extras?.day) sp.set("day", extras.day);
    if (extras?.ws) sp.set("ws", extras.ws);
    if (extras?.model) sp.set("model", extras.model);
    if (extras?.session) sp.set("session", extras.session);
  }

  const qs = sp.toString();
  return qs ? `${path}?${qs}` : path;
}
