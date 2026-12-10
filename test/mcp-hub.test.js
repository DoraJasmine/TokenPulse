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
    dshHome: path.join(root, ".dsh"),
    ompAgentDir: path.join(root, ".omp", "agent"),
    zcodeHome: path.join(root, ".zcode"),
    antigravityHome: path.join(root, ".gemini", "antigravity"),
    cursorHome: path.join(root, ".cursor"),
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
    dshHome: path.join(root, "missing-dsh"),
    ompAgentDir: path.join(root, "missing-omp"),
    zcodeHome: path.join(root, "missing-zcode"),
    antigravityHome: path.join(root, "missing-agy"),
    cursorHome: path.join(root, "missing-cursor"),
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
    dshHome: path.join(root, "no-dsh"),
    ompAgentDir: path.join(root, "no-omp"),
    zcodeHome: path.join(root, "no-zcode"),
    antigravityHome: path.join(root, "no-agy"),
    cursorHome: path.join(root, "no-cursor"),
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

test("zcode, antigravity, omp, dsh, cursor adapters import and sync cleanly", () => {
  const root = tmpRoot();
  const zcodeHome = path.join(root, ".zcode");
  const agyHome = path.join(root, ".gemini", "antigravity");
  const ompDir = path.join(root, ".omp", "agent");
  const dshHome = path.join(root, ".dsh");
  const cursorHome = path.join(root, ".cursor");
  fs.mkdirSync(path.join(zcodeHome, "cli"), { recursive: true });
  fs.mkdirSync(agyHome, { recursive: true });
  fs.mkdirSync(ompDir, { recursive: true });
  fs.mkdirSync(dshHome, { recursive: true });
  fs.mkdirSync(cursorHome, { recursive: true });
  fs.writeFileSync(
    path.join(zcodeHome, "cli", "config.json"),
    JSON.stringify({ mcp: { servers: { cg: { type: "stdio", command: "codegraph", args: ["serve"], enabled: true } } } })
  );
  fs.writeFileSync(
    path.join(agyHome, "mcp_config.json"),
    JSON.stringify({ mcpServers: { web: { serverUrl: "https://example.test/mcp", disabled: false } } })
  );
  fs.writeFileSync(
    path.join(cursorHome, "mcp.json"),
    JSON.stringify({ mcpServers: { blender: { command: "uvx", args: ["mcp-for-blender"] } } })
  );

  const hub = createHub({
    hubPath: path.join(root, "mcp-hub.json"),
    claudeDir: path.join(root, "no-claude"),
    claudeJsonPath: path.join(root, "no-claude.json"),
    kimiHome: path.join(root, "no-kimi"),
    geminiDir: path.join(root, "no-gemini"),
    geminiSettingsPath: path.join(root, "no-gemini", "settings.json"),
    codexHome: path.join(root, "no-codex"),
    zcodeHome,
    antigravityHome: agyHome,
    ompAgentDir: ompDir,
    dshHome,
    cursorHome,
  });

  const imported = hub.importFromApps();
  assert.equal(imported.servers.find((s) => s.id === "cg").apps.zcode, true);
  assert.equal(imported.servers.find((s) => s.id === "web").apps.antigravity, true);
  assert.equal(imported.servers.find((s) => s.id === "web").server.url, "https://example.test/mcp");
  assert.equal(imported.servers.find((s) => s.id === "blender").apps.cursor, true);

  hub.upsert({
    id: "cg",
    server: { type: "stdio", command: "codegraph", args: ["serve"] },
    apps: { zcode: true, omp: true, dsh: true },
  });
  const ompJson = JSON.parse(fs.readFileSync(path.join(ompDir, "mcp.json"), "utf8"));
  assert.equal(ompJson.mcpServers.cg.command, "codegraph");
  const dshJson = JSON.parse(fs.readFileSync(path.join(dshHome, "mcp.json"), "utf8"));
  assert.equal(dshJson.mcpServers.cg.command, "codegraph");
});

