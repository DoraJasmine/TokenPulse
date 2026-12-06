"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  normalizeBaseUrl,
  sanitizeSessionPeers,
  sessionPeersView,
  findPeer,
} = require("../src/session-peer");

test("normalizeBaseUrl accepts http(s) origins", () => {
  assert.equal(normalizeBaseUrl("http://127.0.0.1:3847/"), "http://127.0.0.1:3847");
  assert.equal(normalizeBaseUrl("https://peer.example/path"), "https://peer.example");
  assert.equal(normalizeBaseUrl("ftp://x"), null);
});

test("sanitizeSessionPeers keeps token locally and caps list", () => {
  const peers = sanitizeSessionPeers([
    { device: "GPU-01", baseUrl: "http://10.0.0.2:3847", token: "abc" },
    { device: "", baseUrl: "http://x" },
    null,
  ]);
  assert.equal(peers.length, 1);
  assert.equal(peers[0].token, "abc");
  assert.equal(sessionPeersView(peers)[0].token, undefined);
  assert.equal(sessionPeersView(peers)[0].hasToken, true);
});

test("findPeer matches by device name", () => {
  const settings = {
    sessionPeers: [{ device: "laptop", baseUrl: "http://127.0.0.1:9", token: "t" }],
  };
  assert.equal(findPeer(settings, "local"), null);
  assert.equal(findPeer(settings, "laptop").token, "t");
});
