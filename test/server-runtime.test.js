"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

function waitForMessage(child, predicate, stderr) {
  return new Promise((resolve, reject) => {
    let buffer = "";
    const timeout = setTimeout(() => cleanup(new Error("timed out waiting for managed server")), 10_000);
    const cleanup = (err, message) => {
      clearTimeout(timeout);
      child.stdout.off("data", onData);
      child.off("exit", onExit);
      if (err) reject(err);
      else resolve(message);
    };
    const onData = (chunk) => {
      buffer += chunk.toString("utf8");
      let newline;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        try {
          const message = JSON.parse(line);
          if (predicate(message)) return cleanup(null, message);
        } catch {
          // Human-readable startup logs are not part of the control protocol.
        }
      }
    };
    const onExit = (code) => cleanup(new Error(`managed server exited early (${code}): ${stderr()}`));
    child.stdout.on("data", onData);
    child.once("exit", onExit);
  });
}

function startManaged(t, { existingDaemon = false } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "dora-managed-server-"));
  const dataDir = path.join(home, ".doramonitor");
  fs.mkdirSync(dataDir, { recursive: true });
  if (existingDaemon) fs.writeFileSync(path.join(dataDir, "daemon.pid"), String(process.pid), "utf8");
  const child = spawn(process.execPath, [
    path.join(__dirname, "..", "src", "server.js"),
    "--managed",
    "--with-daemon",
    "--port",
    "0",
    "--no-open",
  ], {
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      DORAMONITOR_DISABLE_STORE: "1",
      DORAMONITOR_TEST_ISOLATED: "1",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
  t.after(() => {
    if (child.exitCode === null) child.kill();
    fs.rmSync(home, { recursive: true, force: true });
  });
  return { child, home, stderr: () => stderr };
}

function waitForExit(child) {
  return new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
}

test("managed server reports a real random port and shuts down over stdio", async (t) => {
  const { child, home, stderr } = startManaged(t);
  const ready = await waitForMessage(child, (m) => m.type === "ready", stderr);
  assert.ok(ready.port > 0);
  assert.equal(ready.withDaemon, true);
  assert.equal(ready.product, "doramonitor");

  const health = await (await fetch(`http://127.0.0.1:${ready.port}/api/health`)).json();
  assert.equal(health.product, "doramonitor");
  assert.equal(health.apiVersion, 1);
  assert.equal(typeof health.version, "string");

  const stopped = waitForMessage(child, (m) => m.type === "stopped", stderr);
  const exited = waitForExit(child);
  child.stdin.write(JSON.stringify({ type: "shutdown" }) + "\n");
  await stopped;
  assert.equal((await exited).code, 0);
  assert.equal(fs.existsSync(path.join(home, ".doramonitor", "daemon.pid")), false);
});

test("managed server exits when its control input closes", async (t) => {
  const { child, stderr } = startManaged(t);
  await waitForMessage(child, (m) => m.type === "ready", stderr);
  const stopped = waitForMessage(child, (m) => m.type === "stopped", stderr);
  const exited = waitForExit(child);
  child.stdin.end();
  await stopped;
  assert.equal((await exited).code, 0);
});

test("managed web defers to an existing daemon", async (t) => {
  const { child, stderr } = startManaged(t, { existingDaemon: true });
  const ready = await waitForMessage(child, (m) => m.type === "ready", stderr);
  assert.equal(ready.withDaemon, false);
  assert.equal(ready.externalDaemonPid, process.pid);
  const stopped = waitForMessage(child, (m) => m.type === "stopped", stderr);
  const exited = waitForExit(child);
  child.stdin.write(JSON.stringify({ type: "shutdown" }) + "\n");
  await stopped;
  assert.equal((await exited).code, 0);
});
