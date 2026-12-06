"use strict";

const crypto = require("crypto");

/**
 * Session-node privacy gate (ASV-style remote read, default deny).
 *
 * Local loopback UI always needs enabled=true.
 * Remote callers need allowRemoteRead + matching X-Dora-Session-Token.
 * Writes are local-only.
 */

const HEADER = "x-dora-session-token";

function newToken() {
  return crypto.randomBytes(24).toString("hex");
}

function isLoopbackAddress(addr) {
  if (!addr) return false;
  const a = String(addr).replace(/^::ffff:/i, "");
  return a === "127.0.0.1" || a === "::1" || a === "localhost";
}

function isLocalCaller(req) {
  const ra = req && (req.socket?.remoteAddress || req.connection?.remoteAddress);
  return isLoopbackAddress(ra);
}

function readPresentedToken(req) {
  if (!req || !req.headers) return "";
  const h = req.headers[HEADER] || req.headers["X-Dora-Session-Token"];
  return String(h || "").trim();
}

/**
 * @returns {{ ok: true, local: boolean } | { ok: false, status: number, error: string }}
 */
function authorizeSessionAccess(req, settings, { write = false } = {}) {
  const node = settings?.sessionNode || {};
  if (node.enabled !== true) {
    return { ok: false, status: 403, error: "session_node_disabled" };
  }
  const local = isLocalCaller(req);
  if (local) return { ok: true, local: true };
  if (write) {
    return { ok: false, status: 403, error: "session_write_local_only" };
  }
  if (node.allowRemoteRead !== true) {
    return { ok: false, status: 403, error: "session_remote_denied" };
  }
  const expected = String(node.token || "").trim();
  const presented = readPresentedToken(req);
  if (!expected || !presented || presented !== expected) {
    return { ok: false, status: 401, error: "session_unauthorized" };
  }
  return { ok: true, local: false };
}

function authorizeConfigWrite(req, settings) {
  const node = settings?.sessionNode || {};
  if (node.enabled !== true) {
    return { ok: false, status: 403, error: "session_node_disabled" };
  }
  const local = isLocalCaller(req);
  if (local) return { ok: true, local: true };
  if (node.allowRemoteRead !== true || node.allowRemoteConfigWrite !== true) {
    return { ok: false, status: 403, error: "session_write_local_only" };
  }
  const expected = String(node.token || "").trim();
  const presented = readPresentedToken(req);
  if (!expected || !presented || presented !== expected) {
    return { ok: false, status: 401, error: "session_unauthorized" };
  }
  return { ok: true, local: false };
}

function sessionNodeView(node) {
  const n = node || {};
  return {
    enabled: n.enabled === true,
    allowRemoteRead: n.allowRemoteRead === true,
    allowRemoteConfigWrite: n.allowRemoteConfigWrite === true,
    hasToken: Boolean(n.token),
    token: undefined,
  };
}

module.exports = {
  HEADER,
  newToken,
  isLocalCaller,
  authorizeSessionAccess,
  authorizeConfigWrite,
  sessionNodeView,
};
