"use strict";

/**
 * Sanitized MCP/Skills manifests alongside usage sync (ASV-style config boundary).
 * Secrets stay local; peer files are discovery-only until the user confirms apply.
 */

const fs = require("fs");
const path = require("path");
const os = require("os");
const { execFileSync } = require("child_process");
const mcpHub = require("./mcp-hub");
const skillsHub = require("./skills-hub");
const { APP_META: SKILLS_APP_META } = require("./skills/paths");
const { sessionNodeAdvertisement } = require("./session-peer");
const whichOptional = require("./which-optional");

const MANIFEST_SUFFIX = ".mcp-skills.json";
const MCP_APP_LABELS = new Map(mcpHub.APP_META.map((a) => [a.id, a.label]));
const SKILLS_APP_LABELS = new Map(SKILLS_APP_META.map((a) => [a.id, a.label]));

function cacheDir() {
  return path.join(os.homedir(), ".doramonitor", "peer-config");
}

function localManifestName(device) {
  return `${String(device).replace(/[^a-zA-Z0-9_-]/g, "_")}${MANIFEST_SUFFIX}`;
}

function ownDeviceName(settings) {
  const configured = String(settings?.sync?.deviceName || "").trim();
  if (configured) return configured;
  return os.hostname().replace(/[^a-zA-Z0-9_-]/g, "_");
}

function isOwnDevice(device, settings) {
  const d = String(device || "").trim();
  if (!d) return false;
  const own = ownDeviceName(settings);
  if (d === own || localManifestName(d) === localManifestName(own)) return true;
  if (!String(settings?.sync?.deviceName || "").trim() && d === os.hostname()) return true;
  return false;
}

function buildLocalManifest(settings, { port = null } = {}) {
  const device = ownDeviceName(settings);
  const advertiseSessionNode = settings?.sync?.privacy?.advertiseSessionNode !== false;
  return {
    kind: "doramonitor-mcp-skills",
    version: 1,
    device,
    exportedAt: new Date().toISOString(),
    mcp: mcpHub.sanitizeForSync(),
    skills: skillsHub.sanitizeForSync(),
    // Sync ad: port + allowRemoteRead only — never the token.
    sessionNode: advertiseSessionNode
      ? sessionNodeAdvertisement(settings, { port })
      : { sessionPort: null, allowRemoteRead: false, allowRemoteConfigWrite: false, advertised: false },
  };
}

/** Shape a cached peer MCP sanitize blob into the same list() shape the UI expects. */
function manifestToMcpList(peerManifest) {
  const mcp = peerManifest?.mcp || {};
  const appIds = Array.isArray(mcp.apps) ? mcp.apps : [];
  return {
    apps: appIds.map((id) => ({
      id,
      label: MCP_APP_LABELS.get(id) || id,
      present: true,
      livePath: null,
    })),
    servers: Array.isArray(mcp.servers) ? mcp.servers : [],
    scopedServers: Array.isArray(mcp.scopedServers) ? mcp.scopedServers : [],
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
      label: SKILLS_APP_LABELS.get(id) || id,
      present: true,
      skillsDir: null,
    })),
    skills: Array.isArray(skills.skills) ? skills.skills : [],
    scopedSkills: Array.isArray(skills.scopedSkills) ? skills.scopedSkills : [],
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

