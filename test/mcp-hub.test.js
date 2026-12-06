"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { createHub } = require("../src/mcp-hub");
const { validateServerSpec, specTransportType } = require("../src/mcp/validation");
const { createJsonMcpFile } = require("../src/mcp/json-file");

function tmpRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "doramonitor-mcp-"));
}

test("validateServerSpec mirrors CC Switch rules", () => {
  assert.equal(validateServerSpec({ command: "node" }).ok, true);
  assert.equal(validateServerSpec({ type: "http", url: "https://x" }).ok, true);
  assert.equal(validateServerSpec({ type: "sse", url: "https://x" }).ok, true);
  assert.equal(validateServerSpec({ type: "stdio" }).ok, false);
  assert.equal(validateServerSpec({ type: "http" }).ok, false);
  assert.equal(specTransportType({ url: "https://x" }), "http");
  assert.equal(specTransportType({ command: "npx" }), "stdio");
});

test("JsonMcpFile preserves native options and maps transport (Kimi)", () => {
  const dir = tmpRoot();
  const filePath = path.join(dir, "mcp.json");
  fs.writeFileSync(
    filePath,
    JSON.stringify({
      custom: "keep",
      mcpServers: {
        server: {
          url: "https://old.example.com",
          enabled: false,
          deferred: true,
          toolTimeoutMs: 1234,
        },
        other: { command: "node", args: ["server.js"] },
      },
    })
  );
  const file = createJsonMcpFile({
    label: "Kimi Code",
    appId: "kimi-code",
    pathFn: () => filePath,
    transportKey: true,
  });
  file.syncFile(filePath, "server", {
    type: "sse",
    url: "https://example.com/sse",
    headers: { "X-Test": "keep" },
  });
  const value = file.read(filePath);
  assert.equal(value.mcpServers.server.transport, "sse");
  assert.equal(value.mcpServers.server.enabled, true);
  assert.equal(value.mcpServers.server.deferred, true);
  assert.equal(value.mcpServers.server.toolTimeoutMs, 1234);
  assert.equal(file.unifiedSpec(value.mcpServers.server).type, "sse");
  assert.equal(value.custom, "keep");
  assert.equal(value.mcpServers.other.command, "node");
});

test("hub upsert writes Claude live mcpServers and strips secrets in manifest", () => {
  const root = tmpRoot();
  const claudeDir = path.join(root, ".claude");
  const claudeJson = path.join(root, ".claude.json");
  fs.mkdirSync(claudeDir);
  fs.writeFileSync(claudeJson, JSON.stringify({ theme: "dark", mcpServers: {} }));

  const hub = createHub({
    hubPath: path.join(root, "mcp-hub.json"),
    claudeDir,
    claudeJsonPath: claudeJson,
    kimiHome: path.join(root, ".kimi-code"),
    minimaxHome: path.join(root, ".minimax"),
    geminiDir: path.join(root, ".gemini"),
    geminiSettingsPath: path.join(root, ".gemini", "settings.json"),
    codexHome: path.join(root, ".codex"),
  });

  const out = hub.upsert({
    id: "context7",
    name: "context7",
    server: {
      type: "stdio",
      command: "npx",
      args: ["-y", "@upstash/context7-mcp"],
      env: { API_KEY: "secret-value" },
    },
    apps: { "claude-code": true, codex: false },
  });

  assert.equal(out.server.id, "context7");
  const live = JSON.parse(fs.readFileSync(claudeJson, "utf8"));
  assert.equal(live.theme, "dark");
  assert.ok(live.mcpServers.context7);
  assert.equal(live.mcpServers.context7.command === "cmd" || live.mcpServers.context7.command === "npx", true);

  const manifest = hub.sanitizeForSync();
  const row = manifest.servers.find((s) => s.id === "context7");
  assert.equal(row.server.env.API_KEY, "***");
  assert.equal(row.server.hasEnv, true);
});

test("hub import enables app flag without overwriting conflicting transport", () => {
  const root = tmpRoot();
  const claudeDir = path.join(root, ".claude");
  const claudeJson = path.join(root, ".claude.json");
  fs.mkdirSync(claudeDir);
  fs.writeFileSync(
    claudeJson,
    JSON.stringify({
      mcpServers: {
        fetch: { command: "uvx", args: ["mcp-server-fetch"] },
      },
    })
  );

  const hub = createHub({
    hubPath: path.join(root, "mcp-hub.json"),
    claudeDir,
    claudeJsonPath: claudeJson,
    kimiHome: path.join(root, "missing-kimi"),
    minimaxHome: path.join(root, "missing-mcode"),
    geminiDir: path.join(root, "missing-gemini"),
    geminiSettingsPath: path.join(root, "missing-gemini", "settings.json"),
    codexHome: path.join(root, "missing-codex"),
  });

  const first = hub.importFromApps({ apps: ["claude-code"] });
  assert.ok(first.imported >= 1);
  assert.equal(hub.load().servers.fetch.apps["claude-code"], true);

  hub.upsert({
    id: "fetch",
    server: { command: "other", args: [] },
    apps: { "claude-code": true },
  }, { apply: false });

  const second = hub.importFromApps({ apps: ["claude-code"] });
  assert.ok(second.skipped.some((s) => s.includes("transport conflict")));
  assert.equal(hub.load().servers.fetch.server.command, "other");
});

test("codex adapter writes mcp_servers without type field", () => {
  const root = tmpRoot();
  const codexHome = path.join(root, ".codex");
  fs.mkdirSync(codexHome);
  fs.writeFileSync(path.join(codexHome, "config.toml"), 'model = "gpt-5"\n');

  const hub = createHub({
    hubPath: path.join(root, "mcp-hub.json"),
    claudeDir: path.join(root, "no-claude"),
    claudeJsonPath: path.join(root, "no-claude.json"),
    kimiHome: path.join(root, "no-kimi"),
    minimaxHome: path.join(root, "no-mcode"),
    geminiDir: path.join(root, "no-gemini"),
    geminiSettingsPath: path.join(root, "no-gemini", "settings.json"),
    codexHome,
  });

  hub.upsert({
    id: "docs",
    server: { type: "stdio", command: "npx", args: ["-y", "mcp-docs"] },
    apps: { codex: true },
  });

  const text = fs.readFileSync(path.join(codexHome, "config.toml"), "utf8");
  assert.match(text, /model\s*=\s*"gpt-5"/);
  assert.match(text, /\[mcp_servers\.docs\]/);
  assert.match(text, /command\s*=\s*"npx"/);
  assert.doesNotMatch(text, /type\s*=/);
});
