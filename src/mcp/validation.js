"use strict";

/**
 * Shared MCP server-spec normalization and validation.
 * Supports stdio / http / sse plus serverUrl / httpUrl / streamable-http aliases.
 */

function normalizeTransportAlias(rawType) {
  if (typeof rawType !== "string") return null;
  const t = rawType.trim();
  if (!t) return null;
  if (t === "streamable-http" || t === "streamableHttp" || t === "streamable_http") {
    return "http";
  }
  return t;
}

function resolveServerUrl(spec) {
  if (!spec || typeof spec !== "object") return "";
  for (const key of ["url", "serverUrl", "httpUrl"]) {
    if (typeof spec[key] === "string" && spec[key].trim()) {
      return spec[key].trim();
    }
  }
  return "";
}

function validateServerSpec(spec) {
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
    return { ok: false, error: "MCP 服务器连接定义必须为 JSON 对象" };
  }
  const tOpt = normalizeTransportAlias(spec.type);
  const url = resolveServerUrl(spec);
  const hasCmd = typeof spec.command === "string" && spec.command.trim();

  const isStdio = tOpt === "stdio" || (tOpt == null && !url);
  const isHttp = tOpt === "http" || (tOpt == null && Boolean(url) && !hasCmd);
  const isSse = tOpt === "sse";

  if (!(isStdio || isHttp || isSse)) {
    return {
      ok: false,
      error: "MCP 服务器 type 必须是 'stdio'、'http' 或 'sse'（或省略表示 stdio）",
    };
  }
  if (isStdio && !hasCmd) {
    return { ok: false, error: "stdio 类型的 MCP 服务器缺少 command 字段" };
  }
  if ((isHttp || isSse) && !url) {
    return { ok: false, error: `${tOpt || "http"} 类型的 MCP 服务器缺少 url 字段` };
  }
  return { ok: true };
}

/**
 * Write-side transport: missing type + url-only → http (not stdio).
 */
function specTransportType(spec) {
  if (!spec || typeof spec !== "object") return "stdio";
  const hasCmd = typeof spec.command === "string" && spec.command.trim();
  const hasUrl = Boolean(resolveServerUrl(spec));
  const explicit = normalizeTransportAlias(spec.type);
  if ((explicit == null || explicit === "stdio") && !hasCmd && hasUrl) {
    return "http";
  }
  return explicit || "stdio";
}

module.exports = {
  normalizeTransportAlias,
  resolveServerUrl,
  validateServerSpec,
  specTransportType,
};
