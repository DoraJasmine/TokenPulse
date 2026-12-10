#!/usr/bin/env node
"use strict";

const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { URL } = require("url");

// VBS 隐藏窗口启动时不落地 stdout/stderr，未捕获异常会静默退出——
// 追加写入 ~/.doramonitor/web.err.log 留尸检报告。
function logFatal(kind, err) {
  try {
    const line = `[${new Date().toISOString()}] ${kind}: ${err && err.stack ? err.stack : err}\n`;
    fs.appendFileSync(path.join(os.homedir(), ".doramonitor", "web.err.log"), line, "utf8");
  } catch { /* 日志失败也不能阻止退出流程 */ }
}
process.on("uncaughtException", (err) => {
  logFatal("uncaughtException", err);
  process.exit(1);
});
process.on("unhandledRejection", (reason) => {
  logFatal("unhandledRejection", reason);
});

const { resolveKimiHome, isKimiHome, defaultCandidates } = require("./paths");
const { collect, invalidate: invalidateCollect } = require("./collect");
const { listTools } = require("./tools");
const {
  aggregate,
  aggregateByTool,
  aggregateToolEvents,
  toolEventsFromBuckets,
  byToolFromBuckets,
} = require("./aggregate");
const { ensureAggregates, BUCKETS_DISABLED } = require("./summary-service");
const store = require("./store");
const updateCheck = require("./update-check");
const selfUpdate = require("./self-update");
const { dayKey } = require("./aggregate");
const { listPrices } = require("./pricing");
const { resolveQuotaTool } = require("./quota-tool");
const { getToolQuota, getToolCapacityHistory, getToolSampleHistory, runToolCalibration, listToolQuotaAccounts } = require("./tool-quota-service");
const { loadSettings, saveSettings, toDisplay } = require("./settings");
const {
  authorizeSessionAccess,
  authorizeConfigWrite,
  sessionNodeView,
  newToken,
  isLocalCaller,
} = require("./session-node");
const mcpHub = require("./mcp-hub");
const { checkMcpServers } = require("./mcp/health");
const skillsHub = require("./skills-hub");
const {
  proxyPeerSessions,
  proxyPeerPreview,
  proxyPeerHubGet,
  proxyPeerHubPost,
  sessionPeersView,
} = require("./session-peer");
const {
  buildLocalManifest,
  loadCachedManifests,
  diffManifests,
  applyPeerManifest,
  syncManifestsWithUsage,
  manifestToMcpList,
  manifestToSkillsList,
  listHubPeerDevices,
} = require("./config-manifest-sync");
const { runSync, peerRecordsCached, peerRequestRecordsCached, syncEnabled, syncConfigured, readSyncState, loadCachedPeers, peerWorkspaceSummaries, peerWsIdentityStats, peerCacheSig } = require("./sync");
const { runBridge, bridgeStatus } = require("./ccswitch-bridge");
const { toolMeta } = require("./tools/base");
const { mergePeerUsage, mergePeerWorkspaces, mergePeerRequestDetail, peerBucketsFromRecords, mergeRecordsPage } = require("./usage-merge");
const { parseListParam, resolveDeviceScope } = require("./list-filter");
const {
  resolveRequestToolParam,
  resolveLocalToolParam,
  matchesToolFilter,
  filterHiddenUsageRecords,
  stripHiddenToolsFromBucket,
  isToolHidden,
  EMPTY_TOOL_SENTINEL,
} = require("./tool-visibility");
const { detectLocale, messages } = require("./i18n");
const { deleteWorkspace } = require("./sessions");
const {
  listAllSessions,
  listSources: listSessionSources,
  previewSession,
  getSource: getSessionSource,
  invalidateAll: invalidateSessionsCache,
} = require("./session-sources");
const {
  getConfigView,
  saveProvider,
  deleteProvider,
  saveModel,
  deleteModel,
  setDefaultModel,
  setSecondaryModel,
} = require("./config-store");
const {
  fetchCatalogOrBuiltIn,
  catalogProviderModels,
  importCatalogProvider,
} = require("./catalog");

// Prefer Vite build output; fall back to legacy public/ for plain static.
const DIST = path.join(__dirname, "..", "dist");
const PUBLIC = fs.existsSync(DIST) ? DIST : path.join(__dirname, "..", "public");
if (!fs.existsSync(path.join(PUBLIC, "index.html"))) {
  console.warn("[doramonitor] Web UI build not found; the dashboard will return 404. Run `npm run build` first (the npm package ships prebuilt).");
}

const DEFAULT_HOST = "127.0.0.1";

function requestAllowed(req, bindHost = DEFAULT_HOST) {
  const host = String(req.headers.host || "").toLowerCase();
  if (["127.0.0.1", "localhost", "::1"].includes(bindHost) && host) {
    const hostname = host.startsWith("[")
      ? host.slice(1, host.indexOf("]"))
      : host.split(":")[0];
    if (!["127.0.0.1", "localhost", "::1"].includes(hostname)) return false;
  }
  if (!["GET", "HEAD", "OPTIONS"].includes(req.method) && req.headers.origin) {
    try {
      if (new URL(req.headers.origin).host.toLowerCase() !== host) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function parseArgs(argv) {
  const opts = { port: 3847, host: DEFAULT_HOST, home: null, open: true };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--port" || a === "-p") opts.port = Number(argv[++i]) || opts.port;
    else if (a === "--host") opts.host = argv[++i] || opts.host;
    else if (a === "--home" || a === "--dir") opts.home = argv[++i];
    else if (a === "--no-open") opts.open = false;
    else if (a === "--scheduler") opts.scheduler = true;
    else if (a === "--no-scheduler") opts.noScheduler = true;
    else if (a === "--help" || a === "-h") opts.help = true;
  }
  return opts;
}

/** A host string that is safe to paste into a URL (bracket IPv6 literals). */
function urlHost(host) {
  if (!host) return "127.0.0.1";
  if (host === "::" || host === "0.0.0.0") return "127.0.0.1";
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

function printHelp() {
  console.log(`kimicode-dashboard — local Kimi Code usage stats

Usage:
  node src/server.js [options]
  npm start -- [options]

Options:
  --home, --dir <path>   Kimi Code data directory (default: auto)
  --port, -p <n>         Port (default: 3847)
  --host <host>          Bind host (default: 127.0.0.1)
  --no-open              Do not open browser
  --no-scheduler         Do not start the in-process collect/sync worker
  --scheduler            Accepted for compatibility; the worker starts by default
  -h, --help             Show help

Privacy: only model name, time, and token counts from usage.record are read.
Prompts, replies, code, API keys, and provider credentials are never shown.
`);
}

function getHome(queryHome, cliHome) {
  if (queryHome) return resolveKimiHome(queryHome);
  if (cliHome) return resolveKimiHome(cliHome);
  return resolveKimiHome(null);
}

/**
 * `?home=<path>` used to be passed straight to `resolveKimiHome`, so
 * `GET /api/config?home=C:\Windows` read any `config.toml` on the box and
 * `/api/config/providers` wrote one there. Restrict it to a loopback caller
 * and to a directory inside the user's own profile (or a known Kimi home).
 */
function homeQueryAllowed(raw, req) {
  if (!isLocalCaller(req)) return false;
  const resolved = resolveKimiHome(raw);
  const roots = new Set([os.homedir(), ...defaultCandidates()].map((p) => path.resolve(p)));
  for (const root of roots) {
    if (resolved === root) return true;
    if (resolved.startsWith(root.endsWith(path.sep) ? root : root + path.sep)) return true;
  }
  return false;
}

/**
 * Endpoints a non-loopback caller must never reach.
 *
 * `requestAllowed` only checks Host and (for browsers) Origin — a plain HTTP
 * client simply omits Origin, so these were remotely callable once the user
 * followed the documented `--host` option. `/api/update/apply` runs
 * git reset --hard and restarts the service; the rest rewrite local state.
 */
const LOCAL_ONLY_PATHS = new Set([
  "/api/update/apply",
  "/api/workspace-aliases",
  "/api/sync",
  "/api/sync/cancel",
  "/api/ccswitch",
]);

/** Paths that rewrite config.toml / settings / MCP manifests. */
function isConfigWritePath(pathname) {
  return (
    pathname === "/api/settings" ||
    pathname === "/api/config-manifest/apply" ||
    pathname === "/api/config-manifest/sync" ||
    pathname === "/api/catalog/import" ||
    pathname.startsWith("/api/config/")
  );
}

/**
 * Source-address gate for state-changing requests.
 * Returns null when allowed, else `{ status, error }`.
 */
function sensitiveWriteGate(req, url) {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return null;
  if (LOCAL_ONLY_PATHS.has(url.pathname)) {
    return isLocalCaller(req) ? null : { status: 403, error: "local_only" };
  }
  if (isConfigWritePath(url.pathname)) {
    // Local callers always pass — `authorizeConfigWrite` alone would break
    // config writes whenever the user turns the session node off. Remote
    // callers need allowRemoteConfigWrite + a matching token.
    if (isLocalCaller(req)) return null;
    const gate = authorizeConfigWrite(req, loadSettings());
    return gate.ok ? null : { status: gate.status, error: gate.error };
  }
  return null;
}

/** Range filter keys allowed on /api/summary. */
const TOOL_IDS = () => listTools().map((t) => t.id);

/**
 * Ranges /api/summary actually understands. `14d`/`24h` are served by the
 * on-demand aggregate() path; the four cached ones come from summaryAllRanges.
 */
const SUMMARY_RANGES = new Set(["today", "24h", "7d", "14d", "30d", "90d", "all"]);

function json(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(data);
}

let settingsSeq = 0;
const sseClients = new Set();
let sseHeartbeat = null;
let ssePoll = null;
let lastSseRevision = "";
const schedulerHealth = {
  useWorker: false,
  workerAlive: false,
  lastScanAt: null,
  lastScanMs: null,
  lastSyncAt: null,
  lastWorkerError: null,
};
let activeScheduler = null;
let collectFlight = null;
let syncFlight = null;
let syncCancelRequested = false;
let syncProgress = null;

function computeRevision() {
  let syncAt = "";
  try {
    syncAt = readSyncState()?.lastAttemptAt || "";
  } catch {
    syncAt = "";
  }
  let peerSig = "";
  try {
    peerSig = peerCacheSig() || "";
  } catch {
    peerSig = "";
  }
  let rev = "closed";
  try {
    rev = store.dbRevision();
  } catch {
    rev = "closed";
  }
  return `${rev}|${peerSig}|${syncAt}|${settingsSeq}`;
}

function weakEtagForData(data) {
  const crypto = require("crypto");
  const hash = crypto.createHash("sha1").update(data).digest("hex").slice(0, 20);
  return `W/"${hash}"`;
}

function jsonWithEtag(req, res, url, body) {
  const data = JSON.stringify(body);
  const etag = weakEtagForData(data);
  const forceRefresh = url?.searchParams?.get("refresh") === "1";
  const inm = req.headers["if-none-match"];
  if (!forceRefresh && inm && inm === etag) {
    res.writeHead(304, { ETag: etag, "Cache-Control": "no-cache" });
    res.end();
    return;
  }
  res.writeHead(200, {
    "Content-Type": "application/json; charset=utf-8",
    ETag: etag,
    "Cache-Control": "no-cache",
  });
  res.end(data);
}

function emitLiveEvent(eventName, payload) {
  const data = JSON.stringify({ ...(payload || {}), at: (payload && payload.at) || Date.now() });
  const chunk = `event: ${eventName}\ndata: ${data}\n\n`;
  for (const client of sseClients) {
    try {
      client.write(chunk);
    } catch {
      sseClients.delete(client);
    }
  }
}

function ensureSseTimers() {
  if (!sseHeartbeat) {
    sseHeartbeat = setInterval(() => {
      for (const client of sseClients) {
        try {
          client.write(": ping\n\n");
        } catch {
          sseClients.delete(client);
        }
      }
    }, 25_000);
    if (typeof sseHeartbeat.unref === "function") sseHeartbeat.unref();
  }
  if (!ssePoll) {
    ssePoll = setInterval(() => {
      if (sseClients.size === 0) return;
      let rev = "";
      try {
        rev = computeRevision();
      } catch {
        return;
      }
      if (rev !== lastSseRevision) {
        lastSseRevision = rev;
        emitLiveEvent("usage-updated", { revision: rev, reason: "external" });
      }
    }, 4_000);
    if (typeof ssePoll.unref === "function") ssePoll.unref();
  }
}

function collectSingleFlight() {
  if (collectFlight) return collectFlight;
  const run = Promise.resolve()
    .then(() => collect({ force: true }))
    .finally(() => {
      if (collectFlight === run) collectFlight = null;
    });
  collectFlight = run;
  return run;
}

function syncSingleFlight(records, settings, quota, options = {}) {
  if (syncFlight) return syncFlight;
  const run = Promise.resolve()
    .then(() => runSync(records, settings, quota, options))
    .finally(() => {
      if (syncFlight === run) syncFlight = null;
    });
  syncFlight = run;
  return run;
}

function settingsView(settings) {
  const webdav = settings.sync?.webdav || {};
  // Kimi API keys are secrets: never echo them back, expose has* flags instead
  // (same pattern as the WebDAV password).
  const quotaAccounts = (settings.quotaAccounts || []).map((account) => ({
    ...account,
    apiKey: undefined,
    hasApiKey: Boolean(account.apiKey),
  }));
  return {
    ...settings,
    kimiApiKey: undefined,
    hasKimiApiKey: Boolean(settings.kimiApiKey),
    quotaAccounts,
    sync: {
      ...settings.sync,
      webdav: { ...webdav, password: undefined, hasPassword: Boolean(webdav.password) },
      // Workspace sync secret is a secret: expose only a has* flag; the UI
      // keeps the stored value when the field is left blank (same as WebDAV).
      workspaceSecret: undefined,
      hasWorkspaceSecret: Boolean(settings.sync?.workspaceSecret),
    },
    sessionNode: sessionNodeView(settings.sessionNode),
    sessionPeers: sessionPeersView(settings.sessionPeers),
  };
}

function readBody(req, limit = 1_000_000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let overflowed = false;
    req.on("data", (c) => {
      if (overflowed) return; // keep draining so the socket stays writable
      size += c.length;
      if (size > limit) {
        overflowed = true;
        chunks.length = 0;
        // `req.destroy()` used to run here, which tore down the socket before
        // the caller could answer — the client saw a connection reset instead
        // of a 413. Drain the remainder and let the handler respond.
        req.resume();
        reject(Object.assign(new Error("body too large"), { code: "body_too_large" }));
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (overflowed) return;
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(Object.assign(new Error("invalid json"), { code: "invalid_json" }));
      }
    });
    req.on("error", reject);
  });
}

/**
 * Status for readBody failures. Every endpoint that awaits readBody() inside
 * its own try/catch would otherwise report a 500 for what is a client mistake;
 * keep the mapping in one place.
 */
function bodyErrorStatus(code) {
  if (code === "body_too_large") return 413;
  if (code === "invalid_json") return 400;
  return 0;
}

function mapSessionError(err) {
  const code = err && err.code;
  const bodyStatus = bodyErrorStatus(code);
  if (bodyStatus) return bodyStatus;
  if (code === "not_found") return 404;
  if (code === "invalid_workspace" || code === "invalid_session" || code === "path_escape") {
    return 400;
  }
  if (code === "exists") return 409;
  return 500;
}

/** Map a ConfigError/catalog error code to an HTTP status. */
function mapConfigError(err) {
  const code = err && err.code;
  const bodyStatus = bodyErrorStatus(code);
  if (bodyStatus) return bodyStatus;
  if (code === "not_found") return 404;
  if (code === "no_models") return 422;
  if (code === "invalid_toml" || code === "read_failed" || code === "write_failed" || code === "catalog_missing") {
    return 500;
  }
  if (code && code.startsWith("invalid_")) return 400;
  return 500;
}

/** Run a config mutation, serializing success/error uniformly. */
async function runConfig(res, fn) {
  try {
    const body = await fn();
    settingsSeq += 1;
    emitLiveEvent("config-updated", { area: "config" });
    return json(res, 200, body);
  } catch (err) {
    return json(res, mapConfigError(err), {
      error: err.code || "error",
      message: String(err.message || err),
    });
  }
}

const CONTENT_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".ico": "image/x-icon",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".json": "application/json; charset=utf-8",
};

