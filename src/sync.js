"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const crypto = require("crypto");
const { randomUUID } = require("crypto");
const { normalizeQuotaRecord } = require("./quota-schema");
const { normalizeWorkspace } = require("./workspaces");
const { resolveModelName: resolveAntigravityModelName } = require("./tools/antigravity");
const { matchesToolFilter, isToolHidden } = require("./tool-visibility");
const { parseListParam } = require("./list-filter");

/**
 * Cross-device usage sync.
 *
 * Each device maintains ONE summary file and uploads it to a shared backend
 * (SSH/SCP, WebDAV or a local shared directory). Daily buckets power the dashboard; minute Token bins
 * and quota milestones power capacity estimation:
 *
 *   {version, device, generatedAt, updatedRange, codexQuota, quotaUsage,
 *    quotaSamples, tools: [{id,available,home}], quotas: [{tool,accountKey,label,snapshot}],
 *    usageWaterMark, days: {
 *     "YYYY-MM-DD": { "<tool>": { "<model>": {i,o,cr,cc,cs?,cl?,req,credits} } }
 *   }}
 *
 * Daily granularity lets the dashboard aggregate any range (today / 7d /
 * 30d / all) from peers, not just the billing month. Peers' files are
 * cached under ~/.doramonitor/remote-cache/ so the dashboard keeps
 * working offline; a failed sync degrades to cached data with a status note.
 * `tools[]` / `quotas[]` are optional (old summaries omit them).
 */

const SUMMARY_VERSION = 7; // v7: requests[].w workspace hash slot; v6: requests[] + requestsDays; v5: day-cell timing

/** Timing guard for summary folds: finite non-negative ms or null.
 *  null/undefined must stay null — Number(null) is 0, which would leak
 *  fake zero timings into cells from tools that don't report timing. */
function timingMs(value) {
  if (value == null) return null;
  const x = Number(value);
  return Number.isFinite(x) && x >= 0 ? Math.round(x) : null;
}
const REMOTE_DIR = "ai-usage-monitor"; // keep: remote sync dir shared with other devices
const CACHE_DIR = path.join(".doramonitor", "remote-cache");

// ---------------------------------------------------------------------------
// Summary build / merge
// ---------------------------------------------------------------------------

