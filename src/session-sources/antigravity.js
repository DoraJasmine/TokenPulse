"use strict";

const fs = require("fs");
const path = require("path");
const {
  geminiRoot,
  antigravityLocalHomes,
  firstWorkspaceUriToPath,
  normalizeEpochMs: parseTimestamp,
  createCopiedDbReader,
} = require("../tool-roots");

const dbReader = createCopiedDbReader("doramonitor-ag-sess-");
const {
  normalizeProjectPath,
  cleanUserPromptText,
  pickSessionTitle,
} = require("./meta-util");
const {
  PREVIEW_MAX_MESSAGES,
  pushPreviewMessage,
} = require("./preview-util");

const id = "antigravity";
const label = "Antigravity";

/** summaryDbPath -> { mtimeMs, size, walMtimeMs, rows } */
const summaryCache = new Map();
/** transcriptPath -> { mtimeMs, size, meta } */
const transcriptMetaCache = new Map();

function defaultHome() {
  return geminiRoot();
}

function resolveCandidateHomes(homeOverride) {
  const seen = new Set();
  const out = [];
  const add = (dir) => {
    const abs = path.resolve(dir);
    if (!seen.has(abs)) {
      seen.add(abs);
      out.push(abs);
    }
  };
  if (homeOverride) {
    const resolved = path.resolve(homeOverride);
    if (
      fs.existsSync(path.join(resolved, "conversation_summaries.db")) ||
      fs.existsSync(path.join(resolved, "brain")) ||
      fs.existsSync(path.join(resolved, "conversations"))
    ) {
      add(resolved);
    }
    for (const flavor of ["antigravity", "antigravity-cli"]) {
      const sub = path.join(resolved, flavor);
      if (
        fs.existsSync(path.join(sub, "conversation_summaries.db")) ||
        fs.existsSync(path.join(sub, "brain")) ||
        fs.existsSync(path.join(sub, "conversations"))
      ) {
        add(sub);
      }
    }
    return out;
  }
  for (const h of antigravityLocalHomes()) {
    add(h);
  }
  return out;
}

