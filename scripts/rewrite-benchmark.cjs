"use strict";

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { performance } = require("node:perf_hooks");
const { createInterface } = require("node:readline");

const requestsPerLog = 4;
const idleScans = 9;
const fxRate = 7.1;
const clock = new Date();
const calendar = (offset) => new Date(clock.getFullYear(), clock.getMonth(), clock.getDate() + offset, 12);
const day = (date) => [date.getFullYear(), date.getMonth() + 1, date.getDate()]
  .map((value) => String(value).padStart(2, "0")).join("-");
const emit = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const encode = (events) => events.map((event) => JSON.stringify(event)).join("\n") + "\n";

function timedQueries(query, samples) {
  for (let i = 0; i < 3; i++) assert.ok(query());
  return Array.from({ length: samples }, () => {
    const start = performance.now();
    assert.ok(query());
    return performance.now() - start;
  });
}

async function nodeWorker(startDay, endDay, endBefore, samples) {
  const { collect } = require("../src/collect");
  const store = require("../src/store");
  const filters = { startDay, endDay, fxRate };
  const fullQuery = () => store.usageQuery({ ...filters, untilMs: endBefore });
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  try {
    for await (const command of input) {
      if (command === "scan") {
        const start = performance.now();
        const result = collect({ skipTtl: true });
        const elapsedMs = performance.now() - start;
        assert.deepEqual(result.tools.map(({ id }) => id).sort(), ["codex", "kimi-code"]);
        let parsed = 0;
        let cacheHits = 0;
        if (result.rescanned > 0) {
          for (const { meta } of result.tools) {
            assert.deepEqual(meta.errors, []);
            parsed += meta.filesReread;
            cacheHits += meta.bucketDiskHits;
          }
        }
        emit({ elapsedMs, parsed, cacheHits, rescanned: result.rescanned });
      } else if (command === "totals") {
        emit(fullQuery().totals);
      } else if (command === "queries") {
        const before = store.usageCacheStats();
        const uncached = timedQueries(fullQuery, samples);
        assert.deepEqual(store.usageCacheStats(), before);
        const repeated = timedQueries(() => store.usageQuery(filters), samples);
        const resultCacheHits = store.usageCacheStats().hits - before.hits;
        assert.ok(resultCacheHits >= samples);
        emit({ uncached, repeated, resultCacheHits });
      } else {
        throw new Error(`unknown benchmark command: ${command}`);
      }
    }
  } finally {
    store.close();
  }
}

function codexRequest(session, turn, time) {
  return { type: "token_usage_record", timestamp: new Date(time).toISOString(), payload: {
    session_id: session, turn_id: "t1", response_id: `${session}/${turn}`,
    usage: { input_tokens: 1000 + turn, cached_input_tokens: 300, output_tokens: 60 },
  } };
}

function kimiRequest(time, index, turn) {
  return { type: "usage.record", usageScope: "turn", time, model: index % 2 ? "kimi-k3" : "kimi-k2.7-code",
    usage: { inputOther: 750 + turn, output: 75, inputCacheRead: 220, inputCacheCreation: 25 } };
}

