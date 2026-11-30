/**
 * Data access layer for DoraMonitor.
 * Browser: relative HTTP /api/*.
 * Tauri: the same HTTP API through the owned or attached loopback backend.
 */

export function detectTauri() {
  if (typeof window === "undefined") return false;
  return (
    "__TAURI_INTERNALS__" in window ||
    "__TAURI__" in window ||
    Boolean(window.__TAURI_METADATA__)
  );
}

let bootstrapPromise = null;

async function apiOrigin() {
  if (!detectTauri()) return "";
  if (!bootstrapPromise) {
    bootstrapPromise = import("@tauri-apps/api/core")
      .then((mod) => mod.invoke("desktop_bootstrap"))
      .then((info) => String(info.apiOrigin || "").replace(/\/$/, ""));
  }
  return bootstrapPromise;
}

async function httpJson(url, opts) {
  const origin = await apiOrigin();
  const res = await fetch(`${origin}${url}`, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.message || data.error || res.statusText || "request failed");
    err.data = data;
    err.status = res.status;
    throw err;
  }
  return data;
}

function withHome(params, home) {
  const qs = new URLSearchParams(params || {});
  if (home) qs.set("home", home);
  return qs;
}

/** GET /api/catalog/prices — models.dev entry prices (price page online update) */
export async function fetchCatalogPrices(qs = "") {
  return httpJson(`/api/catalog/prices?${qs}`);
}

export async function fetchDesktopBootstrap() {
  if (!detectTauri()) return null;
  return import("@tauri-apps/api/core").then((mod) => mod.invoke("desktop_bootstrap"));
}

export async function fetchHealth() {
  return httpJson("/api/health");
}

/** GET /api/paths */
export async function fetchPaths() {
  return httpJson("/api/paths");
}

/** GET /api/prices */
export async function fetchPrices() {
  return httpJson("/api/prices");
}

/** GET /api/summary */
export async function fetchSummary(home, range = "30d", refresh = false, tool = "all", device = "all") {
  const qs = withHome({ range }, home);
  if (refresh) qs.set("refresh", "1");
  if (tool && tool !== "all") qs.set("tool", tool);
  if (device && device !== "all") qs.set("device", device);
  return httpJson(`/api/summary?${qs.toString()}`);
}

/** GET /api/quota — Kimi 5-hour / weekly quota windows with reset times.
 *  tool="codex" reads the rate_limits snapshot from Codex rollout files. */
export async function fetchQuota(refresh = false, tool = null, scope = null, accountKey = null, { lite = false, deviceScope = "all" } = {}) {
  const qs = new URLSearchParams();
  if (refresh) qs.set("refresh", "1");
  if (tool) qs.set("tool", tool);
  if (scope) qs.set("scope", scope);
  if (accountKey) qs.set("accountKey", accountKey);
  if (deviceScope && deviceScope !== "all") qs.set("deviceScope", deviceScope);
  if (lite) qs.set("lite", "1");
  const q = qs.toString();
  return httpJson(`/api/quota${q ? `?${q}` : ""}`);
}

export async function fetchQuotaAccounts(tool) {
  const qs = new URLSearchParams({ tool });
  return httpJson(`/api/quota/accounts?${qs}`);
}

export async function fetchQuotaCapacityHistory({ tool, accountKey, scope, deviceScope = "all", window, cacheHitRate, estimateKind = "standard", minConfidenceScore, limit = 30, offset = 0 }) {
  const qs = new URLSearchParams({ tool, accountKey, scope, window, estimateKind, limit: String(limit), offset: String(offset) });
  if (deviceScope && deviceScope !== "all") qs.set("deviceScope", deviceScope);
  if (cacheHitRate !== undefined) qs.set("cacheHitRate", String(cacheHitRate));
  if (minConfidenceScore !== undefined) qs.set("minConfidenceScore", String(minConfidenceScore));
  return httpJson(`/api/quota/capacity/history?${qs.toString()}`);
}

export async function fetchQuotaSampleHistory({ tool, accountKey, window, limit = 20, offset = 0, changesOnly = "1" }) {
  const qs = new URLSearchParams({ tool, accountKey, window, limit: String(limit), offset: String(offset), changesOnly });
  return httpJson(`/api/quota/samples?${qs.toString()}`);
}

export async function runQuotaCalibration(body) {
  return httpJson("/api/quota/capacity/calibration", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** GET /api/usage/query — workspace/model-dimension aggregates (SQLite store) */
export async function fetchUsageQuery(params = {}) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") qs.set(k, v);
  }
  return httpJson(`/api/usage/query?${qs.toString()}`);
}

/** GET /api/usage/records — paginated per-request rows (full history) */
export async function fetchUsageRecords(params = {}) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") qs.set(k, String(v));
  }
  return httpJson(`/api/usage/records?${qs.toString()}`);
}

/** GET /api/usage/peer-workspaces — hashed peer workspace daily totals (FP-06) */
export async function fetchPeerWorkspaces(device = "all", tool = "all", range = "all", { from, to } = {}) {
  const qs = new URLSearchParams({ device });
  if (tool && tool !== "all") qs.set("tool", tool);
  if (from != null) qs.set("from", String(from));
  if (to != null) qs.set("to", String(to));
  if (from == null && to == null && range && range !== "all") qs.set("range", range);
  return httpJson(`/api/usage/peer-workspaces?${qs.toString()}`);
}