test("discovers project-level MCP (.mcp.json, .vscode/mcp.json) and probes stdio JSON-RPC handshake", async () => {
  const { checkMcpServers } = require("../src/mcp/health");
  const root = tmpRoot();
  const projectDir = path.join(root, "proj-web");
  fs.mkdirSync(path.join(projectDir, ".vscode"), { recursive: true });
  fs.writeFileSync(
    path.join(projectDir, ".mcp.json"),
    JSON.stringify({ mcpServers: { docs: { url: "https://example.test/mcp" } } })
  );
  fs.writeFileSync(
    path.join(projectDir, ".vscode", "mcp.json"),
    JSON.stringify({ servers: { localnode: { command: process.execPath, args: ["-v"] } } })
  );

  const hub = createHub({
    hubPath: path.join(root, "mcp-hub.json"),
    includeProjects: true,
    useStore: false,
    projectRoots: [projectDir],
    claudeDir: path.join(root, "no-claude"),
    claudeJsonPath: path.join(root, "no-claude.json"),
    kimiHome: path.join(root, "no-kimi"),
    geminiDir: path.join(root, "no-gemini"),
    geminiSettingsPath: path.join(root, "no-gemini", "settings.json"),
    codexHome: path.join(root, "no-codex"),
    zcodeHome: path.join(root, "no-zcode"),
    antigravityHome: path.join(root, "no-agy"),
    ompAgentDir: path.join(root, "no-omp"),
    dshHome: path.join(root, "no-dsh"),
    cursorHome: path.join(root, "no-cursor"),
  });

  const listed = hub.list();
  assert.ok(
    listed.scopedServers.find(
      (s) => s.scope === "project" && s.projectName === "proj-web" && s.id === "docs"
    )
  );
  assert.ok(
    listed.scopedServers.find(
      (s) => s.scope === "project" && s.appId === "vscode" && s.id === "localnode"
    )
  );

  const manifest = hub.sanitizeForSync();
  assert.equal(manifest.scopedServers.length, 2);

  // Real stdio JSON-RPC initialize handshake probe
  const script = path.join(root, "mock-mcp.js");
  fs.writeFileSync(
    script,
    `process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => {
  if (d.includes("initialize")) {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2024-11-05", serverInfo: { name: "MockMCP", version: "1.0" }, capabilities: {} } }) + "\\n");
    process.exit(0);
  }
});`
  );
  const res = await checkMcpServers([
    { id: "mock", server: { type: "stdio", command: process.execPath, args: [script] } },
    { id: "missing", server: { type: "stdio", command: "definitely-no-such-binary-xyz" } },
  ]);
  assert.equal(res.mock.ok, true);
  assert.equal(res.mock.verified, true);
  assert.equal(res.mock.detail, "mcp_ready");
  assert.equal(res.mock.serverName, "MockMCP");
  assert.equal(res.missing.ok, false);
  assert.equal(res.missing.detail, "command_not_found");
});

