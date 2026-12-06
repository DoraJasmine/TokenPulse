"use strict";

const TITLE_MAX_CHARS = 80;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isUuid(value) {
  return UUID_RE.test(String(value || "").trim());
}

function truncateTitle(text, max = TITLE_MAX_CHARS) {
  const t = String(text || "")
    .replace(/\s+/g, " ")
    .trim();
  if (!t) return "";
  if (t.length <= max) return t;
  return `${t.slice(0, Math.max(0, max - 1))}…`;
}

/** Canonical cwd key (aligned with workspaces.js fromCwd). */
function normalizeProjectPath(project) {
  let key = String(project || "").trim();
  if (!key) return null;
  if (/^[a-zA-Z]:(?:[\\/]|$)/.test(key)) {
    key = key[0].toUpperCase() + ":" + key.slice(2).replace(/\//g, "\\");
    key = key.replace(/\\+$/, "");
    if (/^[a-zA-Z]:$/.test(key)) key += "\\";
  }
  return key;
}

function baseName(p) {
  const s = String(p || "").replace(/[\\/]+$/, "");
  if (!s) return "";
  const idx = Math.max(s.lastIndexOf("/"), s.lastIndexOf("\\"));
  return idx >= 0 ? s.slice(idx + 1) : s;
}

/** Claude-style project dir id from an absolute cwd (ASV path_encoder). */
function encodeProjectDirId(absPath) {
  const norm = normalizeProjectPath(absPath);
  if (!norm) return null;
  const posix = norm.replace(/\\/g, "/");
  const isWin = /^[A-Z]:\//.test(posix) || /^[A-Z]:$/.test(posix);
  const isUnix = posix.startsWith("/");
  const parts = posix.split("/").filter(Boolean);
  if (isWin && parts.length) {
    const drive = parts[0];
    const tail = parts.slice(1).map((seg) => encodeURIComponent(seg)).join("-");
    return tail ? `-${drive}-${tail}` : `-${drive}`;
  }
  const body = parts.map((seg) => encodeURIComponent(seg)).join("-");
  if (isUnix) return body ? `-${body}` : "-";
  return body;
}

function pickSessionTitle({ customTitle, firstUserText, fallbackId }) {
  const custom = truncateTitle(customTitle);
  if (custom) return custom;
  const first = truncateTitle(firstUserText);
  if (first) return first;
  const fb = String(fallbackId || "").trim();
  if (fb && !isUuid(fb)) return truncateTitle(fb) || fb;
  if (firstUserText) return truncateTitle(firstUserText);
  return fb ? `${fb.slice(0, 8)}…` : "Session";
}

module.exports = {
  TITLE_MAX_CHARS,
  isUuid,
  truncateTitle,
  normalizeProjectPath,
  baseName,
  encodeProjectDirId,
  pickSessionTitle,
};