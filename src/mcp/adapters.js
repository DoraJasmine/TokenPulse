"use strict";

/**
 * Per-app MCP live-config adapters — logic ported from CC Switch `src-tauri/src/mcp/*`.
 * DoraMonitor app ids align with usage tool ids where they exist.
 */

const fs = require("fs");
const path = require("path");
const os = require("os");
const { parse: parseToml, stringify: stringifyToml } = require("smol-toml");
const {
  validateServerSpec,
  specTransportType,
  normalizeTransportAlias,
  resolveServerUrl,
} = require("./validation");
const {
  atomicWriteJson,
  atomicWriteText,
  readJsonObject,
  wrapCommandForWindows,
  expandHome,
  resolveHomePath,
} = require("./util");
const { createJsonMcpFile } = require("./json-file");

function stripUiFields(obj) {
  const out = { ...obj };
  for (const key of [
    "enabled",
    "source",
    "id",
    "name",
    "description",
    "tags",
    "homepage",
    "docs",
    "server",
  ]) {
    delete out[key];
  }
  return out;
}

function normalizeNativeMcpSpec(raw) {
  const obj = { ...(raw && typeof raw === "object" ? raw : {}) };
  const url = resolveServerUrl(obj);
  if (url && !obj.url) obj.url = url;
  delete obj.serverUrl;
  delete obj.httpUrl;
  const normType = normalizeTransportAlias(obj.type);
  if (normType) obj.type = normType;
  else delete obj.type;
  if (!obj.type && obj.url) obj.type = "http";
  else if (!obj.type && obj.command) obj.type = "stdio";
  delete obj.disabled;
  delete obj.enabled;
  return stripUiFields(obj);
}

function makeJsonMapAdapter({
  appId,
  label,
  configPath,
  shouldSync,
  wrapWindows = false,
}) {
  function readMap() {
    const p = configPath();
    if (!fs.existsSync(p)) return {};
    const root = readJsonObject(p, { missing: {} });
    const servers = root.mcpServers;
    if (!servers || typeof servers !== "object" || Array.isArray(servers)) return {};
    return { ...servers };
  }

  function writeMap(map) {
    const p = configPath();
    let root = {};
    if (fs.existsSync(p)) {
      root = readJsonObject(p, { missing: {} });
    }
    if (!root || typeof root !== "object" || Array.isArray(root)) {
      const err = new Error(`Invalid ${label} config root`);
      err.code = "invalid_config";
      throw err;
    }
    const out = {};
    for (const [id, spec] of Object.entries(map)) {
      let obj =
        spec && typeof spec === "object" && !Array.isArray(spec) ? { ...spec } : null;
      if (!obj) {
        const err = new Error(`MCP 服务器 '${id}' 不是对象`);
        err.code = "mcp_validation";
        throw err;
      }
      if (obj.server && typeof obj.server === "object") obj = { ...obj.server };
      obj = stripUiFields(obj);
      if (wrapWindows) wrapCommandForWindows(obj);
      out[id] = obj;
    }
    root.mcpServers = out;
    atomicWriteJson(p, root);
  }

  return {
    id: appId,
    label,
    configPath,
    shouldSync,
    importEntries() {
      if (!fs.existsSync(configPath())) return [];
      const map = readMap();
      const out = [];
      for (const [id, spec] of Object.entries(map)) {
        if (!spec || typeof spec !== "object" || Array.isArray(spec)) continue;
        const enabled = spec.enabled !== false && spec.disabled !== true;
        const cleaned = normalizeNativeMcpSpec(spec);
        const check = validateServerSpec(cleaned);
        if (!check.ok) continue;
        out.push({ id, server: cleaned, enabled });
      }
      return out;
    },
    sync(id, spec) {
      if (!shouldSync()) return { skipped: true };
      const current = readMap();
      if (spec) current[id] = spec;
      else delete current[id];
      writeMap(current);
      return { ok: true };
    },
  };
}

function claudeAdapter(opts = {}) {
  const configPath = () =>
    opts.claudeJsonPath || resolveHomePath(".claude.json");
  const configDir = () => opts.claudeDir || resolveHomePath(".claude");
  return makeJsonMapAdapter({
    appId: "claude-code",
    label: "Claude Code",
    configPath,
    shouldSync: () => fs.existsSync(configDir()) || fs.existsSync(configPath()),
    wrapWindows: true,
  });
}

