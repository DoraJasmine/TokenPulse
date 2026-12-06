"use strict";

const fs = require("fs");
const path = require("path");
const os = require("os");

const WINDOWS_WRAP_COMMANDS = [
  "npx",
  "npm",
  "pnpm",
  "yarn",
  "bun",
  "deno",
  "uv",
  "uvx",
];

function atomicWriteText(target, content, { mode = 0o600 } = {}) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = path.join(
    path.dirname(target),
    `.${path.basename(target)}.tmp-${process.pid}-${Date.now()}`
  );
  try {
    fs.writeFileSync(tmp, content, { encoding: "utf8", mode });
    fs.renameSync(tmp, target);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    throw err;
  }
}

function atomicWriteJson(target, value) {
  atomicWriteText(target, `${JSON.stringify(value, null, 2)}\n`);
}

function readJsonObject(filePath, { missing = null } = {}) {
  if (!fs.existsSync(filePath)) return missing;
  const text = fs.readFileSync(filePath, "utf8");
  const value = JSON.parse(text);
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    const err = new Error(`Invalid JSON object: ${filePath}`);
    err.code = "invalid_json";
    throw err;
  }
  return value;
}

/** CC Switch Windows wrap for npx/npm-style stdio commands. */
function wrapCommandForWindows(obj) {
  if (process.platform !== "win32") return;
  if (!obj || typeof obj !== "object") return;
  const serverType = typeof obj.type === "string" ? obj.type : "stdio";
  if (serverType !== "stdio") return;
  const cmd = typeof obj.command === "string" ? obj.command : "";
  if (!cmd) return;
  if (/^cmd(\.exe)?$/i.test(cmd)) return;
  const cmdName = path.parse(cmd).name || cmd;
  if (!WINDOWS_WRAP_COMMANDS.some((c) => c.toLowerCase() === cmdName.toLowerCase())) return;
  const originalArgs = Array.isArray(obj.args) ? obj.args.slice() : [];
  obj.command = "cmd";
  obj.args = ["/c", cmd, ...originalArgs];
}

function expandHome(p) {
  if (!p) return p;
  if (p === "~") return os.homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(os.homedir(), p.slice(2));
  return p;
}

function resolveHomePath(...parts) {
  return path.join(os.homedir(), ...parts);
}

module.exports = {
  atomicWriteText,
  atomicWriteJson,
  readJsonObject,
  wrapCommandForWindows,
  expandHome,
  resolveHomePath,
};
