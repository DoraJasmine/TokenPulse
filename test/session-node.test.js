"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { authorizeSessionAccess, authorizeConfigWrite, newToken } = require("../src/session-node");

function req(remoteAddress, token) {
  return {
    socket: { remoteAddress },
    headers: token ? { "x-dora-session-token": token } : {},
  };
}

test("local loopback allowed when session node enabled", () => {
  const settings = { sessionNode: { enabled: true, allowRemoteRead: false, token: "abc" } };
  const r = authorizeSessionAccess(req("127.0.0.1"), settings);
  assert.equal(r.ok, true);
  assert.equal(r.local, true);
});

test("disabled node rejects everyone", () => {
  const settings = { sessionNode: { enabled: false, allowRemoteRead: true, token: "abc" } };
  assert.equal(authorizeSessionAccess(req("127.0.0.1"), settings).error, "session_node_disabled");
  assert.equal(authorizeSessionAccess(req("10.0.0.2"), settings, { write: false }).error, "session_node_disabled");
});

test("remote read denied by default", () => {
  const settings = { sessionNode: { enabled: true, allowRemoteRead: false, token: "secret" } };
  const r = authorizeSessionAccess(req("10.0.0.2", "secret"), settings);
  assert.equal(r.ok, false);
  assert.equal(r.error, "session_remote_denied");
});

test("remote read requires matching token", () => {
  const token = newToken();
  const settings = { sessionNode: { enabled: true, allowRemoteRead: true, token } };
  assert.equal(authorizeSessionAccess(req("10.0.0.2"), settings).error, "session_unauthorized");
  assert.equal(authorizeSessionAccess(req("10.0.0.2", "nope"), settings).error, "session_unauthorized");
  const ok = authorizeSessionAccess(req("10.0.0.2", token), settings);
  assert.equal(ok.ok, true);
  assert.equal(ok.local, false);
});

test("remote write always forbidden", () => {
  const token = newToken();
  const settings = { sessionNode: { enabled: true, allowRemoteRead: true, token } };
  const r = authorizeSessionAccess(req("10.0.0.2", token), settings, { write: true });
  assert.equal(r.error, "session_write_local_only");
});

test("authorizeConfigWrite allows loopback when enabled and gates remote config writes", () => {
  const token = newToken();
  const base = { sessionNode: { enabled: true, allowRemoteRead: true, allowRemoteConfigWrite: false, token } };
  assert.deepEqual(authorizeConfigWrite(req("127.0.0.1"), base), { ok: true, local: true });
  assert.equal(authorizeConfigWrite(req("10.0.0.2", token), base).error, "session_write_local_only");

  const writable = {
    sessionNode: { enabled: true, allowRemoteRead: true, allowRemoteConfigWrite: true, token },
  };
  assert.equal(authorizeConfigWrite(req("10.0.0.2", "wrong"), writable).error, "session_unauthorized");
  assert.deepEqual(authorizeConfigWrite(req("10.0.0.2", token), writable), { ok: true, local: false });
});
