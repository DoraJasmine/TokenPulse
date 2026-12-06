"use strict";

/**
 * Local Skills hub — SSOT under ~/.doramonitor/skills + enable matrix.
 * Sync model follows CC Switch (default copy; auto/symlink optional).
 */

const fs = require("fs");
const path = require("path");
const os = require("os");
const { atomicWriteJson, readJsonObject } = require("./mcp/util");
const {
  APP_META,
  emptyApps,
  appSkillsDir,
  agentsSkillsDir,
  defaultSsotDir,
  appPresent,
} = require("./skills/paths");
const { readSkillMeta, listSkillDirs } = require("./skills/parse");
const {
  copyDirRecursive,
  syncSkillToApp,
  removeSkillFromApp,
  pathsAlias,
  isSymlink,
} = require("./skills/sync");

const HUB_VERSION = 1;

function defaultHubPath() {
  return path.join(os.homedir(), ".doramonitor", "skills-hub.json");
}

function safeDirectoryName(name) {
  const dir = String(name || "")
    .trim()
    .replace(/[\\/]+/g, "");
  if (!dir || dir === "." || dir === ".." || dir.includes("..")) return null;
  if (!/^[A-Za-z0-9._@+-][A-Za-z0-9._@+-]{0,127}$/.test(dir)) return null;
  return dir;
}

