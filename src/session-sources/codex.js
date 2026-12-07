"use strict";

/**
 * Codex sessions — list/preview from ~/.codex/sessions rollout jsonl(+zst).
 * Mirrors layouts used by DoraMonitor's codex usage adapter and ASV Codex source.
 */

const fs = require("fs");
const path = require("path");
const codexTool = require("../tools/codex");
const {
  resolvePreviewCaps,
  pushPreviewMessage,
} = require("./preview-util");
const {
  baseName,
  cleanUserPromptText,
  encodeProjectDirId,
  normalizeProjectPath,
  pickSessionTitle,
} = require("./meta-util");

const { createFileMetaCache } = require("./meta-cache");

const id = "codex";
const label = "Codex";
const UNROOTED_WORKSPACE = "__codex_unrooted__";
const META_SCAN_MAX_LINES = 800;

/** Persistent (mtimeMs, size) metadata cache so unchanged .zst/.jsonl rollouts never re-decompress. */
const fileMetaCache = createFileMetaCache(id);
const memOnlyMetaCache = new Map();

const ROLLOUT_SUFFIXES = [".jsonl.zst", ".jsonl.zstd", ".jsonl"];

function defaultHome() {
  return codexTool.defaultHome();
}

function isAvailable(home = defaultHome()) {
  try {
    return !!home && codexTool.isAvailable(home);
  } catch {
    return false;
  }
}

function isRolloutFile(name) {
  return ROLLOUT_SUFFIXES.some((suffix) => name.endsWith(suffix));
}

function rolloutId(file) {
  let name = path.basename(file);
  for (const suffix of ROLLOUT_SUFFIXES) {
    if (name.endsWith(suffix)) {
      name = name.slice(0, -suffix.length);
      break;
    }
  }
  return name;
}

function walkRollouts(root, out) {
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    const full = path.join(root, ent.name);
    if (ent.isDirectory()) walkRollouts(full, out);
    else if (ent.isFile() && isRolloutFile(ent.name)) out.push(full);
  }
}

function listRolloutFiles(home) {
  const out = [];
  for (const rel of ["sessions", "archived_sessions"]) {
    walkRollouts(path.join(home, rel), out);
  }
  return out;
}

function readRolloutText(file) {
  if (typeof codexTool.readRolloutText === "function") {
    return codexTool.readRolloutText(file);
  }
  // Fallback: plain jsonl only (compressed needs tool helper)
  if (file.endsWith(".zst") || file.endsWith(".zstd")) {
    const zlib = require("zlib");
    const buf = fs.readFileSync(file);
    try {
      return zlib.zstdDecompressSync(buf).toString("utf8");
    } catch {
      const { Decompress } = require("fzstd");
      const chunks = [];
      const d = new Decompress((chunk) => chunks.push(chunk));
      d.push(buf, true);
      return Buffer.concat(
        chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))
      ).toString("utf8");
    }
  }
  return fs.readFileSync(file, "utf8");
}

function rolloutMessageText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((c) => {
      if (!c || typeof c !== "object") return "";
      if (typeof c.text === "string") return c.text;
      if (typeof c.content === "string") return c.content;
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function rolloutUserText(obj) {
  if (!obj || typeof obj !== "object") return "";
  if (obj.type === "response_item") {
    const p = obj.payload || {};
    if (p.type === "message" && p.role === "user") {
      return rolloutMessageText(p.content);
    }
    return "";
  }

  const kind = obj.type || obj.payload?.type;
  if (kind === "user_message" || obj.payload?.type === "user_message") {
    const payload = obj.payload || obj;
    const raw = payload.message || payload.text || payload.content || "";
    return typeof raw === "string" ? raw : rolloutMessageText(raw);
  }
  return "";
}

/**
 * Scan rollout head for cwd/title (turn_context + session_meta + first user turn).
 * Mirrors src/tools/codex.js turn_context handling.
 */
function extractRolloutMeta(text, fallbackId) {
  let lastCwd = null;
  let firstUserText = null;
  let customTitle = null;
  let lines = 0;

  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    lines += 1;
    if (lines > META_SCAN_MAX_LINES) break;

    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }

    if (obj.type === "session_meta") {
      const p = obj.payload || {};
      if (p.cwd) lastCwd = String(p.cwd);
      if (typeof p.title === "string" && p.title.trim()) customTitle = p.title.trim();
      continue;
    }

    if (obj.type === "turn_context") {
      const p = obj.payload || {};
      if (p.cwd) lastCwd = String(p.cwd);
      continue;
    }

    const userText = cleanUserPromptText(rolloutUserText(obj));
    if (userText && firstUserText == null) firstUserText = userText;

    if (!customTitle && obj.type === "event_msg") {
      const p = obj.payload || {};
      if (typeof p.title === "string" && p.title.trim()) customTitle = p.title.trim();
    }
  }

  const projectPath = normalizeProjectPath(lastCwd);
  const workspaceId = projectPath
    ? encodeProjectDirId(projectPath) || UNROOTED_WORKSPACE
    : UNROOTED_WORKSPACE;

  const title = pickSessionTitle({
    customTitle,
    firstUserText,
    fallbackId: fallbackId,
  });

  return { title, projectPath, workspaceId };
}

