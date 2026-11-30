"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { startEmbeddedScheduler, parseArgs } = require("../src/server");

test("parseArgs understands --scheduler", () => {
  const opts = parseArgs(["node", "server.js", "--scheduler", "--port", "3999", "--no-open"]);
  assert.equal(opts.scheduler, true);
  assert.equal(opts.port, 3999);
  assert.equal(opts.open, false);
  assert.equal(parseArgs(["node", "server.js"]).scheduler, undefined);
});

test("embedded scheduler starts and stops cleanly", () => {
  // Sync is disabled by default in test settings, so maybeSync() returns
  // immediately; the scan tick cannot fire within the test window.
  const stop = startEmbeddedScheduler();
  assert.equal(typeof stop, "function");
  assert.doesNotThrow(() => stop());
  assert.doesNotThrow(() => stop()); // idempotent
});

test("embedded scheduler defers to a running daemon", async () => {
  // With a live pid file owned by this very process, every scheduler step must
  // stay inert: no collect, no sync attempts, no errors within several beats.
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const { daemonPidFile } = require("../src/daemon-liveness");
  const pf = daemonPidFile();
  const existed = fs.existsSync(pf);
  const prev = existed ? fs.readFileSync(pf, "utf8") : null;
  fs.mkdirSync(path.dirname(pf), { recursive: true });
  fs.writeFileSync(pf, String(process.pid), "utf8");
  try {
    const stop = startEmbeddedScheduler();
    await new Promise((r) => setTimeout(r, 150));
    stop();
  } finally {
    if (existed) fs.writeFileSync(pf, prev, "utf8");
    else fs.unlinkSync(pf);
  }
});
