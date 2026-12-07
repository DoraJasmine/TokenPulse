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
  codexHome,
  appSkillsDir,
  agentsSkillsDir,
  extraGlobalSkillRoots,
  projectSkillRootsForDir,
  defaultSsotDir,
  appPresent,
} = require("./skills/paths");
const {
  readSkillMeta,
  writeSkillMd,
  discoverSkillsInRoot,
} = require("./skills/parse");
const { discoverProjectRoots } = require("./project-discovery");
const { readGeminiPluginStates, isDisabledOrBuiltinPlugin } = require("./tool-roots");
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
  const isCustomHub = options.hubPath !== undefined && options.hubPath !== defaultHubPath();
  const includeProjects =
    options.includeProjects !== undefined ? Boolean(options.includeProjects) : !isCustomHub;
  const includeExtraGlobal =
    options.includeExtraGlobal !== undefined ? Boolean(options.includeExtraGlobal) : !isCustomHub;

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
    const repoOwner =
      typeof entry.repoOwner === "string" && entry.repoOwner.trim()
        ? entry.repoOwner.trim().slice(0, 128)
        : null;
    const repoName =
      typeof entry.repoName === "string" && entry.repoName.trim()
        ? entry.repoName.trim().slice(0, 128)
        : null;
    const source =
      typeof entry.source === "string" && entry.source.trim()
        ? entry.source.trim().slice(0, 200)
        : repoOwner && repoName
          ? `${repoOwner}/${repoName}`
          : "local";
    const readmeUrl =
      typeof entry.readmeUrl === "string" && entry.readmeUrl.trim()
        ? entry.readmeUrl.trim().slice(0, 500)
        : null;
    return {
      id,
      directory,
      name: String(entry.name || directory).trim().slice(0, 128) || directory,
      description:
        typeof entry.description === "string" ? entry.description.slice(0, 800) : "",
      descriptionZh:
        typeof entry.descriptionZh === "string" && entry.descriptionZh.trim()
          ? entry.descriptionZh.trim().slice(0, 800)
          : null,
      descriptionEn:
        typeof entry.descriptionEn === "string" && entry.descriptionEn.trim()
          ? entry.descriptionEn.trim().slice(0, 800)
          : null,
      source,
      repoOwner,
      repoName,
      readmeUrl,
      version:
        typeof entry.version === "string" && entry.version.trim()
          ? entry.version.trim().slice(0, 64)
          : null,
      license:
        typeof entry.license === "string" && entry.license.trim()
          ? entry.license.trim().slice(0, 128)
          : null,
      sharedAgents: entry.sharedAgents === true,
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
    const repoOwner = skill.repoOwner || meta?.repoOwner || null;
    const repoName = skill.repoName || meta?.repoName || null;
    const source =
      skill.source && skill.source !== "local"
        ? skill.source
        : meta?.source && meta.source !== "local"
          ? meta.source
          : repoOwner && repoName
            ? `${repoOwner}/${repoName}`
            : skill.source || "local";
    // Reconcile per-app flags against actual directories on disk so UI never shows stale toggles.
    const liveApps = { ...(skill.apps || emptyApps()) };
    for (const appMeta of APP_META) {
      const destRoot = appSkillsDir(appMeta.id, options);
      if (!destRoot || pathsAlias(destRoot, ssotDir)) continue;
      if (!appPresent(appMeta.id, options)) {
        liveApps[appMeta.id] = false;
        continue;
      }
      const dest = path.join(destRoot, skill.directory);
      liveApps[appMeta.id] = fs.existsSync(dest) || isSymlink(dest);
    }
    return {
      ...skill,
      apps: liveApps,
      scope: "global",
      projectPath: null,
      projectName: null,
      name: meta?.name || skill.name,
      description: meta?.description || skill.description,
      descriptionZh: meta?.descriptionZh || skill.descriptionZh || null,
      descriptionEn: meta?.descriptionEn || skill.descriptionEn || null,
      source,
      repoOwner,
      repoName,
      readmeUrl: skill.readmeUrl || meta?.readmeUrl || null,
      installed: !!(meta && meta.hasSkillMd) || fs.existsSync(dir),
      ssotPath: dir,
    };
  }

  function listProjectRoots() {
    if (!includeProjects) return [];
    return discoverProjectRoots({
      useStore: options.useStore,
      projectRoots: options.projectRoots,
    });
  }

  function codexSystemSkillSet() {
    const sysDir = path.join(codexHome(options), "skills", ".system");
    const names = new Set();
    if (!fs.existsSync(sysDir)) return names;
    try {
      for (const ent of fs.readdirSync(sysDir, { withFileTypes: true })) {
        if (ent.isDirectory()) names.add(ent.name);
      }
    } catch {
      /* ignore */
    }
    return names;
  }

  function isCodexSystemOnlySkill(skill, sysNames) {
    if (!skill || !sysNames.has(skill.directory)) return false;
    if (skill.repoOwner && skill.repoName) return false;
    const sharedDir = path.join(agentsSkillsDir(options), skill.directory);
    if (fs.existsSync(sharedDir)) return false;
    return Object.entries(skill.apps || {}).every(([appId, on]) => !on || appId === "codex");
  }

  function list() {
    const store = load();
    const sysNames = codexSystemSkillSet();
    const skills = Object.values(store.skills)
      .filter((s) => !isCodexSystemOnlySkill(s, sysNames))
      .map(enrich)
      .sort((a, b) => a.directory.localeCompare(b.directory));
    return {
      apps: listApps(),
      skills,
      unmanaged: listUnmanaged(store),
      scopedSkills: discoverScopedSkills(store),
      projects: listProjectRoots(),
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
      for (const found of discoverSkillsInRoot(root.dir, { maxDepth: 4 })) {
        if (found.isNested) continue;
        const directory = found.directory;
        if (managed.has(directory)) continue;
        // Skip entries that already point at our SSOT (managed via symlink).
        try {
          if (isSymlink(found.dir) && pathsAlias(fs.realpathSync(found.dir), ssotSkillPath(directory))) {
            continue;
          }
        } catch {
          /* keep as unmanaged */
        }
        const key = directory;
        const meta = readSkillMeta(found.dir, { filePath: found.filePath, directory });
        const prev = seen.get(key);
        if (prev) {
          if (!prev.apps.includes(root.appId)) prev.apps.push(root.appId);
        } else {
          seen.set(key, {
            directory,
            name: meta.name,
            description: meta.description,
            descriptionZh: meta.descriptionZh || null,
            descriptionEn: meta.descriptionEn || null,
            source: meta.source || "local",
            repoOwner: meta.repoOwner || null,
            repoName: meta.repoName || null,
            version: meta.version || null,
            license: meta.license || null,
            path: found.dir,
            relPath: found.relPath,
            apps: [root.appId],
          });
        }
      }
    }
    return [...seen.values()].sort((a, b) => a.directory.localeCompare(b.directory));
  }

  function discoverScopedSkills(store) {
    const out = [];
    const seenKeys = new Set();
    const pushEntry = (item) => {
      if (seenKeys.has(item.id)) return;
      seenKeys.add(item.id);
      out.push(item);
    };

    // 1. Nested sub-skills inside SSOT skills (e.g. kubai-icons/styles/duotone)
    for (const skill of Object.values(store.skills)) {
      const parentDir = ssotSkillPath(skill.directory);
      if (!fs.existsSync(parentDir)) continue;
      const nested = discoverSkillsInRoot(parentDir, { maxDepth: 3, requireSkillMd: true });
      for (const sub of nested) {
        const meta = readSkillMeta(sub.dir, { filePath: sub.filePath, directory: path.basename(sub.dir) });
        pushEntry({
          id: `nested::${skill.directory}::${sub.relPath}`,
          directory: path.basename(sub.dir),
          nestedId: `${skill.directory}--${sub.relPath.replace(/[\\/]+/g, "--")}`,
          name: meta.name,
          description: meta.description,
          descriptionZh: meta.descriptionZh || null,
          descriptionEn: meta.descriptionEn || null,
          source: meta.source && meta.source !== "local" ? meta.source : skill.source || "local",
          repoOwner: meta.repoOwner || skill.repoOwner || null,
          repoName: meta.repoName || skill.repoName || null,
          readmeUrl: meta.readmeUrl || skill.readmeUrl || null,
          version: meta.version || null,
          license: meta.license || null,
          scope: "global",
          kind: "nested",
          parentDirectory: skill.directory,
          parentName: skill.name || skill.directory,
          relPath: sub.relPath,
          appId: null,
          apps: { ...skill.apps },
          projectPath: null,
          projectName: null,
          sourcePath: sub.dir,
          readOnly: true,
        });
      }
    }

    // 2. User-installed plugin & slash-command skill roots (built-in agent skills excluded)
    if (includeExtraGlobal) {
      for (const root of extraGlobalSkillRoots(options)) {
        if (!fs.existsSync(root.dir)) continue;
        const pluginStates =
          root.scope === "plugin" && root.appId === "antigravity"
            ? readGeminiPluginStates(root.dir)
            : null;
        const foundList = discoverSkillsInRoot(root.dir, {
          maxDepth: root.maxDepth ?? 3,
          requireSkillMd: root.requireSkillMd !== false,
          includeCommands: root.includeCommands === true,
        });
        for (const found of foundList) {
          if (pluginStates) {
            const topDir = String(found.relPath || "").split(/[\\/]/)[0];
            if (topDir && isDisabledOrBuiltinPlugin(root.dir, topDir, pluginStates)) continue;
          }
          const meta = readSkillMeta(found.dir, {
            filePath: found.filePath,
            directory: found.directory,
          });
          const id = `${root.kind}::${root.appId}::${found.relPath}`;
          pushEntry({
            id,
            directory: path.basename(found.filePath && found.kind === "command" ? found.directory : found.dir),
            name: meta.name,
            description: meta.description,
            descriptionZh: meta.descriptionZh || null,
            descriptionEn: meta.descriptionEn || null,
            source: meta.source || "local",
            repoOwner: meta.repoOwner || null,
            repoName: meta.repoName || null,
            readmeUrl: meta.readmeUrl || null,
            version: meta.version || null,
            license: meta.license || null,
            scope: root.scope,
            kind: found.isNested ? "nested" : root.kind,
            parentDirectory: found.parentDirectory || null,
            sourceLabel: root.sourceLabel || null,
            relPath: found.relPath,
            appId: root.appId,
            apps: { [root.appId]: true },
            projectPath: null,
            projectName: null,
            sourcePath: found.filePath && found.kind === "command" ? found.filePath : found.dir,
            readOnly: true,
          });
        }
      }
    }

    // 3. Project-level skill roots across discovered workspaces
    if (includeProjects) {
      const projects = discoverProjectRoots({
        useStore: options.useStore,
        projectRoots: options.projectRoots,
      });
      for (const proj of projects) {
        const roots = projectSkillRootsForDir(proj.path);
        const bySkillInProj = new Map();
        for (const root of roots) {
          if (!fs.existsSync(root.dir)) continue;
          const foundList = discoverSkillsInRoot(root.dir, {
            maxDepth: 4,
            requireSkillMd: true,
            includeCommands: root.includeCommands === true,
          });
          for (const found of foundList) {
            const meta = readSkillMeta(found.dir, {
              filePath: found.filePath,
              directory: found.directory,
            });
            const groupKey = `${proj.path}::${found.directory}`;
            const existing = bySkillInProj.get(groupKey);
            if (existing) {
              if (Object.prototype.hasOwnProperty.call(existing.apps, root.appId)) {
                existing.apps[root.appId] = true;
              }
              if (root.appId === "agents") existing.sharedAgents = true;
              if (!existing.appIds.includes(root.appId)) existing.appIds.push(root.appId);
              if (found.dir && !existing.sourcePaths.includes(found.dir)) {
                existing.sourcePaths.push(found.dir);
              }
              if (!existing.descriptionZh && meta.descriptionZh) {
                existing.descriptionZh = meta.descriptionZh;
              }
              if (!existing.descriptionEn && meta.descriptionEn) {
                existing.descriptionEn = meta.descriptionEn;
              }
              continue;
            }
            const appsMap = emptyApps();
            if (Object.prototype.hasOwnProperty.call(appsMap, root.appId)) {
              appsMap[root.appId] = true;
            }
            const dirName = path.basename(
              found.filePath && found.kind === "command" ? found.directory : found.dir
            );
            const itemKind = found.isNested ? "nested" : found.kind;
            const item = {
              id: `project::${proj.path}::${found.directory}`,
              directory: dirName,
              name: meta.name,
              description: meta.description,
              descriptionZh: meta.descriptionZh || null,
              descriptionEn: meta.descriptionEn || null,
              source: meta.source || "local",
              repoOwner: meta.repoOwner || null,
              repoName: meta.repoName || null,
              readmeUrl: meta.readmeUrl || null,
              version: meta.version || null,
              license: meta.license || null,
              scope: "project",
              kind: itemKind,
              parentDirectory: found.parentDirectory || null,
              relPath: found.relPath,
              sharedAgents: root.appId === "agents",
              appId: root.appId,
              appIds: [root.appId],
              apps: appsMap,
              projectPath: proj.path,
              projectName: proj.name,
              sourcePath: found.filePath && found.kind === "command" ? found.filePath : found.dir,
              sourcePaths: [found.dir],
              readOnly: itemKind !== "skill",
            };
            bySkillInProj.set(groupKey, item);
            pushEntry(item);
          }
        }
      }
    }

    return out.sort((a, b) => {
      const sOrder = { project: 0, global: 1, plugin: 2, builtin: 3 };
      const diff = (sOrder[a.scope] ?? 9) - (sOrder[b.scope] ?? 9);
      if (diff !== 0) return diff;
      return `${a.projectName || ""}/${a.name || a.directory}`.localeCompare(
        `${b.projectName || ""}/${b.name || b.directory}`
      );
    });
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
      // If discovered via universal ~/.agents/skills, check which installed apps also have it.
      const sharedAgents = item.apps.includes("agents");
      if (sharedAgents) {
        for (const appMeta of APP_META) {
          const appDir = appSkillsDir(appMeta.id, options);
          if (appDir && fs.existsSync(path.join(appDir, item.directory))) {
            apps[appMeta.id] = true;
          }
        }
      }
      const meta = readSkillMeta(dest);
      store.skills[item.directory] = normalizeSkill(item.directory, {
        id: item.directory,
        directory: item.directory,
        name: meta.name,
        description: meta.description,
        descriptionZh: meta.descriptionZh || null,
        descriptionEn: meta.descriptionEn || null,
        source: meta.source || "local",
        repoOwner: meta.repoOwner || null,
        repoName: meta.repoName || null,
        readmeUrl: meta.readmeUrl || null,
        version: meta.version || null,
        license: meta.license || null,
        sharedAgents,
        apps,
      });
      imported += 1;
      // Sync enabled apps (copy/link from SSOT)
      applySkill(store, store.skills[item.directory], emptyApps());
    }
    save(store);
    return { imported, ...list() };
  }

  function installToProject({ directory, projectPath, appId = "agents" } = {}) {
    const dirName = safeDirectoryName(directory);
    if (!dirName) {
      const err = new Error("invalid_directory");
      err.code = "skill_validation";
      throw err;
    }
    const proj = String(projectPath || "").trim();
    if (!proj || !fs.existsSync(proj) || !fs.statSync(proj).isDirectory()) {
      const err = new Error("invalid_project_path");
      err.code = "skill_validation";
      throw err;
    }
    const src = ssotSkillPath(dirName);
    if (!fs.existsSync(src)) {
      const err = new Error(`Skill not in SSOT: ${dirName}`);
      err.code = "ssot_missing";
      throw err;
    }
    const roots = projectSkillRootsForDir(proj);
    const targetRoot = (roots.find((r) => r.appId === appId) || roots[0]).dir;
    const dest = path.join(targetRoot, dirName);
    const out = syncSkillToApp(src, dest, load().syncMethod || syncMethod);
    return { ok: true, dest, method: out.method, ...list() };
  }

  function applySkill(store, skill, previousApps = null) {
    const results = [];
    const prev = previousApps || emptyApps();
    const source = ssotSkillPath(skill.directory);
    const method = store.syncMethod || syncMethod;
    for (const meta of APP_META) {
      const want = skill.apps[meta.id] === true;
      const was = prev[meta.id] === true;
      const destRoot = appSkillsDir(meta.id, options);
      if (!destRoot) continue;
      if (pathsAlias(destRoot, ssotDir)) {
        if (want || was) results.push({ app: meta.id, ok: false, error: "skills_dir_aliases_ssot" });
        continue;
      }
      const dest = path.join(destRoot, skill.directory);
      const existsOnDisk = fs.existsSync(dest) || isSymlink(dest);
      if (!want && !was && !existsOnDisk) continue;
      if (!appPresent(meta.id, options) && !want) continue;
      if (!appPresent(meta.id, options) && want) {
        results.push({ app: meta.id, ok: true, skipped: true, reason: "app_missing" });
        continue;
      }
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

  function upsertProjectSkill(raw, { createIfMissing = false } = {}) {
    const projectPath = String(raw.projectPath || "").trim();
    if (!projectPath || !fs.existsSync(projectPath) || !fs.statSync(projectPath).isDirectory()) {
      const err = new Error("invalid_project_path");
      err.code = "skill_validation";
      throw err;
    }
    const dirName = safeDirectoryName(raw.directory || raw.id);
    if (!dirName) {
      const err = new Error("invalid_skill");
      err.code = "skill_validation";
      throw err;
    }
    const roots = projectSkillRootsForDir(projectPath);
    const agentsSkillDir = path.join(projectPath, ".agents", "skills", dirName);
    let canonicalSrc = fs.existsSync(agentsSkillDir) ? agentsSkillDir : null;
    if (!canonicalSrc) {
      for (const r of roots) {
        if (r.includeCommands) continue;
        const cand = path.join(r.dir, dirName);
        if (fs.existsSync(cand)) {
          canonicalSrc = cand;
          break;
        }
      }
    }
    if (!canonicalSrc) {
      if (!createIfMissing && raw.createIfMissing !== true) {
        const err = new Error(`Skill not found in project: ${dirName}`);
        err.code = "ssot_missing";
        throw err;
      }
      writeSkillMd(agentsSkillDir, {
        name: raw.name || dirName,
        description: raw.description || "",
      });
      canonicalSrc = agentsSkillDir;
    } else if (raw.name != null || raw.description != null) {
      writeSkillMd(canonicalSrc, {
        name: raw.name || dirName,
        description: raw.description || "",
      });
    }

    // Ensure removing all app copies keeps canonical copy in .agents/skills so project skill isn't lost.
    const wantApps = raw.apps && typeof raw.apps === "object" ? raw.apps : {};
    const anyAppWanted = APP_META.some((a) => wantApps[a.id] === true);
    if (!anyAppWanted && !fs.existsSync(agentsSkillDir) && canonicalSrc !== agentsSkillDir) {
      copyDirRecursive(canonicalSrc, agentsSkillDir);
      canonicalSrc = agentsSkillDir;
    }

    const method = load().syncMethod || syncMethod;
    const applyResults = [];
    for (const a of APP_META) {
      const rootEntry = roots.find((r) => r.appId === a.id && !r.includeCommands);
      if (!rootEntry) continue;
      const dest = path.join(rootEntry.dir, dirName);
      const want = wantApps[a.id] === true;
      const has = fs.existsSync(dest) || isSymlink(dest);
      if (!want && !has) continue;
      try {
        if (want) {
          if (pathsAlias(canonicalSrc, dest)) {
            if (raw.name != null || raw.description != null) {
              writeSkillMd(dest, { name: raw.name || dirName, description: raw.description || "" });
            }
            applyResults.push({ app: a.id, ok: true, method: "in-place" });
          } else {
            const out = syncSkillToApp(canonicalSrc, dest, method);
            applyResults.push({ app: a.id, ok: true, method: out.method });
          }
        } else {
          removeSkillFromApp(dest);
          applyResults.push({ app: a.id, ok: true, removed: true });
        }
      } catch (err) {
        applyResults.push({ app: a.id, ok: false, error: String(err.message || err) });
      }
    }

    return { applyResults, ...list() };
  }

  function removeProjectSkill({ projectPath, directory }) {
    const dirName = safeDirectoryName(directory);
    if (!projectPath || !dirName || !fs.existsSync(projectPath)) {
      const err = new Error("skill_not_found");
      err.code = "skill_not_found";
      throw err;
    }
    const roots = projectSkillRootsForDir(projectPath);
    const applyResults = [];
    for (const r of roots) {
      if (r.includeCommands) continue;
      const target = path.join(r.dir, dirName);
      if (fs.existsSync(target) || isSymlink(target)) {
        removeSkillFromApp(target);
        applyResults.push({ app: r.appId, ok: true, removed: true });
      }
    }
    if (!applyResults.length) {
      const err = new Error("skill_not_found");
      err.code = "skill_not_found";
      throw err;
    }
    return { removed: dirName, scope: "project", projectPath, applyResults, ...list() };
  }

  function upsert(raw, { apply = true, createIfMissing = false, scope = null, projectPath = null } = {}) {
    const effScope = raw?.scope || scope || "global";
    const effProj = raw?.projectPath || projectPath || null;
    if (effScope === "project") {
      return upsertProjectSkill({ ...raw, scope: "project", projectPath: effProj }, { createIfMissing });
    }
    const store = load();
    ensureSsot();
    const previous = store.skills[raw.id || raw.directory] || store.skills[raw.directory] || null;
    const skill = normalizeSkill(raw.id || raw.directory, raw);
    if (!skill) {
      const err = new Error("invalid_skill");
      err.code = "skill_validation";
      throw err;
    }
    const dest = ssotSkillPath(skill.directory);
    if (!fs.existsSync(dest)) {
      if (!createIfMissing && raw.createIfMissing !== true) {
        const err = new Error(`Skill not in SSOT: ${skill.directory}`);
        err.code = "ssot_missing";
        throw err;
      }
      writeSkillMd(dest, { name: skill.name, description: skill.description });
    } else if (raw.name != null || raw.description != null) {
      writeSkillMd(dest, { name: skill.name, description: skill.description });
    }
    store.skills[skill.id] = skill;
    save(store);
    let applyResults = [];
    if (apply) applyResults = applySkill(store, skill, previous ? previous.apps : null);
    return { skill: enrich(skill), applyResults, ...list() };
  }

  function setSyncMethod(method) {
    const store = load();
    if (method === "symlink" || method === "auto" || method === "copy") {
      store.syncMethod = method;
      save(store);
    }
    return list();
  }

  function remove(id, { apply = true, deleteSsot = false, scope = "global", projectPath = null, directory = null } = {}) {
    if (scope === "project") {
      return removeProjectSkill({ projectPath, directory: directory || id });
    }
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
    const scopedSkills = discoverScopedSkills(store).map((s) => ({
      id: s.id,
      directory: s.directory,
      name: s.name,
      description: s.description,
      descriptionZh: s.descriptionZh || null,
      descriptionEn: s.descriptionEn || null,
      source: s.source || "local",
      repoOwner: s.repoOwner || null,
      repoName: s.repoName || null,
      readmeUrl: s.readmeUrl || null,
      version: s.version || null,
      license: s.license || null,
      scope: s.scope,
      kind: s.kind,
      parentDirectory: s.parentDirectory || null,
      parentName: s.parentName || null,
      sourceLabel: s.sourceLabel || null,
      projectName: s.projectName || null,
      appId: s.appId || null,
      apps: { ...(s.apps || {}) },
    }));
    return {
      version: HUB_VERSION,
      device: os.hostname(),
      exportedAt: new Date().toISOString(),
      syncMethod: store.syncMethod,
      apps: APP_META.map((a) => a.id),
      skills: Object.values(store.skills)
        .map((s) => {
          const enriched = enrich(s);
          return {
            id: enriched.id,
            directory: enriched.directory,
            name: enriched.name,
            description: enriched.description,
            descriptionZh: enriched.descriptionZh || null,
            descriptionEn: enriched.descriptionEn || null,
            source: enriched.source || "local",
            repoOwner: enriched.repoOwner || null,
            repoName: enriched.repoName || null,
            readmeUrl: enriched.readmeUrl || null,
            version: enriched.version || null,
            license: enriched.license || null,
            sharedAgents: enriched.sharedAgents === true,
            apps: { ...enriched.apps },
          };
        })
        .sort((a, b) => a.directory.localeCompare(b.directory)),
      scopedSkills,
    };
  }

  /** Import an existing skill folder into SSOT (public; used by API + tests). */
  function importFromPath(sourceDir, { directory = null, apps = null, apply = false } = {}) {
    const src = path.resolve(String(sourceDir || ""));
    if (!src || !fs.existsSync(src) || !fs.statSync(src).isDirectory()) {
      const err = new Error("invalid_source_dir");
      err.code = "skill_validation";
      throw err;
    }
    const dir = safeDirectoryName(directory || path.basename(src));
    if (!dir) {
      const err = new Error("invalid_directory");
      err.code = "skill_validation";
      throw err;
    }
    ensureSsot();
    const dest = ssotSkillPath(dir);
    if (path.resolve(dest) !== src) {
      copyDirRecursive(src, dest);
    }
    const meta = readSkillMeta(dest);
    const appFlags = emptyApps();
    if (apps && typeof apps === "object") {
      for (const metaApp of APP_META) {
        if (apps[metaApp.id] === true) appFlags[metaApp.id] = true;
      }
    }
    return upsert(
      {
        id: dir,
        directory: dir,
        name: meta.name,
        description: meta.description,
        descriptionZh: meta.descriptionZh || null,
        descriptionEn: meta.descriptionEn || null,
        source: meta.source || "local",
        repoOwner: meta.repoOwner || null,
        repoName: meta.repoName || null,
        readmeUrl: meta.readmeUrl || null,
        apps: appFlags,
      },
      { apply, createIfMissing: false }
    );
  }

  /** @deprecated alias — prefer importFromPath */
  function stageSkillFromDir(sourceDir, directory = path.basename(sourceDir)) {
    return importFromPath(sourceDir, { directory, apply: false });
  }

  function ensureInitialized() {
    if (fs.existsSync(hubPath)) return null;
    return importUnmanaged();
  }

  return {
    hubPath,
    ssotDir,
    list,
    upsert,
    remove,
    importUnmanaged,
    installToProject,
    ensureInitialized,
    importFromPath,
    setSyncMethod,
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
  installToProject: (...args) => defaultHub.installToProject(...args),
  ensureInitialized: (...args) => defaultHub.ensureInitialized(...args),
  importFromPath: (...args) => defaultHub.importFromPath(...args),
  setSyncMethod: (...args) => defaultHub.setSyncMethod(...args),
  applyAll: (...args) => defaultHub.applyAll(...args),
  sanitizeForSync: (...args) => defaultHub.sanitizeForSync(...args),
  stageSkillFromDir: (...args) => defaultHub.stageSkillFromDir(...args),
};
