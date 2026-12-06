"use strict";

const fs = require("fs");
const { validateServerSpec, normalizeTransportAlias, resolveServerUrl } = require("./validation");
const { atomicWriteJson, readJsonObject } = require("./util");

/**
 * Port of CC Switch `mcp/json_file.rs` for native `{"mcpServers":{...}}` files
 * (Kimi Code, MiniMax Code).
 *
 * Writes only replace transport fields and set enabled:true; other entry fields
 * and top-level keys are preserved. Malformed files refuse writes.
 */
function createJsonMcpFile({
  label,
  appId,
  pathFn,
  transportKey = false,
}) {
  const transportFields = transportKey
    ? ["command", "args", "env", "url", "headers", "type", "transport"]
    : ["command", "args", "env", "url", "headers", "type"];

  function unifiedSpec(native) {
    const spec = { ...(native && typeof native === "object" ? native : {}) };
    if (transportKey && Object.prototype.hasOwnProperty.call(spec, "transport")) {
      spec.type = spec.transport;
      delete spec.transport;
    }
    const url = resolveServerUrl(spec);
    if (url && !spec.url) spec.url = url;
    delete spec.serverUrl;
    delete spec.httpUrl;
    const normType = normalizeTransportAlias(spec.type);
    if (normType) spec.type = normType;
    else delete spec.type;
    if (spec.type == null && spec.url) {
      spec.type = "http";
    } else if (spec.type == null && typeof spec.command === "string" && spec.command) {
      spec.type = "stdio";
    }
    delete spec.disabled;
    return spec;
  }

  function nativeSpec(spec) {
    if (!transportKey) return { ...spec };
    const native = unifiedSpec(spec);
    const kind = native.type;
    delete native.type;
    if (kind === "sse") native.transport = "sse";
    return native;
  }

  function read(filePath) {
    if (!fs.existsSync(filePath)) return { mcpServers: {} };
    let value;
    try {
      value = readJsonObject(filePath);
    } catch {
      const err = new Error(`Invalid ${label} MCP JSON`);
      err.code = "invalid_mcp_json";
      throw err;
    }
    if (value.mcpServers != null && (typeof value.mcpServers !== "object" || Array.isArray(value.mcpServers))) {
      const err = new Error(`Invalid ${label} mcpServers object`);
      err.code = "invalid_mcp_servers";
      throw err;
    }
    return value;
  }

  function syncFile(filePath, id, spec) {
    const document = read(filePath);
    if (!document.mcpServers || typeof document.mcpServers !== "object") {
      document.mcpServers = {};
    }
    const servers = document.mcpServers;
    if (spec) {
      const unified = unifiedSpec(spec);
      const check = validateServerSpec(unified);
      if (!check.ok) {
        const err = new Error(check.error);
        err.code = "mcp_validation";
        throw err;
      }
      const merged =
        servers[id] && typeof servers[id] === "object" && !Array.isArray(servers[id])
          ? { ...servers[id] }
          : {};
      for (const field of transportFields) delete merged[field];
      Object.assign(merged, nativeSpec(unified));
      merged.enabled = true;
      servers[id] = merged;
    } else {
      delete servers[id];
    }
    atomicWriteJson(filePath, document);
  }

  function sync(id, spec) {
    syncFile(pathFn(), id, spec);
  }

  function importEntries() {
    const filePath = pathFn();
    const document = read(filePath);
    const out = [];
    const map = document.mcpServers && typeof document.mcpServers === "object" ? document.mcpServers : {};
    for (const [id, native] of Object.entries(map)) {
      if (!native || typeof native !== "object") continue;
      const unified = unifiedSpec(native);
      delete unified.enabled;
      const check = validateServerSpec(unified);
      if (!check.ok) continue;
      const enabled = native.enabled !== false && native.disabled !== true;
      out.push({ id, server: unified, enabled });
    }
    return out;
  }

  function shouldSync() {
    try {
      const p = pathFn();
      return fs.existsSync(p) || fs.existsSync(require("path").dirname(p));
    } catch {
      return false;
    }
  }

  return {
    label,
    appId,
    pathFn,
    transportKey,
    unifiedSpec,
    sync,
    syncFile,
    importEntries,
    shouldSync,
    read,
  };
}

module.exports = { createJsonMcpFile };
