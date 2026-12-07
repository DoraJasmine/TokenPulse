"use strict";

const { collect } = require("./collect");
const { codexAccountKey } = require("./codex-quota");

const {
  getCapacityForProvider,
  getCapacityHistory,
  getQuotaSampleHistory,
  peerCoverage,
  normalizeDeviceScope,
  filterRecordsByDeviceScope,
  peersForDeviceScope,
} = require("./quota-capacity");
const { startCalibration, finishCalibration, cancelCalibration, listCalibrations } = require("./quota-calibration");
const { loadSettings } = require("./settings");
const { syncEnabled, loadCachedPeers, newestCodexQuota, quotasFromSummary, quotaUsageRecords } = require("./sync");
const { quotaProviderForTool, resolveQuotaAccount, getQuotaIntegration } = require("./quota-tool");
const { listToolQuotaAccounts, resolveKimiQuotaAccount, fetchKimiQuotaForAccount } = require("./quota-accounts");

function newestSyncedToolQuota(localQuota, peers, tool) {
  if (localQuota && localQuota.available) return localQuota;
  let best = null;
  for (const peer of peers || []) {
    for (const q of quotasFromSummary(peer)) {
      if (q.tool !== tool || !q.snapshot || !q.snapshot.available) continue;
      if (!best || (Date.parse(q.snapshot.fetchedAt || "") || 0) > (Date.parse(best.fetchedAt || "") || 0)) {
        best = {
          ...q.snapshot,
          tool,
          peer: true,
          peerDevice: q.device || peer.device || null,
        };
      }
    }
  }
  return best || localQuota;
}

function withCalibrations(capacity, quotaProvider, accountKey, usageScope, tool, root) {
  // Public DTO is tool-oriented; quotaProvider stays inside the quota domain.
  const { provider: _legacyProvider, ...rest } = capacity || {};
  return {
    ...rest,
    tool,
    calibrations: listCalibrations({ provider: quotaProvider, accountKey, usageScope }, root),
  };
}

async function loadToolQuota(tool, cliHome, force = false, requestedAccountKey) {
  const quotaProvider = quotaProviderForTool(tool);
  if (quotaProvider === "openai") {
    const { getCodexQuota } = require("./codex-quota");
    const collected = collect({ force });
    const entry = collected.byTool.get("codex");
    // Sampler owns periodic persistence; page loads only persist on refresh=1
    // to avoid stacking duplicate samples beside the daemon/web sampler.
    if (force) persistCodexEntry(entry);
    const localQuota = entry && entry.quota ? entry.quota : null;
    const apiQuota = entry && entry.home ? await getCodexQuota(entry.home, { force }) : null;
    if (force) persistQuota(apiQuota, quotaProvider, "wham");
    if (force && entry && entry.home) ensureCodexBackfill(entry.home);
    const peers = syncEnabled(loadSettings()) ? loadCachedPeers() : [];
    const quota = newestCodexQuota(localQuota, peers, apiQuota) || { available: false, reason: "no_data", windows: [] };
    const accountKey = quota.accountKey || (entry && entry.home ? codexAccountKey(entry.home) : "openai:default");
    return { quota, accountKey, collected, peers };
  }
  if (quotaProvider === "antigravity") {
    const { getAntigravityQuota } = require("./antigravity-quota");
    const settings = loadSettings();
    const peers = syncEnabled(settings) ? loadCachedPeers() : [];
    const localQuota = await getAntigravityQuota({ force });
    if (force) persistQuota(localQuota, quotaProvider, "hub-rpc");
    const quota = newestSyncedToolQuota(localQuota, peers, "antigravity");
    return {
      quota,
      accountKey: quota.accountKey || "antigravity:default",
      collected: force ? collect({ force }) : null,
      peers,
    };
  }
  const settings = loadSettings();
  const account = resolveKimiQuotaAccount(cliHome, requestedAccountKey, settings);
  const quota = await fetchKimiQuotaForAccount(account, settings, { force });
  if (force) persistQuota(quota, quotaProvider, "kimi-api");
  return { quota, accountKey: account.accountKey, collected: null, peers: syncEnabled(settings) ? loadCachedPeers() : [] };
}

async function getToolQuota({ tool, cliHome, force = false, scope, deviceScope, root, accountKey: requestedAccountKey, skipCapacity = false }) {
  const quotaProvider = quotaProviderForTool(tool);
  const { quota, accountKey: loadedAccountKey, collected } = await loadToolQuota(tool, cliHome, force, requestedAccountKey);
  const accountKey = resolveQuotaAccount({ accountKey: requestedAccountKey, accounts: [loadedAccountKey] });
  // Home "limits" strip only needs official windows — skip capacity estimation.
  if (
    skipCapacity ||
    !getQuotaIntegration(tool)?.capabilities.estimation ||
    (tool === "kimi-code" && accountKey !== "kimi:default")
  ) {
    return { ...quota, accountKey, tool, capacity: null };
  }
  const settings = loadSettings();
  let usageScope = "all-clients";
  if (quotaProvider === "openai") {
    usageScope = ["all-clients", "codex-only"].includes(scope)
      ? scope
      : settings.quotaEstimation.codexOnly ? "codex-only" : "all-clients";
  } else if (quotaProvider === "kimi") {
    usageScope = ["all-clients", "kimi-code-only"].includes(scope)
      ? scope
      : settings.quotaEstimation.kimiCodeOnly ? "kimi-code-only" : "all-clients";
  }
  const resolvedDeviceScope = normalizeDeviceScope(deviceScope);
  const capacity = getCapacityForProvider({
    provider: quotaProvider,
    accountKey,
    usageScope,
    deviceScope: resolvedDeviceScope,
    force,
    collected,
    root,
  });
  return { ...quota, accountKey, tool, capacity: withCalibrations(capacity, quotaProvider, accountKey, usageScope, tool, root) };
}

