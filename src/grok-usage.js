"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { emptyRecord, expandHome, fileStamp } = require("./tools/base");
const { wslHomes } = require("./tool-roots");
const { wslHomeCoveredByPeer } = require("./wsl-peer");
const { costForUsage } = require("./pricing");
const { loadSettings } = require("./settings");

/**
 * Local Grok Build CLI session usage reader.
 *
 * Grok Build 2.0 CLI (`grok` / `agent-host`) persists per-session and per-turn
 * token totals under:
 *
 *   ~/.grok/agent-host/sessions/<sessionId>/usage.json
 *   ~/.grok/agent-host/sessions/<sessionId>/meta.json
 *
 * Token semantics (verified against real sessions):
 *   - `inputTokens` is OpenAI-style TOTAL input (inclusive of `cachedReadTokens`
 *     and `cacheCreationTokens`): `inputTokens + outputTokens === totalTokens`.
 *   - `outputTokens` already includes `reasoningTokens`.
 *
 * Only metadata (token counts, model id, workspacePaths, timestamps) is ever
 * read — never conversation blobs, prompts, replies, or auth secrets.
 */

const GROK_ENV_VAR = "GROK_HOME";

/** session usage.json path -> { usageStamp, metaStamp, records } */
const fileCache = new Map();

function grokHome(opts = {}) {
  if (opts.grokHome) return path.resolve(expandHome(opts.grokHome));
  const env = (process.env[GROK_ENV_VAR] || "").trim();
  if (env) return path.resolve(expandHome(env));
  return path.join(os.homedir(), ".grok");
}

function sessionsDirForHome(home) {
  return path.join(home, "agent-host", "sessions");
}

/**
 * Candidate Grok home directories.
 * Explicit `opts.grokHomes` / `GROK_HOME` pins those exact roots (used by tests
 * and custom deployments); otherwise scans the local `~/.grok` root plus any
 * uncovered WSL distribution `~/.grok` on Windows.
 */
function discoverGrokHomes(opts = {}) {
  if (Array.isArray(opts.grokHomes)) {
    return opts.grokHomes.filter(Boolean).map((h) => path.resolve(expandHome(h)));
  }
  const env = (process.env[GROK_ENV_VAR] || "").trim();
  if (env) return [path.resolve(expandHome(env))];

  const seen = new Set();
  const out = [];
  const add = (dir) => {
    const abs = path.resolve(dir);
    if (!seen.has(abs)) {
      seen.add(abs);
      out.push(abs);
    }
  };

  add(grokHome(opts));

  if (process.platform === "win32" && !opts.localOnly) {
    for (const wh of wslHomes()) {
      if (
        wslHomeCoveredByPeer(wh, {
          toolId: "cursor",
          envIncludeVar: "GROK_INCLUDE_WSL",
        })
      ) {
        continue;
      }
      const candidate = path.join(wh, ".grok");
      if (fs.existsSync(sessionsDirForHome(candidate))) add(candidate);
    }
  }
  return out;
}

