"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  listAllSessions,
  previewSession,
  listSources,
  invalidateAll,
} = require("../src/session-sources");
const { DatabaseSync } = require("node:sqlite");
const kimiSource = require("../src/session-sources/kimi-code");
const claudeSource = require("../src/session-sources/claude-code");
const codexSource = require("../src/session-sources/codex");
const dshSource = require("../src/session-sources/dsh");
const ompSource = require("../src/session-sources/omp");
const zcodeSource = require("../src/session-sources/zcode");
const antigravitySource = require("../src/session-sources/antigravity");

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "doramonitor-sess-"));
}

test("listSources exposes all 7 session tools", () => {
  const ids = listSources().map((s) => s.id).sort();
  assert.deepEqual(ids, [
    "antigravity",
    "claude-code",
    "codex",
    "dsh",
    "kimi-code",
    "omp",
    "zcode",
  ]);
});

test("claude-code lists jsonl transcripts and previews user/assistant text", () => {
  const home = tmp();
  const project = path.join(home, "projects", "-Users-demo-work");
  fs.mkdirSync(project, { recursive: true });
  const sid = "abc-123";
  const file = path.join(project, `${sid}.jsonl`);
  fs.writeFileSync(
    file,
    [
      JSON.stringify({
        type: "user",
        timestamp: "2026-01-01T00:00:00.000Z",
        message: { role: "user", content: [{ type: "text", text: "hello claude" }] },
      }),
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-01-01T00:00:01.000Z",
        message: { role: "assistant", content: [{ type: "text", text: "hi there" }] },
      }),
      JSON.stringify({
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "sk-abcdefghijklmnopqrstuvwxyz012345" }],
        },
      }),
    ].join("\n")
  );

  const listed = claudeSource.list({ home });
  assert.equal(listed.available, true);
  assert.equal(listed.sessions.length, 1);
  assert.equal(listed.sessions[0].id, sid);
  assert.equal(listed.sessions[0].tool, "claude-code");
  assert.equal(listed.sessions[0].title, "hello claude");
  assert.notEqual(listed.sessions[0].title, sid);

  const preview = claudeSource.preview({
    home,
    workspaceId: "-Users-demo-work",
    sessionId: sid,
  });
  assert.equal(preview.title, "hello claude");
  assert.equal(preview.messages[0].role, "user");
  assert.match(preview.messages[0].text, /hello claude/);
  assert.equal(preview.messages[1].role, "assistant");
  assert.match(preview.messages[2].text, /redacted/);
});

test("claude-code prefers custom title and honors workspace filter", () => {
  const home = tmp();
  const wsA = "-Users-a-proj";
  const wsB = "-Users-b-proj";
  fs.mkdirSync(path.join(home, "projects", wsA), { recursive: true });
  fs.mkdirSync(path.join(home, "projects", wsB), { recursive: true });
  const sid = "f47ac10b-58cc-4372-a567-0e02b2c3d479";
  fs.writeFileSync(
    path.join(home, "projects", wsA, `${sid}.jsonl`),
    [
      JSON.stringify({ type: "custom-title", title: "Ship billing fix" }),
      JSON.stringify({
        type: "user",
        message: { role: "user", content: [{ type: "text", text: "ignored for title" }] },
      }),
    ].join("\n")
  );
  fs.writeFileSync(
    path.join(home, "projects", wsB, "other.jsonl"),
    JSON.stringify({
      type: "user",
      message: { role: "user", content: [{ type: "text", text: "other ws" }] },
    })
  );

  const onlyA = claudeSource.list({ home, workspace: wsA });
  assert.equal(onlyA.sessions.length, 1);
  assert.equal(onlyA.sessions[0].title, "Ship billing fix");
  assert.equal(onlyA.sessions[0].workspaceId, wsA);
  assert.notEqual(onlyA.sessions[0].title, sid);
});

