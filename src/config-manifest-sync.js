"use strict";

/**
 * Sanitized MCP/Skills manifests alongside usage sync (ASV-style config boundary).
 * Secrets stay local; peer files are discovery-only until the user confirms apply.
 */

const fs = require("fs");
const path = require("path");
const os = require("os");
const mcpHub = require("./mcp-hub");
const skillsHub = require("./skills-hub");
const { sessionNodeAdvertisement } = require("./session-peer");

const MANIFEST_SUFFIX = ".mcp-skills.json";

function cacheDir() {
  return path.join(os.homedir(), ".doramonitor", "peer-config");
}

function localManifestName(device) {
  return `${String(device).replace(/[^a-zA-Z0-9_-]/g, "_")}${MANIFEST_SUFFIX}`;
}

function buildLocalManifest(settings, { port = null } = {}) {
  const device =
    settings?.sync?.deviceName || os.hostname().replace(/[^a-zA-Z0-9_-]/g, "_");
  return {
    kind: "doramonitor-mcp-skills",
    version: 1,
    device,
    exportedAt: new Date().toISOString(),
    mcp: mcpHub.sanitizeForSync(),
    skills: skillsHub.sanitizeForSync(),
    // Sync ad: port + allowRemoteRead only — never the token.
    sessionNode: sessionNodeAdvertisement(settings, { port }),
  };
}

/** Shape a cached peer MCP sanitize blob into the same list() shape the UI expects. */
function manifestToMcpList(peerManifest) {
  const mcp = peerManifest?.mcp || {};
  const appIds = Array.isArray(mcp.apps) ? mcp.apps : [];
  return {
    apps: appIds.map((id) => ({
      id,
      label: id,
      present: true,
      livePath: null,
    })),
    servers: Array.isArray(mcp.servers) ? mcp.servers : [],
    device: peerManifest.device,
    peer: true,
    mode: "manifest",
    readOnly: true,
    exportedAt: peerManifest.exportedAt || mcp.exportedAt || null,
    sessionNode: peerManifest.sessionNode || null,
  };
}

/** Shape a cached peer Skills sanitize blob into list() shape. */
function manifestToSkillsList(peerManifest) {
  const skills = peerManifest?.skills || {};
  const appIds = Array.isArray(skills.apps) ? skills.apps : [];
  return {
    apps: appIds.map((id) => ({
      id,
      label: id,
      present: true,
      skillsDir: null,
    })),
    skills: Array.isArray(skills.skills) ? skills.skills : [],
    unmanaged: [],
    syncMethod: skills.syncMethod || "copy",
    device: peerManifest.device,
    peer: true,
    mode: "manifest",
    readOnly: true,
    exportedAt: peerManifest.exportedAt || skills.exportedAt || null,
    sessionNode: peerManifest.sessionNode || null,
  };
}

/** Merge sessionPeers + cached manifests for hub / sessions device pickers. */
function listHubPeerDevices(settings) {
  const configured = sessionPeersViewSafe(settings?.sessionPeers);
  const byDevice = new Map();
  for (const p of configured) {
    byDevice.set(p.device, {
      device: p.device,
      baseUrl: p.baseUrl,
      hasToken: p.hasToken,
      hasLive: Boolean(p.baseUrl),
      hasManifest: false,
      allowRemoteRead: null,
    });
  }
  for (const m of loadCachedManifests()) {
    const prev = byDevice.get(m.device) || {
      device: m.device,
      baseUrl: "",
      hasToken: false,
      hasLive: false,
      hasManifest: false,
      allowRemoteRead: null,
    };
    prev.hasManifest = true;
    prev.exportedAt = m.exportedAt || null;
    if (m.sessionNode && typeof m.sessionNode === "object") {
      prev.allowRemoteRead = m.sessionNode.allowRemoteRead === true;
      if (m.sessionNode.sessionPort && !prev.baseUrl) {
        prev.suggestedPort = m.sessionNode.sessionPort;
      }
    }
    byDevice.set(m.device, prev);
  }
  return [...byDevice.values()].sort((a, b) => a.device.localeCompare(b.device));
}

function sessionPeersViewSafe(list) {
  try {
    return require("./session-peer").sessionPeersView(list);
  } catch {
    return [];
  }
}

