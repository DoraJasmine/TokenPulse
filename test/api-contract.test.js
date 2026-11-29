"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const https = require("https");
const path = require("path");
const { EventEmitter } = require("events");
const { createTempHome, createTempStore, startTestServer, isolateTools, makeRecord } = require("./helpers/env");

test("API contract: all read and mutation endpoints respond cleanly within an isolated environment", async (t) => {
  const { root } = createTempHome(t, {
    prefix: "dora-api-contract-",
    config: {
      updates: { check: false },
      sync: { enabled: false, deviceName: "test-pc" },
      dashboard: { hiddenTools: [] },
    },
  });
  const { store } = createTempStore(t, { prefix: "dora-api-db-" });

  const kimiHome = path.join(root, ".kimi-code");
  fs.mkdirSync(path.join(kimiHome, "sessions", "proj-a", "sess-1"), { recursive: true });
  fs.writeFileSync(path.join(kimiHome, "kimi.toml"), 'default_model = "kimi-k2"\n', "utf8");

  const now = Date.now();
  const sampleRecords = [
    makeRecord({ tool: "dsh", time: now - 1000, model: "kimi-k2", modelResolved: "kimi-k2", session: "s1", nativeId: "api-1" }),
    makeRecord({ tool: "dsh", time: now - 2000, model: "kimi-k2", modelResolved: "kimi-k2", session: "s2", nativeId: "api-2" }),
    makeRecord({ tool: "dsh", time: now - 3000, model: "kimi-k2", modelResolved: "kimi-k2", session: "s3", nativeId: "api-3" }),
  ];
  isolateTools(t, { dsh: sampleRecords });
  store.ingestTool({ tool: "dsh", home: path.join(root, ".dsh"), records: sampleRecords, events: [], force: true });

  // Prevent /api/catalog from hitting the real network in offline/CI runs.
  t.mock.method(https, "get", () => {
    const req = new EventEmitter();
    req.setTimeout = () => req;
    req.destroy = () => {};
    queueMicrotask(() => req.emit("error", new Error("offline-test")));
    return req;
  });

  const { baseUrl } = await startTestServer(t, { cliHome: kimiHome });

  const getJson = async (pathname, expectedStatus = 200) => {
    const res = await fetch(`${baseUrl}${pathname}`);
    assert.equal(res.status, expectedStatus, `${pathname} status`);
    return res.json();
  };

  // Core metadata & health
  const health = await getJson("/api/health");
  assert.equal(health.ok, true);
  assert.equal(health.product, "doramonitor");
  assert.equal(health.apiVersion, 1);
  assert.equal(typeof health.version, "string");
  const updateStatus = await getJson("/api/update/status");
  assert.equal(typeof updateStatus.version, "string");
  const verCheck = await getJson("/api/version-check");
  assert.equal(verCheck.enabled, false);
  const locale = await getJson("/api/locale");
  assert.ok(locale.messages && typeof locale.detected === "string");
  const paths = await getJson("/api/paths");
  assert.equal(paths.current, kimiHome);
  assert.ok(Array.isArray(paths.tools));

  // Usage endpoints (all ranges + paging + peers)
  const summary = await getJson("/api/summary?range=30d&device=local");
  assert.equal(summary.valid, true);
  assert.ok(Array.isArray(summary.byTool));
  const query = await getJson("/api/usage/query?range=all&device=local");
  assert.equal(query.totals.requests, 3);
  const recPage1 = await getJson("/api/usage/records?device=local&limit=2&offset=0");
  assert.equal(recPage1.total, 3);
  assert.equal(recPage1.rows.length, 2);
  const recPage2 = await getJson("/api/usage/records?device=all&limit=2&offset=2");
  assert.equal(recPage2.offset, 2);
  assert.equal(recPage2.rows.length, 1);
  const peerWs = await getJson("/api/usage/peer-workspaces?device=all");
  assert.ok(Array.isArray(peerWs.rows));

  // Settings, aliases, prices
  const settings = await getJson("/api/settings");
  assert.equal(settings.updates.check, false);
  const aliases = await getJson("/api/workspace-aliases");
  assert.deepEqual(aliases, { aliases: {} });
  const prices = await getJson("/api/prices");
  assert.ok(Array.isArray(prices.prices) && prices.prices.length > 0);
  const tools = await getJson("/api/tools");
  assert.ok(Array.isArray(tools.tools) && Array.isArray(tools.devices));

  // Quota endpoints (validation + read)
  const accounts = await getJson("/api/quota/accounts");
  assert.ok(accounts && typeof accounts === "object");
  const quotaBad = await getJson("/api/quota?tool=unknown-tool", 400);
  assert.equal(quotaBad.error, "unsupported_tool");
  const quotaKimi = await getJson("/api/quota?tool=kimi-code&lite=1");
  assert.equal(typeof quotaKimi.available, "boolean");
  const samples = await getJson("/api/quota/samples?provider=kimi");
  assert.ok(Array.isArray(samples.samples));
  const history = await getJson("/api/quota/capacity/history?provider=kimi");
  assert.ok(Array.isArray(history.history));

  // Sync, CC Switch, sessions, config, catalog
  const syncGet = await getJson("/api/sync");
  assert.equal(syncGet.enabled, false);
  const syncPost = await fetch(`${baseUrl}/api/sync`, { method: "POST" });
  assert.equal(syncPost.status, 400);
  const ccGet = await getJson("/api/ccswitch");
  assert.equal(typeof ccGet.enabled, "boolean");
  const ccPost = await fetch(`${baseUrl}/api/ccswitch`, { method: "POST" });
  assert.equal(ccPost.status, 400);
  const sessions = await getJson("/api/sessions");
  assert.ok(Array.isArray(sessions.sessions));
  const cfg = await getJson("/api/config");
  assert.ok(cfg && typeof cfg === "object");
  const catPrices = await getJson("/api/catalog/prices");
  assert.ok(Array.isArray(catPrices.prices));
  const catalog = await getJson("/api/catalog");
  assert.equal(catalog.source, "builtin");
  assert.ok(Array.isArray(catalog.providers));

  // Unknown API route -> 404 JSON
  const notFound = await getJson("/api/definitely-missing-route", 404);
  assert.equal(notFound.error, "not_found");

  // Cross-origin POST guard -> 403
  const evilPost = await fetch(`${baseUrl}/api/settings`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
    body: JSON.stringify({ fxRate: 7.2 }),
  });
  assert.equal(evilPost.status, 403);
});
