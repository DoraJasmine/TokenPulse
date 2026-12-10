"use strict";

const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { setTimeout: pause } = require("node:timers/promises");
const { zstdCompressSync } = require("node:zlib");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "doramonitor-parity-"));
const binary = path.resolve(process.argv[2] ?? (process.platform === "win32"
  ? "target/debug/doramonitor.exe" : "target/debug/doramonitor"));
const cliConfig = {
  DORAMONITOR_REWRITE_DATA_DIR: path.join(root, "rust"),
  DORAMONITOR_REWRITE_CODEX_HOME: path.join(root, "codex"),
  DORAMONITOR_REWRITE_KIMI_HOME: path.join(root, "kimi"),
  DORAMONITOR_REWRITE_CLAUDE_HOME: path.join(root, "claude"),
  DORAMONITOR_REWRITE_DSH_HOME: path.join(root, "dsh"),
  DORAMONITOR_REWRITE_OMP_HOME: path.join(root, "omp"),
  DORAMONITOR_REWRITE_ZCODE_HOME: path.join(root, "zcode"),
  DORAMONITOR_REWRITE_GROK_HOME: path.join(root, "grok"),
  DORAMONITOR_REWRITE_CURSOR_CACHE: path.join(root, "cursor-usage.json"),
  DORAMONITOR_REWRITE_ANTIGRAVITY_HOME: path.join(root, "antigravity"),
  DORAMONITOR_REWRITE_LEGACY_DB: "",
  DORAMONITOR_REWRITE_PRICING: path.join(root, "pricing.json"),
};

const children = new Set();
const now = new Date();
const boundary = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0).getTime();
const workDir = process.platform === "win32" ? "C:\\fixture\\project" : "/fixture/project";
const kimiHome = cliConfig.DORAMONITOR_REWRITE_KIMI_HOME;
const codexHome = cliConfig.DORAMONITOR_REWRITE_CODEX_HOME;
const nodeDatabase = path.join(root, "node.db");
const settings = { fxRate: 7.1, customPrices: [{ model: "gpt-5.2", input: 4, currency: "USD" }] };

function write(file, data, sequence = 0) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
  const modified = new Date(boundary - 86_400_000 + sequence * 1000);
  fs.utimesSync(file, modified, modified);
}

function encode(events) {
  return events.map((event) => JSON.stringify(event)).join("\n") + "\n";
}

function codex(id, time, input, options = {}) {
  return {
    type: "token_usage_record",
    timestamp: new Date(time).toISOString(),
    payload: {
      response_id: id, session_id: options.session ?? "codex-fixture", turn_id: "turn-1",
      usage: {
        input_tokens: input,
        cached_input_tokens: options.cached ?? 0,
        cache_write_input_tokens: options.write ?? 0,
        output_tokens: options.output ?? 0,
      },
    },
  };
}

function kimi(time, model = "moonshot/fixture", scope = "turn") {
  return {
    type: "usage.record", usageScope: scope, time, model,
    usage: { inputOther: 250, output: 24, inputCacheRead: 18, inputCacheCreation: 12 },
  };
}

const context = { type: "turn_context", payload: { turn_id: "turn-1", model: "gpt-5.2", cwd: workDir } };
const firstCodex = codex("request-1", boundary - 500, 1_000, { cached: 300, output: 50 });
const secondCodex = codex("request-2", boundary + 1200, 300_000, { write: 500, output: 60 });
const thirdCodex = codex("request-3", boundary + 2400, 300);
const active = path.join(codexHome, "sessions", "rollout.jsonl");
const archive = path.join(codexHome, "archived_sessions", "archive.jsonl.zstd");
const wire = path.join(kimiHome, "sessions", "wd_project_abc", "session_parent", "agents", "main", "wire.jsonl");
const fork = path.join(kimiHome, "sessions", "wd_project_abc", "session_fork", "agents", "main", "wire.jsonl");
const firstKimi = kimi(boundary - 900);
const secondKimi = kimi(boundary + 600);
const noTime = kimi(undefined, "unpriced-fixture");
const event = {
  type: "context.append_loop_event",
  time: boundary + 700,
  event: { type: "tool.call", name: "FixtureTool" },
};

function fixtureDay() {
  return [now.getFullYear(), now.getMonth() + 1, now.getDate()]
    .map((value) => String(value).padStart(2, "0")).join("-");
}

function varint(number) {
  const out = [];
  let value = BigInt(number);
  while (value >= 128n) {
    out.push(Number(value & 127n) | 128);
    value >>= 7n;
  }
  out.push(Number(value));
  return Buffer.from(out);
}

