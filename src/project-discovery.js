"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const store = require("./store");
const { normalizeProjectPath, baseName } = require("./session-sources/meta-util");

/**
 * Discover existing local project directories from DoraMonitor's workspace store
 * plus optional caller-supplied roots. Pure read-only filesystem checks.
 */
function discoverProjectRoots(options = {}) {
  const seen = new Set();
  const roots = [];

  const homeNorm = normalizeProjectPath(os.homedir()) || path.resolve(os.homedir());
  const homeKey = process.platform === "win32" ? homeNorm.toLowerCase() : homeNorm;

  const add = (rawPath) => {
    const raw = String(rawPath || "").trim();
    if (!raw) return;
    // Skip UNC paths on Windows when probing local projects to avoid slow SMB timeouts.
    if (raw.startsWith("\\\\")) return;
    const norm = normalizeProjectPath(raw) || path.resolve(raw);
    const dedupKey = process.platform === "win32" ? norm.toLowerCase() : norm;
    if (dedupKey === homeKey) return;
    if (seen.has(dedupKey)) return;
    try {
      if (!fs.existsSync(norm) || !fs.statSync(norm).isDirectory()) return;
    } catch {
      return;
    }
    seen.add(dedupKey);
    roots.push({
      path: norm,
      name: baseName(norm) || norm,
    });
  };

  if (Array.isArray(options.projectRoots)) {
    for (const p of options.projectRoots) add(p);
  } else {
    add(process.cwd());
  }

  try {
    if (options.useStore !== false) {
      if (store.open && (!store.isAvailable || !store.isAvailable())) {
        try {
          store.open();
        } catch {}
      }
      if (store.isAvailable && store.isAvailable()) {
        for (const w of store.workspaceOptions()) {
          add(w && (w.workspaceKey || w.root || w.path));
        }
      }
    }
  } catch {
    /* store unavailable */
  }

  // Also include project keys stored inside ~/.claude.json
  try {
    const claudeJson = options.claudeConfigPath || path.join(os.homedir(), ".claude.json");
    if (fs.existsSync(claudeJson)) {
      const obj = JSON.parse(fs.readFileSync(claudeJson, "utf8"));
      if (obj && obj.projects && typeof obj.projects === "object") {
        for (const projPath of Object.keys(obj.projects)) add(projPath);
      }
    }
  } catch {
    /* ignore */
  }

  return roots;
}

module.exports = { discoverProjectRoots };
