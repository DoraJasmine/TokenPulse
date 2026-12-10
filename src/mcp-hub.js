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
const { validateServerSpec, specTransportType, resolveServerUrl } = require("./mcp/validation");
const { atomicWriteJson, readJsonObject } = require("./mcp/util");
const {
  APP_META,
  emptyApps,
  createAdapters,
  readMcpMapFromFile,
  projectMcpTargets,
  writeProjectMcpEntry,
} = require("./mcp/adapters");
const { discoverProjectRoots } = require("./project-discovery");
const { readGeminiPluginStates, isDisabledOrBuiltinPlugin } = require("./tool-roots");
const { looksLikeSecret } = require("./redact");

/**
 * Flag names whose value is a credential — `--api-key`, `--token`, `-k`, …
 * Only the flag form is matched, so a positional argument that happens to be
 * the word "key" is left alone.
 */
const SECRET_ARG_RE =
  /^--?(?:api[_-]?key|apikey|key|token|access[_-]?token|auth[_-]?token|secret|client[_-]?secret|password|passwd|pass|pwd|credential|credentials|bearer|authorization|sig|signature|session[_-]?token)$/i;

/** Query parameters that carry a credential in an MCP server URL. */
const SECRET_PARAM_RE =
  /^(?:api[_-]?key|apikey|key|token|access[_-]?token|auth|authorization|secret|client[_-]?secret|password|passwd|sig|signature)$/i;

const HUB_VERSION = 1;

function defaultHubPath() {
  return path.join(os.homedir(), ".doramonitor", "mcp-hub.json");
}