test("mcp-hub: project-scoped upsert and remove preserve project scope without mutating global SSOT", () => {
  const root = tmpRoot();
  const projectDir = path.join(root, "proj-scoped");
  fs.mkdirSync(projectDir, { recursive: true });
  fs.writeFileSync(
    path.join(projectDir, ".mcp.json"),
    JSON.stringify({ mcpServers: { docs: { command: "npx", args: ["-y", "docs-old"] } } })
  );

  const hubPath = path.join(root, "mcp-hub.json");
  const hub = createHub({
    hubPath,
    includeProjects: true,
    useStore: false,
    projectRoots: [projectDir],
    claudeDir: path.join(root, "no-claude"),
    claudeJsonPath: path.join(root, "no-claude.json"),
    kimiHome: path.join(root, "no-kimi"),
    geminiDir: path.join(root, "no-gemini"),
    geminiSettingsPath: path.join(root, "no-gemini", "settings.json"),
    codexHome: path.join(root, "no-codex"),
    zcodeHome: path.join(root, "no-zcode"),
    antigravityHome: path.join(root, "no-agy"),
    ompAgentDir: path.join(root, "no-omp"),
    dshHome: path.join(root, "no-dsh"),
    cursorHome: path.join(root, "no-cursor"),
  });

  // Global save first to check scope tagging & projects list
  hub.upsert({
    id: "global-tool",
    name: "global-tool",
    server: { type: "stdio", command: "node", args: ["g.js"] },
    apps: { claude: false, cursor: false },
  });

  const before = hub.list();
  assert.equal(before.servers.find((s) => s.id === "global-tool")?.scope, "global");
  assert.ok(before.projects.find((p) => p.path === projectDir));
  const initialProj = before.scopedServers.find(
    (s) => s.scope === "project" && s.projectPath === projectDir && s.id === "docs"
  );
  assert.ok(initialProj);
  assert.equal(initialProj.readOnly, false);
  assert.equal(initialProj.apps["claude-code"], true);
  assert.equal(initialProj.apps.cursor, false);

  // Edit project-scoped server in-place and enable cursor inside that project
  hub.upsert({
    id: "docs",
    scope: "project",
    projectPath: projectDir,
    server: { type: "stdio", command: "npx", args: ["-y", "docs-v2"] },
    apps: { "claude-code": true, cursor: true },
  });

  const afterEdit = hub.list();
  assert.equal(afterEdit.servers.some((s) => s.id === "docs"), false);
  const editedProj = afterEdit.scopedServers.find(
    (s) => s.scope === "project" && s.projectPath === projectDir && s.id === "docs"
  );
  assert.ok(editedProj);
  assert.equal(editedProj.apps["claude-code"], true);
  assert.equal(editedProj.apps.cursor, true);
  assert.deepEqual(editedProj.server.args, ["-y", "docs-v2"]);
  const cursorProjCfg = JSON.parse(fs.readFileSync(path.join(projectDir, ".cursor", "mcp.json"), "utf8"));
  assert.deepEqual(cursorProjCfg.mcpServers.docs.args, ["-y", "docs-v2"]);

  // Remove project-scoped server cleanly without touching global
  hub.remove("docs", { scope: "project", projectPath: projectDir });
  const afterRemove = hub.list();
  assert.equal(
    afterRemove.scopedServers.some((s) => s.scope === "project" && s.projectPath === projectDir && s.id === "docs"),
    false
  );
  assert.ok(afterRemove.servers.find((s) => s.id === "global-tool"));
});

test("tool-roots: isDisabledOrBuiltinPlugin excludes disabled and built-in plugins while keeping user plugins", () => {
  const { readGeminiPluginStates, isDisabledOrBuiltinPlugin } = require("../src/tool-roots");
  const root = tmpRoot();
  const cfgDir = path.join(root, ".gemini", "config");
  const pluginsDir = path.join(cfgDir, "plugins");
  fs.mkdirSync(path.join(pluginsDir, "agy-monitor"), { recursive: true });
  fs.mkdirSync(path.join(pluginsDir, "agy-powertools"), { recursive: true });
  fs.mkdirSync(path.join(pluginsDir, "mobbin"), { recursive: true });
  fs.mkdirSync(path.join(pluginsDir, "agy-fast"), { recursive: true });

  fs.writeFileSync(
    path.join(pluginsDir, "agy-monitor", "plugin.json"),
    JSON.stringify({ name: "agy-monitor", version: "1.0.0" })
  );
  fs.writeFileSync(
    path.join(pluginsDir, "agy-fast", "plugin.json"),
    JSON.stringify({ name: "agy-fast", repository: "https://github.com/INK-Q/agy-fast" })
  );
  fs.writeFileSync(
    path.join(cfgDir, "config.json"),
    JSON.stringify({
      plugins: {
        "agy-monitor": { enabled: false },
        "agy-powertools": { enabled: true },
        mobbin: { installedFrom: { id: "antigravity-plugins-partners/plugin/mobbin" } },
        "agy-fast": { enabled: true },
      },
    })
  );

  const states = readGeminiPluginStates(pluginsDir);
  assert.equal(isDisabledOrBuiltinPlugin(pluginsDir, "agy-monitor", states), true);
  assert.equal(isDisabledOrBuiltinPlugin(pluginsDir, "agy-powertools", states), true);
  assert.equal(isDisabledOrBuiltinPlugin(pluginsDir, "mobbin", states), false);
  assert.equal(isDisabledOrBuiltinPlugin(pluginsDir, "agy-fast", states), false);
});