function dayKey(ms) {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function buildQuotaUsage(records) {
  const bins = new Map();
  for (const r of records || []) {
    if (!r || !r.time || r.kind === "event") continue;
    const start = Math.floor(r.time / 60_000) * 60_000;
    const tool = r.tool || "unknown";
    const model = r.model || "unknown";
    const modelResolved = r.modelResolved || model;
    const modelProvider = r.modelProvider || null;
    const key = [start, tool, model, modelResolved, modelProvider].join("\0");
    if (!bins.has(key)) {
      bins.set(key, { start: new Date(start).toISOString(), tool, model, modelResolved, modelProvider, i: 0, o: 0, cr: 0, cc: 0, c: 0, req: 0 });
    }
    const bucket = bins.get(key);
    bucket.i += r.inputOther || 0;
    bucket.o += r.output || 0;
    bucket.cr += r.inputCacheRead || 0;
    bucket.cc += r.inputCacheCreation || 0;
    if (r.inputCacheCreationShort != null || r.inputCacheCreationLong != null) {
      bucket.cs = (bucket.cs || 0) + (r.inputCacheCreationShort || 0);
      bucket.cl = (bucket.cl || 0) + (r.inputCacheCreationLong || 0);
    }
    bucket.c += Number(r.costCny) || 0;
    bucket.req += 1;
  }
  return [...bins.values()];
}

function quotaSamplesForSync(samples, now = Date.now()) {
  const cutoff = now - 35 * 86_400_000;
  const previous = new Map();
  return (samples || []).map((sample) => normalizeQuotaRecord(sample, { includeLegacy: true })).filter((sample) => {
    const time = Date.parse(sample.sampledAt || "");
    if (!Number.isFinite(time) || time < cutoff) return false;
    if (sample.source === "manual-calibration") return true;
    const key = [sample.provider, sample.accountKey, sample.window].join("\0");
    const before = previous.get(key);
    previous.set(key, sample);
    return !before || before.usedPercent !== sample.usedPercent || before.resetsAt !== sample.resetsAt;
  });
}

// ---------------------------------------------------------------------------
// Workspace dimension (FP-06): workspace keys are hashed with a shared salt
// before leaving the device — real paths/names never enter the sync channel.
// Reserved keys (__unknown__/__legacy__) travel as literal slots so the
// receiving side can label them. The salt rides inside every summary; a
// device that sees a peer salt adopts it, so all devices converge on one
// salt within a sync cycle.
// ---------------------------------------------------------------------------

const WS_SALT_FILE = path.join(os.homedir(), ".doramonitor", "ws-salt");

function readWsSalt() {
  try {
    const salt = fs.readFileSync(WS_SALT_FILE, "utf8").trim();
    return /^[0-9a-f]{32}$/.test(salt) ? salt : null;
  } catch {
    return null;
  }
}

function writeWsSalt(salt) {
  try {
    fs.mkdirSync(path.dirname(WS_SALT_FILE), { recursive: true });
    const tmp = `${WS_SALT_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, salt, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, WS_SALT_FILE);
  } catch {
    /* best effort — next sync retries */
  }
}

function wsHash(workspaceKey, salt) {
  // Reserved slots travel as clean literals so the receiving side can label them.
  if (workspaceKey === "__unknown__") return "unknown";
  if (workspaceKey === "__legacy__") return "legacy";
  if (workspaceKey.startsWith("__")) return workspaceKey.slice(2);
  return crypto.createHmac("sha256", salt).update(workspaceKey).digest("hex").slice(0, 16);
}

/** Daily per-workspace token totals, workspace keys hashed with the salt.
 *  When a crypt key is available (sync.workspaceSecret configured), the real
 *  workspace key + display name travel encrypted (wsKeys/wsEncNames) and the
 *  cleartext wsNames map is restricted to reserved (__*) slots.
 *  In workspaceMode="hashed", only irreversible slot hashes are emitted. */
function buildWsDaily(records, salt, cryptKey = null, { hashedOnly = false } = {}) {
  if (!salt) return null;
  const { encryptText } = require("./ws-crypt");
  const homes = new Map();
  try {
    for (const t of require("./tools").listTools()) homes.set(t.id, t.home);
  } catch {
    /* homeless tools normalize without wd_* mapping */
  }
  const wsDaily = {};
  const wsNames = {};
  const wsKeys = {};
  const wsEncNames = {};
  for (const r of records || []) {
    if (!r || !r.time || r.kind === "event") continue;
    const ws = normalizeWorkspace(r.tool, r, homes.get(r.tool) || null);
    const slot = wsHash(ws.workspaceKey, salt);
    if (!hashedOnly && ws.workspaceKey && !ws.workspaceKey.startsWith("__")) {
      if (cryptKey) {
        const encKey = encryptText(cryptKey, ws.workspaceKey);
        const encName = encryptText(cryptKey, ws.workspaceName || ws.workspaceKey);
        if (encKey) wsKeys[slot] = encKey;
        if (encName) wsEncNames[slot] = encName;
      } else {
        wsNames[slot] = ws.workspaceName || ws.workspaceKey;
      }
    }
    const day = dayKey(r.time);
    if (!wsDaily[day]) wsDaily[day] = {};
    if (!wsDaily[day][r.tool]) wsDaily[day][r.tool] = {};
    const cell = wsDaily[day][r.tool][slot] || (wsDaily[day][r.tool][slot] = { i: 0, o: 0, cr: 0, cc: 0, c: 0, req: 0, credits: 0 });
    cell.i += r.inputOther || 0;
    cell.o += r.output || 0;
    cell.cr += r.inputCacheRead || 0;
    cell.cc += r.inputCacheCreation || 0;
    cell.c += r.credits > 0 ? 0 : (r.costCny || 0);
    cell.req += Number.isFinite(Number(r.requests)) && Number(r.requests) >= 0 ? Number(r.requests) : 1;
    cell.credits += r.credits || 0;
  }
  return { wsDaily, wsNames, wsKeys, wsEncNames };
}

/** Build the device summary from local usage records, honoring sync.privacy filters. */
function buildSummary(deviceName, records, codexQuota = null, quotaSamples = [], deviceId = null, wsSalt = null, wsCryptKey = null, options = {}) {
  const priv = options?.privacy || {};
  const shareUsage = priv.shareUsage !== false;
  const shareRequestDetails = shareUsage && priv.shareRequestDetails !== false;
  const workspaceMode = ["auto", "hashed", "none"].includes(priv.workspaceMode) ? priv.workspaceMode : "auto";
  const shareToolPaths = priv.shareToolPaths !== false && workspaceMode === "auto";
  const shareQuotas = priv.shareQuotas !== false;

  const days = {};
  const requests = [];
  const requestDaySet = new Set();
  // v6/v7: request-level window — the last REQUEST_WINDOW_DAYS days INCLUDING
  // today (today's rows are a snapshot; the next sync inserts the newly
  // appeared ones downstream). Older days stay day-aggregate only, which
  // keeps the summary bounded (~1MB instead of unbounded history).
  const windowStartDay = dayKey(Date.now() - (REQUEST_WINDOW_DAYS - 1) * 24 * 60 * 60 * 1000);
  const homes = new Map();
  if (wsSalt && workspaceMode !== "none") {
    try {
      for (const t of require("./tools").listTools()) homes.set(t.id, t.home);
    } catch {
      /* optional */
    }
  }
  let earliest = null;
  let latest = null;
  if (shareUsage) {
    for (const r of records) {
      if (!r || !r.time) continue;
      if (r.kind === "event") continue;
      const key = dayKey(r.time);
      if (earliest === null || key < earliest) earliest = key;
      if (latest === null || key > latest) latest = key;
      const tool = r.tool || "unknown";
      const model = r.model || "unknown";
      if (!days[key]) days[key] = {};
      if (!days[key][tool]) days[key][tool] = {};
      const bucket = days[key][tool][model] || (days[key][tool][model] = { i: 0, o: 0, cr: 0, cc: 0, req: 0, credits: 0 });
      bucket.i += r.inputOther || 0;
      bucket.o += r.output || 0;
      bucket.cr += r.inputCacheRead || 0;
      bucket.cc += r.inputCacheCreation || 0;
      if (r.inputCacheCreationShort != null || r.inputCacheCreationLong != null) {
        bucket.cs = (bucket.cs || 0) + (r.inputCacheCreationShort || 0);
        bucket.cl = (bucket.cl || 0) + (r.inputCacheCreationLong || 0);
      }
      bucket.req += 1;
      bucket.credits += r.credits || 0;
      // v5: optional request-timing sums. Peer cells may already carry SUMS
      // (synthetic records below); local records carry per-request values —
      // both fold additively. `dur` keeps the effective generation duration
      // (tool-reported, else latency − TTFT) so consumers can divide output
      // by it for a true weighted tok/s.
      const lat = timingMs(r.latencyMs);
      const ft = timingMs(r.firstTokenMs);
      const dur = timingMs(r.durationMs) ?? (lat != null && ft != null ? Math.max(0, lat - ft) : null);
      if (lat != null) bucket.lat = (bucket.lat || 0) + lat;
      if (ft != null) bucket.ft = (bucket.ft || 0) + ft;
      if (dur != null) bucket.dur = (bucket.dur || 0) + dur;
      // v6: request-level rows for the recent window. Every row gets a stable
      // identity — the tool's native id when the adapter captured one, else a
      // content hash — so downstream writers can dedup at request level.
      if (shareRequestDetails && key >= windowStartDay) {
        requestDaySet.add(key);
        let wSlot;
        if (wsSalt && workspaceMode !== "none") {
          const ws = normalizeWorkspace(tool, r, homes.get(tool) || null);
          wSlot = wsHash(ws.workspaceKey, wsSalt);
        }
        requests.push({
          i: requestIdOf(r),
          t: r.time,
          l: tool,
          m: model,
          iv: r.inputOther || 0,
          o: r.output || 0,
          cr: r.inputCacheRead || 0,
          cc: r.inputCacheCreation || 0,
          ...(wSlot ? { w: wSlot } : {}),
          ...(r.inputCacheCreationShort != null || r.inputCacheCreationLong != null
            ? { cs: r.inputCacheCreationShort ?? undefined, cl: r.inputCacheCreationLong ?? undefined }
            : {}),
          ...(lat != null || ft != null || dur != null ? { la: lat ?? undefined, ft: ft ?? undefined, du: dur ?? undefined } : {}),
          ...(r.credits ? { e: r.credits } : {}),
          ...(r.session ? { s: r.session } : {}),
        });
      }
    }
  }
  const summary = {
    version: SUMMARY_VERSION,
    device: deviceName,
    generatedAt: new Date().toISOString(),
    usageWaterMark: new Date().toISOString(),
    updatedRange: earliest ? { start: earliest, end: latest } : null,
    days,
    quotaUsage: shareUsage ? buildQuotaUsage(records) : {},
    quotaSamples: shareQuotas && Array.isArray(quotaSamples) ? quotaSamples : [],
  };
  if (requests.length) {
    summary.requests = requests;
    summary.requestsDays = [...requestDaySet].sort();
  }
  const wsDaily =
    shareUsage && workspaceMode !== "none"
      ? buildWsDaily(records, wsSalt, wsCryptKey, { hashedOnly: workspaceMode === "hashed" })
      : null;
  if (wsDaily) {
    summary.wsDaily = wsDaily.wsDaily;
    if (Object.keys(wsDaily.wsNames).length) summary.wsNames = wsDaily.wsNames;
    if (Object.keys(wsDaily.wsKeys).length) summary.wsKeys = wsDaily.wsKeys;
    if (Object.keys(wsDaily.wsEncNames).length) summary.wsEncNames = wsDaily.wsEncNames;
    summary.wsSalt = wsSalt;
  }
  if (shareQuotas && codexQuota && codexQuota.available) summary.codexQuota = codexQuota;
  if (deviceId) summary.deviceId = deviceId;
  const toolsMeta = toolsMetaForSync(records, { includePaths: shareToolPaths });
  if (toolsMeta.length) summary.tools = toolsMeta;
  return summary;
}

/** Local tool install rows for peer UIs (id / available / home). */
function toolsMetaForSync(records = [], { includePaths = true } = {}) {
  let listed = [];
  try {
    listed = require("./tools").listTools();
  } catch {
    listed = [];
  }
  const byId = new Map(
    listed.map((t) => [
      t.id,
      {
        id: t.id,
        available: !!t.available,
        home: includePaths && typeof t.home === "string" ? t.home.slice(0, 500) : null,
      },
    ])
  );
  // Old peers without tools[]: callers may also pass records so used tools
  // still surface as available (without a path).
  for (const r of records || []) {
    if (!r || !r.tool || r.kind === "event") continue;
    if (!byId.has(r.tool)) {
      byId.set(r.tool, { id: r.tool, available: true, home: null });
    }
  }
  return [...byId.values()];
}

/** Infer tools[] from an older peer summary that lacks the field. */
function inferToolsFromSummary(summary) {
  if (Array.isArray(summary?.tools) && summary.tools.length) {
    return summary.tools
      .filter((t) => t && typeof t.id === "string")
      .map((t) => ({
        id: String(t.id).slice(0, 64),
        available: t.available !== false,
        home: typeof t.home === "string" ? t.home.slice(0, 500) : null,
      }));
  }
  const seen = new Map();
  const days = summary?.days && typeof summary.days === "object" ? summary.days : {};
  for (const day of Object.values(days)) {
    if (!day || typeof day !== "object") continue;
    for (const [tool, models] of Object.entries(day)) {
      if (!tool || seen.has(tool)) continue;
      let req = 0;
      if (models && typeof models === "object") {
        for (const cell of Object.values(models)) req += Number(cell?.req) || 0;
      }
      if (req > 0) seen.set(tool, { id: tool, available: true, home: null });
    }
  }
  return [...seen.values()];
}

function compactQuotaSnapshot(quota) {
  if (!quota || typeof quota !== "object") return null;
  return {
    available: !!quota.available,
    reason: quota.reason || null,
    fetchedAt: quota.fetchedAt || new Date().toISOString(),
    accountKey: quota.accountKey || null,
    windows: Array.isArray(quota.windows) ? quota.windows.slice(0, 12) : [],
  };
}

function pushQuotaEntry(out, tool, accountKey, label, quota) {
  const snapshot = compactQuotaSnapshot(quota);
  if (!snapshot || !snapshot.available) return;
  out.push({
    tool: String(tool).slice(0, 64),
    accountKey: String(accountKey || snapshot.accountKey || `${tool}:default`).slice(0, 120),
    label: String(label || accountKey || tool).slice(0, 80),
    snapshot,
  });
}

/** Attach syncable quota snapshots (codex + cached kimi / antigravity). */
async function collectQuotaSnapshots(codexQuota = null) {
  const out = [];
  if (codexQuota) {
    pushQuotaEntry(out, "codex", codexQuota.accountKey || "openai:default", "Codex", codexQuota);
  }
  try {
    const { listToolQuotaAccounts } = require("./quota-accounts");
    const { fetchQuota } = require("./quota");
    const { loadSettings } = require("./settings");
    const settings = loadSettings();
    for (const account of listToolQuotaAccounts({ tool: "kimi-code" }) || []) {
      try {
        const apiKey = account.apiKey || settings.kimiApiKey || null;
        const quota = await fetchQuota(account.home, {
          force: false,
          accountKey: account.accountKey,
          apiKey,
        });
        pushQuotaEntry(out, "kimi-code", account.accountKey, account.label || account.accountKey, quota);
      } catch {
        /* skip one account */
      }
    }
  } catch {
    /* optional */
  }
  try {
    const { getAntigravityQuota } = require("./antigravity-quota");
    const quota = await getAntigravityQuota({ force: false });
    pushQuotaEntry(out, "antigravity", quota.accountKey || "antigravity:default", "Antigravity", quota);
  } catch {
    /* optional */
  }
  return out;
}

/** Prefer summary.quotas[]; fall back to legacy codexQuota-only. */
function quotasFromSummary(summary) {
  if (Array.isArray(summary?.quotas) && summary.quotas.length) {
    return summary.quotas
      .filter((q) => q && q.tool && q.snapshot)
      .map((q) => ({
        tool: String(q.tool).slice(0, 64),
        accountKey: String(q.accountKey || `${q.tool}:default`).slice(0, 120),
        label: String(q.label || q.accountKey || q.tool).slice(0, 80),
        snapshot: compactQuotaSnapshot(q.snapshot) || q.snapshot,
        device: summary.device || null,
      }));
  }
  if (summary?.codexQuota?.available) {
    return [
      {
        tool: "codex",
        accountKey: summary.codexQuota.accountKey || "openai:default",
        label: "Codex",
        snapshot: compactQuotaSnapshot(summary.codexQuota),
        device: summary.device || null,
      },
    ];
  }
  return [];
}

/** Days covered by the request-level window (inclusive range). */
const REQUEST_WINDOW_DAYS = 7;

/**
 * Stable per-request identity. Prefer the adapter-captured native id
 * (message id / response id / rowid — strong); fall back to a content hash
 * of the immutable request fields (weak: two byte-identical requests in the
 * same second of one session collapse into one row).
 */
function requestIdOf(r) {
  if (r.nativeId && String(r.nativeId).trim()) {
    return `n:${String(r.nativeId).trim().slice(0, 180)}`;
  }
  const h = crypto
    .createHash("sha1")
    .update(
      [
        r.tool || "",
        r.time || 0,
        r.model || "",
        r.inputOther || 0,
        r.output || 0,
        r.inputCacheRead || 0,
        r.inputCacheCreation || 0,
        r.credits || 0,
        r.session || "",
      ].join("\u0000")
    )
    .digest("hex");
  return `h:${h}`;
}

function normalizePeerSummary(summary) {
  if (!summary || !Array.isArray(summary.quotaSamples)) return summary;
  const quotaSamples = [];
  for (const sample of summary.quotaSamples) {
    try {
      quotaSamples.push(normalizeQuotaRecord(sample, { includeLegacy: true, strict: true }));
    } catch {
      // A conflicting sample is isolated without rejecting the whole peer summary.
    }
  }
  return { ...summary, quotaSamples };
}

function quotaUsageRecords(summary) {
  const device = String(summary && summary.device || "peer");
  return (Array.isArray(summary && summary.quotaUsage) ? summary.quotaUsage : []).map((b) => ({
    tool: b.tool,
    time: Date.parse(b.start) || 0,
    model: b.model,
    modelResolved: b.modelResolved || b.model,
    modelProvider: b.modelProvider || null,
    inputOther: b.i || 0,
    output: b.o || 0,
    inputCacheRead: b.cr || 0,
    inputCacheCreation: b.cc || 0,
    inputCacheCreationShort: b.cs ?? null,
    inputCacheCreationLong: b.cl ?? null,
    costCny: Number(b.c) || 0,
    device,
    peer: true,
  }));
}

/**
 * Merge peer summaries into synthetic records (device-attributed). Days
 * covered by the v6 request window yield ONE record per original request
 * (request precision — recent requests, timing, session); older days stay
 * day-aggregates. Costs are computed here with the local pricing settings
 * so peer tokens carry real cost figures like local records do.
 */
function summaryToRecords(summary, settingsOverride = null) {
  const records = [];
  let settings = settingsOverride;
  if (!settings) {
    try {
      settings = require("./settings").loadSettings();
    } catch {
      settings = null;
    }
  }
  const { costForUsage } = require("./pricing");
  const { deriveKey, decryptText } = require("./ws-crypt");
  const device = String(summary.device || "peer");
  const cryptKey = deriveKey(settings?.sync?.workspaceSecret);
  const decWs = (slot) => {
    if (!cryptKey || !slot) return { key: null, name: null };
    return {
      key: decryptText(cryptKey, (summary.wsKeys || {})[slot]),
      name: decryptText(cryptKey, (summary.wsEncNames || {})[slot]),
    };
  };
  const days = summary.days || {};
  const requests = Array.isArray(summary.requests) ? summary.requests : [];
  const requestDays = new Set(
    Array.isArray(summary.requestsDays) ? summary.requestsDays : []
  );
  for (const rq of requests) {
    if (rq && typeof rq === "object" && rq.t) requestDays.add(dayKey(rq.t));
  }

  // --- request-level records for covered days ---
  for (const rq of requests) {
    if (!rq || typeof rq !== "object" || !rq.t) continue;
    const tool = String(rq.l || "unknown");
    const rawModel = String(rq.m || "unknown");
    const agyName = tool === "antigravity" ? resolveAntigravityModelName(null, rawModel) : null;
    const model = agyName ? agyName.model : rawModel;
    const modelResolved = agyName && agyName.priceKey ? agyName.priceKey : model;
    const inputOther = Number(rq.iv) || 0;
    const output = Number(rq.o) || 0;
    const cost = costForUsage(modelResolved, {
      inputOther,
      output,
      inputCacheRead: Number(rq.cr) || 0,
      inputCacheCreation: Number(rq.cc) || 0,
      inputCacheCreationShort: rq.cs ?? null,
      inputCacheCreationLong: rq.cl ?? null,
    }, { settings });
    const credits = Number(rq.e) || 0;
    const slot = rq.w != null && String(rq.w).trim() ? String(rq.w).trim().slice(0, 32) : null;
    const wsNames = summary.wsNames || {};
    const dec = decWs(slot);
    records.push({
      tool,
      time: Number(rq.t) || 0,
      model,
      modelDisplay: model,
      modelResolved,
      inputOther,
      output,
      inputCacheRead: Number(rq.cr) || 0,
      inputCacheCreation: Number(rq.cc) || 0,
      inputCacheCreationShort: rq.cs ?? null,
      inputCacheCreationLong: rq.cl ?? null,
      requests: 1,
      latencyMs: timingMs(rq.la),
      firstTokenMs: timingMs(rq.ft),
      durationMs: timingMs(rq.du),
      costCny: credits > 0 ? 0 : cost.total,
      costEstimated: cost.estimated,
      priceId: cost.priceId,
      credits,
      nativeId: rq.i ? String(rq.i).slice(0, 200) : null,
      project: null,
      workspaceKey: slot ? `peer:${slot}` : null,
      workspaceName: slot ? dec.name || wsNames[slot] || null : null,
      workspaceResolvedKey: dec.key,
      session: rq.s ? String(rq.s).slice(0, 300) : null,
      sessionHint: null,
      device,
      peer: true,
      peerRequest: true,
    });
  }

  // --- day-aggregate records for days outside the request window ---
  for (const day of Object.keys(days)) {
    if (requestDays.has(day)) continue;
    // Noon of that day (local) — day granularity is the sync resolution.
    const [y, m, d] = day.split("-").map(Number);
    const time = new Date(y, m - 1, d, 12, 0, 0).getTime();
    const dayEntry = days[day] || {};
    for (const tool of Object.keys(dayEntry)) {
      const models = dayEntry[tool] || {};
      for (const rawModel of Object.keys(models)) {
        const b = models[rawModel] || {};
        const agyName = tool === "antigravity" ? resolveAntigravityModelName(null, rawModel) : null;
        const model = agyName ? agyName.model : rawModel;
        const modelResolved = agyName && agyName.priceKey ? agyName.priceKey : model;
        const cost = costForUsage(modelResolved, {
          inputOther: b.i || 0,
          output: b.o || 0,
          inputCacheRead: b.cr || 0,
          inputCacheCreation: b.cc || 0,
          inputCacheCreationShort: b.cs ?? null,
          inputCacheCreationLong: b.cl ?? null,
        }, { settings });
        records.push({
          tool,
          time,
          model,
          modelDisplay: model,
          modelResolved,
          inputOther: b.i || 0,
          output: b.o || 0,
          inputCacheRead: b.cr || 0,
          inputCacheCreation: b.cc || 0,
          inputCacheCreationShort: b.cs ?? null,
          inputCacheCreationLong: b.cl ?? null,
          // A peer summary collapses a day/model into one synthetic record;
          // retain its source request count so aggregate statistics do not
          // misleadingly display it as a single request.
          requests: Number.isFinite(Number(b.req)) && Number(b.req) >= 0 ? Number(b.req) : 1,
          // v5 summaries carry timing SUMS per cell (unlike local records'
          // per-request values) — folds stay additive either way. v4 peers
          // simply leave these null.
          latencyMs: timingMs(b.lat),
          firstTokenMs: timingMs(b.ft),
          durationMs: timingMs(b.dur),
          costCny: b.credits > 0 ? 0 : cost.total,
          costEstimated: cost.estimated,
          priceId: cost.priceId,
          credits: b.credits || 0,
          project: null,
          session: null,
          sessionHint: null,
          device,
          peer: true,
        });
      }
    }
  }
  return records;
}

// ---------------------------------------------------------------------------
// Backends
// ---------------------------------------------------------------------------

function whichOptional(bin) {
  try {
    if (process.platform === "win32") {
      // `where` replaces `which` on Windows; fall back to the bundled
      // System32\OpenSSH client location.
      try {
        const out = execFileSync("where", [bin], { encoding: "utf8", timeout: 5000 });
        const first = out.trim().split(/\r?\n/)[0].trim();
        if (first) return first;
      } catch {
        // fall through to static location
      }
      const bundled = `C:\\Windows\\System32\\OpenSSH\\${bin}.exe`;
      return fs.existsSync(bundled) ? bundled : null;
    }
    const out = execFileSync("which", [bin], { encoding: "utf8", timeout: 5000 });
    const p = out.trim().split("\n")[0];
    return p || null;
  } catch {
    return null;
  }
}

function sshBaseArgs(sshCfg) {
  const args = [];
  const port = Number(sshCfg.port) || 22;
  if (port !== 22) args.push("-p", String(port));
  const identity = sshCfg.identityFile;
  if (identity) args.push("-i", String(identity).replace(/^~/, os.homedir()));
  args.push(
    "-o", "BatchMode=yes",
    "-o", "ConnectTimeout=10",
    "-o", "StrictHostKeyChecking=accept-new"
  );
  return args;
}

function sshRemote(sshCfg) {
  const host = String(sshCfg.host || "");
  const user = sshCfg.user ? `${sshCfg.user}@` : "";
  return `${user}${host}`;
}

/**
 * Resolve the remote base dir for scp/ssh paths.
 *
 * A leading "~" MUST be expanded against the REMOTE host's home, never the
 * local one — on Windows os.homedir() returns C:\Users\<user>, and shipping
 * that into a Linux scp target fails with "No such file or directory".
 * We query $HOME over the (already key-authenticated) ssh connection.
 */
function resolveRemoteBase(sshCfg, host) {
  const rp = String(sshCfg.remotePath || `~/${REMOTE_DIR}`);
  if (!rp.startsWith("~")) return rp;
  const ssh = whichOptional("ssh");
  if (!ssh) return rp;
  try {
    const out = execFileSync(
      ssh,
      [...sshBaseArgs(sshCfg), host, "printf %s $HOME"],
      { encoding: "utf8", timeout: 15000 }
    );
    const home = out.trim();
    if (home) return home + rp.slice(1);
  } catch {
    // fall back to the raw ~ path (POSIX remote shells expand it)
  }
  return rp;
}

function syncViaSsh(summary, cfg) {
  const sshCfg = cfg.ssh || {};
  const host = sshRemote(sshCfg);
  if (!host) return { ok: false, reason: "ssh host not configured" };
  const scp = whichOptional("scp");
  const ssh = whichOptional("ssh");
  if (!scp || !ssh) return { ok: false, reason: "ssh/scp not installed" };

  const base = resolveRemoteBase(sshCfg, host);
  const remoteDir = `${base}/${REMOTE_DIR}`;
  const remoteFile = `${remoteDir}/${summary.device}.json`;

  try {
    execFileSync(ssh, [...sshBaseArgs(sshCfg), host, `mkdir -p ${remoteDir}`], { timeout: 30000 });
    const tmp = path.join(os.tmpdir(), `dora-sync-${process.pid}.json`);
    fs.writeFileSync(tmp, JSON.stringify(summary, null, 1), "utf8");
    try {
      execFileSync(scp, [...sshBaseArgs(sshCfg), tmp, `${host}:${remoteFile}`], { timeout: 60000 });
    } finally {
      fs.unlinkSync(tmp);
    }
  } catch (err) {
    return { ok: false, reason: String((err && err.message) || err).slice(0, 200) };
  }
  return { ok: true, remoteFile };
}

function isUsageSummaryFilename(name) {
  return typeof name === "string" && name.endsWith(".json") && !name.endsWith(".mcp-skills.json");
}

function listPeerSummariesViaSsh(cfg) {
  const sshCfg = cfg.ssh || {};
  const host = sshRemote(sshCfg);
  if (!host) return { ok: false, reason: "ssh host not configured", peers: [] };
  const ssh = whichOptional("ssh");
  const scp = whichOptional("scp");
  if (!ssh || !scp) return { ok: false, reason: "ssh/scp not installed", peers: [] };

  const base = resolveRemoteBase(sshCfg, host);
  const remoteDir = `${base}/${REMOTE_DIR}`;
  let device = cfg.deviceName || os.hostname().replace(/[^a-zA-Z0-9_-]/g, "_");

  let listing;
  try {
    listing = execFileSync(
      ssh,
      [...sshBaseArgs(sshCfg), host, `ls -1 ${remoteDir}/*.json 2>/dev/null`],
      { encoding: "utf8", timeout: 30000 }
    );
  } catch (err) {
    return { ok: false, reason: String((err && err.message) || err).slice(0, 200), peers: [] };
  }

  const files = listing.split("\n").map((s) => s.trim()).filter(Boolean);
  const peers = [];
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dora-peers-"));
  try {
    for (const remotePath of files) {
      const name = path.basename(remotePath);
      if (!isUsageSummaryFilename(name)) continue;
      const peerDevice = name.replace(/\.json$/, "");
      if (peerDevice === device) continue;
      const localPath = path.join(tmpDir, name);
      try {
        execFileSync(scp, [...sshBaseArgs(sshCfg), `${host}:${remotePath}`, localPath], { timeout: 60000 });
        const data = JSON.parse(fs.readFileSync(localPath, "utf8"));
        if (data && typeof data === "object" && data.days) peers.push(normalizePeerSummary(data));
      } catch {
        // one broken peer file must not break the rest
      }
    }
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // temp cleanup best-effort
    }
  }
  return { ok: true, peers };
}

function webdavRequest(cfg, method, relPath, body) {
  const w = cfg.webdav || {};
  const base = String(w.url || "").replace(/\/+$/, "");
  if (!base) return { status: 0 };
  const url = `${base}/${relPath.replace(/^\/+/, "")}`;
  const headers = {};
  if (w.username) {
    headers.Authorization = `Basic ${Buffer.from(`${w.username}:${w.password || ""}`).toString("base64")}`;
  }
  return fetch(url, {
    method,
    headers,
    body: body === undefined ? undefined : body,
    signal: AbortSignal.timeout(15000),
  })
    .then((r) => r.text().then((text) => ({ status: r.status, text })))
    .catch((err) => ({ status: 0, error: String((err && err.message) || err) }));
}

async function syncViaWebdav(summary, cfg) {
  const mk = await webdavRequest(cfg, "MKCOL", REMOTE_DIR);
  if (mk.status && ![201, 204, 405].includes(mk.status)) {
    return { ok: false, reason: `webdav mkcol ${mk.status}` };
  }
  const put = await webdavRequest(cfg, "PUT", `${REMOTE_DIR}/${summary.device}.json`, JSON.stringify(summary, null, 1));
  if (!put.status || ![200, 201, 204].includes(put.status)) {
    return { ok: false, reason: `webdav put ${put.status || put.error}` };
  }
  return { ok: true };
}

async function listPeerSummariesViaWebdav(cfg) {
  const device = cfg.deviceName || os.hostname().replace(/[^a-zA-Z0-9_-]/g, "_");
  const propfind = await webdavRequest(cfg, "PROPFIND", REMOTE_DIR, '<?xml version="1.0"?><propfind xmlns="DAV:"><prop><resourcetype/></prop></propfind>');
  if (!propfind.status || ![200, 207].includes(propfind.status)) {
    return { ok: false, reason: `webdav propfind ${propfind.status || propfind.error}`, peers: [] };
  }
  const names = [...String(propfind.text || "").matchAll(/<D?:?href[^>]*>([^<]+)<\/D?:?href>/gi)]
    .map((m) => decodeURIComponent(m[1] || ""))
    .map((href) => href.split("/").filter(Boolean).pop())
    .filter((n) => isUsageSummaryFilename(n));
  const peers = [];
  for (const name of names) {
    if (name === `${device}.json`) continue;
    const get = await webdavRequest(cfg, "GET", `${REMOTE_DIR}/${name}`);
    if (get.status !== 200) continue;
    try {
      const data = JSON.parse(get.text);
      if (data && data.days) peers.push(normalizePeerSummary(data));
    } catch {
      // skip broken peer file
    }
  }
  return { ok: true, peers };
}

function localDirectory(cfg) {
  const configured = String(cfg.local && cfg.local.path || "").trim();
  if (!configured) return { error: "local path not configured" };
  const expanded = configured === "~"
    ? os.homedir()
    : configured.replace(/^~[\\/]/, `${os.homedir()}${path.sep}`);
  if (!path.isAbsolute(expanded)) return { error: "local path must be absolute" };
  return { dir: path.join(path.resolve(expanded), REMOTE_DIR) };
}

function localDeviceId() {
  const dir = path.join(os.homedir(), ".doramonitor");
  const file = path.join(dir, "device-id");
  try {
    const id = fs.readFileSync(file, "utf8").trim();
    if (id) return id;
  } catch {
    // Create this installation's identity below.
  }
  fs.mkdirSync(dir, { recursive: true });
  const id = randomUUID();
  try {
    fs.writeFileSync(file, id + "\n", { encoding: "utf8", flag: "wx" });
    return id;
  } catch (err) {
    if (!err || err.code !== "EEXIST") throw err;
    return fs.readFileSync(file, "utf8").trim();
  }
}

function localDeviceFile(device) {
  return String(device).replace(/[^a-zA-Z0-9_-]/g, "_") + ".json";
}

function hasDuplicateLocalDevice(dir, summary) {
  const ownPath = path.join(dir, localDeviceFile(summary.device));
  for (const name of fs.readdirSync(dir)) {
    if (!isUsageSummaryFilename(name)) continue;
    const file = path.join(dir, name);
    let data;
    try {
      data = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      if (file === ownPath) return true;
      continue;
    }
    if (!data || data.device !== summary.device) continue;
    if (data.deviceId && summary.deviceId && data.deviceId === summary.deviceId) continue;
    return true;
  }
  return false;
}

function acquireLocalLock(file) {
  try {
    return fs.openSync(file, "wx");
  } catch (err) {
    if (!err || err.code !== "EEXIST") throw err;
    const age = Date.now() - fs.statSync(file).mtimeMs;
    if (age < 60_000) return null;
    fs.rmSync(file, { force: true });
    return fs.openSync(file, "wx");
  }
}

function syncViaLocal(summary, cfg) {
  const target = localDirectory(cfg);
  if (target.error) return { ok: false, reason: target.error };
  if (!summary.deviceId) return { ok: false, reason: "device identity unavailable" };
  const tmp = path.join(target.dir, `.${summary.deviceId}.${process.pid}.${randomUUID()}.tmp`);
  const lock = path.join(target.dir, `.${localDeviceFile(summary.device)}.lock`);
  let lockHandle;
  try {
    fs.mkdirSync(target.dir, { recursive: true });
    lockHandle = acquireLocalLock(lock);
    if (lockHandle === null) return { ok: false, reason: "device_sync_in_progress" };
    if (hasDuplicateLocalDevice(target.dir, summary)) return { ok: false, reason: "duplicate_device_name" };
    fs.writeFileSync(tmp, JSON.stringify(summary, null, 1), "utf8");
    fs.renameSync(tmp, path.join(target.dir, localDeviceFile(summary.device)));
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: String((err && err.message) || err).slice(0, 200) };
  } finally {
    if (lockHandle !== undefined && lockHandle !== null) {
      try {
        fs.closeSync(lockHandle);
        fs.rmSync(lock, { force: true });
      } catch {
        // lock cleanup best-effort; stale locks expire after one minute
      }
    }
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // temp cleanup best-effort
    }
  }
}

function listPeerSummariesViaLocal(cfg, deviceId) {
  const target = localDirectory(cfg);
  if (target.error) return { ok: false, reason: target.error, peers: [] };
  const device = cfg.deviceName || os.hostname().replace(/[^a-zA-Z0-9_-]/g, "_");
  try {
    if (hasDuplicateLocalDevice(target.dir, { device, deviceId })) {
      return { ok: false, reason: "duplicate_device_name", peers: [] };
    }
    const peers = [];
    for (const name of fs.readdirSync(target.dir)) {
      if (!isUsageSummaryFilename(name) || name === localDeviceFile(device)) continue;
      try {
        const data = JSON.parse(fs.readFileSync(path.join(target.dir, name), "utf8"));
        if (data && data.device === device) continue;
        if (data && typeof data === "object" && data.days) peers.push(normalizePeerSummary(data));
      } catch {
        // one broken peer file must not break the rest
      }
    }
    return { ok: true, peers };
  } catch (err) {
    return { ok: false, reason: String((err && err.message) || err).slice(0, 200), peers: [] };
  }
}

// ---------------------------------------------------------------------------
// Cache + orchestration
// ---------------------------------------------------------------------------

function cacheDir() {
  return path.join(os.homedir(), CACHE_DIR);
}

let _peerDiskCache = null;

function invalidatePeerDiskCache() {
  _peerDiskCache = null;
}

function peerCacheSignature(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return null;
  }
  const files = entries.filter(isUsageSummaryFilename).sort();
  const parts = [];
  for (const name of files) {
    try {
      const st = fs.statSync(path.join(dir, name));
      parts.push(`${name}:${st.mtimeMs}:${st.size}`);
    } catch {
      /* ignore */
    }
  }
  return { files, sig: `${dir}|${parts.join("|")}` };
}

