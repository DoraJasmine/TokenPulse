"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

const MAX_ENTRIES = 6000;

/**
 * Persistent (mtimeMs, size) metadata cache per session tool.
 * Avoids re-decompressing / re-parsing multi-MB transcripts across server restarts
 * or snapshot TTL expirations; actual transcript text is read lazily on detail open.
 */
function createFileMetaCache(toolId) {
  let loadedFile = null;
  let store = new Map();

  function cacheFilePath() {
    return path.join(os.homedir(), ".doramonitor", `session-meta-${toolId}.json`);
  }

  function ensureLoaded() {
    const file = cacheFilePath();
    if (loadedFile === file) return store;
    loadedFile = file;
    store = new Map();
    try {
      const raw = JSON.parse(fs.readFileSync(file, "utf8"));
      if (raw && raw.version === 1 && raw.entries && typeof raw.entries === "object") {
        for (const [k, v] of Object.entries(raw.entries)) {
          if (v && Number.isFinite(v.mtimeMs) && Number.isFinite(v.size)) {
            store.set(k, v);
          }
        }
      }
    } catch {
      /* missing or corrupt cache — rebuild lazily */
    }
    return store;
  }

  function get(filePath, st) {
    if (!filePath || !st) return undefined;
    const map = ensureLoaded();
    const hit = map.get(filePath);
    if (!hit) return undefined;
    if (hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
      return hit;
    }
    return undefined;
  }

  function set(filePath, entry) {
    if (!filePath || !entry) return;
    const map = ensureLoaded();
    if (map.size > MAX_ENTRIES) {
      map.clear();
    }
    map.set(filePath, entry);
  }

  function flush() {
    const map = ensureLoaded();
    const file = loadedFile || cacheFilePath();
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const entries = Object.create(null);
      for (const [k, v] of map.entries()) {
        entries[k] = v;
      }
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, entries }), "utf8");
      fs.renameSync(tmp, file);
    } catch {
      /* best-effort cache */
    }
  }

  return { get, set, flush };
}

module.exports = { createFileMetaCache };
