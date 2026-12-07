"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  buildLocalManifest,
  diffManifests,
  syncManifestsWithUsage,
  localManifestName,
} = require("../src/config-manifest-sync");
test("buildLocalManifest includes sanitized mcp/skills without tokens", () => {
  const m = buildLocalManifest({
    sync: { deviceName: "DevBox" },
    sessionNode: { allowRemoteRead: true, token: "secret" },
  });
  assert.equal(m.kind, "doramonitor-mcp-skills");
  assert.equal(m.device, "DevBox");
  assert.equal(m.sessionNode.allowRemoteRead, true);
  assert.equal(m.sessionNode.token, undefined);
  assert.ok(m.sessionNode.version);
  assert.ok(m.mcp);
  assert.ok(m.skills);
});

test("manifestToMcpList / SkillsList shape peer matrix for UI", () => {
  const { manifestToMcpList, manifestToSkillsList } = require("../src/config-manifest-sync");
  const peer = {
    device: "Other",
    exportedAt: "2026-01-01T00:00:00.000Z",
    mcp: {
      apps: ["claude-code", "codex"],
      servers: [{ id: "s1", name: "S1", apps: { "claude-code": true } }],
    },
    skills: {
      apps: ["claude-code"],
      syncMethod: "copy",
      skills: [{ id: "x", directory: "x", name: "X", apps: { "claude-code": true } }],
    },
  };
  const mcp = manifestToMcpList(peer);
  assert.equal(mcp.readOnly, true);
  assert.equal(mcp.mode, "manifest");
  assert.equal(mcp.servers.length, 1);
  assert.equal(mcp.apps.length, 2);
  const skills = manifestToSkillsList(peer);
  assert.equal(skills.readOnly, true);
  assert.equal(skills.skills.length, 1);
  assert.equal(skills.unmanaged.length, 0);
});

test("diffManifests reports added mcp servers", () => {
  const local = {
    mcp: { servers: [{ id: "a", apps: { "claude-code": true } }] },
    skills: { skills: [] },
  };
  const peer = {
    device: "Other",
    mcp: {
      servers: [
        { id: "a", apps: { "claude-code": true, codex: true } },
        { id: "b", apps: { codex: true } },
      ],
    },
    skills: { skills: [{ directory: "x", apps: { "claude-code": true } }] },
  };
  const d = diffManifests(local, peer);
  assert.equal(d.mcpAdded.length, 1);
  assert.equal(d.mcpAdded[0].id, "b");
  assert.equal(d.mcpChanged.length, 1);
  assert.equal(d.skillsAdded.length, 1);
  assert.equal(d.empty, false);
});

test("syncManifestsWithUsage writes sibling file in local sync dir", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "doramonitor-cfg-"));
  const settings = {
    sync: {
      enabled: true,
      backend: "local",
      deviceName: "BoxA",
      local: { path: root },
    },
    sessionNode: { allowRemoteRead: false },
  };
  const out = syncManifestsWithUsage(settings, { uploaded: true });
  assert.equal(out.uploaded, true);
  const file = path.join(root, "ai-usage-monitor", localManifestName("BoxA"));
  assert.equal(fs.existsSync(file), true);
  const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(parsed.device, "BoxA");
});