test("codex lists rollout files under sessions/", () => {
  const home = tmp();
  const day = path.join(home, "sessions", "2026", "03", "01");
  fs.mkdirSync(day, { recursive: true });
  const file = path.join(day, "rollout-demo-session.jsonl");
  fs.writeFileSync(
    file,
    [
      JSON.stringify({
        timestamp: "2026-03-01T11:59:00.000Z",
        type: "session_meta",
        payload: { session_id: "sess-demo", cwd: "D:\\DoraMonitor" },
      }),
      JSON.stringify({
        timestamp: "2026-03-01T12:00:00.000Z",
        type: "turn_context",
        payload: { turn_id: "t1", model: "gpt-5", cwd: "D:\\DoraMonitor" },
      }),
      JSON.stringify({
        timestamp: "2026-03-01T12:00:00.000Z",
        payload: { type: "user_message", message: "ping codex" },
      }),
      JSON.stringify({
        timestamp: "2026-03-01T12:00:01.000Z",
        payload: { type: "agent_message", message: "pong" },
      }),
    ].join("\n")
  );

  const listed = codexSource.list({ home });
  assert.equal(listed.sessions.length, 1);
  assert.equal(listed.sessions[0].id, "rollout-demo-session");
  assert.equal(listed.sessions[0].title, "ping codex");
  assert.equal(listed.sessions[0].projectPath, "D:\\DoraMonitor");
  assert.match(listed.sessions[0].workspaceId, /^-D:/);
  assert.ok(!listed.sessions[0].workspaceId.includes("2026"));

  const wsId = listed.sessions[0].workspaceId;
  const filtered = codexSource.list({ home, workspace: wsId });
  assert.equal(filtered.sessions.length, 1);
  const empty = codexSource.list({ home, workspace: "-Z-nope" });
  assert.equal(empty.sessions.length, 0);

  const preview = codexSource.preview({
    home,
    sessionId: "rollout-demo-session",
    sourcePath: file,
  });
  assert.equal(preview.title, "ping codex");
  assert.equal(preview.projectPath, "D:\\DoraMonitor");
  assert.equal(preview.messages.length, 2);
  assert.equal(preview.messages[0].text, "ping codex");
  assert.equal(preview.messages[1].text, "pong");
});

test("listAllSessions merges tools and can filter by tool=", () => {
  const home = tmp();
  const project = path.join(home, "projects", "proj");
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, "s1.jsonl"), "{}\n");

  // Monkeypatch default homes via options on sources is per-call; aggregate uses defaults.
  // Call listAllSessions with tool filter against claude by invoking source.list directly merged:
  const onlyClaude = listAllSessions({ tool: "claude-code" });
  assert.ok(onlyClaude.perTool["claude-code"]);
  assert.equal(onlyClaude.perTool["codex"], undefined);

  // Kimi wrapper still exports write support
  assert.equal(kimiSource.supportsWrite(), true);
  assert.equal(claudeSource.supportsWrite(), false);
});

test("claude-code extracts cwd from transcript as projectPath", () => {
  const home = tmp();
  const project = path.join(home, "projects", "D--DoraMonitor");
  fs.mkdirSync(project, { recursive: true });
  const file = path.join(project, "sess-cwd.jsonl");
  fs.writeFileSync(
    file,
    JSON.stringify({
      type: "user",
      cwd: "D:\\DoraMonitor",
      message: { role: "user", content: "check cwd" },
    })
  );
  const listed = claudeSource.list({ home });
  assert.equal(listed.sessions[0].projectPath, "D:\\DoraMonitor");
});

test("claude-code skips isMeta and harness injected wrappers in title and preview", () => {
  const home = tmp();
  const project = path.join(home, "projects", "-tmp-clean");
  fs.mkdirSync(project, { recursive: true });
  const file = path.join(project, "s-clean.jsonl");
  fs.writeFileSync(
    file,
    [
      JSON.stringify({
        type: "user",
        isMeta: true,
        message: { role: "user", content: "<local-command-caveat>caveat</local-command-caveat>" },
      }),
      JSON.stringify({
        type: "user",
        message: { role: "user", content: "<system-reminder>ignored</system-reminder>" },
      }),
      JSON.stringify({
        type: "user",
        message: { role: "user", content: "Fix navbar responsive overflow" },
      }),
    ].join("\n")
  );
  const listed = claudeSource.list({ home });
  assert.equal(listed.sessions[0].title, "Fix navbar responsive overflow");
  const prev = claudeSource.preview({
    home,
    workspaceId: "-tmp-clean",
    sessionId: "s-clean",
  });
  assert.equal(prev.messages.length, 1);
  assert.equal(prev.messages[0].text, "Fix navbar responsive overflow");
});

