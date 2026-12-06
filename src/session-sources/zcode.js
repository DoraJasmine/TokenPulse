"use strict";

const fs = require("fs");
const path = require("path");
const { openReadOnly } = require("../tools/base");
const zcodeTool = require("../tools/zcode");
const {
  normalizeProjectPath,
  cleanUserPromptText,
  pickSessionTitle,
} = require("./meta-util");
const {
  PREVIEW_MAX_MESSAGES,
  pushPreviewMessage,
} = require("./preview-util");

const id = "zcode";
const label = "ZCode";

/** dbPath -> { mtimeMs, size, walMtimeMs, rows } */
const dbListCache = new Map();

function defaultHome() {
  return zcodeTool.defaultHome();
}

function defaultDbPath(home) {
  const base = home ? path.resolve(home) : defaultHome();
  return path.join(base, "cli", "db", "db.sqlite");
}

function isAvailable(home) {
  return fs.existsSync(defaultDbPath(home));
}

function statSignature(dbPath) {
  let st;
  try {
    st = fs.statSync(dbPath);
  } catch {
    return null;
  }
  let walMtimeMs = 0;
  try {
    walMtimeMs = fs.statSync(`${dbPath}-wal`).mtimeMs || 0;
  } catch {}
  return { mtimeMs: st.mtimeMs || 0, size: st.size || 0, walMtimeMs };
}

function parseJsonSafe(raw) {
  if (!raw) return null;
  try {
    return JSON.parse(String(raw));
  } catch {
    return null;
  }
}

function normalizeEpochMs(val) {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return null;
  return n < 1e11 ? Math.floor(n * 1000) : Math.floor(n);
}

function readAllSessions(home) {
  const dbPath = defaultDbPath(home);
  const sig = statSignature(dbPath);
  if (!sig) return { available: false, rows: [], dbPath };

  const cached = dbListCache.get(dbPath);
  if (
    cached &&
    cached.mtimeMs === sig.mtimeMs &&
    cached.size === sig.size &&
    cached.walMtimeMs === sig.walMtimeMs
  ) {
    return { available: true, rows: cached.rows, dbPath };
  }

  let db;
  try {
    db = openReadOnly(dbPath);
  } catch {
    return { available: false, rows: [], dbPath };
  }

  try {
    const rawSessions = db
      .prepare(
        `SELECT s.id, s.title, s.directory, s.owner_project_path,
                s.time_created, s.time_updated, s.time_archived, s.time_deleted,
                (SELECT COUNT(*) FROM message m WHERE m.session_id = s.id) AS msg_count
         FROM session s
         WHERE s.time_deleted IS NULL
           AND (s.parent_id IS NULL OR s.parent_id = '')
         ORDER BY COALESCE(s.time_updated, s.time_created) DESC`
      )
      .all();

    const firstUserStmt = db.prepare(
      `SELECT p.data
       FROM message m
       JOIN part p ON p.message_id = m.id
       WHERE m.session_id = ?
       ORDER BY m.time_created ASC, m.sequence ASC, p.sequence ASC
       LIMIT 16`
    );

    const rows = [];
    for (const s of rawSessions) {
      const sessionId = String(s.id || "");
      if (!sessionId) continue;
      const projectPath = normalizeProjectPath(
        s.directory || s.owner_project_path || null
      );
      let firstUserText = null;
      try {
        const parts = firstUserStmt.all(sessionId);
        for (const p of parts) {
          const parsed = parseJsonSafe(p.data);
          if (!parsed || parsed.type !== "text" || typeof parsed.text !== "string") continue;
          const cleaned = cleanUserPromptText(parsed.text);
          if (cleaned) {
            firstUserText = cleaned;
            break;
          }
        }
      } catch {}

      const msgCount = Number(s.msg_count) || 0;
      if (msgCount === 0 && !s.title && !firstUserText) continue;

      const createdAtMs = normalizeEpochMs(s.time_created);
      const updatedAtMs =
        normalizeEpochMs(s.time_updated) || createdAtMs || Math.round(sig.mtimeMs);
      const archived = Boolean(s.time_archived);
      const title = pickSessionTitle({
        customTitle: s.title,
        firstUserText,
        fallbackId: sessionId,
      });

      rows.push({
        id: sessionId,
        title,
        status: archived ? "archived" : "active",
        projectPath,
        updatedAt: new Date(updatedAtMs).toISOString(),
        createdAt: new Date(createdAtMs || updatedAtMs).toISOString(),
        sourcePath: dbPath,
      });
    }

    dbListCache.set(dbPath, { ...sig, rows });
    return { available: true, rows, dbPath };
  } catch {
    return { available: false, rows: [], dbPath };
  } finally {
    try {
      db.close();
    } catch {}
  }
}