function readPeerDiskCache() {
  const dir = cacheDir();
  const snap = peerCacheSignature(dir);
  if (!snap) {
    _peerDiskCache = null;
    return { peers: [], records: null };
  }
  if (_peerDiskCache && _peerDiskCache.sig === snap.sig) {
    return _peerDiskCache;
  }
  const peers = [];
  for (const name of snap.files) {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
      if (data && data.days) peers.push(normalizePeerSummary(data));
    } catch {
      // skip broken cache file
    }
  }
  _peerDiskCache = { sig: snap.sig, peers, records: null };
  return _peerDiskCache;
}

function savePeersToCache(peers) {
  try {
    fs.mkdirSync(cacheDir(), { recursive: true });
    for (const p of peers) {
      if (!p || !p.device) continue;
      const safe = String(p.device).replace(/[^a-zA-Z0-9_-]/g, "_");
      fs.writeFileSync(path.join(cacheDir(), `${safe}.json`), JSON.stringify(p, null, 1), "utf8");
    }
  } catch {
    // cache write failure is non-fatal
  } finally {
    invalidatePeerDiskCache();
  }
}

function peerCacheSig() {
  const snap = peerCacheSignature(cacheDir());
  return snap ? snap.sig : "";
}

function loadCachedPeers() {
  return readPeerDiskCache().peers.slice();
}

