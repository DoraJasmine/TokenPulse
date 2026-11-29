"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { NODE_VERSION, TARGETS, defaultTarget } = require("../scripts/fetch-node-sidecar");
const { directorySize } = require("../scripts/prepare-desktop-runtime");

test("desktop runtime pins Node and supports the Windows sidecar target", () => {
  assert.equal(NODE_VERSION, "24.15.0");
  assert.equal(TARGETS["x86_64-pc-windows-msvc"].binary, "node.exe");
  assert.equal(TARGETS["x86_64-pc-windows-msvc"].ext, "zip");
  assert.ok(TARGETS[defaultTarget()]);
});

test("desktop runtime size report counts nested files", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dora-runtime-size-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "nested"));
  fs.writeFileSync(path.join(root, "a.bin"), Buffer.alloc(10));
  fs.writeFileSync(path.join(root, "nested", "b.bin"), Buffer.alloc(15));
  assert.deepEqual(directorySize(root), { bytes: 25, files: 2 });
  assert.deepEqual(directorySize(path.join(root, "missing")), { bytes: 0, files: 0 });
});

test("desktop scripts are exposed and generated binaries stay out of git", () => {
  const root = path.join(__dirname, "..");
  const pkg = require("../package.json");
  assert.equal(pkg.scripts["desktop:node"], "node scripts/fetch-node-sidecar.js");
  assert.equal(pkg.scripts["desktop:prepare"], "node scripts/prepare-desktop-runtime.js");
  assert.equal(pkg.scripts["desktop:smoke"], "node scripts/smoke-desktop-runtime.js");
  const ignore = fs.readFileSync(path.join(root, ".gitignore"), "utf8");
  assert.match(ignore, /\/src-tauri\/binaries\//);
  assert.match(ignore, /\/src-tauri\/resources\/runtime\//);
});
