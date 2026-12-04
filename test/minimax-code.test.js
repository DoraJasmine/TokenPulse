"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");

const minimax = require("../src/tools/minimax-code");
const { matchPrice } = require("../src/pricing");

function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "mcode-"));
  const dir = path.join(home, "v2", "sqlite");
  fs.mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(path.join(dir, "runtime-state.sqlite"));
  db.exec(`
    CREATE TABLE local_runtime_sessions (
      session_id TEXT PRIMARY KEY, workspace_dir TEXT
    );
    CREATE TABLE local_runtime_token_usage (
      id INTEGER PRIMARY KEY, session_id TEXT, model TEXT, turn_id TEXT, ts INTEGER,
      input_tokens INTEGER, output_tokens INTEGER, reasoning_tokens INTEGER,
      cache_read_tokens INTEGER, cache_write_tokens INTEGER
    );
    CREATE TABLE local_runtime_message_rows (
      id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, turn_id TEXT,
      created_at_ms INTEGER, data_json TEXT
    );
    CREATE TABLE local_runtime_pi_history_rows (
      id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, created_at_ms INTEGER, data_json TEXT
    );
  `);
  return { home, db };
}

test("minimax-code: missing database throws so collect keeps the previous scan", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "mcode-missing-"));
  assert.equal(minimax.isAvailable(home), false);
  assert.throws(() => minimax.scan(home), /unable to open database file/);
});

test("minimax-code: one usage row becomes one priced request", () => {
  const { home, db } = fixture();
  db.prepare("INSERT INTO local_runtime_sessions VALUES (?, ?)").run("s1", "D:\\DoraMonitor");
  db.prepare(`INSERT INTO local_runtime_token_usage
    (id, session_id, model, turn_id, ts, input_tokens, output_tokens, reasoning_tokens, cache_read_tokens, cache_write_tokens)
    VALUES (7, 's1', 'custom_provider:router/MiniMax-M4', 't1', 1700000000000, 1000, 20, 5, 40, 8)`).run();
  db.prepare(`INSERT INTO local_runtime_message_rows
    (session_id, role, turn_id, created_at_ms, data_json) VALUES ('s1', 'assistant', 't1', 1700000016616, ?)`).run(
    JSON.stringify({ usage: { input_tokens: 1000, output_tokens: 20, request_duration_ms: 16616, decode_duration_ms: 14595 } })
  );
  db.prepare(`INSERT INTO local_runtime_token_usage
    (id, session_id, model, turn_id, ts, input_tokens, output_tokens, reasoning_tokens, cache_read_tokens, cache_write_tokens)
    VALUES (8, 's2', NULL, NULL, 1700000001000, 0, 0, 0, 0, 0)`).run();
  db.prepare(`INSERT INTO local_runtime_pi_history_rows
    (session_id, role, created_at_ms, data_json) VALUES ('s3', 'assistant', 1700000002000, ?)`).run(
    JSON.stringify({ role: "assistant", model: "MiniMax-M3.1-Flash", timestamp: 1700000002000 })
  );
  db.prepare(`INSERT INTO local_runtime_token_usage
    (id, session_id, model, turn_id, ts, input_tokens, output_tokens, reasoning_tokens, cache_read_tokens, cache_write_tokens)
    VALUES (9, 's3', NULL, NULL, 1700000002000, 3, 1, 0, 0, 0)`).run();
  db.close();

  const out = minimax.scan(home);
  assert.equal(out.records.length, 2);
  const priced = out.records.find((row) => row.nativeId === "mcode:s1:7");
  assert.equal(priced.model, "MiniMax-M4");
  assert.equal(priced.priceId, "minimax-m4");
  assert.equal(priced.inputOther, 1000);
  assert.equal(priced.output, 25);
  assert.equal(priced.inputCacheRead, 40);
  assert.equal(priced.inputCacheCreation, 8);
  assert.equal(priced.project, "D:\\DoraMonitor");
  assert.equal(priced.latencyMs, 16616);
  assert.equal(priced.firstTokenMs, 2021);
  assert.ok(priced.costCny > 0);

  const recovered = out.records.find((row) => row.session === "s3");
  assert.equal(recovered.model, "MiniMax-M3.1-Flash");
  assert.equal(recovered.priceId, "minimax-m3.1-flash");
  assert.equal(matchPrice("MiniMax-M4").id, "minimax-m4");
});