// Vite emits content-hashed asset names, so they can be cached forever.
const IMMUTABLE_RE = /-[A-Za-z0-9_-]{8,}\.(js|css|woff2|png|svg|webp|jpg|jpeg)$/;

// Gzip results cached per (path, mtime) — re-compressing the ~300 KB JS
// bundle on every request is pure CPU waste, and the inputs only change on
// rebuild. Bounded: clear the whole cache past ~40 MB of retained buffers.
const gzipCache = new Map();
const GZIP_CACHE_MAX_BYTES = 40 * 1024 * 1024;
let gzipCacheBytes = 0;

function cachedGzip(filePath, mtimeMs, buf) {
  const key = `${filePath}|${mtimeMs}`;
  const hit = gzipCache.get(key);
  if (hit) return hit;
  const { gzipSync } = require("zlib");
  const gz = gzipSync(buf);
  if (gzipCacheBytes + gz.length > GZIP_CACHE_MAX_BYTES) {
    gzipCache.clear();
    gzipCacheBytes = 0;
  }
  gzipCache.set(key, gz);
  gzipCacheBytes += gz.length;
  return gz;
}

function sendFile(res, filePath, reqHeaders, transform) {
  const ext = path.extname(filePath).toLowerCase();
  fs.readFile(filePath, (err, buf) => {
    if (err) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }
    if (transform) buf = transform(buf);
    const headers = {
      "Content-Type": CONTENT_TYPES[ext] || "application/octet-stream",
      "Cache-Control": IMMUTABLE_RE.test(path.basename(filePath))
        ? "public, max-age=31536000, immutable"
        : "no-cache",
    };
    // gzip text assets — the JS bundle dominates page weight on slow links.
    const accept = String((reqHeaders && reqHeaders["accept-encoding"]) || "");
    if (accept.includes("gzip") && /\.(js|css|html|svg|json)$/i.test(ext) && buf.length > 1024) {
      try {
        const mtime = fs.statSync(filePath).mtimeMs;
        buf = cachedGzip(filePath, mtime, buf);
        headers["Content-Encoding"] = "gzip";
      } catch {
        // fall through uncompressed
      }
    }
    headers["Content-Length"] = buf.length;
    res.writeHead(200, headers);
    res.end(buf);
  });
}

