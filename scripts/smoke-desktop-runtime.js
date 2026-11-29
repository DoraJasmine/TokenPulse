"use strict";

const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const { defaultTarget } = require("./fetch-node-sidecar");

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function smokeDesktopRuntime({ rootDir = path.join(__dirname, ".."), target = defaultTarget() } = {}) {
  const executable = path.join(rootDir, "src-tauri", "binaries", `dora-node-${target}${target.includes("windows") ? ".exe" : ""}`);
  const server = path.join(rootDir, "src-tauri", "resources", "runtime", "src", "server.js");
  if (!fs.existsSync(executable) || !fs.existsSync(server)) {
    throw new Error("Desktop runtime is missing; run npm run desktop:node and npm run desktop:prepare first");
  }
  const smokeRoot = path.join(rootDir, ".tmp");
  fs.mkdirSync(smokeRoot, { recursive: true });
  const home = fs.mkdtempSync(path.join(smokeRoot, "dora-desktop-smoke-"));
  for (const dir of [".doramonitor", "appdata", "localappdata", ".config", ".local/share"]) {
    fs.mkdirSync(path.join(home, dir), { recursive: true });
  }
  const ready = deferred();
  const stopped = deferred();
  let stderr = "";
  let buffer = "";
  const child = spawn(executable, [
    "--max-old-space-size=192",
    server,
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
      APPDATA: path.join(home, "appdata"),
      LOCALAPPDATA: path.join(home, "localappdata"),
      DORAMONITOR_TEST_ISOLATED: "1",
    },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  const timeout = setTimeout(() => {
    child.kill();
    ready.reject(new Error(`Desktop runtime smoke timed out: ${stderr}`));
    stopped.reject(new Error(`Desktop runtime smoke timed out: ${stderr}`));
  }, 30_000);
  try {
    child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let newline;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        const message = JSON.parse(line);
        if (message.type === "ready") ready.resolve(message);
        if (message.type === "stopped") stopped.resolve(message);
      }
    });
    child.once("exit", (code) => {
      if (code !== 0) {
        ready.reject(new Error(`Desktop runtime exited (${code}): ${stderr}`));
        stopped.reject(new Error(`Desktop runtime exited (${code}): ${stderr}`));
      }
    });
    const readyMessage = await ready.promise;
    const response = await fetch(`http://127.0.0.1:${readyMessage.port}/api/health`);
    const health = await response.json();
    if (!response.ok || health.product !== "doramonitor" || health.apiVersion !== 1) {
      throw new Error(`Unexpected health response: ${JSON.stringify(health)}`);
    }
    child.stdin.write(JSON.stringify({ type: "shutdown" }) + "\n");
    await stopped.promise;
    const exitCode = await exited;
    if (exitCode !== 0) throw new Error(`Desktop runtime exited with ${exitCode}: ${stderr}`);
    console.log(JSON.stringify({ ok: true, target, port: readyMessage.port, health }, null, 2));
  } finally {
    clearTimeout(timeout);
    if (child.exitCode === null) child.kill();
    fs.rmSync(home, { recursive: true, force: true });
  }
}

if (require.main === module) {
  smokeDesktopRuntime().catch((err) => {
    console.error(err && err.message ? err.message : err);
    process.exitCode = 1;
  });
}

module.exports = { smokeDesktopRuntime };