function syncStatePath() {
  return path.join(os.homedir(), ".doramonitor", "sync.state");
}

function readSyncState(file = syncStatePath()) {
  try {
    const state = JSON.parse(fs.readFileSync(file, "utf8"));
    return state && typeof state === "object" && !Array.isArray(state) ? state : null;
  } catch {
    return null;
  }
}

function recordSyncState(result, file = syncStatePath(), now = new Date()) {
  try {
    const previous = readSyncState(file) || {};
    const attemptedAt = now.toISOString();
    const state = {
      lastAttemptAt: attemptedAt,
      lastSync: result.uploaded ? attemptedAt : previous.lastSync || null,
      uploaded: result.uploaded === true,
      downloaded: result.downloaded === true,
      uploadError: result.uploadError || null,
      error: result.error || null,
      fromCache: result.fromCache === true,
      peers: (result.peers || []).length,
      peerNames: (result.peers || []).map((peer) => peer.device).filter(Boolean),
      device: result.device || null,
      backend: result.backend || null,
    };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
    fs.writeFileSync(temporary, `${JSON.stringify(state)}\n`, "utf8");
    fs.renameSync(temporary, file);
  } catch {
    // Status persistence must never turn a completed sync into a failure.
  }
}

function syncConfigured(settings) {
  const cfg = settings?.sync || {};
  if (!cfg.enabled) return false;
  if (cfg.backend === "local") return Boolean(cfg.local?.path?.trim());
  if (cfg.backend === "ssh") return Boolean(cfg.ssh?.host?.trim());
  if (cfg.backend === "webdav") return Boolean(cfg.webdav?.url?.trim());
  return false;
}

