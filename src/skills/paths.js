"use strict";

/**
 * App, global-extension, and project-level skill directory paths.
 */

const fs = require("fs");
const path = require("path");
const os = require("os");
const { expandHome } = require("../mcp/util");
const {
  dshDefaultHome,
  ompDefaultHome,
  zcodeDefaultHome,
  geminiRoot,
} = require("../tool-roots");

const APP_META = [
  { id: "claude-code", label: "Claude Code" },
  { id: "codex", label: "Codex" },
  { id: "gemini", label: "Gemini CLI" },
  { id: "kimi-code", label: "Kimi Code" },
  { id: "dsh", label: "dsh" },
  { id: "omp", label: "Oh My Pi" },
  { id: "zcode", label: "ZCode" },
  { id: "antigravity", label: "Antigravity" },
  { id: "cursor", label: "Grok Build" },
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
  return opts.dshHome || dshDefaultHome();
}

function ompAgentDir(opts = {}) {
  return opts.ompAgentDir || ompDefaultHome();
}

function zcodeHome(opts = {}) {
  return opts.zcodeHome || zcodeDefaultHome();
}

function antigravityHome(opts = {}) {
  if (opts.antigravityHome) return opts.antigravityHome;
  return path.join(geminiRoot(), "antigravity");
}

function cursorHome(opts = {}) {
  if (opts.cursorHome) return opts.cursorHome;
  return resolveHome(".cursor");
}

function grokHome(opts = {}) {
  if (opts.grokHome) return opts.grokHome;
  // Preserve test isolation when tests override cursorHome without grokHome.
  if (opts.cursorHome) return path.join(path.dirname(opts.cursorHome), ".grok");
  const env = (process.env.GROK_HOME || "").trim();
  if (env) return path.resolve(expandHome(env));
  return resolveHome(".grok");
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
      return opts.geminiSkillsDir || path.join(geminiRoot(), "skills");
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

/** Additional plugin and slash-command skill roots on this user home (excludes agent built-ins). */
function extraGlobalSkillRoots(opts = {}) {
  const agHome = antigravityHome(opts);
  const gemHome = path.dirname(agHome);
  const claudeDir = path.dirname(appSkillsDir("claude-code", opts));
  const cursorDir = cursorHome(opts);
  const grokDir = grokHome(opts);
  return [
    {
      appId: "antigravity",
      dir: path.join(gemHome, "config", "plugins"),
      scope: "plugin",
      kind: "plugin",
      sourceLabel: "Antigravity Plugins",
      maxDepth: 4,
      requireSkillMd: true,
    },
    {
      appId: "claude-code",
      dir: path.join(claudeDir, "plugins"),
      scope: "plugin",
      kind: "plugin",
      sourceLabel: "Claude Plugins",
      maxDepth: 4,
      requireSkillMd: true,
    },
    {
      appId: "claude-code",
      dir: path.join(claudeDir, "commands"),
      scope: "global",
      kind: "command",
      sourceLabel: "Claude Commands",
      maxDepth: 2,
      includeCommands: true,
      requireSkillMd: true,
    },
    {
      appId: "cursor",
      dir: path.join(grokDir, "skills"),
      scope: "global",
      kind: "skill",
      sourceLabel: "Grok Build Skills",
      maxDepth: 4,
      requireSkillMd: true,
    },
    {
      appId: "cursor",
      dir: path.join(grokDir, "commands"),
      scope: "global",
      kind: "command",
      sourceLabel: "Grok Build Commands",
      maxDepth: 2,
      includeCommands: true,
      requireSkillMd: true,
    },
    {
      appId: "cursor",
      dir: path.join(cursorDir, "commands"),
      scope: "global",
      kind: "command",
      sourceLabel: "Grok Build / Cursor Commands",
      maxDepth: 2,
      includeCommands: true,
      requireSkillMd: true,
    },
  ];
}

/** Standard project-level skill directories inside a repository root. */
function projectSkillRootsForDir(projectDir) {
  return [
    { appId: "agents", dir: path.join(projectDir, ".agents", "skills"), kind: "skill" },
    { appId: "claude-code", dir: path.join(projectDir, ".claude", "skills"), kind: "skill" },
    {
      appId: "claude-code",
      dir: path.join(projectDir, ".claude", "commands"),
      kind: "command",
      includeCommands: true,
    },
    { appId: "codex", dir: path.join(projectDir, ".codex", "skills"), kind: "skill" },
    { appId: "cursor", dir: path.join(projectDir, ".cursor", "skills"), kind: "skill" },
    { appId: "cursor", dir: path.join(projectDir, ".grok", "skills"), kind: "skill" },
    {
      appId: "cursor",
      dir: path.join(projectDir, ".grok", "commands"),
      kind: "command",
      includeCommands: true,
    },
    {
      appId: "cursor",
      dir: path.join(projectDir, ".cursor", "commands"),
      kind: "command",
      includeCommands: true,
    },
    { appId: "gemini", dir: path.join(projectDir, ".gemini", "skills"), kind: "skill" },
    { appId: "kimi-code", dir: path.join(projectDir, ".kimi-code", "skills"), kind: "skill" },
    { appId: "dsh", dir: path.join(projectDir, ".dsh", "skills"), kind: "skill" },
    { appId: "omp", dir: path.join(projectDir, ".omp", "agent", "skills"), kind: "skill" },
    { appId: "zcode", dir: path.join(projectDir, ".zcode", "skills"), kind: "skill" },
    { appId: "antigravity", dir: path.join(projectDir, ".gemini", "antigravity", "skills"), kind: "skill" },
    { appId: "github", dir: path.join(projectDir, ".github", "skills"), kind: "skill" },
  ];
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
  if (fs.existsSync(dir) || fs.existsSync(path.dirname(dir))) return true;
  if (appId === "cursor") return fs.existsSync(grokHome(opts));
  return false;
}

module.exports = {
  APP_META,
  kimiHome,
  dshHome,
  ompAgentDir,
  zcodeHome,
  antigravityHome,
  cursorHome,
  grokHome,
  codexHome,
  appSkillsDir,
  agentsSkillsDir,
  extraGlobalSkillRoots,
  projectSkillRootsForDir,
  defaultSsotDir,
  emptyApps,
  appPresent,
};