/** GET /api/workspace-aliases */
export async function fetchWorkspaceAliases() {
  return httpJson("/api/workspace-aliases");
}

/** POST /api/workspace-aliases — set (alias non-empty) or clear (empty) */
export async function saveWorkspaceAlias(workspaceKey, alias) {
  return httpJson("/api/workspace-aliases", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ workspaceKey, alias }),
  });
}

/** GET /api/version-check — npm latest-version probe (server-cached 6h) */
export async function fetchVersionCheck(force = false) {
  return httpJson(`/api/version-check${force ? "?force=1" : ""}`);
}

/** POST /api/update/apply — spawn the detached self-updater */
export async function applyUpdate() {
  return httpJson("/api/update/apply", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ confirm: true }),
  });
}

/** GET /api/update/status — progress of the detached updater */
export async function fetchUpdateStatus() {
  return httpJson("/api/update/status");
}

/** GET /api/settings — display, dashboard, quota and sync preferences */
export async function fetchSettings() {
  return httpJson("/api/settings");
}

/** POST /api/settings — save display, dashboard, quota and sync preferences */
export async function saveSettings(body) {
  return httpJson("/api/settings", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

export async function fetchSyncStatus() {
  return httpJson("/api/sync");
}

export async function syncNow() {
  return httpJson("/api/sync", { method: "POST" });
}

/** GET /api/ccswitch — bridge status (incl. ccs-ssh-sync conflict pause) */
export async function fetchCcSwitchStatus() {
  return httpJson("/api/ccswitch");
}

/** POST /api/ccswitch — run one bridge pass now */
export async function ccSwitchSyncNow() {
  return httpJson("/api/ccswitch", { method: "POST" });
}

/** GET /api/tools — AI tool availability list */
export async function fetchTools() {
  return httpJson("/api/tools");
}

/** GET /api/sessions */
export async function fetchSessions(home, status = "active", workspace = null) {
  const qs = withHome({ status }, home);
  if (workspace) qs.set("workspace", workspace);
  return httpJson(`/api/sessions?${qs.toString()}`);
}

async function sessionPost(webPath, home, body) {
  const qs = withHome({}, home);
  return httpJson(`/api/sessions/${webPath}?${qs.toString()}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

export async function archiveSession(home, workspaceId, sessionId) {
  return sessionPost("archive", home, { workspaceId, sessionId });
}

export async function unarchiveSession(home, workspaceId, sessionId) {
  return sessionPost("unarchive", home, { workspaceId, sessionId });
}

export async function deleteSession(home, workspaceId, sessionId, status) {
  return sessionPost("delete", home, {
    workspaceId,
    sessionId,
    status: status || null,
    confirm: true,
  });
}

export async function deleteWorkspace(home, workspaceId) {
  const qs = withHome({}, home);
  return httpJson(`/api/workspaces/delete?${qs.toString()}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ workspaceId, confirm: true }),
  });
}

/** GET /api/sessions/preview */
export async function fetchSessionPreview(home, workspaceId, sessionId, status) {
  const qs = withHome({ workspaceId, sessionId }, home);
  if (status) qs.set("status", status);
  return httpJson(`/api/sessions/preview?${qs.toString()}`);
}

// Model configuration (config.toml) + provider catalog.

/** GET /api/config */
export async function fetchConfig(home) {
  const qs = withHome({}, home);
  return httpJson(`/api/config?${qs.toString()}`);
}

/** POST /api/config/providers */
export async function saveProvider(home, body) {
  return httpJson("/api/config/providers", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ home: home || "", ...body }),
  });
}

/** DELETE /api/config/providers/<id> */
export async function deleteProvider(home, providerId) {
  const qs = withHome({}, home);
  return httpJson(`/api/config/providers/${encodeURIComponent(providerId)}?${qs.toString()}`, {
    method: "DELETE",
  });
}

/** POST /api/config/providers/<id>/models */
export async function saveModel(home, providerId, body) {
  return httpJson(`/api/config/providers/${encodeURIComponent(providerId)}/models`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ home: home || "", ...body }),
  });
}

/** DELETE /api/config/models/<alias> */
export async function deleteModel(home, alias) {
  const qs = withHome({}, home);
  return httpJson(`/api/config/models/${encodeURIComponent(alias)}?${qs.toString()}`, {
    method: "DELETE",
  });
}

/** POST /api/config/default-model */
export async function setDefaultModel(home, alias) {
  return httpJson("/api/config/default-model", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ home: home || "", alias }),
  });
}

/** POST /api/config/secondary-model */
export async function setSecondaryModel(home, body) {
  return httpJson("/api/config/secondary-model", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ home: home || "", ...body }),
  });
}

/** GET /api/catalog */
export async function fetchCatalog(home, refresh = false) {
  const qs = withHome({}, home);
  if (refresh) qs.set("refresh", "1");
  return httpJson(`/api/catalog?${qs.toString()}`);
}

/** POST /api/catalog/import */
export async function importCatalog(home, body) {
  return httpJson("/api/catalog/import", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ home: home || "", ...body }),
  });
}

/**
 * Open an external URL. Tauri shell (shell:allow-open) opens the system
 * browser; the web build falls back to a new tab.
 */
export async function openExternal(url) {
  if (detectTauri()) {
    try {
      const { open } = await import("@tauri-apps/plugin-shell");
      await open(url);
      return;
    } catch {
      // Fall through to window.open when the plugin is unavailable.
    }
  }
  window.open(url, "_blank", "noopener,noreferrer");
}