function geminiAdapter(opts = {}) {
  const configPath = () =>
    opts.geminiSettingsPath || resolveHomePath(".gemini", "settings.json");
  const configDir = () => opts.geminiDir || resolveHomePath(".gemini");
  return makeJsonMapAdapter({
    appId: "gemini",
    label: "Gemini CLI",
    configPath,
    shouldSync: () => fs.existsSync(configDir()),
    wrapWindows: false,
  });
}

function kimiDataDir(opts = {}) {
  if (opts.kimiHome) return opts.kimiHome;
  const env = (process.env.KIMI_CODE_HOME || "").trim();
  if (env) return path.resolve(expandHome(env));
  return resolveHomePath(".kimi-code");
}

function dshHome(opts = {}) {
  if (opts.dshHome) return opts.dshHome;
  const env = (process.env.DSH_HOME || "").trim();
  if (env) return path.resolve(expandHome(env));
  return resolveHomePath(".dsh");
}

function ompAgentDir(opts = {}) {
  if (opts.ompAgentDir) return opts.ompAgentDir;
  const piDir = (process.env.PI_CODING_AGENT_DIR || "").trim();
  if (piDir) return path.resolve(expandHome(piDir));
  const cfgDir = (process.env.PI_CONFIG_DIR || "").trim() || ".omp";
  const primary = resolveHomePath(cfgDir, "agent");
  if (fs.existsSync(primary)) return primary;
  const legacy = resolveHomePath(".pi", "agent");
  if (fs.existsSync(legacy)) return legacy;
  return primary;
}

function zcodeHome(opts = {}) {
  if (opts.zcodeHome) return opts.zcodeHome;
  const env = (process.env.ZCODE_HOME || "").trim();
  if (env) return path.resolve(expandHome(env));
  return resolveHomePath(".zcode");
}

function antigravityHome(opts = {}) {
  if (opts.antigravityHome) return opts.antigravityHome;
  return resolveHomePath(".gemini", "antigravity");
}

function cursorHome(opts = {}) {
  if (opts.cursorHome) return opts.cursorHome;
  return resolveHomePath(".cursor");
}

function grokHome(opts = {}) {
  if (opts.grokHome) return opts.grokHome;
  // Preserve test isolation when tests override cursorHome without grokHome.
  if (opts.cursorHome) return path.join(path.dirname(opts.cursorHome), ".grok");
  const env = (process.env.GROK_HOME || "").trim();
  if (env) return path.resolve(expandHome(env));
  return resolveHomePath(".grok");
}

function grokConfigPath(opts = {}) {
  if (opts.grokConfigPath) return opts.grokConfigPath;
  return path.join(grokHome(opts), "config.toml");
}

function wrapJsonFileAdapter(file) {
  return {
    id: file.appId,
    label: file.label,
    configPath: file.pathFn,
    shouldSync: () => file.shouldSync(),
    importEntries: () => file.importEntries(),
    sync(id, spec) {
      if (!file.shouldSync() && !spec) return { skipped: true };
      // Creating the parent dir is OK when enabling; CC Switch JsonMcpFile writes
      // when the app is managed. Skip only when removing and the file/dir is gone.
      if (!spec && !fs.existsSync(file.pathFn())) return { skipped: true };
      file.sync(id, spec || null);
      return { ok: true };
    },
  };
}

function kimiAdapter(opts = {}) {
  const file = createJsonMcpFile({
    label: "Kimi Code",
    appId: "kimi-code",
    pathFn: () => path.join(kimiDataDir(opts), "mcp.json"),
    transportKey: true,
  });
  return wrapJsonFileAdapter(file);
}

function dshAdapter(opts = {}) {
  const file = createJsonMcpFile({
    label: "dsh",
    appId: "dsh",
    pathFn: () => path.join(dshHome(opts), "mcp.json"),
    transportKey: false,
  });
  return wrapJsonFileAdapter(file);
}

function ompAdapter(opts = {}) {
  const file = createJsonMcpFile({
    label: "Oh My Pi",
    appId: "omp",
    pathFn: () => path.join(ompAgentDir(opts), "mcp.json"),
    transportKey: false,
  });
  return wrapJsonFileAdapter(file);
}

