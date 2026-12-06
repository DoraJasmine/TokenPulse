"use strict";

/** Shared privacy-safe preview helpers (aligned with sessions.js caps). */

const PREVIEW_MAX_MESSAGES = 80;
const PREVIEW_MAX_CHARS = 2500;

function looksLikeSecret(text) {
  if (!text || typeof text !== "string") return false;
  if (/sk-[a-zA-Z0-9]{20,}/.test(text)) return true;
  if (/Bearer\s+[A-Za-z0-9\-._~+/]+=*/i.test(text)) return true;
  if (/-----BEGIN (?:RSA |EC )?PRIVATE KEY-----/.test(text)) return true;
  return false;
}

function clipText(s, max = PREVIEW_MAX_CHARS) {
  let t = String(s || "")
    .replace(/\u0000/g, "")
    .replace(/[\uD800-\uDFFF]/g, "");
  if (t.length <= max) return t;
  return `${t.slice(0, max)}…`;
}

function sanitizeText(text) {
  const clipped = clipText(text);
  if (looksLikeSecret(clipped)) return "[redacted: possible secret content]";
  return clipped;
}

function pushPreviewMessage(messages, msg) {
  if (!msg || !msg.role) return;
  const text = sanitizeText(msg.text || "");
  if (!text.trim()) return;
  const prev = messages[messages.length - 1];
  if (prev && prev.role === msg.role && prev.text === text) return;
  messages.push({
    role: msg.role,
    time: msg.time || null,
    text,
  });
}

module.exports = {
  PREVIEW_MAX_MESSAGES,
  PREVIEW_MAX_CHARS,
  looksLikeSecret,
  clipText,
  sanitizeText,
  pushPreviewMessage,
};
