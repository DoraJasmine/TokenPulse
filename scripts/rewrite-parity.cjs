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
  DORAMONITOR_REWRITE_CONFIG: "",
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
const kimiParent = "session_11111111";
const kimiFork = "session_22222222";
const kimiEmpty = "session_33333333";
const kimiProject = path.join(kimiHome, "sessions", "wd_project_abc");
const wire = path.join(kimiProject, kimiParent, "agents", "main", "wire.jsonl");
const fork = path.join(kimiProject, kimiFork, "agents", "main", "wire.jsonl");
const codexHeader = { type: "session_meta", timestamp: new Date(boundary - 1200).toISOString(),
  payload: { id: "codex-fixture", cwd: workDir, title: "Codex sample" } };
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
let summaries;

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
  for (const name of ["claude-fixture.jsonl", "resume.jsonl"]) {
    write(path.join(cliConfig.DORAMONITOR_REWRITE_CLAUDE_HOME, "projects", "project", name), encode(claude));
  }
  write(path.join(cliConfig.DORAMONITOR_REWRITE_CLAUDE_HOME, "projects", "project", "claude-empty.jsonl"),
    encode([{ type: "custom-title", sessionId: "claude-empty", customTitle: "Claude empty",
      cwd: workDir, timestamp: iso(500) }]));
  const dsh = [
    { type: "session", id: "dsh-fixture", cwd: workDir, createdAt: iso(500) },
    { type: "session/title", data: { title: "DSH sample" } },
    { type: "step/start", time: iso(1000), data: { turn: 1, step: 1 } },
    { type: "assistant/message", time: iso(3000), data: { turn: 1, step: 1,
      message: { role: "assistant", id: "dsh-message", source: { model: "gfmodel", provider: "qodercn" } },
      usage: { inputTokens: 470, outputTokens: 54, cacheReadTokens: 40, cacheWriteTokens: 6 },
      stream: [{ time: boundary + 1760 }] } },
  ];
  write(path.join(cliConfig.DORAMONITOR_REWRITE_DSH_HOME, "sessions", "project", "session", "session.jsonl.zstd"),
    Buffer.concat(dsh.map((entry) => zstdCompressSync(Buffer.from(encode([entry]))))));
  write(path.join(cliConfig.DORAMONITOR_REWRITE_DSH_HOME, "sessions", "project", "empty", "session.jsonl"),
    encode([{ type: "session", id: "dsh-empty", cwd: workDir, time: iso(500) }]));
  write(path.join(cliConfig.DORAMONITOR_REWRITE_OMP_HOME, "sessions", "project", "session.jsonl"), encode([
    { type: "title", title: "OMP sample" },
    { type: "session", id: "omp-fixture", cwd: workDir, timestamp: iso(500) },
    { type: "message", id: "omp-msg", timestamp: iso(3200), message: { role: "assistant",
      model: "claude-opus-4-7", provider: "anthropic", timestamp: boundary + 3200, stopReason: "stop",
      usage: { input: 550, output: 60, cacheRead: 150, cacheWrite: 8 } } },
  ]));
  write(path.join(cliConfig.DORAMONITOR_REWRITE_OMP_HOME, "sessions", "project", "empty.jsonl"),
    encode([{ type: "session", id: "omp-empty", cwd: workDir, timestamp: iso(500) }]));

  fs.mkdirSync(path.dirname(zcodePath), { recursive: true });
  zcodeWriter = new DatabaseSync(zcodePath);
  zcodeWriter.exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
    CREATE TABLE session(id TEXT PRIMARY KEY, directory TEXT, owner_project_path TEXT,
      title TEXT, time_created INTEGER, time_updated INTEGER, time_archived INTEGER, time_deleted INTEGER);
    CREATE TABLE model_usage(model_id TEXT, session_id TEXT, input_tokens INTEGER, output_tokens INTEGER,
      reasoning_tokens INTEGER, cache_creation_input_tokens INTEGER, cache_read_input_tokens INTEGER,
      computed_total_tokens INTEGER, started_at INTEGER, status TEXT);`);
  const zSession = zcodeWriter.prepare(`INSERT INTO session VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  zSession.run("zcode-fixture", workDir, null, "ZCode sample", boundary, boundary + 3400, null, null);
  zSession.run("zcode-empty", null, workDir, "ZCode archived", boundary, boundary + 4000, boundary + 4000, null);
  zSession.run("zcode-deleted", workDir, null, "Deleted", boundary, boundary + 4000, null, boundary + 4000);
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
  summaries = new DatabaseSync(path.join(ag, "conversation_summaries.db"));
  summaries.exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
    CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY,
    workspace_uris TEXT, title TEXT, last_modified_time TEXT, preview TEXT)`);
  const uri = "file://" + (process.platform === "win32" ? "/" : "") + workDir.replaceAll("\\", "/");
  const summary = summaries.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)");
  summary.run("conversation", JSON.stringify([uri]), "Antigravity sample", iso(4200), "PRIVATE_BODY_NOT_INDEXED");
  summary.run("summary-only", JSON.stringify([uri]), "Antigravity empty", iso(500), "PRIVATE_BODY_NOT_INDEXED");
  write(path.join(ag, "brain", "brain-only", ".system_generated", "logs", "transcript.jsonl"),
    encode([{ type: "user", message: "PRIVATE_BODY_NOT_INDEXED" }]));
}

function appendZcode(delta) {
  zcodeWriter.prepare(`INSERT INTO model_usage
    VALUES ('gpt-5.2','zcode-fixture',600,50,15,5,250,650,?,'completed')`).run(boundary + delta);
}

function fixtures() {
  write(active, encode([
    codexHeader,
    context, codex("request-1", boundary - 1000, 0), firstCodex, secondCodex,
    { type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 99999999 } } } },
  ]) + '{"type":"token_usage_record"', 1);
  write(archive, zstdCompressSync(Buffer.from(encode([codexHeader, context, firstCodex, thirdCodex]))), 2);
  write(wire, encode([firstKimi, noTime, noTime, kimi(boundary, "moonshot/fixture", "session"), event]), 1);
  write(fork, encode([firstKimi, secondKimi]), 2);
  write(path.join(kimiProject, kimiEmpty, "state.json"),
    JSON.stringify({ title: "Empty session", workDir, lastPrompt: "PRIVATE_BODY_NOT_INDEXED" }));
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

function cli(args, overrides = {}) {
  const result = spawnSync(binary, ["usage", ...args], {
    env: { ...process.env, ...cliConfig, ...overrides }, windowsHide: true, encoding: "utf8", timeout: 4000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

async function badQuery(server, request, error) {
  const response = await fetch(server.address + request, { signal: AbortSignal.timeout(3000) });
  assert.equal(response.status, 400, request);
  assert.deepEqual(await response.json(), { error });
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

const rewriteDatabase = path.join(cliConfig.DORAMONITOR_REWRITE_DATA_DIR, "usage.sqlite3");

function zcodeIds() {
  const db = new DatabaseSync(rewriteDatabase, { readOnly: true });
  try {
    return new Map(db.prepare("SELECT native_id, id FROM usage_records WHERE tool = 'zcode'")
      .all().map(({ native_id, id }) => [native_id, id]));
  } finally {
    db.close();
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
  assert.equal(actual.rows.find((row) => row.tool === "dsh").latencyApprox, true);
  assert.equal(actual.rows.find((row) => row.tool === "antigravity").latencyApprox, false);
  const originalZCodeIds = zcodeIds();
  assert.ok(originalZCodeIds.has("zcode:1"));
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
  assert.deepEqual(cli(["summary"]), await get(server, "/api/usage/query"));
  const ties = "/api/usage/records?tool=kimi-code&from=0&to=1&limit=1";
  const window = `tool=codex&day=${fixtureDay()}&from=${boundary}&to=${boundary + 2400}`;
  const bounded = await get(server, `/api/usage/records?${window}`);
  assert.deepEqual(bounded.rows.map((row) => row.nativeId), ["request-2"]);
  assert.equal((await get(server, `/api/usage/query?${window}`)).totals.totalTokens, bounded.rows[0].totalTokens);
  assert.deepEqual(cli(["records", "--tool", "codex", "--day", fixtureDay(),
    "--from", String(boundary), "--to", String(boundary + 2400)]), bounded);
  const tiedFirst = await get(server, ties);
  assert.equal(tiedFirst.total, 2);
  assert.equal(tiedFirst.rows[0].time, 0);
  assert.equal(typeof tiedFirst.nextCursor, "string");
  const tiedNext = await get(server, `${ties}&after=${encodeURIComponent(tiedFirst.nextCursor)}`);
  assert.equal(tiedNext.rows.length, 1);
  assert.equal(tiedNext.rows[0].time, 0);
  assert.ok(!tiedNext.nextCursor);
  assert.deepEqual(cli(["records", "--tool", "kimi-code", "--from", "0", "--to", "1",
    "--limit", "1", "--after", tiedFirst.nextCursor]), tiedNext);
  await badQuery(server, "/api/usage/query?start=2026-02-30", "invalid_date");
  await badQuery(server, "/api/usage/query?from=10&to=9", "invalid_bounds");
  await badQuery(server, "/api/usage/records?after=bad", "invalid_cursor");
  await badQuery(server, `/api/usage/records?offset=0&after=${encodeURIComponent(tiedFirst.nextCursor)}`,
    "conflicting_pagination");
  const firstKimiPage = await get(server, "/api/usage/records?tool=kimi-code&limit=1");
  const kimiAfter = `/api/usage/records?tool=kimi-code&limit=10&after=${encodeURIComponent(firstKimiPage.nextCursor)}`;
  const beforeAppend = await get(server, kimiAfter);

  const price = (await get(server, "/api/usage/query?range=all")).totals.costCny;
  const priceRevision = (await get(server, "/api/usage/meta")).revision;
  write(cliConfig.DORAMONITOR_REWRITE_PRICING, JSON.stringify({
    ...settings, fxRate: 8.2, modelAliases: { "gpt-5.2": "Fixture display override" },
  }));
  assert.ok((await get(server, "/api/usage/query?range=all")).totals.costCny > price);
  const aliased = (await get(server, "/api/usage/records?tool=codex&model=gpt-5.2")).rows;
  assert.ok(aliased.length > 0);
  assert.ok(aliased.every((row) => row.model === "gpt-5.2" && row.modelDisplay === "Fixture display override"));
  assert.equal((await get(server, "/api/usage/meta")).revision, priceRevision);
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
    const afterAppend = await get(server, kimiAfter);
    assert.equal(afterAppend.total, beforeAppend.total + 1);
    // The duplicate winner can change session attribution when the wire file is appended.
    const requestShape = ({ time, model, totalTokens }) => [time, model, totalTokens];
    assert.deepEqual(afterAppend.rows.map(requestShape), beforeAppend.rows.map(requestShape),
      "a newer append must not shift the continuation");
    const updatedZCodeIds = zcodeIds();
    assert.equal(updatedZCodeIds.get("zcode:1"), originalZCodeIds.get("zcode:1"));
    assert.ok(updatedZCodeIds.has("zcode:2"));
    fs.unlinkSync(corrupt);
  } finally {
    await reader.cancel().catch(() => {});
  }
  await stop(server);

  const readSessions = () => {
    const db = new DatabaseSync(rewriteDatabase, { readOnly: true });
    try {
      return db.prepare(`SELECT s.tool, hex(s.scope) AS scope, s.session_id, s.title,
              s.archived, s.workspace_key, COALESCE(SUM(u.req), 0) AS requests
        FROM session_index s LEFT JOIN usage_records u
          ON s.tool = u.tool AND s.scope = u.session_scope AND s.session_id = u.session_id
        GROUP BY s.tool, s.scope, s.session_id ORDER BY s.tool, s.session_id`)
        .all().map((row) => ({ ...row }));
    } finally {
      db.close();
    }
  };
  const initialSessions = readSessions();
  assert.deepEqual(initialSessions.map(({ session_id, requests, archived }) =>
    [session_id, requests, archived]), [
    ["brain-only", 0, 0], ["conversation", 1, 0], ["summary-only", 0, 0],
    ["claude-empty", 0, 0], ["claude-fixture", 1, 0],
    ["codex-fixture", 3, 0], ["dsh-empty", 0, 0], ["dsh-fixture", 1, 0],
    [kimiParent, 3, 0], [kimiFork, 2, 0], [kimiEmpty, 0, 0],
    ["omp-empty", 0, 0], ["omp-fixture", 1, 0],
    ["zcode-empty", 0, 1], ["zcode-fixture", 2, 0],
  ]);
  const byId = new Map(initialSessions.map((row) => [row.session_id, row]));
  const expectedTitles = {
    [kimiEmpty]: "Empty session", "claude-empty": "Claude empty", "dsh-fixture": "DSH sample",
    "omp-fixture": "OMP sample", "zcode-empty": "ZCode archived", "conversation": "Antigravity sample",
  };
  for (const [id, title] of Object.entries(expectedTitles)) assert.equal(byId.get(id).title, title, id);
  for (const row of initialSessions) {
    assert.equal(row.workspace_key, row.session_id === "brain-only" ? "__unknown__" : workDir, row.session_id);
  }
  assert.ok(!JSON.stringify(initialSessions).includes("PRIVATE_BODY_NOT_INDEXED"));
  const cacheDb = new DatabaseSync(rewriteDatabase);
  assert.equal(cacheDb.prepare("PRAGMA user_version").get().user_version, 8);
  assert.equal(cacheDb.prepare("SELECT COUNT(DISTINCT tool) AS count FROM source_files").get().count, 8);
  assert.equal(cacheDb.prepare(`SELECT COUNT(*) AS count FROM source_files
    WHERE cursor_blob IS NOT NULL AND instr(CAST(cursor_blob AS TEXT), 'PRIVATE_BODY_NOT_INDEXED') > 0`).get().count, 0);
  cacheDb.exec(`CREATE TRIGGER detect_replacement BEFORE DELETE ON usage_records
    BEGIN SELECT RAISE(ABORT, 'warm startup attempted to delete rows'); END;
    CREATE TRIGGER detect_checkpoint_write BEFORE UPDATE ON source_files
    BEGIN SELECT RAISE(ABORT, 'warm startup rewrote a checkpoint'); END;`);
  cacheDb.close();
  const restarted = await launch();
  await waitFor("warm restart reuses committed file cache", async () => {
    const meta = await get(restarted, "/api/usage/meta");
    return meta.scannedAt && meta.tools.every((tool) => tool.status === "ready");
  });
  assert.equal((await get(restarted, "/api/usage/records")).total, 16);
  assert.deepEqual(readSessions(), initialSessions);
  await stop(restarted);

  const archiveDir = path.join(kimiHome, "sessions", ".kcd-archive", "wd_project_abc");
  fs.mkdirSync(archiveDir, { recursive: true });
  fs.renameSync(path.join(kimiProject, kimiParent), path.join(archiveDir, kimiParent));
  const db = new DatabaseSync(rewriteDatabase);
  db.exec("DROP TRIGGER detect_replacement; DROP TRIGGER detect_checkpoint_write;");
  db.close();
  summaries.prepare("UPDATE conversation_summaries SET title = ? WHERE conversation_id = ?")
    .run("Renamed in a source WAL", "conversation");
  const archived = await launch();
  await waitFor("session lookup after archive move", async () => {
    const meta = await get(archived, "/api/usage/meta");
    return meta.scannedAt && meta.tools.every((tool) => tool.status === "ready");
  });
  assert.deepEqual(readSessions().find((row) => row.session_id === kimiParent), {
    ...initialSessions.find((row) => row.session_id === kimiParent), archived: 1,
  });
  assert.deepEqual(readSessions().find((row) => row.session_id === "conversation"), {
    ...byId.get("conversation"), title: "Renamed in a source WAL",
  });
  await stop(archived);

  const isolatedHome = path.join(root, "new-home");
  fs.mkdirSync(isolatedHome);
  const configPath = path.join(root, "standalone.json");
  const fileSettings = {
    dataDir: "configured",
    pricingFile: "pricing.json",
    sources: {
      codex: "not-selected", "kimi-code": "kimi", "claude-code": "claude", dsh: "dsh",
      omp: "omp", zcode: "zcode", cursor: "grok", antigravity: "antigravity",
    },
  };
  const fileEnv = Object.fromEntries(Object.keys(cliConfig).map((key) => [key, ""]));
  Object.assign(fileEnv, { DORAMONITOR_REWRITE_CONFIG: configPath, HOME: isolatedHome, USERPROFILE: isolatedHome });
  write(configPath, JSON.stringify(fileSettings));
  const standalone = await launch({ ...fileEnv, DORAMONITOR_REWRITE_CODEX_HOME: codexHome });
  await waitFor("first scan with only the rewrite config", async () => {
    const meta = await get(standalone, "/api/usage/meta");
    return meta.scannedAt && meta.tools.every((tool) => tool.status === "ready");
  });
  assert.equal((await get(standalone, "/api/usage/records?tool=codex")).total, 3);
  assert.equal((await get(standalone, "/api/usage/records?tool=cursor")).total, 1);
  assert.deepEqual(cli(["records", "--tool", "codex"], fileEnv),
    await get(standalone, "/api/usage/records?tool=codex"));
  await stop(standalone);

  const beforeSwitch = new DatabaseSync(path.join(root, "configured", "usage.sqlite3"));
  beforeSwitch.exec(`CREATE TRIGGER detect_unrelated_rescan BEFORE DELETE ON scan_files
    WHEN OLD.tool <> 'codex' BEGIN SELECT RAISE(ABORT, 'unrelated source was rescanned'); END;`);
  beforeSwitch.close();
  fileSettings.sources.codex = "other-codex";
  write(configPath, JSON.stringify(fileSettings));
  write(path.join(root, "other-codex", "sessions", "different.jsonl"),
    encode([codexHeader, context, codex("only-other-root", boundary + 5000, 200)]));
  const switched = await launch(fileEnv);
  await waitFor("only the changed source rebuilds on restart", async () => {
    const meta = await get(switched, "/api/usage/meta");
    return meta.scannedAt && meta.tools.every((tool) => tool.status === "ready");
  });
  const switchedRows = await get(switched, "/api/usage/records?tool=codex");
  assert.equal(switchedRows.total, 1);
  assert.equal(switchedRows.rows[0].nativeId, "only-other-root");
  assert.equal((await get(switched, "/api/usage/records?tool=kimi-code")).total, 5);
  await stop(switched);
  assert.deepEqual(cli(["records", "--tool", "codex"], fileEnv), switchedRows);
  assert.equal(fs.existsSync(path.join(isolatedHome, ".doramonitor")), false);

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
  console.log("Eight-tool parity; seven-source sessions; CLI/HTTP filters, cursor continuity, pricing refresh, isolated config, targeted rescan, SSE and cache restart passed.");
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
}).finally(async () => {
  await Promise.all([...children].map((child) => stop({ child })));
  zcodeWriter?.close();
  summaries?.close();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 });
});
