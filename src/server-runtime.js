"use strict";

const { startDaemonRunner, runningDaemonPid } = require("./daemon-runner");
const { startQuotaSampler } = require("./quota-sampler");
const store = require("./store");
const pkg = require("../package.json");

async function listen(server, port, host) {
  await new Promise((resolve, reject) => {
    const onError = (err) => reject(err);
    server.once("error", onError);
    server.listen(port, host, () => {
      server.removeListener("error", onError);
      resolve();
    });
  });
}

function statusRenderer(home) {
  const { parseArgs, renderOnce } = require("./cli");
  const opts = parseArgs(["node", "cli.js"]);
  if (home) opts.home = home;
  return (snapshot) => renderOnce(opts, snapshot);
}

async function startServer({
  createServer,
  home = null,
  host = "127.0.0.1",
  port = 3847,
  withDaemon = false,
} = {}) {
  if (typeof createServer !== "function") throw new TypeError("createServer is required");
  const server = createServer(home, host);
  await listen(server, port, host);

  let runner = null;
  let stopSampler = null;
  let externalDaemonPid = null;
  try {
    if (withDaemon) {
      externalDaemonPid = runningDaemonPid();
      if (!externalDaemonPid || externalDaemonPid === process.pid) {
        externalDaemonPid = null;
        runner = startDaemonRunner({ cliHome: home, renderStatus: statusRenderer(home) });
      }
    }
    if (!runner) stopSampler = startQuotaSampler(home, { deferToDaemon: true });
  } catch (err) {
    await new Promise((resolve) => server.close(resolve));
    store.close();
    throw err;
  }

  const address = server.address();
  const actualPort = address && typeof address === "object" ? address.port : port;
  const publicHost = !host || host === "::" || host === "0.0.0.0" ? "127.0.0.1" : host;
  let stopPromise = null;
  const stop = () => {
    if (stopPromise) return stopPromise;
    if (stopSampler) stopSampler();
    const background = runner
      ? runner.stop()
      : Promise.resolve(stopSampler && typeof stopSampler.wait === "function" ? stopSampler.wait() : undefined);
    stopPromise = (async () => {
      await new Promise((resolve) => {
        server.close(resolve);
        server.closeIdleConnections?.();
      });
      let timeout;
      await Promise.race([
        background,
        new Promise((resolve) => { timeout = setTimeout(resolve, 5000); }),
      ]).finally(() => clearTimeout(timeout));
      store.close();
    })();
    return stopPromise;
  };

  return {
    server,
    stop,
    runner,
    externalDaemonPid,
    host,
    port: actualPort,
    url: `http://${publicHost.includes(":") && !publicHost.startsWith("[") ? `[${publicHost}]` : publicHost}:${actualPort}`,
    withDaemon: Boolean(runner),
  };
}

function attachManagedControls(runtime, input, output) {
  let shutdownPromise = null;
  let buffer = "";
  const write = (message) => output.write(JSON.stringify(message) + "\n");
  const shutdown = () => {
    if (shutdownPromise) return shutdownPromise;
    write({ type: "stopping", product: "doramonitor" });
    shutdownPromise = runtime.stop().then(() => {
      input.pause();
      process.exitCode = 0;
      output.write(JSON.stringify({ type: "stopped", product: "doramonitor" }) + "\n", () => process.exit(0));
    }).catch((err) => {
      write({ type: "error", message: String(err && err.message ? err.message : err) });
      process.exitCode = 1;
    });
    return shutdownPromise;
  };

  if (input) {
    input.setEncoding("utf8");
    input.on("data", (chunk) => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        try {
          const message = JSON.parse(line);
          if (message.type === "shutdown") shutdown();
          else write({ type: "error", message: "unknown_control_message" });
        } catch {
          write({ type: "error", message: "invalid_control_message" });
        }
      }
    });
    input.on("end", shutdown);
    input.on("error", shutdown);
  }

  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  write({
    type: "ready",
    product: "doramonitor",
    version: pkg.version,
    apiVersion: 1,
    pid: process.pid,
    port: runtime.port,
    withDaemon: runtime.withDaemon,
    externalDaemonPid: runtime.externalDaemonPid,
  });
  return shutdown;
}

async function runServer({ managed = false, input = process.stdin, output = process.stdout, ...opts } = {}) {
  const runtime = await startServer(opts);
  if (managed) return { ...runtime, shutdown: attachManagedControls(runtime, input, output) };
  const shutdown = () => runtime.stop();
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  return { ...runtime, shutdown };
}

module.exports = { startServer, runServer, attachManagedControls };