test("mcp-hub: reconciles live app states, removes stale entries on disable, and keeps project drafts", () => {
  const root = tmpRoot();
  const cursorHome = path.join(root, ".cursor");
  const codexHome = path.join(root, ".codex");
  const projectDir = path.join(root, "proj-draft");
  fs.mkdirSync(cursorHome, { recursive: true });
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });

  fs.writeFileSync(
    path.join(cursorHome, "mcp.json"),
    JSON.stringify({ mcpServers: { blender: { command: "uvx", args: ["mcp-for-blender"] } } })
  );
  fs.writeFileSync(
    path.join(codexHome, "config.toml"),
    [
      "[mcp_servers.node_repl]",
      'command = "C:\\\\Program Files\\\\WindowsApps\\\\OpenAI.Codex_1.0\\\\cua_node\\\\bin\\\\node_repl.exe"',
      "",
      "[mcp_servers.blender]",
      'command = "uvx"',
      'args = ["mcp-for-blender"]',
      "enabled = false",
      "",
    ].join("\n")
  );
  fs.writeFileSync(
    path.join(projectDir, ".mcp.json"),
    JSON.stringify({ mcpServers: { projmcp: { url: "https://proj.example/mcp" } } })
  );

  const hub = createHub({
    hubPath: path.join(root, "mcp-hub.json"),
    includeProjects: true,
    useStore: false,
    projectRoots: [projectDir],
    claudeDir: path.join(root, "no-claude"),
    claudeJsonPath: path.join(root, "no-claude.json"),
    kimiHome: path.join(root, "no-kimi"),
    geminiDir: path.join(root, "no-gemini"),
    geminiSettingsPath: path.join(root, "no-gemini", "settings.json"),
    zcodeHome: path.join(root, "no-zcode"),
    antigravityHome: path.join(root, "no-agy"),
    ompAgentDir: path.join(root, "no-omp"),
    dshHome: path.join(root, "no-dsh"),
    cursorHome,
    codexHome,
  });

  // Before import: node_repl builtin excluded, blender appears in unmanaged with cursor=true, codex=false
  const before = hub.list();
  assert.equal(before.unmanaged.some((u) => u.id === "node_repl"), false);
  const unmBlender = before.unmanaged.find((u) => u.id === "blender");
  assert.ok(unmBlender);
  assert.equal(unmBlender.apps.cursor, true);
  assert.equal(unmBlender.apps.codex, false);

  hub.importFromApps();
  // Simulate external deletion in cursor/mcp.json: list() reconciles immediately to cursor=false
  fs.writeFileSync(path.join(cursorHome, "mcp.json"), JSON.stringify({ mcpServers: {} }));
  const afterExternalDelete = hub.list();
  assert.equal(afterExternalDelete.servers.find((s) => s.id === "blender").apps.cursor, false);

  // Re-add external leftover in cursor while store has cursor=false, then disable -> removes leftover
  fs.writeFileSync(
    path.join(cursorHome, "mcp.json"),
    JSON.stringify({ mcpServers: { blender: { command: "uvx", args: ["mcp-for-blender"] } } })
  );
  hub.upsert({
    id: "blender",
    server: { type: "stdio", command: "uvx", args: ["mcp-for-blender"] },
    apps: { cursor: false, codex: false },
  });
  const cursorAfter = JSON.parse(fs.readFileSync(path.join(cursorHome, "mcp.json"), "utf8"));
  assert.equal(cursorAfter.mcpServers.blender, undefined);

  // Toggling all apps off in a project keeps disabled project draft visible instead of losing it
  hub.upsert({
    id: "projmcp",
    scope: "project",
    projectPath: projectDir,
    server: { type: "http", url: "https://proj.example/mcp" },
    apps: {},
  });
  const projDisabled = hub.list().scopedServers.find(
    (s) => s.scope === "project" && s.projectPath === projectDir && s.id === "projmcp"
  );
  assert.ok(projDisabled);
  assert.equal(projDisabled.enabled, false);
  const projJson = JSON.parse(fs.readFileSync(path.join(projectDir, ".mcp.json"), "utf8"));
  assert.equal(projJson.mcpServers.projmcp, undefined);

  // Toggling back on restores it cleanly
  hub.upsert({
    id: "projmcp",
    scope: "project",
    projectPath: projectDir,
    server: { type: "http", url: "https://proj.example/mcp" },
    apps: { "claude-code": true },
  });
  const projRestored = JSON.parse(fs.readFileSync(path.join(projectDir, ".mcp.json"), "utf8"));
  assert.equal(projRestored.mcpServers.projmcp.url, "https://proj.example/mcp");
});

