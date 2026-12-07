"use strict";

/**
 * Read-only HTTP proxy to a peer DoraMonitor session node (ASV-style).
 * Token is sent only as X-Dora-Session-Token — never written into sync JSON.
 */

const http = require("http");
const https = require("https");
const { URL } = require("url");
const { HEADER } = require("./session-node");

function normalizeBaseUrl(raw) {
  const s = String(raw || "").trim().replace(/\/+$/, "");
  if (!s) return null;
  try {
    const u = new URL(s);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.origin;
  } catch {
    return null;
  }
}

function findPeer(settings, device) {
  const name = String(device || "").trim();
  if (!name || name === "local") return null;
  const list = Array.isArray(settings?.sessionPeers) ? settings.sessionPeers : [];
  return list.find((p) => p && String(p.device || "").trim() === name) || null;
}

function peerHttpRequest(baseUrl, pathAndQuery, token, { method = "GET", body = null, timeoutMs = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    let url;
    try {
      url = new URL(pathAndQuery, baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`);
    } catch (err) {
      reject(Object.assign(new Error("invalid_peer_url"), { code: "invalid_peer_url", cause: err }));
      return;
    }
    const payload = body != null ? JSON.stringify(body) : null;
    const headers = {
      Accept: "application/json",
      ...(payload != null ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}),
      ...(token ? { [HEADER]: token } : {}),
    };
    const lib = url.protocol === "https:" ? https : http;
    const req = lib.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || (url.protocol === "https:" ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method,
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          let parsed = null;
          try {
            parsed = raw ? JSON.parse(raw) : {};
          } catch {
            parsed = { error: "invalid_json", raw: raw.slice(0, 200) };
          }
          if (res.statusCode >= 400) {
            const err = new Error(parsed.error || parsed.message || `peer_http_${res.statusCode}`);
            err.code = parsed.error || `peer_http_${res.statusCode}`;
            err.status = res.statusCode;
            err.body = parsed;
            reject(err);
            return;
          }
          resolve(parsed);
        });
      }
    );
    req.on("timeout", () => {
      req.destroy();
      reject(Object.assign(new Error("peer_timeout"), { code: "peer_timeout" }));
    });
    req.on("error", (err) => {
      reject(Object.assign(err, { code: err.code || "peer_unreachable" }));
    });
    if (payload != null) req.write(payload);
    req.end();
  });
}

function peerHttpGet(baseUrl, pathAndQuery, token, { timeoutMs = 12000 } = {}) {
  return peerHttpRequest(baseUrl, pathAndQuery, token, { method: "GET", timeoutMs });
}

async function proxyPeerSessions(settings, device, { status, workspace, tool, refresh } = {}) {
  const peer = findPeer(settings, device);
  if (!peer) {
    throw Object.assign(new Error("peer_not_configured"), { code: "peer_not_configured" });
  }
  const baseUrl = normalizeBaseUrl(peer.baseUrl);
  if (!baseUrl) {
    throw Object.assign(new Error("invalid_peer_url"), { code: "invalid_peer_url" });
  }
  const token = String(peer.token || "").trim();
  const qs = new URLSearchParams();
  if (status) qs.set("status", status);
  if (workspace) qs.set("workspace", workspace);
  if (tool) qs.set("tool", tool);
  if (refresh) qs.set("refresh", "1");
  const path = `/api/sessions?${qs.toString()}`;
  try {
    const body = await peerHttpGet(baseUrl, path, token);
    return { ...body, device, peer: true, baseUrl };
  } catch (err) {
    if (err.code === "session_remote_denied" || err.status === 403) {
      throw Object.assign(new Error("peer_remote_denied"), {
        code: "peer_remote_denied",
        status: err.status || 403,
        body: err.body,
      });
    }
    if (err.code === "session_unauthorized" || err.status === 401) {
      throw Object.assign(new Error("peer_unauthorized"), {
        code: "peer_unauthorized",
        status: 401,
        body: err.body,
      });
    }
    throw err;
  }
}

async function proxyPeerPreview(settings, device, query = {}) {
  const peer = findPeer(settings, device);
  if (!peer) {
    throw Object.assign(new Error("peer_not_configured"), { code: "peer_not_configured" });
  }
  const baseUrl = normalizeBaseUrl(peer.baseUrl);
  if (!baseUrl) {
    throw Object.assign(new Error("invalid_peer_url"), { code: "invalid_peer_url" });
  }
  const token = String(peer.token || "").trim();
  const qs = new URLSearchParams();
  for (const key of ["tool", "workspaceId", "sessionId", "status", "sourcePath", "full", "limit"]) {
    if (query[key]) qs.set(key, query[key]);
  }
  const path = `/api/sessions/preview?${qs.toString()}`;
  return peerHttpGet(baseUrl, path, token);
}

/** Live GET of a peer hub path (mcp/skills). Forces device=local on peer. */
async function proxyPeerHubGet(settings, device, apiPath) {
  const peer = findPeer(settings, device);
  if (!peer) {
    throw Object.assign(new Error("peer_not_configured"), { code: "peer_not_configured" });
  }
  const baseUrl = normalizeBaseUrl(peer.baseUrl);
  if (!baseUrl) {
    throw Object.assign(new Error("invalid_peer_url"), { code: "invalid_peer_url" });
  }
  const token = String(peer.token || "").trim();
  const path = apiPath.includes("?") ? `${apiPath}&device=local` : `${apiPath}?device=local`;
  try {
    const body = await peerHttpGet(baseUrl, path, token);
    const hostname = new URL(baseUrl).hostname.replace(/^\[|\]$/g, "");
    const isLoopback = hostname === "127.0.0.1" || hostname === "::1" || hostname === "localhost";
    const writable = isLoopback || body.remoteWritable === true;
    return { ...body, device, peer: true, mode: "live", readOnly: !writable, baseUrl };
  } catch (err) {
    if (err.code === "session_remote_denied" || err.status === 403) {
      throw Object.assign(new Error("peer_remote_denied"), {
        code: "peer_remote_denied",
        status: err.status || 403,
        body: err.body,
      });
    }
    if (err.code === "session_unauthorized" || err.status === 401) {
      throw Object.assign(new Error("peer_unauthorized"), {
        code: "peer_unauthorized",
        status: 401,
        body: err.body,
      });
    }
    throw err;
  }
}

/** Live POST proxy to a peer hub path (mcp/skills edits/imports/checks). */
async function proxyPeerHubPost(settings, device, apiPath, postBody = {}) {
  const peer = findPeer(settings, device);
  if (!peer) {
    throw Object.assign(new Error("peer_not_configured"), { code: "peer_not_configured" });
  }
  const baseUrl = normalizeBaseUrl(peer.baseUrl);
  if (!baseUrl) {
    throw Object.assign(new Error("invalid_peer_url"), { code: "invalid_peer_url" });
  }
  const token = String(peer.token || "").trim();
  const path = apiPath.includes("?") ? `${apiPath}&device=local` : `${apiPath}?device=local`;
  const cleanBody =
    postBody && typeof postBody === "object" ? { ...postBody, device: "local" } : {};
  try {
    const body = await peerHttpRequest(baseUrl, path, token, {
      method: "POST",
      body: cleanBody,
      timeoutMs: 20000,
    });
    return { ...body, device, peer: true, mode: "live", readOnly: false, baseUrl };
  } catch (err) {
    if (err.code === "session_write_local_only" || err.code === "session_remote_denied" || err.status === 403) {
      throw Object.assign(new Error(err.code || "peer_write_denied"), {
        code: err.code || "peer_write_denied",
        status: err.status || 403,
        body: err.body,
      });
    }
    if (err.code === "session_unauthorized" || err.status === 401) {
      throw Object.assign(new Error("peer_unauthorized"), {
        code: "peer_unauthorized",
        status: 401,
        body: err.body,
      });
    }
    throw err;
  }
}

function sessionPeersView(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((p) => p && typeof p === "object")
    .map((p) => ({
      device: String(p.device || "").trim().slice(0, 64),
      baseUrl: String(p.baseUrl || "").trim().slice(0, 256),
      hasToken: Boolean(p.token),
      token: undefined,
    }))
    .filter((p) => p.device && p.baseUrl);
}

function sanitizeSessionPeers(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const p of raw.slice(0, 32)) {
    if (!p || typeof p !== "object") continue;
    const device = String(p.device || "").trim().slice(0, 64);
    const baseUrl = normalizeBaseUrl(p.baseUrl) || String(p.baseUrl || "").trim().slice(0, 256);
    if (!device || !baseUrl) continue;
    const token = typeof p.token === "string" ? p.token.trim().slice(0, 128) : "";
    out.push({ device, baseUrl, token });
  }
  return out;
}

/** Optional sync advertisement — never includes token. */
function sessionNodeAdvertisement(settings, { port } = {}) {
  const node = settings?.sessionNode || {};
  return {
    sessionPort: port || null,
    allowRemoteRead: node.allowRemoteRead === true,
    version: require("../package.json").version,
  };
}

module.exports = {
  normalizeBaseUrl,
  findPeer,
  proxyPeerSessions,
  proxyPeerPreview,
  proxyPeerHubGet,
  proxyPeerHubPost,
  sessionPeersView,
  sanitizeSessionPeers,
  sessionNodeAdvertisement,
  peerHttpGet,
};
