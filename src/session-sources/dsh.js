"use strict";

const fs = require("fs");
const path = require("path");
const {
  dshDefaultHome,
  decompressMultiFrame,
  listFilesBySuffix,
  normalizeEpochMs: dshTimeMs,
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

const id = "dsh";
const label = "dsh";

let fzstdDecompress = null;
try {
  ({ Decompress: fzstdDecompress } = require("fzstd"));
} catch {
  fzstdDecompress = null;
}

const fileMetaCache = createFileMetaCache(id);
const memOnlyMetaCache = new Map();

function defaultHome() {
  return dshDefaultHome();
}

function defaultRoot(home) {
  const base = home ? path.resolve(home) : defaultHome();
  return path.join(base, "sessions");
}

function isAvailable(home) {
  return fs.existsSync(defaultRoot(home));
}

function readTranscriptText(filePath) {
  const buf = fs.readFileSync(filePath);
  if (filePath.endsWith(".zstd")) {
    if (!fzstdDecompress) return "";
    return decompressMultiFrame(fzstdDecompress, buf);
  }
  return buf.toString("utf8");
}

function extractBlocksText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    if (item.type === "text" && typeof item.text === "string" && item.text.trim()) {
      parts.push(item.text);
    }
  }
  return parts.join("\n").trim();
}

function parseDshUserMessage(obj) {
  const data = obj && obj.data;
  if (!data || typeof data !== "object") return "";
  const kind = data.source && typeof data.source.kind === "string" ? data.source.kind : "";
  if (kind && kind !== "user") return "";
  return cleanUserPromptText(extractBlocksText(data.content));
}

function parseDshAssistantMessage(obj) {
  const data = obj && obj.data;
  if (!data || typeof data !== "object") return "";
  const msg = data.message && typeof data.message === "object" ? data.message : data;
  return extractBlocksText(msg.content);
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

  let text = "";
  try {
    text = readTranscriptText(filePath);
  } catch {
    return { meta: null, cacheHit: false };
  }

  let sessionId = path.basename(path.dirname(filePath)) || path.basename(filePath);
  let projectPath = null;
  let customTitle = null;
  let firstUserText = null;
  let createdAtMs = null;
  let lastMessageMs = null;
  let userTurns = 0;
  let assistantTurns = 0;

  for (const line of text.split(/\r?\n/)) {
    if (!line || !line.trim()) continue;
    // Fast skip tool/debug/trace lines without JSON.parse
    if (
      !line.includes('"session"') &&
      !line.includes('"session/title"') &&
      !line.includes('"user/message"') &&
      !line.includes('"assistant/message"')
    ) {
      continue;
    }
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== "object") continue;

    if (obj.type === "session") {
      if (obj.id) sessionId = String(obj.id);
      if (obj.cwd && !projectPath) projectPath = normalizeProjectPath(obj.cwd);
      const t = dshTimeMs(obj.createdAt || obj.time);
      if (t != null) createdAtMs = t;
      continue;
    }

    if (obj.type === "session/title") {
      const t = (obj.data && obj.data.title) || obj.title;
      if (typeof t === "string" && t.trim()) customTitle = t.trim();
      continue;
    }

    const msgTime = dshTimeMs(obj.time);
    if (obj.type === "user/message") {
      const cleaned = parseDshUserMessage(obj);
      if (!cleaned) continue;
      userTurns += 1;
      if (!firstUserText) firstUserText = cleaned;
      if (msgTime != null && (lastMessageMs == null || msgTime > lastMessageMs)) {
        lastMessageMs = msgTime;
      }
      continue;
    }

    if (obj.type === "assistant/message") {
      const assistantText = parseDshAssistantMessage(obj);
      if (assistantText) assistantTurns += 1;
      if (msgTime != null && (lastMessageMs == null || msgTime > lastMessageMs)) {
        lastMessageMs = msgTime;
      }
    }
  }

  if (userTurns === 0 && assistantTurns === 0 && !customTitle) {
    cache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, meta: null });
    return { meta: null, cacheHit: false };
  }

  const mtimeMs = Math.round(st.mtimeMs || Date.now());
  const effectiveUpdatedMs = Math.max(lastMessageMs || 0, createdAtMs || 0) || mtimeMs;
  const title = pickSessionTitle({
    customTitle,
    firstUserText,
    fallbackId: sessionId,
  });

  const meta = {
    id: sessionId,
    title,
    projectPath,
    messageCount: userTurns + assistantTurns,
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
  for (const filePath of listFilesBySuffix(root, [".jsonl.zstd", ".jsonl"])) {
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

  const raw = readTranscriptText(match.sourcePath);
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
    if (!obj || typeof obj !== "object") continue;
    const tMs = dshTimeMs(obj.time);
    const timeIso = tMs != null ? new Date(tMs).toISOString() : null;

    if (obj.type === "user/message") {
      const cleaned = parseDshUserMessage(obj);
      if (cleaned) {
        pushPreviewMessage(messages, { role: "user", time: timeIso, text: cleaned }, { maxChars });
      }
    } else if (obj.type === "assistant/message") {
      const assistantText = parseDshAssistantMessage(obj);
      if (assistantText) {
        pushPreviewMessage(messages, { role: "assistant", time: timeIso, text: assistantText }, { maxChars });
      }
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