test("codex parses response_item messages, skips AGENTS.md injected prompts, and deduplicates", () => {
  const home = tmp();
  const day = path.join(home, "sessions", "2026", "04", "01");
  fs.mkdirSync(day, { recursive: true });
  const file = path.join(day, "rollout-resp-item.jsonl");
  fs.writeFileSync(
    file,
    [
      JSON.stringify({
        type: "session_meta",
        payload: { id: "codex-1", cwd: "D:\\Work\\App" },
      }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "# AGENTS.md instructions for D:\\Work\\App" }],
        },
      }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "<environment_context><cwd>x</cwd></environment_context>" }],
        },
      }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "Explain the cache key" }],
        },
      }),
      JSON.stringify({
        type: "event_msg",
        payload: { type: "user_message", message: "Explain the cache key" },
      }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "It hashes the normalized path." }],
        },
      }),
    ].join("\n")
  );
  const listed = codexSource.list({ home });
  assert.equal(listed.sessions.length, 1);
  assert.equal(listed.sessions[0].title, "Explain the cache key");
  const prev = codexSource.preview({
    home,
    sessionId: "rollout-resp-item",
    sourcePath: file,
  });
  assert.equal(prev.messages.length, 2);
  assert.equal(prev.messages[0].role, "user");
  assert.equal(prev.messages[0].text, "Explain the cache key");
  assert.equal(prev.messages[1].role, "assistant");
  assert.equal(prev.messages[1].text, "It hashes the normalized path.");
});

test("dsh session source parses transcripts and filters injected user blocks", () => {
  const home = tmp();
  const sdir = path.join(home, "sessions", "proj", "session-dsh-1");
  fs.mkdirSync(sdir, { recursive: true });
  const file = path.join(sdir, "session.v4.jsonl");
  fs.writeFileSync(
    file,
    [
      JSON.stringify({ type: "session", id: "session-dsh-1", cwd: "D:\\App", createdAt: 1770000000000 }),
      JSON.stringify({
        type: "user/message",
        time: 1770000001000,
        data: {
          source: { kind: "time-context" },
          content: [{ type: "text", text: "Time sampled while preparing turn 1" }],
        },
      }),
      JSON.stringify({
        type: "user/message",
        time: 1770000002000,
        data: {
          source: { kind: "user" },
          content: [{ type: "text", text: "Inspect failing unit test" }],
        },
      }),
      JSON.stringify({
        type: "assistant/message",
        time: 1770000003000,
        data: {
          message: {
            role: "assistant",
            content: [
              { type: "reasoning", text: "internal thinking" },
              { type: "text", text: "Running node --test now." },
            ],
          },
        },
      }),
    ].join("\n")
  );

  const listed = dshSource.list({ home });
  assert.equal(listed.available, true);
  assert.equal(listed.sessions.length, 1);
  assert.equal(listed.sessions[0].title, "Inspect failing unit test");
  const prev = dshSource.preview({ home, sessionId: "session-dsh-1" });
  assert.equal(prev.messages.length, 2);
  assert.equal(prev.messages[0].text, "Inspect failing unit test");
  assert.equal(prev.messages[1].text, "Running node --test now.");
});

test("omp session source ignores artifact files and parses title & messages", () => {
  const home = tmp();
  const bucket = path.join(home, "sessions", "--D--App--");
  fs.mkdirSync(bucket, { recursive: true });
  fs.writeFileSync(
    path.join(bucket, "2026-04-01_s1.jsonl"),
    [
      JSON.stringify({ type: "title", title: "Refactor router" }),
      JSON.stringify({ type: "session", version: 3, id: "omp-1", timestamp: "2026-04-01T00:00:00Z", cwd: "D:\\App" }),
      JSON.stringify({
        type: "message",
        timestamp: 1770000001000,
        message: { role: "user", content: [{ type: "text", text: "Split routes cleanly" }] },
      }),
      JSON.stringify({
        type: "message",
        timestamp: 1770000002000,
        message: { role: "assistant", content: [{ type: "text", text: "Done." }] },
      }),
    ].join("\n")
  );
  fs.writeFileSync(
    path.join(bucket, "artifact-only.jsonl"),
    JSON.stringify({ note: "not a session" }) + "\n"
  );

  const listed = ompSource.list({ home });
  assert.equal(listed.sessions.length, 1);
  assert.equal(listed.sessions[0].title, "Refactor router");
  const prev = ompSource.preview({ home, sessionId: "omp-1" });
  assert.equal(prev.messages.length, 2);
});