function field(id, value) {
  if (typeof value === "number") return Buffer.concat([varint(id * 8), varint(value)]);
  const bytes = Buffer.from(value);
  return Buffer.concat([varint(id * 8 + 2), varint(bytes.length), bytes]);
}

const zcodePath = path.join(cliConfig.DORAMONITOR_REWRITE_ZCODE_HOME, "cli", "db", "db.sqlite");
let zcodeWriter;

function extraFixtures() {
  const iso = (delta) => new Date(boundary + delta).toISOString();
  const claude = [
    { type: "user", uuid: "parent", timestamp: iso(1000) },
    { type: "assistant", uuid: "assistant", parentUuid: "parent", timestamp: iso(3000),
      cwd: workDir, requestId: "req-1", sessionId: "claude-fixture", thinkingDurationMs: 1500,
      message: { id: "message-1", model: "claude-sonnet-4-6", stop_reason: "end_turn",
        content: [{ type: "thinking" }], usage: { input_tokens: 800, output_tokens: 75,
          cache_read_input_tokens: 200, cache_creation: { ephemeral_5m_input_tokens: 20,
            ephemeral_1h_input_tokens: 10 } } } },
  ];
  for (const name of ["session.jsonl", "resume.jsonl"]) {
    write(path.join(cliConfig.DORAMONITOR_REWRITE_CLAUDE_HOME, "projects", "project", name), encode(claude));
  }
  const dsh = [
    { type: "session", id: "dsh-fixture", cwd: workDir },
    { type: "step/start", time: iso(1000), data: { turn: 1, step: 1 } },
    { type: "assistant/message", time: iso(3000), data: { turn: 1, step: 1,
      message: { role: "assistant", id: "dsh-message", source: { model: "gfmodel", provider: "qodercn" } },
      usage: { inputTokens: 470, outputTokens: 54, cacheReadTokens: 40, cacheWriteTokens: 6 },
      stream: [{ time: boundary + 1760 }] } },
  ];
  write(path.join(cliConfig.DORAMONITOR_REWRITE_DSH_HOME, "sessions", "project", "session", "session.jsonl.zstd"),
    Buffer.concat(dsh.map((entry) => zstdCompressSync(Buffer.from(encode([entry]))))));
  write(path.join(cliConfig.DORAMONITOR_REWRITE_OMP_HOME, "sessions", "project", "session.jsonl"), encode([
    { type: "session", id: "omp-fixture", cwd: workDir },
    { type: "message", id: "omp-msg", timestamp: iso(3200), message: { role: "assistant",
      model: "claude-opus-4-7", provider: "anthropic", timestamp: boundary + 3200, stopReason: "stop",
      usage: { input: 550, output: 60, cacheRead: 150, cacheWrite: 8 } } },
  ]));

  fs.mkdirSync(path.dirname(zcodePath), { recursive: true });
  zcodeWriter = new DatabaseSync(zcodePath);
  zcodeWriter.exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
    CREATE TABLE session(id TEXT PRIMARY KEY, directory TEXT);
    CREATE TABLE model_usage(model_id TEXT, session_id TEXT, input_tokens INTEGER, output_tokens INTEGER,
      reasoning_tokens INTEGER, cache_creation_input_tokens INTEGER, cache_read_input_tokens INTEGER,
      computed_total_tokens INTEGER, started_at INTEGER, status TEXT);`);
  zcodeWriter.prepare("INSERT INTO session VALUES ('zcode-fixture', ?)").run(workDir);
  appendZcode(3400);

  const grok = path.join(cliConfig.DORAMONITOR_REWRITE_GROK_HOME, "agent-host", "sessions", "grok-fixture");
  write(path.join(grok, "meta.json"), JSON.stringify({ workspacePaths: [workDir] }));
  write(path.join(grok, "usage.json"), JSON.stringify({ sessionId: "grok-fixture", turns: [
    { turnId: "one", endedAt: iso(3800), modelUsage: {
      "grok-4.7": { inputTokens: 650, outputTokens: 75, cachedReadTokens: 200, modelCalls: 2 },
    } },
  ] }));
  write(cliConfig.DORAMONITOR_REWRITE_CURSOR_CACHE, JSON.stringify({
    available: true, fetchedAt: now.toISOString(), cells: [{ day: fixtureDay(), model: "grok-4.7", tokens: 2000 }],
  }));

  const ag = cliConfig.DORAMONITOR_REWRITE_ANTIGRAVITY_HOME;
  const conversations = path.join(ag, "conversations");
  fs.mkdirSync(conversations, { recursive: true });
  const conversation = new DatabaseSync(path.join(conversations, "conversation.db"));
  conversation.exec(`CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB);
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);`);
  const usage = Buffer.concat([field(1, 1), field(2, 200), field(3, 20), field(4, 5),
    field(5, 80), field(7, "ag-message")]);
  const metadata = Buffer.concat([field(1, field(1, Math.floor((boundary + 4200) / 1000))),
    field(9, usage), field(20, field(3, 1))]);
  const generation = Buffer.concat([field(4, usage), field(11, field(2, 400_000_000)),
    field(12, field(1, 1)), field(19, "gemini-4-hydrogen"), field(21, "Gemini 4 Hydrogen (High)")]);
  conversation.prepare("INSERT INTO steps VALUES (1, 15, ?)").run(metadata);
  conversation.prepare("INSERT INTO gen_metadata VALUES (1, ?)").run(field(1, generation));
  conversation.close();
  const summaries = new DatabaseSync(path.join(ag, "conversation_summaries.db"));
  summaries.exec("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, workspace_uris TEXT)");
  const uri = "file://" + (process.platform === "win32" ? "/" : "") + workDir.replaceAll("\\", "/");
  summaries.prepare("INSERT INTO conversation_summaries VALUES ('conversation', ?)").run(JSON.stringify([uri]));
  summaries.close();
}

function appendZcode(delta) {
  zcodeWriter.prepare(`INSERT INTO model_usage
    VALUES ('gpt-5.2','zcode-fixture',600,50,15,5,250,650,?,'completed')`).run(boundary + delta);
}

function fixtures() {
  write(active, encode([
    context, codex("request-1", boundary - 1000, 0), firstCodex, secondCodex,
    { type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 99999999 } } } },
  ]) + '{"type":"token_usage_record"', 1);
  write(archive, zstdCompressSync(Buffer.from(encode([context, firstCodex, thirdCodex]))), 2);
  write(wire, encode([firstKimi, noTime, noTime, kimi(boundary, "moonshot/fixture", "session"), event]), 1);
  write(fork, encode([firstKimi, secondKimi]), 2);
  write(path.join(kimiHome, "config.toml"),
    '[models."moonshot/fixture"]\nmodel = "kimi-k3"\ndisplay_name = "Fixture Kimi"\napi_key = "synthetic-marker"\n');
  write(path.join(kimiHome, "workspaces.json"), JSON.stringify({
    workspaces: { wd_project_abc: { root: workDir, name: "project" } },
  }));
  write(cliConfig.DORAMONITOR_REWRITE_PRICING, JSON.stringify(settings));
  write(path.join(root, ".doramonitor", "config.json"), JSON.stringify(settings));
  extraFixtures();
}

async function waitFor(label, check, timeout = 8000) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    await pause(100);
  }
  throw new Error(`Timed out checking ${label}`, { cause: last });
}

async function launch(overrides = {}) {
  const child = spawn(binary, ["web", "--port", "0", "--no-open"], {
    env: { ...process.env, ...cliConfig, ...overrides },
    windowsHide: true,
  });
  children.add(child);
  child.once("exit", () => children.delete(child));
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (data) => { stdout += data; });
  child.stderr.setEncoding("utf8").on("data", (data) => { stderr += data; });
  try {
    const address = await waitFor("Rust startup", () => stdout.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0]);
    return { child, address };
  } catch (error) {
    throw new Error(stderr.trim() || error.message, { cause: error });
  }
}

async function get(server, request) {
  const response = await fetch(server.address + request, { signal: AbortSignal.timeout(3000) });
  assert.equal(response.status, 200, await response.clone().text());
  return response.json();
}

async function stop(server) {
  if (server.child.exitCode !== null) return;
  const exited = once(server.child, "exit");
  server.child.kill();
  await exited;
}

function oldUsage() {
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  process.env.DORAMONITOR_DB = nodeDatabase;
  process.env.DORAMONITOR_BUCKETS_DIR = path.join(root, "node-buckets");
  process.env.ANTIGRAVITY_HOME = cliConfig.DORAMONITOR_REWRITE_ANTIGRAVITY_HOME;
  delete process.env.ANTIGRAVITY_CLI_HOME;
  const store = require("../src/store");
  const sources = [
    ["codex", codexHome, require("../src/tools/codex").scan(codexHome)],
    ["kimi-code", kimiHome, require("../src/tools/kimi-code").scan(kimiHome, require("../src/model-map").loadModelMap(kimiHome))],
  ];
  for (const [tool, name] of [
    ["claude-code", "CLAUDE"], ["dsh", "DSH"], ["omp", "OMP"], ["zcode", "ZCODE"], ["antigravity", "ANTIGRAVITY"],
  ]) {
    const home = cliConfig[`DORAMONITOR_REWRITE_${name}_HOME`];
    sources.push([tool, home, require(`../src/tools/${tool}`).scan(home)]);
  }
  const cursor = require("../src/tools/cursor");
  const cursorHome = cursor.defaultHome();
  sources.push(["cursor", cursorHome, cursor.scan(cursorHome, {
    cacheFile: cliConfig.DORAMONITOR_REWRITE_CURSOR_CACHE,
    grokHomes: [cliConfig.DORAMONITOR_REWRITE_GROK_HOME],
    remoteCacheDir: path.join(root, "unused-peers"),
  })]);
  for (const [tool, home, scan] of sources) {
    assert.equal(scan.meta.errors.length, 0, JSON.stringify(scan.meta.errors));
    assert.equal(store.ingestTool({ tool, home, records: scan.records, events: scan.events }).ok, true);
  }
  const expected = store.recordsPage({ ...settings, limit: 500 });
  const summary = store.usageQuery(settings);
  store.close();
  return { expected, summary };
}

const keys = [
  "time", "tool", "model", "modelDisplay", "modelResolved", "workspaceKey", "workspaceName",
  "inputOther", "output", "inputCacheRead", "inputCacheCreation", "requests", "totalTokens",
  "costEstimated", "session", "nativeId",
  "latencyMs", "firstTokenMs",
];
function normalized(rows) {
  return rows.map((row) => [JSON.stringify(keys.map((key) => row[key] ?? null)), row.costCny])
    .sort((left, right) => left[0].localeCompare(right[0]) || left[1] - right[1]);
}

function compareRows(actual, expected) {
  const left = normalized(actual.rows);
  const right = normalized(expected.rows);
  assert.equal(actual.total, expected.total);
  assert.deepEqual(left.map(([row]) => row), right.map(([row]) => row));
  for (const [index, [row, amount]] of left.entries()) {
    assert.ok(Math.abs(amount - right[index][1]) < 1e-9, `Price changed for ${row}: ${amount} vs. ${right[index][1]}`);
  }
}

async function run() {
  fixtures();
  const { expected, summary } = oldUsage();
  assert.equal(expected.total, 14);
  const server = await launch();
  await waitFor("initial scan", async () => {
    const meta = await get(server, "/api/usage/meta");
    return meta.scannedAt && meta.tools.every((tool) => tool.status === "ready");
  });
  const actual = await get(server, "/api/usage/records?limit=500");
  assert.equal(actual.rows.find((row) => row.tool === "dsh").modelProvider, "qodercn");
  assert.equal(actual.rows.find((row) => row.tool === "claude-code").ttftApprox, true);
  assert.equal(actual.rows.find((row) => row.tool === "antigravity").durationMs, 1000);
  compareRows(actual, expected);
  const secondWriter = spawnSync(binary, ["web", "--port", "0", "--no-open"], {
    env: { ...process.env, ...cliConfig }, windowsHide: true, encoding: "utf8", timeout: 4000,
  });
  assert.ifError(secondWriter.error);
  assert.notEqual(secondWriter.status, 0);
  assert.match(secondWriter.stderr, /usage directory is already in use/);
  const aggregate = await get(server, "/api/usage/query?range=all");
  assert.equal(aggregate.tools.length, 8);
  for (const key of ["requests", "inputOther", "output", "inputCacheRead", "inputCacheCreation", "totalTokens"]) {
    assert.equal(aggregate.totals[key], summary.totals[key], key);
  }
  assert.ok(Math.abs(aggregate.totals.costCny - summary.totals.costCny) < 1e-9);
  assert.deepEqual(aggregate.daily.map(({ date, totalTokens }) => [date, totalTokens]),
    summary.daily.map(({ date, totalTokens }) => [date, totalTokens]));
  assert.equal((await get(server, "/api/usage/records?tool=codex&limit=1&offset=1")).rows.length, 1);
  assert.equal((await get(server, "/api/usage/records?tool=kimi-code&model=kimi-k3")).total, 2);
  assert.equal((await get(server, "/api/usage/records?device=unknown")).total, 0);

  const price = (await get(server, "/api/usage/query?range=all")).totals.costCny;
  write(cliConfig.DORAMONITOR_REWRITE_PRICING, JSON.stringify({ ...settings, fxRate: 8.2 }));
  assert.ok((await get(server, "/api/usage/query?range=all")).totals.costCny > price);
  write(cliConfig.DORAMONITOR_REWRITE_PRICING, JSON.stringify(settings));
  compareRows(await get(server, "/api/usage/records?limit=500"), expected);

  const response = await fetch(server.address + "/api/events", { signal: AbortSignal.timeout(40_000) });
  const reader = response.body.getReader();
  try {
    const decode = new TextDecoder();
    assert.match(decode.decode((await reader.read()).value), /event: hello/);
    const corrupt = path.join(codexHome, "archived_sessions", "bad.jsonl.zst");
    write(corrupt, Buffer.from("invalid compressed data"), 3);
    fs.appendFileSync(wire, encode([kimi(boundary + 9999)]));
    appendZcode(8200); // WAL-only database update; the main file remains unchanged.
    let update = "";
    while (!update.includes("event: usage-updated")) {
      const chunk = await reader.read();
      assert.equal(chunk.done, false);
      update += decode.decode(chunk.value, { stream: true });
    }
    const meta = await get(server, "/api/usage/meta");
    assert.equal(meta.tools.find((tool) => tool.id === "codex").status, "error");
    assert.equal((await get(server, "/api/usage/records?tool=codex")).total, 3);
    assert.equal((await get(server, "/api/usage/records?tool=kimi-code")).total, 5);
    assert.equal((await get(server, "/api/usage/records?tool=zcode")).total, 2);
    fs.unlinkSync(corrupt);
  } finally {
    await reader.cancel().catch(() => {});
  }
  await stop(server);

  const cacheDb = new DatabaseSync(path.join(cliConfig.DORAMONITOR_REWRITE_DATA_DIR, "usage.sqlite3"));
  assert.equal(cacheDb.prepare("PRAGMA user_version").get().user_version, 3);
  assert.equal(cacheDb.prepare("SELECT COUNT(DISTINCT tool) AS count FROM scan_files").get().count, 8);
  cacheDb.exec(`CREATE TRIGGER detect_replacement BEFORE DELETE ON usage_records
    BEGIN SELECT RAISE(ABORT, 'warm startup attempted to replace rows'); END;`);
  cacheDb.close();
  const restarted = await launch();
  await waitFor("warm restart reuses committed file cache", async () => {
    const meta = await get(restarted, "/api/usage/meta");
    return meta.scannedAt && meta.tools.every((tool) => tool.status === "ready");
  });
  assert.equal((await get(restarted, "/api/usage/records")).total, 16);
  await stop(restarted);

  const historyDay = "2020-01-02";
  const history = new DatabaseSync(nodeDatabase);
  history.prepare(
    "INSERT INTO usage_daily_legacy(day, tool, model, rate_key, i, o, cr, cc, req) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ).run(historyDay, "kimi-code", "kimi-k3", "std", 90, 10, 8, 2, 3);
  history.close();
  const nodeStore = require("../src/store");
  const oldDay = nodeStore.usageQuery({ ...settings, startDay: historyDay, endDay: historyDay }).totals;
  nodeStore.close();
  const before = fs.readFileSync(nodeDatabase);
  const legacy = await launch({ DORAMONITOR_REWRITE_LEGACY_DB: nodeDatabase });
  assert.equal((await get(legacy, "/api/usage/meta")).readOnly, true);
  compareRows(await get(legacy, "/api/usage/records?limit=500"), expected);
  const day = await get(legacy, `/api/usage/query?day=${historyDay}`);
  assert.equal(day.totals.requests, oldDay.requests);
  assert.equal(day.totals.totalTokens, 110);
  assert.ok(Math.abs(day.totals.costCny - oldDay.costCny) < 1e-9);
  assert.deepEqual(day.workspaces, []);
  assert.equal((await get(legacy, `/api/usage/records?day=${historyDay}`)).total, 0);
  await stop(legacy);
  assert.deepEqual(fs.readFileSync(nodeDatabase), before, "legacy database bytes changed");
  console.log("Eight-tool Node/Rust parity, WAL updates, isolation, SSE, cache restart and read-only legacy parity passed.");
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
}).finally(async () => {
  await Promise.all([...children].map((child) => stop({ child })));
  zcodeWriter?.close();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 });
});
