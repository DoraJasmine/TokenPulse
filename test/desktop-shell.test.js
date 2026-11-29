"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");

test("desktop shell bundles only the fixed Node sidecar and loopback API", () => {
  const config = JSON.parse(fs.readFileSync(path.join(root, "src-tauri", "tauri.conf.json"), "utf8"));
  assert.deepEqual(config.bundle.externalBin, ["binaries/dora-node"]);
  assert.deepEqual(config.bundle.targets, ["nsis"]);
  assert.match(config.app.security.csp, /http:\/\/127\.0\.0\.1:\*/);
  assert.doesNotMatch(config.app.security.csp, /connect-src\s+\*(?:;|$)/);

  const capability = JSON.parse(fs.readFileSync(path.join(root, "src-tauri", "capabilities", "default.json"), "utf8"));
  const execution = capability.permissions.find((permission) => permission.identifier === "shell:allow-execute");
  assert.equal(execution.allow.length, 1);
  assert.equal(execution.allow[0].name, "binaries/dora-node");
  assert.notEqual(execution.allow[0].args, true);
});

test("frontend business API has no dead Rust command transport", () => {
  const backend = fs.readFileSync(path.join(root, "web", "src", "lib", "backend.js"), "utf8");
  assert.doesNotMatch(backend, /getInvoke|invokeFn|invoke\("get_summary"/);
  assert.match(backend, /invoke\("desktop_bootstrap"\)/);
});
