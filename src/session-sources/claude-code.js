"use strict";

/**
 * Claude Code sessions — list/preview from ~/.claude/projects/*.jsonl
 * (layout used by DoraMonitor usage scanner and ASV Claude source).
 */

const fs = require("fs");
const path = require("path");
const claudeTool = require("../tools/claude-code");
const { resolvePreviewCaps, pushPreviewMessage } = require("./preview-util");
const { cleanUserPromptText, pickSessionTitle, truncateTitle } = require("./meta-util");

const { createFileMetaCache } = require("./meta-cache");

const id = "claude-code";
const label = "Claude Code";
const META_SCAN_MAX_LINES = 800;
const fileMetaCache = createFileMetaCache(id);
const memOnlyMetaCache = new Map();

function defaultHome() {
  return claudeTool.defaultHome();
}

function isAvailable(home = defaultHome()) {
  try {
    return !!home && claudeTool.isAvailable(home);
  } catch {
    return false;
  }
}

function decodeProjectDir(name) {
  const raw = String(name || "");
  if (!raw) return raw;
  // Windows drive encoding like D--DoraMonitor or -D:-DoraMonitor
  const winDrive = raw.match(/^-?([A-Za-z])[:%3A]?--(.+)$/);
  if (winDrive) {
    return `${winDrive[1].toUpperCase()}:\\${winDrive[2].replace(/--?/g, "\\")}`;
  }
  if (raw.startsWith("-")) {
    return "/" + raw.slice(1).replace(/-/g, "/");
  }
  return raw;
}

function listTranscriptFiles(root) {
  const out = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (ent.name === "node_modules") continue;
        walk(full);
      } else if (ent.isFile() && ent.name.endsWith(".jsonl")) {
        out.push(full);
      }
    }
  };
  walk(root);
  return out;
}

function extractText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
  }
  return parts.join("\n");
}

/** ASV-style custom title + first user message (see append_custom_title /jsonl parser). */
function extractTranscriptMeta(text, sessionId) {
  let customTitle = null;
  let firstUserText = null;
  let hasAssistant = false;
  let cwd = null;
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

    if (typeof obj.cwd === "string" && obj.cwd.trim() && !cwd) {
      cwd = obj.cwd.trim();
    }

    const type = obj.type;
    if (type === "custom-title" || type === "custom_title") {
      const t =
        (typeof obj.title === "string" && obj.title) ||
        (typeof obj.customTitle === "string" && obj.customTitle) ||
        (typeof obj.data?.title === "string" && obj.data.title) ||
        "";
      if (t.trim()) customTitle = t.trim();
      continue;
    }

    if (type === "queue-operation" && obj.operation === "set_title") {
      const t = typeof obj.title === "string" ? obj.title : "";
      if (t.trim()) customTitle = t.trim();
      continue;
    }

    if (typeof obj.displayTitle === "string" && obj.displayTitle.trim() && !customTitle) {
      customTitle = obj.displayTitle.trim();
    }

    const msg = obj.message || obj;
    const role = msg.role || (type === "user" ? "user" : null);
    if (role === "user" && !obj.isMeta) {
      const raw = cleanUserPromptText(extractText(msg.content));
      if (raw && firstUserText == null) firstUserText = raw;
    } else if (role === "assistant") {
      if (extractText(msg.content).trim()) hasAssistant = true;
    }
  }

  const title = pickSessionTitle({
    customTitle,
    firstUserText,
    fallbackId: sessionId,
  });

  return {
    title,
    customTitle,
    firstUserText,
    cwd,
    hasConversation: Boolean(customTitle || firstUserText || hasAssistant),
  };
}

