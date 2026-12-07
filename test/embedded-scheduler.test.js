"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

process.env.DORAMONITOR_SCHEDULER_PASSIVE = "1";

const { startEmbeddedScheduler, parseArgs } = require("../src/server");

test("parseArgs understands --scheduler and --no-scheduler", () => {
  const opts = parseArgs(["node", "server.js", "--scheduler", "--port", "3999", "--no-open"]);
  assert.equal(opts.scheduler, true);
  assert.equal(opts.port, 3999);
  assert.equal(opts.open, false);
  assert.equal(parseArgs(["node", "server.js"]).scheduler, undefined);
  assert.equal(parseArgs(["node", "server.js", "--no-scheduler"]).noScheduler, true);
  assert.equal(parseArgs(["node", "server.js"]).noScheduler, undefined);
});

test("embedded scheduler starts and stops cleanly", () => {
  const ctl = startEmbeddedScheduler();
  assert.equal(typeof ctl.stop, "function");
  assert.equal(typeof ctl.triggerScan, "function");
  assert.doesNotThrow(() => ctl.stop());
  assert.doesNotThrow(() => ctl.stop());
});

test("embedded scheduler emits onEvent for a forced scan", async () => {
  const events = [];
  const ctl = startEmbeddedScheduler({
    deferToDaemon: false,
    onEvent: (msg) => events.push(msg),
  });
  try {
    await ctl.triggerScan(true);
    assert.ok(events.some((msg) => msg.type === "data-updated" && msg.kind === "collect"));
  } finally {
    ctl.stop();
  }
});

test("embedded scheduler defers to a running daemon", async () => {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const { spawn } = require("node:child_process");
  const { daemonPidFile } = require("../src/daemon-liveness");
  // Linux liveness also checks /proc cmdline for doramonitor/cli.js. The test
  // runner's own command line does not match, so stand in with a sleeper.
  const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
    argv0: "doramonitor",
  });
  const pf = daemonPidFile();
  const existed = fs.existsSync(pf);
  const prev = existed ? fs.readFileSync(pf, "utf8") : null;
  fs.mkdirSync(path.dirname(pf), { recursive: true });
  fs.writeFileSync(pf, String(sleeper.pid), "utf8");
  const events = [];
  try {
    const ctl = startEmbeddedScheduler({ onEvent: (msg) => events.push(msg) });
    await ctl.triggerScan(true);
    ctl.stop();
    assert.equal(events.some((msg) => msg.kind === "collect"), false);
  } finally {
    sleeper.kill();
    if (existed) fs.writeFileSync(pf, prev, "utf8");
    else fs.unlinkSync(pf);
  }
});

test("worker scheduler reports ready, awaits triggerScan, and stops", async () => {
  const events = [];
  const ctl = startEmbeddedScheduler({
    useWorker: true,
    deferToDaemon: false,
    onEvent: (msg) => events.push(msg),
  });
  try {
    const ready = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), 8000);
      const poll = setInterval(() => {
        if (events.some((msg) => msg.type === "worker-ready")) {
          clearTimeout(timer);
          clearInterval(poll);
          resolve(true);
        }
      }, 30);
    });
    assert.equal(ready, true);
    const done = await ctl.triggerScan(true);
    assert.equal(done?.type, "scan-done");
    assert.ok(events.some((msg) => msg.type === "data-updated" && msg.kind === "collect"));
  } finally {
    ctl.stop();
  }
});