test("WebDAV manifest sync uploads own manifest, downloads peer manifests, and excludes own device from listHubPeerDevices", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "doramonitor-webdav-cfg-"));
  t.mock.method(os, "homedir", () => home);

  const store = new Map();
  const calls = [];
  const origFetch = global.fetch;
  t.after(() => {
    global.fetch = origFetch;
  });

  // Pre-seed wsl manifest on WebDAV
  store.set(
    "ai-usage-monitor/wsl.mcp-skills.json",
    JSON.stringify({
      kind: "doramonitor-mcp-skills",
      version: 1,
      device: "wsl",
      exportedAt: "2026-12-06T12:00:00.000Z",
      mcp: { apps: ["claude-code", "codex"], servers: [{ id: "srv-wsl", name: "srv-wsl", apps: { codex: true }, server: { type: "stdio", command: "node" } }] },
      skills: { apps: ["claude-code"], syncMethod: "copy", skills: [] },
      sessionNode: { sessionPort: 3848, allowRemoteRead: true, version: "2.6.0" },
    })
  );

  global.fetch = async (url, init = {}) => {
    calls.push({ url, method: init.method });
    const rel = String(url).replace("https://dav.example.test/remote/", "");
    if (init.method === "MKCOL") {
      return { status: 201, text: async () => "" };
    }
    if (init.method === "PUT") {
      store.set(rel, String(init.body || ""));
      return { status: 201, text: async () => "" };
    }
    if (init.method === "PROPFIND") {
      const hrefs = [...store.keys()]
        .map((k) => `<D:response><D:href>/remote/${k}</D:href></D:response>`)
        .join("");
      return {
        status: 207,
        text: async () => `<?xml version="1.0"?><D:multistatus xmlns:D="DAV:">${hrefs}</D:multistatus>`,
      };
    }
    if (init.method === "GET") {
      const hit = store.get(rel);
      if (!hit) return { status: 404, text: async () => "" };
      return { status: 200, text: async () => hit };
    }
    return { status: 405, text: async () => "" };
  };

  // Also plant a stale own-device manifest in peer-config to verify cleanup + filtering
  const { saveManifestToCache, loadCachedManifests, listHubPeerDevices } = require("../src/config-manifest-sync");
  saveManifestToCache({
    kind: "doramonitor-mcp-skills",
    version: 1,
    device: "windows",
    mcp: { apps: [], servers: [] },
    skills: { apps: [], skills: [] },
  });

  const settings = {
    sync: {
      enabled: true,
      backend: "webdav",
      deviceName: "windows",
      webdav: { url: "https://dav.example.test/remote", username: "u", password: "p" },
    },
    sessionNode: { allowRemoteRead: false },
  };

  const out = await syncManifestsWithUsage(settings, { uploaded: true, downloaded: true });
  assert.equal(out.uploaded, true);
  assert.equal(out.downloaded, true);
  assert.ok(store.has("ai-usage-monitor/windows.mcp-skills.json"));
  assert.equal(out.peers.map((p) => p.device).includes("wsl"), true);
  assert.equal(out.peers.map((p) => p.device).includes("windows"), false);
  assert.ok(calls.some((c) => c.method === "PUT" && c.url.endsWith("/windows.mcp-skills.json")));

  const cached = loadCachedManifests(settings);
  assert.deepEqual(cached.map((p) => p.device), ["wsl"]);

  // Write sync.state with an additional usage-only peer ("macbook") and verify hub peers merge
  fs.mkdirSync(path.join(home, ".doramonitor"), { recursive: true });
  fs.writeFileSync(
    path.join(home, ".doramonitor", "sync.state"),
    JSON.stringify({ peerNames: ["windows", "wsl", "macbook"] })
  );
  const hubPeers = listHubPeerDevices(settings);
  assert.deepEqual(hubPeers.map((p) => p.device), ["macbook", "wsl"]);
  const wsl = hubPeers.find((p) => p.device === "wsl");
  assert.equal(wsl.hasManifest, true);
  assert.equal(wsl.allowRemoteRead, true);
  assert.equal(wsl.suggestedPort, 3848);
  const macbook = hubPeers.find((p) => p.device === "macbook");
  assert.equal(macbook.hasUsageSync, true);
  assert.equal(macbook.hasManifest, false);
});

test("sync.privacy controls manifest upload and sessionNode advertisement", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "dora-manifest-skip-home-"));
  t.mock.method(os, "homedir", () => home);
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const manifestNoAd = buildLocalManifest({
    sync: {
      deviceName: "QuietBox",
      privacy: { advertiseSessionNode: false },
    },
    sessionNode: { allowRemoteRead: true, token: "secret" },
  });
  assert.equal(manifestNoAd.sessionNode.allowRemoteRead, false);
  assert.equal(manifestNoAd.sessionNode.sessionPort, null);
  assert.equal(manifestNoAd.sessionNode.advertised, false);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dora-manifest-skip-"));
  const sharedSub = path.join(dir, "ai-usage-monitor");
  fs.mkdirSync(sharedSub, { recursive: true });
  fs.writeFileSync(
    path.join(sharedSub, localManifestName("PeerOne")),
    JSON.stringify({ kind: "doramonitor-mcp-skills", version: 1, device: "PeerOne", mcp: { servers: [] }, skills: { skills: [] } })
  );
  const out = syncManifestsWithUsage({
    sync: {
      enabled: true,
      backend: "local",
      deviceName: "LocalQuiet",
      local: { path: dir },
      privacy: { shareConfigManifest: false },
    },
  });
  assert.equal(out.uploaded, false);
  assert.equal(out.uploadSkipped, true);
  assert.equal(fs.existsSync(path.join(sharedSub, localManifestName("LocalQuiet"))), false);
  assert.equal(out.downloaded, true);
  assert.equal(out.peers.length, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});
