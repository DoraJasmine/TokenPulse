"use strict";

/**
 * Clean-room single-exe build.
 *
 * Packages the app with @yao-pkg/pkg from a STAGING copy of the project.
 * Building from a bare staging dir (src + dist + trimmed package.json only)
 * keeps the snapshot minimal and, on hosts with path-reputation security
 * filters, avoids the broken binaries a build inside the live project dir can
 * produce. The finished exe is copied back into dist-pkg/.
 *
 * Usage: node scripts/dist.js [--target node22-win-x64] [--output dist-pkg/DoraMonitor.exe]
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const root = path.resolve(__dirname, "..");

function parseArgs(argv) {
  const opts = { target: "node22-win-x64", output: path.join(root, "dist-pkg", "DoraMonitor.exe") };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--target") opts.target = argv[++i] || opts.target;
    else if (a === "--output") opts.output = path.resolve(argv[++i]);
  }
  return opts;
}

/**
 * Compile the Windows SFX stub (packaging/sfxstub.cs) with the classic .NET
 * Framework csc that ships with Windows — no extra toolchain needed.
 * Returns the stub exe path, or null when unavailable.
 */
function compileSfxStub(dir) {
  if (process.platform !== "win32") return null;
  const csc = path.join(
    process.env.WINDIR || "C:\\Windows",
    "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"
  );
  if (!fs.existsSync(csc)) {
    console.warn(`warning: csc not found at ${csc}; falling back to plain pkg output`);
    return null;
  }
  const out = path.join(dir, "DoraMonitorSfx.exe");
  const r = spawnSync(
    csc,
    ["/nologo", "/target:winexe", "/platform:anycpu",
      `/win32icon:${path.join(root, "assets", "doramonitor.ico")}`,
      `/out:${out}`,
      path.join(root, "packaging", "sfxstub.cs")],
    { stdio: "inherit" }
  );
  if (r.status !== 0) {
    console.warn("warning: sfx stub compile failed; falling back to plain pkg output");
    return null;
  }
  return out;
}

/**
 * Assemble the single distributable:
 *   [sfx stub (GUI subsystem, tray/CLI host)]
 *   [4-byte version length][version utf8][payload: pkg-built DoraMonitor.exe]
 *   [4-byte payload length][16-byte marker]
 * Falls back to copying the plain pkg exe when the stub cannot be built.
 */
function buildSingleFile(payloadExe, version, output) {
  fs.mkdirSync(path.dirname(output), { recursive: true });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "doramonitor-sfx-"));
  try {
    const stub = compileSfxStub(dir);
    if (!stub) {
      fs.copyFileSync(payloadExe, output);
      console.log(`built ${output} (plain pkg output, no sfx stub)`);
      return;
    }
    const marker = Buffer.from("DMPKG-END-9f3a1c".padEnd(16, ".").slice(0, 16), "ascii");
    const versionBytes = Buffer.from(version, "utf8");
    const head = Buffer.alloc(4);
    head.writeUInt32LE(versionBytes.length, 0);
    const payload = fs.readFileSync(payloadExe);
    const tail = Buffer.alloc(4);
    tail.writeUInt32LE(4 + versionBytes.length + payload.length, 0);
    fs.writeFileSync(output, Buffer.concat([
      fs.readFileSync(stub), head, versionBytes, payload, tail, marker,
    ]));
    const mb = (fs.statSync(output).size / 1024 / 1024).toFixed(1);
    console.log(`built ${output} (${mb} MB, single-file sfx)`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function copyDir(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) copyDir(s, d);
    else if (entry.isFile()) fs.copyFileSync(s, d);
  }
}

function main() {
  const opts = parseArgs(process.argv);
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));

  // The staging manifest: same identity/entry, only the files pkg must see.
  const stagingPkg = {
    name: pkg.name,
    version: pkg.version,
    description: pkg.description,
    main: pkg.main,
    bin: pkg.bin,
    type: "commonjs",
    license: pkg.license,
    dependencies: pkg.dependencies,
    pkg: { assets: ["dist/**/*"], targets: [opts.target], outputPath: "." },
  };

  const staging = fs.mkdtempSync(path.join(os.tmpdir(), "doramonitor-dist-"));
  try {
    copyDir(path.join(root, "src"), path.join(staging, "src"));
    copyDir(path.join(root, "dist"), path.join(staging, "dist"));
    // Dependencies must be resolvable from the staging root for pkg to
    // include them in the snapshot (both are zero-dependency, pure JS).
    for (const dep of Object.keys(stagingPkg.dependencies || {})) {
      copyDir(path.join(root, "node_modules", dep), path.join(staging, "node_modules", dep));
    }
    fs.writeFileSync(path.join(staging, "package.json"), JSON.stringify(stagingPkg, null, 2));

    const pkgBin = path.join(root, "node_modules", "@yao-pkg", "pkg", "lib-es5", "bin.js");
    const outName = "DoraMonitor";
    const r = spawnSync(process.execPath, [pkgBin, ".", "--targets", opts.target, "--output", outName], {
      cwd: staging,
      stdio: "inherit",
    });
    if (r.status !== 0) {
      console.error(`pkg failed (exit ${r.status})`);
      process.exit(r.status || 1);
    }

    const built = path.join(staging, `${outName}.exe`);
    if (!fs.existsSync(built)) {
      console.error(`pkg did not produce ${built}`);
      process.exit(1);
    }
    const mb = (fs.statSync(built).size / 1024 / 1024).toFixed(1);
    console.log(`built ${built} (${mb} MB, target ${opts.target})`);

    // Single-file SFX: [sfx stub (winexe)][version + payload][4-byte length][16-byte marker]
    buildSingleFile(built, stagingPkg.version, opts.output);
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

main();