function workspaceEntry(workspaceId, projectPath) {
  const name = projectPath ? baseName(projectPath) || projectPath : workspaceId;
  return {
    id: workspaceId,
    name,
    root: projectPath,
    tool: id,
    activeCount: 0,
    archivedCount: 0,
    empty: false,
  };
}

function list(options = {}) {
  const home = options.home || defaultHome();
  if (!isAvailable(home)) {
    return { tool: id, home, sessions: [], workspaces: [], available: false };
  }
  const statusFilter = options.status || "active";
  const workspaceFilter = options.workspace || null;
  const files = listRolloutFiles(home);
  const useDiskCache = !options.home;
  let cacheDirty = false;
  const sessions = [];
  const workspaceMap = new Map();

  for (const file of files) {
    const archived = file.includes(`${path.sep}archived_sessions${path.sep}`);
    const status = archived ? "archived" : "active";
    if (statusFilter === "active" && status !== "active") continue;
    if (statusFilter === "archived" && status !== "archived") continue;

    let st;
    try {
      st = fs.statSync(file);
    } catch {
      continue;
    }
    const sid = rolloutId(file);

    let meta = { title: sid, projectPath: null, workspaceId: UNROOTED_WORKSPACE };
    const cached = useDiskCache
      ? fileMetaCache.get(file, st)
      : (() => {
          const h = memOnlyMetaCache.get(file);
          return h && h.mtimeMs === st.mtimeMs && h.size === st.size ? h : undefined;
        })();
    if (cached) {
      meta = cached.meta;
    } else {
      try {
        const text = readRolloutText(file);
        meta = extractRolloutMeta(text, sid);
        const entry = { mtimeMs: st.mtimeMs, size: st.size, meta };
        if (useDiskCache) {
          fileMetaCache.set(file, entry);
          cacheDirty = true;
        } else {
          if (memOnlyMetaCache.size > 4000) memOnlyMetaCache.clear();
          memOnlyMetaCache.set(file, entry);
        }
      } catch {
        /* keep stat-only fallback */
      }
    }

    if (workspaceFilter && meta.workspaceId !== workspaceFilter) continue;

    if (!workspaceMap.has(meta.workspaceId)) {
      workspaceMap.set(meta.workspaceId, workspaceEntry(meta.workspaceId, meta.projectPath));
    }
    const ws = workspaceMap.get(meta.workspaceId);
    if (status === "active") ws.activeCount += 1;
    else ws.archivedCount += 1;

    sessions.push({
      tool: id,
      id: sid,
      title: meta.title,
      projectPath: meta.projectPath,
      updatedAt: new Date(st.mtimeMs).toISOString(),
      createdAt: new Date(st.birthtimeMs || st.mtimeMs).toISOString(),
      status,
      workspaceId: meta.workspaceId,
      bytes: st.size,
      files: 1,
      home,
      sourcePath: file,
    });
  }

  if (useDiskCache && cacheDirty) fileMetaCache.flush();
  sessions.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  return {
    tool: id,
    home,
    available: true,
    workspaces: [...workspaceMap.values()],
    sessions,
  };
}