function zcodeAdapter(opts = {}) {
  const home = () => zcodeHome(opts);
  const configPath = () => path.join(home(), "cli", "config.json");
  const readDoc = () => {
    const p = configPath();
    if (!fs.existsSync(p)) return {};
    return readJsonObject(p, { missing: {} });
  };
  return {
    id: "zcode",
    label: "ZCode",
    configPath,
    shouldSync: () => fs.existsSync(home()) || fs.existsSync(configPath()),
    importEntries() {
      if (!fs.existsSync(configPath())) return [];
      const doc = readDoc();
      const map =
        (doc?.mcp?.servers && typeof doc.mcp.servers === "object" && !Array.isArray(doc.mcp.servers)
          ? doc.mcp.servers
          : null) ||
        (doc?.servers && typeof doc.servers === "object" && !Array.isArray(doc.servers)
          ? doc.servers
          : null) ||
        (doc?.mcpServers && typeof doc.mcpServers === "object" && !Array.isArray(doc.mcpServers)
          ? doc.mcpServers
          : {}) ||
        {};
      const out = [];
      for (const [id, raw] of Object.entries(map)) {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
        const enabled = raw.enabled !== false && raw.disabled !== true;
        const cleaned = normalizeNativeMcpSpec(raw);
        const check = validateServerSpec(cleaned);
        if (!check.ok) continue;
        out.push({ id, server: cleaned, enabled });
      }
      return out;
    },
    sync(id, spec) {
      if (!fs.existsSync(home()) && !fs.existsSync(configPath()) && !spec) return { skipped: true };
      const p = configPath();
      const doc = readDoc();
      if (!doc.mcp || typeof doc.mcp !== "object" || Array.isArray(doc.mcp)) doc.mcp = {};
      if (!doc.mcp.servers || typeof doc.mcp.servers !== "object" || Array.isArray(doc.mcp.servers)) {
        doc.mcp.servers = {};
      }
      if (spec) {
        const cleaned = stripUiFields({ ...spec });
        if (!cleaned.type) cleaned.type = specTransportType(cleaned);
        const check = validateServerSpec(cleaned);
        if (!check.ok) {
          const err = new Error(check.error);
          err.code = "mcp_validation";
          throw err;
        }
        doc.mcp.servers[id] = { ...cleaned, enabled: true };
      } else {
        delete doc.mcp.servers[id];
      }
      atomicWriteJson(p, doc);
      return { ok: true };
    },
  };
}