/**
 * Run a full sync: upload local summary, download peers, refresh cache.
 * records: local usage records (from collect).
 * Returns { enabled, uploaded, downloaded, peers, fromCache, error }.
 */
async function runSync(records, settings, codexQuota = null, { onProgress = null, shouldCancel = null } = {}) {
  const cfg = settings.sync || {};
  if (!cfg.enabled) {
    return { enabled: false, peers: [], fromCache: false };
  }
  const report = (stage, step) => {
    if (onProgress) onProgress({ stage, step, total: 4 });
  };
  const deviceName = cfg.deviceName || os.hostname().replace(/[^a-zA-Z0-9_-]/g, "_");
  const cancelled = () => ({
    enabled: true,
    cancelled: true,
    device: deviceName,
    backend: cfg.backend,
    uploaded: false,
    uploadError: null,
    downloaded: false,
    peers: loadCachedPeers(),
    fromCache: true,
    error: null,
    configManifest: null,
  });
  report("prepare", 2);
  let deviceId = null;
  try {
    deviceId = localDeviceId();
  } catch {
    // Local sync reports the missing identity; existing backends stay compatible.
  }
  const { readSamples } = require("./quota-estimator-store");
  // Salt bootstrap: local → cached peer salt → generate. A differing peer
  // salt (fetched below) is adopted after the run; the next cycle re-uploads
  // with it, so all devices converge on one salt.
  let wsSalt = readWsSalt();
  if (!wsSalt) {
    for (const peer of loadCachedPeers()) {
      if (peer.wsSalt && /^[0-9a-f]{32}$/.test(peer.wsSalt)) {
        wsSalt = peer.wsSalt;
        break;
      }
    }
  }
  if (!wsSalt) {
    wsSalt = crypto.randomBytes(16).toString("hex");
  }
  writeWsSalt(wsSalt);
  const priv = cfg.privacy || {};
  const shareQuotas = priv.shareQuotas !== false;
  const wsMode = ["auto", "hashed", "none"].includes(priv.workspaceMode) ? priv.workspaceMode : "auto";
  // Optional workspace-identity encryption: same passphrase on all devices →
  // real paths/names cross the channel encrypted; absent → legacy hash slots.
  const wsCryptKey = wsMode === "auto" ? require("./ws-crypt").deriveKey(cfg.workspaceSecret) : null;
  const summary = buildSummary(
    deviceName,
    records,
    shareQuotas ? codexQuota : null,
    shareQuotas ? quotaSamplesForSync(readSamples()) : [],
    deviceId,
    wsSalt,
    wsCryptKey,
    { privacy: priv }
  );
  if (shareQuotas) {
    try {
      summary.quotas = await collectQuotaSnapshots(codexQuota);
    } catch {
      summary.quotas = [];
    }
  } else {
    summary.quotas = [];
  }

  let uploaded = false;
  let uploadError = null;
  let fetched = { ok: false, peers: [], reason: "unknown" };

  if (shouldCancel && shouldCancel()) return cancelled();
  report("transfer", 3);

  try {
    if (cfg.backend === "ssh") {
      [uploaded, fetched] = await Promise.all([
        Promise.resolve(syncViaSsh(summary, cfg)),
        Promise.resolve(listPeerSummariesViaSsh(cfg)),
      ]);
      uploadError = uploaded.ok ? null : uploaded.reason;
    } else if (cfg.backend === "webdav") {
      const [up, list] = await Promise.all([syncViaWebdav(summary, cfg), listPeerSummariesViaWebdav(cfg)]);
      uploaded = up;
      fetched = list;
      uploadError = up.ok ? null : up.reason;
    } else if (cfg.backend === "local") {
      uploaded = syncViaLocal(summary, cfg);
      uploadError = uploaded.ok ? null : uploaded.reason;
      fetched = uploadError === "duplicate_device_name"
        ? { ok: false, peers: [], reason: uploadError }
        : listPeerSummariesViaLocal(cfg, deviceId);
    } else {
      uploadError = `unknown backend: ${cfg.backend}`;
    }
  } catch (err) {
    uploadError = String((err && err.message) || err).slice(0, 200);
  }

  const fromCache = !fetched.ok;
  const peers = fetched.ok ? fetched.peers : loadCachedPeers();
  if (fetched.ok) savePeersToCache(peers);
  // Converge on one workspace salt across devices.
  for (const peer of peers) {
    if (peer.wsSalt && /^[0-9a-f]{32}$/.test(peer.wsSalt) && peer.wsSalt !== wsSalt) {
      wsSalt = peer.wsSalt;
      writeWsSalt(wsSalt);
      break;
    }
  }

  // MCP/Skills sanitized manifests ride beside usage sync; failures never
  // block the usage channel (ASV-style config boundary).
  let configManifest = null;
  if (shouldCancel && shouldCancel()) return cancelled();
  report("manifests", 4);
  try {
    const { syncManifestsWithUsage } = require("./config-manifest-sync");
    configManifest = await syncManifestsWithUsage(settings, {
      uploaded: uploaded.ok === true,
      downloaded: fetched.ok,
    });
  } catch (err) {
    configManifest = {
      uploaded: false,
      downloaded: false,
      peers: [],
      error: String((err && err.message) || err).slice(0, 200),
    };
  }

  const result = {
    enabled: true,
    device: deviceName,
    backend: cfg.backend,
    uploaded: uploaded.ok === true,
    uploadError,
    downloaded: fetched.ok,
    peers,
    fromCache,
    error: fetched.ok ? null : fetched.reason,
    configManifest,
  };
  recordSyncState(result);
  return result;
}