function findSourceFile(home, sessionId, statusHint) {
  const files = listRolloutFiles(home);
  const matches = files.filter((f) => rolloutId(f) === sessionId);
  if (!matches.length) return null;
  if (statusHint === "archived") {
    return matches.find((f) => f.includes(`${path.sep}archived_sessions${path.sep}`)) || matches[0];
  }
  return matches.find((f) => !f.includes(`${path.sep}archived_sessions${path.sep}`)) || matches[0];
}

function preview(options = {}) {
  const home = options.home || defaultHome();
  const sessionId = options.sessionId;
  if (!sessionId) {
    throw Object.assign(new Error("sessionId required"), { code: "invalid_session" });
  }
  const file = options.sourcePath || findSourceFile(home, sessionId, options.status);
  if (!file || !fs.existsSync(file)) {
    throw Object.assign(new Error("session not found"), { code: "not_found" });
  }
  const resolved = path.resolve(file);
  const root = path.resolve(home);
  if (!resolved.startsWith(root + path.sep)) {
    throw Object.assign(new Error("path escape blocked"), { code: "path_escape" });
  }

  const { maxMessages, maxChars } = resolvePreviewCaps(options);
  const messages = [];
  let truncated = false;
  let text = "";
  try {
    text = readRolloutText(resolved);
  } catch {
    text = "";
  }

  const meta = extractRolloutMeta(text, sessionId);

  for (const line of text.split(/\r?\n/)) {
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
    const kind = obj.type || obj.payload?.type;
    const ts = obj.timestamp || null;

    if (obj.type === "response_item") {
      const p = obj.payload || {};
      if (p.type === "message") {
        const role = p.role === "user" ? "user" : p.role === "assistant" ? "assistant" : null;
        if (role) {
          const raw = rolloutMessageText(p.content);
          const cleaned = role === "user" ? cleanUserPromptText(raw) : raw.trim();
          if (cleaned) pushPreviewMessage(messages, { role, time: ts, text: cleaned }, { maxChars });
        }
      }
      continue;
    }

    if (kind === "user_message" || (obj.payload && obj.payload.type === "user_message")) {
      const payload = obj.payload || obj;
      const raw = payload.message || payload.text || payload.content || "";
      const body = typeof raw === "string" ? raw : rolloutMessageText(raw);
      const cleaned = cleanUserPromptText(body);
      if (cleaned) pushPreviewMessage(messages, { role: "user", time: ts, text: cleaned }, { maxChars });
      continue;
    }

    if (kind === "agent_message" || kind === "assistant_message" || kind === "message") {
      const payload = obj.payload || obj;
      const raw = payload.message || payload.text || rolloutMessageText(payload.content) || "";
      if (typeof raw === "string" && raw.trim()) {
        pushPreviewMessage(messages, { role: "assistant", time: ts, text: raw.trim() }, { maxChars });
      }
      continue;
    }

    // event_msg with user/assistant content
    if (obj.payload && typeof obj.payload === "object") {
      const p = obj.payload;
      if (p.type === "user_message" && (p.message || p.text)) {
        const cleaned = cleanUserPromptText(String(p.message || p.text));
        if (cleaned) pushPreviewMessage(messages, { role: "user", time: ts, text: cleaned }, { maxChars });
      } else if (p.type === "agent_message" && (p.message || p.text)) {
        pushPreviewMessage(
          messages,
          {
            role: "assistant",
            time: ts,
            text: String(p.message || p.text),
          },
          { maxChars }
        );
      }
    }
  }

  let st = null;
  try {
    st = fs.statSync(resolved);
  } catch {
    /* ignore */
  }
  const archived = resolved.includes(`${path.sep}archived_sessions${path.sep}`);

  return {
    tool: id,
    home,
    id: sessionId,
    workspaceId: options.workspaceId || meta.workspaceId,
    title: meta.title,
    projectPath: meta.projectPath,
    status: archived ? "archived" : "active",
    createdAt: st ? new Date(st.birthtimeMs || st.mtimeMs).toISOString() : null,
    updatedAt: st ? new Date(st.mtimeMs).toISOString() : null,
    truncated,
    messageCount: messages.length,
    messages,
    meta: { sourcePath: resolved },
  };
}

function supportsWrite() {
  return false;
}

module.exports = {
  id,
  label,
  defaultHome,
  isAvailable,
  list,
  preview,
  supportsWrite,
  // test hooks
  extractRolloutMeta,
  encodeProjectDirId,
};