test("cursor (Grok Build) adapter merges ~/.grok/config.toml + ~/.cursor/mcp.json and handles project .grok/config.toml", () => {
  const root = tmpRoot();
  const cursorHome = path.join(root, ".cursor");
  const grokHome = path.join(root, ".grok");
  const projectWithGrok = path.join(root, "proj-with-grok");
  const projectPlain = path.join(root, "proj-plain");
  fs.mkdirSync(cursorHome, { recursive: true });
  fs.mkdirSync(grokHome, { recursive: true });
  fs.mkdirSync(path.join(projectWithGrok, ".grok"), { recursive: true });
  fs.mkdirSync(projectPlain, { recursive: true });

  fs.writeFileSync(
    path.join(cursorHome, "mcp.json"),
    JSON.stringify({
      mcpServers: {
        shared: { command: "old-cmd" },
        desktopOnly: { command: "uvx", args: ["mcp-desktop"] },
      },
    })
  );
  fs.writeFileSync(
    path.join(grokHome, "config.toml"),
    [
      'disabled_mcp_servers = ["muted"]',
      "",
      "[mcp_servers.shared]",
      'command = "new-cmd"',
      "",
      "[mcp_servers.remote]",
      'url = "https://mcp.example.com/api"',
      'headers = { Authorization = "Bearer tok" }',
      "",
      "[mcp_servers.muted]",
      'command = "node"',
    ].join("\n")
  );
  fs.writeFileSync(
    path.join(projectWithGrok, ".grok", "config.toml"),
    '[mcp_servers.repoGrok]\ncommand = "python3"\nargs = ["srv.py"]\n'
  );

  const hub = createHub({
    hubPath: path.join(root, "mcp-hub.json"),
    claudeDir: path.join(root, ".claude"),
    claudeJsonPath: path.join(root, ".claude.json"),
    kimiHome: path.join(root, ".kimi-code"),
    dshHome: path.join(root, ".dsh"),
    ompAgentDir: path.join(root, ".omp", "agent"),
    zcodeHome: path.join(root, ".zcode"),
    antigravityHome: path.join(root, ".gemini", "antigravity"),
    cursorHome,
    grokHome,
    geminiDir: path.join(root, ".gemini"),
    geminiSettingsPath: path.join(root, ".gemini", "settings.json"),
    codexHome: path.join(root, ".codex"),
    includeProjects: true,
    useStore: false,
    projectRoots: [projectWithGrok, projectPlain],
  });

  const before = hub.list();
  // Grok config.toml overrides shared, includes remote headers, and respects disabled_mcp_servers
  const shared = before.unmanaged.find((u) => u.id === "shared");
  const remote = before.unmanaged.find((u) => u.id === "remote");
  const muted = before.unmanaged.find((u) => u.id === "muted");
  assert.equal(shared.server.command, "new-cmd");
  assert.equal(remote.server.headers.Authorization, "Bearer tok");
  assert.equal(muted.apps.cursor, false);

  // Project .grok/config.toml is discovered under cursor (Grok Build)
  const repoGrok = before.scopedServers.find((s) => s.id === "repoGrok" && s.projectPath === projectWithGrok);
  assert.ok(repoGrok);
  assert.equal(repoGrok.apps.cursor, true);

  // Project without .grok/ does NOT get an unsolicited .grok/config.toml on upsert
  hub.upsert({
    id: "plainSrv",
    scope: "project",
    projectPath: projectPlain,
    server: { type: "stdio", command: "npx", args: ["-y", "demo"] },
    apps: { cursor: true },
  });
  assert.equal(fs.existsSync(path.join(projectPlain, ".cursor", "mcp.json")), true);
  assert.equal(fs.existsSync(path.join(projectPlain, ".grok", "config.toml")), false);

  // Updating remote server preserves TOML `headers` key in ~/.grok/config.toml and disabling removes from both
  hub.importFromApps();
  hub.upsert({
    id: "remote",
    server: { type: "http", url: "https://mcp.example.com/v2", headers: { Authorization: "Bearer v2" } },
    apps: { cursor: true },
  });
  const grokTomlAfter = fs.readFileSync(path.join(grokHome, "config.toml"), "utf8");
  assert.match(grokTomlAfter, /https:\/\/mcp\.example\.com\/v2/);
  assert.match(grokTomlAfter, /headers/);

  hub.upsert({
    id: "shared",
    server: { type: "stdio", command: "new-cmd" },
    apps: { cursor: false },
  });
  const grokTomlRemoved = fs.readFileSync(path.join(grokHome, "config.toml"), "utf8");
  const cursorJsonRemoved = JSON.parse(fs.readFileSync(path.join(cursorHome, "mcp.json"), "utf8"));
  assert.equal(/\[mcp_servers\.shared\]/.test(grokTomlRemoved), false);
  assert.equal(cursorJsonRemoved.mcpServers.shared, undefined);
});

