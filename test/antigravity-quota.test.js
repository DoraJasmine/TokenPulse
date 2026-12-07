"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const {
  daemonFolder,
  readLanguageServers,
  parseWindows,
  parsePlan,
  getAntigravityQuota,
} = require("../src/antigravity-quota");
const { classifyQuotaModel, belongsToQuota } = require("../src/quota-models");
const { samplesFromQuota } = require("../src/quota-estimator-store");
const { getQuotaIntegration, resolveQuotaTool } = require("../src/quota-tool");
const { newestSyncedToolQuota } = require("../src/tool-quota-service");

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "ag-quota-"));
}

test("daemon folder resolves under .gemini/antigravity", () => {
  // Platform-shaped home (path separators differ between Windows and POSIX).
  const geminiHome = path.join(os.tmpdir(), "ag-quota-fake-home");
  assert.equal(daemonFolder(geminiHome), path.join(geminiHome, "antigravity", "daemon"));
  assert.equal(daemonFolder(path.join(geminiHome, "antigravity")), path.join(geminiHome, "antigravity", "daemon"));
});

test("readLanguageServers skips incomplete hub files", () => {
  const root = tmpDir();
  const daemon = path.join(root, "antigravity", "daemon");
  fs.mkdirSync(daemon, { recursive: true });
  fs.writeFileSync(path.join(daemon, "hub_64335.json"), JSON.stringify({
    pid: process.pid,
    httpsPort: 64334,
    httpPort: 64335,
    lsVersion: "2.32.1",
    csrfToken: "token-a",
  }));
  fs.writeFileSync(path.join(daemon, "hub_1.json"), JSON.stringify({ pid: 1, httpsPort: 0, httpPort: 0, csrfToken: "no-port" }));
  fs.writeFileSync(path.join(daemon, "hub_2.json"), JSON.stringify({ pid: 2, httpsPort: 10, httpPort: 11 }));
  fs.writeFileSync(path.join(daemon, "hub_3.json"), "{not json");
  fs.writeFileSync(path.join(daemon, "other.json"), JSON.stringify({ pid: 4, httpsPort: 10, httpPort: 11, csrfToken: "other" }));

  const servers = readLanguageServers(daemon);
  assert.equal(servers.length, 1);
  assert.equal(servers[0].pid, process.pid);
  assert.equal(servers[0].httpPort, 64335);
  assert.equal(servers[0].token, "token-a");
  assert.equal(servers[0].alive, true);
  assert.equal(readLanguageServers(path.join(root, "none")).length, 0);
});

test("parseWindows maps Gemini buckets to session/weekly and keeps others as display buckets", () => {
  const windows = parseWindows({
    groups: [
      {
        displayName: "Gemini Models",
        buckets: [
          { bucketId: "gemini-5h", window: "5h", remainingFraction: 0.6, resetTime: "2026-11-28T12:00:00Z" },
          { bucketId: "gemini-weekly", window: "weekly", remainingFraction: 0.9, resetTime: "2026-12-01T00:00:00Z" },
        ],
      },
      {
        displayName: "Claude and GPT models",
        buckets: [
          { bucketId: "3p-5h", window: "5h", remainingFraction: 0.25, resetTime: "2026-11-28T10:00:00Z" },
          { bucketId: "3p-weekly", window: "weekly", remainingFraction: 0.5, resetTime: "2026-12-02T00:00:00Z", disabled: true },
        ],
      },
      {
        displayName: "Gemini 4 Argon",
        buckets: [
          { bucketId: "gemini-argon-weekly", window: "weekly", remainingFraction: 1, resetTime: "2026-12-03T00:00:00Z" },
        ],
      },
    ],
  });
  assert.deepEqual(
    windows.map((w) => [w.bucketId, w.kind, w.label, Math.round(w.usedPercent)]),
    [
      ["gemini-5h", "session", "Gemini · 5 小时", 40],
      ["gemini-weekly", "weekly", "Gemini · 每周", 10],
      ["3p-5h", "bucket", "Claude · 5 小时", 75],
      ["gemini-argon-weekly", "bucket", "Argon · 每周", 0],
    ]
  );
  assert.equal(parsePlan({ userStatus: { userTier: { name: "Google AI Pro" } } }), "Google AI Pro");
});

test("samplesFromQuota only keeps Gemini session/weekly kinds", () => {
  const samples = samplesFromQuota({
    available: true,
    accountKey: "antigravity:default",
    windows: [
      { kind: "session", usedPercent: 40, resetsAt: "a" },
      { kind: "weekly", usedPercent: 10, resetsAt: "b" },
      { kind: "bucket", usedPercent: 75, resetsAt: "c" },
    ],
  }, "antigravity", "hub-rpc", Date.parse("2026-11-28T08:00:00Z"));
  assert.equal(samples.length, 2);
  assert.deepEqual(samples.map((s) => s.window), ["session", "weekly"]);
  assert.equal(samples[0].quotaProvider, "antigravity");
});