/**
 * Peer records for the dashboard: fresh cache when present, so requests
 * never block on the network. Use runSync() to refresh the cache.
 */
function peerRecordsCached() {
  const entry = readPeerDiskCache();
  if (!entry.records) {
    const records = [];
    for (const peer of entry.peers) {
      records.push(...summaryToRecords(peer));
    }
    entry.records = records;
  }
  return entry.records.slice();
}

/** v6 请求级行 only（不含日汇总合成行）；供洞察请求日志合并。 */
function peerRequestRecordsCached() {
  return peerRecordsCached().filter((r) => r && r.peerRequest === true);
}

/**
 * Per-workspace daily totals from cached peer summaries (FP-06). Keys are
 * "peer:<hash>" slots (reserved keys surface as "peer:unknown" etc.).
 * device: "all" (every peer combined) or one peer device name.
 */
function peerWorkspaceSummaries(device = "all", filter = {}) {
  const { startDay = null, endDay = null, tool = "all", hiddenTools = [] } = filter || {};
  // "all" / null → every peer. "local,wsl" → peer ids after dropping local.
  // Bare "local" is handled by the HTTP layer (empty rows).
  const deviceList = parseListParam(device);
  const peerIds = deviceList ? deviceList.filter((id) => id && id !== "local") : null;
  const { deriveKey, decryptText } = require("./ws-crypt");
  let cryptKey = null;
  try {
    cryptKey = deriveKey(require("./settings").loadSettings()?.sync?.workspaceSecret);
  } catch {
    cryptKey = null;
  }
  const map = new Map();
  for (const peer of loadCachedPeers()) {
    if (!peer || !peer.wsDaily) continue;
    if (peerIds) {
      if (!peerIds.length || !peerIds.includes(String(peer.device || ""))) continue;
    }
    const peerDevice = String(peer.device || "peer");
    const peerEncKeys = cryptKey ? peer.wsKeys || {} : {};
    const peerEncNames = cryptKey ? peer.wsEncNames || {} : {};
    const nested = Number(peer.version) >= 4; // v4: day → tool → slot;v3: day → slot
    for (const [rawDay, buckets] of Object.entries(peer.wsDaily || {})) {
      // 共享存储上的对端摘要不可信:保留前缀键(__proto__/constructor 等)一律跳过,
      // 防止原型污染;数值统一 Number.isFinite 强转,字符串不参与累加。
      if (String(rawDay).startsWith("__")) continue;
      if (startDay && rawDay < startDay) continue;
      if (endDay && rawDay > endDay) continue;
      const day = rawDay;
      for (const [rawToolOrSlot, level] of Object.entries(buckets || {})) {
        if (String(rawToolOrSlot).startsWith("__")) continue;
        const toolOrSlot = rawToolOrSlot;
        const entries = nested
          ? Object.entries(level || {}).map(([slot, cell]) => [slot, toolOrSlot, cell])
          : [["__peer__", toolOrSlot, level]];
        for (const [rawSlot, cellTool, rawCell] of entries) {
          const slot = String(rawSlot);
          if (slot.startsWith("__")) continue;
          if (!matchesToolFilter(tool, cellTool)) continue;
          if (isToolHidden(hiddenTools, peerDevice, cellTool)) continue;
          const cell = rawCell || {};
          const num = (v) => {
            const x = Number(v);
            return Number.isFinite(x) ? x : 0;
          };
          const key = `peer:${slot}`;
          if (!map.has(key)) {
            map.set(key, { key, workspaceKey: key, devices: new Set(), daily: {}, tools: new Map(), totalTokens: 0, requests: 0, credits: 0, costCny: 0 });
          }
          const row = map.get(key);
          row.devices.add(peerDevice);
          if (cryptKey) {
            // Encrypted identity (sync.workspaceSecret on both ends): recover
            // the real path/name locally; the slot stays the wire identity.
            if (!row.resolvedKey) {
              const rk = decryptText(cryptKey, peerEncKeys[slot]);
              if (rk) row.resolvedKey = rk;
            }
            if (!row.wsName) {
              const dn = decryptText(cryptKey, peerEncNames[slot]);
              if (dn) row.wsName = dn;
            }
          }
          if (!row.wsName && peer.wsNames && peer.wsNames[slot]) row.wsName = peer.wsNames[slot];
          const d = row.daily[day] || (row.daily[day] = { i: 0, o: 0, cr: 0, cc: 0, c: 0, req: 0, credits: 0 });
          d.i += num(cell.i);
          d.o += num(cell.o);
          d.cr += num(cell.cr);
          d.cc += num(cell.cc);
          d.c += num(cell.c);
          d.req += num(cell.req);
          d.credits += num(cell.credits);
          const tk = num(cell.i) + num(cell.o) + num(cell.cr) + num(cell.cc);
          const t = row.tools.get(cellTool) || { tool: cellTool, totalTokens: 0, requests: 0 };
          t.totalTokens += tk;
          t.requests += num(cell.req);
          row.tools.set(cellTool, t);
          row.totalTokens += tk;
          row.requests += num(cell.req);
          row.credits += num(cell.credits);
          row.costCny += num(cell.c);
        }
      }
    }
  }
  return [...map.values()].map((row) => ({
    key: row.key,
    workspaceKey: row.workspaceKey,
    resolvedKey: row.resolvedKey || null,
    workspaceName: row.wsName || null,
    devices: [...row.devices],
    daily: row.daily,
    tools: [...row.tools.values()].sort((a, b) => b.totalTokens - a.totalTokens),
    totalTokens: row.totalTokens,
    requests: row.requests,
    credits: row.credits,
    costCny: row.costCny,
  })).sort((a, b) => b.totalTokens - a.totalTokens);
}

