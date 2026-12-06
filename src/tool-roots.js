"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { expandHome, openReadOnly } = require("./tools/base");

/**
 * Pure filesystem/OS root & format helpers shared downward by both
 * usage collectors (src/tools/*) and session readers (src/session-sources/*).
 * Contains zero dependencies on pricing, sync, settings, or aggregation.
 */

const ANTIGRAVITY_FLAVORS = ["antigravity", "antigravity-cli"];

function dshDefaultHome() {
  if (process.env.DSH_HOME && process.env.DSH_HOME.trim()) {
    return path.resolve(expandHome(process.env.DSH_HOME.trim()));
  }
  return path.join(os.homedir(), ".dsh");
}

function zcodeDefaultHome() {
  if (process.env.ZCODE_HOME && process.env.ZCODE_HOME.trim()) {
    return path.resolve(expandHome(process.env.ZCODE_HOME.trim()));
  }
  return path.join(os.homedir(), ".zcode");
}

function ompSessionsRoot(home) {
  const primary = path.join(home, "sessions");
  if (fs.existsSync(primary)) return primary;
  const xdg = process.env.XDG_DATA_HOME && process.env.XDG_DATA_HOME.trim();
  if (xdg) {
    const alt = path.join(path.resolve(expandHome(xdg)), "omp", "sessions");
    if (fs.existsSync(alt)) return alt;
  }
  return primary;
}

function ompDefaultHome() {
  if (process.env.PI_CODING_AGENT_DIR && process.env.PI_CODING_AGENT_DIR.trim()) {
    return path.resolve(expandHome(process.env.PI_CODING_AGENT_DIR.trim()));
  }
  const configDir =
    (process.env.PI_CONFIG_DIR && process.env.PI_CONFIG_DIR.trim()) || ".omp";
  const primary = path.join(os.homedir(), configDir, "agent");
  if (fs.existsSync(ompSessionsRoot(primary))) return primary;
  const legacy = path.join(os.homedir(), ".pi", "agent");
  if (fs.existsSync(ompSessionsRoot(legacy))) return legacy;
  return primary;
}

function geminiRoot() {
  if (process.env.GEMINI_CLI_HOME && process.env.GEMINI_CLI_HOME.trim()) {
    return path.resolve(expandHome(process.env.GEMINI_CLI_HOME.trim()));
  }
  return path.join(os.homedir(), ".gemini");
}

function antigravityLocalHomes(aggregateHome) {
  const homes = [];
  const appOverride =
    process.env.ANTIGRAVITY_HOME && process.env.ANTIGRAVITY_HOME.trim();
  const cliOverride =
    process.env.ANTIGRAVITY_CLI_HOME && process.env.ANTIGRAVITY_CLI_HOME.trim();
  if (appOverride || cliOverride) {
    if (appOverride) homes.push(path.resolve(expandHome(appOverride)));
    if (cliOverride) homes.push(path.resolve(expandHome(cliOverride)));
    return homes;
  }
  const root = aggregateHome ? path.resolve(aggregateHome) : geminiRoot();
  for (const flavor of ANTIGRAVITY_FLAVORS) {
    homes.push(path.join(root, flavor));
  }
  return homes;
}

/** Installed WSL distributions, read from the registry (Windows only). */
function wslDistributions() {
  if (process.platform !== "win32") return [];
  try {
    const { execFileSync } = require("child_process");
    const out = execFileSync(
      "reg.exe",
      [
        "query",
        "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss",
        "/s",
        "/v",
        "DistributionName",
      ],
      { encoding: "utf8", timeout: 10_000, windowsHide: true }
    );
    const names = [];
    for (const m of out.matchAll(/DistributionName\s+REG_SZ\s+(.+)\r?$/gim)) {
      const name = m[1].trim();
      if (name && !/^docker-desktop/i.test(name) && !/^rancher-desktop/i.test(name)) {
        names.push(name);
      }
    }
    return names;
  } catch {
    return [];
  }
}

/** \\wsl.localhost\<distro>\<home> candidates: root plus every /home user. */
function wslHomes() {
  const homes = [];
  for (const distro of wslDistributions()) {
    const distroRoot = `\\\\wsl.localhost\\${distro}`;
    const candidates = [path.join(distroRoot, "root")];
    try {
      const usersDir = path.join(distroRoot, "home");
      for (const ent of fs.readdirSync(usersDir, { withFileTypes: true })) {
        if (ent.isDirectory()) candidates.push(path.join(usersDir, ent.name));
      }
    } catch {
      // Stopped or inaccessible distros do not block local scanning.
    }
    for (const candidate of candidates) homes.push(candidate);
  }
  return homes;
}

