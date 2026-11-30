"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const { deriveKey, encryptText, decryptText } = require("../src/ws-crypt");

test("ws-crypt: AES-256-GCM roundtrip, wrong key and tamper rejected", () => {
  const key = deriveKey("correct horse battery staple");
  assert.ok(key && key.length === 32);
  const payload = encryptText(key, "/home/dora/lyfLearn/3dGS/compareExp");
  assert.ok(payload.startsWith("v1."));
  assert.strictEqual(decryptText(key, payload), "/home/dora/lyfLearn/3dGS/compareExp");
  // Same plaintext encrypts differently each time (random IV).
  assert.notStrictEqual(encryptText(key, "x"), encryptText(key, "x"));
  // Wrong key fails AEAD auth.
  const other = deriveKey("another secret");
  assert.strictEqual(decryptText(other, payload), null);
  // Tampered payload fails.
  const tampered = payload.slice(0, -2) + (payload.endsWith("AA") ? "BB" : "AA");
  assert.strictEqual(decryptText(key, tampered), null);
  // Garbage in → null out.
  assert.strictEqual(decryptText(key, "v1.not-valid!!!"), null);
  assert.strictEqual(decryptText(null, payload), null);
  // Empty secret → no key (legacy behavior).
  assert.strictEqual(deriveKey(""), null);
  assert.strictEqual(deriveKey("   "), null);
});

test("sync: workspaceSecret → encrypted wsKeys/wsEncNames, no cleartext names", () => {
  const { buildSummary } = require("../src/sync");
  const SALT = "c".repeat(32);
  const records = [
    { tool: "claude-code", time: Date.now(), model: "m", inputOther: 10, output: 0, inputCacheRead: 0, inputCacheCreation: 0, credits: 0, project: "/home/dora/proj", costCny: 0.5 },
    { tool: "zcode", time: Date.now(), model: "m", inputOther: 7, output: 0, inputCacheRead: 0, inputCacheCreation: 0, credits: 0, project: null },
  ];
  const secret = "test-shared-secret";
  const key = deriveKey(secret);
  const summary = buildSummary("dev", records, null, [], null, SALT, key);

  const day = Object.keys(summary.wsDaily)[0];
  const slot = Object.keys(summary.wsDaily[day]["claude-code"])[0];
  assert.ok(summary.wsKeys && summary.wsKeys[slot], "encrypted key present");
  assert.ok(summary.wsEncNames && summary.wsEncNames[slot], "encrypted name present");
  assert.strictEqual(decryptText(key, summary.wsKeys[slot]), "/home/dora/proj");
  assert.strictEqual(decryptText(key, summary.wsEncNames[slot]), "proj");
  // Cleartext name map must NOT carry the real workspace when encrypting.
  assert.ok(!summary.wsNames || !summary.wsNames[slot], "no cleartext name for real slots");
  // Reserved slots behave exactly as before (literal slot, no name leakage).
  assert.strictEqual(summary.wsDaily[day].zcode.unknown.i, 7);

  // Without a key the summary stays in legacy cleartext mode.
  const legacy = buildSummary("dev", records, null, [], null, SALT, null);
  const legacySlot = Object.keys(legacy.wsDaily[day]["claude-code"])[0];
  assert.strictEqual(legacy.wsNames[legacySlot], "proj");
  assert.strictEqual(legacy.wsKeys, undefined);
  assert.strictEqual(legacy.wsEncNames, undefined);
});

test("sync: receiver with the same secret decrypts names; without it sees hashes only", () => {
  const { buildSummary, summaryToRecords } = require("../src/sync");
  const SALT = "d".repeat(32);
  const records = [
    { tool: "claude-code", time: Date.now(), model: "m", inputOther: 10, output: 2, inputCacheRead: 0, inputCacheCreation: 0, credits: 0, project: "/home/dora/proj", costCny: 0.1 },
  ];
  const secret = "receiver-test-secret";
  const summary = buildSummary("dev", records, null, [], null, SALT, deriveKey(secret));
  const rq = summary.requests[0];

  const withSecret = summaryToRecords(summary, { sync: { workspaceSecret: secret } });
  const peerReq = withSecret.find((r) => r.peerRequest);
  assert.strictEqual(peerReq.workspaceName, "proj");
  assert.strictEqual(peerReq.workspaceResolvedKey, "/home/dora/proj");
  assert.strictEqual(peerReq.workspaceKey, `peer:${rq.w}`, "wire identity stays the hash slot");

  const withoutSecret = summaryToRecords(summary, { sync: { workspaceSecret: "" } });
  const blind = withoutSecret.find((r) => r.peerRequest);
  assert.strictEqual(blind.workspaceName, null, "no secret → name stays hidden");
  assert.strictEqual(blind.workspaceResolvedKey, null);
});

test("store migration v4/v5: orca suffix and legacy wd_ id decode", () => {
  const { DatabaseSync } = require("node:sqlite");
  const { MIGRATIONS } = require("../src/store");
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE usage_records (id INTEGER PRIMARY KEY, workspace_key TEXT, workspace_name TEXT)");
  const ins = db.prepare("INSERT INTO usage_records (workspace_key, workspace_name) VALUES (?, ?)");
  ins.run("/home/dora/.orca/bots/carbon", "carbon");
  ins.run("C:\\Users\\dora\\.orca\\bots\\k", "k");
  ins.run("/home/dora/.orca/bots/n", "n (Orca)"); // already tagged — must stay
  ins.run("/home/dora/proj", "proj");
  ins.run("wd_c_82179da17054", "wd_c_82179da17054");
  ins.run("wd_my%20docs_82179da17054", "wd_my%20docs_82179da17054");

  const v4 = MIGRATIONS.find((m) => m.version === 4);
  if (v4.sql) db.exec(v4.sql); else v4.run(db);
  const v5 = MIGRATIONS.find((m) => m.version === 5);
  if (v5.sql) db.exec(v5.sql); else v5.run(db);

  const rows = db.prepare("SELECT workspace_key, workspace_name FROM usage_records ORDER BY id").all();
  assert.strictEqual(rows[0].workspace_name, "carbon (Orca)");
  assert.strictEqual(rows[1].workspace_name, "k (Orca)", "Windows-style backslash path also tagged");
  assert.strictEqual(rows[2].workspace_name, "n (Orca)", "existing suffix not doubled");
  assert.strictEqual(rows[3].workspace_name, "proj", "plain dirs untouched");
  assert.strictEqual(rows[4].workspace_name, "c", "legacy wd_ id decoded");
  assert.strictEqual(rows[5].workspace_name, "my docs", "URL-encoded wd_ id decoded");
  db.close();
});