// dist/index.html 用相对路径引用资源（vite base: "./"，供 Tauri 直接打开 dist）。
// 走 HTTP 时必须改成绝对路径，否则 /sessions/detail 这类多段路由会把资源解析到 /sessions/assets/ 下而全部 404。
function absolutizeAssetRefs(buf) {
  return Buffer.from(buf.toString("utf8").replace(/(src|href)="\.\//g, '$1="/'), "utf8");
}

function sendNotFoundPage(res) {
  const body = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>404 · DoraMonitor</title>
<style>
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #14171c; color: #e6e9ef;
         font: 14px/1.6 system-ui, -apple-system, "Segoe UI", sans-serif; }
  main { text-align: center; padding: 24px; }
  h1 { font-size: 28px; margin: 0 0 8px; }
  p { margin: 0 0 20px; opacity: 0.7; }
  a { color: #7ea2ff; }
</style>
</head>
<body>
<main>
  <h1>404</h1>
  <p>页面不存在 · Page not found</p>
  <a href="/">返回首页 · Back to home</a>
</main>
</body>
</html>
`;
  res.writeHead(404, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-cache",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

async function handleApi(req, res, url, cliHome, bindHost = DEFAULT_HOST) {
  const gate = sensitiveWriteGate(req, url);
  if (gate) return json(res, gate.status, { error: gate.error });
  const rawHome = url.searchParams.get("home");
  if (rawHome && !homeQueryAllowed(rawHome, req)) {
    return json(res, 403, { error: "home_not_allowed" });
  }
  const home = getHome(rawHome, cliHome);

  if (url.pathname === "/api/health") {
    return json(res, 200, {
      ok: true,
      mode: "single-process",
      pid: process.pid,
      workerAlive: schedulerHealth.workerAlive === true,
      lastScanAt: schedulerHealth.lastScanAt,
      lastScanMs: schedulerHealth.lastScanMs,
      lastSyncAt: schedulerHealth.lastSyncAt,
      dataVersion: store.isAvailable() ? store.dataVersion() : 0,
      usageCache: store.usageCacheStats(),
      sseClients: sseClients.size,
    });
  }

  if (url.pathname === "/api/events" && (req.method === "GET" || req.method === "HEAD")) {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    });
    if (typeof res.flushHeaders === "function") res.flushHeaders();
    const helloRev = computeRevision();
    if (sseClients.size === 0) lastSseRevision = helloRev;
    res.write(`event: hello\ndata: ${JSON.stringify({ revision: helloRev, at: Date.now() })}\n\n`);
    sseClients.add(res);
    ensureSseTimers();
    req.on("close", () => {
      sseClients.delete(res);
    });
    return;
  }

  // 唯一的自动出站请求:GitHub Releases 只读版本探测(缓存 6 小时,可经
  // settings.updates.check 关闭)。见 docs/privacy.md。
  // 一键更新:以脱离进程方式执行(预检 → 停服务 → 拉取 → 构建 → 重启),
  // 端点立即返回;进度经 /api/update/status 轮询。仅本机回环可用。
  if (url.pathname === "/api/update/apply" && req.method === "POST") {
    const body = await readBody(req);
    if (!body || body.confirm !== true) {
      return json(res, 400, { error: "confirm_required" });
    }
    const result = selfUpdate.spawnApply(undefined, {
      port: (req.socket && req.socket.localPort) || 3847,
      host: bindHost,
    });
    return json(res, result.started ? 200 : 409, result);
  }

  if (url.pathname === "/api/update/status") {
    return json(res, 200, { status: selfUpdate.readStatus(), version: selfUpdate.currentVersion() });
  }

  if (url.pathname === "/api/version-check") {
    const status = await updateCheck.getUpdateStatus({ force: url.searchParams.get("force") === "1" });
    return json(res, 200, { ...status, mode: selfUpdate.detectMode().mode });
  }

  if (url.pathname === "/api/locale") {
    const al = req.headers["accept-language"] || "";
    return json(res, 200, {
      detected: detectLocale(al.split(",")[0] || ""),
      messages,
    });
  }

  if (url.pathname === "/api/paths") {
    const candidates = defaultCandidates().map((p) => ({
      path: p,
      valid: isKimiHome(p),
    }));
    return json(res, 200, {
      current: home,
      valid: isKimiHome(home),
      candidates,
      tools: listTools(),
      env: {
        KIMI_CODE_HOME: process.env.KIMI_CODE_HOME || null,
        KIMI_MODEL_NAME: process.env.KIMI_MODEL_NAME || null,
      },
    });
  }

  if (url.pathname === "/api/summary") {
    const rangeParam = url.searchParams.get("range");
    // Validate before collecting: an unknown range used to fall through to
    // rangeStart()'s `days = 0` default and silently answer today's numbers,
    // which reads as a real result for a typo'd or stale client request.
    if (rangeParam && !SUMMARY_RANGES.has(rangeParam)) {
      return json(res, 400, { error: "invalid_range", range: rangeParam });
    }
    const range = rangeParam || "30d";
    const force = url.searchParams.get("refresh") === "1";
    const collected = force ? await collectSingleFlight() : collect();
    if (!collected.tools.length) {
      return json(res, 200, {
        valid: false,
        home,
        tools: [],
        message: "No AI tool data directories found",
      });
    }
    const toolParam = url.searchParams.get("tool") || "all";

    // Device dimension: local records carry device:"local" from the scan;
    // peers come from the sync cache so requests never block on the network.
    const localRecords = collected.records;
    const settingsNow = loadSettings();
    const syncOn = syncEnabled(settingsNow);
    const peerRecords = syncOn ? peerRecordsCached() : [];
    const deviceParam = url.searchParams.get("device") || "all";
    const hiddenToolsNow = settingsNow.dashboard?.hiddenTools || [];
    const toolResolved = resolveRequestToolParam(toolParam, {
      knownTools: TOOL_IDS(),
      hiddenTools: hiddenToolsNow,
      deviceParam,
    });
    const tool = toolResolved.empty ? EMPTY_TOOL_SENTINEL : toolResolved.tool;
    const peerDevices = [...new Set(peerRecords.map((r) => r.device))];
    let aggRecords =
      deviceParam === "local" ? localRecords
      : deviceParam !== "all" && peerDevices.includes(deviceParam)
        ? peerRecords.filter((r) => r.device === deviceParam)
        : [...localRecords, ...peerRecords];
    // Respect per-device hides only when the client asked for tool=all (explicit tool= overrides).
    const respectHidden = parseListParam(toolParam) == null && hiddenToolsNow.length > 0;
    if (respectHidden) {
      aggRecords = filterHiddenUsageRecords(aggRecords, hiddenToolsNow);
    }

    // Day-buckets per device: local aggregates come from the SQLite row
    // store's bucketView when available (full history incl. legacy import);
    // otherwise from the scan snapshot. Peer summaries are folded on the fly
    // (a few hundred cells, µs).
    const storeEnabled = !BUCKETS_DISABLED && store.isAvailable();
    const storeView = storeEnabled ? store.bucketView() : null;
    let localBuckets = storeView
      ? [storeView]
      : BUCKETS_DISABLED
        ? []
        : [...(collected.bucketsByTool?.values() || [])].flat();
    const peerBucketsByDevice = !BUCKETS_DISABLED ? peerBucketsFromRecords(peerRecords) : new Map();
    if (respectHidden) {
      localBuckets = localBuckets.map((b) => stripHiddenToolsFromBucket(b, hiddenToolsNow, "local"));
      for (const [dev, bucket] of [...peerBucketsByDevice.entries()]) {
        peerBucketsByDevice.set(dev, stripHiddenToolsFromBucket(bucket, hiddenToolsNow, dev));
      }
    }
    const selectedBuckets =
      deviceParam === "local" ? localBuckets
      : peerBucketsByDevice.has(deviceParam) ? [peerBucketsByDevice.get(deviceParam)]
      : [...localBuckets, ...peerBucketsByDevice.values()];

    const hideKey = (hiddenToolsNow || []).toSorted().join(",");
    // `peerRecords.length` alone is not enough: a manual sync (or an external
    // writer rewriting usage-summary/*.json) changes peer numbers without
    // changing the peer count, which left this cache serving the previous
    // aggregate while the ETag — built from peerCacheSig() — already
    // advertised new content.
    const deviceKey = `${deviceParam === "all" && !peerRecords.length ? "local" : `dev:${deviceParam}:${peerRecords.length}:${peerCacheSig()}`}|hide:${hideKey}`;
    const cached = ensureAggregates(collected, deviceKey, aggRecords, tool, selectedBuckets, settingsNow);
    const perRange = cached.perRange;
    const rangeAgg =
      perRange[range] ||
      aggregate(aggRecords, range, Date.now(), tool, {
        settings: { fxRate: settingsNow.fxRate, customPrices: settingsNow.customPrices },
      });
    const heatmap = cached.heatmap;
    const allForTool = perRange.all;
    const rangeTotals = {
      today: perRange.today.totals,
      "7d": perRange["7d"].totals,
      "30d": perRange["30d"].totals,
      all: perRange.all.totals,
    };

    // All-time model roster so UI can explain range filtering
    const allModels = (allForTool.models || []).map((m) => ({
      model: m.model,
      modelDisplay: m.modelDisplay,
      modelResolved: m.modelResolved,
      tool: m.tool,
      tools: m.tools || (m.tool ? [m.tool] : []),
      requests: m.requests,
      totalTokens: m.totalTokens,
      cost: toDisplay(m.costCny, settingsNow),
      credits: m.credits,
      costEstimated: m.costEstimated,
      cacheHitRate: m.cacheHitRate,
    }));

    const toolList = listTools();
    // Aggregates intentionally retain CNY internally so one exchange-rate
    // conversion is applied here, at the API/display boundary.  This keeps
    // the price table, model statistics, charts and recent rows in the same
    // selected currency without mutating cached accounting values.
    const displayAggregate = displayCosts(rangeAgg, settingsNow);
    const displayHeatmap = {
      ...heatmap,
      cells: (heatmap.cells || []).map((cell) => displayCost(cell, settingsNow)),
    };
    const displayHeatmaps = Object.fromEntries(Object.entries(cached.heatmaps).map(([key, value]) => [key, {
      ...value,
      cells: (value.cells || []).map((cell) => displayCost(cell, settingsNow)),
    }]));
    const displayTrend = (key) => {
      const trend = displayCosts(perRange[key], settingsNow);
      return { daily: trend.daily, dailyByModel: trend.dailyByModel };
    };
    const byToolRange = (cached.toolEvents
      ? byToolFromBuckets(selectedBuckets, range, toolMeta, Date.now(), {
          fxRate: settingsNow.fxRate,
          customPrices: settingsNow.customPrices,
        })
      : aggregateByTool(aggRecords, range, toolMeta)
    )
      // byTool rows use `id` (aggregateByTool / byToolFromBuckets), not `tool`.
      .filter((row) => matchesToolFilter(tool, row.tool || row.id))
      .map((row) => displayCost(row, settingsNow));
    const displayRangeTotals = Object.fromEntries(
      Object.entries(rangeTotals).map(([key, totals]) => [key, displayCost(totals, settingsNow)])
    );
    const peerToolSource = deviceParam === "all" ? peerRecords : aggRecords;
    const peerTools = deviceParam === "local"
      ? []
      : [...new Set(
          (peerToolSource || [])
            .filter((r) => r?.tool && !(respectHidden && isToolHidden(hiddenToolsNow, r.device || "local", r.tool)))
            .map((r) => r.tool)
        )];

    return json(res, 200, {
      valid: true,
      home,
      scannedAt: collected.scannedAt,
      fromCache: collected.fromCache,
      meta: Object.fromEntries(collected.tools.map((t) => [t.id, t.meta])),
      range,
      tool,
      tools: toolList,
      peerTools,
      byTool: byToolRange,
      stats: displayAggregate,
      toolEvents: cached.toolEvents
        ? toolEventsFromBuckets(cached.toolEvents, range, Date.now(), tool)
        : aggregateToolEvents(collected.events, range, Date.now(), tool),
      device: deviceParam,
      devices: [
        {
          id: "local",
          label: (settingsNow.sync && settingsNow.sync.deviceName) || os.hostname() || "本机",
          available: true,
        },
        ...peerDevices.map((d) => ({ id: d, label: d, available: true, peer: true })),
      ],
      sync: {
        enabled: syncOn,
        peers: peerDevices.length,
        device: (settingsNow.sync && settingsNow.sync.deviceName) || os.hostname() || null,
      },
      heatmap: displayHeatmap,
      heatmaps: displayHeatmaps,
      dailyTrends: { "7d": displayTrend("7d"), "30d": displayTrend("30d") },
      allModels,
      allModelCount: allModels.length,
      rangeModels: Object.fromEntries(
        Object.entries(cached.perRange).map(([key, agg]) => [key, displayCosts(agg, settingsNow).models])
      ),
      rangeTotals: displayRangeTotals,
      storeEnabled,
      storeWorkspaces: storeEnabled ? store.workspaceOptions() : [],
    });
  }

  // ---------------------------------------------------------------------------
  // Usage insights (FR-10/11/12) — SQLite row store backed queries.
  // ---------------------------------------------------------------------------

  /** Calendar start day for usage-query ranges (day-granular). `24h` uses the day of sinceMs. */
  function usageStartDay(range, nowMs) {
    if (range === "all") return null;
    if (range === "24h") return dayKey(nowMs - 24 * 3600_000);
    if (range === "today") return dayKey(nowMs);
    const days = { "7d": 7, "14d": 14, "30d": 30, "90d": 90 }[range];
    return days ? dayKey(nowMs - (days - 1) * 24 * 3600_000) : null;
  }

  /** Equal-length window immediately before the current one (环比). */
  function previousWindow({ startDay, endDay, sinceMs, untilMs, nowMs }) {
    if (sinceMs != null) {
      const span = (untilMs != null ? untilMs : nowMs) - sinceMs;
      return span > 0 ? { sinceMs: sinceMs - span, untilMs: sinceMs } : null;
    }
    if (!startDay) return null;
    const dayIndex = (d) => {
      const [y, m, dd] = d.split("-").map(Number);
      return Math.round(Date.UTC(y, m - 1, dd) / 86400_000);
    };
    const shiftDay = (d, delta) => {
      const [y, m, dd] = d.split("-").map(Number);
      const dt = new Date(y, m - 1, dd);
      dt.setDate(dt.getDate() + delta);
      return dayKey(dt.getTime());
    };
    const days = dayIndex(endDay || dayKey(nowMs)) - dayIndex(startDay) + 1;
    return days > 0 ? { startDay: shiftDay(startDay, -days), endDay: shiftDay(startDay, -1) } : null;
  }

  /** Attach display-currency `cost` next to each internal `costCny`, plus the
   *  display-currency cache-savings figure the usage homepage renders. */
  function displayUsageCosts(result, settings) {
    const conv = (row) => ({
      ...row,
      cost: toDisplay(row.costCny, settings),
      cacheSaved: toDisplay(row.cacheSavedCny, settings),
    });
    return {
      ...result,
      totals: conv(result.totals),
      perRange: result.perRange
        ? Object.fromEntries(Object.entries(result.perRange).map(([k, v]) => [k, conv(v)]))
        : undefined,
      previous: result.previous ? { ...result.previous, totals: conv(result.previous.totals) } : undefined,
      daily: (result.daily || []).map(conv),
      hourly: (result.hourly || []).map(conv),
      tools: (result.tools || []).map(conv),
      models: (result.models || []).map(conv),
      dailyByTool: result.dailyByTool
        ? {
            ...result.dailyByTool,
            totals: (result.dailyByTool.totals || []).map((row) => ({ ...row, cost: toDisplay(row.costCny, settings) })),
            series: (result.dailyByTool.series || []).map((s) => ({
              ...s,
              valuesCost: (s.valuesCost || []).map((v) => toDisplay(v, settings)),
            })),
          }
        : result.dailyByTool,
      dailyByModel: result.dailyByModel
        ? {
            ...result.dailyByModel,
            totals: (result.dailyByModel.totals || []).map((row) => ({ ...row, cost: toDisplay(row.costCny, settings) })),
            series: (result.dailyByModel.series || []).map((s) => ({
              ...s,
              valuesCost: (s.valuesCost || []).map((v) => toDisplay(v || 0, settings)),
            })),
          }
        : result.dailyByModel,
      hourlyByTool: result.hourlyByTool
        ? {
            ...result.hourlyByTool,
            series: (result.hourlyByTool.series || []).map((s) => ({
              ...s,
              valuesCost: (s.valuesCost || []).map((v) => toDisplay(v, settings)),
            })),
          }
        : result.hourlyByTool,
      hourlyByModel: result.hourlyByModel
        ? {
            ...result.hourlyByModel,
            series: (result.hourlyByModel.series || []).map((s) => ({
              ...s,
              valuesCost: (s.valuesCost || []).map((v) => toDisplay(v || 0, settings)),
            })),
          }
        : result.hourlyByModel,
      workspaces: (result.workspaces || []).map((w) => ({ ...w })),
    };
  }

  if (url.pathname === "/api/usage/meta") {
    if (url.searchParams.get("refresh") === "1") {
      if (activeScheduler && typeof activeScheduler.triggerScan === "function") {
        await activeScheduler.triggerScan(true);
      } else {
        await collectSingleFlight();
        schedulerHealth.lastScanAt = Date.now();
      }
    }
    const settingsNow = loadSettings();
    const syncOn = syncEnabled(settingsNow);
    const peers = syncOn ? loadCachedPeers() : [];
    const peerDevices = [...new Set(peers.map((p) => p.device).filter(Boolean))];
    const { inferToolsFromSummary } = require("./sync");
    const peerTools = [...new Set(peers.flatMap((p) => inferToolsFromSummary(p) || []))];
    const storeOn = process.env.DORAMONITOR_DISABLE_STORE !== "1" && store.open();
    let allModelCount = 0;
    if (storeOn) {
      try {
        const q = store.usageQuery({
          startDay: null,
          tool: "all",
          workspace: "all",
          model: "all",
          fxRate: settingsNow.fxRate,
          customPrices: settingsNow.customPrices,
        });
        allModelCount = (q && q.models && q.models.length) || 0;
      } catch {
        allModelCount = 0;
      }
    }
    let lastSync = null;
    try {
      lastSync = readSyncState()?.lastAttemptAt || schedulerHealth.lastSyncAt || null;
    } catch {
      lastSync = schedulerHealth.lastSyncAt || null;
    }
    return jsonWithEtag(req, res, url, {
      storeEnabled: storeOn && !BUCKETS_DISABLED,
      scannedAt: schedulerHealth.lastScanAt,
      revision: computeRevision(),
      tools: listTools(),
      devices: [
        { id: "local", label: (settingsNow.sync && settingsNow.sync.deviceName) || os.hostname() || "本机", available: true },
        ...peerDevices.map((d) => ({ id: d, label: d, available: true, peer: true })),
      ],
      peerTools,
      sync: {
        enabled: syncOn,
        configured: syncConfigured(settingsNow),
        device: (settingsNow.sync && settingsNow.sync.deviceName) || os.hostname() || null,
        peers: peerDevices.length,
        lastSync,
      },
      allModelCount,
    });
  }

  if (url.pathname === "/api/usage/query") {
    // open() lazily here — usage endpoints can be hit before the first
    // collect (isAvailable alone is false until collect ran once).
    if (!store.open()) return json(res, 503, { error: "store_unavailable" });
    const settings = loadSettings();
    const nowMs = Date.now();
    const toolParam = url.searchParams.get("tool") || "all";
    const workspace = url.searchParams.get("workspace") || "all";
    const model = url.searchParams.get("model") || "all";
    const resolved = url.searchParams.get("resolved") || "all";
    const day = url.searchParams.get("day"); // FR-11: single-day drill-down
    const start = url.searchParams.get("start"); // custom range (YYYY-MM-DD)
    const end = url.searchParams.get("end");
    const rawFrom = url.searchParams.get("from"); // custom range (epoch ms)
    const rawTo = url.searchParams.get("to");
    const fromMsParam = rawFrom !== null && rawFrom !== "" && Number.isFinite(Number(rawFrom)) && Number(rawFrom) >= 0 ? Number(rawFrom) : null;
    const toMsParam = rawTo !== null && rawTo !== "" && Number.isFinite(Number(rawTo)) && Number(rawTo) > 0 ? Number(rawTo) : null;
    let startDay = null;
    let endDay = null;
    let singleDay = null;
    let sinceMs = null;
    let untilMs = null;
    if (day && /^\d{4}-\d{2}-\d{2}$/.test(day)) {
      singleDay = day;
      startDay = day;
      endDay = day;
      if (fromMsParam != null || toMsParam != null) {
        const [y, m, d] = day.split("-").map(Number);
        const dayStart = new Date(y, m - 1, d, 0, 0, 0, 0).getTime();
        const dayEnd = dayStart + 86400_000;
        sinceMs = fromMsParam != null ? Math.max(fromMsParam, dayStart) : dayStart;
        untilMs = toMsParam != null ? Math.min(toMsParam, dayEnd) : dayEnd;
      }
    } else if (fromMsParam != null || toMsParam != null) {
      sinceMs = fromMsParam > 0 ? fromMsParam : null;
      untilMs = toMsParam;
      startDay = sinceMs ? dayKey(sinceMs) : null;
      endDay = untilMs ? dayKey(Math.max(0, untilMs - 1)) : dayKey(nowMs);
    } else if (start && /^\d{4}-\d{2}-\d{2}$/.test(start)) {
      startDay = start;
      endDay = end && /^\d{4}-\d{2}-\d{2}$/.test(end) ? end : dayKey(nowMs);
    } else {
      const range = url.searchParams.get("range") || "30d";
      if (range === "24h") {
        sinceMs = nowMs - 24 * 3600_000;
        startDay = dayKey(sinceMs);
        endDay = dayKey(nowMs);
      } else if (range === "today") {
        // Local calendar day as an hourly window: midnight → now (same shape as 24h).
        const start = new Date(nowMs);
        start.setHours(0, 0, 0, 0);
        sinceMs = start.getTime();
        startDay = dayKey(nowMs);
        endDay = startDay;
      } else {
        startDay = usageStartDay(range, nowMs);
      }
    }
    const deviceParam = url.searchParams.get("device") || "local";
    const hiddenToolsNow = settings.dashboard?.hiddenTools || [];
    const toolResolved = resolveRequestToolParam(toolParam, {
      knownTools: TOOL_IDS(),
      hiddenTools: hiddenToolsNow,
      deviceParam,
    });
    const tool = toolResolved.empty ? EMPTY_TOOL_SENTINEL : toolResolved.tool;
    const respectHidden = parseListParam(toolParam) == null && hiddenToolsNow.length > 0;
    const peerHiddenTools = respectHidden ? hiddenToolsNow : [];
    // Multi-device tool=all: local store still applies local:* hides; peer merge filters per device.
    const localTool =
      respectHidden && toolResolved.applyDeviceHidden
        ? resolveLocalToolParam(hiddenToolsNow, TOOL_IDS())
        : tool;
    const deviceScope = resolveDeviceScope(deviceParam);
    const wsList = parseListParam(workspace);
    const peerOnlyWs = Boolean(wsList && wsList.length && wsList.every((w) => String(w).startsWith("peer:")));
    const localWsParam = peerOnlyWs
      ? "all"
      : wsList
        ? (wsList.filter((w) => !String(w).startsWith("peer:")).join(",") || "all")
        : workspace;
    const emptyUsage = () => ({
      range: { startDay, endDay, singleDay },
      tool,
      workspace,
      model,
      totals: {
        requests: 0, inputOther: 0, output: 0, inputCacheRead: 0, inputCacheCreation: 0,
        costCny: 0, credits: 0, totalTokens: 0, cacheHitRate: 0, cacheSavedCny: 0,
      },
      daily: [],
      hourly: [],
      dailyByTool: { dates: [], totals: [], series: [] },
      dailyByModel: { dates: [], totals: [], series: [] },
      tools: [],
      sessions: { total: 0, byTool: {} },
      models: [],
      workspaces: [],
    });
    if (toolResolved.empty || (localTool === EMPTY_TOOL_SENTINEL && deviceScope.peerDevice == null)) {
      return jsonWithEtag(req, res, url, displayUsageCosts(emptyUsage(), settings));
    }
    const includeLocal = deviceScope.includeLocal && !peerOnlyWs && localTool !== EMPTY_TOOL_SENTINEL;
    const result = includeLocal
      ? store.usageQuery({
          startDay,
          endDay,
          tool: localTool,
          workspace: localWsParam,
          model,
          resolved,
          singleDay,
          sinceMs,
          untilMs,
          perRange: url.searchParams.get("perRange") === "1",
          fxRate: settings.fxRate,
          customPrices: settings.customPrices,
        })
      : emptyUsage();
    if (!result) return json(res, 503, { error: "store_unavailable" });
    if (peerOnlyWs && syncEnabled(settings)) {
      const peerDeviceArg = deviceScope.peerDevice == null ? "all" : deviceScope.peerDevice;
      mergePeerRequestDetail(result, peerRequestRecordsCached(), {
        device: peerDeviceArg,
        startDay,
        endDay,
        sinceMs,
        toMs: untilMs || null,
        tool,
        model,
        resolved,
        workspace,
        fromMs: sinceMs || 0,
        hiddenTools: peerHiddenTools,
      });
    } else if (deviceScope.peerDevice != null && syncEnabled(settings)) {
      const peerDeviceArg = deviceScope.peerDevice;
      const merged = mergePeerUsage(result, peerRecordsCached(), {
        device: peerDeviceArg,
        startDay,
        endDay,
        sinceMs,
        untilMs,
        tool,
        workspace: localWsParam,
        model,
        resolved,
        fxRate: settings.fxRate,
        customPrices: settings.customPrices,
        hiddenTools: peerHiddenTools,
      });
      const peerWsDevice =
        typeof peerDeviceArg === "string" ? peerDeviceArg : Array.isArray(peerDeviceArg) ? peerDeviceArg[0] || "all" : "all";
      const wsDevices =
        model === "all" && localWsParam === "all" && resolved === "all"
          ? mergePeerWorkspaces(result, peerWorkspaceSummaries(peerWsDevice, { startDay, endDay, tool, hiddenTools: peerHiddenTools }))
          : null;
      if (merged || wsDevices) {
        result.peerMerged = {
          devices: merged ? merged.devices : wsDevices,
          totals: merged ? merged.totals : null,
          workspacesIncluded: Boolean(wsDevices),
        };
      }
    }
    // 用量首页的提供方序列:补展示名与官方色(对端合并可能引入新工具 id)。
    for (const row of result.tools || []) {
      const meta = toolMeta(row.tool);
      row.label = meta.label;
      row.color = meta.color;
    }
    const knownSeries = new Set((result.tools || []).map((t) => t.tool));
    for (const s of (result.dailyByTool && result.dailyByTool.series) || []) {
      if (!knownSeries.has(s.key)) {
        knownSeries.add(s.key);
        const meta = toolMeta(s.key);
        result.tools.push({ tool: s.key, label: meta.label, color: meta.color, requests: 0, inputOther: 0, output: 0, inputCacheRead: 0, inputCacheCreation: 0, costCny: 0, credits: 0, totalTokens: 0, cacheHitRate: 0 });
      }
      const meta = toolMeta(s.key);
      s.label = meta.label;
      s.color = meta.color;
    }
    // 环比:等长的上一周期总量,与当前总量同口径(本机 + 已同步的对端日汇总)。
    if (url.searchParams.get("prev") === "1" && includeLocal && !peerOnlyWs) {
      const prev = previousWindow({ startDay, endDay, sinceMs, untilMs, nowMs });
      const localPrev = prev
        ? store.usageTotals({
            ...prev,
            tool: localTool,
            workspace: localWsParam,
            model,
            resolved,
            fxRate: settings.fxRate,
            customPrices: settings.customPrices,
          })
        : null;
      if (prev && localPrev) {
        let totals = localPrev;
        if (deviceScope.peerDevice != null && syncEnabled(settings)) {
          const peerPrev = mergePeerUsage(emptyUsage(), peerRecordsCached(), {
            device: deviceScope.peerDevice,
            ...prev,
            tool,
            workspace: localWsParam,
            model,
            resolved,
            fxRate: settings.fxRate,
            customPrices: settings.customPrices,
            hiddenTools: peerHiddenTools,
          });
          if (peerPrev?.totals) {
            totals = { ...localPrev };
            for (const [k, v] of Object.entries(peerPrev.totals)) {
              if (typeof v === "number") totals[k] = (totals[k] || 0) + v;
            }
            const denom = totals.inputOther + totals.inputCacheRead + totals.inputCacheCreation;
            totals.cacheHitRate = denom > 0 ? totals.inputCacheRead / denom : 0;
          }
        }
        result.previous = { ...prev, totals };
      }
    }
    return jsonWithEtag(req, res, url, displayUsageCosts(result, settings));
  }

  if (url.pathname === "/api/usage/records") {
    const num = (key, dflt) => {
      const n = Number(url.searchParams.get(key));
      return Number.isFinite(n) ? n : dflt;
    };
    const settings = loadSettings();
    const toolParam = url.searchParams.get("tool") || "all";
    const deviceParam = url.searchParams.get("device") || "local";
    const hiddenToolsNow = settings.dashboard?.hiddenTools || [];
    const toolResolved = resolveRequestToolParam(toolParam, {
      knownTools: TOOL_IDS(),
      hiddenTools: hiddenToolsNow,
      deviceParam,
    });
    const tool = toolResolved.empty ? EMPTY_TOOL_SENTINEL : toolResolved.tool;
    const respectHidden = parseListParam(toolParam) == null && hiddenToolsNow.length > 0;
    const localTool =
      respectHidden && toolResolved.applyDeviceHidden
        ? resolveLocalToolParam(hiddenToolsNow, TOOL_IDS())
        : tool;
    const workspace = url.searchParams.get("workspace") || "all";
    const model = url.searchParams.get("model") || "all";
    const resolved = url.searchParams.get("resolved") || "all";
    const fromMs = num("from", 0);
    const toMs = num("to", 0) || null;
    const limit = num("limit", 50);
    const offset = num("offset", 0);
    const deviceScope = resolveDeviceScope(deviceParam);
    const wsList = parseListParam(workspace);
    const peerOnlyWs = Boolean(wsList && wsList.length && wsList.every((w) => String(w).startsWith("peer:")));
    const localWsParam = peerOnlyWs
      ? "all"
      : wsList
        ? (wsList.filter((w) => !String(w).startsWith("peer:")).join(",") || "all")
        : workspace;
    const includeLocal = deviceScope.includeLocal && !peerOnlyWs && localTool !== EMPTY_TOOL_SENTINEL;

    if (toolResolved.empty) {
      return json(res, 200, { rows: [], total: 0, limit, offset });
    }

    // Whether this request interleaves two sorted sources decides the local
    // fetch window: a merged page must start at rank 0 and span the whole
    // [0, offset + limit) window, because the peer rows are interleaved into
    // it by time. A local-only page can push the offset straight into SQL.
    const syncOn = syncEnabled(settings);
    const peerRows = syncOn && deviceScope.peerDevice != null ? peerRequestRecordsCached() : [];
    const mergingPeers = includeLocal && peerRows.length > 0 && !peerOnlyWs;

    let localPage = null;
    if (includeLocal) {
      if (!store.open()) return json(res, 503, { error: "store_unavailable" });
      localPage = store.recordsPage({
        fromMs,
        toMs,
        tool: localTool,
        workspace: localWsParam,
        model,
        resolved,
        limit,
        offset: mergingPeers ? 0 : offset,
        ...(mergingPeers ? { scanLimit: offset + limit } : {}),
        fxRate: settings.fxRate,
        customPrices: settings.customPrices,
      });
      if (!localPage) return json(res, 503, { error: "store_unavailable" });
    }

    const page = mergeRecordsPage({
      localPage,
      localStart: mergingPeers ? 0 : offset,
      peerRecords: peerRows,
      device: deviceScope.peerDevice == null && !includeLocal ? "local" : deviceParam,
      fromMs,
      toMs,
      tool,
      model,
      resolved,
      workspace: peerOnlyWs || (wsList && wsList.some((w) => String(w).startsWith("peer:"))) ? workspace : "all",
      hiddenTools: respectHidden ? hiddenToolsNow : [],
      limit,
      offset,
    });
    if (peerOnlyWs && !(page.rows || []).length) {
      page.peerWorkspaceNoRequestDetail = true;
      page.peerWindowDays = 7;
    }
    const rows = (page.rows || []).map((r) => ({
      ...r,
      cost: toDisplay(r.costCny || 0, settings),
    }));
    return json(res, 200, { ...page, rows });
  }

  // FP-06: per-workspace daily totals from cached peer summaries (hashed keys).
  if (url.pathname === "/api/usage/peer-workspaces") {
    const deviceParam = url.searchParams.get("device") || "all";
    if (deviceParam === "local") return json(res, 200, { rows: [] });
    const settings = loadSettings();
    const toolParam = url.searchParams.get("tool") || "all";
    const hiddenToolsNow = settings.dashboard?.hiddenTools || [];
    const toolResolved = resolveRequestToolParam(toolParam, {
      knownTools: TOOL_IDS(),
      hiddenTools: hiddenToolsNow,
      deviceParam,
    });
    if (toolResolved.empty) return json(res, 200, { rows: [] });
    const tool = toolResolved.tool;
    const respectHidden = parseListParam(toolParam) == null && hiddenToolsNow.length > 0;
    const range = url.searchParams.get("range") || "all";
    const rawFrom = url.searchParams.get("from");
    const rawTo = url.searchParams.get("to");
    const fromMsParam = rawFrom !== null && rawFrom !== "" && Number.isFinite(Number(rawFrom)) && Number(rawFrom) > 0 ? Number(rawFrom) : null;
    const toMsParam = rawTo !== null && rawTo !== "" && Number.isFinite(Number(rawTo)) && Number(rawTo) > 0 ? Number(rawTo) : null;
    const startDay = fromMsParam != null ? dayKey(fromMsParam) : usageStartDay(range, Date.now());
    const endDay = toMsParam != null ? dayKey(Math.max(0, toMsParam - 1)) : null;
    const rows = peerWorkspaceSummaries(deviceParam, {
      startDay,
      endDay,
      tool,
      hiddenTools: respectHidden ? hiddenToolsNow : [],
    }).map((r) => ({
      ...r,
      cost: toDisplay(r.costCny || 0, settings),
    }));
    return json(res, 200, { rows });
  }

  if (url.pathname === "/api/workspace-aliases" && req.method === "GET") {
    return json(res, 200, { aliases: loadSettings().workspaceAliases || {} });
  }

  if (url.pathname === "/api/workspace-aliases" && req.method === "POST") {
    try {
      const body = await readBody(req);
      const key = String(body.workspaceKey || "").trim();
      if (!key || key.startsWith("__")) {
        return json(res, 400, { error: "invalid_workspace_key" });
      }
      const settings = loadSettings();
      const aliases = { ...(settings.workspaceAliases || {}) };
      const alias = String(body.alias || "").trim().slice(0, 120);
      if (alias) aliases[key] = alias;
      else delete aliases[key];
      const saved = saveSettings({ ...settings, workspaceAliases: aliases });
      return json(res, 200, { aliases: saved.workspaceAliases || {} });
    } catch (err) {
      // A malformed or oversized body is a client error; keep 413/400 exact
      // instead of folding everything into the endpoint's own 400 code.
      const status = bodyErrorStatus(err && err.code) || 400;
      return json(res, status, {
        error: status === 413 ? "body_too_large" : "invalid_alias",
        message: String((err && err.message) || err),
      });
    }
  }

  if (url.pathname === "/api/settings" && req.method === "GET") {
    return json(res, 200, settingsView(loadSettings()));
  }

  if (url.pathname === "/api/settings" && req.method === "POST") {
    try {
      const body = await readBody(req);
      const current = loadSettings();
      // Secrets: an omitted field keeps the stored value; an empty string clears it.
      const kimiApiKey = typeof body.kimiApiKey === "string" ? body.kimiApiKey : current.kimiApiKey;
      const quotaAccounts = Array.isArray(body.quotaAccounts)
        ? body.quotaAccounts.map((account, index) => {
            const prior = current.quotaAccounts[index];
            const apiKey = typeof account.apiKey === "string" ? account.apiKey : prior?.accountKey === account.accountKey ? prior.apiKey : "";
            return { ...account, apiKey };
          })
        : current.quotaAccounts;
      const merged = {
        ...current,
        ...body,
        kimiApiKey,
        quotaAccounts,
        quotaEstimation: { ...current.quotaEstimation, ...body.quotaEstimation },
        dashboard: { ...current.dashboard, ...body.dashboard },
        sync: body.sync
          ? {
              ...current.sync,
              ...body.sync,
              local: { ...current.sync?.local, ...body.sync.local },
              ssh: { ...current.sync?.ssh, ...body.sync.ssh },
              webdav: { ...current.sync?.webdav, ...body.sync.webdav },
              privacy: { ...current.sync?.privacy, ...body.sync.privacy },
            }
          : current.sync,
        ccSwitch: body.ccSwitch
          ? { ...current.ccSwitch, ...body.ccSwitch }
          : current.ccSwitch,
        sessionNode: body.sessionNode
          ? (() => {
              const { rotateToken: _rotate, revealToken: _reveal, ...patch } = body.sessionNode;
              return {
                ...current.sessionNode,
                ...patch,
                // Omitted / blank token keeps the stored secret; rotate mints a new one.
                token:
                  body.sessionNode.rotateToken === true
                    ? newToken()
                    : typeof body.sessionNode.token === "string" && body.sessionNode.token.trim()
                      ? body.sessionNode.token.trim()
                      : current.sessionNode?.token || "",
              };
            })()
          : current.sessionNode,
        sessionPeers: Array.isArray(body.sessionPeers)
          ? body.sessionPeers.map((peer) => {
              const prior = (current.sessionPeers || []).find(
                (p) => p && p.device === peer.device
              );
              const token =
                typeof peer.token === "string" && peer.token.trim()
                  ? peer.token.trim()
                  : prior?.token || "";
              return { ...peer, token };
            })
          : current.sessionPeers,
        scan: body.scan
          ? { ...current.scan, ...body.scan }
          : current.scan,
      };
      const saved = saveSettings(merged);
      // Costs are computed during scans — force a full rescan so every saved
      // setting takes effect through the same refresh path.
      invalidateCollect();
      settingsSeq += 1;
      await collectSingleFlight();
      emitLiveEvent("config-updated", { area: "settings" });
      const view = settingsView(saved);
      // One-shot local reveal after rotate / explicit reveal — never for remote callers.
      const wantReveal =
        body.sessionNode &&
        (body.sessionNode.rotateToken === true || body.sessionNode.revealToken === true);
      if (wantReveal && isLocalCaller(req) && saved.sessionNode?.token) {
        view.sessionNode = { ...view.sessionNode, token: saved.sessionNode.token };
      }
      return json(res, 200, view);
    } catch (err) {
      const status = bodyErrorStatus(err && err.code) || 400;
      return json(res, status, {
        error: status === 413 ? "body_too_large" : "invalid_settings",
        message: String((err && err.message) || err),
      });
    }
  }

  if (url.pathname === "/api/prices") {
    const settings = loadSettings();
    const prices = listPrices({ fxRate: settings.fxRate }).map((p) => ({
      ...p,
      // `p.*` is normalized to internal CNY; `display` is the
      // user-selected currency and is what the web price table renders.
      display: {
        currency: settings.currency,
        symbol: settings.currencySymbol,
        cacheHit: toDisplay(p.cacheHit, settings),
        cacheWrite: p.cacheWrite == null ? null : toDisplay(p.cacheWrite, settings),
        cacheWriteLong: p.cacheWriteLong == null ? null : toDisplay(p.cacheWriteLong, settings),
        input: toDisplay(p.input, settings),
        output: toDisplay(p.output, settings),
      },
    }));
    return json(res, 200, {
      prices,
      currency: settings.currency,
      currencySymbol: settings.currencySymbol,
      fxRate: settings.fxRate,
      customPrices: settings.customPrices,
    });
  }

  if (url.pathname === "/api/quota/accounts") {
    let tool;
    try {
      tool = resolveQuotaTool({ tool: url.searchParams.get("tool"), provider: url.searchParams.get("provider") });
    } catch (error) {
      return json(res, error.status, { error: error.code, message: error.message });
    }
    const accounts = listToolQuotaAccounts({ tool, cliHome }).map(({ accountKey, label }) => ({ accountKey, label }));
    return json(res, 200, { tool, accounts });
  }

  if (url.pathname === "/api/quota/capacity/calibration" && req.method === "POST") {
    try {
      const body = await readBody(req);
      const tool = resolveQuotaTool({ tool: body.tool, provider: body.provider });
      const result = await runToolCalibration({ tool, body, cliHome });
      return json(res, 200, result);
    } catch (error) {
      return json(res, bodyErrorStatus(error && error.code) || error.status || 500, {
        error: error.code || "calibration_failed",
        message: error.message,
        ...(error.details || {}),
      });
    }
  }

  if (url.pathname === "/api/quota/capacity/history") {
    let tool;
    try {
      tool = resolveQuotaTool({ tool: url.searchParams.get("tool"), provider: url.searchParams.get("provider") });
    } catch (error) {
      return json(res, error.status, { error: error.code, message: error.message });
    }
    const cache = url.searchParams.get("cacheHitRate");
    const minConfidenceScore = url.searchParams.get("minConfidenceScore");
    const page = getToolCapacityHistory({
      tool,
      accountKey: url.searchParams.get("accountKey"),
      scope: url.searchParams.get("scope"),
      deviceScope: url.searchParams.get("deviceScope") || url.searchParams.get("device") || "all",
      window: url.searchParams.get("window"),
      cacheHitRate: cache === null ? undefined : Number(cache),
      estimateKind: url.searchParams.get("estimateKind"),
      minConfidenceScore: minConfidenceScore === null ? undefined : Number(minConfidenceScore),
      limit: url.searchParams.get("limit"),
      offset: url.searchParams.get("offset"),
    });
    return json(res, 200, { ...page, tool });
  }

  if (url.pathname === "/api/quota/samples") {
    let tool;
    try {
      tool = resolveQuotaTool({ tool: url.searchParams.get("tool"), provider: url.searchParams.get("provider") });
    } catch (error) {
      return json(res, error.status, { error: error.code, message: error.message });
    }
    const range = url.searchParams.get("range");
    if (range !== null && range !== "24h" && range !== "7d") {
      return json(res, 400, { error: "invalid_range" });
    }
    const page = getToolSampleHistory({
      range,
      tool,
      accountKey: url.searchParams.get("accountKey"),
      window: url.searchParams.get("window"),
      changesOnly: url.searchParams.get("changesOnly") === "1",
      limit: url.searchParams.get("limit"),
      offset: url.searchParams.get("offset"),
    });
    return json(res, 200, { ...page, tool });
  }

  if (url.pathname === "/api/quota") {
    let tool;
    try {
      tool = resolveQuotaTool({ tool: url.searchParams.get("tool"), provider: url.searchParams.get("provider") });
    } catch (error) {
      return json(res, error.status, { error: error.code, message: error.message });
    }
    const result = await getToolQuota({
      tool,
      cliHome,
      force: url.searchParams.get("refresh") === "1",
      scope: url.searchParams.get("scope"),
      deviceScope: url.searchParams.get("deviceScope") || url.searchParams.get("device") || "all",
      accountKey: url.searchParams.get("accountKey"),
      skipCapacity: url.searchParams.get("lite") === "1",
    });
    return json(res, 200, result);
  }

  if (url.pathname === "/api/tools") {
    // 用量首页的设备/提供方筛选条:轻量元数据,避免为它拉重型 /api/summary。
    const settingsNow = loadSettings();
    const syncOn = syncEnabled(settingsNow);
    const peers = syncOn ? loadCachedPeers() : [];
    const peerDevices = [...new Set(peers.map((p) => p.device).filter(Boolean))];
    const localName = (settingsNow.sync && settingsNow.sync.deviceName) || os.hostname() || "本机";
    const { inferToolsFromSummary, quotasFromSummary } = require("./sync");
    return jsonWithEtag(req, res, url, {
      tools: listTools(),
      devices: [
        { id: "local", label: localName, available: true },
        ...peerDevices.map((d) => ({ id: d, label: d, available: true, peer: true })),
      ],
      peers: peers.map((p) => ({
        device: p.device,
        generatedAt: p.generatedAt || null,
        tools: inferToolsFromSummary(p),
        quotas: quotasFromSummary(p),
      })),
      hiddenTools: settingsNow.dashboard?.hiddenTools || [],
    });
  }

  if (url.pathname === "/api/sync" && req.method === "GET") {
    const settings = loadSettings();
    const sync = settings.sync || {};
    return json(res, 200, {
      enabled: syncEnabled(settings),
      configured: syncConfigured(settings),
      backend: sync.backend,
      device: sync.deviceName || os.hostname(),
      syncInterval: sync.syncInterval,
      state: readSyncState(),
      progress: syncProgress,
      cachedPeers: loadCachedPeers().map((peer) => ({ device: peer.device, generatedAt: peer.generatedAt || null })),
      wsIdentity: peerWsIdentityStats(),
    });
  }

  if (url.pathname === "/api/sync/cancel" && req.method === "POST") {
    syncCancelRequested = true;
    return json(res, 200, { ok: true, inFlight: Boolean(syncFlight) });
  }

  if (url.pathname === "/api/sync" && req.method === "POST") {
    const settings = loadSettings();
    if (!syncEnabled(settings)) {
      return json(res, 400, { ok: false, error: "sync_disabled" });
    }
    const report = (stage, step) => {
      syncProgress = { stage, step, total: 4, at: Date.now() };
      emitLiveEvent("sync-progress", syncProgress);
    };
    syncCancelRequested = false;
    report("collect", 1);
    try {
      const collected = await collectSingleFlight();
      if (syncCancelRequested) {
        syncProgress = null;
        return json(res, 200, { ok: false, cancelled: true, peers: [] });
      }
      const result = await syncSingleFlight(
        collected.records,
        settings,
        collected.byTool.get("codex")?.quota,
        { onProgress: report, shouldCancel: () => syncCancelRequested }
      );
      syncProgress = null;
      schedulerHealth.lastSyncAt = Date.now();
      emitLiveEvent("sync-updated", { at: schedulerHealth.lastSyncAt });
      emitLiveEvent("usage-updated", { kind: "sync", at: schedulerHealth.lastSyncAt });
      return json(res, 200, {
        ok: result.uploaded || result.downloaded,
        cancelled: Boolean(result.cancelled),
        uploaded: result.uploaded,
        uploadError: result.uploadError || null,
        downloaded: result.downloaded,
        fromCache: result.fromCache,
        peers: (result.peers || []).map((p) => p.device),
        error: result.error || null,
      });
    } catch (err) {
      syncProgress = null;
      return json(res, 500, { ok: false, error: String((err && err.message) || err) });
    }
  }

  // --- CC Switch bridge (multi-device usage → cc-switch.db) ---
  if (url.pathname === "/api/ccswitch" && req.method === "GET") {
    return json(res, 200, bridgeStatus());
  }

  if (url.pathname === "/api/ccswitch" && req.method === "POST") {
    const settings = loadSettings();
    if (!(settings.ccSwitch && settings.ccSwitch.enabled)) {
      return json(res, 400, { ok: false, error: "ccswitch_disabled" });
    }
    const result = runBridge({ force: false });
    if (result.ok) emitLiveEvent("config-updated", { area: "ccswitch" });
    return json(res, result.ok ? 200 : 409, result);
  }

  // --- MCP hub (local multi-app matrix; adapters ported from CC Switch) ---
  if (url.pathname === "/api/mcp" && req.method === "GET") {
    const gate = authorizeSessionAccess(req, loadSettings(), { write: false });
    if (!gate.ok) return json(res, gate.status, { error: gate.error });
    const device = url.searchParams.get("device") || "local";
    const mode = url.searchParams.get("mode") || (device === "local" ? "local" : "manifest");
    if (device && device !== "local") {
      if (mode === "live") {
        try {
          const out = await proxyPeerHubGet(loadSettings(), device, "/api/mcp");
          return json(res, 200, out);
        } catch (err) {
          const statusCode = err.status || (err.code === "peer_not_configured" ? 404 : 502);
          return json(res, statusCode, {
            error: err.code || "peer_error",
            message: String(err.message || err),
            body: err.body || undefined,
          });
        }
      }
      const settingsNow = loadSettings();
      const peer = loadCachedManifests(settingsNow).find((p) => p.device === device);
      if (!peer) return json(res, 404, { error: "peer_manifest_not_found" });
      return json(res, 200, manifestToMcpList(peer));
    }
    const sNow = loadSettings();
    return jsonWithEtag(req, res, url, {
      ...mcpHub.list(),
      device: "local",
      peer: false,
      mode: "local",
      readOnly: false,
      remoteWritable: sNow.sessionNode?.allowRemoteConfigWrite === true,
    });
  }

  const handleHubWrite = async (fn) => {
    const settingsNow = loadSettings();
    const gate = authorizeConfigWrite(req, settingsNow);
    if (!gate.ok) return json(res, gate.status, { error: gate.error });
    try {
      const body = await readBody(req).catch(() => ({}));
      const targetDevice = url.searchParams.get("device") || body?.device || "local";
      if (targetDevice && targetDevice !== "local") {
        if (!isLocalCaller(req)) return json(res, 403, { error: "session_write_local_only" });
        const out = await proxyPeerHubPost(settingsNow, targetDevice, url.pathname, body);
        return json(res, 200, out);
      }
      const out = await fn(body);
      if (url.pathname !== "/api/mcp/check") {
        settingsSeq += 1;
        emitLiveEvent("config-updated", {
          area: url.pathname.startsWith("/api/skills") ? "skills" : "mcp",
        });
      }
      return json(res, 200, out);
    } catch (err) {
      const status =
        err.status ||
        (err.code === "mcp_validation" ||
        err.code === "skill_validation" ||
        err.code === "ssot_missing" ||
        err.code === "id_required"
          ? 400
          : err.code === "mcp_not_found" ||
              err.code === "skill_not_found" ||
              err.code === "peer_not_configured"
            ? 404
            : 500);
      return json(res, status, {
        error: err.code || "error",
        message: String(err.message || err),
        body: err.body || undefined,
      });
    }
  };

  if (url.pathname === "/api/mcp/check" && req.method === "POST") {
    return handleHubWrite(async (body) => {
      const targetId = body?.id ? String(body.id).trim() : null;
      const hub = mcpHub.list();
      const allServers = [...(hub.servers || []), ...(hub.scopedServers || [])];
      const byTarget = [];
      const seen = new Set();
      for (const srv of allServers) {
        const key = srv.scopedId || srv.id;
        if (targetId && srv.id !== targetId && key !== targetId) continue;
        if (seen.has(key)) continue;
        seen.add(key);
        byTarget.push({ ...srv, id: key });
      }
      const results = await checkMcpServers(byTarget, {
        handshake: body?.handshake !== false,
      });
      return { results };
    });
  }

  if (url.pathname === "/api/mcp" && req.method === "POST") {
    return handleHubWrite((body) => {
      const srv = body.server || body;
      return mcpHub.upsert(srv, {
        apply: body.apply !== false,
        scope: body.scope || srv?.scope || "global",
        projectPath: body.projectPath || srv?.projectPath || null,
      });
    });
  }

  if (url.pathname === "/api/mcp/delete" && req.method === "POST") {
    return handleHubWrite((body) => {
      const id = String(body.id || "").trim();
      if (!id) {
        const err = new Error("id_required");
        err.code = "id_required";
        throw err;
      }
      return mcpHub.remove(id, {
        apply: body.apply !== false,
        scope: body.scope || "global",
        projectPath: body.projectPath || null,
      });
    });
  }

  if (url.pathname === "/api/mcp/import" && req.method === "POST") {
    return handleHubWrite((body) =>
      mcpHub.importFromApps({ apps: Array.isArray(body.apps) ? body.apps : null })
    );
  }

  if (url.pathname === "/api/mcp/apply" && req.method === "POST") {
    return handleHubWrite(() => mcpHub.applyAll());
  }

  if (url.pathname === "/api/mcp/manifest" && req.method === "GET") {
    const gate = authorizeSessionAccess(req, loadSettings(), { write: false });
    if (!gate.ok) return json(res, gate.status, { error: gate.error });
    return json(res, 200, mcpHub.sanitizeForSync());
  }

  // --- Skills hub (SSOT + multi-app enable; sync model from CC Switch) ---
  if (url.pathname === "/api/skills" && req.method === "GET") {
    const gate = authorizeSessionAccess(req, loadSettings(), { write: false });
    if (!gate.ok) return json(res, gate.status, { error: gate.error });
    const device = url.searchParams.get("device") || "local";
    const mode = url.searchParams.get("mode") || (device === "local" ? "local" : "manifest");
    if (device && device !== "local") {
      if (mode === "live") {
        try {
          const out = await proxyPeerHubGet(loadSettings(), device, "/api/skills");
          return json(res, 200, out);
        } catch (err) {
          const statusCode = err.status || (err.code === "peer_not_configured" ? 404 : 502);
          return json(res, statusCode, {
            error: err.code || "peer_error",
            message: String(err.message || err),
            body: err.body || undefined,
          });
        }
      }
      const settingsNow = loadSettings();
      const peer = loadCachedManifests(settingsNow).find((p) => p.device === device);
      if (!peer) return json(res, 404, { error: "peer_manifest_not_found" });
      return json(res, 200, manifestToSkillsList(peer));
    }
    const sNow = loadSettings();
    return jsonWithEtag(req, res, url, {
      ...skillsHub.list(),
      device: "local",
      peer: false,
      mode: "local",
      readOnly: false,
      remoteWritable: sNow.sessionNode?.allowRemoteConfigWrite === true,
    });
  }

  if (url.pathname === "/api/skills" && req.method === "POST") {
    return handleHubWrite((body) => {
      const skill = body.skill || body;
      return skillsHub.upsert(skill, {
        apply: body.apply !== false,
        createIfMissing: body.createIfMissing === true || skill.createIfMissing === true,
        scope: body.scope || skill?.scope || "global",
        projectPath: body.projectPath || skill?.projectPath || null,
      });
    });
  }

  if (url.pathname === "/api/skills/delete" && req.method === "POST") {
    return handleHubWrite((body) => {
      const id = String(body.id || "").trim();
      if (!id) {
        const err = new Error("id_required");
        err.code = "id_required";
        throw err;
      }
      return skillsHub.remove(id, {
        apply: body.apply !== false,
        deleteSsot: body.deleteSsot === true,
        scope: body.scope || "global",
        projectPath: body.projectPath || null,
        directory: body.directory || null,
      });
    });
  }

  if (url.pathname === "/api/skills/import" && req.method === "POST") {
    return handleHubWrite((body) => {
      if (body.sourceDir) {
        return skillsHub.importFromPath(body.sourceDir, {
          directory: body.directory || null,
          apps: body.apps || null,
          apply: body.apply === true,
        });
      }
      return skillsHub.importUnmanaged({
        directories: Array.isArray(body.directories) ? body.directories : null,
      });
    });
  }

  if (url.pathname === "/api/skills/install-project" && req.method === "POST") {
    return handleHubWrite((body) =>
      skillsHub.installToProject({
        directory: body.directory,
        projectPath: body.projectPath,
        appId: body.appId || "agents",
      })
    );
  }

  if (url.pathname === "/api/skills/sync-method" && req.method === "POST") {
    return handleHubWrite((body) => skillsHub.setSyncMethod(body.syncMethod || body.method));
  }

  if (url.pathname === "/api/skills/apply" && req.method === "POST") {
    return handleHubWrite(() => skillsHub.applyAll());
  }

  if (url.pathname === "/api/skills/manifest" && req.method === "GET") {
    const gate = authorizeSessionAccess(req, loadSettings(), { write: false });
    if (!gate.ok) return json(res, gate.status, { error: gate.error });
    return json(res, 200, skillsHub.sanitizeForSync());
  }

  if (url.pathname === "/api/hub-peers" && req.method === "GET") {
    const gate = authorizeSessionAccess(req, loadSettings(), { write: false });
    if (!gate.ok) return json(res, gate.status, { error: gate.error });
    return json(res, 200, {
      peers: listHubPeerDevices(loadSettings()),
      local: { device: "local", label: "local" },
    });
  }

  // --- Session management (unified sources + sessionNode gate) ---
  if (url.pathname === "/api/sessions/sources" && req.method === "GET") {
    const gate = authorizeSessionAccess(req, loadSettings(), { write: false });
    if (!gate.ok) return json(res, gate.status, { error: gate.error });
    return json(res, 200, { sources: listSessionSources() });
  }

  if (url.pathname === "/api/sessions" && req.method === "GET") {
    const gate = authorizeSessionAccess(req, loadSettings(), { write: false });
    if (!gate.ok) return json(res, gate.status, { error: gate.error });
    const status = url.searchParams.get("status") || "active";
    const workspace = url.searchParams.get("workspace") || null;
    const tool = url.searchParams.get("tool") || null;
    const device = url.searchParams.get("device") || "local";
    const refresh =
      url.searchParams.get("refresh") === "1" || url.searchParams.get("refresh") === "true";
    if (device && device !== "local") {
      try {
        const settings = loadSettings();
        const result = await proxyPeerSessions(settings, device, { status, workspace, tool, refresh });
        return json(res, 200, result);
      } catch (err) {
        const statusCode = err.status || (err.code === "peer_not_configured" ? 404 : 502);
        return json(res, statusCode, {
          error: err.code || "peer_error",
          message: String(err.message || err),
          body: err.body || undefined,
        });
      }
    }
    if (!BUCKETS_DISABLED) store.open();
    const result = listAllSessions({ status, workspace, tool, refresh });
    return jsonWithEtag(req, res, url, { ...result, device: "local", peer: false });
  }

  if (url.pathname === "/api/sessions/archive" && req.method === "POST") {
    const gate = authorizeSessionAccess(req, loadSettings(), { write: true });
    if (!gate.ok) return json(res, gate.status, { error: gate.error });
    try {
      const body = await readBody(req);
      const tool = body.tool || "kimi-code";
      const source = getSessionSource(tool);
      if (!source || !source.supportsWrite()) {
        return json(res, 400, { error: "write_unsupported", tool });
      }
      const out = source.archive({
        home: body.home || home,
        workspaceId: body.workspaceId,
        sessionId: body.sessionId,
      });
      invalidateCollect();
      invalidateSessionsCache();
      emitLiveEvent("sessions-updated", {});
      return json(res, 200, out);
    } catch (err) {
      return json(res, mapSessionError(err), {
        error: err.code || "error",
        message: String(err.message || err),
      });
    }
  }

  if (url.pathname === "/api/sessions/unarchive" && req.method === "POST") {
    const gate = authorizeSessionAccess(req, loadSettings(), { write: true });
    if (!gate.ok) return json(res, gate.status, { error: gate.error });
    try {
      const body = await readBody(req);
      const tool = body.tool || "kimi-code";
      const source = getSessionSource(tool);
      if (!source || !source.supportsWrite()) {
        return json(res, 400, { error: "write_unsupported", tool });
      }
      const out = source.unarchive({
        home: body.home || home,
        workspaceId: body.workspaceId,
        sessionId: body.sessionId,
      });
      invalidateCollect();
      invalidateSessionsCache();
      emitLiveEvent("sessions-updated", {});
      return json(res, 200, out);
    } catch (err) {
      return json(res, mapSessionError(err), {
        error: err.code || "error",
        message: String(err.message || err),
      });
    }
  }

  if (url.pathname === "/api/sessions/delete" && req.method === "POST") {
    const gate = authorizeSessionAccess(req, loadSettings(), { write: true });
    if (!gate.ok) return json(res, gate.status, { error: gate.error });
    try {
      const body = await readBody(req);
      if (body.confirm !== true) {
        return json(res, 400, {
          error: "confirm_required",
          message: "Pass confirm:true to permanently delete a session",
        });
      }
      const tool = body.tool || "kimi-code";
      const source = getSessionSource(tool);
      if (!source || !source.supportsWrite()) {
        return json(res, 400, { error: "write_unsupported", tool });
      }
      const out = source.remove({
        home: body.home || home,
        workspaceId: body.workspaceId,
        sessionId: body.sessionId,
        status: body.status || null,
      });
      invalidateCollect();
      invalidateSessionsCache();
      emitLiveEvent("sessions-updated", {});
      return json(res, 200, out);
    } catch (err) {
      return json(res, mapSessionError(err), {
        error: err.code || "error",
        message: String(err.message || err),
      });
    }
  }

  if (url.pathname === "/api/sessions/preview" && req.method === "GET") {
    const gate = authorizeSessionAccess(req, loadSettings(), { write: false });
    if (!gate.ok) return json(res, gate.status, { error: gate.error });
    try {
      const tool = url.searchParams.get("tool") || "kimi-code";
      const workspaceId = url.searchParams.get("workspaceId");
      const sessionId = url.searchParams.get("sessionId");
      const status = url.searchParams.get("status") || null;
      const sourcePath = url.searchParams.get("sourcePath") || null;
      const full = ["1", "true", "yes"].includes((url.searchParams.get("full") || "").toLowerCase());
      const limit = url.searchParams.get("limit") || null;
      const device = url.searchParams.get("device") || "local";
      if (device && device !== "local") {
        const settings = loadSettings();
        const out = await proxyPeerPreview(settings, device, {
          tool,
          workspaceId,
          sessionId,
          status,
          sourcePath,
          full: full ? "1" : null,
          limit,
        });
        return json(res, 200, { ...out, device, peer: true });
      }
      const out = previewSession({
        tool,
        home: tool === "kimi-code" ? home : undefined,
        workspaceId,
        sessionId,
        status,
        sourcePath,
        full,
        limit,
      });
      return json(res, 200, out);
    } catch (err) {
      const statusCode = err.status || mapSessionError(err);
      return json(res, statusCode, {
        error: err.code || "error",
        message: String(err.message || err),
        body: err.body || undefined,
      });
    }
  }

  if (url.pathname === "/api/sessions/peers" && req.method === "GET") {
    const gate = authorizeSessionAccess(req, loadSettings(), { write: false });
    if (!gate.ok) return json(res, gate.status, { error: gate.error });
    const settings = loadSettings();
    return json(res, 200, {
      peers: listHubPeerDevices(settings),
      local: { device: "local", label: "local" },
    });
  }

  // --- MCP/Skills config manifests (sanitized; confirm before apply) ---
  if (url.pathname === "/api/config-manifest" && req.method === "GET") {
    const settings = loadSettings();
    return json(res, 200, {
      local: buildLocalManifest(settings),
      peers: loadCachedManifests(settings),
    });
  }

  if (url.pathname === "/api/config-manifest/sync" && req.method === "POST") {
    const settings = loadSettings();
    if (!settings.sync?.enabled) {
      return json(res, 400, { error: "sync_disabled" });
    }
    const out = await syncManifestsWithUsage(settings, { uploaded: true, downloaded: true });
    return json(res, 200, out);
  }

  if (url.pathname === "/api/config-manifest/diff" && req.method === "GET") {
    const device = url.searchParams.get("device");
    const settings = loadSettings();
    const peers = loadCachedManifests(settings);
    const peer = peers.find((p) => p.device === device);
    if (!peer) return json(res, 404, { error: "peer_manifest_not_found" });
    const local = buildLocalManifest(settings);
    return json(res, 200, diffManifests(local, peer));
  }

  if (url.pathname === "/api/config-manifest/apply" && req.method === "POST") {
    try {
      const body = await readBody(req);
      if (body.confirm !== true) {
        return json(res, 400, { error: "confirm_required" });
      }
      const settings = loadSettings();
      const peers = loadCachedManifests(settings);
      const peer = peers.find((p) => p.device === body.device);
      if (!peer) return json(res, 404, { error: "peer_manifest_not_found" });
      const out = applyPeerManifest(peer, { confirm: true });
      return json(res, 200, out);
    } catch (err) {
      return json(res, err.code === "confirm_required" ? 400 : 500, {
        error: err.code || "error",
        message: String(err.message || err),
      });
    }
  }

  if (url.pathname === "/api/workspaces/delete" && req.method === "POST") {
    const gate = authorizeSessionAccess(req, loadSettings(), { write: true });
    if (!gate.ok) return json(res, gate.status, { error: gate.error });
    if (!isKimiHome(home)) return json(res, 400, { error: "invalid_home", home });
    try {
      const body = await readBody(req);
      if (body.confirm !== true) {
        return json(res, 400, {
          error: "confirm_required",
          message: "Pass confirm:true to delete an empty workspace",
        });
      }
      const out = deleteWorkspace(home, body.workspaceId, {
        force: body.force === true,
      });
      invalidateCollect();
      invalidateSessionsCache();
      emitLiveEvent("sessions-updated", {});
      return json(res, 200, out);
    } catch (err) {
      const status = err.code === "not_empty" ? 409 : mapSessionError(err);
      return json(res, status, {
        error: err.code || "error",
        message: String(err.message || err),
        activeCount: err.activeCount,
        archivedCount: err.archivedCount,
      });
    }
  }

  // --- Model configuration (config.toml read/write) ---
  if (url.pathname === "/api/config" && req.method === "GET") {
    return json(res, 200, getConfigView(home));
  }

  if (url.pathname === "/api/config/providers" && req.method === "POST") {
    return runConfig(res, async () => {
      const body = await readBody(req);
      return saveProvider(home, body);
    });
  }

  const providerDelete = url.pathname.match(/^\/api\/config\/providers\/([^/]+)$/);
  if (providerDelete && req.method === "DELETE") {
    return runConfig(res, () => deleteProvider(home, decodeURIComponent(providerDelete[1])));
  }

  const providerModels = url.pathname.match(/^\/api\/config\/providers\/([^/]+)\/models$/);
  if (providerModels && req.method === "POST") {
    return runConfig(res, async () => {
      const body = await readBody(req);
      const providerId = decodeURIComponent(providerModels[1]);
      return saveModel(home, { ...body, providerId });
    });
  }

  const modelDelete = url.pathname.match(/^\/api\/config\/models\/(.+)$/);
  if (modelDelete && req.method === "DELETE") {
    return runConfig(res, () => deleteModel(home, decodeURIComponent(modelDelete[1])));
  }

  if (url.pathname === "/api/config/default-model" && req.method === "POST") {
    return runConfig(res, async () => {
      const body = await readBody(req);
      return setDefaultModel(home, body.alias);
    });
  }

  if (url.pathname === "/api/config/secondary-model" && req.method === "POST") {
    return runConfig(res, async () => {
      const body = await readBody(req);
      return setSecondaryModel(home, body);
    });
  }

  // --- Provider catalog (models.dev, with builtin fallback) ---
  // --- Price directory: per-entry USD/1M costs from the models.dev catalog
  // (the "online update" source of the price page). Costs live on the raw
  // catalog models; the stripped view keeps them via the KEEP_MODEL whitelist.
  if (url.pathname === "/api/catalog/prices" && req.method === "GET") {
    const q = String(url.searchParams.get("q") || "").trim().toLowerCase();
    try {
      const force = url.searchParams.get("refresh") === "1";
      const catalog = await fetchCatalogOrBuiltIn({ force });
      const rows = [];
      for (const p of catalog.providers || []) {
        for (const m of catalogProviderModels(p) || []) {
          const cost = m.cost && typeof m.cost === "object" ? m.cost : null;
          if (!cost || !Number.isFinite(Number(cost.input))) continue;
          const needle = `${p.id} ${p.name || ""} ${m.id} ${m.name || ""}`.toLowerCase();
          if (q && !needle.includes(q)) continue;
          rows.push({
            modelId: m.id,
            providerId: p.id,
            providerName: p.name || p.id,
            name: m.name || m.id,
            // models.dev costs are USD per 1M tokens already.
            input: Number(cost.input),
            output: Number(cost.output),
            cacheRead: Number(cost.cache_read ?? cost.input),
            cacheWrite: Number(cost.cache_write ?? cost.input),
          });
          if (rows.length >= 200) break;
        }
        if (rows.length >= 200) break;
      }
      return json(res, 200, {
        source: catalog.source,
        fetchedAt: catalog.fetchedAt,
        prices: rows,
      });
    } catch (err) {
      return json(res, 500, { error: "catalog_unavailable", message: String(err && err.message ? err.message : err) });
    }
  }

  if (url.pathname === "/api/catalog" && req.method === "GET") {
    // Read-only: this used to go through runConfig, which bumps settingsSeq and
    // emits `config-updated` — every catalog read made the whole UI think the
    // config had changed and refetch it.
    try {
      const force = url.searchParams.get("refresh") === "1";
      const data = await fetchCatalogOrBuiltIn({ force });
      return json(res, 200, {
        source: data.source,
        fetchedAt: data.fetchedAt,
        providers: data.providers.map((p) => ({ ...p, models: catalogProviderModels(p) })),
      });
    } catch (err) {
      return json(res, mapConfigError(err), {
        error: (err && err.code) || "error",
        message: String((err && err.message) || err),
      });
    }
  }

  if (url.pathname === "/api/catalog/import" && req.method === "POST") {
    return runConfig(res, async () => {
      const body = await readBody(req);
      return importCatalogProvider(home, body);
    });
  }

  json(res, 404, { error: "not_found" });
}

/** Return a display-only copy; never mutate cached internal CNY aggregates. */
function displayCost(row, settings) {
  const { costCny = 0, ...rest } = row || {};
  return { ...rest, cost: toDisplay(costCny, settings) };
}

function displayCosts(aggregateResult, settings) {
  return {
    ...aggregateResult,
    totals: displayCost(aggregateResult.totals, settings),
    daily: (aggregateResult.daily || []).map((row) => displayCost(row, settings)),
    models: (aggregateResult.models || []).map((row) => displayCost(row, settings)),
    recent: (aggregateResult.recent || []).map((row) => displayCost(row, settings)),
    dailyByModel: {
      ...aggregateResult.dailyByModel,
      totals: (aggregateResult.dailyByModel?.totals || []).map((row) => displayCost(row, settings)),
    },
  };
}

function createServer(cliHome, bindHost = DEFAULT_HOST) {
  return http.createServer((req, res) => {
    if (!requestAllowed(req, bindHost)) {
      return json(res, 403, { error: "forbidden_origin" });
    }
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    if (url.pathname.startsWith("/api/")) {
      Promise.resolve(handleApi(req, res, url, cliHome, bindHost)).catch((err) => {
        // Body problems are client errors, not server faults: a 500 here hid
        // the real cause (and, before the readBody fix, the socket was already
        // gone so the client saw a reset instead of any status).
        const code = err && err.code;
        const status = code === "body_too_large" ? 413 : code === "invalid_json" ? 400 : 500;
        if (res.headersSent || res.writableEnded) return;
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: code || String(err.message || err) }));
      });
      return;
    }
    try {
      let rel = url.pathname === "/" ? "/index.html" : url.pathname;
      // SPA fallback for client routes
      if (
        !rel.includes(".") &&
        (rel === "/usage" ||
          rel === "/quota" ||
          rel === "/tools" ||
          rel === "/sessions" ||
          rel.startsWith("/sessions/") ||
          rel === "/mcp" ||
          rel.startsWith("/mcp/") ||
          rel === "/skills" ||
          rel.startsWith("/skills/") ||
          rel === "/models" ||
          rel.startsWith("/models/") ||
          rel === "/prices" ||
          rel === "/sync" ||
          rel === "/settings" ||
          rel.startsWith("/settings/"))
      ) {
        rel = "/index.html";
      }
      // prevent path traversal
      rel = path.normalize(rel).replace(/^(\.\.[/\\])+/, "");
      const filePath = path.join(PUBLIC, rel);
      if (!filePath.startsWith(PUBLIC)) {
        res.writeHead(403);
        return res.end("Forbidden");
      }
      if (path.basename(filePath) === "index.html") {
        sendFile(res, filePath, req.headers, absolutizeAssetRefs);
        return;
      }
      if (!fs.existsSync(filePath) && !rel.includes(".")) {
        return sendNotFoundPage(res);
      }
      sendFile(res, filePath, req.headers);
    } catch (err) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: String(err.message || err) }));
    }
  });
}

function openBrowser(url) {
  const { exec } = require("child_process");
  const platform = process.platform;
  let cmd;
  if (platform === "win32") cmd = `start "" "${url}"`;
  else if (platform === "darwin") cmd = `open "${url}"`;
  else cmd = `xdg-open "${url}"`;
  exec(cmd, () => {});
}

/**
 * Background collect / sync / quota / session warm-up.
 * `useWorker: true` runs it on a worker thread so HTTP stays responsive.
 * The default (no args) stays in-process so unit tests can stop it synchronously.
 * A live standalone daemon still owns those jobs (`deferToDaemon`).
 */
function noteSchedulerEvent(msg) {
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "worker-ready") {
    schedulerHealth.workerAlive = true;
    schedulerHealth.lastWorkerError = null;
    return;
  }
  if (msg.type === "worker-error") {
    schedulerHealth.lastWorkerError = String(msg.error || "worker-error");
    return;
  }
  if (msg.type !== "data-updated") return;
  if (msg.kind === "collect") {
    schedulerHealth.lastScanAt = msg.scannedAt || Date.now();
    schedulerHealth.lastScanMs = Number.isFinite(msg.scanMs) ? msg.scanMs : null;
    try {
      invalidateCollect();
    } catch {
      /* cache invalidation is best-effort */
    }
    emitLiveEvent("usage-updated", { kind: "collect", changed: msg.changed === true });
  } else if (msg.kind === "sync") {
    schedulerHealth.lastSyncAt = msg.at || Date.now();
    emitLiveEvent("sync-updated", { at: schedulerHealth.lastSyncAt });
    emitLiveEvent("usage-updated", { kind: "sync" });
  } else if (msg.kind === "sessions") {
    emitLiveEvent("sessions-updated", { at: msg.at || Date.now() });
  } else if (msg.kind === "quota") {
    emitLiveEvent("quota-updated", { at: msg.at || Date.now() });
  }
}

function startInProcessScheduler({ home, statusFile, deferToDaemon, onEvent }) {
  const { startSchedulerLoop } = require("./scheduler-worker");
  schedulerHealth.useWorker = false;
  schedulerHealth.workerAlive = true;
  const loop = startSchedulerLoop({
    home,
    statusFile,
    deferToDaemon,
    onEvent: (msg) => {
      noteSchedulerEvent(msg);
      if (onEvent) onEvent(msg);
    },
  });
  const controller = {
    useWorker: false,
    stop() {
      loop.stop();
      if (activeScheduler === controller) activeScheduler = null;
      schedulerHealth.workerAlive = false;
    },
    triggerScan: (force = false) => loop.triggerScan(force),
    triggerSync: (force = true) => loop.triggerSync(force),
  };
  activeScheduler = controller;
  return controller;
}

function startWorkerScheduler({ home, statusFile, deferToDaemon, onEvent }) {
  const { Worker } = require("worker_threads");
  let stopped = false;
  let worker = null;
  let restartTimer = null;
  let backoffIdx = 0;
  const backoffs = [2000, 5000, 15000];
  let nextRpcId = 1;
  const pendingRpc = new Map();
  const settlePendingRpc = (result = null) => {
    for (const entry of pendingRpc.values()) {
      clearTimeout(entry.timer);
      entry.resolve(result);
    }
    pendingRpc.clear();
  };
  const sendRpc = (type, extra) => {
    if (!worker || stopped) return null;
    const reqId = `rpc-${nextRpcId++}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingRpc.delete(reqId);
        resolve(null);
      }, 60_000);
      if (typeof timer.unref === "function") timer.unref();
      pendingRpc.set(reqId, { resolve, timer });
      try {
        worker.postMessage({ type, reqId, ...extra });
      } catch {
        clearTimeout(timer);
        pendingRpc.delete(reqId);
        resolve(null);
      }
    });
  };
  schedulerHealth.useWorker = true;

  const controller = {
    useWorker: true,
    stop() {
      if (stopped) return;
      stopped = true;
      if (restartTimer) clearTimeout(restartTimer);
      restartTimer = null;
      schedulerHealth.workerAlive = false;
      settlePendingRpc(null);
      if (worker) {
        try {
          worker.postMessage({ type: "stop" });
        } catch {
          /* port may already be closed */
        }
        worker.terminate();
        worker = null;
      }
      if (activeScheduler === controller) activeScheduler = null;
    },
    triggerScan(force = false) {
      const p = sendRpc("trigger-scan", { force: Boolean(force) });
      if (!p) return force && !stopped ? collectSingleFlight().catch(() => null) : Promise.resolve(null);
      // sendRpc resolves null on its 60 s timeout, which callers (e.g.
      // /api/usage/meta?refresh=1) cannot distinguish from "scan finished".
      // Fall back to an in-process scan so the refresh actually happens.
      return p.then((result) => {
        if (result !== null) return result;
        return force && !stopped ? collectSingleFlight().catch(() => null) : null;
      });
    },
    triggerSync(force = true) {
      return sendRpc("trigger-sync", { force: force !== false }) || Promise.resolve(null);
    },
  };

  const spawn = () => {
    if (stopped) return;
    try {
      worker = new Worker(path.join(__dirname, "scheduler-worker.js"), {
        workerData: { home, statusFile, deferToDaemon },
      });
    } catch (err) {
      schedulerHealth.lastWorkerError = String((err && err.message) || err);
      schedulerHealth.workerAlive = false;
      const fallback = startInProcessScheduler({ home, statusFile, deferToDaemon, onEvent });
      controller.stop = fallback.stop;
      controller.triggerScan = fallback.triggerScan;
      controller.triggerSync = fallback.triggerSync;
      controller.useWorker = false;
      return;
    }
    worker.on("message", (msg) => {
      if (msg && msg.type === "worker-ready") backoffIdx = 0;
      noteSchedulerEvent(msg);
      if (msg && (msg.type === "scan-done" || msg.type === "sync-done") && msg.reqId) {
        const entry = pendingRpc.get(msg.reqId);
        if (entry) {
          clearTimeout(entry.timer);
          pendingRpc.delete(msg.reqId);
          entry.resolve(msg);
        }
      }
      if (onEvent) onEvent(msg);
    });
    worker.on("error", (err) => {
      schedulerHealth.lastWorkerError = String((err && err.message) || err);
      schedulerHealth.workerAlive = false;
    });
    worker.on("exit", (code) => {
      schedulerHealth.workerAlive = false;
      worker = null;
      settlePendingRpc(null);
      if (stopped) return;
      const delay = backoffs[Math.min(backoffIdx, backoffs.length - 1)];
      backoffIdx += 1;
      console.error(`[doramonitor] scheduler worker exited (${code}), restarting in ${delay}ms`);
      restartTimer = setTimeout(spawn, delay);
      if (typeof restartTimer.unref === "function") restartTimer.unref();
    });
  };

  activeScheduler = controller;
  spawn();
  return controller;
}