function createSkillsHub(options = {}) {
  const hubPath = options.hubPath || defaultHubPath();
  const ssotDir = options.ssotDir || defaultSsotDir();
  const syncMethod = options.syncMethod || "copy";

  function emptyStore() {
    return { version: HUB_VERSION, syncMethod, skills: {} };
  }

  function load() {
    if (!fs.existsSync(hubPath)) return emptyStore();
    try {
      return normalizeStore(readJsonObject(hubPath, { missing: emptyStore() }));
    } catch {
      return emptyStore();
    }
  }

  function save(store) {
    const normalized = normalizeStore(store);
    fs.mkdirSync(path.dirname(hubPath), { recursive: true });
    atomicWriteJson(hubPath, normalized);
    return normalized;
  }

  function normalizeStore(raw) {
    const out = emptyStore();
    if (!raw || typeof raw !== "object") return out;
    if (raw.syncMethod === "symlink" || raw.syncMethod === "auto" || raw.syncMethod === "copy") {
      out.syncMethod = raw.syncMethod;
    }
    const skills = raw.skills && typeof raw.skills === "object" ? raw.skills : {};
    for (const [id, entry] of Object.entries(skills)) {
      const skill = normalizeSkill(id, entry);
      if (skill) out.skills[skill.id] = skill;
    }
    return out;
  }

  function normalizeSkill(fallbackId, entry) {
    if (!entry || typeof entry !== "object") return null;
    const directory = safeDirectoryName(entry.directory || fallbackId);
    if (!directory) return null;
    const id = String(entry.id || directory).trim().slice(0, 128) || directory;
    const apps = emptyApps();
    const rawApps = entry.apps && typeof entry.apps === "object" ? entry.apps : {};
    for (const meta of APP_META) apps[meta.id] = rawApps[meta.id] === true;
    return {
      id,
      directory,
      name: String(entry.name || directory).trim().slice(0, 128) || directory,
      description:
        typeof entry.description === "string" ? entry.description.slice(0, 800) : "",
      apps,
    };
  }

  function ssotSkillPath(directory) {
    return path.join(ssotDir, directory);
  }

  function ensureSsot() {
    fs.mkdirSync(ssotDir, { recursive: true });
  }

  function listApps() {
    return APP_META.map((a) => {
      const skillsDir = appSkillsDir(a.id, options);
      return {
        ...a,
        skillsDir,
        present: appPresent(a.id, options),
      };
    });
  }

  function enrich(skill) {
    const dir = ssotSkillPath(skill.directory);
    const meta = fs.existsSync(dir) ? readSkillMeta(dir) : null;
    return {
      ...skill,
      name: meta?.name || skill.name,
      description: meta?.description || skill.description,
      installed: !!(meta && meta.hasSkillMd) || fs.existsSync(dir),
      ssotPath: dir,
    };
  }

  function list() {
    const store = load();
    return {
      apps: listApps(),
      skills: Object.values(store.skills)
        .map(enrich)
        .sort((a, b) => a.directory.localeCompare(b.directory)),
      unmanaged: listUnmanaged(store),
      syncMethod: store.syncMethod,
      ssotDir,
      hubPath,
    };
  }

  function listUnmanaged(store) {
    const managed = new Set(Object.values(store.skills).map((s) => s.directory));
    const seen = new Map();
    const roots = [
      ...listApps().map((a) => ({ appId: a.id, dir: a.skillsDir, present: a.present })),
      { appId: "agents", dir: agentsSkillsDir(options), present: fs.existsSync(agentsSkillsDir(options)) },
    ];
    for (const root of roots) {
      if (!root.present && !fs.existsSync(root.dir)) continue;
      if (pathsAlias(root.dir, ssotDir)) continue;
      for (const full of listSkillDirs(root.dir)) {
        const directory = path.basename(full);
        if (managed.has(directory)) continue;
        // Skip entries that already point at our SSOT (managed via symlink).
        try {
          if (isSymlink(full) && pathsAlias(fs.realpathSync(full), ssotSkillPath(directory))) {
            continue;
          }
        } catch {
          /* keep as unmanaged */
        }
        const key = directory;
        const meta = readSkillMeta(full);
        const prev = seen.get(key);
        if (prev) {
          prev.apps.push(root.appId);
        } else {
          seen.set(key, {
            directory,
            name: meta.name,
            description: meta.description,
            path: full,
            apps: [root.appId],
          });
        }
      }
    }
    return [...seen.values()].sort((a, b) => a.directory.localeCompare(b.directory));
  }

  function importUnmanaged({ directories = null } = {}) {
    const store = load();
    ensureSsot();
    const want = directories ? new Set(directories) : null;
    const unmanaged = listUnmanaged(store);
    let imported = 0;
    for (const item of unmanaged) {
      if (want && !want.has(item.directory)) continue;
      const dest = ssotSkillPath(item.directory);
      if (!fs.existsSync(dest)) {
        copyDirRecursive(item.path, dest);
      }
      const apps = emptyApps();
      for (const appId of item.apps) {
        if (Object.prototype.hasOwnProperty.call(apps, appId)) apps[appId] = true;
      }
      const meta = readSkillMeta(dest);
      store.skills[item.directory] = normalizeSkill(item.directory, {
        id: item.directory,
        directory: item.directory,
        name: meta.name,
        description: meta.description,
        apps,
      });
      imported += 1;
      // Sync enabled apps (copy/link from SSOT)
      applySkill(store, store.skills[item.directory], emptyApps());
    }
    save(store);
    return { imported, ...list() };
  }

  function applySkill(store, skill, previousApps = null) {
    const results = [];
    const prev = previousApps || emptyApps();
    const source = ssotSkillPath(skill.directory);
    const method = store.syncMethod || syncMethod;
    for (const meta of APP_META) {
      const want = skill.apps[meta.id] === true;
      const was = prev[meta.id] === true;
      if (!want && !was) continue;
      const destRoot = appSkillsDir(meta.id, options);
      if (!destRoot) continue;
      if (pathsAlias(destRoot, ssotDir)) {
        results.push({ app: meta.id, ok: false, error: "skills_dir_aliases_ssot" });
        continue;
      }
      if (!appPresent(meta.id, options) && !want) continue;
      if (!appPresent(meta.id, options) && want) {
        results.push({ app: meta.id, ok: true, skipped: true, reason: "app_missing" });
        continue;
      }
      const dest = path.join(destRoot, skill.directory);
      try {
        if (want) {
          const out = syncSkillToApp(source, dest, method);
          results.push({ app: meta.id, ok: true, method: out.method });
        } else {
          removeSkillFromApp(dest);
          results.push({ app: meta.id, ok: true, removed: true });
        }
      } catch (err) {
        results.push({ app: meta.id, ok: false, error: String(err.message || err) });
      }
    }
    return results;
  }

  function upsert(raw, { apply = true } = {}) {
    const store = load();
    ensureSsot();
    const previous = store.skills[raw.id || raw.directory] || null;
    const skill = normalizeSkill(raw.id || raw.directory, raw);
    if (!skill) {
      const err = new Error("invalid_skill");
      err.code = "skill_validation";
      throw err;
    }
    if (!fs.existsSync(ssotSkillPath(skill.directory))) {
      const err = new Error(`Skill not in SSOT: ${skill.directory}`);
      err.code = "ssot_missing";
      throw err;
    }
    store.skills[skill.id] = skill;
    save(store);
    let applyResults = [];
    if (apply) applyResults = applySkill(store, skill, previous ? previous.apps : null);
    return { skill: enrich(skill), applyResults, ...list() };
  }

  function remove(id, { apply = true, deleteSsot = false } = {}) {
    const store = load();
    const previous = store.skills[id];
    if (!previous) {
      const err = new Error("skill_not_found");
      err.code = "skill_not_found";
      throw err;
    }
    delete store.skills[id];
    save(store);
    let applyResults = [];
    if (apply) {
      const ghost = { ...previous, apps: emptyApps() };
      applyResults = applySkill(store, ghost, previous.apps);
    }
    if (deleteSsot) {
      const p = ssotSkillPath(previous.directory);
      if (fs.existsSync(p)) fs.rmSync(p, { recursive: true, force: true });
    }
    return { removed: id, applyResults, ...list() };
  }

  function applyAll() {
    const store = load();
    const forcePrev = emptyApps();
    for (const a of APP_META) forcePrev[a.id] = true;
    const perSkill = {};
    for (const skill of Object.values(store.skills)) {
      perSkill[skill.id] = applySkill(store, skill, forcePrev);
    }
    return { perSkill, ...list() };
  }

  function sanitizeForSync() {
    const store = load();
    return {
      version: HUB_VERSION,
      device: os.hostname(),
      exportedAt: new Date().toISOString(),
      syncMethod: store.syncMethod,
      apps: APP_META.map((a) => a.id),
      skills: Object.values(store.skills)
        .map((s) => ({
          id: s.id,
          directory: s.directory,
          name: s.name,
          description: s.description,
          apps: { ...s.apps },
        }))
        .sort((a, b) => a.directory.localeCompare(b.directory)),
    };
  }

  /** Test/helper: drop a skill folder into SSOT. */
  function stageSkillFromDir(sourceDir, directory = path.basename(sourceDir)) {
    const dir = safeDirectoryName(directory);
    if (!dir) {
      const err = new Error("invalid_directory");
      err.code = "skill_validation";
      throw err;
    }
    ensureSsot();
    const dest = ssotSkillPath(dir);
    copyDirRecursive(sourceDir, dest);
    const meta = readSkillMeta(dest);
    return upsert({
      id: dir,
      directory: dir,
      name: meta.name,
      description: meta.description,
      apps: emptyApps(),
    }, { apply: false });
  }

  return {
    hubPath,
    ssotDir,
    list,
    upsert,
    remove,
    importUnmanaged,
    applyAll,
    sanitizeForSync,
    stageSkillFromDir,
  };
}

const defaultHub = createSkillsHub();

module.exports = {
  HUB_VERSION,
  APP_META,
  createSkillsHub,
  defaultHubPath,
  defaultSsotDir,
  list: (...args) => defaultHub.list(...args),
  upsert: (...args) => defaultHub.upsert(...args),
  remove: (...args) => defaultHub.remove(...args),
  importUnmanaged: (...args) => defaultHub.importUnmanaged(...args),
  applyAll: (...args) => defaultHub.applyAll(...args),
  sanitizeForSync: (...args) => defaultHub.sanitizeForSync(...args),
};
