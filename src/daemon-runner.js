"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { daemonPidFile, processIsRunning } = require("./daemon-liveness");
const { COLLECT_TTL_MS } = require("./collect");
const { loadSettings } = require("./settings");

const DEFAULT_STATUS_FILE = path.join(".doramonitor", "status.cache");

function runningDaemonPid(pidFile = daemonPidFile()) {
  try {
    const pid = Number.parseInt(fs.readFileSync(pidFile, "utf8").trim(), 10);
    return processIsRunning(pid) ? pid : null;
  } catch {
    return null;
  }
}

function atomicWrite(target, content) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content, "utf8");
  fs.renameSync(tmp, target);
}

function startDaemonRunner({
  cliHome = null,
  statusFile = null,
  pidFile = daemonPidFile(),
  renderStatus,
  loadSettings: readSettings = loadSettings,
  collect: collectUsage = require("./collect").collect,
  runSync: sync = null,
  startQuotaSampler = require("./quota-sampler").startQuotaSampler,
} = {}) {
  if (typeof renderStatus !== "function") throw new TypeError("renderStatus is required");
  const target = statusFile
    ? path.resolve(statusFile)
    : path.join(os.homedir(), DEFAULT_STATUS_FILE);
  let stopped = false;
  let stopPromise = null;
  let lastSync = 0;
  let lastBridgeRun = 0;
  let lastTickAt = Date.now();
  const pendingTasks = new Set();
  let lastSnapshot = null;
  const getSnapshot = () => {
    if (lastSnapshot && Date.now() - lastSnapshot.scannedAt < COLLECT_TTL_MS) return lastSnapshot;
    lastSnapshot = collectUsage();
    return lastSnapshot;
  };
  const track = (task) => {
    pendingTasks.add(task);
    task.finally(() => pendingTasks.delete(task)).catch(() => {});
    return task;
  };

  const tick = () => {
    if (stopped) return;
    try {
      atomicWrite(target, renderStatus(getSnapshot()) + "\n");
    } catch {
      // Keep the previous status line when a scan or write fails.
    }
  };

  const maybeSync = () => {
    if (stopped) return;
    const syncCfg = readSettings().sync || {};
    const syncEvery = Math.max(60, Number(syncCfg.syncInterval) || 300) * 1000;
    if (!syncCfg.enabled) return;
    if (Date.now() - lastSync < syncEvery) return;
    lastSync = Date.now();
    const { recordsForSync } = require("./collect");
    const task = Promise.resolve()
      .then(() => {
        const run = sync || require("./sync").runSync;
        return Promise.all([
          Promise.resolve(getSnapshot()),
          Promise.resolve(readSettings()),
          Promise.resolve(run),
        ]);
      })
      .then(([collected, settings, run]) => run(
        recordsForSync(collected),
        settings,
        collected.byTool.get("codex")?.quota
      ))
      .then((syncResult) => {
        if (stopped) return syncResult;
        try {
          const ccCfg = readSettings().ccSwitch || {};
          if (ccCfg.enabled) {
            lastBridgeRun = Date.now();
            const { runBridge } = require("./ccswitch-bridge");
            runBridge();
          }
        } catch (e) {
          console.error(`ccswitch 桥接失败: ${e && e.message ? e.message : e}`);
        }
        return syncResult;
      })
      .catch((e) => {
        console.error(`sync 失败: ${e && e.message ? e.message : e}`);
      });
    track(task);
  };

  const maybeBridge = () => {
    if (stopped) return;
    try {
      const ccCfg = readSettings().ccSwitch || {};
      if (!ccCfg.enabled) return;
      const every = Math.max(30, Number(ccCfg.interval) || 60) * 1000;
      if (Date.now() - lastBridgeRun < every) return;
      lastBridgeRun = Date.now();
      const { runBridge } = require("./ccswitch-bridge");
      runBridge();
    } catch (e) {
      console.error(`ccswitch 桥接失败: ${e && e.message ? e.message : e}`);
    }
  };

  fs.mkdirSync(path.dirname(pidFile), { recursive: true });
  fs.writeFileSync(pidFile, String(process.pid), "utf8");
  const stopSampler = startQuotaSampler(cliHome, { collect: getSnapshot });
  const heartbeat = setInterval(() => {
    try {
      const now = new Date();
      fs.utimesSync(pidFile, now, now);
    } catch {
      // The next heartbeat retries.
    }
  }, 15_000);
  heartbeat.unref();

  tick();
  maybeSync();
  const syncTimer = setInterval(maybeSync, 60_000);
  const bridgeTimer = setInterval(maybeBridge, 30_000);
  const scanTimer = setInterval(() => {
    let scanEvery = 30;
    try {
      scanEvery = Math.max(10, Number(readSettings().scan && readSettings().scan.interval) || 30);
    } catch {
      // Keep the default cadence when settings are unreadable.
    }
    if (Date.now() - lastTickAt >= scanEvery * 1000) {
      lastTickAt = Date.now();
      tick();
    }
  }, 5000);

  const stop = () => {
    if (stopped) return stopPromise || Promise.resolve();
    stopped = true;
    lastSnapshot = null;
    clearInterval(heartbeat);
    clearInterval(syncTimer);
    clearInterval(bridgeTimer);
    clearInterval(scanTimer);
    stopSampler();
    try {
      if (fs.readFileSync(pidFile, "utf8").trim() === String(process.pid)) {
        fs.unlinkSync(pidFile);
      }
    } catch {
      // The pid file is already gone or owned by another process.
    }
    const waits = [...pendingTasks];
    if (typeof stopSampler.wait === "function") waits.push(stopSampler.wait());
    stopPromise = Promise.allSettled(waits);
    return stopPromise;
  };

  return { stop, tick, maybeSync, maybeBridge, statusFile: target, pidFile };
}

module.exports = { startDaemonRunner, runningDaemonPid, atomicWrite, DEFAULT_STATUS_FILE };
