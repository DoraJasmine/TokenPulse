"use strict";

const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

function directorySize(root) {
  let bytes = 0;
  let files = 0;
  if (!fs.existsSync(root)) return { bytes, files };
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) {
      const nested = directorySize(full);
      bytes += nested.bytes;
      files += nested.files;
    } else if (entry.isFile()) {
      bytes += fs.statSync(full).size;
      files += 1;
    }
  }
  return { bytes, files };
}

function prepareDesktopRuntime({ rootDir = path.join(__dirname, ".."), build = true } = {}) {
  const runtime = path.join(rootDir, "src-tauri", "resources", "runtime");
  fs.rmSync(runtime, { recursive: true, force: true });
  fs.mkdirSync(runtime, { recursive: true });
  for (const name of ["package.json", "package-lock.json"]) {
    fs.copyFileSync(path.join(rootDir, name), path.join(runtime, name));
  }
  const npmArgs = ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund", "--prefix", runtime];
  const npmCommand = process.platform === "win32" ? (process.env.ComSpec || "cmd.exe") : "npm";
  const commandArgs = process.platform === "win32" ? ["/d", "/c", "npm", ...npmArgs] : npmArgs;
  execFileSync(npmCommand, commandArgs, { cwd: rootDir, stdio: "inherit" });
  if (build) {
    execFileSync(process.execPath, [path.join(rootDir, "node_modules", "vite", "bin", "vite.js"), "build"], { cwd: rootDir, stdio: "inherit" });
  }
  for (const name of ["src", "dist"]) {
    fs.cpSync(path.join(rootDir, name), path.join(runtime, name), { recursive: true });
  }
  for (const name of ["LICENSE", "NOTICE"]) {
    fs.copyFileSync(path.join(rootDir, name), path.join(runtime, name));
  }
  const report = directorySize(runtime);
  console.log(JSON.stringify({ runtime, ...report, mib: Number((report.bytes / 1024 / 1024).toFixed(2)) }, null, 2));
  return { runtime, ...report };
}

if (require.main === module) {
  prepareDesktopRuntime({ build: !process.argv.includes("--skip-build") });
}

module.exports = { directorySize, prepareDesktopRuntime };