function dbSignature(dbPath) {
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

function readSummaryRows(homeDir) {
  const dbPath = path.join(homeDir, "conversation_summaries.db");
  const sig = dbSignature(dbPath);
  if (!sig) return { rows: [], excludedIds: new Set() };

  const cached = summaryCache.get(dbPath);
  if (
    cached &&
    cached.mtimeMs === sig.mtimeMs &&
    cached.size === sig.size &&
    cached.walMtimeMs === sig.walMtimeMs
  ) {
    return { rows: cached.rows, excludedIds: cached.excludedIds };
  }

  let db;
  try {
    db = dbReader.openDb(dbPath);
    if (!db) return { rows: [], excludedIds: new Set() };
    const raw = db
      .prepare(
        `SELECT conversation_id, title, preview, step_count, last_modified_time,
                workspace_uris, parent_conversation_id
         FROM conversation_summaries
         ORDER BY last_modified_time DESC`
      )
      .all();

    const rows = [];
    const excludedIds = new Set();
    for (const row of raw) {
      const cid = String(row.conversation_id || "").trim();
      if (!cid) continue;
      if (row.parent_conversation_id && String(row.parent_conversation_id).trim()) {
        excludedIds.add(cid);
        continue;
      }

      const transcriptPath = path.join(
        homeDir,
        "brain",
        cid,
        ".system_generated",
        "logs",
        "transcript.jsonl"
      );
      const hasTranscript = fs.existsSync(transcriptPath);
      const stepCount = Number(row.step_count) || 0;
      const customTitle = row.title && String(row.title).trim() ? String(row.title).trim() : null;
      const previewText =
        row.preview && String(row.preview).trim() ? String(row.preview).trim() : null;

      // Drop unstarted empty placeholder rows (step_count=0, no title/preview, no transcript)
      if (!customTitle && !previewText && stepCount === 0 && !hasTranscript) {
        excludedIds.add(cid);
        continue;
      }

      let fallbackMeta = null;
      if (!customTitle && !previewText && hasTranscript) {
        fallbackMeta = readTranscriptFallbackMeta(transcriptPath, cid, homeDir);
        if (!fallbackMeta) {
          excludedIds.add(cid);
          continue;
        }
      }

      const projectPath = normalizeProjectPath(
        firstWorkspaceUriToPath(row.workspace_uris)
      );
      let transcriptMtime = null;
      if (hasTranscript) {
        try {
          transcriptMtime = Math.round(fs.statSync(transcriptPath).mtimeMs || 0) || null;
        } catch {}
      }
      const updatedMs =
        parseTimestamp(row.last_modified_time) ||
        fallbackMeta?.updatedMs ||
        transcriptMtime ||
        Math.round(sig.mtimeMs);
      const title =
        fallbackMeta?.title ||
        pickSessionTitle({
          customTitle: customTitle || previewText,
          fallbackId: cid,
        });

      rows.push({
        id: cid,
        title,
        firstMessage:
          fallbackMeta?.firstMessage || (previewText ? previewText.slice(0, 120) : null),
        projectPath,
        updatedMs,
        createdMs: fallbackMeta?.createdMs || updatedMs,
        transcriptPath,
        sourcePath: hasTranscript ? transcriptPath : dbPath,
        homeDir,
      });
    }
    summaryCache.set(dbPath, { ...sig, rows, excludedIds });
    return { rows, excludedIds };
  } catch {
    return { rows: [], excludedIds: new Set() };
  } finally {
    if (db) {
      try {
        db.close();
      } catch {}
    }
    dbReader.clearCopiedDbs();
  }
}

function readTranscriptFallbackMeta(transcriptPath, cid, homeDir) {
  let st;
  try {
    st = fs.statSync(transcriptPath);
  } catch {
    return null;
  }
  const cached = transcriptMetaCache.get(transcriptPath);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    return cached.meta;
  }

  let raw = "";
  try {
    raw = fs.readFileSync(transcriptPath, "utf8");
  } catch {
    return null;
  }

  let firstUserText = null;
  let createdMs = null;
  let lastMessageMs = null;
  let userTurns = 0;
  let assistantTurns = 0;

  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    const t = parseTimestamp(obj.created_at);
    if (t != null) {
      if (createdMs == null || t < createdMs) createdMs = t;
      if (lastMessageMs == null || t > lastMessageMs) lastMessageMs = t;
    }
    if (obj.type === "USER_INPUT" && typeof obj.content === "string") {
      const cleaned = cleanUserPromptText(obj.content);
      if (cleaned) {
        userTurns += 1;
        if (!firstUserText) firstUserText = cleaned;
      }
    } else if (
      obj.type === "PLANNER_RESPONSE" &&
      typeof obj.content === "string" &&
      obj.content.trim()
    ) {
      assistantTurns += 1;
    }
  }

  if (userTurns === 0) {
    transcriptMetaCache.set(transcriptPath, { mtimeMs: st.mtimeMs, size: st.size, meta: null });
    return null;
  }

  const mtimeMs = Math.round(st.mtimeMs || Date.now());
  const meta = {
    id: cid,
    title: pickSessionTitle({ firstUserText, fallbackId: cid }),
    firstMessage: firstUserText ? firstUserText.slice(0, 120) : null,
    projectPath: null,
    updatedMs: lastMessageMs || createdMs || mtimeMs,
    createdMs: createdMs || mtimeMs,
    transcriptPath,
    sourcePath: transcriptPath,
    homeDir,
    fileSizeBytes: st.size || 0,
  };
  if (transcriptMetaCache.size > 4000) transcriptMetaCache.clear();
  transcriptMetaCache.set(transcriptPath, { mtimeMs: st.mtimeMs, size: st.size, meta });
  return meta;
}

function list(options = {}) {
  const home = options.home || defaultHome();
  const status = options.status || "active";
  const homes = resolveCandidateHomes(options.home).filter((h) => fs.existsSync(h));
  if (!homes.length) {
    return { tool: id, home, available: false, workspaces: [], sessions: [] };
  }
  if (status === "archived") {
    return { tool: id, home, available: true, workspaces: [], sessions: [] };
  }

  const byId = new Map();
  const excludedIds = new Set();
  for (const homeDir of homes) {
    const summaryResult = readSummaryRows(homeDir);
    for (const eid of summaryResult.excludedIds) excludedIds.add(eid);
    for (const row of summaryResult.rows) {
      const prev = byId.get(row.id);
      if (!prev || row.updatedMs > prev.updatedMs) {
        byId.set(row.id, row);
      }
    }

    const brainDir = path.join(homeDir, "brain");
    let entries = [];
    try {
      entries = fs.readdirSync(brainDir, { withFileTypes: true });
    } catch {
      entries = [];
    }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      if (byId.has(ent.name) || excludedIds.has(ent.name)) continue;
      const tp = path.join(brainDir, ent.name, ".system_generated", "logs", "transcript.jsonl");
      const meta = readTranscriptFallbackMeta(tp, ent.name, homeDir);
      if (meta) byId.set(meta.id, meta);
    }
  }

  const wsFilter = options.workspace
    ? normalizeProjectPath(options.workspace) || options.workspace
    : null;
  const workspaceMap = new Map();
  const sessions = [];

  for (const meta of byId.values()) {
    const projectPath = meta.projectPath || null;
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
    workspaceMap.get(wsKey).activeCount += 1;
    sessions.push({
      tool: id,
      id: meta.id,
      title: meta.title,
      projectPath,
      updatedAt: new Date(meta.updatedMs).toISOString(),
      createdAt: new Date(meta.createdMs).toISOString(),
      status: "active",
      workspaceId: wsKey,
      bytes: meta.fileSizeBytes || 0,
      files: 1,
      home: meta.homeDir,
      sourcePath: meta.sourcePath,
      firstMessage: meta.firstMessage,
    });
  }

  sessions.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  return {
    tool: id,
    home,
    available: true,
    workspaces: [...workspaceMap.values()],
    sessions,
  };
}

