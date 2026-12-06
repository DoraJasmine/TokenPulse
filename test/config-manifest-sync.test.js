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
