"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

/**
 * Global settings — display, dashboard preferences, quota and device sync.
 * Stored at ~/.doramonitor/config.json (best-effort; defaults on any
 * read/write failure so the dashboard never breaks because of config).
 *
 * Cost model: token costs are normalized to CNY in the internal `costCny`
 * field. Domestic providers remain at their official CNY prices; USD-only
 * providers are converted once using fxRate. Every output then displays CNY
 * unchanged or divides by fxRate for USD.
 *
 * customPrices entry:
 *   { model: "glm-5.3", input: 6.5, cacheHit: 1.3, output: 27,
 *     currency: "CNY", label: "GLM-5.3" }
 * `model` is matched case-insensitively: exact match first, then substring.
 */

const DEFAULTS = {
  currency: "CNY", // display currency: "CNY" | "USD"
  currencySymbol: "¥", // display symbol (auto-set from currency, overridable)
  fxRate: 6.67, // USD -> CNY
  customPrices: [], // see module doc
  kimiApiKey: "", // Kimi OpenPlatform API key (sk-...); when set, quota uses the balance API instead of the OAuth credentials file
  quotaAccounts: [],
  quotaEstimation: {
    kimiCodeOnly: false,
    codexOnly: false,
  },
  dashboard: {
    hiddenQuotaCards: [],
    // UI-only hide: "local:<toolId>" or "<peerDeviceName>:<toolId>"
    hiddenTools: [],
    // 洞察页热力与趋势共用 dailyRange；heatmapRange 写入时与其同步（仍接受 1y 兼容旧配置）
    heatmapRange: "30d", // "7d" | "30d" | "1y"
    dailyRange: "30d", // "7d" | "30d"
  },
  workspaceAliases: {}, // workspaceKey -> display alias (local only, never synced)
  updates: { check: true }, // npm registry read-only latest-version probe (no local data sent)
  sync: {
    enabled: false,
    backend: "ssh", // "ssh" | "webdav" | "local"
    deviceName: "", // defaults to hostname
    syncInterval: 300, // daemon sync interval seconds
    // Optional passphrase shared across YOUR devices. When set (same value on
    // every device), workspace paths/names cross the sync channel encrypted
    // (AES-256-GCM) and are decrypted locally; unset keeps the legacy
    // hash-slot-only behavior. Never synced itself.
    workspaceSecret: "",
    local: {
      path: "", // absolute shared directory; files live under ai-usage-monitor/
    },
    ssh: {
      host: "",
      user: "",
      port: 22,
      remotePath: "~/.kimi-status-sync", // shared root; files live under ai-usage-monitor/
      identityFile: "",
    },
    webdav: {
      url: "",
      username: "",
      password: "",
    },
    // Per-category privacy controls for cross-device sync uploads.
    privacy: {
      shareUsage: true, // daily usage summary & quotaUsage
      shareRequestDetails: true, // 7-day request-level stream (timestamps, models, session IDs)
      workspaceMode: "auto", // "auto" (encrypted with workspaceSecret else legacy name) | "hashed" (irreversible hash only) | "none" (omit workspace data)
      shareToolPaths: true, // include local tool home directory paths in summary.tools[]
      shareQuotas: true, // include official quota snapshots & estimator samples
      shareConfigManifest: true, // upload sanitized MCP/Skills manifest alongside usage sync
      advertiseSessionNode: true, // advertise sessionNode port & remote-read status in manifest
    },
  },
  ccSwitch: {
    enabled: false, // bridge multi-device usage into CC Switch's cc-switch.db
    dbPath: "", // defaults to ~/.cc-switch/cc-switch.db
    includeLocal: false, // also write THIS machine's usage (duplicates CC Switch's own collector — off by default)
    interval: 60, // standalone bridge write cadence (seconds); each sync round also writes immediately
  },
  // Session list/preview over the same web port. Remote read is off by default
  // (peer must present X-Dora-Session-Token). Token never goes into sync JSON.
  sessionNode: {
    enabled: true,
    allowRemoteRead: false,
    allowRemoteConfigWrite: false,
    token: "",
  },
  // Local-only peer DoraMonitor endpoints for session preview (token never synced).
  sessionPeers: [],
  scan: {
    interval: 30, // local usage scan cadence (seconds) — daemon tick; collect is incremental & cached
  },
};

const CURRENCY_SYMBOLS = { USD: "$", CNY: "¥" };

let cache = { path: null, mtimeMs: 0, data: null };

function configDir() {
  return path.join(os.homedir(), ".doramonitor");
}

function configPath() {
  return path.join(configDir(), "config.json");
}

/** Hide keys: "local:<toolId>" or "<peerDevice>:<toolId>" (UI filter only). */
const HIDDEN_TOOL_RE = /^(local|[A-Za-z0-9._-]{1,64}):[a-z0-9][a-z0-9._-]{0,63}$/;

function sanitizeHiddenTools(raw) {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.filter((id) => typeof id === "string" && HIDDEN_TOOL_RE.test(id)))].slice(0, 200);
}

