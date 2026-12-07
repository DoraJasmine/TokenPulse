"use strict";

/** Shared privacy-safe preview helpers (aligned with sessions.js caps). */

const PREVIEW_MAX_MESSAGES = 80;
const PREVIEW_MAX_CHARS = 2500;
const FULL_MAX_MESSAGES = 5000;
const FULL_MAX_CHARS = 100000;

function isFullFlag(value) {
  if (value === true || value === 1) return true;
  if (typeof value === "string") {
    return ["1", "true", "yes"].includes(value.trim().toLowerCase());
  }
  return false;
}

function resolvePreviewCaps(options = {}) {
  const full = isFullFlag(options.full);
  const rawLimit = Number(options.limit);
  if (full) {
    const maxMessages = Number.isFinite(rawLimit) && rawLimit > 0
      ? Math.max(1, Math.min(FULL_MAX_MESSAGES, Math.floor(rawLimit)))
      : FULL_MAX_MESSAGES;
    return { full: true, maxMessages, maxChars: FULL_MAX_CHARS };
  }
  const maxMessages = Number.isFinite(rawLimit) && rawLimit > 0
    ? Math.max(1, Math.min(500, Math.floor(rawLimit)))
    : PREVIEW_MAX_MESSAGES;
  return { full: false, maxMessages, maxChars: PREVIEW_MAX_CHARS };
}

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

function sanitizeText(text, maxChars = PREVIEW_MAX_CHARS) {
  const clipped = clipText(text, maxChars);
  if (looksLikeSecret(clipped)) return "[redacted: possible secret content]";
  return clipped;
}

function pushPreviewMessage(messages, msg, options = {}) {
  if (!msg || !msg.role) return;
  const maxChars = Number.isFinite(Number(options.maxChars))
    ? Number(options.maxChars)
    : options.full
      ? FULL_MAX_CHARS
      : PREVIEW_MAX_CHARS;
  const text = sanitizeText(msg.text || "", maxChars);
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
  FULL_MAX_MESSAGES,
  FULL_MAX_CHARS,
  resolvePreviewCaps,
  looksLikeSecret,
  clipText,
  sanitizeText,
  pushPreviewMessage,
};
