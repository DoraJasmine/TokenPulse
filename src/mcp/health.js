"use strict";

const fs = require("fs");
const { spawn } = require("child_process");
const whichOptional = require("../which-optional");
const { resolveServerUrl, specTransportType } = require("./validation");

function parseJsonRpcResponse(text) {
  const raw = String(text || "");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const payload = trimmed.startsWith("data:") ? trimmed.slice(5).trim() : trimmed;
    if (!payload.startsWith("{")) continue;
    try {
      const obj = JSON.parse(payload);
      if (obj && obj.jsonrpc === "2.0" && (obj.result || obj.error)) {
        return obj;
      }
    } catch {
      /* ignore non-JSON output lines */
    }
  }
  return null;
}

function probeStdioHandshake(spec, timeoutMs = 2500) {
  return new Promise((resolve) => {
    const cmd = String(spec.command || "").trim();
    const args = Array.isArray(spec.args) ? spec.args.map(String) : [];
    const started = Date.now();
    let settled = false;
    let buf = "";
    let child = null;

    const finish = (out) => {
      if (settled) return;
      settled = true;
      if (child && !child.killed) {
        try {
          child.kill();
        } catch {}
      }
      resolve({ ...out, latencyMs: Date.now() - started });
    };

    try {
      child = spawn(cmd, args, {
        cwd: typeof spec.cwd === "string" && spec.cwd.trim() ? spec.cwd : undefined,
        env:
          spec.env && typeof spec.env === "object"
            ? { ...process.env, ...spec.env }
            : process.env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (err) {
      finish({ ok: false, type: "stdio", detail: err?.code || "spawn_failed" });
      return;
    }

    const timer = setTimeout(() => {
      // Binary launched and stayed alive cleanly; some servers wait lazily or warm up slowly.
      finish({ ok: true, type: "stdio", verified: false, detail: "command_found" });
    }, timeoutMs);

    child.on("error", (err) => {
      clearTimeout(timer);
      finish({
        ok: false,
        type: "stdio",
        detail: err && err.code === "ENOENT" ? "command_not_found" : String(err?.message || "spawn_error").slice(0, 100),
      });
    });

    child.stdout.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const rpc = parseJsonRpcResponse(buf);
      if (rpc) {
        clearTimeout(timer);
        if (rpc.result) {
          const info = rpc.result.serverInfo || null;
          finish({
            ok: true,
            type: "stdio",
            verified: true,
            serverName: info?.name || null,
            serverVersion: info?.version || null,
            detail: "mcp_ready",
          });
        } else {
          finish({
            ok: true,
            type: "stdio",
            verified: true,
            detail: "mcp_rpc_replied",
          });
        }
      }
    });

    child.on("exit", (code) => {
      clearTimeout(timer);
      finish({
        ok: code === 0,
        type: "stdio",
        verified: false,
        detail: code === 0 ? "command_found" : `exit_${code}`,
      });
    });

    try {
      const initReq = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "DoraMonitor", version: "2.6.0" },
        },
      });
      child.stdin.write(`${initReq}\n`);
    } catch {
      /* ignore stdin write failure */
    }
  });
}

async function checkSingleMcpServer(srv, options = {}) {
  const spec = srv?.server || {};
  const type = specTransportType(spec);
  const started = Date.now();

  if (type === "stdio") {
    const cmd = String(spec.command || "").trim();
    if (!cmd) {
      return { ok: false, type, detail: "missing_command", latencyMs: 0 };
    }
    const hasSep = cmd.includes("/") || cmd.includes("\\");
    const found = hasSep ? fs.existsSync(cmd) : Boolean(whichOptional(cmd));
    if (!found) {
      return {
        ok: false,
        type,
        detail: "command_not_found",
        latencyMs: Date.now() - started,
      };
    }
    if (options.handshake === false) {
      return {
        ok: true,
        type,
        verified: false,
        detail: "command_found",
        latencyMs: Date.now() - started,
      };
    }
    return probeStdioHandshake(spec, options.stdioTimeoutMs || 2200);
  }

  const targetUrl = resolveServerUrl(spec);
  if (!targetUrl) {
    return { ok: false, type, detail: "missing_url", latencyMs: 0 };
  }

  try {
    const baseHeaders =
      spec.headers && typeof spec.headers === "object" ? { ...spec.headers } : {};
    const postResp = await fetch(targetUrl, {
      method: "POST",
      headers: {
        ...baseHeaders,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "DoraMonitor", version: "2.6.0" },
        },
      }),
      signal: AbortSignal.timeout(options.httpTimeoutMs || 4000),
    });

    if (postResp.ok) {
      const text = await postResp.text().catch(() => "");
      const rpc = parseJsonRpcResponse(text);
      const info = rpc?.result?.serverInfo || null;
      return {
        ok: true,
        type,
        verified: Boolean(rpc?.result),
        status: postResp.status,
        serverName: info?.name || null,
        serverVersion: info?.version || null,
        detail: rpc?.result ? "mcp_ready" : `http_${postResp.status}`,
        latencyMs: Date.now() - started,
      };
    }

    if (postResp.status === 405 || postResp.status === 404 || postResp.status === 501) {
      const getResp = await fetch(targetUrl, {
        method: "GET",
        headers: baseHeaders,
        signal: AbortSignal.timeout(options.httpTimeoutMs || 4000),
      });
      return {
        ok: getResp.status < 500,
        type,
        verified: false,
        status: getResp.status,
        detail:
          getResp.status === 401 || getResp.status === 403
            ? "http_auth_required"
            : `http_${getResp.status}`,
        latencyMs: Date.now() - started,
      };
    }

    return {
      ok: postResp.status < 500,
      type,
      verified: false,
      status: postResp.status,
      detail:
        postResp.status === 401 || postResp.status === 403
          ? "http_auth_required"
          : `http_${postResp.status}`,
      latencyMs: Date.now() - started,
    };
  } catch (err) {
    return {
      ok: false,
      type,
      detail: String(
        (err && err.name === "TimeoutError" ? "timeout" : err?.message) || "unreachable"
      ).slice(0, 120),
      latencyMs: Date.now() - started,
    };
  }
}

async function checkMcpServers(servers, options = {}) {
  const results = {};
  await Promise.all(
    (servers || []).map(async (srv) => {
      if (!srv || !srv.id) return;
      results[srv.id] = await checkSingleMcpServer(srv, options);
    })
  );
  return results;
}

module.exports = {
  checkSingleMcpServer,
  checkMcpServers,
};
