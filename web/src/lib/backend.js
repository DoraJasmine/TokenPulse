/**
 * Data access layer for Kimi Code Dashboard.
 * Web: HTTP /api/* via Vite proxy or Node server.
 * Tauri: invoke Rust commands with the same camelCase payload shape.
 */

function detectTauri() {
  if (typeof window === "undefined") return false;
  return (
    "__TAURI_INTERNALS__" in window ||
    "__TAURI__" in window ||
    Boolean(window.__TAURI_METADATA__)
  );
}

let invokeFn = null;
let invokeReady = null;

async function getInvoke() {
  if (!detectTauri()) return null;
  if (invokeFn) return invokeFn;
  if (!invokeReady) {
    invokeReady = import("@tauri-apps/api/core")
      .then((mod) => {
        invokeFn = mod.invoke;
        return invokeFn;
      })
      .catch(() => {
        invokeFn = null;
        return null;
      });
  }
  return invokeReady;
}

async function httpJson(url, opts) {
  const res = await fetch(url, opts);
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
  const invoke = await getInvoke();
  if (invoke) return invoke("get_catalog_prices", { query: qs });
  return httpJson(`/api/catalog/prices?${qs}`);
}

/** GET /api/paths or invoke get_paths */
export async function fetchPaths() {
  const invoke = await getInvoke();
  if (invoke) return invoke("get_paths");
  return httpJson("/api/paths");
}

/** GET /api/prices or invoke get_prices */
export async function fetchPrices() {
  const invoke = await getInvoke();
  if (invoke) return invoke("get_prices");
  return httpJson("/api/prices");
}

/** GET /api/usage/meta — small dashboard shell (tools, devices, sync, model count). */
export async function fetchUsageMeta({ refresh = false, signal } = {}) {
  const qs = new URLSearchParams();
  if (refresh) qs.set("refresh", "1");
  const suffix = qs.toString() ? `?${qs}` : "";
  return httpJson(`/api/usage/meta${suffix}`, { signal });
}

/** GET /api/summary or invoke get_summary */
export async function fetchSummary(home, range = "30d", refresh = false, tool = "all", device = "all") {
  const invoke = await getInvoke();
  if (invoke) {
    // tool/device ride along so the Rust command can honor them once
    // implemented — dropping them silently made the desktop shell always
    // show the merged "all tools / all devices" view.
    return invoke("get_summary", {
      homeOverride: home || null,
      range: range || "30d",
      refresh: Boolean(refresh),
      tool: tool || "all",
      device: device || "all",
    });
  }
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
  // lite=1: windows only — skips capacity estimation (home limits strip).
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
  return httpJson(`/api/quota/capacity/history?${qs}`);
}

export async function fetchQuotaSampleHistory({ tool, accountKey, window, range, signal, limit = 20, offset = 0 }) {
  const qs = new URLSearchParams({ tool, accountKey });
  if (range) {
    qs.set("range", range);
  } else {
    qs.set("changesOnly", "1");
    qs.set("limit", String(limit));
    qs.set("offset", String(offset));
  }
  if (window) qs.set("window", window);
  return httpJson(`/api/quota/samples?${qs}`, { signal });
}

export async function runQuotaCalibration(body) {
  return httpJson("/api/quota/capacity/calibration", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** GET /api/usage/query — workspace/model-dimension aggregates (SQLite store) */
export async function fetchUsageQuery(params = {}, { signal } = {}) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") qs.set(k, v);
  }
  return httpJson(`/api/usage/query?${qs.toString()}`, { signal });
}

/** GET /api/usage/records — paginated per-request rows (full history) */
export async function fetchUsageRecords(params = {}, { signal } = {}) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") qs.set(k, String(v));
  }
  return httpJson(`/api/usage/records?${qs.toString()}`, { signal });
}