function getToolCapacityHistory({ tool, accountKey, scope, deviceScope, window, cacheHitRate, estimateKind, minConfidenceScore, limit, offset }, root, options) {
  const quotaProvider = quotaProviderForTool(tool);
  return getCapacityHistory({
    provider: quotaProvider,
    accountKey: accountKey || `${quotaProvider}:default`,
    usageScope: scope || "all-clients",
    deviceScope: normalizeDeviceScope(deviceScope),
    window: window || undefined,
    cacheHitRate,
    estimateKind: estimateKind || undefined,
    minConfidenceScore,
    limit: limit || undefined,
    offset: offset || undefined,
  }, root, options);
}

function getToolSampleHistory({ tool, accountKey, window, range, changesOnly, limit, offset }, root) {
  const quotaProvider = quotaProviderForTool(tool);
  return getQuotaSampleHistory({
    provider: quotaProvider,
    accountKey: accountKey || `${quotaProvider}:default`,
    window: window || undefined,
    range,
    changesOnly,
    limit: limit || undefined,
    offset: offset || undefined,
  }, root);
}

async function runToolCalibration({ tool, body, cliHome, root }) {
  const quotaProvider = quotaProviderForTool(tool);
  if (!getQuotaIntegration(tool)?.capabilities.estimation) {
    const error = new Error(`Quota estimation is not supported for ${tool}`);
    error.code = "calibration_unsupported";
    error.status = 409;
    throw error;
  }
  const window = ["session", "weekly"].includes(body.window) ? body.window : null;
  const usageScope = ["all-clients", "kimi-code-only", "codex-only"].includes(body.scope) ? body.scope : "all-clients";
  const deviceScope = normalizeDeviceScope(body.deviceScope || body.device);
  if (!window || !["start", "end", "cancel"].includes(body.action)) {
    const error = new Error("Invalid tool, window, or action");
    error.code = "invalid_calibration";
    error.status = 400;
    throw error;
  }
  if (body.action === "cancel") {
    const accountKey = body.accountKey || `${quotaProvider}:default`;
    const calibration = cancelCalibration({ provider: quotaProvider, accountKey, usageScope, window, root });
    return { ok: true, tool, calibration };
  }
  const { quota, accountKey: loadedAccountKey, collected, peers } = await loadToolQuota(tool, cliHome, true, body.accountKey);
  if (!quota.available) {
    const error = new Error(quota.reason || "Quota unavailable");
    error.code = "quota_unavailable";
    error.status = 409;
    throw error;
  }
  const accountKey = resolveQuotaAccount({ accountKey: body.accountKey, accounts: [loadedAccountKey] });
  if (tool === "kimi-code" && accountKey !== "kimi:default") {
    const error = new Error("Capacity estimation requires a reliable account usage mapping");
    error.code = "calibration_unsupported";
    error.status = 409;
    throw error;
  }
  const options = { provider: quotaProvider, accountKey, usageScope, window, quota, root };
  const coveragePeers = peersForDeviceScope(peers, deviceScope);
  const records = filterRecordsByDeviceScope(
    [...(collected || collect()).records, ...peers.flatMap(quotaUsageRecords)],
    deviceScope
  );
  const isComplete = (start, end) => peerCoverage(
    coveragePeers,
    start,
    end,
    deviceScope === "local" ? false : coveragePeers.length > 0,
    Date.now()
  );
  if (body.action === "start") {
    let previousCalibration = null;
    if (listCalibrations({ provider: quotaProvider, accountKey, usageScope }, root).some((item) => item.window === window)) {
      previousCalibration = finishCalibration({ ...options, records, isComplete });
      getCapacityForProvider({
        provider: quotaProvider,
        accountKey,
        usageScope,
        deviceScope,
        force: true,
        collected,
        root,
        calculation: { trigger: "reanchor", calibrationId: previousCalibration.id, startAt: previousCalibration.startAt, endAt: previousCalibration.endAt },
      });
    }
    const calibration = startCalibration(options);
    return { ok: true, tool, calibration, previousCalibration, accountKey };
  }
  const calibration = finishCalibration({ ...options, records, isComplete, allowImplicitStart: true });
  const capacity = getCapacityForProvider({
    provider: quotaProvider,
    accountKey,
    usageScope,
    deviceScope,
    force: true,
    collected,
    root,
    calculation: { trigger: "manual-end", calibrationId: calibration.id, startAt: calibration.startAt, endAt: calibration.endAt },
  });
  return { ok: true, tool, calibration, accountKey, capacity: withCalibrations(capacity, quotaProvider, accountKey, usageScope, tool, root) };
}

module.exports = { getToolQuota, getToolCapacityHistory, getToolSampleHistory, runToolCalibration, loadToolQuota, listToolQuotaAccounts, newestSyncedToolQuota };
