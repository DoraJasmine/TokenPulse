"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { sanitizeSettings } = require("../src/settings");

test("dashboard settings default to visible quota cards and stable chart ranges", () => {
  const settings = sanitizeSettings({});
  assert.deepEqual(settings.dashboard, {
    hiddenQuotaCards: [],
    hiddenTools: [],
    heatmapRange: "30d",
    dailyRange: "30d",
  });
});

test("dashboard settings accept supported ranges and deduplicate hidden cards", () => {
  const settings = sanitizeSettings({ dashboard: {
    hiddenQuotaCards: ["kimi-code:kimi:default", "kimi-code:kimi:default", "codex:openai:test", "antigravity:antigravity:default", "invalid"],
    heatmapRange: "7d",
    dailyRange: "7d",
  } });
  assert.deepEqual(settings.dashboard.hiddenQuotaCards, ["kimi-code:kimi:default", "codex:openai:test", "antigravity:antigravity:default"]);
  assert.equal(settings.dashboard.heatmapRange, "7d");
  assert.equal(settings.dashboard.dailyRange, "7d");
});

test("dashboard settings reject unknown ranges and non-boolean visibility data", () => {
  const settings = sanitizeSettings({ dashboard: { hiddenQuotaCards: "codex", heatmapRange: "all", dailyRange: "1y" } });
  assert.deepEqual(settings.dashboard, {
    hiddenQuotaCards: [],
    hiddenTools: [],
    heatmapRange: "30d",
    dailyRange: "30d",
  });
});

test("dashboard.hiddenTools accepts local/peer keys and rejects junk", () => {
  const settings = sanitizeSettings({
    dashboard: {
      hiddenTools: [
        "local:zcode",
        "local:zcode",
        "GPU-01:dsh",
        "bad",
        "local:",
        ":codex",
        "peer with spaces:codex",
        "ok-peer:claude-code",
      ],
    },
  });
  assert.deepEqual(settings.dashboard.hiddenTools, ["local:zcode", "GPU-01:dsh", "ok-peer:claude-code"]);
});

test("kimi api keys are trimmed, length-capped and stored per account", () => {
  const settings = sanitizeSettings({
    kimiApiKey: "  sk-global  ",
    quotaAccounts: [
      { tool: "kimi-code", accountKey: "kimi:default", home: "/p", apiKey: " sk-a " },
      { tool: "kimi-code", accountKey: "kimi:work", home: "/w", apiKey: 42 },
    ],
  });
  assert.equal(settings.kimiApiKey, "sk-global");
  assert.equal(settings.quotaAccounts[0].apiKey, "sk-a");
  assert.equal(settings.quotaAccounts[1].apiKey, ""); // non-string becomes empty
});

test("sessionNode defaults deny remote read and keep an empty token until needed", () => {
  const settings = sanitizeSettings({});
  assert.deepEqual(settings.sessionNode, {
    enabled: true,
    allowRemoteRead: false,
    allowRemoteConfigWrite: false,
    token: "",
  });
});

test("sessionNode requires allowRemoteRead before allowRemoteConfigWrite takes effect", () => {
  const denied = sanitizeSettings({
    sessionNode: { enabled: true, allowRemoteRead: false, allowRemoteConfigWrite: true },
  });
  assert.equal(denied.sessionNode.allowRemoteConfigWrite, false);
  const allowed = sanitizeSettings({
    sessionNode: { enabled: true, allowRemoteRead: true, allowRemoteConfigWrite: true },
  });
  assert.equal(allowed.sessionNode.allowRemoteConfigWrite, true);
});

test("sessionNode mints a token when remote read is enabled without one", () => {
  const settings = sanitizeSettings({
    sessionNode: { enabled: true, allowRemoteRead: true, token: "" },
  });
  assert.equal(settings.sessionNode.allowRemoteRead, true);
  assert.match(settings.sessionNode.token, /^[a-f0-9]{48}$/i);
});

test("sessionNode preserves an existing token and ignores unknown flags", () => {
  const settings = sanitizeSettings({
    sessionNode: {
      enabled: false,
      allowRemoteRead: true,
      token: "aabbccddeeff00112233445566778899aabbccddeeff0011",
      rotateToken: true,
    },
  });
  assert.equal(settings.sessionNode.enabled, false);
  assert.equal(settings.sessionNode.token, "aabbccddeeff00112233445566778899aabbccddeeff0011");
  assert.equal(settings.sessionNode.rotateToken, undefined);
});

test('scan and ccSwitch intervals are clamped to sane ranges', () => {
  const s = sanitizeSettings({ scan: { interval: 5 }, ccSwitch: { interval: 9999 } });
  assert.equal(s.scan.interval, 10, 'scan clamps low at 10s');
  assert.equal(s.ccSwitch.interval, 3600, 'ccSwitch clamps high at 3600s');
  assert.equal(sanitizeSettings({ scan: { interval: 999 } }).scan.interval, 600);
  assert.equal(sanitizeSettings({ scan: {} }).scan.interval, 30, 'scan default 30s');
  assert.equal(sanitizeSettings({}).ccSwitch.interval, 60, 'ccSwitch default 60s');
});

test("sync.privacy defaults to full sync and sanitizes invalid workspaceMode", () => {
  const def = sanitizeSettings({});
  assert.deepEqual(def.sync.privacy, {
    shareUsage: true,
    shareRequestDetails: true,
    workspaceMode: "auto",
    shareToolPaths: true,
    shareQuotas: true,
    shareConfigManifest: true,
    advertiseSessionNode: true,
  });
  const custom = sanitizeSettings({
    sync: {
      privacy: {
        shareUsage: false,
        shareRequestDetails: false,
        workspaceMode: "bogus",
        shareToolPaths: false,
        shareQuotas: false,
        shareConfigManifest: false,
        advertiseSessionNode: false,
      },
    },
  });
  assert.deepEqual(custom.sync.privacy, {
    shareUsage: false,
    shareRequestDetails: false,
    workspaceMode: "auto",
    shareToolPaths: false,
    shareQuotas: false,
    shareConfigManifest: false,
    advertiseSessionNode: false,
  });
  assert.equal(
    sanitizeSettings({ sync: { privacy: { workspaceMode: "hashed" } } }).sync.privacy.workspaceMode,
    "hashed"
  );
  assert.equal(
    sanitizeSettings({ sync: { privacy: { workspaceMode: "none" } } }).sync.privacy.workspaceMode,
    "none"
  );
});

test("saveSettings writes the config file 0600 (it holds API keys and tokens)", () => {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const { saveSettings, loadSettings } = require("../src/settings");
  const prevHome = process.env.USERPROFILE;
  const prevUnix = process.env.HOME;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dora-settings-mode-"));
  process.env.USERPROFILE = tmp;
  process.env.HOME = tmp;
  try {
    const saved = saveSettings({ kimiApiKey: "sk-secret-value" });
    assert.equal(saved.kimiApiKey, "sk-secret-value");
    const file = path.join(tmp, ".doramonitor", "config.json");
    assert.ok(fs.existsSync(file), "config.json must be written under the overridden home");
    if (process.platform !== "win32") {
      const mode = fs.statSync(file).mode & 0o777;
      assert.equal(mode, 0o600, `expected 0600, got ${mode.toString(8)}`);
    }
    assert.equal(loadSettings().kimiApiKey, "sk-secret-value");
  } finally {
    if (prevHome === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevHome;
    if (prevUnix === undefined) delete process.env.HOME;
    else process.env.HOME = prevUnix;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
