"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { loadSettings } = require("./settings");

/** True when running inside a WSL Linux environment. */
function isWslHost() {
  if (process.platform !== "linux") return false;
  if (process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP) return true;
  try {
    return /microsoft|wsl/i.test(fs.readFileSync("/proc/version", "utf8"));
  } catch {
    return false;
  }
}

/**
 * Check if a WSL home already syncs `toolId` via its own DoraMonitor peer.
 * When true, scanning \\wsl.localhost from Windows would double-count every
 * WSL record in the merged view and pollute local Windows statistics.
 */
function wslHomeCoveredByPeer(wslHome, opts = {}) {
  const toolId = opts.toolId || "antigravity";
  const envIncludeVar = opts.envIncludeVar || "ANTIGRAVITY_INCLUDE_WSL";
  if (process.platform !== "win32" && !opts.forcePlatformCheck) return false;
  if (process.env[envIncludeVar] === "1") return false;
  let winSettings = opts.settings;
  if (winSettings === undefined) {
    try {
      winSettings = loadSettings();
    } catch {
      return false;
    }
  }
  if (!winSettings || !winSettings.sync || !winSettings.sync.enabled) return false;

  const doraDir = path.join(wslHome, ".doramonitor");
  let deviceName = null;
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(doraDir, "config.json"), "utf8"));
    if (!cfg || !cfg.sync || !cfg.sync.enabled) return false;
    deviceName = cfg.sync.deviceName ? String(cfg.sync.deviceName).trim() : null;
  } catch {
    return false;
  }
  if (!deviceName) {
    try {
      const st = JSON.parse(fs.readFileSync(path.join(doraDir, "sync.state"), "utf8"));
      if (st && st.device) deviceName = String(st.device).trim();
    } catch {
      /* ignore */
    }
  }
  if (!deviceName) return false;

  const safeName = deviceName.replace(/[^a-zA-Z0-9_-]/g, "_") + ".json";
  const cacheDir = opts.remoteCacheDir || path.join(os.homedir(), ".doramonitor", "remote-cache");
  const peerFile = path.join(cacheDir, safeName);
  try {
    const peer = JSON.parse(fs.readFileSync(peerFile, "utf8"));
    return Boolean(
      peer &&
        peer.days &&
        Object.values(peer.days).some(
          (day) => day && Object.prototype.hasOwnProperty.call(day, toolId)
        )
    );
  } catch {
    return false;
  }
}

/**
 * Sum local-measured (req > 0) peer tokens by `${day}\0${model.toLowerCase()}`
 * from synced remote-cache summaries so account-level cloud tools (Cursor / Grok Build)
 * can subtract them and avoid double-counting CLI tokens in merged views.
 */
function peerMeasuredTokensByDayModel(toolId, opts = {}) {
  const out = new Map();
  let settings = opts.settings;
  if (settings === undefined && !opts.remoteCacheDir) {
    try {
      settings = loadSettings();
    } catch {
      settings = null;
    }
  }
  if (!opts.remoteCacheDir && (!settings || !settings.sync || !settings.sync.enabled)) {
    return out;
  }
  const cacheDir = opts.remoteCacheDir || path.join(os.homedir(), ".doramonitor", "remote-cache");
  let files;
  try {
    files = fs.readdirSync(cacheDir);
  } catch {
    return out;
  }
  const ownSafe = settings?.sync?.deviceName
    ? String(settings.sync.deviceName).trim().replace(/[^a-zA-Z0-9_-]/g, "_") + ".json"
    : null;
  for (const name of files) {
    if (!name.endsWith(".json") || name === ownSafe) continue;
    let peer;
    try {
      peer = JSON.parse(fs.readFileSync(path.join(cacheDir, name), "utf8"));
    } catch {
      continue;
    }
    if (!peer || !peer.days || typeof peer.days !== "object") continue;
    for (const [day, toolsMap] of Object.entries(peer.days)) {
      const modelsMap = toolsMap && toolsMap[toolId];
      if (!modelsMap || typeof modelsMap !== "object") continue;
      for (const [model, cell] of Object.entries(modelsMap)) {
        if (!cell || typeof cell !== "object") continue;
        if ((Number(cell.req) || 0) <= 0) continue;
        const tok =
          (Number(cell.i) || 0) +
          (Number(cell.o) || 0) +
          (Number(cell.cr) || 0) +
          (Number(cell.cc) || 0);
        if (tok <= 0) continue;
        const key = `${day}\u0000${String(model || "").toLowerCase()}`;
        out.set(key, (out.get(key) || 0) + tok);
      }
    }
  }
  return out;
}

module.exports = {
  isWslHost,
  wslHomeCoveredByPeer,
  peerMeasuredTokensByDayModel,
};