function createHub(options = {}) {
  const hubPath = options.hubPath || defaultHubPath();
  const adapters = createAdapters(options);
  const byId = new Map(adapters.map((a) => [a.id, a]));
  const isCustomHub = options.hubPath !== undefined && options.hubPath !== defaultHubPath();
  const includeProjects =
    options.includeProjects !== undefined ? Boolean(options.includeProjects) : !isCustomHub;
  const includePlugins =
    options.includePlugins !== undefined ? Boolean(options.includePlugins) : !isCustomHub;

  function emptyStore() {
    return { version: HUB_VERSION, servers: {}, projectDrafts: {} };
  }

  function normalizeStore(raw) {
    const out = emptyStore();
    if (!raw || typeof raw !== "object") return out;
    const servers = raw.servers && typeof raw.servers === "object" ? raw.servers : {};
    for (const [id, entry] of Object.entries(servers)) {
      const server = normalizeServer(id, entry);
      if (server) out.servers[server.id] = server;
    }
    const drafts =
      raw.projectDrafts && typeof raw.projectDrafts === "object" ? raw.projectDrafts : {};
    for (const [key, entry] of Object.entries(drafts)) {
      if (!entry || typeof entry !== "object") continue;
      const id = String(entry.id || "").trim();
      const projectPath = String(entry.projectPath || "").trim();
      if (!id || !projectPath) continue;
      if (!entry.server || !validateServerSpec(entry.server).ok) continue;
      out.projectDrafts[`${projectPath}::${id}`] = {
        id,
        name: String(entry.name || id).trim().slice(0, 128) || id,
        server: { ...entry.server },
        projectPath,
        projectName:
          String(entry.projectName || path.basename(projectPath.replace(/[\\/]+$/, "")) || projectPath),
      };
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

  function collectLiveSnapshot() {
    const liveByApp = new Map();
    const appErrors = {};
    for (const adapter of adapters) {
      try {
        const entries = adapter.importEntries();
        const m = new Map();
        for (const e of entries) {
          m.set(e.id, e);
        }
        liveByApp.set(adapter.id, m);
      } catch (err) {
        liveByApp.set(adapter.id, new Map());
        appErrors[adapter.id] = String((err && err.message) || err);
      }
    }
    return { liveByApp, appErrors };
  }

  function discoverScopedServers(store = null) {
    const out = [];
    const seen = new Set();
    const pushScoped = (entry) => {
      if (seen.has(entry.scopedId)) return;
      seen.add(entry.scopedId);
      out.push(entry);
    };

    if (includePlugins) {
      const pluginRoots = [
        { appId: "antigravity", dir: path.join(os.homedir(), ".gemini", "config", "plugins"), label: "Antigravity Plugin" },
        { appId: "claude-code", dir: path.join(os.homedir(), ".claude", "plugins"), label: "Claude Plugin" },
      ];
      for (const root of pluginRoots) {
        if (!fs.existsSync(root.dir)) continue;
        const pluginStates =
          root.appId === "antigravity" ? readGeminiPluginStates(root.dir) : null;
        let ents = [];
        try {
          ents = fs.readdirSync(root.dir, { withFileTypes: true });
        } catch {
          ents = [];
        }
        for (const ent of ents) {
          if (!ent.isDirectory()) continue;
          if (isDisabledOrBuiltinPlugin(root.dir, ent.name, pluginStates)) continue;
          for (const fname of ["mcp_config.json", ".mcp.json"]) {
            const cfg = path.join(root.dir, ent.name, fname);
            if (!fs.existsSync(cfg)) continue;
            for (const srv of readMcpMapFromFile(cfg, "json")) {
              pushScoped({
                scopedId: `plugin::${root.appId}::${ent.name}::${srv.id}`,
                id: srv.id,
                name: srv.id,
                server: srv.server,
                enabled: srv.enabled,
                apps: { [root.appId]: srv.enabled },
                scope: "plugin",
                appId: root.appId,
                sourceLabel: `${root.label}: ${ent.name}`,
                projectPath: null,
                projectName: null,
                livePath: cfg,
                readOnly: true,
              });
            }
          }
        }
      }
    }

    if (includeProjects) {
      const projects = discoverProjectRoots({
        useStore: options.useStore,
        projectRoots: options.projectRoots,
        claudeConfigPath: options.claudeJsonPath,
      });
      const byProjAndId = new Map();
      const mergeProjectSrv = ({ projDir, projName, appId, srv, livePath }) => {
        const key = `${projDir}::${srv.id}`;
        let item = byProjAndId.get(key);
        if (!item) {
          const apps = emptyApps();
          item = {
            scopedId: `project::${projDir}::${srv.id}`,
            id: srv.id,
            name: srv.id,
            server: srv.server,
            enabled: srv.enabled,
            apps,
            scope: "project",
            appId,
            appIds: [],
            sourceLabel: projName,
            projectPath: projDir,
            projectName: projName,
            livePath,
            livePaths: [],
            readOnly: false,
          };
          byProjAndId.set(key, item);
          pushScoped(item);
        }
        if (Object.prototype.hasOwnProperty.call(item.apps, appId)) {
          item.apps[appId] = srv.enabled !== false;
        }
        if (!item.appIds.includes(appId)) item.appIds.push(appId);
        if (livePath && !item.livePaths.includes(livePath)) item.livePaths.push(livePath);
        if (srv.enabled) item.enabled = true;
      };

      for (const proj of projects) {
        for (const c of projectMcpTargets(proj.path)) {
          for (const srv of readMcpMapFromFile(c.file, c.fmt)) {
            mergeProjectSrv({
              projDir: proj.path,
              projName: proj.name,
              appId: c.appId,
              srv,
              livePath: c.file,
            });
          }
        }
      }

      // Claude Code per-project mcpServers inside ~/.claude.json
      try {
        const claudeJson = options.claudeJsonPath || path.join(os.homedir(), ".claude.json");
        if (fs.existsSync(claudeJson)) {
          const doc = readJsonObject(claudeJson, { missing: {} });
          for (const [projDir, projCfg] of Object.entries(doc.projects || {})) {
            const map = projCfg && projCfg.mcpServers;
            if (!map || typeof map !== "object") continue;
            const projName = path.basename(projDir.replace(/[\\/]+$/, "")) || projDir;
            for (const [srvId, raw] of Object.entries(map)) {
              if (!raw || typeof raw !== "object") continue;
              const url = resolveServerUrl(raw);
              const spec = { ...raw, ...(url && !raw.url ? { url } : {}) };
              delete spec.serverUrl;
              delete spec.httpUrl;
              delete spec.disabled;
              delete spec.enabled;
              if (!validateServerSpec(spec).ok) continue;
              const enabled = raw.disabled !== true && raw.enabled !== false;
              mergeProjectSrv({
                projDir,
                projName,
                appId: "claude-code",
                srv: { id: srvId, server: spec, enabled },
                livePath: claudeJson,
              });
            }
          }
        }
      } catch {
        /* ignore malformed ~/.claude.json projects */
      }
      // Disabled project MCP drafts (preserved when user toggles all apps off in a project)
      const drafts = (store && store.projectDrafts) || {};
      for (const draft of Object.values(drafts)) {
        if (!draft.projectPath || !fs.existsSync(draft.projectPath)) continue;
        const key = `${draft.projectPath}::${draft.id}`;
        if (byProjAndId.has(key)) continue;
        pushScoped({
          scopedId: `project::${draft.projectPath}::${draft.id}`,
          id: draft.id,
          name: draft.name || draft.id,
          server: draft.server,
          enabled: false,
          apps: emptyApps(),
          scope: "project",
          appId: null,
          appIds: [],
          sourceLabel: draft.projectName,
          projectPath: draft.projectPath,
          projectName: draft.projectName,
          livePath: null,
          livePaths: [],
          readOnly: false,
        });
      }
    }

    return out.sort((a, b) =>
      `${a.scope}:${a.projectName || a.sourceLabel || ""}:${a.id}`.localeCompare(
        `${b.scope}:${b.projectName || b.sourceLabel || ""}:${b.id}`
      )
    );
  }

  function listProjectRoots() {
    if (!includeProjects) return [];
    return discoverProjectRoots({
      useStore: options.useStore,
      projectRoots: options.projectRoots,
      claudeConfigPath: options.claudeJsonPath,
    });
  }

  function list() {
    const store = load();
    const { liveByApp, appErrors } = collectLiveSnapshot();
    const unmanagedMap = new Map();

    const servers = Object.values(store.servers)
      .map((s) => {
        const apps = { ...s.apps };
        for (const adapter of adapters) {
          if (appErrors[adapter.id]) continue;
          const liveMap = liveByApp.get(adapter.id);
          const entry = liveMap ? liveMap.get(s.id) : null;
          if (entry) {
            apps[adapter.id] = entry.enabled !== false;
          } else {
            let cfgExists = false;
            try {
              cfgExists = fs.existsSync(adapter.configPath());
            } catch {
              cfgExists = false;
            }
            if (cfgExists) apps[adapter.id] = false;
          }
        }
        return { ...s, apps, scope: "global", projectPath: null, projectName: null };
      })
      .sort((a, b) => a.id.localeCompare(b.id));

    for (const adapter of adapters) {
      if (appErrors[adapter.id]) continue;
      const liveMap = liveByApp.get(adapter.id);
      if (!liveMap) continue;
      for (const entry of liveMap.values()) {
        if (store.servers[entry.id]) continue;
        let item = unmanagedMap.get(entry.id);
        if (!item) {
          item = {
            id: entry.id,
            name: entry.id,
            server: entry.server,
            apps: emptyApps(),
            appIds: [],
          };
          unmanagedMap.set(entry.id, item);
        }
        item.apps[adapter.id] = entry.enabled !== false;
        if (!item.appIds.includes(adapter.id)) item.appIds.push(adapter.id);
      }
    }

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
        return { ...a, livePath, present, error: appErrors[a.id] || null };
      }),
      servers,
      unmanaged: [...unmanagedMap.values()].sort((a, b) => a.id.localeCompare(b.id)),
      scopedServers: discoverScopedServers(store),
      projects: listProjectRoots(),
      hubPath,
    };
  }

  function upsertProjectServer(raw) {
    const id = String(raw.id || "").trim();
    const projectPath = String(raw.projectPath || "").trim();
    if (!id || id.length > 128) {
      const err = new Error("invalid_mcp_id");
      err.code = "mcp_validation";
      throw err;
    }
    if (!projectPath || !fs.existsSync(projectPath) || !fs.statSync(projectPath).isDirectory()) {
      const err = new Error("invalid_project_path");
      err.code = "mcp_validation";
      throw err;
    }
    const spec =
      raw.server && typeof raw.server === "object" && !Array.isArray(raw.server)
        ? { ...raw.server }
        : null;
    const check = validateServerSpec(spec);
    if (!check.ok) {
      const err = new Error(check.error);
      err.code = "mcp_validation";
      throw err;
    }
    const appsMap = raw.apps && typeof raw.apps === "object" ? raw.apps : {};
    const anyAppWanted = APP_META.some((a) => appsMap[a.id] === true);
    const projectName = path.basename(projectPath.replace(/[\\/]+$/, "")) || projectPath;
    const store = load();
    const draftKey = `${projectPath}::${id}`;
    if (!anyAppWanted) {
      store.projectDrafts[draftKey] = {
        id,
        name: String(raw.name || id).trim() || id,
        server: spec,
        projectPath,
        projectName,
      };
      save(store);
    } else if (store.projectDrafts[draftKey]) {
      delete store.projectDrafts[draftKey];
      save(store);
    }

    const targets = projectMcpTargets(projectPath);
    const applyResults = [];
    for (const t of targets) {
      if (t.appId === "vscode") continue;
      const want = appsMap[t.appId] === true;
      if (t.onlyIfPresent && want && !fs.existsSync(t.file) && !fs.existsSync(path.dirname(t.file))) {
        continue;
      }
      try {
        const r = writeProjectMcpEntry(t, id, want ? spec : null);
        applyResults.push({ app: t.appId, ok: true, skipped: Boolean(r && r.skipped) });
      } catch (err) {
        applyResults.push({ app: t.appId, ok: false, error: String(err.message || err) });
      }
    }
    return {
      server: {
        id,
        name: String(raw.name || id).trim() || id,
        server: spec,
        apps: appsMap,
        scope: "project",
        projectPath,
        projectName,
      },
      applyResults,
      ...list(),
    };
  }

  function removeProjectServer(id, projectPath) {
    if (!id || !projectPath || !fs.existsSync(projectPath)) {
      const err = new Error("mcp_not_found");
      err.code = "mcp_not_found";
      throw err;
    }
    const store = load();
    const draftKey = `${projectPath}::${id}`;
    if (store.projectDrafts[draftKey]) {
      delete store.projectDrafts[draftKey];
      save(store);
    }
    const applyResults = [];
    for (const t of projectMcpTargets(projectPath)) {
      try {
        const r = writeProjectMcpEntry(t, id, null);
        applyResults.push({ app: t.appId, ok: true, skipped: Boolean(r && r.skipped) });
      } catch (err) {
        applyResults.push({ app: t.appId, ok: false, error: String(err.message || err) });
      }
    }
    return { removed: id, scope: "project", projectPath, applyResults, ...list() };
  }

  function transportEqual(a, b) {
    const norm = (s) => {
      const o = {
        type: specTransportType(s),
      };
      for (const k of ["command", "args", "env", "cwd", "headers"]) {
        if (s && s[k] !== undefined) o[k] = s[k];
      }
      const url = resolveServerUrl(s);
      if (url) o.url = url;
      return o;
    };
    return JSON.stringify(norm(a)) === JSON.stringify(norm(b));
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

  function applyServer(store, server, previousApps = null, liveByApp = null) {
    const results = [];
    const prev = previousApps || emptyApps();
    const live = liveByApp || collectLiveSnapshot().liveByApp;
    for (const adapter of adapters) {
      const want = server.apps[adapter.id] === true;
      const was = prev[adapter.id] === true;
      const liveHas = live.get(adapter.id)?.has(server.id) === true;
      if (!want && !was && !liveHas) continue;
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

  function upsert(raw, { apply = true, scope = null, projectPath = null } = {}) {
    const effScope = raw?.scope || scope || "global";
    const effProj = raw?.projectPath || projectPath || null;
    if (effScope === "project") {
      return upsertProjectServer({ ...raw, scope: "project", projectPath: effProj });
    }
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

  function remove(id, { apply = true, scope = "global", projectPath = null } = {}) {
    if (scope === "project") {
      return removeProjectServer(id, projectPath);
    }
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

  /**
   * Redact a CLI argument that carries a secret.
   *
   * stdio MCP servers routinely take credentials as flags —
   * `npx -y some-server --api-key sk-live…` — and the old sanitizer only
   * masked `env`/`headers`, so those keys travelled to every paired device
   * through the sync manifest. Handles `--flag value`, `--flag=value` and
   * `-p value`; the value is replaced with `***` and the flag name kept so
   * the peer can still see which credential it must supply locally.
   */
  function redactArg(arg, next) {
    const s = String(arg);
    const inline = /^(--?[A-Za-z0-9][A-Za-z0-9_.-]*)=(.+)$/.exec(s);
    if (inline) {
      return SECRET_ARG_RE.test(inline[1]) ? `${inline[1]}=***` : s;
    }
    if (SECRET_ARG_RE.test(s) && next != null && !String(next).startsWith("-")) {
      return { arg: s, consumedNext: true };
    }
    return s;
  }

  /** Strip userinfo and credential-bearing query params from a server URL. */
  function redactUrl(raw) {
    let u;
    try {
      u = new URL(String(raw));
    } catch {
      // Unparseable — if it looks secret-bearing, drop the whole value.
      return looksLikeSecret(String(raw)) ? "***" : raw;
    }
    if (u.username || u.password) {
      u.username = "***";
      u.password = "";
    }
    for (const key of [...u.searchParams.keys()]) {
      if (SECRET_PARAM_RE.test(key)) u.searchParams.set(key, "***");
    }
    return u.toString();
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
    if (Array.isArray(out.server.args)) {
      const masked = [];
      let redacted = false;
      for (let i = 0; i < out.server.args.length; i += 1) {
        const arg = out.server.args[i];
        const res = redactArg(arg, out.server.args[i + 1]);
        if (res && typeof res === "object") {
          masked.push(res.arg, "***");
          i += 1;
          redacted = true;
        } else {
          if (res !== String(arg)) redacted = true;
          masked.push(res);
        }
      }
      out.server.args = masked;
      if (redacted) out.server.hasArgs = true;
    }
    if (typeof out.server.url === "string" && out.server.url) {
      out.server.url = redactUrl(out.server.url);
    }
    for (const key of ["serverUrl", "httpUrl"]) {
      if (typeof out.server[key] === "string" && out.server[key]) {
        out.server[key] = redactUrl(out.server[key]);
      }
    }
    return out;
  }

  function sanitizeForSync() {
    const store = load();
    const scopedServers = discoverScopedServers(store).map((s) => {
      const sanitized = sanitizeServer({
        id: s.id,
        name: s.name,
        apps: s.apps || {},
        description: null,
        tags: [],
        server: s.server,
      });
      return {
        ...sanitized,
        scopedId: s.scopedId,
        scope: s.scope,
        appId: s.appId,
        enabled: s.enabled !== false,
        sourceLabel: s.sourceLabel || null,
        projectName: s.projectName || null,
        readOnly: true,
      };
    });
    return {
      version: HUB_VERSION,
      device: os.hostname(),
      exportedAt: new Date().toISOString(),
      apps: APP_META.map((a) => a.id),
      servers: Object.values(store.servers)
        .map(sanitizeServer)
        .sort((a, b) => a.id.localeCompare(b.id)),
      scopedServers,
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