function listUsageJsonFiles(grokHomes) {
  const out = [];
  for (const home of grokHomes || []) {
    const sessDir = sessionsDirForHome(home);
    let entries;
    try {
      entries = fs.readdirSync(sessDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const usagePath = path.join(sessDir, ent.name, "usage.json");
      if (fs.existsSync(usagePath)) {
        out.push({
          sessionDirId: ent.name,
          usagePath,
          metaPath: path.join(sessDir, ent.name, "meta.json"),
        });
      }
    }
  }
  return out;
}

function hasGrokUsage(opts = {}) {
  const homes = discoverGrokHomes(opts);
  return homes.some((h) => fs.existsSync(sessionsDirForHome(h)));
}

function parseEpochMs(value) {
  if (value == null) return 0;
  if (typeof value === "number") return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function splitOpenAiStyleUsage(raw) {
  const totalIn = Math.max(0, Math.floor(Number(raw && raw.inputTokens) || 0));
  const rawCr = Math.max(0, Math.floor(Number(raw && raw.cachedReadTokens) || 0));
  const rawCc = Math.max(0, Math.floor(Number(raw && raw.cacheCreationTokens) || 0));
  const output = Math.max(0, Math.floor(Number(raw && raw.outputTokens) || 0));
  const inputCacheRead = Math.min(rawCr, totalIn);
  const inputCacheCreation = Math.min(rawCc, Math.max(0, totalIn - inputCacheRead));
  const inputOther = Math.max(0, totalIn - inputCacheRead - inputCacheCreation);
  return { inputOther, output, inputCacheRead, inputCacheCreation };
}

function buildRecord({
  model,
  usage,
  time,
  requests,
  sessionId,
  project,
  nativeId,
  settings,
}) {
  const split = splitOpenAiStyleUsage(usage);
  const total =
    split.inputOther + split.output + split.inputCacheRead + split.inputCacheCreation;
  if (total <= 0) return null;

  const modelName = String(model || "unknown");
  const cost = costForUsage(modelName, { ...split, time }, { settings });
  const rec = emptyRecord("cursor");
  rec.time = time;
  rec.model = modelName;
  rec.modelDisplay = modelName;
  rec.modelResolved = modelName;
  rec.inputOther = split.inputOther;
  rec.output = split.output;
  rec.inputCacheRead = split.inputCacheRead;
  rec.inputCacheCreation = split.inputCacheCreation;
  rec.costCny = cost.total;
  rec.costEstimated = Boolean(cost.estimated);
  rec.priceId = cost.priceId;
  rec.requests = Math.max(1, Math.floor(Number(requests) || 1));
  rec.session = sessionId || null;
  rec.project = project || null;
  rec.sessionHint = { session: sessionId || null, project: project || null };
  if (nativeId) rec.nativeId = nativeId;
  return rec;
}

function parseUsageJsonFile({ sessionDirId, usagePath, metaPath }, settings) {
  let rawUsage;
  try {
    rawUsage = JSON.parse(fs.readFileSync(usagePath, "utf8"));
  } catch (err) {
    return { records: [], error: { file: usagePath, message: String(err.message || err) } };
  }
  if (!rawUsage || typeof rawUsage !== "object") return { records: [], error: null };

  let meta = null;
  try {
    if (fs.existsSync(metaPath)) {
      meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    }
  } catch {
    meta = null;
  }

  const sessionId = String(rawUsage.sessionId || (meta && meta.sessionId) || sessionDirId || "");
  const project =
    Array.isArray(meta && meta.workspacePaths) && meta.workspacePaths.length
      ? String(meta.workspacePaths[0] || "") || null
      : null;
  const fallbackTime =
    parseEpochMs(rawUsage.updatedAt) ||
    parseEpochMs(meta && meta.updatedAtMs) ||
    parseEpochMs(meta && meta.createdAtMs);

  const records = [];
  const turns = Array.isArray(rawUsage.turns) ? rawUsage.turns : [];
  for (let idx = 0; idx < turns.length; idx += 1) {
    const turn = turns[idx];
    if (!turn || typeof turn !== "object") continue;
    const time = parseEpochMs(turn.endedAt) || fallbackTime;
    const turnKey = String(turn.turnId || turn.turnNumber || idx + 1);
    const modelMap =
      turn.modelUsage && typeof turn.modelUsage === "object" && !Array.isArray(turn.modelUsage)
        ? Object.entries(turn.modelUsage)
        : null;

    if (modelMap && modelMap.length > 0) {
      for (const [modelId, mUsage] of modelMap) {
        const rec = buildRecord({
          model: modelId,
          usage: mUsage,
          time,
          requests: (mUsage && mUsage.modelCalls) || turn.modelCalls || turn.turnCount || 1,
          sessionId,
          project,
          nativeId: `grok:${sessionId}:${turnKey}:${modelId}`,
          settings,
        });
        if (rec) records.push(rec);
      }
    } else {
      const modelId =
        turn.primaryModelId || (rawUsage.session && rawUsage.session.primaryModelId) || "unknown";
      const rec = buildRecord({
        model: modelId,
        usage: turn,
        time,
        requests: turn.modelCalls || turn.turnCount || 1,
        sessionId,
        project,
        nativeId: `grok:${sessionId}:${turnKey}:${modelId}`,
        settings,
      });
      if (rec) records.push(rec);
    }
  }

  // Fallback when turns[] omitted/empty but session summary carries tokens.
  if (!records.length && rawUsage.session && typeof rawUsage.session === "object") {
    const s = rawUsage.session;
    const modelMap =
      s.modelUsage && typeof s.modelUsage === "object" && !Array.isArray(s.modelUsage)
        ? Object.entries(s.modelUsage)
        : null;
    if (modelMap && modelMap.length > 0) {
      for (const [modelId, mUsage] of modelMap) {
        const rec = buildRecord({
          model: modelId,
          usage: mUsage,
          time: fallbackTime,
          requests: (mUsage && mUsage.modelCalls) || s.modelCalls || s.turnCount || 1,
          sessionId,
          project,
          nativeId: `grok:${sessionId}:session:${modelId}`,
          settings,
        });
        if (rec) records.push(rec);
      }
    } else {
      const rec = buildRecord({
        model: s.primaryModelId || "unknown",
        usage: s,
        time: fallbackTime,
        requests: s.modelCalls || s.turnCount || 1,
        sessionId,
        project,
        nativeId: `grok:${sessionId}:session`,
        settings,
      });
      if (rec) records.push(rec);
    }
  }

  return { records, error: null };
}

function stampsEqual(a, b) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.mtimeMs === b.mtimeMs && a.size === b.size;
}

/**
 * Collect exact local Grok Build CLI session records.
 * Uses per-file stat stamps so re-scanning unchanged sessions stays cheap.
 */
function readGrokSessionsUsage(opts = {}) {
  const homes = discoverGrokHomes(opts);
  const files = listUsageJsonFiles(homes);
  let settings = opts.settings;
  if (settings === undefined) {
    try {
      settings = loadSettings();
    } catch {
      settings = null;
    }
  }
  const settingsSig = JSON.stringify({
    fxRate: settings && settings.fxRate,
    customPrices: settings && settings.customPrices,
  });

  const records = [];
  const errors = [];
  let filesReread = 0;

  for (const item of files) {
    const uStamp = fileStamp(item.usagePath);
    if (!uStamp) continue;
    const mStamp = fileStamp(item.metaPath);
    const cached = !opts.force ? fileCache.get(item.usagePath) : null;
    if (
      cached &&
      cached.settingsSig === settingsSig &&
      stampsEqual(cached.usageStamp, uStamp) &&
      stampsEqual(cached.metaStamp, mStamp)
    ) {
      records.push(...cached.records);
      continue;
    }
    const parsed = parseUsageJsonFile(item, settings);
    filesReread += 1;
    if (parsed.error) {
      errors.push(parsed.error);
      continue;
    }
    fileCache.set(item.usagePath, {
      settingsSig,
      usageStamp: uStamp,
      metaStamp: mStamp,
      records: parsed.records,
    });
    records.push(...parsed.records);
  }

  return {
    records,
    errors,
    homes,
    filesScanned: files.length,
    filesReread,
  };
}

function invalidateGrokCache() {
  fileCache.clear();
}

module.exports = {
  grokHome,
  sessionsDirForHome,
  discoverGrokHomes,
  hasGrokUsage,
  readGrokSessionsUsage,
  parseUsageJsonFile,
  splitOpenAiStyleUsage,
  invalidateGrokCache,
};
