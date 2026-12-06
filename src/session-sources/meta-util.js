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

const INJECTED_TAG_BLOCKS = [
  /<system-reminder>[\s\S]*?<\/system-reminder>/gi,
  /<environment_context>[\s\S]*?<\/environment_context>/gi,
  /<INSTRUCTIONS>[\s\S]*?<\/INSTRUCTIONS>/gi,
  /<recommended_plugins>[\s\S]*?<\/recommended_plugins>/gi,
  /<skills_instructions>[\s\S]*?<\/skills_instructions>/gi,
  /<local-command-caveat>[\s\S]*?<\/local-command-caveat>/gi,
  /<turn_aborted>[\s\S]*?<\/turn_aborted>/gi,
  /<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi,
  /<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi,
  /<multi_agent_role>[\s\S]*?<\/multi_agent_role>/gi,
  /<multi_agent_mode>[\s\S]*?<\/multi_agent_mode>/gi,
  /<skill-loaded\b[^>]*>[\s\S]*?<\/skill-loaded>/gi,
  /<hindsight_knowledge>[\s\S]*?<\/hindsight_knowledge>/gi,
];

const INJECTED_PREFIXES = [
  /^#\s*AGENTS\.md\s+instructions\b/i,
  /^Current runtime context\.\s*This snapshot supersedes/i,
  /^Time sampled while preparing\b/i,
  /^#\s*Environment\b[\s\S]*You have been invoked/i,
  /^You are powered by the model named\b/i,
  /^Available agent types for the Agent tool:/i,
  /^The following skills are available for use/i,
  /^Skill tool loaded instructions for this request\./i,
  /^PONYTAIL MODE ACTIVE\b/i,
  /^<command-(?:name|message|args)>/i,
  /^<local-command-stdout>/i,
];

/**
 * Strip harness/system-injected XML/instruction wrappers from user messages
 * so session titles and conversation streams show real user prompts.
 */
function cleanUserPromptText(raw) {
  if (typeof raw !== "string") return "";
  let s = raw.trim();
  if (!s) return "";
  const reqMatch = s.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  if (reqMatch) {
    s = reqMatch[1].trim();
  }
  for (const re of INJECTED_TAG_BLOCKS) {
    s = s.replace(re, " ");
  }
  s = s.replace(/<\/?USER_REQUEST>/gi, " ").trim();
  if (!s) return "";
  for (const re of INJECTED_PREFIXES) {
    if (re.test(s)) return "";
  }
  return s;
}

function pickSessionTitle({ customTitle, firstUserText, fallbackId }) {
  const custom = truncateTitle(customTitle);
  if (custom) return custom;
  const cleanedFirst = cleanUserPromptText(firstUserText);
  const first = truncateTitle(cleanedFirst || "");
  if (first) return first;
  const fb = String(fallbackId || "").trim();
  if (fb && !isUuid(fb)) return truncateTitle(fb) || fb;
  if (firstUserText && !cleanedFirst) {
    const rawFirst = truncateTitle(firstUserText);
    if (rawFirst && !INJECTED_PREFIXES.some((re) => re.test(rawFirst))) return rawFirst;
  }
  return fb ? `${fb.slice(0, 8)}…` : "Session";
}

module.exports = {
  TITLE_MAX_CHARS,
  isUuid,
  truncateTitle,
  normalizeProjectPath,
  baseName,
  encodeProjectDirId,
  cleanUserPromptText,
  pickSessionTitle,
};