function firstWorkspaceUriToPath(workspaceUris) {
  if (!workspaceUris) return null;
  let arr;
  try {
    arr = JSON.parse(String(workspaceUris));
  } catch {
    return null;
  }
  if (!Array.isArray(arr) || !arr.length) return null;
  const uri = String(arr[0] || "");
  const m = /^file:\/\/(?:localhost)?(\/.*)$/i.exec(uri);
  if (!m) return null;
  let decoded;
  try {
    decoded = decodeURIComponent(m[1]);
  } catch {
    decoded = m[1];
  }
  return decoded.replace(/^\/([a-zA-Z]:)/, "$1");
}

function decompressMultiFrame(Decompress, buf) {
  const chunks = [];
  const d = new Decompress((chunk) => chunks.push(chunk));
  d.push(buf, true);
  return Buffer.concat(
    chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))
  ).toString("utf8");
}

function listFilesBySuffix(root, suffixes, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    const full = path.join(root, ent.name);
    if (ent.isDirectory()) {
      if (ent.name === "node_modules") continue;
      listFilesBySuffix(full, suffixes, out);
    } else if (ent.isFile() && suffixes.some((ext) => ent.name.endsWith(ext))) {
      out.push(full);
    }
  }
  return out;
}

function normalizeEpochMs(val) {
  if (val == null) return null;
  if (typeof val === "number") {
    return Number.isFinite(val) && val > 0
      ? Math.floor(val < 1e12 ? val * 1000 : val)
      : null;
  }
  const num = Number(val);
  if (Number.isFinite(num) && num > 0) {
    return Math.floor(num < 1e12 ? num * 1000 : num);
  }
  const s = String(val).trim();
  if (!s) return null;
  const iso = s.includes(" ") && !s.includes("T") ? s.replace(" ", "T") : s;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/** Open a live SQLite DB read-only, copying DB + -wal/-shm when write-locked. */
function createCopiedDbReader(prefix = "doramonitor-db-") {
  const copiedDbs = new Map();

  function copyForRead(file) {
    let tmp;
    try {
      tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    } catch {
      return null;
    }
    const dst = path.join(tmp, path.basename(file));
    try {
      fs.copyFileSync(file, dst);
      for (const ext of ["-wal", "-shm"]) {
        try {
          fs.copyFileSync(file + ext, dst + ext);
        } catch {}
      }
      copiedDbs.set(file, dst);
      return dst;
    } catch {
      return null;
    }
  }

  function openDb(file) {
    try {
      const db = openReadOnly(file);
      db.prepare("SELECT name FROM sqlite_master LIMIT 1").all();
      return db;
    } catch {}
    const copied = copyForRead(file);
    if (!copied) return null;
    try {
      const db = openReadOnly(copied);
      db.prepare("SELECT name FROM sqlite_master LIMIT 1").all();
      return db;
    } catch {
      return null;
    }
  }

  function clearCopiedDbs() {
    for (const p of copiedDbs.values()) {
      try {
        fs.rmSync(path.dirname(p), { recursive: true, force: true });
      } catch {}
    }
    copiedDbs.clear();
  }

  return { openDb, clearCopiedDbs };
}

/**
 * Read Antigravity `config.json` plugin state map (`~/.gemini/config/config.json`)
 * so internal/disabled built-in plugins (like `agy-monitor`, `agy-powertools`,
 * `swarm`) can be filtered out uniformly across MCP and Skills discovery.
 */
function readGeminiPluginStates(pluginsRootDir) {
  if (!pluginsRootDir) return null;
  const cfgPath = path.join(path.dirname(pluginsRootDir), "config.json");
  if (!fs.existsSync(cfgPath)) return null;
  try {
    const doc = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    return doc && typeof doc.plugins === "object" ? doc.plugins : null;
  } catch {
    return null;
  }
}

function isDisabledOrBuiltinPlugin(pluginRootDir, pluginName, pluginStates) {
  if (!pluginStates) return false;
  const st = pluginStates[pluginName];
  if (!st || typeof st !== "object") return false;
  if (st.enabled === false) return true;
  if (st.installedFrom || st.installProvenance) return false;

  // Present in config.json without marketplace provenance — treat as built-in
  // unless its manifest explicitly identifies an external third-party plugin.
  for (const rel of [
    path.join(".claude-plugin", "plugin.json"),
    "plugin.json",
  ]) {
    const mf = path.join(pluginRootDir, pluginName, rel);
    if (!fs.existsSync(mf)) continue;
    try {
      const meta = JSON.parse(fs.readFileSync(mf, "utf8"));
      if (meta && (meta.repository || meta.homepage)) return false;
    } catch {
      /* ignore */
    }
  }
  return true;
}

module.exports = {
  ANTIGRAVITY_FLAVORS,
  dshDefaultHome,
  zcodeDefaultHome,
  ompSessionsRoot,
  ompDefaultHome,
  geminiRoot,
  antigravityLocalHomes,
  wslDistributions,
  wslHomes,
  firstWorkspaceUriToPath,
  decompressMultiFrame,
  listFilesBySuffix,
  normalizeEpochMs,
  createCopiedDbReader,
  readGeminiPluginStates,
  isDisabledOrBuiltinPlugin,
};