function findTranscriptForId(cid, homeOverride) {
  for (const homeDir of resolveCandidateHomes(homeOverride)) {
    const tp = path.join(homeDir, "brain", cid, ".system_generated", "logs", "transcript.jsonl");
    if (fs.existsSync(tp)) return tp;
  }
  return null;
}

function preview(options = {}) {
  const home = options.home || defaultHome();
  const sessionId = options.sessionId || options.id;
  if (!sessionId) {
    throw Object.assign(new Error("sessionId required"), { code: "invalid_session" });
  }
  const listed = list({ home: options.home, status: "active" });
  const match = listed.sessions.find((s) => s.id === sessionId) || null;
  const transcriptPath =
    (options.sourcePath &&
      options.sourcePath.endsWith(".jsonl") &&
      fs.existsSync(options.sourcePath)
      ? options.sourcePath
      : null) ||
    (match &&
      match.sourcePath &&
      match.sourcePath.endsWith(".jsonl") &&
      fs.existsSync(match.sourcePath)
      ? match.sourcePath
      : null) ||
    findTranscriptForId(sessionId, options.home);

  if (!transcriptPath && !match) {
    throw Object.assign(new Error("session not found"), { code: "not_found" });
  }

  if (!transcriptPath) {
    const msgs = [];
    if (match.firstMessage) {
      pushPreviewMessage(msgs, { role: "user", time: match.updatedAt, text: match.firstMessage });
    }
    return {
      tool: id,
      home: match.home || home,
      id: match.id,
      workspaceId: match.workspaceId,
      title: match.title,
      projectPath: match.projectPath,
      status: "active",
      createdAt: match.createdAt,
      updatedAt: match.updatedAt,
      truncated: false,
      messageCount: msgs.length,
      messages: msgs,
      meta: { sourcePath: match.sourcePath },
    };
  }

  const raw = fs.readFileSync(transcriptPath, "utf8");
  const maxMessages = Math.max(
    1,
    Math.min(500, Number(options.limit) || PREVIEW_MAX_MESSAGES)
  );
  const messages = [];
  let truncated = false;

  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    if (messages.length >= maxMessages) {
      truncated = true;
      break;
    }
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== "object") continue;
    const tMs = parseTimestamp(obj.created_at);
    const timeIso = tMs != null ? new Date(tMs).toISOString() : null;

    if (obj.type === "USER_INPUT" && typeof obj.content === "string") {
      const cleaned = cleanUserPromptText(obj.content);
      if (cleaned) pushPreviewMessage(messages, { role: "user", time: timeIso, text: cleaned });
    } else if (
      obj.type === "PLANNER_RESPONSE" &&
      typeof obj.content === "string" &&
      obj.content.trim()
    ) {
      pushPreviewMessage(messages, { role: "assistant", time: timeIso, text: obj.content });
    }
  }

  return {
    tool: id,
    home: match ? match.home : home,
    id: match ? match.id : sessionId,
    workspaceId: match ? match.workspaceId : "(unassigned)",
    title: match ? match.title : pickSessionTitle({ fallbackId: sessionId }),
    projectPath: match ? match.projectPath : null,
    status: "active",
    createdAt: match ? match.createdAt : null,
    updatedAt: match ? match.updatedAt : null,
    truncated,
    messageCount: messages.length,
    messages,
    meta: { sourcePath: transcriptPath },
  };
}

function isAvailable(home) {
  return resolveCandidateHomes(home).some(
    (h) =>
      fs.existsSync(path.join(h, "conversation_summaries.db")) ||
      fs.existsSync(path.join(h, "brain"))
  );
}

module.exports = {
  id,
  label,
  defaultHome,
  isAvailable,
  list,
  preview,
  supportsWrite: () => false,
  clearCache: () => {
    summaryCache.clear();
    transcriptMetaCache.clear();
  },
};