function peerQuotaUsageCached() {
  const records = [];
  for (const peer of loadCachedPeers()) records.push(...quotaUsageRecords(peer));
  return records;
}

/**
 * Workspace-identity decryption stats across cached peers — feeds the sync
 * settings status line so the user can confirm the secret pairing worked.
 * encryptedPeers: how many peers send encrypted identities at all;
 * decrypted / hashedOnly: slot counts under the local workspaceSecret.
 */
function peerWsIdentityStats() {
  const { deriveKey, decryptText } = require("./ws-crypt");
  let cryptKey = null;
  try {
    cryptKey = deriveKey(require("./settings").loadSettings()?.sync?.workspaceSecret);
  } catch {
    cryptKey = null;
  }
  let encryptedPeers = 0;
  let decrypted = 0;
  let hashedOnly = 0;
  for (const peer of loadCachedPeers()) {
    if (!peer || !peer.wsDaily) continue;
    const wsKeys = peer.wsKeys || {};
    if (Object.keys(wsKeys).length) encryptedPeers += 1;
    const nested = Number(peer.version) >= 4; // v4: day → tool → slot
    const slots = new Set();
    for (const buckets of Object.values(peer.wsDaily || {})) {
      for (const [toolOrSlot, level] of Object.entries(buckets || {})) {
        if (String(toolOrSlot).startsWith("__")) continue;
        if (nested) {
          for (const slot of Object.keys(level || {})) slots.add(String(slot));
        } else {
          slots.add(String(toolOrSlot));
        }
      }
    }
    for (const slot of slots) {
      if (slot.startsWith("__")) continue;
      const realKey = cryptKey ? decryptText(cryptKey, wsKeys[slot]) : null;
      if (realKey) decrypted += 1;
      else hashedOnly += 1;
    }
  }
  return { encryptedPeers, decrypted, hashedOnly };
}