function antigravityAdapter(opts = {}) {
  const home = () => antigravityHome(opts);
  const candidateConfigPaths = () => {
    if (opts.antigravityHome) {
      return [path.join(home(), "mcp_config.json")];
    }
    return [
      resolveHomePath(".gemini", "antigravity", "mcp_config.json"),
      resolveHomePath(".gemini", "antigravity-cli", "mcp_config.json"),
      resolveHomePath(".gemini", "config", "mcp_config.json"),
    ];
  };
  const configPath = () => {
    const candidates = candidateConfigPaths();
    for (const p of candidates) {
      if (fs.existsSync(p)) return p;
    }
    return candidates[0];
  };
  const readDocAt = (p) => {
    if (!fs.existsSync(p)) return { mcpServers: {} };
    const text = fs.readFileSync(p, "utf8");
    if (!text.trim()) return { mcpServers: {} };
    const doc = JSON.parse(text);
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
      const err = new Error("Invalid Antigravity MCP JSON");
      err.code = "invalid_config";
      throw err;
    }
    return doc;
  };
  const unify = (native) => {
    const obj = { ...native };
    const url = resolveServerUrl(obj);
    if (url && !obj.url) obj.url = url;
    delete obj.serverUrl;
    delete obj.httpUrl;
    const normType = normalizeTransportAlias(obj.type);
    if (normType) obj.type = normType;
    else delete obj.type;
    if (!obj.type && obj.url) obj.type = "http";
    else if (!obj.type && obj.command) obj.type = "stdio";
    return obj;
  };
  return {
    id: "antigravity",
    label: "Antigravity",
    configPath,
    shouldSync: () =>
      fs.existsSync(home()) || candidateConfigPaths().some((p) => fs.existsSync(p)),
    importEntries() {
      const merged = new Map();
      for (const p of candidateConfigPaths()) {
        if (!fs.existsSync(p)) continue;
        let doc;
        try {
          doc = readDocAt(p);
        } catch {
          continue;
        }
        const map =
          doc.mcpServers && typeof doc.mcpServers === "object" ? doc.mcpServers : {};
        for (const [id, native] of Object.entries(map)) {
          if (!native || typeof native !== "object" || Array.isArray(native)) continue;
          const enabled = native.disabled !== true && native.enabled !== false;
          const spec = stripUiFields(unify(native));
          delete spec.disabled;
          delete spec.enabled;
          const check = validateServerSpec(spec);
          if (!check.ok) continue;
          if (!merged.has(id) || enabled) {
            merged.set(id, { id, server: spec, enabled });
          }
        }
      }
      return [...merged.values()];
    },
    sync(id, spec) {
      const candidates = candidateConfigPaths();
      const existing = candidates.filter((p) => fs.existsSync(p));
      if (!fs.existsSync(home()) && !existing.length && !spec) {
        return { skipped: true };
      }
      const targets = existing.length ? existing : [candidates[0]];
      if (spec) {
        const unified = unify(spec);
        const check = validateServerSpec(unified);
        if (!check.ok) {
          const err = new Error(check.error);
          err.code = "mcp_validation";
          throw err;
        }
        if (unified.type === "sse") {
          const err = new Error("Antigravity supports stdio and http, not SSE");
          err.code = "mcp_validation";
          throw err;
        }
        for (const p of targets) {
          const doc = readDocAt(p);
          if (!doc.mcpServers || typeof doc.mcpServers !== "object" || Array.isArray(doc.mcpServers)) {
            doc.mcpServers = {};
          }
          const prev =
            doc.mcpServers[id] && typeof doc.mcpServers[id] === "object"
              ? { ...doc.mcpServers[id] }
              : {};
          for (const k of [
            "command",
            "args",
            "env",
            "url",
            "headers",
            "type",
            "serverUrl",
            "httpUrl",
            "enabled",
          ]) {
            delete prev[k];
          }
          const clean = stripUiFields(unified);
          delete clean.type;
          Object.assign(prev, clean);
          prev.disabled = false;
          doc.mcpServers[id] = prev;
          atomicWriteJson(p, doc);
        }
      } else {
        for (const p of targets) {
          const doc = readDocAt(p);
          if (doc.mcpServers && typeof doc.mcpServers === "object") {
            delete doc.mcpServers[id];
            atomicWriteJson(p, doc);
          }
        }
      }
      return { ok: true };
    },
  };
}

