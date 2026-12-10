"use strict";

const fs = require("fs");
const http = require("http");
const https = require("https");
const os = require("os");
const path = require("path");
const { expandHome } = require("./tools/base");

/**
 * Antigravity account quota via the local Language Server hub RPC
 * (BrimDeck-compatible). Discovers ~/.gemini/antigravity/daemon/hub_*.json,
 * calls GetUserStatus / RetrieveUserQuotaSummary on 127.0.0.1 with the CSRF
 * token. No CLI (`agy -p`) and no OAuth — only works while Antigravity / agy
 * hub is running.
 *
 * Multi-bucket windows (Gemini / Claude / Argon …) are all returned for UI.
 * Only primary Gemini 5h / weekly are tagged kind session / weekly so the
 * capacity sampler and estimator stay single-window per kind.
 */

const RPC_PATH = "/exa.language_server_pb.LanguageServerService";
const TIMEOUT_MS = 3_000;
const CACHE_TTL_MS = 30_000;

const cache = new Map();

function resolveDaemonRoot(candidate) {
  const resolved = path.resolve(expandHome(candidate));
  // Override / test home may already be …/antigravity or the gemini root.
  if (path.basename(resolved).toLowerCase() === "antigravity") {
    return path.join(resolved, "daemon");
  }
  return path.join(resolved, "antigravity", "daemon");
}

function daemonFolder(home = null) {
  if (home) return resolveDaemonRoot(home);
  const appOverride = process.env.ANTIGRAVITY_HOME && process.env.ANTIGRAVITY_HOME.trim();
  if (appOverride) return resolveDaemonRoot(appOverride.trim());
  // `GEMINI_CLI_HOME` relocates the whole Gemini root and `tool-roots.geminiRoot()`
  // already honours it, so the tool scanner read sessions from the relocated
  // tree while the quota probe kept looking in ~/.gemini and found nothing.
  const cliRoot = process.env.GEMINI_CLI_HOME && process.env.GEMINI_CLI_HOME.trim();
  if (cliRoot) return path.join(path.resolve(expandHome(cliRoot)), "antigravity", "daemon");
  return path.join(os.homedir(), ".gemini", "antigravity", "daemon");
}

function isPidAlive(pid) {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // Windows: EPERM means the process exists but we cannot signal it.
    return Boolean(err && err.code === "EPERM");
  }
}

function readLanguageServers(folder = daemonFolder()) {
  const servers = [];
  let files;
  try {
    files = fs.readdirSync(folder).filter((name) => /^hub_\d+\.json$/i.test(name));
  } catch {
    return servers;
  }
  for (const name of files) {
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(path.join(folder, name), "utf8"));
    } catch {
      continue;
    }
    if (!raw || typeof raw !== "object") continue;
    const token = String(raw.csrfToken || "").trim();
    const pid = Number(raw.pid);
    const httpsPort = Number(raw.httpsPort);
    const httpPort = Number(raw.httpPort);
    const portOk = (n) => Number.isFinite(n) && n > 0 && n <= 65535 && Math.floor(n) === n;
    if (!Number.isFinite(pid) || pid <= 0 || !token) continue;
    if (!portOk(httpsPort) && !portOk(httpPort)) continue;
    servers.push({
      pid: Math.floor(pid),
      httpsPort: portOk(httpsPort) ? Math.floor(httpsPort) : 0,
      httpPort: portOk(httpPort) ? Math.floor(httpPort) : 0,
      token,
      alive: isPidAlive(pid),
    });
  }
  return servers;
}

function endpointsFor(server) {
  const out = [];
  if (server.httpPort > 0) out.push({ scheme: "http", port: server.httpPort, token: server.token, pid: server.pid });
  if (server.httpsPort > 0) out.push({ scheme: "https", port: server.httpsPort, token: server.token, pid: server.pid });
  return out;
}

