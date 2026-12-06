"use strict";

/**
 * SSOT → app skill sync — ported from CC Switch `services/skill/sync.rs`
 * (symlink with Windows junction fallback; copy recursive).
 */

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

function isSymlink(p) {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

function removePath(target) {
  if (!fs.existsSync(target) && !isSymlink(target)) return;
  fs.rmSync(target, { recursive: true, force: true });
}

function copyDirRecursive(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.cpSync(src, dest, { recursive: true, force: true });
}

function quotedForCmd(p) {
  const text = String(p);
  if (text.includes('"') || text.includes("%")) {
    const err = new Error(`路径不能交给 mklink: ${text}`);
    err.code = "invalid_path";
    throw err;
  }
  return `"${text}"`;
}

function createJunction(src, dest) {
  const link = path.resolve(dest);
  const target = path.resolve(src);
  const result = spawnSync(
    "cmd",
    ["/D", "/V:OFF", "/C", `mklink /J ${quotedForCmd(link)} ${quotedForCmd(target)}`],
    {
      windowsHide: true,
      encoding: "utf8",
    }
  );
  if (result.status !== 0) {
    const err = new Error(
      `mklink /J 失败: ${(result.stderr || result.stdout || "").toString().trim()}`
    );
    err.code = "junction_failed";
    throw err;
  }
}

function createSymlink(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (process.platform === "win32") {
    try {
      fs.symlinkSync(src, dest, "dir");
      return "symlink";
    } catch (error) {
      // 1314 = ERROR_PRIVILEGE_NOT_HELD — fall back to junction (CC Switch).
      if (error && error.errno !== -4048 && error.code !== "EPERM") throw error;
      createJunction(src, dest);
      return "junction";
    }
  }
  fs.symlinkSync(src, dest);
  return "symlink";
}

/**
 * @param {"auto"|"symlink"|"copy"} method
 */
function syncSkillToApp(ssotSkillDir, destSkillDir, method = "copy") {
  if (!fs.existsSync(ssotSkillDir)) {
    const err = new Error(`SSOT skill missing: ${ssotSkillDir}`);
    err.code = "ssot_missing";
    throw err;
  }
  removePath(destSkillDir);
  fs.mkdirSync(path.dirname(destSkillDir), { recursive: true });

  const trySymlink = method === "symlink" || method === "auto";
  if (trySymlink) {
    try {
      const mode = createSymlink(ssotSkillDir, destSkillDir);
      return { ok: true, method: mode };
    } catch (err) {
      if (method === "symlink") throw err;
      // auto → copy
    }
  }
  copyDirRecursive(ssotSkillDir, destSkillDir);
  return { ok: true, method: "copy" };
}

function removeSkillFromApp(destSkillDir) {
  removePath(destSkillDir);
  return { ok: true };
}

function pathsAlias(left, right) {
  if (path.resolve(left) === path.resolve(right)) return true;
  try {
    return fs.realpathSync(left) === fs.realpathSync(right);
  } catch {
    return false;
  }
}

module.exports = {
  isSymlink,
  removePath,
  copyDirRecursive,
  createSymlink,
  syncSkillToApp,
  removeSkillFromApp,
  pathsAlias,
};
