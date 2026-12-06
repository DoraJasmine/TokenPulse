"use strict";

/**
 * Per-app MCP live-config adapters — logic ported from CC Switch `src-tauri/src/mcp/*`.
 * DoraMonitor app ids align with usage tool ids where they exist.
 */

const fs = require("fs");
const path = require("path");
const os = require("os");
const { parse: parseToml, stringify: stringifyToml } = require("smol-toml");
const { validateServerSpec, specTransportType } = require("./validation");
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
        if (!spec || typeof spec !== "object") continue;
        const cleaned = stripUiFields({ ...spec });
        const check = validateServerSpec(cleaned);
        if (!check.ok) continue;
        out.push({ id, server: cleaned, enabled: true });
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

function minimaxDataDir(opts = {}) {
  if (opts.minimaxHome) return opts.minimaxHome;
  const explicit = [process.env.MINIMAX_DATA_DIR, process.env.MAVIS_DATA_DIR]
    .map((v) => (v || "").trim())
    .find(Boolean);
  if (explicit) return path.resolve(expandHome(explicit));
  return resolveHomePath(".minimax");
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

function minimaxAdapter(opts = {}) {
  const file = createJsonMcpFile({
    label: "MiniMax Code",
    appId: "minimax-code",
    pathFn: () => path.join(minimaxDataDir(opts), "mcp.json"),
    transportKey: false,
  });
  return wrapJsonFileAdapter(file);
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

function jsonToCodexEntry(spec) {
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
      entry.http_headers = { ...headers };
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

  function loadDoc() {
    const p = configPath();
    if (!fs.existsSync(p)) return {};
    const text = fs.readFileSync(p, "utf8");
    if (!text.trim()) return {};
    try {
      return structuredClone(parseToml(text));
    } catch (err) {
      const e = new Error(`解析 Codex config.toml 失败: ${err.message}`);
      e.code = "invalid_toml";
      throw e;
    }
  }

  function saveDoc(doc) {
    const p = configPath();
    const body = stringifyToml(doc);
    atomicWriteText(p, body === "" ? "" : `${body}\n`);
  }

  function collectServers(doc) {
    const out = {};
    const add = (tbl) => {
      if (!tbl || typeof tbl !== "object") return;
      for (const [id, entry] of Object.entries(tbl)) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
        const spec = codexEntryToJson(entry);
        if (!spec) continue;
        const check = validateServerSpec(spec);
        if (!check.ok) continue;
        out[id] = spec;
      }
    };
    add(doc.mcp_servers);
    if (doc.mcp && typeof doc.mcp === "object") add(doc.mcp.servers);
    return out;
  }

  return {
    id: "codex",
    label: "Codex",
    configPath,
    shouldSync: () => fs.existsSync(home()),
    importEntries() {
      if (!fs.existsSync(configPath())) return [];
      const doc = loadDoc();
      return Object.entries(collectServers(doc)).map(([id, server]) => ({
        id,
        server,
        enabled: true,
      }));
    },
    sync(id, spec) {
      if (!fs.existsSync(home())) return { skipped: true };
      const doc = loadDoc();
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
      saveDoc(doc);
      return { ok: true };
    },
  };
}

function createAdapters(opts = {}) {
  return [
    claudeAdapter(opts),
    geminiAdapter(opts),
    kimiAdapter(opts),
    minimaxAdapter(opts),
    codexAdapter(opts),
  ];
}

const APP_META = [
  { id: "claude-code", label: "Claude Code" },
  { id: "codex", label: "Codex" },
  { id: "gemini", label: "Gemini CLI" },
  { id: "kimi-code", label: "Kimi Code" },
  { id: "minimax-code", label: "MiniMax Code" },
];

function emptyApps() {
  const apps = {};
  for (const a of APP_META) apps[a.id] = false;
  return apps;
}

module.exports = {
  APP_META,
  emptyApps,
  createAdapters,
  claudeAdapter,
  geminiAdapter,
  kimiAdapter,
  minimaxAdapter,
  codexAdapter,
};