/** GET /api/usage/peer-workspaces — hashed peer workspace daily totals (FP-06) */
export async function fetchPeerWorkspaces(device = "all", tool = "all", range = "all", { from, to, signal } = {}) {
  const qs = new URLSearchParams({ device });
  if (tool && tool !== "all") qs.set("tool", tool);
  if (from != null) qs.set("from", String(from));
  if (to != null) qs.set("to", String(to));
  if (from == null && to == null && range && range !== "all") qs.set("range", range);
  return httpJson(`/api/usage/peer-workspaces?${qs.toString()}`, { signal });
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
export async function fetchSettings({ signal } = {}) {
  return httpJson("/api/settings", { signal });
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

/** POST /api/sync/cancel — ask an in-flight manual sync to stop at the next stage boundary */
export async function cancelSync() {
  return httpJson("/api/sync/cancel", { method: "POST" });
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
export async function fetchTools({ signal } = {}) {
  return httpJson("/api/tools", { signal });
}

/** GET /api/mcp — local or peer MCP hub matrix */
export async function fetchMcpHub({ device = "local", mode = null, signal } = {}) {
  const qs = new URLSearchParams();
  if (device && device !== "local") qs.set("device", device);
  if (mode && device !== "local") qs.set("mode", mode);
  const suffix = qs.toString() ? `?${qs}` : "";
  return httpJson(`/api/mcp${suffix}`, { signal });
}

/** POST /api/mcp — upsert one MCP server (local or live peer; supports global/project scope) */
export async function saveMcpServer(server, { apply = true, device = "local" } = {}) {
  const qs = device && device !== "local" ? `?device=${encodeURIComponent(device)}` : "";
  return httpJson(`/api/mcp${qs}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ server, apply, device }),
  });
}

/** POST /api/mcp/delete */
export async function deleteMcpServer(
  id,
  { apply = true, scope = "global", projectPath = null, device = "local" } = {}
) {
  const qs = device && device !== "local" ? `?device=${encodeURIComponent(device)}` : "";
  return httpJson(`/api/mcp/delete${qs}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id, apply, scope, projectPath, device }),
  });
}

/** POST /api/mcp/import — pull from live app configs */
export async function importMcpFromApps(apps = null, { device = "local" } = {}) {
  const qs = device && device !== "local" ? `?device=${encodeURIComponent(device)}` : "";
  return httpJson(`/api/mcp/import${qs}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ apps, device }),
  });
}

/** POST /api/mcp/apply — rewrite live configs from hub matrix */
export async function applyMcpMatrix({ device = "local" } = {}) {
  const qs = device && device !== "local" ? `?device=${encodeURIComponent(device)}` : "";
  return httpJson(`/api/mcp/apply${qs}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ device }),
  });
}

/** POST /api/mcp/check — check stdio handshake / HTTP endpoint connectivity */
export async function checkMcpConnectivity(id = null, { device = "local" } = {}) {
  const qs = device && device !== "local" ? `?device=${encodeURIComponent(device)}` : "";
  return httpJson(`/api/mcp/check${qs}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...(id ? { id } : {}), device }),
  });
}

/** GET /api/skills — local or peer skills hub matrix */
export async function fetchSkillsHub({ device = "local", mode = null, signal } = {}) {
  const qs = new URLSearchParams();
  if (device && device !== "local") qs.set("device", device);
  if (mode && device !== "local") qs.set("mode", mode);
  const suffix = qs.toString() ? `?${qs}` : "";
  return httpJson(`/api/skills${suffix}`, { signal });
}

/** GET /api/hub-peers — manifest + live peer device list */
export async function fetchHubPeers() {
  return httpJson("/api/hub-peers");
}

/** POST /api/skills — upsert skill enable matrix (supports global/project scope & peer device) */
export async function saveSkill(skill, { apply = true, createIfMissing = false, device = "local" } = {}) {
  const qs = device && device !== "local" ? `?device=${encodeURIComponent(device)}` : "";
  return httpJson(`/api/skills${qs}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ skill, apply, createIfMissing, device }),
  });
}

/** POST /api/skills/delete */
export async function deleteSkill(
  id,
  { apply = true, deleteSsot = false, scope = "global", projectPath = null, directory = null, device = "local" } = {}
) {
  const qs = device && device !== "local" ? `?device=${encodeURIComponent(device)}` : "";
  return httpJson(`/api/skills/delete${qs}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id, apply, deleteSsot, scope, projectPath, directory, device }),
  });
}

/** POST /api/skills/import — unmanaged apps and/or sourceDir into SSOT */
export async function importSkills(directories = null, { device = "local" } = {}) {
  const qs = device && device !== "local" ? `?device=${encodeURIComponent(device)}` : "";
  return httpJson(`/api/skills/import${qs}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ directories, device }),
  });
}

/** POST /api/skills/install-project — install an SSOT skill into a project dir */
export async function installSkillToProject(directory, projectPath, appId = "agents", { device = "local" } = {}) {
  const qs = device && device !== "local" ? `?device=${encodeURIComponent(device)}` : "";
  return httpJson(`/api/skills/install-project${qs}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ directory, projectPath, appId, device }),
  });
}

/** POST /api/skills/import with sourceDir — stage a folder into SSOT */
export async function importSkillFromPath(
  sourceDir,
  { directory = null, apps = null, apply = false, device = "local" } = {}
) {
  const qs = device && device !== "local" ? `?device=${encodeURIComponent(device)}` : "";
  return httpJson(`/api/skills/import${qs}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sourceDir, directory, apps, apply, device }),
  });
}

