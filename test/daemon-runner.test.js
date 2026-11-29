"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { startDaemonRunner, runningDaemonPid } = require("../src/daemon-runner");

function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dora-daemon-runner-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test("daemon runner writes status, follows scan cadence and stops cleanly", (t) => {
  const root = tempRoot(t);
  const statusFile = path.join(root, "status.cache");
  const pidFile = path.join(root, "daemon.pid");
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: Date.now() });
  let renders = 0;
  let samplerStops = 0;
  const runner = startDaemonRunner({
    statusFile,
    pidFile,
    renderStatus: () => `status-${++renders}`,
    loadSettings: () => ({ scan: { interval: 10 }, sync: {}, ccSwitch: {} }),
    startQuotaSampler: () => () => { samplerStops += 1; },
  });

  assert.equal(renders, 1);
  assert.equal(fs.readFileSync(statusFile, "utf8"), "status-1\n");
  assert.equal(fs.readFileSync(pidFile, "utf8"), String(process.pid));

  t.mock.timers.tick(15_000);
  assert.equal(renders, 2);
  assert.equal(fs.readFileSync(statusFile, "utf8"), "status-2\n");

  runner.stop();
  runner.stop();
  assert.equal(samplerStops, 1);
  assert.equal(fs.existsSync(pidFile), false);
  t.mock.timers.tick(60_000);
  assert.equal(renders, 2);
});

test("runningDaemonPid returns only a live owner", (t) => {
  const root = tempRoot(t);
  const pidFile = path.join(root, "daemon.pid");
  assert.equal(runningDaemonPid(pidFile), null);
  fs.writeFileSync(pidFile, String(process.pid), "utf8");
  assert.equal(runningDaemonPid(pidFile), process.pid);
  fs.writeFileSync(pidFile, "not-a-pid", "utf8");
  assert.equal(runningDaemonPid(pidFile), null);
});