function localCall(endpoint, method, body = {}) {
  const payload = JSON.stringify(body);
  const transport = endpoint.scheme === "https" ? https : http;
  const options = {
    host: "127.0.0.1",
    port: endpoint.port,
    path: `${RPC_PATH}/${method}`,
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(payload),
      "x-codeium-csrf-token": endpoint.token,
      "Connect-Protocol-Version": "1",
      Accept: "application/json",
    },
    timeout: TIMEOUT_MS,
    rejectUnauthorized: false,
  };
  return new Promise((resolve, reject) => {
    const req = transport.request(options, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        if (res.statusCode < 200 || res.statusCode >= 300) {
          const err = new Error(`http_${res.statusCode}`);
          err.code = `http_${res.statusCode}`;
          reject(err);
          return;
        }
        try {
          resolve(JSON.parse(text || "{}"));
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on("timeout", () => {
      req.destroy();
      const err = new Error("timeout");
      err.code = "timeout";
      reject(err);
    });
    req.on("error", reject);
    req.write(payload);
    req.end();
  });
}

function toIso(value) {
  if (value == null || value === "") return null;
  if (typeof value === "number" && Number.isFinite(value)) {
    const ms = value > 1e12 ? value : value * 1000;
    return new Date(ms).toISOString();
  }
  const text = String(value).trim();
  if (!text) return null;
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

function bucketMeta(bucket, groupName) {
  const id = String(bucket.bucketId || "").trim();
  let window = String(bucket.window || "").toLowerCase();
  if (!window) {
    if (/[-_]5h$/i.test(id)) window = "5h";
    else if (/[-_]weekly$/i.test(id)) window = "weekly";
    else if (/[-_](daily|1d)$/i.test(id)) window = "daily";
  }
  let period;
  let minutes = null;
  if (window === "5h") {
    period = "5 小时";
    minutes = 300;
  } else if (window === "daily" || window === "1d") {
    period = "每日";
    minutes = 1440;
  } else if (window === "weekly" || window === "7d") {
    period = "每周";
    minutes = 10080;
  } else {
    period = String(bucket.displayName || id || "额度").trim() || "额度";
  }

  const group = /argon/i.test(id)
    ? "Argon"
    : /^gemini[-_]/i.test(id)
      ? "Gemini"
      : /^3p[-_]/i.test(id)
        ? "Claude"
        : String(groupName || "").replace(/·/g, " ").trim();

  const label = group ? `${group} · ${period}` : period;
  // Capacity pipeline understands only one session + one weekly sample stream.
  // Map the primary Gemini windows; every other bucket is display-only.
  const isGeminiPrimary = group === "Gemini";
  let kind = "bucket";
  if (isGeminiPrimary && minutes === 300) kind = "session";
  else if (isGeminiPrimary && minutes === 10080) kind = "weekly";

  return {
    kind,
    bucketId: id || `${group || "bucket"}:${window || period}`,
    label,
    windowMinutes: minutes,
  };
}

function parseGroups(root) {
  if (!root || typeof root !== "object") return [];
  const groups = root.response?.groups || root.groups;
  if (!Array.isArray(groups)) return [];
  const windows = [];
  const seen = new Set();
  for (const group of groups) {
    if (!group || typeof group !== "object") continue;
    const groupName = String(group.displayName || "").trim();
    const buckets = Array.isArray(group.buckets) ? group.buckets : [];
    for (const bucket of buckets) {
      if (!bucket || typeof bucket !== "object" || bucket.disabled === true) continue;
      const fraction = Number(bucket.remainingFraction);
      if (!Number.isFinite(fraction)) continue;
      const meta = bucketMeta(bucket, groupName);
      if (seen.has(meta.bucketId)) continue;
      seen.add(meta.bucketId);
      windows.push({
        ...meta,
        usedPercent: Math.max(0, Math.min(100, (1 - Math.max(0, Math.min(1, fraction))) * 100)),
        resetsAt: toIso(bucket.resetTime),
      });
    }
  }
  return windows;
}

function parseLegacyModelConfigs(root) {
  const configs = root?.userStatus?.cascadeModelConfigData?.clientModelConfigs;
  if (!Array.isArray(configs)) return [];
  const windows = [];
  for (const model of configs) {
    if (!model || typeof model !== "object") continue;
    const fraction = Number(model.quotaInfo?.remainingFraction);
    if (!Number.isFinite(fraction)) continue;
    const label = String(model.label || "").trim() || "Model";
    windows.push({
      kind: "bucket",
      bucketId: `model:${label}`,
      label,
      usedPercent: Math.max(0, Math.min(100, (1 - Math.max(0, Math.min(1, fraction))) * 100)),
      resetsAt: toIso(model.quotaInfo?.resetTime),
      windowMinutes: null,
    });
  }
  return windows;
}

function parsePlan(root) {
  const status = root?.userStatus || {};
  const tier = String(status.userTier?.name || "").trim();
  if (tier) return tier;
  return String(status.planStatus?.planInfo?.planName || "").trim() || null;
}

function parseWindows(root) {
  const fromGroups = parseGroups(root);
  if (fromGroups.length) return fromGroups;
  return parseLegacyModelConfigs(root);
}

function unavailable(reason, extra = {}) {
  return {
    available: false,
    reason,
    windows: [],
    fetchedAt: new Date().toISOString(),
    tool: "antigravity",
    accountKey: "antigravity:default",
    source: "hub-rpc",
    ...extra,
  };
}

async function fetchFromEndpoint(endpoint) {
  const status = await localCall(endpoint, "GetUserStatus", {});
  let windows = parseWindows(status);
  const plan = parsePlan(status);
  try {
    const summary = await localCall(endpoint, "RetrieveUserQuotaSummary", {});
    const authoritative = parseWindows(summary);
    if (authoritative.length) windows = authoritative;
  } catch {
    // Summary is optional; GetUserStatus groups / legacy configs may already suffice.
  }
  if (!windows.length) {
    const err = new Error("empty");
    err.code = "empty";
    throw err;
  }
  // Prefer a single session + weekly for sampling when duplicates somehow appear.
  const session = windows.filter((w) => w.kind === "session");
  const weekly = windows.filter((w) => w.kind === "weekly");
  if (session.length > 1) {
    for (const w of session.slice(1)) w.kind = "bucket";
  }
  if (weekly.length > 1) {
    for (const w of weekly.slice(1)) w.kind = "bucket";
  }
  return {
    available: true,
    reason: null,
    windows,
    fetchedAt: new Date().toISOString(),
    tool: "antigravity",
    accountKey: "antigravity:default",
    source: "hub-rpc",
    plan: plan || null,
    hub: { pid: endpoint.pid, port: endpoint.port, scheme: endpoint.scheme },
  };
}

async function getAntigravityQuota({ force = false, home = null } = {}) {
  const folder = daemonFolder(home);
  const cacheKey = folder;
  const now = Date.now();
  const cached = cache.get(cacheKey);
  if (!force && cached && now - cached.at < CACHE_TTL_MS) return cached.payload;

  const servers = readLanguageServers(folder);
  const alive = servers.filter((s) => s.alive);
  if (!servers.length) {
    const payload = unavailable("hub_not_found");
    cache.set(cacheKey, { at: now, payload });
    return payload;
  }
  if (!alive.length) {
    const payload = unavailable("hub_not_running");
    cache.set(cacheKey, { at: now, payload });
    return payload;
  }

  const endpoints = alive.flatMap(endpointsFor);
  let lastError = null;
  for (const endpoint of endpoints) {
    try {
      const payload = await fetchFromEndpoint(endpoint);
      cache.set(cacheKey, { at: now, payload });
      return payload;
    } catch (err) {
      lastError = err;
    }
  }
  const reason = lastError?.code === "empty" ? "empty" : "service_unavailable";
  const payload = unavailable(reason);
  cache.set(cacheKey, { at: now, payload });
  return payload;
}

module.exports = {
  daemonFolder,
  readLanguageServers,
  parseWindows,
  parsePlan,
  bucketMeta,
  getAntigravityQuota,
  localCall,
};