function sanitizeSettings(raw) {
  const out = { ...DEFAULTS, customPrices: [] };
  if (!raw || typeof raw !== "object") return out;

  if (raw.currency === "CNY" || raw.currency === "USD") {
    out.currency = raw.currency;
    out.currencySymbol = CURRENCY_SYMBOLS[raw.currency];
  }
  if (typeof raw.currencySymbol === "string" && raw.currencySymbol.trim()) {
    out.currencySymbol = raw.currencySymbol.trim().slice(0, 4);
  }
  const fx = Number(raw.fxRate);
  if (Number.isFinite(fx) && fx > 0 && fx < 100000) {
    out.fxRate = fx;
  }
  if (raw.quotaEstimation && typeof raw.quotaEstimation === "object") {
    out.quotaEstimation = {
      kimiCodeOnly: raw.quotaEstimation.kimiCodeOnly === true,
      codexOnly: raw.quotaEstimation.codexOnly === true,
    };
  }
  if (typeof raw.kimiApiKey === "string") {
    out.kimiApiKey = raw.kimiApiKey.trim().slice(0, 200);
  }
  out.quotaAccounts = [];
  if (Array.isArray(raw.quotaAccounts)) {
    const seen = new Set();
    for (const account of raw.quotaAccounts) {
      if (!account || account.tool !== "kimi-code") continue;
      const accountKey = String(account.accountKey || "").trim();
      const home = String(account.home || "").trim();
      if (!/^[a-z0-9][a-z0-9:._-]{1,79}$/.test(accountKey) || !home || seen.has(accountKey)) continue;
      seen.add(accountKey);
      out.quotaAccounts.push({
        tool: "kimi-code",
        accountKey,
        label: String(account.label || accountKey).trim().slice(0, 80) || accountKey,
        home: home.slice(0, 500),
        // Per-account key overrides settings.kimiApiKey; empty string clears it.
        apiKey: typeof account.apiKey === "string" ? account.apiKey.trim().slice(0, 200) : "",
      });
    }
  }
  if (raw.dashboard && typeof raw.dashboard === "object") {
    const hidden = Array.isArray(raw.dashboard.hiddenQuotaCards) ? raw.dashboard.hiddenQuotaCards : [];
    const hiddenToolsRaw = Array.isArray(raw.dashboard.hiddenTools) ? raw.dashboard.hiddenTools : [];
    out.dashboard = {
      hiddenQuotaCards: [...new Set(hidden.filter((id) => typeof id === "string" && /^(kimi-code|codex|antigravity):[a-z0-9][a-z0-9:._-]{0,99}$/.test(id)))].slice(0, 100),
      hiddenTools: sanitizeHiddenTools(hiddenToolsRaw),
      heatmapRange: ["7d", "30d", "1y"].includes(raw.dashboard.heatmapRange) ? raw.dashboard.heatmapRange : "30d",
      dailyRange: ["7d", "30d"].includes(raw.dashboard.dailyRange) ? raw.dashboard.dailyRange : "30d",
    };
  }
  if (raw.updates && typeof raw.updates === "object") {
    out.updates = { check: raw.updates.check !== false };
  }
  if (raw.workspaceAliases && typeof raw.workspaceAliases === "object" && !Array.isArray(raw.workspaceAliases)) {
    const aliases = {};
    for (const [key, value] of Object.entries(raw.workspaceAliases)) {
      const k = String(key || "").trim().slice(0, 300);
      const v = String(value || "").trim().slice(0, 120);
      if (k && v && !k.startsWith("__")) aliases[k] = v;
    }
    out.workspaceAliases = aliases;
  }
  if (raw.sync && typeof raw.sync === "object") {
    const s = raw.sync;
    const outSync = { ...DEFAULTS.sync };
    outSync.enabled = s.enabled === true;
    outSync.backend = ["ssh", "webdav", "local"].includes(s.backend) ? s.backend : "ssh";
    outSync.deviceName = String(s.deviceName || "").trim().slice(0, 64);
    const interval = Number(s.syncInterval);
    if (Number.isFinite(interval) && interval >= 30) outSync.syncInterval = Math.floor(interval);
    outSync.workspaceSecret = String(s.workspaceSecret || "").slice(0, 200);
    if (s.local && typeof s.local === "object") {
      outSync.local = { path: String(s.local.path || "").trim().slice(0, 500) };
    }
    if (s.ssh && typeof s.ssh === "object") {
      outSync.ssh = {
        host: String(s.ssh.host || "").trim().slice(0, 200),
        user: String(s.ssh.user || "").trim().slice(0, 64),
        port: clampInt(s.ssh.port, 1, 65535, 22),
        remotePath: String(s.ssh.remotePath || DEFAULTS.sync.ssh.remotePath).trim().slice(0, 300),
        identityFile: String(s.ssh.identityFile || "").trim().slice(0, 300),
      };
    }
    if (s.webdav && typeof s.webdav === "object") {
      outSync.webdav = {
        url: String(s.webdav.url || "").trim().slice(0, 300),
        username: String(s.webdav.username || "").trim().slice(0, 120),
        password: String(s.webdav.password || "").slice(0, 200),
      };
    }
    if (s.privacy && typeof s.privacy === "object") {
      const p = s.privacy;
      const wsMode = ["auto", "hashed", "none"].includes(p.workspaceMode) ? p.workspaceMode : "auto";
      outSync.privacy = {
        shareUsage: p.shareUsage !== false,
        shareRequestDetails: p.shareRequestDetails !== false,
        workspaceMode: wsMode,
        shareToolPaths: p.shareToolPaths !== false,
        shareQuotas: p.shareQuotas !== false,
        shareConfigManifest: p.shareConfigManifest !== false,
        advertiseSessionNode: p.advertiseSessionNode !== false,
      };
    } else {
      outSync.privacy = { ...DEFAULTS.sync.privacy };
    }
    out.sync = outSync;
  }
  if (raw.ccSwitch && typeof raw.ccSwitch === "object") {
    const c = raw.ccSwitch;
    out.ccSwitch = {
      enabled: c.enabled === true,
      dbPath: String(c.dbPath || "").trim().slice(0, 500),
      includeLocal: c.includeLocal === true,
      interval: clampInt(c.interval, 30, 3600, DEFAULTS.ccSwitch.interval),
    };
  }
  {
    const { newToken } = require("./session-node");
    const sn = raw.sessionNode && typeof raw.sessionNode === "object" ? raw.sessionNode : {};
    const enabled = sn.enabled === undefined ? DEFAULTS.sessionNode.enabled : sn.enabled === true;
    const allowRemoteRead = sn.allowRemoteRead === true;
    const allowRemoteConfigWrite = allowRemoteRead && sn.allowRemoteConfigWrite === true;
    let token = String(sn.token || "").trim().slice(0, 128);
    // Mint a token when remote read is on so peers can authenticate; local-only may stay empty until rotate.
    if (allowRemoteRead && !token) token = newToken();
    out.sessionNode = { enabled, allowRemoteRead, allowRemoteConfigWrite, token };
  }
  {
    const { sanitizeSessionPeers } = require("./session-peer");
    out.sessionPeers = sanitizeSessionPeers(raw.sessionPeers);
  }
  if (raw.scan && typeof raw.scan === "object") {
    out.scan = {
      interval: clampInt(raw.scan.interval, 10, 600, DEFAULTS.scan.interval),
    };
  }
  if (Array.isArray(raw.customPrices)) {
    for (const p of raw.customPrices) {
      if (!p || typeof p !== "object") continue;
      const model = String(p.model || "").trim();
      if (!model) continue;
      const entry = {
        model: model.slice(0, 120),
        input: posNum(p.input),
        cacheHit: posNum(p.cacheHit),
        output: posNum(p.output),
        // Cache-write tiers are independent rates (≈1.25× input for the short
        // tier; the long tier is separate again). Dropping them here forced
        // pricing.js to derive them from `input`.
        cacheWrite: posNum(p.cacheWrite),
        cacheWriteLong: posNum(p.cacheWriteLong),
        currency: p.currency === "USD" ? "USD" : "CNY",
        label: String(p.label || "").trim().slice(0, 120),
      };
      if (
        entry.input === null &&
        entry.cacheHit === null &&
        entry.output === null &&
        entry.cacheWrite === null &&
        entry.cacheWriteLong === null
      ) {
        continue;
      }
      out.customPrices.push(entry);
    }
  }
  return out;
}