test("zcode session source reads sqlite active/archived sessions and previews parts", () => {
  const home = tmp();
  const dbPath = path.join(home, "cli", "db", "db.sqlite");
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE session (
      id TEXT PRIMARY KEY,
      parent_id TEXT,
      directory TEXT,
      owner_project_path TEXT,
      title TEXT,
      time_created INTEGER,
      time_updated INTEGER,
      time_archived INTEGER,
      time_deleted INTEGER
    );
    CREATE TABLE message (
      id TEXT PRIMARY KEY,
      session_id TEXT,
      time_created INTEGER,
      data TEXT,
      sequence INTEGER
    );
    CREATE TABLE part (
      id TEXT PRIMARY KEY,
      message_id TEXT,
      session_id TEXT,
      data TEXT,
      sequence INTEGER
    );
  `);
  db.prepare(`INSERT INTO session VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    "zc-1",
    null,
    "D:\\Repo",
    "D:\\Repo",
    "ZCode Debug",
    1770000000000,
    1770000005000,
    null,
    null
  );
  db.prepare(`INSERT INTO session VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    "zc-child",
    "zc-1",
    "D:\\Repo",
    "D:\\Repo",
    "Subagent",
    1770000001000,
    1770000002000,
    null,
    null
  );
  db.prepare(`INSERT INTO message VALUES (?, ?, ?, ?, ?)`).run(
    "m1",
    "zc-1",
    1770000001000,
    JSON.stringify({ role: "user" }),
    1
  );
  db.prepare(`INSERT INTO part VALUES (?, ?, ?, ?, ?)`).run(
    "p1",
    "m1",
    "zc-1",
    JSON.stringify({ type: "text", text: "Check build" }),
    1
  );
  db.prepare(`INSERT INTO message VALUES (?, ?, ?, ?, ?)`).run(
    "m2",
    "zc-1",
    1770000002000,
    JSON.stringify({ role: "assistant" }),
    2
  );
  db.prepare(`INSERT INTO part VALUES (?, ?, ?, ?, ?)`).run(
    "p2",
    "m2",
    "zc-1",
    JSON.stringify({ type: "text", text: "Build green." }),
    1
  );
  db.close();

  const listed = zcodeSource.list({ home, status: "active" });
  assert.equal(listed.available, true);
  assert.equal(listed.sessions.length, 1);
  assert.equal(listed.sessions[0].id, "zc-1");
  assert.equal(listed.sessions[0].title, "ZCode Debug");
  const prev = zcodeSource.preview({ home, sessionId: "zc-1" });
  assert.equal(prev.messages.length, 2);
  assert.equal(prev.messages[0].text, "Check build");
  assert.equal(prev.messages[1].text, "Build green.");
});

test("antigravity session source reads summaries + transcript with USER_REQUEST cleanup", () => {
  const home = tmp();
  const root = path.join(home, "antigravity");
  const logDir = path.join(root, "brain", "ag-1", ".system_generated", "logs");
  fs.mkdirSync(logDir, { recursive: true });
  const db = new DatabaseSync(path.join(root, "conversation_summaries.db"));
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT,
      preview TEXT,
      step_count INTEGER,
      last_modified_time TEXT,
      workspace_uris TEXT,
      parent_conversation_id TEXT
    );
  `);
  db.prepare(`INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
    "ag-1",
    "Design Review",
    "Design Review",
    2,
    "2026-12-06 10:00:00+00:00",
    JSON.stringify(["file:///d%3A/DoraMonitor"]),
    null
  );
  db.close();

  fs.writeFileSync(
    path.join(logDir, "transcript.jsonl"),
    [
      JSON.stringify({
        type: "USER_INPUT",
        created_at: "2026-12-06T10:00:00Z",
        content: "<USER_REQUEST>\nReview PR diff\n</USER_REQUEST>\n<ADDITIONAL_METADATA>x</ADDITIONAL_METADATA>",
      }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-06T10:00:02Z",
        content: "Looks clean.",
      }),
    ].join("\n")
  );

  const listed = antigravitySource.list({ home: root });
  assert.equal(listed.available, true);
  assert.equal(listed.sessions.length, 1);
  assert.equal(listed.sessions[0].projectPath, "D:\\DoraMonitor");
  assert.equal(listed.sessions[0].title, "Design Review");

  const prev = antigravitySource.preview({ home: root, sessionId: "ag-1" });
  assert.equal(prev.messages.length, 2);
  assert.equal(prev.messages[0].text, "Review PR diff");
  assert.equal(prev.messages[1].text, "Looks clean.");
  invalidateAll();
});

test("antigravity skips step_count=0 empty shells and excludes subagent brain folders", () => {
  const home = tmp();
  const root = path.join(home, "antigravity");
  const subLogs = path.join(root, "brain", "sub-1", ".system_generated", "logs");
  fs.mkdirSync(subLogs, { recursive: true });
  const db = new DatabaseSync(path.join(root, "conversation_summaries.db"));
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT,
      preview TEXT,
      step_count INTEGER,
      last_modified_time TEXT,
      workspace_uris TEXT,
      parent_conversation_id TEXT
    );
  `);
  // Empty unstarted placeholder with 0001-01-01 timestamp
  db.prepare(`INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
    "empty-0",
    "",
    "",
    0,
    "0001-01-01 00:00:00+00:00",
    JSON.stringify(["file:///d%3A/Proj"]),
    ""
  );
  // Subagent row with parent_conversation_id
  db.prepare(`INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
    "sub-1",
    "",
    "",
    5,
    "2026-12-06 10:00:00+00:00",
    JSON.stringify(["file:///d%3A/Proj"]),
    "parent-1"
  );
  // Real parent session
  db.prepare(`INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
    "parent-1",
    "Real Session",
    "Real Session",
    3,
    "2026-12-06 10:05:00+00:00",
    JSON.stringify(["file:///d%3A/Proj"]),
    ""
  );
  db.close();
  fs.writeFileSync(
    path.join(subLogs, "transcript.jsonl"),
    JSON.stringify({
      type: "PLANNER_RESPONSE",
      created_at: "2026-12-06T10:00:01Z",
      content: "subagent work",
    }) + "\n"
  );

  const listed = antigravitySource.list({ home: root });
  assert.deepEqual(
    listed.sessions.map((s) => s.id),
    ["parent-1"]
  );
});

test("claude-code skips metadata-only transcripts without user or assistant turns", () => {
  const home = tmp();
  const project = path.join(home, "projects", "-tmp-meta");
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(
    path.join(project, "empty-meta.jsonl"),
    [
      JSON.stringify({ type: "mode", mode: "default" }),
      JSON.stringify({ type: "cost-state", cost: 0 }),
    ].join("\n")
  );
  const listed = claudeSource.list({ home });
  assert.equal(listed.sessions.length, 0);
});

test("session-sources preview honors full: true beyond 80 messages and 2500 chars", () => {
  const home = tmp();
  const ws = "-tmp-full";
  const project = path.join(home, "projects", ws);
  fs.mkdirSync(project, { recursive: true });
  const sid = "full-999";
  const longText = "B".repeat(3600);
  const rows = [];
  for (let i = 0; i < 95; i += 1) {
    const role = i % 2 === 0 ? "user" : "assistant";
    rows.push(
      JSON.stringify({
        type: role,
        timestamp: "2026-12-06T10:00:00Z",
        message: { role, content: [{ type: "text", text: i === 1 ? longText : `turn-${i}` }] },
      })
    );
  }
  fs.writeFileSync(path.join(project, `${sid}.jsonl`), rows.join("\n"));

  const bounded = claudeSource.preview({ home, workspaceId: ws, sessionId: sid });
  assert.equal(bounded.truncated, true);
  assert.equal(bounded.messages.length, 80);
  assert.equal(bounded.messages[1].text.length, 2501);

  const full = claudeSource.preview({ home, workspaceId: ws, sessionId: sid, full: true });
  assert.equal(full.truncated, false);
  assert.equal(full.messages.length, 95);
  assert.equal(full.messages[1].text.length, 3600);
  assert.equal(full.messages[94].text, "turn-94");
});

test("createFileMetaCache persists metadata per (mtimeMs, size) and invalidates on change", (t) => {
  const { createFileMetaCache } = require("../src/session-sources/meta-cache");
  const home = tmp();
  t.mock.method(os, "homedir", () => home);
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const c1 = createFileMetaCache("demo-tool");
  c1.set("/tmp/a.jsonl", { mtimeMs: 1000, size: 42, meta: { id: "a", title: "Hello" } });
  c1.flush();

  const c2 = createFileMetaCache("demo-tool");
  assert.deepEqual(c2.get("/tmp/a.jsonl", { mtimeMs: 1000, size: 42 }).meta, { id: "a", title: "Hello" });
  assert.equal(c2.get("/tmp/a.jsonl", { mtimeMs: 2000, size: 42 }), undefined);
  assert.equal(c2.get("/tmp/a.jsonl", { mtimeMs: 1000, size: 99 }), undefined);
});