"use strict";

/**
 * Unified multi-tool session sources.
 * Kimi keeps write ops via sessions.js; Codex/Claude are read-only previews.
 */

const kimiCode = require("./kimi-code");
const claudeCode = require("./claude-code");
const codex = require("./codex");
const dsh = require("./dsh");
const omp = require("./omp");
const zcode = require("./zcode");
const antigravity = require("./antigravity");
const store = require("../store");

const SOURCES = [kimiCode, claudeCode, codex, dsh, omp, zcode, antigravity];

const SNAPSHOT_TTL_MS = 120 * 1000;
const snapshotCache = new Map();

function invalidateAll() {
  snapshotCache.clear();
}

function listSources() {
  return SOURCES.map((s) => ({
    id: s.id,
    label: s.label,
    available: s.isAvailable(),
    home: (() => {
      try {
        return s.defaultHome();
      } catch {
        return null;
      }
    })(),
    writable: s.supportsWrite(),
  }));
}

function getSource(toolId) {
  return SOURCES.find((s) => s.id === toolId) || null;
}

/**
 * Aggregate sessions across sources.
 * @param {{ tool?: string, status?: string, workspace?: string, refresh?: boolean, useSnapshotCache?: boolean }} options
 */
function listAllSessions(options = {}) {
  const canUseSnapshot =
    !options.refresh && (!options.home || options.useSnapshotCache === true);
  const cacheKey = canUseSnapshot
    ? JSON.stringify({
        tool: options.tool || null,
        status: options.status || "active",
        workspace: options.workspace || null,
        home: options.home || null,
      })
    : null;
  if (cacheKey) {
    const hit = snapshotCache.get(cacheKey);
    if (hit && Date.now() - hit.at < SNAPSHOT_TTL_MS) {
      return hit.value;
    }
  }

  const toolFilter = options.tool || null;
  const sources = toolFilter
    ? SOURCES.filter((s) => s.id === toolFilter)
    : SOURCES;

  const sessions = [];
  const workspaces = [];
  const perTool = {};

  for (const source of sources) {
    let result;
    try {
      result = source.list(options);
    } catch (err) {
      perTool[source.id] = {
        tool: source.id,
        available: false,
        error: String(err.message || err),
        sessions: [],
        workspaces: [],
      };
      continue;
    }
    perTool[source.id] = result;
    if (result.sessions) sessions.push(...result.sessions);
    if (result.workspaces) {
      for (const w of result.workspaces) {
        workspaces.push({ ...w, tool: source.id });
      }
    }
  }

  sessions.sort((a, b) => {
    const ta = Date.parse(a.updatedAt || a.createdAt || 0) || 0;
    const tb = Date.parse(b.updatedAt || b.createdAt || 0) || 0;
    return tb - ta;
  });

  const lookupTokens =
    typeof options.tokenLookup === "function"
      ? options.tokenLookup
      : store.sessionTokenLookup();
  if (lookupTokens) {
    for (let i = 0; i < sessions.length; i += 1) {
      const s = sessions[i];
      const tok = lookupTokens(s.tool, s.id);
      if (tok && tok.total > 0) {
        sessions[i] = { ...s, tokens: tok };
      }
    }
  }

  const payload = {
    sources: listSources(),
    sessions,
    workspaces,
    perTool,
  };
  if (cacheKey) {
    snapshotCache.set(cacheKey, { at: Date.now(), value: payload });
  }
  return payload;
}

function previewSession(options = {}) {
  const toolId = options.tool || "kimi-code";
  const source = getSource(toolId);
  if (!source) {
    throw Object.assign(new Error(`unknown session tool: ${toolId}`), {
      code: "unknown_tool",
    });
  }
  return source.preview(options);
}

module.exports = {
  SOURCES,
  listSources,
  getSource,
  listAllSessions,
  previewSession,
  invalidateAll,
};