function clampInt(v, min, max, dflt) {
  const n = Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

function posNum(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function loadSettings() {
  const p = configPath();
  try {
    const st = fs.statSync(p);
    if (cache.data && cache.path === p && st.mtimeMs === cache.mtimeMs) {
      return cache.data;
    }
    const data = sanitizeSettings(JSON.parse(fs.readFileSync(p, "utf8")));
    cache = { path: p, mtimeMs: st.mtimeMs, data };
    return data;
  } catch {
    return { ...DEFAULTS, customPrices: [] };
  }
}

function saveSettings(raw) {
  const data = sanitizeSettings(raw);
  fs.mkdirSync(configDir(), { recursive: true });
  const tmp = `${configPath()}.${process.pid}.tmp`;
  // This file holds API keys, the session-node token, WebDAV credentials and
  // the workspace secret. 0600 matches config-store.js; without it a default
  // umask 022 leaves it world-readable for every other local user.
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, configPath());
  // `mode` only applies when the file is created — tighten an existing one.
  try {
    fs.chmodSync(configPath(), 0o600);
  } catch {}
  cache = { path: configPath(), mtimeMs: fs.statSync(configPath()).mtimeMs, data };
  return data;
}

/** Cost in internal CNY -> selected display-currency value (no symbol). */
function toDisplay(cnyCost, settings) {
  const s = settings || loadSettings();
  if (s.currency !== "USD") return cnyCost;
  const fx = Number(s.fxRate);
  return cnyCost / (Number.isFinite(fx) && fx > 0 ? fx : DEFAULTS.fxRate);
}

module.exports = {
  DEFAULTS,
  CURRENCY_SYMBOLS,
  loadSettings,
  saveSettings,
  sanitizeSettings,
  toDisplay,
  configPath,
};
