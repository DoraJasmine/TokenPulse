"use strict";

/**
 * Test runner shim: `node --test` inside an isolated temporary HOME/store
 * sandbox so test runs never touch the real ~/.doramonitor or host tool dirs.
 * Store tests that need SQLite set DORAMONITOR_DB to a tmpdir path themselves.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const sandboxRoot = fs.mkdtempSync(path.join(os.tmpdir(), "doramonitor-test-home-"));
const homeDir = path.join(sandboxRoot, "home");
const appDataDir = path.join(sandboxRoot, "appdata");
const localAppDataDir = path.join(sandboxRoot, "localappdata");
const xdgConfigDir = path.join(sandboxRoot, "xdg-config");
const xdgDataDir = path.join(sandboxRoot, "xdg-data");
for (const dir of [
  path.join(homeDir, ".doramonitor"),
  appDataDir,
  localAppDataDir,
  xdgConfigDir,
  xdgDataDir,
]) {
  fs.mkdirSync(dir, { recursive: true });
}

const env = {
  ...process.env,
  DORAMONITOR_DISABLE_STORE: "1",
  DORAMONITOR_TEST_ISOLATED: "1",
  HOME: homeDir,
  USERPROFILE: homeDir,
  APPDATA: appDataDir,
  LOCALAPPDATA: localAppDataDir,
  XDG_CONFIG_HOME: xdgConfigDir,
  XDG_DATA_HOME: xdgDataDir,
};

let status = 1;
try {
  const result = spawnSync(process.execPath, ["--test", ...process.argv.slice(2)], {
    stdio: "inherit",
    env,
  });
  status = result.status ?? 1;
} finally {
  try {
    fs.rmSync(sandboxRoot, { recursive: true, force: true });
  } catch {
    /* best effort cleanup */
  }
}

process.exit(status);