function list(options = {}) {
  const home = options.home || defaultHome();
  if (!isAvailable(home)) {
    return { tool: id, home, sessions: [], workspaces: [], available: false };
  }
  const workspaceFilter = options.workspace || null;
  const root = path.join(home, "projects");
  const files = listTranscriptFiles(root);
  const useDiskCache = !options.home;
  let cacheDirty = false;
  const sessions = [];
  const workspaceMap = new Map();

  for (const file of files) {
    const projectDir = path.basename(path.dirname(file));
    if (workspaceFilter && projectDir !== workspaceFilter) continue;
    const sessionId = path.basename(file, ".jsonl");
    let st;
    try {
      st = fs.statSync(file);
    } catch {
      continue;
    }
    let projectPath = decodeProjectDir(projectDir);

    let title = sessionId;
    let hasConversation = true;
    const cached = useDiskCache
      ? fileMetaCache.get(file, st)
      : (() => {
          const h = memOnlyMetaCache.get(file);
          return h && h.mtimeMs === st.mtimeMs && h.size === st.size ? h : undefined;
        })();
    if (cached) {
      title = cached.meta.title;
      hasConversation = cached.meta.hasConversation !== false;
      if (cached.meta.cwd) projectPath = cached.meta.cwd;
    } else {
      try {
        const text = fs.readFileSync(file, "utf8");
        const meta = extractTranscriptMeta(text, sessionId);
        title = meta.title;
        hasConversation = meta.hasConversation !== false;
        if (meta.cwd) projectPath = meta.cwd;
        const entry = { mtimeMs: st.mtimeMs, size: st.size, meta };
        if (useDiskCache) {
          fileMetaCache.set(file, entry);
          cacheDirty = true;
        } else {
          if (memOnlyMetaCache.size > 4000) memOnlyMetaCache.clear();
          memOnlyMetaCache.set(file, entry);
        }
      } catch {
        /* stat-only fallback */
      }
    }
    if (!hasConversation) continue;

    if (!workspaceMap.has(projectDir)) {
      workspaceMap.set(projectDir, {
        id: projectDir,
        name: projectPath,
        root: projectPath,
        tool: id,
        activeCount: 0,
        archivedCount: 0,
        empty: false,
      });
    }
    workspaceMap.get(projectDir).activeCount += 1;
    sessions.push({
      tool: id,
      id: sessionId,
      title,
      projectPath,
      updatedAt: new Date(st.mtimeMs).toISOString(),
      createdAt: new Date(st.birthtimeMs || st.mtimeMs).toISOString(),
      status: "active",
      workspaceId: projectDir,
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

function preview(options = {}) {
  const home = options.home || defaultHome();
  const workspaceId = options.workspaceId;
  const sessionId = options.sessionId;
  if (!workspaceId || !sessionId) {
    throw Object.assign(new Error("workspaceId and sessionId required"), { code: "invalid_session" });
  }
  const file = path.join(home, "projects", workspaceId, `${sessionId}.jsonl`);
  const resolved = path.resolve(file);
  const root = path.resolve(path.join(home, "projects"));
  if (!resolved.startsWith(root + path.sep)) {
    throw Object.assign(new Error("path escape blocked"), { code: "path_escape" });
  }
  if (!fs.existsSync(resolved)) {
    throw Object.assign(new Error("session not found"), { code: "not_found" });
  }

  const { maxMessages, maxChars } = resolvePreviewCaps(options);
  const messages = [];
  let truncated = false;
  let text;
  try {
    text = fs.readFileSync(resolved, "utf8");
  } catch {
    text = "";
  }
  const meta = extractTranscriptMeta(text, sessionId);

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
    const msg = obj.message || obj;
    const role = msg.role || obj.type;
    if (role !== "user" && role !== "assistant") continue;
    if (role === "user" && obj.isMeta) continue;
    const raw = extractText(msg.content);
    const cleaned = role === "user" ? cleanUserPromptText(raw) : raw.trim();
    if (!cleaned) continue;
    // Skip pure tool-result noise when content is only tool_use blocks
    pushPreviewMessage(
      messages,
      {
        role: role === "user" ? "user" : "assistant",
        time: obj.timestamp || null,
        text: cleaned,
      },
      { maxChars }
    );
  }

  let st = null;
  try {
    st = fs.statSync(resolved);
  } catch {
    /* ignore */
  }

  return {
    tool: id,
    home,
    id: sessionId,
    workspaceId,
    title: meta.title,
    projectPath: meta.cwd || decodeProjectDir(workspaceId),
    status: "active",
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
  extractTranscriptMeta,
};