function makeFixture(root, count) {
  const codex = path.join(root, "codex", "sessions");
  const kimi = path.join(root, "kimi", "sessions");
  fs.mkdirSync(codex, { recursive: true });
  const logStamp = calendar(-2);
  const workspaces = {};
  const logs = [];
  const appends = [];
  for (let index = 0; index < count / 2; index++) {
    const time = calendar(-(index % 30)).getTime() + index * 8;
    const project = index % 12;
    const cwd = process.platform === "win32" ? `C:\\benchmark\\project-${project}` : `/benchmark/project-${project}`;
    const workspaceId = `wd_project-${project}_abcd`;
    const id = index.toString(16).padStart(8, "0");
    const kimiFile = path.join(kimi, workspaceId, `session_${id}`, "wire.jsonl");
    const codexId = `codex-${id}`;
    const codexFile = path.join(codex, `rollout-${id}.jsonl`);
    const context = { type: "turn_context", payload: { cwd, turn_id: "t1", model: index % 2 ? "gpt-5.2" : "gpt-5.1" } };
    const header = { type: "session_meta", timestamp: new Date(time).toISOString(), payload: { id: codexId, cwd } };
    workspaces[workspaceId] = { root: cwd, name: `project-${project}` };
    fs.mkdirSync(path.dirname(kimiFile), { recursive: true });
    fs.writeFileSync(kimiFile, encode(Array.from({ length: requestsPerLog }, (_, turn) => kimiRequest(time + turn, index, turn))));
    fs.writeFileSync(codexFile, encode([header, context,
      ...Array.from({ length: requestsPerLog }, (_, turn) => codexRequest(codexId, turn, time + turn))]));
    for (const file of [kimiFile, codexFile]) {
      fs.utimesSync(file, logStamp, logStamp);
      logs.push(file);
    }
    if (index < 8) {
      const appendedAt = time + requestsPerLog;
      appends.push([kimiFile, kimiRequest(appendedAt, index, requestsPerLog)],
        [codexFile, codexRequest(codexId, requestsPerLog, appendedAt)]);
    }
  }
  fs.writeFileSync(path.join(root, "kimi", "workspaces.json"), JSON.stringify({ workspaces }));
  return { logs, appends };
}

function legacyEnv(root) {
  const home = path.join(root, "node-home");
  const absent = path.join(home, "not-installed");
  return {
    ...process.env, HOME: home, USERPROFILE: home, APPDATA: absent, XDG_DATA_HOME: absent,
    CODEX_HOME: path.join(root, "codex"), KIMI_CODE_HOME: path.join(root, "kimi"),
    KIMI_MODEL_NAME: "", KIMI_MODEL_ID: "",
    CLAUDE_CONFIG_DIR: absent, PI_CODING_AGENT_DIR: absent, DSH_HOME: absent, ZCODE_HOME: absent,
    CURSOR_HOME: "", GROK_HOME: absent, ANTIGRAVITY_HOME: absent, ANTIGRAVITY_CLI_HOME: absent,
    GEMINI_CLI_HOME: absent, DORAMONITOR_DB: path.join(home, "usage.sqlite3"),
    DORAMONITOR_BUCKETS_DIR: path.join(home, ".doramonitor", "buckets"), DORAMONITOR_DISABLE_STORE: "0",
  };
}

function worker(bin, args, env, label) {
  const child = spawn(bin, args, { env, windowsHide: true, timeout: 180_000, stdio: ["pipe", "pipe", "inherit"] });
  child.stdin.on("error", (error) => { if (error.code !== "EPIPE") console.error(error); });
  const exit = once(child, "exit");
  // A spawn failure also ends the line stream; propagate it via the awaited exit.
  exit.catch(() => {});
  const output = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
  return {
    async send(command) {
      if (child.stdin.writable) child.stdin.write(`${command}\n`);
      const { value, done } = await output.next();
      if (done) throw new Error(`${label} ended during ${command} (${await exit})`);
      return JSON.parse(value);
    },
    async stop(force = false) {
      if (force) child.kill();
      else child.stdin.end();
      const [status] = await exit;
      if (!force) assert.equal(status, 0, `${label} failed`);
    },
  };
}

function verifyTotals(node, rust, expected) {
  for (const result of [node, rust]) assert.equal(result.requests, expected);
  for (const key of ["inputOther", "output", "inputCacheRead", "inputCacheCreation", "totalTokens"]) {
    assert.equal(rust[key], node[key], key);
  }
  assert.ok(Math.abs(rust.costCny - node.costCny) < 1e-7, `costCny: ${rust.costCny} vs ${node.costCny}`);
}

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * p) - 1];
}

function timings({ uncached, repeated, resultCacheHits }) {
  return { uncachedP50Ms: percentile(uncached, 0.5), uncachedP95Ms: percentile(uncached, 0.95),
    repeatedP50Ms: percentile(repeated, 0.5), repeatedP95Ms: percentile(repeated, 0.95), resultCacheHits };
}

