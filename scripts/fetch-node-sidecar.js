"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { execFileSync } = require("child_process");

const NODE_VERSION = "24.15.0";
const TARGETS = {
  "x86_64-pc-windows-msvc": { os: "win", arch: "x64", ext: "zip", binary: "node.exe" },
  "x86_64-unknown-linux-gnu": { os: "linux", arch: "x64", ext: "tar.xz", binary: "bin/node" },
  "x86_64-apple-darwin": { os: "darwin", arch: "x64", ext: "tar.gz", binary: "bin/node" },
  "aarch64-apple-darwin": { os: "darwin", arch: "arm64", ext: "tar.gz", binary: "bin/node" },
};

function defaultTarget() {
  if (process.platform === "win32" && process.arch === "x64") return "x86_64-pc-windows-msvc";
  if (process.platform === "linux" && process.arch === "x64") return "x86_64-unknown-linux-gnu";
  if (process.platform === "darwin" && process.arch === "x64") return "x86_64-apple-darwin";
  if (process.platform === "darwin" && process.arch === "arm64") return "aarch64-apple-darwin";
  throw new Error(`Unsupported desktop target: ${process.platform}/${process.arch}`);
}

async function download(url, timeoutMs = 120_000) {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(`Download failed (${response.status}): ${url}`);
  return Buffer.from(await response.arrayBuffer());
}

function extract(archive, destination, target) {
  fs.mkdirSync(destination, { recursive: true });
  if (target.ext === "zip") {
    if (process.platform === "win32") {
      execFileSync("powershell.exe", ["-NoProfile", "-Command", "Expand-Archive -LiteralPath $env:DORA_ARCHIVE -DestinationPath $env:DORA_DEST -Force"], {
        stdio: "inherit",
        env: { ...process.env, DORA_ARCHIVE: archive, DORA_DEST: destination },
      });
    } else {
      execFileSync("unzip", ["-q", "-o", archive, "-d", destination], { stdio: "inherit" });
    }
    return;
  }
  execFileSync("tar", [target.ext === "tar.xz" ? "-xJf" : "-xzf", archive, "-C", destination], { stdio: "inherit" });
}

async function fetchNodeSidecar({ target = defaultTarget(), rootDir = path.join(__dirname, "..") } = {}) {
  const spec = TARGETS[target];
  if (!spec) throw new Error(`Unsupported target: ${target}`);
  const base = `node-v${NODE_VERSION}-${spec.os}-${spec.arch}`;
  const filename = `${base}.${spec.ext}`;
  const distUrl = `https://nodejs.org/dist/v${NODE_VERSION}`;
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "dora-node-sidecar-"));
  try {
    const [archive, sumsText] = await Promise.all([
      download(`${distUrl}/${filename}`),
      download(`${distUrl}/SHASUMS256.txt`, 30_000),
    ]);
    const expected = sumsText.toString("utf8").split(/\r?\n/).find((line) => line.endsWith(`  ${filename}`));
    if (!expected) throw new Error(`Official checksum not found for ${filename}`);
    const actual = crypto.createHash("sha256").update(archive).digest("hex");
    if (actual !== expected.split(/\s+/)[0]) throw new Error(`Checksum mismatch for ${filename}`);
    const archivePath = path.join(temp, filename);
    fs.writeFileSync(archivePath, archive);
    extract(archivePath, temp, spec);
    const source = path.join(temp, base, spec.binary);
    const outputName = `dora-node-${target}${spec.os === "win" ? ".exe" : ""}`;
    const output = path.join(rootDir, "src-tauri", "binaries", outputName);
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.copyFileSync(source, output);
    if (spec.os !== "win") fs.chmodSync(output, 0o755);
    const licenseDir = path.join(rootDir, "src-tauri", "resources", "licenses");
    fs.mkdirSync(licenseDir, { recursive: true });
    fs.copyFileSync(path.join(temp, base, "LICENSE"), path.join(licenseDir, `NODE-${target}-LICENSE`));
    console.log(JSON.stringify({ nodeVersion: NODE_VERSION, target, sha256: actual, output, bytes: fs.statSync(output).size }, null, 2));
    return output;
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

if (require.main === module) {
  const targetIndex = process.argv.indexOf("--target");
  fetchNodeSidecar({ target: targetIndex >= 0 ? process.argv[targetIndex + 1] : defaultTarget() }).catch((err) => {
    console.error(err && err.message ? err.message : err);
    process.exitCode = 1;
  });
}

module.exports = { NODE_VERSION, TARGETS, defaultTarget, fetchNodeSidecar };
