"use strict";

/**
 * Kimi Code session source — wraps existing sessions.js (no reinvented wire parser).
 */

const path = require("path");
const sessions = require("../sessions");
const kimiTool = require("../tools/kimi-code");

const id = "kimi-code";
const label = "Kimi Code";

function defaultHome() {
  return kimiTool.defaultHome();
}

function isAvailable(home = defaultHome()) {
  try {
    return !!home && kimiTool.isAvailable(home);
  } catch {
    return false;
  }
}

function toUnified(row, home) {
  return {
    tool: id,
    id: row.id,
    title: row.title || row.id,
    projectPath: row.workDir || null,
    updatedAt: row.updatedAt || row.createdAt || null,
    createdAt: row.createdAt || null,
    status: row.status || "active",
    workspaceId: row.workspaceId || null,
    bytes: row.bytes || 0,
    files: row.files || 0,
    home,
  };
}

function list(options = {}) {
  const home = options.home || defaultHome();
  if (!isAvailable(home)) {
    return { tool: id, home, sessions: [], workspaces: [], available: false };
  }
  const raw = sessions.listSessions(home, {
    status: options.status || "active",
    workspace: options.workspace || null,
  });
  if (raw.error) {
    return { tool: id, home, sessions: [], workspaces: [], available: true, error: raw.error };
  }
  return {
    tool: id,
    home,
    available: true,
    archiveRoot: raw.archiveRoot,
    workspaces: (raw.workspaces || []).map((w) => ({ ...w, tool: id })),
    sessions: (raw.sessions || []).map((s) => toUnified(s, home)),
  };
}

function preview(options = {}) {
  const home = options.home || defaultHome();
  const out = sessions.getSessionPreview(
    home,
    options.workspaceId,
    options.sessionId,
    options.status || null,
    { full: options.full, limit: options.limit }
  );
  return {
    tool: id,
    home,
    id: out.sessionId,
    workspaceId: out.workspaceId,
    title: out.title,
    projectPath: out.workDir || null,
    status: out.status,
    createdAt: out.createdAt,
    updatedAt: out.updatedAt,
    truncated: !!out.truncated,
    messageCount: out.messageCount,
    messages: out.messages || [],
    meta: {},
  };
}

function supportsWrite() {
  return true;
}

function archive(options = {}) {
  return sessions.archiveSession(options.home || defaultHome(), options.workspaceId, options.sessionId);
}

function unarchive(options = {}) {
  return sessions.unarchiveSession(options.home || defaultHome(), options.workspaceId, options.sessionId);
}

function remove(options = {}) {
  return sessions.deleteSession(
    options.home || defaultHome(),
    options.workspaceId,
    options.sessionId,
    options.status || null
  );
}

module.exports = {
  id,
  label,
  defaultHome,
  isAvailable,
  list,
  preview,
  supportsWrite,
  archive,
  unarchive,
  remove,
};
