"use strict";

/**
 * App skill directory paths — ported from CC Switch `SkillService::get_app_skills_dir`.
 */

const fs = require("fs");
const path = require("path");
const os = require("os");
const { expandHome } = require("../mcp/util");

const APP_META = [
  { id: "claude-code", label: "Claude Code" },
  { id: "codex", label: "Codex" },
  { id: "gemini", label: "Gemini CLI" },
  { id: "kimi-code", label: "Kimi Code" },
  { id: "minimax-code", label: "MiniMax Code" },
  { id: "dsh", label: "dsh" },
];

function resolveHome(...parts) {
  return path.join(os.homedir(), ...parts);
}

function kimiHome(opts = {}) {
  if (opts.kimiHome) return opts.kimiHome;
  const env = (process.env.KIMI_CODE_HOME || "").trim();
  if (env) return path.resolve(expandHome(env));
  return resolveHome(".kimi-code");
}

function minimaxHome(opts = {}) {
  if (opts.minimaxHome) return opts.minimaxHome;
  const explicit = [process.env.MINIMAX_DATA_DIR, process.env.MAVIS_DATA_DIR]
    .map((v) => (v || "").trim())
    .find(Boolean);
  if (explicit) return path.resolve(expandHome(explicit));
  return resolveHome(".minimax");
}

function dshHome(opts = {}) {
  if (opts.dshHome) return opts.dshHome;
  const env = (process.env.DSH_HOME || "").trim();
  if (env) return path.resolve(expandHome(env));
  return resolveHome(".dsh");
}

function codexHome(opts = {}) {
  if (opts.codexHome) return opts.codexHome;
  const env = (process.env.CODEX_HOME || "").trim();
  if (env) return path.resolve(expandHome(env));
  return resolveHome(".codex");
}

function appSkillsDir(appId, opts = {}) {
  switch (appId) {
    case "claude-code":
      return opts.claudeSkillsDir || resolveHome(".claude", "skills");
    case "codex":
      return path.join(codexHome(opts), "skills");
    case "gemini":
      return opts.geminiSkillsDir || resolveHome(".gemini", "skills");
    case "kimi-code":
      return path.join(kimiHome(opts), "skills");
    case "minimax-code":
      return path.join(minimaxHome(opts), "skills");
    case "dsh":
      return path.join(dshHome(opts), "skills");
    default:
      return null;
  }
}

function agentsSkillsDir(opts = {}) {
  return opts.agentsSkillsDir || resolveHome(".agents", "skills");
}

function defaultSsotDir() {
  return path.join(os.homedir(), ".doramonitor", "skills");
}

function emptyApps() {
  const apps = {};
  for (const a of APP_META) apps[a.id] = false;
  return apps;
}

function appPresent(appId, opts = {}) {
  const dir = appSkillsDir(appId, opts);
  if (!dir) return false;
  // Present if the app home (parent of skills) exists — matching CC Switch
  // "don't create when app missing" for parents that aren't the skills folder itself.
  const parent = path.dirname(dir);
  return fs.existsSync(parent) || fs.existsSync(dir);
}

module.exports = {
  APP_META,
  emptyApps,
  appSkillsDir,
  agentsSkillsDir,
  defaultSsotDir,
  appPresent,
};