function startEmbeddedScheduler(opts = {}) {
  const home = opts.home ?? null;
  const statusFile = opts.statusFile ?? null;
  const deferToDaemon = opts.deferToDaemon !== false;
  const onEvent = typeof opts.onEvent === "function" ? opts.onEvent : null;
  if (opts.useWorker === true) {
    return startWorkerScheduler({ home, statusFile, deferToDaemon, onEvent });
  }
  return startInProcessScheduler({ home, statusFile, deferToDaemon, onEvent });
}

function main() {
  const opts = parseArgs(process.argv);
  if (opts.help) {
    printHelp();
    process.exit(0);
  }
  try {
    mcpHub.ensureInitialized();
  } catch {
    /* non-fatal hub bootstrap */
  }
  try {
    skillsHub.ensureInitialized();
  } catch {
    /* non-fatal hub bootstrap */
  }
  const server = createServer(opts.home, opts.host);
  if (!opts.noScheduler) {
    startEmbeddedScheduler({ useWorker: true, home: opts.home });
  }
  server.listen(opts.port, opts.host, () => {
    const url = `http://${urlHost(opts.host)}:${opts.port}/`;
    console.log(`DoraMonitor`);
    console.log(`  URL:  ${url}`);
    const tools = listTools()
      .map((t) => `${t.label}${t.available ? "" : " (not found)"}`)
      .join(", ");
    console.log(`  Tools: ${tools}`);
    console.log(`  Privacy: usage metadata only — no prompts or code; Cursor's local`);
    console.log(`           session token is used only to call its own usage API`);
    if (!opts.noScheduler) console.log(`  架构: 单进程（HTTP + Worker 后台采集/同步/额度/会话预热）`);
    if (opts.open) openBrowser(url);
  });
}

if (require.main === module) {
  main();
}

module.exports = {
  createServer,
  parseArgs,
  urlHost,
  requestAllowed,
  sensitiveWriteGate,
  homeQueryAllowed,
  settingsView,
  computeRevision,
  DEFAULT_HOST,
  mergePeerUsage,
  mergePeerWorkspaces,
  peerBucketsFromRecords,
  startEmbeddedScheduler,
  emitLiveEvent,
  collectSingleFlight,
  syncSingleFlight,
};