test("manifest redacts credentials in args and url, not just env/headers (bug #7)", () => {
  const root = tmpRoot();
  const hub = createHub({
    hubPath: path.join(root, "mcp-hub.json"),
    claudeDir: path.join(root, ".claude"),
    claudeJsonPath: path.join(root, ".claude.json"),
    kimiHome: path.join(root, ".kimi-code"),
    dshHome: path.join(root, ".dsh"),
    ompAgentDir: path.join(root, ".omp", "agent"),
    zcodeHome: path.join(root, ".zcode"),
    antigravityHome: path.join(root, ".gemini", "antigravity"),
    cursorHome: path.join(root, ".cursor"),
    geminiDir: path.join(root, ".gemini"),
    geminiSettingsPath: path.join(root, ".gemini", "settings.json"),
    codexHome: path.join(root, ".codex"),
  });

  hub.upsert({
    id: "stdio-secret",
    name: "stdio-secret",
    server: {
      type: "stdio",
      command: "npx",
      args: ["-y", "some-mcp", "--api-key", "sk-liveSECRET123", "--port", "8080", "--token=abc123"],
    },
    apps: {},
  });
  hub.upsert({
    id: "http-secret",
    name: "http-secret",
    server: { type: "http", url: "https://user:pw@example.com/mcp?api_key=SECRET&x=1" },
    apps: {},
  });

  const manifest = hub.sanitizeForSync();
  const blob = JSON.stringify(manifest.servers);
  for (const secret of ["sk-liveSECRET123", "abc123", "SECRET", "pw"]) {
    assert.equal(blob.includes(secret), false, `manifest must not leak ${secret}`);
  }

  const stdio = manifest.servers.find((s) => s.id === "stdio-secret");
  assert.deepEqual(stdio.server.args, ["-y", "some-mcp", "--api-key", "***", "--port", "8080", "--token=***"]);
  assert.equal(stdio.server.hasArgs, true);
  const http = manifest.servers.find((s) => s.id === "http-secret");
  assert.match(http.server.url, /api_key=\*\*\*/);
  assert.equal(http.server.url.includes("pw"), false);
});