function newestCodexQuota(localQuota, peers, extraQuota) {
  let best = localQuota && localQuota.available ? localQuota : null;
  const quotas = (peers || []).map((peer) => peer && peer.codexQuota);
  if (extraQuota) quotas.push(extraQuota);
  for (const quota of quotas) {
    if (!quota || !quota.available) continue;
    if (!best || (Date.parse(quota.fetchedAt || "") || 0) > (Date.parse(best.fetchedAt || "") || 0)) {
      best = quota;
    }
  }
  return best || localQuota || null;
}

function syncEnabled(settings) {
  const cfg = (settings && settings.sync) || {};
  return !!cfg.enabled;
}

module.exports = {
  buildSummary,
  normalizePeerSummary,
  summaryToRecords,
  quotaUsageRecords,
  quotaSamplesForSync,
  runSync,
  peerRecordsCached,
  peerRequestRecordsCached,
  peerQuotaUsageCached,
  newestCodexQuota,
  toolsMetaForSync,
  inferToolsFromSummary,
  collectQuotaSnapshots,
  quotasFromSummary,
  syncEnabled,
  syncConfigured,
  readSyncState,
  recordSyncState,
  savePeersToCache,
  loadCachedPeers,
  peerCacheSig,
  peerWorkspaceSummaries,
  peerWsIdentityStats,
  readWsSalt,
  dayKey,
  REMOTE_DIR,
  webdavRequest,
  sshRemote,
  sshBaseArgs,
  resolveRemoteBase,
  isUsageSummaryFilename,
};
