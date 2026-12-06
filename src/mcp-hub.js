"use strict";

/**
 * Local MCP hub — DoraMonitor's source of truth for multi-app MCP enablement.
 *
 * Adapters cover DoraMonitor's supported CLI apps (claude / codex / gemini /
 * kimi / dsh / omp / zcode / antigravity / cursor). Secrets stay in the local hub file; sync
 * manifests use sanitizeForSync().
 */

const fs = require("fs");
const path = require("path");
const os = require("os");
const { validateServerSpec } = require("./mcp/validation");
const { atomicWriteJson, readJsonObject } = require("./mcp/util");
const { APP_META, emptyApps, createAdapters } = require("./mcp/adapters");

const HUB_VERSION = 1;

function defaultHubPath() {
  return path.join(os.homedir(), ".doramonitor", "mcp-hub.json");
}

function createHub(options = {}) {
  const hubPath = options.hubPath || defaultHubPath();
  const adapters = createAdapters(options);
  const byId = new Map(adapters.map((a) => [a.id, a]));

  function emptyStore() {
    return { version: HUB_VERSION, servers: {} };
  }

  function load() {
    if (!fs.existsSync(hubPath)) return emptyStore();
    try {
      const raw = readJsonObject(hubPath, { missing: emptyStore() });
      return normalizeStore(raw);
    } catch {
      return emptyStore();
    }
  }

  function save(store) {
    const normalized = normalizeStore(store);
    fs.mkdirSync(path.dirname(hubPath), { recursive: true });
    atomicWriteJson(hubPath, normalized);
    return normalized;
  }

  function normalizeStore(raw) {
    const out = emptyStore();
    if (!raw || typeof raw !== "object") return out;
    const servers = raw.servers && typeof raw.servers === "object" ? raw.servers : {};
    for (const [id, entry] of Object.entries(servers)) {
      const server = normalizeServer(id, entry);
      if (server) out.servers[server.id] = server;
    }
    return out;
  }

  function normalizeServer(fallbackId, entry) {
    if (!entry || typeof entry !== "object") return null;
    const id = String(entry.id || fallbackId || "").trim();
    if (!id || id.length > 128) return null;
    const server =
      entry.server && typeof entry.server === "object" && !Array.isArray(entry.server)
        ? { ...entry.server }
        : null;
    if (!server) return null;
    const check = validateServerSpec(server);
    if (!check.ok) return null;
    const apps = emptyApps();
    const rawApps = entry.apps && typeof entry.apps === "object" ? entry.apps : {};
    for (const meta of APP_META) {
      apps[meta.id] = rawApps[meta.id] === true;
    }
    return {
      id,
      name: String(entry.name || id).trim().slice(0, 128) || id,
      server,
      apps,
      description:
        typeof entry.description === "string" ? entry.description.slice(0, 500) : null,
      tags: Array.isArray(entry.tags)
        ? entry.tags.filter((t) => typeof t === "string").map((t) => t.slice(0, 64)).slice(0, 20)
        : [],
    };
  }

  function list() {
    const store = load();
    return {
      apps: APP_META.map((a) => {
        const adapter = byId.get(a.id);
        let livePath = null;
        let present = false;
        try {
          livePath = adapter ? adapter.configPath() : null;
          present = adapter ? adapter.shouldSync() : false;
        } catch {
          livePath = null;
        }
        return { ...a, livePath, present };
      }),
      servers: Object.values(store.servers).sort((a, b) => a.id.localeCompare(b.id)),
      hubPath,
    };
  }

  function transportEqual(a, b) {
    const keys = ["type", "command", "args", "env", "cwd", "url", "headers"];
    const pick = (s) => {
      const o = {};
      for (const k of keys) if (s && s[k] !== undefined) o[k] = s[k];
      return o;
    };
    return JSON.stringify(pick(a)) === JSON.stringify(pick(b));
  }

  /**
   * Import live configs into the hub. Existing servers only toggle the app
   * flag when transport matches (CC Switch behavior).
   */
  function importFromApps({ apps = null } = {}) {
    const store = load();
    const wanted = apps ? new Set(apps) : null;
    let imported = 0;
    const skipped = [];
    const perApp = {};

    for (const adapter of adapters) {
      if (wanted && !wanted.has(adapter.id)) continue;
      let entries = [];
      try {
        entries = adapter.importEntries();
      } catch (err) {
        perApp[adapter.id] = { ok: false, error: String(err.message || err) };
        continue;
      }
      let count = 0;
      for (const entry of entries) {
        const existing = store.servers[entry.id];
        if (existing) {
          if (!transportEqual(existing.server, entry.server)) {
            skipped.push(`${entry.id}@${adapter.id}: transport conflict`);
            continue;
          }
          if (entry.enabled && !existing.apps[adapter.id]) {
            existing.apps[adapter.id] = true;
            count += 1;
          } else if (!entry.enabled && existing.apps[adapter.id]) {
            existing.apps[adapter.id] = false;
            count += 1;
          }
        } else {
          const server = normalizeServer(entry.id, {
            id: entry.id,
            name: entry.id,
            server: entry.server,
            apps: { [adapter.id]: entry.enabled !== false },
          });
          if (!server) {
            skipped.push(`${entry.id}@${adapter.id}: invalid`);
            continue;
          }
          store.servers[server.id] = server;
          imported += 1;
          count += 1;
        }
      }
      perApp[adapter.id] = { ok: true, changed: count };
    }

    save(store);
    return { imported, skipped, perApp, ...list() };
  }

  function applyServer(store, server, previousApps = null) {
    const results = [];
    const prev = previousApps || emptyApps();
    for (const adapter of adapters) {
      const want = server.apps[adapter.id] === true;
      const was = prev[adapter.id] === true;
      if (!want && !was) continue;
      try {
        const out = adapter.sync(server.id, want ? server.server : null);
        results.push({
          app: adapter.id,
          ok: true,
          skipped: !!(out && out.skipped),
        });
      } catch (err) {
        results.push({
          app: adapter.id,
          ok: false,
          error: String(err.message || err),
        });
      }
    }
    return results;
  }

  function upsert(raw, { apply = true } = {}) {
    const store = load();
    const previous = store.servers[raw.id] || null;
    const server = normalizeServer(raw.id, raw);
    if (!server) {
      const check = validateServerSpec(raw?.server);
      const err = new Error(check.ok === false ? check.error : "invalid_mcp_server");
      err.code = "mcp_validation";
      throw err;
    }
    const check = validateServerSpec(server.server);
    if (!check.ok) {
      const err = new Error(check.error);
      err.code = "mcp_validation";
      throw err;
    }
    store.servers[server.id] = server;
    save(store);
    let applyResults = [];
    if (apply) {
      applyResults = applyServer(store, server, previous ? previous.apps : null);
    }
    return { server, applyResults, ...list() };
  }

  function remove(id, { apply = true } = {}) {
    const store = load();
    const previous = store.servers[id];
    if (!previous) {
      const err = new Error("mcp_not_found");
      err.code = "mcp_not_found";
      throw err;
    }
    delete store.servers[id];
    save(store);
    let applyResults = [];
    if (apply) {
      const ghost = { ...previous, apps: emptyApps() };
      applyResults = applyServer(store, ghost, previous.apps);
    }
    return { removed: id, applyResults, ...list() };
  }

  /** Re-push the enable matrix to every present live config (off → remove leftover). */
  function applyAll() {
    const store = load();
    const perServer = {};
    const forcePrev = emptyApps();
    for (const a of APP_META) forcePrev[a.id] = true;
    for (const server of Object.values(store.servers)) {
      perServer[server.id] = applyServer(store, server, forcePrev);
    }
    return { perServer, ...list() };
  }

  function sanitizeServer(server) {
    const spec = { ...server.server };
    const out = {
      id: server.id,
      name: server.name,
      apps: { ...server.apps },
      description: server.description,
      tags: [...(server.tags || [])],
      server: { ...spec },
    };
    if (out.server.env && typeof out.server.env === "object") {
      const keys = Object.keys(out.server.env);
      out.server.env = Object.fromEntries(keys.map((k) => [k, "***"]));
      out.server.hasEnv = keys.length > 0;
    }
    if (out.server.headers && typeof out.server.headers === "object") {
      const keys = Object.keys(out.server.headers);
      out.server.headers = Object.fromEntries(keys.map((k) => [k, "***"]));
      out.server.hasHeaders = keys.length > 0;
    }
    return out;
  }

  function sanitizeForSync() {
    const store = load();
    return {
      version: HUB_VERSION,
      device: os.hostname(),
      exportedAt: new Date().toISOString(),
      apps: APP_META.map((a) => a.id),
      servers: Object.values(store.servers)
        .map(sanitizeServer)
        .sort((a, b) => a.id.localeCompare(b.id)),
    };
  }

  function ensureInitialized() {
    if (fs.existsSync(hubPath)) return null;
    return importFromApps();
  }

  return {
    hubPath,
    list,
    load,
    upsert,
    remove,
    importFromApps,
    ensureInitialized,
    applyAll,
    sanitizeForSync,
    adapters,
  };
}

const defaultHub = createHub();

module.exports = {
  HUB_VERSION,
  APP_META,
  createHub,
  defaultHubPath,
  list: (...args) => defaultHub.list(...args),
  upsert: (...args) => defaultHub.upsert(...args),
  remove: (...args) => defaultHub.remove(...args),
  importFromApps: (...args) => defaultHub.importFromApps(...args),
  ensureInitialized: (...args) => defaultHub.ensureInitialized(...args),
  applyAll: (...args) => defaultHub.applyAll(...args),
  sanitizeForSync: (...args) => defaultHub.sanitizeForSync(...args),
};
