"use strict";

/**
 * Single-process background scheduler (runs inside a Worker thread in `server.js`
 * so heavy filesystem scans, session metadata enrichment, quota sampling, and
 * SSH/WebDAV syncs never block the HTTP event loop).
 *
 * Also exports `startSchedulerLoop()` for in-process / unit-test execution.
 */

const { isMainThread, parentPort, workerData } = require("worker_threads");

function safeCall(fn) {
  try {
    fn();
  } catch {
    /* ignore */
  }
}

function startSchedulerLoop({
  home = null,
  statusFile = null,
  deferToDaemon = true,
  onEvent = () => {},
} = {}) {
  const { isDaemonRunning } = require("./daemon-liveness");
  const { loadSettings } = require("./settings");
  const { collect } = require("./collect");
  const { startQuotaSampler } = require("./quota-sampler");
  const { writeStatusCache } = require("./cli");
  const { cursorHome, canRefreshCursorCloud, wakeCursorRefresh } = require("./cursor-usage");

  let stopped = false;
  let lastSync = 0;
  let lastBridgeRun = 0;
  let lastScanAt = 0;
  let scanPromise = null;
  let syncPromise = null;

  const shouldDefer = () => Boolean(deferToDaemon && isDaemonRunning());

  const runScanTick = ({ force = false } = {}) => {
    if (stopped || shouldDefer()) return Promise.resolve(null);
    if (scanPromise) return scanPromise;
    scanPromise = Promise.resolve()
      .then(() => {
        const started = Date.now();
        const collected = collect({ force, skipTtl: true });
        lastScanAt = Date.now();
        const scanMs = lastScanAt - started;
        try {
          writeStatusCache(collected, statusFile);
        } catch {
          /* best effort status cache */
        }
        try {
          const cursorDir = cursorHome();
          if (canRefreshCursorCloud(cursorDir)) wakeCursorRefresh({ home: cursorDir });
        } catch {
          /* Cursor is optional */
        }
        onEvent({
          type: "data-updated",
          kind: "collect",
          scannedAt: collected.scannedAt || lastScanAt,
          scanMs,
          changed: !collected.fromCache && (collected.rescanned || 0) > 0,
        });
        return collected;
      })
      .catch((e) => {
        onEvent({
          type: "worker-error",
          kind: "collect",
          error: String((e && e.message) || e),
        });
        return null;
      })
      .finally(() => {
        scanPromise = null;
      });
    return scanPromise;
  };

  const maybeSync = ({ force = false } = {}) => {
    if (stopped || shouldDefer()) return Promise.resolve(null);
    if (syncPromise) return syncPromise;
    let syncCfg;
    try {
      syncCfg = loadSettings().sync || {};
    } catch {
      return Promise.resolve(null);
    }
    // settings.js accepts syncInterval >= 30; clamping to 60 here silently
    // doubled the cadence the user configured.
    const syncEvery = Math.max(30, Number(syncCfg.syncInterval) || 300) * 1000;
    if (!syncCfg.enabled) return Promise.resolve(null);
    if (!force && lastSync && Date.now() - lastSync < syncEvery) return Promise.resolve(null);
    lastSync = Date.now();

    syncPromise = Promise.resolve()
      .then(() => {
        const { runSync } = require("./sync");
        const collected = collect({ force, skipTtl: force });
        if (!collected.fromCache && (collected.rescanned || 0) > 0) {
          lastScanAt = Date.now();
          onEvent({
            type: "data-updated",
            kind: "collect",
            scannedAt: collected.scannedAt || lastScanAt,
            scanMs: 0,
            changed: true,
          });
        }
        const settings = loadSettings();
        return runSync(
          collected.records,
          settings,
          collected.byTool.get("codex")?.quota
        );
      })
      .then((syncResult) => {
        try {
          const ccCfg = loadSettings().ccSwitch || {};
          if (ccCfg.enabled) {
            lastBridgeRun = Date.now();
            const { runBridge } = require("./ccswitch-bridge");
            runBridge();
          }
        } catch (e) {
          console.error(`ccswitch 桥接失败: ${e && e.message ? e.message : e}`);
        }
        onEvent({
          type: "data-updated",
          kind: "sync",
          at: Date.now(),
          peers: (syncResult?.peers || []).length,
          uploaded: syncResult?.uploaded === true,
          downloaded: syncResult?.downloaded === true,
        });
        return syncResult;
      })
      .catch((e) => {
        console.error(`sync 失败: ${e && e.message ? e.message : e}`);
        return null;
      })
      .finally(() => {
        syncPromise = null;
      });
    return syncPromise;
  };

  const maybeBridge = () => {
    if (stopped || shouldDefer()) return;
    try {
      const ccCfg = loadSettings().ccSwitch || {};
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

  const warmSessions = () => {
    if (stopped || shouldDefer()) return;
    safeCall(() => {
      const { listAllSessions } = require("./session-sources");
      listAllSessions({ status: "active" });
      onEvent({ type: "data-updated", kind: "sessions", at: Date.now() });
    });
  };

  const passive = process.env.DORAMONITOR_SCHEDULER_PASSIVE === "1";
  const stopQuotaSampler = passive
    ? () => {}
    : startQuotaSampler(home, {
        intervalMs: 60_000,
        deferToDaemon,
        onSampled: () => {
          if (!stopped) onEvent({ type: "data-updated", kind: "quota", at: Date.now() });
        },
      });

  // 5s beat checks dynamic scan.interval (10–600s, default 30s) so UI settings apply immediately.
  lastScanAt = Date.now();
  const initialScanTimer = setTimeout(() => {
    if (passive) return;
    runScanTick({ force: false });
  }, 500);
  if (typeof initialScanTimer.unref === "function") initialScanTimer.unref();

  const scanTimer = setInterval(() => {
    if (stopped || shouldDefer()) return;
    let scanEvery = 30;
    try {
      scanEvery = Math.max(10, Number(loadSettings().scan?.interval) || 30);
    } catch {
      /* keep default */
    }
    if (Date.now() - lastScanAt >= scanEvery * 1000) {
      runScanTick({ force: false });
    }
  }, 5000);
  if (typeof scanTimer.unref === "function") scanTimer.unref();

  const syncTimer = setInterval(() => maybeSync({ force: false }), 60_000);
  if (typeof syncTimer.unref === "function") syncTimer.unref();

  const bridgeTimer = setInterval(maybeBridge, 30_000);
  if (typeof bridgeTimer.unref === "function") bridgeTimer.unref();

  const warmInitial = setTimeout(warmSessions, 2500);
  if (typeof warmInitial.unref === "function") warmInitial.unref();
  const warmTimer = setInterval(warmSessions, 120_000);
  if (typeof warmTimer.unref === "function") warmTimer.unref();

  if (!passive) maybeSync({ force: false });

  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearTimeout(initialScanTimer);
    clearInterval(scanTimer);
    clearInterval(syncTimer);
    clearInterval(bridgeTimer);
    clearTimeout(warmInitial);
    clearInterval(warmTimer);
    safeCall(stopQuotaSampler);
  };

  return {
    stop,
    triggerScan: (force = false) => runScanTick({ force }),
    triggerSync: (force = true) => maybeSync({ force }),
  };
}

if (!isMainThread && parentPort) {
  const controller = startSchedulerLoop({
    home: workerData?.home || null,
    statusFile: workerData?.statusFile || null,
    deferToDaemon: workerData?.deferToDaemon !== false,
    onEvent: (msg) => {
      try {
        parentPort.postMessage(msg);
      } catch {
        /* ignore closed port */
      }
    },
  });
  parentPort.postMessage({ type: "worker-ready", at: Date.now() });
  parentPort.on("message", (msg) => {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "stop") {
      controller.stop();
      process.exit(0);
    } else if (msg.type === "trigger-scan") {
      Promise.resolve(controller.triggerScan(Boolean(msg.force)))
        .then((collected) => {
          try {
            parentPort.postMessage({
              type: "scan-done",
              reqId: msg.reqId || null,
              ok: Boolean(collected),
              scannedAt: collected?.scannedAt || null,
            });
          } catch {
            /* ignore closed port */
          }
        })
        .catch((e) => {
          try {
            parentPort.postMessage({
              type: "scan-done",
              reqId: msg.reqId || null,
              ok: false,
              error: String((e && e.message) || e),
            });
          } catch {
            /* ignore closed port */
          }
        });
    } else if (msg.type === "trigger-sync") {
      Promise.resolve(controller.triggerSync(msg.force !== false))
        .then((result) => {
          try {
            parentPort.postMessage({
              type: "sync-done",
              reqId: msg.reqId || null,
              ok: Boolean(result),
            });
          } catch {
            /* ignore closed port */
          }
        })
        .catch((e) => {
          try {
            parentPort.postMessage({
              type: "sync-done",
              reqId: msg.reqId || null,
              ok: false,
              error: String((e && e.message) || e),
            });
          } catch {
            /* ignore closed port */
          }
        });
    }
  });
}

module.exports = { startSchedulerLoop };