/** POST /api/skills/sync-method */
export async function setSkillsSyncMethod(syncMethod, { device = "local" } = {}) {
  const qs = device && device !== "local" ? `?device=${encodeURIComponent(device)}` : "";
  return httpJson(`/api/skills/sync-method${qs}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ syncMethod, device }),
  });
}

/** POST /api/skills/apply */
export async function applySkillsMatrix({ device = "local" } = {}) {
  const qs = device && device !== "local" ? `?device=${encodeURIComponent(device)}` : "";
  return httpJson(`/api/skills/apply${qs}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ device }),
  });
}

/** GET /api/config-manifest — local + cached peer MCP/Skills manifests */
export async function fetchConfigManifest() {
  return httpJson("/api/config-manifest");
}

/** POST /api/config-manifest/sync — push/pull sanitized manifests */
export async function syncConfigManifest() {
  return httpJson("/api/config-manifest/sync", { method: "POST" });
}

/** GET /api/config-manifest/diff?device= */
export async function fetchConfigManifestDiff(device) {
  const qs = new URLSearchParams({ device });
  return httpJson(`/api/config-manifest/diff?${qs.toString()}`);
}

/** POST /api/config-manifest/apply — confirm apply peer matrix locally */
export async function applyConfigManifest(device) {
  return httpJson("/api/config-manifest/apply", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ device, confirm: true }),
  });
}

const SESSION_CACHE_TTL_MS = 60 * 1000;
const sessionListCache = new Map();
let sessionSourcesCache = null;
let sessionPeersCache = null;

export function invalidateSessionCache() {
  sessionListCache.clear();
  sessionSourcesCache = null;
  // fetchSessionPeers caches for 60 s too; leaving it stale kept a removed
  // peer in the session device list long after `sessions-updated`.
  sessionPeersCache = null;
}

/** GET /api/sessions/sources — available session tools */
export async function fetchSessionSources(refresh = false) {
  if (
    !refresh &&
    sessionSourcesCache &&
    Date.now() - sessionSourcesCache.at < SESSION_CACHE_TTL_MS
  ) {
    return sessionSourcesCache.data;
  }
  const data = await httpJson("/api/sessions/sources");
  sessionSourcesCache = { at: Date.now(), data };
  return data;
}

/** GET /api/sessions — unified multi-tool list (`tool` / `device` optional) */
export async function fetchSessions(
  home,
  status = "active",
  workspace = null,
  tool = null,
  device = "local",
  refresh = false,
  { signal } = {}
) {
  const canCache = !refresh && !signal && !workspace && !tool;
  const cacheKey = canCache
    ? `${home || ""}::${status || "active"}::${device || "local"}`
    : null;
  if (cacheKey) {
    const hit = sessionListCache.get(cacheKey);
    if (hit && Date.now() - hit.at < SESSION_CACHE_TTL_MS) {
      return hit.data;
    }
  }
  const invoke = await getInvoke();
  let data;
  if (invoke) {
    data = await invoke("list_sessions", {
      homeOverride: home || null,
      status: status || "active",
      workspace: workspace || null,
      tool: tool || null,
      device: device || "local",
    });
  } else {
    const qs = withHome({ status }, home);
    if (workspace) qs.set("workspace", workspace);
    if (tool) qs.set("tool", tool);
    if (device && device !== "local") qs.set("device", device);
    if (refresh) qs.set("refresh", "1");
    data = await httpJson(`/api/sessions?${qs.toString()}`, { signal });
  }
  if (cacheKey) {
    sessionListCache.set(cacheKey, { at: Date.now(), data });
  }
  return data;
}

/** GET /api/sessions/peers — configured peer session nodes */
export async function fetchSessionPeers(refresh = false) {
  if (
    !refresh &&
    sessionPeersCache &&
    Date.now() - sessionPeersCache.at < SESSION_CACHE_TTL_MS
  ) {
    return sessionPeersCache.data;
  }
  const data = await httpJson("/api/sessions/peers");
  sessionPeersCache = { at: Date.now(), data };
  return data;
}

async function sessionPost(webPath, command, home, body) {
  const invoke = await getInvoke();
  let res;
  if (invoke) {
    res = await invoke(command, {
      homeOverride: home || null,
      ...body,
    });
  } else {
    const qs = withHome({}, home);
    res = await httpJson(`/api/sessions/${webPath}?${qs.toString()}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }
  invalidateSessionCache();
  return res;
}

export async function archiveSession(home, workspaceId, sessionId, tool = "kimi-code") {
  return sessionPost("archive", "archive_session", home, {
    workspaceId,
    sessionId,
    tool,
  });
}

export async function unarchiveSession(home, workspaceId, sessionId, tool = "kimi-code") {
  return sessionPost("unarchive", "unarchive_session", home, {
    workspaceId,
    sessionId,
    tool,
  });
}

export async function deleteSession(home, workspaceId, sessionId, status, tool = "kimi-code") {
  return sessionPost("delete", "delete_session", home, {
    workspaceId,
    sessionId,
    status: status || null,
    confirm: true,
    tool,
  });
}

export async function deleteWorkspace(home, workspaceId) {
  const invoke = await getInvoke();
  let res;
  if (invoke) {
    res = await invoke("delete_workspace", {
      homeOverride: home || null,
      workspaceId,
      confirm: true,
      force: null,
    });
  } else {
    const qs = withHome({}, home);
    res = await httpJson(`/api/workspaces/delete?${qs.toString()}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workspaceId, confirm: true }),
    });
  }
  invalidateSessionCache();
  return res;
}