async function run(argv) {
  const count = Number(argv[0] ?? 10_000);
  const samples = Number(argv[1] ?? 20);
  const rustBin = path.resolve(argv[2] ?? `target/release/examples/rewrite_benchmark${process.platform === "win32" ? ".exe" : ""}`);
  assert.ok(Number.isInteger(count) && count >= 2 && count % 2 === 0 && count <= 50_000, "files must be an even integer from 2 to 50000");
  assert.ok(Number.isInteger(samples) && samples >= 3 && samples <= 100, "query samples must be an integer from 3 to 100");
  fs.accessSync(rustBin);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "doramonitor-bench-"));
  const active = new Set();
  try {
    const { logs, appends } = makeFixture(root, count);
    const tomorrow = calendar(1);
    tomorrow.setHours(0, 0, 0, 0);
    const range = [day(calendar(-29)), day(calendar(0)), String(tomorrow.getTime()), String(samples)];
    const env = legacyEnv(root);
    const boot = () => {
      const engines = [worker(process.execPath, [__filename, "--node-worker", ...range], env, "Node"),
        worker(rustBin, [root, ...range], env, "Rust")];
      for (const engine of engines) active.add(engine);
      return engines;
    };
    const stop = async (engines) => {
      for (const engine of engines) {
        await engine.stop();
        active.delete(engine);
      }
    };
    const engines = boot();
    const [node, rust] = engines;
    const rows = count * requestsPerLog;
    const measureCold = async (engine) => {
      // Seed the OS file cache equally; empty here means no application DB or cache.
      for (const file of logs) fs.readFileSync(file);
      return engine.send("scan");
    };
    const cold = [await measureCold(node), await measureCold(rust)];
    for (const scan of cold) assert.equal(scan.parsed, count, "an empty ledger must scan every log");
    verifyTotals(await node.send("totals"), await rust.send("totals"), rows);
    const idle = [[], []];
    for (let i = 0; i < idleScans; i++) {
      for (const [index, engine] of engines.entries()) {
        const scan = await engine.send("scan");
        assert.equal(scan.rescanned, 0, "unchanged log set unexpectedly produced a new snapshot");
        idle[index].push(scan.elapsedMs);
      }
    }
    for (const [file, value] of appends) {
      fs.appendFileSync(file, encode([value]));
      const changedStamp = calendar(-1);
      fs.utimesSync(file, changedStamp, changedStamp);
    }
    const append = [await node.send("scan"), await rust.send("scan")];
    for (const scan of append) assert.equal(scan.parsed, appends.length, "only appended logs should be parsed");
    const finalRows = rows + appends.length;
    verifyTotals(await node.send("totals"), await rust.send("totals"), finalRows);
    const query = [timings(await node.send("queries")), timings(await rust.send("queries"))];
    await stop(engines);
    const restarted = boot();
    const warm = [await restarted[0].send("scan"), await restarted[1].send("scan")];
    for (const scan of warm) {
      assert.equal(scan.parsed, 0, "restart should not reparse committed logs");
      assert.equal(scan.cacheHits, count, "restart should reuse every log");
    }
    verifyTotals(await restarted[0].send("totals"), await restarted[1].send("totals"), finalRows);
    await stop(restarted);
    const summary = (i) => ({ cold: cold[i], idleP50Ms: percentile(idle[i], 0.5), idleMaxMs: Math.max(...idle[i]),
      append: append[i], warm: warm[i], query: query[i] });
    emit({ platform: `${process.platform} ${os.release()}`, cpu: os.cpus()[0]?.model, nodeVersion: process.versions.node,
      logs: count, rows, appendedRows: appends.length, querySamples: samples, idleScans, dateRange: range.slice(0, 2),
      node: summary(0), rust: summary(1) });
  } finally {
    await Promise.allSettled([...active].map((engine) => engine.stop(true)));
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  }
}

const [mode, ...args] = process.argv.slice(2);
const job = mode === "--node-worker"
  ? nodeWorker(args[0], args[1], Number(args[2]), Number(args[3]))
  : run(process.argv.slice(2));
job.catch((error) => { console.error(error); process.exitCode = 1; });