function cursorAdapter(opts = {}) {
  const home = () => cursorHome(opts);
  const configPath = () => opts.cursorMcpPath || path.join(home(), "mcp.json");
  const gHome = () => grokHome(opts);
  const gConfigPath = () => grokConfigPath(opts);
  const jsonAdapter = makeJsonMapAdapter({
    appId: "cursor",
    label: "Grok Build",
    configPath,
    shouldSync: () => fs.existsSync(home()) || fs.existsSync(configPath()),
    wrapWindows: false,
  });

  function readGrokEntries() {
    const p = gConfigPath();
    if (!fs.existsSync(p)) return [];
    let doc;
    try {
      doc = loadTomlDoc(p, "Grok Build");
    } catch {
      doc = { mcp_servers: fallbackCollectTomlFromText(fs.readFileSync(p, "utf8")) };
    }
    const disabled = new Set(
      Array.isArray(doc?.disabled_mcp_servers) ? doc.disabled_mcp_servers.map(String) : []
    );
    const parsed = collectTomlServers(doc);
    return Object.entries(parsed).map(([id, item]) => ({
      id,
      server: item.spec,
      enabled: item.enabled && !disabled.has(id),
    }));
  }

  return {
    id: "cursor",
    label: "Grok Build",
    configPath: () => (fs.existsSync(gConfigPath()) && !fs.existsSync(configPath()) ? gConfigPath() : configPath()),
    shouldSync: () =>
      fs.existsSync(home()) ||
      fs.existsSync(configPath()) ||
      fs.existsSync(gHome()) ||
      fs.existsSync(gConfigPath()),
    importEntries() {
      const merged = new Map();
      for (const e of jsonAdapter.importEntries()) merged.set(e.id, e);
      // ~/.grok/config.toml outranks ~/.cursor/mcp.json on ID collisions.
      for (const e of readGrokEntries()) merged.set(e.id, e);
      return [...merged.values()];
    },
    sync(id, spec) {
      const hasCursor = fs.existsSync(home()) || fs.existsSync(configPath());
      const hasGrok = fs.existsSync(gHome()) || fs.existsSync(gConfigPath());
      if (!hasCursor && !hasGrok) return { skipped: true };

      if (spec) {
        const check = validateServerSpec(spec);
        if (!check.ok) {
          const err = new Error(check.error);
          err.code = "mcp_validation";
          throw err;
        }
      }

      const gPath = gConfigPath();
      const grokExists = fs.existsSync(gPath);
      if (grokExists || (!hasCursor && hasGrok && spec)) {
        const doc = loadTomlDoc(gPath, "Grok Build");
        const hadInToml = Boolean(doc?.mcp_servers && Object.prototype.hasOwnProperty.call(doc.mcp_servers, id));
        const hadDisabled =
          Array.isArray(doc?.disabled_mcp_servers) && doc.disabled_mcp_servers.includes(id);

        if (!spec) {
          let dirty = false;
          if (hadInToml) {
            delete doc.mcp_servers[id];
            dirty = true;
          }
          if (hadDisabled) {
            doc.disabled_mcp_servers = doc.disabled_mcp_servers.filter((x) => x !== id);
            dirty = true;
          }
          if (dirty) saveTomlDoc(gPath, doc);
        } else if (hadInToml || hadDisabled || !hasCursor) {
          if (!doc.mcp_servers || typeof doc.mcp_servers !== "object" || Array.isArray(doc.mcp_servers)) {
            doc.mcp_servers = {};
          }
          doc.mcp_servers[id] = jsonToTomlEntry(spec, { headersKey: "headers" });
          if (hadDisabled) {
            doc.disabled_mcp_servers = doc.disabled_mcp_servers.filter((x) => x !== id);
          }
          saveTomlDoc(gPath, doc);
        }
      }

      if (hasCursor && (spec || fs.existsSync(configPath()))) {
        jsonAdapter.sync(id, spec);
      }
      return { ok: true };
    },
  };
}

function codexHome(opts = {}) {
  if (opts.codexHome) return opts.codexHome;
  const env = (process.env.CODEX_HOME || "").trim();
  if (env) return path.resolve(expandHome(env));
  return resolveHomePath(".codex");
}

function codexConfigPath(opts = {}) {
  return path.join(codexHome(opts), "config.toml");
}

function jsonToTomlEntry(spec, { headersKey = "http_headers" } = {}) {
  const typ = specTransportType(spec);
  const entry = {};
  if (typ === "stdio") {
    if (typeof spec.command === "string") entry.command = spec.command;
    if (Array.isArray(spec.args)) entry.args = spec.args.map(String);
    if (spec.env && typeof spec.env === "object" && !Array.isArray(spec.env)) {
      entry.env = { ...spec.env };
    }
    if (typeof spec.cwd === "string" && spec.cwd.trim()) entry.cwd = spec.cwd;
  } else {
    if (typeof spec.url === "string") entry.url = spec.url;
    const headers = spec.headers || spec.http_headers;
    if (headers && typeof headers === "object" && !Array.isArray(headers)) {
      entry[headersKey] = { ...headers };
    }
  }
  for (const key of [
    "timeout",
    "timeout_ms",
    "startup_timeout_ms",
    "startup_timeout_sec",
    "enabled",
    "tools",
  ]) {
    if (spec[key] !== undefined) entry[key] = spec[key];
  }
  return entry;
}

const jsonToCodexEntry = (spec) => jsonToTomlEntry(spec, { headersKey: "http_headers" });

function loadTomlDoc(filePath, label = "TOML") {
  if (!fs.existsSync(filePath)) return {};
  const text = fs.readFileSync(filePath, "utf8");
  if (!text.trim()) return {};
  try {
    return structuredClone(parseToml(text));
  } catch (err) {
    const e = new Error(`解析 ${label} config.toml 失败: ${err.message}`);
    e.code = "invalid_toml";
    throw e;
  }
}

