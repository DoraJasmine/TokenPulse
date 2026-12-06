"use strict";

/**
 * Port of CC Switch `mcp/validation.rs` — shared server-spec checks.
 */

function validateServerSpec(spec) {
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
    return { ok: false, error: "MCP 服务器连接定义必须为 JSON 对象" };
  }
  const tOpt = typeof spec.type === "string" ? spec.type : null;
  const isStdio = tOpt == null || tOpt === "stdio";
  const isHttp = tOpt === "http";
  const isSse = tOpt === "sse";
  if (!(isStdio || isHttp || isSse)) {
    return { ok: false, error: "MCP 服务器 type 必须是 'stdio'、'http' 或 'sse'（或省略表示 stdio）" };
  }
  if (isStdio) {
    const cmd = typeof spec.command === "string" ? spec.command : "";
    if (!cmd.trim()) {
      return { ok: false, error: "stdio 类型的 MCP 服务器缺少 command 字段" };
    }
  }
  if (isHttp || isSse) {
    const url = typeof spec.url === "string" ? spec.url : "";
    if (!url.trim()) {
      return { ok: false, error: `${tOpt} 类型的 MCP 服务器缺少 url 字段` };
    }
  }
  return { ok: true };
}

/**
 * Write-side transport: missing type + url-only → http (not stdio).
 * Matches CC Switch `spec_transport_type`.
 */
function specTransportType(spec) {
  if (!spec || typeof spec !== "object") return "stdio";
  const has = (key) => typeof spec[key] === "string" && spec[key].trim();
  const explicit = typeof spec.type === "string" ? spec.type : null;
  if ((explicit == null || explicit === "stdio") && !has("command") && has("url")) {
    return "http";
  }
  return explicit || "stdio";
}

module.exports = { validateServerSpec, specTransportType };