function writeManifestFile(dir, manifest) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, localManifestName(manifest.device));
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(manifest, null, 1), "utf8");
  fs.renameSync(tmp, file);
  return file;
}

function readManifestFile(file) {
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!raw || raw.kind !== "doramonitor-mcp-skills") return null;
  return raw;
}

function saveManifestToCache(manifest) {
  if (!manifest || !manifest.device) return;
  writeManifestFile(cacheDir(), manifest);
}

function loadCachedManifests() {
  const out = [];
  try {
    for (const name of fs.readdirSync(cacheDir())) {
      if (!name.endsWith(MANIFEST_SUFFIX)) continue;
      try {
        const m = readManifestFile(path.join(cacheDir(), name));
        if (m) out.push(m);
      } catch {
        /* skip */
      }
    }
  } catch {
    /* no cache */
  }
  return out;
}

function listManifestsInDir(dir, ownDevice) {
  const peers = [];
  if (!dir || !fs.existsSync(dir)) return peers;
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return peers;
  }
  const own = ownDevice ? localManifestName(ownDevice) : null;
  for (const name of names) {
    if (!name.endsWith(MANIFEST_SUFFIX)) continue;
    if (own && name === own) continue;
    try {
      const m = readManifestFile(path.join(dir, name));
      if (m && m.device !== ownDevice) peers.push(m);
    } catch {
      /* skip */
    }
  }
  return peers;
}

/**
 * Best-effort parallel channel: never throws into runSync.
 * Currently writes/reads the shared local sync directory when backend=local.
 */
function syncManifestsWithUsage(settings, usageSyncResult) {
  const result = {
    uploaded: false,
    downloaded: false,
    peers: [],
    error: null,
  };
  try {
    const cfg = settings?.sync || {};
    if (!cfg.enabled) return result;
    const device =
      cfg.deviceName || os.hostname().replace(/[^a-zA-Z0-9_-]/g, "_");
    const manifest = buildLocalManifest(settings);

    if (cfg.backend === "local") {
      const { localDirectory } = require("./sync");
      // localDirectory is not exported — resolve path the same way
      const expanded = String(cfg.local?.path || "").trim();
      if (!expanded) {
        result.error = "local_path_missing";
        return result;
      }
      const home = require("./mcp/util").expandHome(expanded);
      const dir = path.join(path.resolve(home), "ai-usage-monitor");
      try {
        writeManifestFile(dir, manifest);
        result.uploaded = true;
      } catch (err) {
        result.error = String(err.message || err).slice(0, 200);
      }
      try {
        const peers = listManifestsInDir(dir, device);
        for (const p of peers) saveManifestToCache(p);
        result.peers = peers;
        result.downloaded = true;
      } catch (err) {
        result.error = result.error || String(err.message || err).slice(0, 200);
        result.peers = loadCachedManifests().filter((p) => p.device !== device);
      }
      return result;
    }

    // Other backends: still refresh from cache; upload is local-cache only for now.
    saveManifestToCache(manifest);
    result.peers = loadCachedManifests().filter((p) => p.device !== device);
    result.downloaded = result.peers.length > 0;
    if (usageSyncResult && !usageSyncResult.uploaded) {
      result.error = result.error || "manifest_upload_deferred";
    }
    return result;
  } catch (err) {
    result.error = String(err.message || err).slice(0, 200);
    return result;
  }
}

function diffManifests(localManifest, peerManifest) {
  const localMcp = new Map((localManifest?.mcp?.servers || []).map((s) => [s.id, s]));
  const peerMcp = new Map((peerManifest?.mcp?.servers || []).map((s) => [s.id, s]));
  const mcpAdded = [];
  const mcpChanged = [];
  for (const [id, peer] of peerMcp) {
    const local = localMcp.get(id);
    if (!local) mcpAdded.push(peer);
    else if (JSON.stringify(local.apps) !== JSON.stringify(peer.apps)) mcpChanged.push({ id, local, peer });
  }
  const localSkills = new Map((localManifest?.skills?.skills || []).map((s) => [s.directory, s]));
  const peerSkills = new Map((peerManifest?.skills?.skills || []).map((s) => [s.directory, s]));
  const skillsAdded = [];
  const skillsChanged = [];
  for (const [dir, peer] of peerSkills) {
    const local = localSkills.get(dir);
    if (!local) skillsAdded.push(peer);
    else if (JSON.stringify(local.apps) !== JSON.stringify(peer.apps)) {
      skillsChanged.push({ directory: dir, local, peer });
    }
  }
  return {
    device: peerManifest?.device,
    mcpAdded,
    mcpChanged,
    skillsAdded,
    skillsChanged,
    empty:
      !mcpAdded.length &&
      !mcpChanged.length &&
      !skillsAdded.length &&
      !skillsChanged.length,
  };
}