function saveTomlDoc(filePath, doc) {
  const body = stringifyToml(doc);
  atomicWriteText(filePath, body === "" ? "" : `${body}\n`);
}

function fallbackCollectTomlFromText(text) {
  const out = {};
  let curId = null;
  let cur = null;
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const hdr = line.match(/^\[([^\]]+)\]$/);
    if (hdr) {
      const sec = hdr[1].trim();
      const m = sec.match(/^mcp_servers\.([A-Za-z0-9_.-]+|"[^"]+"|'[^']+')$/);
      if (m) {
        curId = m[1].replace(/^['"]|['"]$/g, "");
        if (!out[curId]) out[curId] = {};
        cur = out[curId];
      } else {
        curId = null;
        cur = null;
      }
      continue;
    }
    if (!cur) continue;
    const kv = line.match(/^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/);
    if (!kv) continue;
    const [, k, vRaw] = kv;
    const v = vRaw.trim();
    if (k === "command" || k === "url" || k === "type" || k === "cwd") {
      if (cur[k] === undefined) cur[k] = v.replace(/^['"]|['"]$/g, "");
    } else if (k === "enabled") {
      if (cur.enabled === undefined) cur.enabled = v !== "false";
    } else if (k === "args" && cur.args === undefined) {
      try {
        cur.args = JSON.parse(v.replace(/'/g, '"'));
      } catch {
        /* ignore */
      }
    }
  }
  return out;
}

function collectTomlServers(doc, { filterEntry } = {}) {
  const out = {};
  const add = (tbl) => {
    if (!tbl || typeof tbl !== "object") return;
    for (const [id, entry] of Object.entries(tbl)) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      if (filterEntry && filterEntry(id, entry)) continue;
      const spec = codexEntryToJson(entry);
      if (!spec) continue;
      const check = validateServerSpec(spec);
      if (!check.ok) continue;
      out[id] = { spec, enabled: entry.enabled !== false };
    }
  };
  add(doc && doc.mcp_servers);
  if (doc && doc.mcp && typeof doc.mcp === "object") add(doc.mcp.servers);
  return out;
}

function codexEntryToJson(entry) {
  if (!entry || typeof entry !== "object") return null;
  const typ =
    typeof entry.type === "string"
      ? entry.type
      : entry.url
        ? "http"
        : "stdio";
  const spec = { type: typ };
  if (typ === "stdio") {
    if (typeof entry.command === "string") spec.command = entry.command;
    if (Array.isArray(entry.args)) spec.args = entry.args.map(String);
    if (entry.env && typeof entry.env === "object") spec.env = { ...entry.env };
    if (typeof entry.cwd === "string") spec.cwd = entry.cwd;
  } else {
    if (typeof entry.url === "string") spec.url = entry.url;
    const headers = entry.headers || entry.http_headers;
    if (headers && typeof headers === "object") spec.headers = { ...headers };
  }
  return spec;
}

function codexAdapter(opts = {}) {
  const configPath = () => codexConfigPath(opts);
  const home = () => codexHome(opts);

  function isBuiltinCodexEntry(id, entry) {
    if (id === "node_repl" && typeof entry?.command === "string") {
      return /OpenAI\.Codex_/i.test(entry.command) || /cua_node/i.test(entry.command);
    }
    return false;
  }

  return {
    id: "codex",
    label: "Codex",
    configPath,
    shouldSync: () => fs.existsSync(home()),
    importEntries() {
      const p = configPath();
      if (!fs.existsSync(p)) return [];
      let doc;
      try {
        doc = loadTomlDoc(p, "Codex");
      } catch {
        // Fallback read-only parse if user's config.toml has a stray duplicate line,
        // while keeping sync() strict so writes never silently drop user TOML content.
        const rawText = fs.readFileSync(p, "utf8");
        doc = { mcp_servers: fallbackCollectTomlFromText(rawText) };
      }
      return Object.entries(collectTomlServers(doc, { filterEntry: isBuiltinCodexEntry })).map(
        ([id, item]) => ({
          id,
          server: item.spec,
          enabled: item.enabled,
        })
      );
    },
    sync(id, spec) {
      if (!fs.existsSync(home())) return { skipped: true };
      const doc = loadTomlDoc(configPath(), "Codex");
      if (!doc.mcp_servers || typeof doc.mcp_servers !== "object" || Array.isArray(doc.mcp_servers)) {
        doc.mcp_servers = {};
      }
      if (doc.mcp && typeof doc.mcp === "object" && doc.mcp.servers) {
        delete doc.mcp.servers;
      }
      if (spec) {
        const check = validateServerSpec(spec);
        if (!check.ok) {
          const err = new Error(check.error);
          err.code = "mcp_validation";
          throw err;
        }
        doc.mcp_servers[id] = jsonToCodexEntry(spec);
      } else {
        delete doc.mcp_servers[id];
        if (doc.mcp && doc.mcp.servers && typeof doc.mcp.servers === "object") {
          delete doc.mcp.servers[id];
        }
      }
      saveTomlDoc(configPath(), doc);
      return { ok: true };
    },
  };
}

function createAdapters(opts = {}) {
  return [
    claudeAdapter(opts),
    geminiAdapter(opts),
    kimiAdapter(opts),
    codexAdapter(opts),
    dshAdapter(opts),
    ompAdapter(opts),
    zcodeAdapter(opts),
    antigravityAdapter(opts),
    cursorAdapter(opts),
  ];
}

const APP_META = [
  { id: "claude-code", label: "Claude Code" },
  { id: "codex", label: "Codex" },
  { id: "gemini", label: "Gemini CLI" },
  { id: "kimi-code", label: "Kimi Code" },
  { id: "dsh", label: "dsh" },
  { id: "omp", label: "Oh My Pi" },
  { id: "zcode", label: "ZCode" },
  { id: "antigravity", label: "Antigravity" },
  { id: "cursor", label: "Grok Build" },
];

function emptyApps() {
  const apps = {};
  for (const a of APP_META) apps[a.id] = false;
  return apps;
}

function readMcpMapFromFile(filePath, format = "auto") {
  if (!filePath || !fs.existsSync(filePath)) return [];
  try {
    if (format === "toml" || filePath.endsWith(".toml")) {
      const doc = parseToml(fs.readFileSync(filePath, "utf8"));
      const map =
        (doc?.mcp_servers && typeof doc.mcp_servers === "object" ? doc.mcp_servers : null) ||
        doc?.mcp?.servers ||
        {};
      const out = [];
      for (const [id, entry] of Object.entries(map)) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
        const spec = codexEntryToJson(entry);
        if (!spec || !validateServerSpec(spec).ok) continue;
        out.push({ id, server: spec, enabled: entry.enabled !== false });
      }
      return out;
    }
    const doc = readJsonObject(filePath, { missing: {} });
    const map =
      (doc?.mcpServers && typeof doc.mcpServers === "object" && !Array.isArray(doc.mcpServers)
        ? doc.mcpServers
        : null) ||
      (doc?.mcp?.servers && typeof doc.mcp.servers === "object" && !Array.isArray(doc.mcp.servers)
        ? doc.mcp.servers
        : null) ||
      (doc?.servers && typeof doc.servers === "object" && !Array.isArray(doc.servers)
        ? doc.servers
        : null) ||
      {};
    const out = [];
    for (const [id, raw] of Object.entries(map)) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const enabled = raw.enabled !== false && raw.disabled !== true;
      const spec = normalizeNativeMcpSpec(raw);
      if (!validateServerSpec(spec).ok) continue;
      out.push({ id, server: spec, enabled });
    }
    return out;
  } catch {
    return [];
  }
}

function projectMcpTargets(projectDir) {
  return [
    { appId: "claude-code", file: path.join(projectDir, ".mcp.json"), fmt: "json", rootKey: "mcpServers" },
    { appId: "cursor", file: path.join(projectDir, ".cursor", "mcp.json"), fmt: "json", rootKey: "mcpServers" },
    { appId: "cursor", file: path.join(projectDir, ".grok", "config.toml"), fmt: "toml", headersKey: "headers", onlyIfPresent: true },
    { appId: "vscode", file: path.join(projectDir, ".vscode", "mcp.json"), fmt: "json", rootKey: "servers" },
    { appId: "codex", file: path.join(projectDir, ".codex", "config.toml"), fmt: "toml" },
    { appId: "gemini", file: path.join(projectDir, ".gemini", "settings.json"), fmt: "json", rootKey: "mcpServers" },
    { appId: "kimi-code", file: path.join(projectDir, ".kimi-code", "mcp.json"), fmt: "json", rootKey: "mcpServers" },
    { appId: "dsh", file: path.join(projectDir, ".dsh", "mcp.json"), fmt: "json", rootKey: "mcpServers" },
    { appId: "omp", file: path.join(projectDir, ".omp", "agent", "mcp.json"), fmt: "json", rootKey: "mcpServers" },
    { appId: "zcode", file: path.join(projectDir, ".zcode", "cli", "config.json"), fmt: "zcode" },
    {
      appId: "antigravity",
      file: path.join(projectDir, ".gemini", "antigravity", "mcp_config.json"),
      fmt: "antigravity",
    },
  ];
}

function writeProjectMcpEntry(target, serverId, specOrNull) {
  const filePath = target.file;
  if (!specOrNull && !fs.existsSync(filePath)) return { skipped: true };

  if (target.fmt === "toml") {
    let doc = {};
    if (fs.existsSync(filePath)) {
      const text = fs.readFileSync(filePath, "utf8");
      if (text.trim()) doc = structuredClone(parseToml(text));
    }
    if (!doc.mcp_servers || typeof doc.mcp_servers !== "object" || Array.isArray(doc.mcp_servers)) {
      doc.mcp_servers = {};
    }
    if (specOrNull) {
      const check = validateServerSpec(specOrNull);
      if (!check.ok) {
        const err = new Error(check.error);
        err.code = "mcp_validation";
        throw err;
      }
      doc.mcp_servers[serverId] = jsonToTomlEntry(specOrNull, {
        headersKey: target.headersKey || "http_headers",
      });
    } else {
      delete doc.mcp_servers[serverId];
    }
    const body = stringifyToml(doc);
    atomicWriteText(filePath, body === "" ? "" : `${body}\n`);
    return { ok: true };
  }

  let doc = {};
  if (fs.existsSync(filePath)) {
    doc = readJsonObject(filePath, { missing: {} });
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) doc = {};

  if (target.fmt === "zcode") {
    if (!doc.mcp || typeof doc.mcp !== "object" || Array.isArray(doc.mcp)) doc.mcp = {};
    if (!doc.mcp.servers || typeof doc.mcp.servers !== "object" || Array.isArray(doc.mcp.servers)) {
      doc.mcp.servers = {};
    }
    if (specOrNull) {
      const cleaned = normalizeNativeMcpSpec(specOrNull);
      const check = validateServerSpec(cleaned);
      if (!check.ok) {
        const err = new Error(check.error);
        err.code = "mcp_validation";
        throw err;
      }
      doc.mcp.servers[serverId] = { ...cleaned, enabled: true };
    } else {
      delete doc.mcp.servers[serverId];
    }
    atomicWriteJson(filePath, doc);
    return { ok: true };
  }

  const rootKey = target.rootKey || "mcpServers";
  if (!doc[rootKey] || typeof doc[rootKey] !== "object" || Array.isArray(doc[rootKey])) {
    doc[rootKey] = {};
  }
  if (specOrNull) {
    const cleaned = normalizeNativeMcpSpec(specOrNull);
    const check = validateServerSpec(cleaned);
    if (!check.ok) {
      const err = new Error(check.error);
      err.code = "mcp_validation";
      throw err;
    }
    if (target.fmt === "antigravity") {
      delete cleaned.type;
      doc[rootKey][serverId] = { ...cleaned, disabled: false };
    } else {
      doc[rootKey][serverId] = cleaned;
    }
  } else {
    delete doc[rootKey][serverId];
  }
  atomicWriteJson(filePath, doc);
  return { ok: true };
}

module.exports = {
  APP_META,
  emptyApps,
  createAdapters,
  readMcpMapFromFile,
  projectMcpTargets,
  writeProjectMcpEntry,
  claudeAdapter,
  geminiAdapter,
  kimiAdapter,
  codexAdapter,
  dshAdapter,
  ompAdapter,
  zcodeAdapter,
  antigravityAdapter,
  cursorAdapter,
};