/** GET /api/sessions/preview — unified preview (`tool` defaults to kimi-code) */
export async function fetchSessionPreview(
  home,
  workspaceId,
  sessionId,
  status,
  { tool = "kimi-code", sourcePath = null, device = "local", full = true } = {}
) {
  const invoke = await getInvoke();
  if (invoke) {
    return invoke("get_session_preview", {
      homeOverride: home || null,
      workspaceId,
      sessionId,
      status: status || null,
      tool,
      sourcePath,
      device,
    });
  }
  const qs = withHome(
    {
      workspaceId,
      sessionId,
      tool,
    },
    home
  );
  if (status) qs.set("status", status);
  if (sourcePath) qs.set("sourcePath", sourcePath);
  if (full) qs.set("full", "1");
  if (device && device !== "local") qs.set("device", device);
  return httpJson(`/api/sessions/preview?${qs.toString()}`);
}

// ---------------------------------------------------------------------------
// Model configuration (config.toml) + provider catalog
// ---------------------------------------------------------------------------

/** GET /api/config or invoke get_config */
export async function fetchConfig(home) {
  const invoke = await getInvoke();
  if (invoke) return invoke("get_config", { homeOverride: home || null });
  const qs = withHome({}, home);
  return httpJson(`/api/config?${qs.toString()}`);
}

/** POST /api/config/providers or invoke save_provider */
export async function saveProvider(home, body) {
  const invoke = await getInvoke();
  if (invoke) return invoke("save_provider", { homeOverride: home || null, ...body });
  return httpJson("/api/config/providers", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** DELETE /api/config/providers/<id> or invoke delete_provider */
export async function deleteProvider(home, providerId) {
  const invoke = await getInvoke();
  if (invoke) return invoke("delete_provider", { homeOverride: home || null, providerId });
  const qs = withHome({}, home);
  return httpJson(`/api/config/providers/${encodeURIComponent(providerId)}?${qs.toString()}`, {
    method: "DELETE",
  });
}

/** POST /api/config/providers/<id>/models or invoke save_model */
export async function saveModel(home, providerId, body) {
  const invoke = await getInvoke();
  if (invoke) return invoke("save_model", { homeOverride: home || null, providerId, ...body });
  return httpJson(`/api/config/providers/${encodeURIComponent(providerId)}/models`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** DELETE /api/config/models/<alias> or invoke delete_model */
export async function deleteModel(home, alias) {
  const invoke = await getInvoke();
  if (invoke) return invoke("delete_model", { homeOverride: home || null, alias });
  const qs = withHome({}, home);
  return httpJson(`/api/config/models/${encodeURIComponent(alias)}?${qs.toString()}`, {
    method: "DELETE",
  });
}

/** POST /api/config/default-model or invoke set_default_model */
export async function setDefaultModel(home, alias) {
  const invoke = await getInvoke();
  if (invoke) return invoke("set_default_model", { homeOverride: home || null, alias });
  return httpJson("/api/config/default-model", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ alias }),
  });
}

/** POST /api/config/secondary-model or invoke set_secondary_model */
export async function setSecondaryModel(home, body) {
  const invoke = await getInvoke();
  if (invoke) return invoke("set_secondary_model", { homeOverride: home || null, ...body });
  return httpJson("/api/config/secondary-model", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** GET /api/catalog or invoke get_catalog (builtin fallback when offline) */
export async function fetchCatalog(home, refresh = false) {
  const invoke = await getInvoke();
  if (invoke) {
    return invoke("get_catalog", { homeOverride: home || null, refresh: Boolean(refresh) });
  }
  const qs = withHome({}, home);
  if (refresh) qs.set("refresh", "1");
  return httpJson(`/api/catalog?${qs.toString()}`);
}

/** POST /api/catalog/import or invoke import_catalog */
export async function importCatalog(home, body) {
  const invoke = await getInvoke();
  if (invoke) return invoke("import_catalog", { homeOverride: home || null, ...body });
  return httpJson("/api/catalog/import", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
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
    } catch (e) {
      // fall through to window.open when the plugin is unavailable
    }
  }
  window.open(url, "_blank", "noopener,noreferrer");
}