function list(options = {}) {
  const home = options.home || defaultHome();
  const status = options.status || "active";
  const { available, rows } = readAllSessions(home);
  if (!available) {
    return { tool: id, home, available: false, workspaces: [], sessions: [] };
  }

  const wsFilter = options.workspace
    ? normalizeProjectPath(options.workspace) || options.workspace
    : null;
  const workspaceMap = new Map();
  const sessions = [];

  for (const r of rows) {
    const projectPath = r.projectPath || null;
    if (wsFilter && projectPath !== wsFilter) continue;
    const wsKey = projectPath || "(unassigned)";
    if (!workspaceMap.has(wsKey)) {
      workspaceMap.set(wsKey, {
        id: wsKey,
        name: wsKey,
        root: projectPath,
        tool: id,
        activeCount: 0,
        archivedCount: 0,
        empty: false,
      });
    }
    const ws = workspaceMap.get(wsKey);
    if (r.status === "archived") ws.archivedCount += 1;
    else ws.activeCount += 1;

    if (r.status !== status) continue;
    sessions.push({
      tool: id,
      id: r.id,
      title: r.title,
      projectPath,
      updatedAt: r.updatedAt,
      createdAt: r.createdAt,
      status: r.status,
      workspaceId: wsKey,
      bytes: 0,
      files: 1,
      home,
      sourcePath: r.sourcePath,
    });
  }

  return {
    tool: id,
    home,
    available: true,
    workspaces: [...workspaceMap.values()],
    sessions,
  };
}

function preview(options = {}) {
  const home = options.home || defaultHome();
  const sessionId = options.sessionId || options.id;
  if (!sessionId) {
    throw Object.assign(new Error("sessionId required"), { code: "invalid_session" });
  }
  const dbPath = defaultDbPath(home);
  if (!fs.existsSync(dbPath)) {
    throw Object.assign(new Error("session not found"), { code: "not_found" });
  }

  let db;
  try {
    db = openReadOnly(dbPath);
  } catch {
    throw Object.assign(new Error("session db unreadable"), { code: "not_found" });
  }

  try {
    const s = db
      .prepare(
        `SELECT id, title, directory, owner_project_path, time_created, time_updated, time_archived
         FROM session WHERE id = ? AND time_deleted IS NULL`
      )
      .get(sessionId);
    if (!s) {
      throw Object.assign(new Error("session not found"), { code: "not_found" });
    }

    const msgRows = db
      .prepare(
        `SELECT id, data, time_created, sequence
         FROM message
         WHERE session_id = ?
         ORDER BY time_created ASC, sequence ASC`
      )
      .all(sessionId);

    const partStmt = db.prepare(
      `SELECT data FROM part WHERE message_id = ? ORDER BY sequence ASC`
    );

    const maxMessages = Math.max(
      1,
      Math.min(500, Number(options.limit) || PREVIEW_MAX_MESSAGES)
    );
    const messages = [];
    let truncated = false;
    let firstUserText = null;

    for (const m of msgRows) {
      if (messages.length >= maxMessages) {
        truncated = true;
        break;
      }
      const mData = parseJsonSafe(m.data);
      const role = mData && mData.role;
      if (role !== "user" && role !== "assistant") continue;

      const partRows = partStmt.all(m.id);
      const texts = [];
      for (const p of partRows) {
        const pData = parseJsonSafe(p.data);
        if (!pData || pData.type !== "text" || typeof pData.text !== "string") continue;
        if (pData.ignored || pData.synthetic) continue;
        texts.push(pData.text);
      }
      const joined = texts.join("\n").trim();
      if (!joined) continue;

      const tMs = normalizeEpochMs(m.time_created);
      const timeIso = tMs != null ? new Date(tMs).toISOString() : null;

      if (role === "user") {
        const cleaned = cleanUserPromptText(joined);
        if (!cleaned) continue;
        if (!firstUserText) firstUserText = cleaned;
        pushPreviewMessage(messages, { role: "user", time: timeIso, text: cleaned });
      } else {
        pushPreviewMessage(messages, { role: "assistant", time: timeIso, text: joined });
      }
    }

    const projectPath = normalizeProjectPath(
      s.directory || s.owner_project_path || null
    );
    const createdAtMs = normalizeEpochMs(s.time_created);
    const updatedAtMs = normalizeEpochMs(s.time_updated) || createdAtMs || Date.now();
    const title = pickSessionTitle({
      customTitle: s.title,
      firstUserText,
      fallbackId: sessionId,
    });

    return {
      tool: id,
      home,
      id: String(s.id),
      workspaceId: projectPath || "(unassigned)",
      title,
      projectPath,
      status: s.time_archived ? "archived" : "active",
      createdAt: new Date(createdAtMs || updatedAtMs).toISOString(),
      updatedAt: new Date(updatedAtMs).toISOString(),
      truncated,
      messageCount: messages.length,
      messages,
      meta: { sourcePath: dbPath },
    };
  } finally {
    try {
      db.close();
    } catch {}
  }
}

module.exports = {
  id,
  label,
  defaultHome,
  defaultDbPath,
  isAvailable,
  list,
  preview,
  supportsWrite: () => false,
  clearCache: () => dbListCache.clear(),
};