/**
 * Apply peer enable-matrix into local hubs. Does not invent missing skill bodies;
 * MCP specs may contain redacted secrets (user must fill locally).
 */
function applyPeerManifest(peerManifest, { confirm = false } = {}) {
  if (!confirm) {
    const err = new Error("confirm_required");
    err.code = "confirm_required";
    throw err;
  }
  if (!peerManifest || peerManifest.kind !== "doramonitor-mcp-skills") {
    const err = new Error("invalid_manifest");
    err.code = "invalid_manifest";
    throw err;
  }
  const backup = {
    at: new Date().toISOString(),
    mcp: mcpHub.sanitizeForSync(),
    skills: skillsHub.sanitizeForSync(),
  };
  const backupDir = path.join(os.homedir(), ".doramonitor", "backups");
  fs.mkdirSync(backupDir, { recursive: true });
  const backupFile = path.join(
    backupDir,
    `mcp-skills-${Date.now()}-${peerManifest.device}.json`
  );
  fs.writeFileSync(backupFile, JSON.stringify(backup, null, 2), "utf8");

  const mcpResults = [];
  for (const server of peerManifest.mcp?.servers || []) {
    try {
      const spec = { ...(server.server || {}) };
      // Drop redacted placeholders so we don't overwrite real secrets with "***"
      if (spec.env) {
        for (const [k, v] of Object.entries(spec.env)) {
          if (v === "***") delete spec.env[k];
        }
        if (!Object.keys(spec.env).length) delete spec.env;
      }
      if (spec.headers) {
        for (const [k, v] of Object.entries(spec.headers)) {
          if (v === "***") delete spec.headers[k];
        }
        if (!Object.keys(spec.headers).length) delete spec.headers;
      }
      const existing = mcpHub.list().servers.find((s) => s.id === server.id);
      const merged = {
        id: server.id,
        name: server.name || server.id,
        description: server.description || null,
        tags: server.tags || [],
        server: existing ? { ...spec, ...existing.server, ...spec } : spec,
        apps: { ...(existing?.apps || {}), ...(server.apps || {}) },
      };
      // Prefer keeping existing secret-bearing fields when peer only had placeholders
      if (existing?.server?.env) {
        merged.server.env = { ...existing.server.env, ...(merged.server.env || {}) };
      }
      if (existing?.server?.headers) {
        merged.server.headers = {
          ...existing.server.headers,
          ...(merged.server.headers || {}),
        };
      }
      mcpHub.upsert(merged, { apply: true });
      mcpResults.push({ id: server.id, ok: true });
    } catch (err) {
      mcpResults.push({ id: server.id, ok: false, error: String(err.message || err) });
    }
  }

  const skillResults = [];
  const localSkills = new Set(skillsHub.list().skills.map((s) => s.directory));
  for (const skill of peerManifest.skills?.skills || []) {
    if (!localSkills.has(skill.directory)) {
      skillResults.push({
        directory: skill.directory,
        ok: false,
        error: "ssot_missing",
      });
      continue;
    }
    try {
      const existing = skillsHub.list().skills.find((s) => s.directory === skill.directory);
      skillsHub.upsert(
        {
          id: existing.id,
          directory: skill.directory,
          name: existing.name,
          description: existing.description,
          apps: { ...existing.apps, ...(skill.apps || {}) },
        },
        { apply: true }
      );
      skillResults.push({ directory: skill.directory, ok: true });
    } catch (err) {
      skillResults.push({
        directory: skill.directory,
        ok: false,
        error: String(err.message || err),
      });
    }
  }

  return { backupFile, mcpResults, skillResults };
}

module.exports = {
  MANIFEST_SUFFIX,
  buildLocalManifest,
  syncManifestsWithUsage,
  loadCachedManifests,
  diffManifests,
  applyPeerManifest,
  localManifestName,
  saveManifestToCache,
  manifestToMcpList,
  manifestToSkillsList,
  listHubPeerDevices,
};
