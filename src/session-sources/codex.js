"use strict";

/**
 * Codex sessions — list/preview from ~/.codex/sessions rollout jsonl(+zst).
 * Mirrors layouts used by DoraMonitor's codex usage adapter and ASV Codex source.
 */

const fs = require("fs");
const path = require("path");
const codexTool = require("../tools/codex");
const {
  PREVIEW_MAX_MESSAGES,
  pushPreviewMessage,
} = require("./preview-util");

const id = "codex";
const label = "Codex";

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

function list(options = {}) {
  const home = options.home || defaultHome();
  if (!isAvailable(home)) {
    return { tool: id, home, sessions: [], workspaces: [], available: false };
  }
  const statusFilter = options.status || "active";
  const files = listRolloutFiles(home);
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
    // Group by day folder when present: sessions/YYYY/MM/DD/...
    const rel = path.relative(home, path.dirname(file));
    const workspaceId = rel.split(path.sep).slice(0, 4).join("/") || "sessions";
    if (!workspaceMap.has(workspaceId)) {
      workspaceMap.set(workspaceId, {
        id: workspaceId,
        name: workspaceId,
        root: null,
        tool: id,
        activeCount: 0,
        archivedCount: 0,
        empty: false,
      });
    }
    const ws = workspaceMap.get(workspaceId);
    if (status === "active") ws.activeCount += 1;
    else ws.archivedCount += 1;

    sessions.push({
      tool: id,
      id: sid,
      title: sid,
      projectPath: null,
      updatedAt: new Date(st.mtimeMs).toISOString(),
      createdAt: new Date(st.birthtimeMs || st.mtimeMs).toISOString(),
      status,
      workspaceId,
      bytes: st.size,
      files: 1,
      home,
      sourcePath: file,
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

  const messages = [];
  let truncated = false;
  let text = "";
  try {
    text = readRolloutText(resolved);
  } catch {
    text = "";
  }

  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    if (messages.length >= PREVIEW_MAX_MESSAGES) {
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

    if (kind === "user_message" || (obj.payload && obj.payload.type === "user_message")) {
      const payload = obj.payload || obj;
      const raw = payload.message || payload.text || payload.content || "";
      const body = typeof raw === "string" ? raw : JSON.stringify(raw);
      pushPreviewMessage(messages, { role: "user", time: ts, text: body });
      continue;
    }

    if (kind === "agent_message" || kind === "assistant_message" || kind === "message") {
      const payload = obj.payload || obj;
      const raw = payload.message || payload.text || "";
      if (typeof raw === "string" && raw.trim()) {
        pushPreviewMessage(messages, { role: "assistant", time: ts, text: raw });
      }
      continue;
    }

    // event_msg with user/assistant content
    if (obj.payload && typeof obj.payload === "object") {
      const p = obj.payload;
      if (p.type === "user_message" && (p.message || p.text)) {
        pushPreviewMessage(messages, {
          role: "user",
          time: ts,
          text: String(p.message || p.text),
        });
      } else if (p.type === "agent_message" && (p.message || p.text)) {
        pushPreviewMessage(messages, {
          role: "assistant",
          time: ts,
          text: String(p.message || p.text),
        });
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
    workspaceId: options.workspaceId || null,
    title: sessionId,
    projectPath: null,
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
};
