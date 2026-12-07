"use strict";

const fs = require("fs");
const path = require("path");
const {
  ompDefaultHome,
  ompSessionsRoot,
  listFilesBySuffix,
  normalizeEpochMs: parseTimestamp,
} = require("../tool-roots");
const {
  normalizeProjectPath,
  cleanUserPromptText,
  pickSessionTitle,
} = require("./meta-util");
const {
  resolvePreviewCaps,
  pushPreviewMessage,
} = require("./preview-util");

const { createFileMetaCache } = require("./meta-cache");

const id = "omp";
const label = "Oh My Pi";

const fileMetaCache = createFileMetaCache(id);
const memOnlyMetaCache = new Map();

function defaultHome() {
  return ompDefaultHome();
}

function defaultRoot(home) {
  const base = home ? path.resolve(home) : defaultHome();
  return ompSessionsRoot(base);
}

function isAvailable(home) {
  return fs.existsSync(defaultRoot(home));
}

function extractText(content) {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
      parts.push(block.text.trim());
    }
  }
  return parts.join("\n").trim();
}

function parseTranscriptMeta(filePath, st, useDiskCache = true) {
  const cache = useDiskCache ? fileMetaCache : { get: (k, s) => {
    const h = memOnlyMetaCache.get(k);
    return h && h.mtimeMs === s.mtimeMs && h.size === s.size ? h : undefined;
  }, set: (k, v) => {
    if (memOnlyMetaCache.size > 4000) memOnlyMetaCache.clear();
    memOnlyMetaCache.set(k, v);
  } };
  const cached = cache.get(filePath, st);
  if (cached) {
    return { meta: cached.meta, cacheHit: true };
  }

  let raw = "";
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch {
    return { meta: null, cacheHit: false };
  }

  let hasHeader = false;
  let sessionId = null;
  let projectPath = null;
  let customTitle = null;
  let firstUserText = null;
  let createdAtMs = null;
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
    if (!obj || typeof obj !== "object") continue;

    if (obj.type === "title") {
      if (typeof obj.title === "string" && obj.title.trim()) {
        customTitle = obj.title.trim();
      }
      continue;
    }

    if (obj.type === "session") {
      hasHeader = true;
      if (obj.id) sessionId = String(obj.id);
      if (obj.cwd && !projectPath) projectPath = normalizeProjectPath(obj.cwd);
      const t = parseTimestamp(obj.timestamp);
      if (t != null) createdAtMs = t;
      continue;
    }

    if (obj.type === "message" && obj.message && typeof obj.message === "object") {
      const role = obj.message.role;
      const t = parseTimestamp(obj.message.timestamp || obj.timestamp);
      const rawText = extractText(obj.message.content);
      if (role === "user") {
        const cleaned = cleanUserPromptText(rawText);
        if (!cleaned) continue;
        userTurns += 1;
        if (!firstUserText) firstUserText = cleaned;
        if (t != null && (lastMessageMs == null || t > lastMessageMs)) lastMessageMs = t;
      } else if (role === "assistant") {
        if (rawText) assistantTurns += 1;
        if (t != null && (lastMessageMs == null || t > lastMessageMs)) lastMessageMs = t;
      }
    }
  }

  if (!hasHeader || (userTurns === 0 && assistantTurns === 0 && !customTitle)) {
    cache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, meta: null });
    return { meta: null, cacheHit: false };
  }

  const finalId = sessionId || path.basename(filePath, ".jsonl");
  const mtimeMs = Math.round(st.mtimeMs || Date.now());
  const effectiveUpdatedMs = Math.max(lastMessageMs || 0, createdAtMs || 0) || mtimeMs;
  const title = pickSessionTitle({
    customTitle,
    firstUserText,
    fallbackId: finalId,
  });

  const meta = {
    id: finalId,
    title,
    projectPath,
    updatedMs: effectiveUpdatedMs,
    createdMs: createdAtMs || mtimeMs,
    fileSizeBytes: st.size || 0,
    sourcePath: filePath,
  };
  cache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, meta });
  return { meta, cacheHit: false };
}

function list(options = {}) {
  const home = options.home || defaultHome();
  const root = defaultRoot(home);
  if (!fs.existsSync(root)) {
    return { tool: id, home, available: false, workspaces: [], sessions: [] };
  }
  const status = options.status || "active";
  if (status === "archived") {
    return { tool: id, home, available: true, workspaces: [], sessions: [] };
  }

  const useDiskCache = !options.home;
  let cacheDirty = false;
  const byId = new Map();
  for (const filePath of listFilesBySuffix(root, [".jsonl"])) {
    let st;
    try {
      st = fs.statSync(filePath);
    } catch {
      continue;
    }
    const { meta, cacheHit } = parseTranscriptMeta(filePath, st, useDiskCache);
    if (!cacheHit) cacheDirty = true;
    if (!meta) continue;
    const prev = byId.get(meta.id);
    if (!prev || meta.updatedMs > prev.updatedMs) {
      byId.set(meta.id, meta);
    }
  }
  if (useDiskCache && cacheDirty) fileMetaCache.flush();

  const workspaceMap = new Map();
  const sessions = [];
  const wsFilter = options.workspace
    ? normalizeProjectPath(options.workspace) || options.workspace
    : null;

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
      bytes: meta.fileSizeBytes,
      files: 1,
      home,
      sourcePath: meta.sourcePath,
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

function preview(options = {}) {
  const home = options.home || defaultHome();
  const sessionId = options.sessionId || options.id;
  if (!sessionId) {
    throw Object.assign(new Error("sessionId required"), { code: "invalid_session" });
  }
  const listed = list({ home, status: "active" });
  const match =
    (options.sourcePath &&
      listed.sessions.find((s) => s.sourcePath === options.sourcePath)) ||
    listed.sessions.find((s) => s.id === sessionId);
  if (!match || !match.sourcePath || !fs.existsSync(match.sourcePath)) {
    throw Object.assign(new Error("session not found"), { code: "not_found" });
  }

  const raw = fs.readFileSync(match.sourcePath, "utf8");
  const { maxMessages, maxChars } = resolvePreviewCaps(options);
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
    if (!obj || obj.type !== "message" || !obj.message) continue;
    const role = obj.message.role;
    const text = extractText(obj.message.content);
    const tMs = parseTimestamp(obj.message.timestamp || obj.timestamp);
    const timeIso = tMs != null ? new Date(tMs).toISOString() : null;

    if (role === "user") {
      const cleaned = cleanUserPromptText(text);
      if (cleaned) pushPreviewMessage(messages, { role: "user", time: timeIso, text: cleaned }, { maxChars });
    } else if (role === "assistant" && text) {
      pushPreviewMessage(messages, { role: "assistant", time: timeIso, text }, { maxChars });
    }
  }

  return {
    tool: id,
    home,
    id: match.id,
    workspaceId: match.workspaceId,
    title: match.title,
    projectPath: match.projectPath,
    status: "active",
    createdAt: match.createdAt,
    updatedAt: match.updatedAt,
    truncated,
    messageCount: messages.length,
    messages,
    meta: { sourcePath: match.sourcePath },
  };
}

module.exports = {
  id,
  label,
  defaultHome,
  defaultRoot,
  isAvailable,
  list,
  preview,
  supportsWrite: () => false,
  clearCache: () => fileMetaCache.clear(),
};