test("antigravity Gemini usage maps to antigravity quota; Claude AG usage does not", () => {
  const gemini = { tool: "antigravity", model: "gemini-4-hydrogen", modelResolved: "gemini-4-hydrogen" };
  const neon = { tool: "antigravity", model: "gemini-4-neon", modelResolved: "gemini-4-neon" };
  const claude = { tool: "antigravity", model: "claude-opus-5-5-high", modelResolved: "claude-opus-5-5-high" };
  const otherGemini = { tool: "omp", model: "gemini-3-flash", modelResolved: "gemini-3-flash" };
  assert.equal(classifyQuotaModel(gemini).quotaProvider, "antigravity");
  assert.equal(belongsToQuota(gemini, "antigravity"), true);
  assert.equal(classifyQuotaModel(neon).quotaProvider, "antigravity");
  assert.equal(belongsToQuota(neon, "antigravity"), true);
  assert.equal(classifyQuotaModel(claude).reason, "irrelevant_model");
  assert.equal(belongsToQuota(claude, "antigravity"), false);
  assert.equal(classifyQuotaModel(otherGemini).quotaProvider, null);
});

test("quota-tool registers antigravity with estimation", () => {
  assert.equal(resolveQuotaTool({ tool: "antigravity" }), "antigravity");
  assert.equal(getQuotaIntegration("antigravity")?.quotaProvider, "antigravity");
  assert.equal(getQuotaIntegration("antigravity")?.capabilities.estimation, true);
});

test("getAntigravityQuota talks to a live local hub", async () => {
  const root = tmpDir();
  const daemon = path.join(root, "antigravity", "daemon");
  fs.mkdirSync(daemon, { recursive: true });

  const server = http.createServer((req, res) => {
    assert.equal(req.headers["x-codeium-csrf-token"], "live-token");
    assert.equal(req.headers["connect-protocol-version"], "1");
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      const method = String(req.url || "").split("/").pop();
      res.setHeader("Content-Type", "application/json");
      if (method === "GetUserStatus") {
        res.end(JSON.stringify({
          userStatus: { userTier: { name: "Pro" } },
          groups: [{
            displayName: "Gemini Models",
            buckets: [
              { bucketId: "gemini-5h", window: "5h", remainingFraction: 0.8, resetTime: "2026-11-28T18:00:00Z" },
            ],
          }],
        }));
        return;
      }
      if (method === "RetrieveUserQuotaSummary") {
        res.end(JSON.stringify({
          groups: [{
            displayName: "Gemini Models",
            buckets: [
              { bucketId: "gemini-5h", window: "5h", remainingFraction: 0.7, resetTime: "2026-11-28T18:00:00Z" },
              { bucketId: "gemini-weekly", window: "weekly", remainingFraction: 0.95, resetTime: "2026-12-01T00:00:00Z" },
            ],
          }],
        }));
        return;
      }
      res.statusCode = 404;
      res.end("{}");
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  fs.writeFileSync(path.join(daemon, `hub_${port}.json`), JSON.stringify({
    pid: process.pid,
    httpsPort: 0,
    httpPort: port,
    csrfToken: "live-token",
  }));

  try {
    const quota = await getAntigravityQuota({ force: true, home: root });
    assert.equal(quota.available, true);
    assert.equal(quota.plan, "Pro");
    assert.equal(quota.windows.length, 2);
    assert.equal(quota.windows[0].kind, "session");
    assert.equal(Math.round(quota.windows[0].usedPercent), 30);
    assert.equal(quota.windows[1].kind, "weekly");
    assert.equal(quota.source, "hub-rpc");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("getAntigravityQuota reports hub_not_running when pid is dead", async () => {
  // A pid that does not exist on ANY platform (pid 1 is init on Linux).
  let deadPid = 4_000_000;
  for (let p = 2_000_000; p < 2_000_100; p += 1) {
    try {
      process.kill(p, 0);
    } catch {
      deadPid = p;
      break;
    }
  }
  const root = tmpDir();
  const daemon = path.join(root, "antigravity", "daemon");
  fs.mkdirSync(daemon, { recursive: true });
  fs.writeFileSync(path.join(daemon, "hub_9.json"), JSON.stringify({
    pid: deadPid,
    httpsPort: 0,
    httpPort: 9,
    csrfToken: "dead",
  }));
  const quota = await getAntigravityQuota({ force: true, home: root });
  assert.equal(quota.available, false);
  assert.equal(quota.reason, "hub_not_running");
});

test("newestSyncedToolQuota falls back to newest peer antigravity snapshot when local hub is unavailable", () => {
  const unavailable = { available: false, reason: "hub_not_found", windows: [] };
  const olderPeer = {
    device: "win-old",
    quotas: [{
      tool: "antigravity",
      accountKey: "antigravity:default",
      snapshot: {
        available: true,
        fetchedAt: "2026-12-06T08:00:00.000Z",
        windows: [{ kind: "session", label: "Gemini · 5h", usedPercent: 10 }],
      },
    }],
  };
  const newerPeer = {
    device: "win-desktop",
    quotas: [{
      tool: "antigravity",
      accountKey: "antigravity:default",
      snapshot: {
        available: true,
        fetchedAt: "2026-12-06T12:00:00.000Z",
        windows: [{ kind: "session", label: "Gemini · 5h", usedPercent: 25 }],
      },
    }],
  };
  const merged = newestSyncedToolQuota(unavailable, [olderPeer, newerPeer], "antigravity");
  assert.equal(merged.available, true);
  assert.equal(merged.peer, true);
  assert.equal(merged.peerDevice, "win-desktop");
  assert.equal(merged.windows[0].usedPercent, 25);

  const liveLocal = { available: true, source: "hub-rpc", windows: [{ kind: "session", usedPercent: 42 }] };
  assert.strictEqual(newestSyncedToolQuota(liveLocal, [newerPeer], "antigravity"), liveLocal);
});
