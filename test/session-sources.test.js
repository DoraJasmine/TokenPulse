"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { listAllSessions, previewSession, listSources } = require("../src/session-sources");
const kimiSource = require("../src/session-sources/kimi-code");
const claudeSource = require("../src/session-sources/claude-code");
const codexSource = require("../src/session-sources/codex");

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "doramonitor-sess-"));
}

test("listSources exposes kimi, claude-code, and codex", () => {
  const ids = listSources().map((s) => s.id).sort();
  assert.deepEqual(ids, ["claude-code", "codex", "kimi-code"]);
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