/** Merge sessionPeers + cached manifests + known usage peers for hub / sessions device pickers. */
function listHubPeerDevices(settings) {
  const configured = sessionPeersViewSafe(settings?.sessionPeers);
  const byDevice = new Map();
  const ensure = (device) => {
    if (!byDevice.has(device)) {
      byDevice.set(device, {
        device,
        baseUrl: "",
        hasToken: false,
        hasLive: false,
        hasManifest: false,
        hasUsageSync: false,
        allowRemoteRead: null,
      });
    }
    return byDevice.get(device);
  };

  for (const p of configured) {
    if (isOwnDevice(p.device, settings)) continue;
    const prev = ensure(p.device);
    prev.baseUrl = p.baseUrl;
    prev.hasToken = p.hasToken;
    prev.hasLive = Boolean(p.baseUrl);
  }
  for (const m of loadCachedManifests(settings)) {
    if (isOwnDevice(m.device, settings)) continue;
    const prev = ensure(m.device);
    prev.hasManifest = true;
    prev.exportedAt = m.exportedAt || null;
    if (m.sessionNode && typeof m.sessionNode === "object") {
      prev.allowRemoteRead = m.sessionNode.allowRemoteRead === true;
      if (m.sessionNode.sessionPort && !prev.baseUrl) {
        prev.suggestedPort = m.sessionNode.sessionPort;
      }
    }
  }
  try {
    const { readSyncState, loadCachedPeers } = require("./sync");
    const state = readSyncState();
    const known = new Set([
      ...(Array.isArray(state?.peerNames) ? state.peerNames : []),
      ...(loadCachedPeers() || []).map((p) => p?.device),
    ]);
    for (const dev of known) {
      if (!dev || isOwnDevice(dev, settings)) continue;
      ensure(String(dev)).hasUsageSync = true;
    }
  } catch {
    /* sync state optional */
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

function removeCachedManifestForDevice(device) {
  if (!device) return;
  try {
    const file = path.join(cacheDir(), localManifestName(device));
    if (fs.existsSync(file)) fs.rmSync(file, { force: true });
  } catch {
    /* ignore */
  }
}

function loadCachedManifests(settings = null) {
  const out = [];
  try {
    for (const name of fs.readdirSync(cacheDir())) {
      if (!name.endsWith(MANIFEST_SUFFIX)) continue;
      try {
        const m = readManifestFile(path.join(cacheDir(), name));
        if (!m) continue;
        if (settings && typeof settings === "object" && isOwnDevice(m.device, settings)) continue;
        if (typeof settings === "string" && m.device === settings) continue;
        out.push(m);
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

async function syncManifestsViaWebdav(settings, cfg, device, manifest, { skipUpload = false } = {}) {
  const result = { uploaded: false, uploadSkipped: skipUpload, downloaded: false, peers: [], error: null };
  const { webdavRequest, REMOTE_DIR } = require("./sync");
  const fileName = localManifestName(device);
  if (!skipUpload) {
    try {
      const mk = await webdavRequest(cfg, "MKCOL", REMOTE_DIR);
      if (mk.status && ![201, 204, 405].includes(mk.status)) {
        result.error = `webdav mkcol ${mk.status}`;
      } else {
        const put = await webdavRequest(
          cfg,
          "PUT",
          `${REMOTE_DIR}/${fileName}`,
          JSON.stringify(manifest, null, 1)
        );
        if (put.status && [200, 201, 204].includes(put.status)) {
          result.uploaded = true;
        } else {
          result.error = `webdav put ${put.status || put.error || "failed"}`;
        }
      }
    } catch (err) {
      result.error = String(err.message || err).slice(0, 200);
    }
  }

  try {
    const propfind = await webdavRequest(
      cfg,
      "PROPFIND",
      REMOTE_DIR,
      '<?xml version="1.0"?><propfind xmlns="DAV:"><prop><resourcetype/></prop></propfind>'
    );
    if (!propfind.status || ![200, 207].includes(propfind.status)) {
      result.error = result.error || `webdav propfind ${propfind.status || propfind.error || "failed"}`;
      result.peers = loadCachedManifests(settings);
      return result;
    }
    const names = [
      ...new Set(
        [...String(propfind.text || "").matchAll(/<D?:?href[^>]*>([^<]+)<\/D?:?href>/gi)]
          .map((m) => {
            try {
              return decodeURIComponent(m[1] || "");
            } catch {
              return m[1] || "";
            }
          })
          .map((href) => href.split("/").filter(Boolean).pop())
          .filter((n) => n && n.endsWith(MANIFEST_SUFFIX))
      ),
    ];
    const peers = [];
    for (const name of names) {
      if (name === fileName) continue;
      const get = await webdavRequest(cfg, "GET", `${REMOTE_DIR}/${name}`);
      if (get.status !== 200) continue;
      try {
        const parsed = JSON.parse(get.text);
        if (!parsed || parsed.kind !== "doramonitor-mcp-skills") continue;
        if (isOwnDevice(parsed.device, settings)) continue;
        saveManifestToCache(parsed);
        peers.push(parsed);
      } catch {
        /* skip broken peer manifest */
      }
    }
    result.peers = peers;
    result.downloaded = true;
  } catch (err) {
    result.error = result.error || String(err.message || err).slice(0, 200);
    result.peers = loadCachedManifests(settings);
  }
  return result;
}

async function syncManifestsViaSsh(settings, cfg, device, manifest, { skipUpload = false } = {}) {
  const result = { uploaded: false, uploadSkipped: skipUpload, downloaded: false, peers: [], error: null };
  const { sshRemote, sshBaseArgs, resolveRemoteBase, REMOTE_DIR } = require("./sync");
  const sshCfg = cfg.ssh || {};
  const host = sshRemote(sshCfg);
  const ssh = whichOptional("ssh");
  const scp = whichOptional("scp");
  if (!host || !ssh || !scp) {
    result.error = !host ? "ssh host not configured" : "ssh/scp not installed";
    result.peers = loadCachedManifests(settings);
    return result;
  }
  const base = resolveRemoteBase(sshCfg, host);
  const remoteDir = `${base}/${REMOTE_DIR}`;
  const fileName = localManifestName(device);
  if (!skipUpload) {
    const tmpUp = path.join(os.tmpdir(), `dora-manifest-${process.pid}.json`);
    try {
      execFileSync(ssh, [...sshBaseArgs(sshCfg), host, `mkdir -p ${remoteDir}`], { timeout: 30000 });
      fs.writeFileSync(tmpUp, JSON.stringify(manifest, null, 1), "utf8");
      execFileSync(scp, [...sshBaseArgs(sshCfg), tmpUp, `${host}:${remoteDir}/${fileName}`], {
        timeout: 60000,
      });
      result.uploaded = true;
    } catch (err) {
      result.error = String(err.message || err).slice(0, 200);
    } finally {
      try {
        fs.rmSync(tmpUp, { force: true });
      } catch {
        /* ignore */
      }
    }
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dora-manifest-peers-"));
  try {
    const listing = execFileSync(
      ssh,
      [...sshBaseArgs(sshCfg), host, `ls -1 ${remoteDir}/*${MANIFEST_SUFFIX} 2>/dev/null || true`],
      { encoding: "utf8", timeout: 30000 }
    );
    const files = listing.split("\n").map((s) => s.trim()).filter(Boolean);
    const peers = [];
    for (const remotePath of files) {
      const name = path.basename(remotePath);
      if (name === fileName) continue;
      const localPath = path.join(tmpDir, name);
      try {
        execFileSync(scp, [...sshBaseArgs(sshCfg), `${host}:${remotePath}`, localPath], { timeout: 60000 });
        const parsed = readManifestFile(localPath);
        if (!parsed || isOwnDevice(parsed.device, settings)) continue;
        saveManifestToCache(parsed);
        peers.push(parsed);
      } catch {
        /* skip */
      }
    }
    result.peers = peers;
    result.downloaded = true;
  } catch (err) {
    result.error = result.error || String(err.message || err).slice(0, 200);
    result.peers = loadCachedManifests(settings);
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  return result;
}

/**
 * Best-effort parallel channel: never throws into runSync.
 * Synchronous for backend=local (preserves sync test callers); async for webdav/ssh.
 */
function syncManifestsWithUsage(settings, _usageSyncResult) {
  const skipUpload = settings?.sync?.privacy?.shareConfigManifest === false;
  const result = {
    uploaded: false,
    uploadSkipped: skipUpload,
    downloaded: false,
    peers: [],
    error: null,
  };
  try {
    const cfg = settings?.sync || {};
    if (!cfg.enabled) return result;
    const device = ownDeviceName(settings);
    removeCachedManifestForDevice(device);
    const manifest = skipUpload ? null : buildLocalManifest(settings);

    if (cfg.backend === "local") {
      const expanded = String(cfg.local?.path || "").trim();
      if (!expanded) {
        result.error = "local_path_missing";
        return result;
      }
      const home = require("./mcp/util").expandHome(expanded);
      if (!path.isAbsolute(home)) {
        result.error = "local_path_must_be_absolute";
        return result;
      }
      const dir = path.join(path.resolve(home), "ai-usage-monitor");
      if (!skipUpload) {
        try {
          writeManifestFile(dir, manifest);
          result.uploaded = true;
        } catch (err) {
          result.error = String(err.message || err).slice(0, 200);
        }
      }
      try {
        const peers = listManifestsInDir(dir, device).filter((p) => !isOwnDevice(p.device, settings));
        for (const p of peers) saveManifestToCache(p);
        result.peers = peers;
        result.downloaded = true;
      } catch (err) {
        result.error = result.error || String(err.message || err).slice(0, 200);
        result.peers = loadCachedManifests(settings);
      }
      return result;
    }

    if (cfg.backend === "webdav") {
      return syncManifestsViaWebdav(settings, cfg, device, manifest, { skipUpload });
    }

    if (cfg.backend === "ssh") {
      return syncManifestsViaSsh(settings, cfg, device, manifest, { skipUpload });
    }

    result.peers = loadCachedManifests(settings);
    result.downloaded = result.peers.length > 0;
    result.error = `unknown_backend:${cfg.backend || "none"}`;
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
      // Same rule for credential flags: `--api-key ***` must not overwrite the
      // local value (it would break the server on the next apply).
      if (Array.isArray(spec.args)) {
        const kept = [];
        for (let i = 0; i < spec.args.length; i += 1) {
          const arg = spec.args[i];
          const next = spec.args[i + 1];
          if (next === "***") {
            i += 1; // drop the flag and its placeholder
            continue;
          }
          if (typeof arg === "string" && arg.endsWith("=***")) continue;
          kept.push(arg);
        }
        spec.args = kept;
      }
      if (typeof spec.url === "string" && spec.url.includes("***")) {
        // A partially redacted URL is unusable — fall back to the local one.
        delete spec.url;
      }
      for (const key of ["serverUrl", "httpUrl"]) {
        if (typeof spec[key] === "string" && spec[key].includes("***")) delete spec[key];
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
