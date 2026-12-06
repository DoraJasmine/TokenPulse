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
  { id: "dsh", label: "dsh" },
  { id: "omp", label: "Oh My Pi" },
  { id: "zcode", label: "ZCode" },
  { id: "antigravity", label: "Antigravity" },
  { id: "cursor", label: "Cursor" },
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

function dshHome(opts = {}) {
  if (opts.dshHome) return opts.dshHome;
  const env = (process.env.DSH_HOME || "").trim();
  if (env) return path.resolve(expandHome(env));
  return resolveHome(".dsh");
}

function ompAgentDir(opts = {}) {
  if (opts.ompAgentDir) return opts.ompAgentDir;
  const piDir = (process.env.PI_CODING_AGENT_DIR || "").trim();
  if (piDir) return path.resolve(expandHome(piDir));
  const cfgDir = (process.env.PI_CONFIG_DIR || "").trim() || ".omp";
  const primary = resolveHome(cfgDir, "agent");
  if (fs.existsSync(primary)) return primary;
  const legacy = resolveHome(".pi", "agent");
  if (fs.existsSync(legacy)) return legacy;
  return primary;
}

function zcodeHome(opts = {}) {
  if (opts.zcodeHome) return opts.zcodeHome;
  const env = (process.env.ZCODE_HOME || "").trim();
  if (env) return path.resolve(expandHome(env));
  return resolveHome(".zcode");
}

function antigravityHome(opts = {}) {
  if (opts.antigravityHome) return opts.antigravityHome;
  return resolveHome(".gemini", "antigravity");
}

function cursorHome(opts = {}) {
  if (opts.cursorHome) return opts.cursorHome;
  return resolveHome(".cursor");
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
    case "dsh":
      return path.join(dshHome(opts), "skills");
    case "omp":
      return path.join(ompAgentDir(opts), "skills");
    case "zcode":
      return path.join(zcodeHome(opts), "skills");
    case "antigravity":
      return path.join(antigravityHome(opts), "skills");
    case "cursor":
      return opts.cursorSkillsDir || path.join(cursorHome(opts), "skills");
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
