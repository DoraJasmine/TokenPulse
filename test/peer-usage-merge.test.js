"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");

const { mergePeerUsage, mergePeerWorkspaces, mergePeerRequestDetail } = require("../src/usage-merge");

const localResult = () => ({
  totals: {
    requests: 161,
    inputOther: 5_430_000,
    output: 67_000,
    inputCacheRead: 32_270_000,
    inputCacheCreation: 0,
    costCny: 50.12,
    credits: 0,
    totalTokens: 37_767_000,
    cacheHitRate: 32_270_000 / 37_767_000,
  },
  models: [
    {
      tool: "claude",
      model: "deepseek-v4.1-flash-1017",
      modelDisplay: "DeepSeek-V4.1-Flash",
      modelResolved: "deepseek-v4.1-flash-1017",
      priceId: null,
      costEstimated: true,
      estReq: 85,
      requests: 85,
      inputOther: 4_100_000,
      output: 50_000,
      inputCacheRead: 20_650_000,
      inputCacheCreation: 0,
      costCny: 33.1,
      credits: 0,
      totalTokens: 24_800_000,
    },
  ],
  daily: [{ date: "2026-11-04", requests: 161, inputOther: 5_430_000, output: 67_000, inputCacheRead: 32_270_000, inputCacheCreation: 0, costCny: 50.12, credits: 0, totalTokens: 37_767_000 }],
  hourly: [{ hour: 10, day: "2026-11-04", label: "11-04 10:00", requests: 150, inputOther: 0, output: 0, inputCacheRead: 0, inputCacheCreation: 0, costCny: 0, credits: 0, totalTokens: 37_000_000 }],
  workspaces: [{ workspaceKey: "ws1", workspaceName: "d:/proj", requests: 161, totalTokens: 37_767_000, inputOther: 5_430_000, output: 67_000, inputCacheRead: 32_270_000, inputCacheCreation: 0, credits: 0 }],
});

const peerRecord = (over) => ({
  device: "wsl",
  tool: "claude",
  model: "deepseek-v4.1-flash-1017",
  modelDisplay: "DeepSeek-V4.1-Flash",
  modelResolved: "deepseek-v4.1-flash-1017",
  day: "2026-11-04",
  time: new Date(2026, 10, 4, 12).getTime(),
  requests: 510,
  inputOther: 12_000_000,
  output: 200_000,
  inputCacheRead: 103_300_000,
  inputCacheCreation: 0,
  costCny: 90.51,
  credits: 0,
  ...over,
});

test("mergePeerUsage: 对端日汇总并进合计与模型,合计与趋势图一致", () => {
  const result = localResult();
  const merged = mergePeerUsage(result, [peerRecord()], {
    device: "all",
    startDay: "2026-11-04",
    endDay: "2026-11-04",
    tool: "all",
    workspace: "all",
    model: "all",
  });
  assert.ok(merged, "应返回对端贡献");
  assert.deepEqual(merged.devices, ["wsl"]);
  assert.equal(result.totals.requests, 671);
  assert.equal(result.totals.totalTokens, 37_767_000 + 115_500_000);
  // 同一 tool+model 合并为一行,而不是追加重复行
  assert.equal(result.models.length, 1);
  assert.equal(result.models[0].requests, 85 + 510);
  assert.equal(result.models[0].totalTokens, 24_800_000 + 115_500_000);
  // 小时分布仍是本机数据
  assert.equal(result.hourly.length, 1);
});

test("mergePeerUsage: 设备/工具/日期/模型筛选生效", () => {
  const result = localResult();
  assert.equal(mergePeerUsage(result, [peerRecord()], {
    device: "local", startDay: "2026-11-04", endDay: "2026-11-04", tool: "all", workspace: "all", model: "all",
  }), null);
  assert.equal(mergePeerUsage(localResult(), [peerRecord()], {
    device: "all", startDay: "2026-11-05", endDay: "2026-11-05", tool: "all", workspace: "all", model: "all",
  }), null);
  assert.equal(mergePeerUsage(localResult(), [peerRecord()], {
    device: "all", startDay: "2026-11-04", endDay: "2026-11-04", tool: "codex", workspace: "all", model: "all",
  }), null);
  // 指定工作区时对端没有工作区维度,不能混入
  assert.equal(mergePeerUsage(localResult(), [peerRecord()], {
    device: "all", startDay: "2026-11-04", endDay: "2026-11-04", tool: "all", workspace: "ws1", model: "all",
  }), null);
});

test("mergePeerUsage: 指定对端设备只并入该设备", () => {
  const result = localResult();
  const merged = mergePeerUsage(result, [peerRecord(), peerRecord({ device: "mac", requests: 10 })], {
    device: "wsl", startDay: "2026-11-04", endDay: "2026-11-04", tool: "all", workspace: "all", model: "all",
  });
  assert.ok(merged);
  assert.deepEqual(merged.devices, ["wsl"]);
  assert.equal(result.totals.requests, 671);
});

const peerWsRow = (over) => ({
  key: "peer:abcd1234",
  workspaceKey: "peer:abcd1234",
  workspaceName: "d:/proj",
  devices: ["wsl"],
  daily: { "2026-11-04": { i: 10_000_000, o: 200_000, cr: 90_000_000, cc: 0, req: 500, credits: 0 } },
  tools: [{ tool: "claude", totalTokens: 100_200_000, requests: 500 }],
  totalTokens: 100_200_000,
  requests: 500,
  credits: 0,
  ...over,
});

test("mergePeerWorkspaces: 同名工作区并入同一行,工作区用量不再只有本机", () => {
  const result = localResult();
  const devices = mergePeerWorkspaces(result, [peerWsRow()]);
  assert.deepEqual(devices, ["wsl"]);
  assert.equal(result.workspaces.length, 1);
  assert.equal(result.workspaces[0].totalTokens, 37_767_000 + 100_200_000);
  assert.equal(result.workspaces[0].requests, 161 + 500);
  // 元数据不丢:合并行必须带来源设备与贡献工具(否则界面显示 "?"/空工具)
  assert.deepEqual(result.workspaces[0].devices, ["wsl"]);
  const toolIds = result.workspaces[0].tools.map((x) => x.tool);
  assert.ok(toolIds.includes("claude"));
});

test("mergePeerWorkspaces: 无同名工作区时作为对端工作区追加", () => {
  const result = localResult();
  mergePeerWorkspaces(result, [peerWsRow({ workspaceName: "d:/other", workspaceKey: "peer:beefcafe" })]);
  assert.equal(result.workspaces.length, 2);
  const peerRow = result.workspaces.find((w) => w.workspaceKey === "peer:beefcafe");
  assert.ok(peerRow);
  assert.equal(peerRow.workspaceName, "d:/other");
  assert.equal(peerRow.totalTokens, 100_200_000);
  assert.deepEqual(peerRow.devices, ["wsl"]);
  assert.deepEqual(peerRow.tools.map((x) => x.tool), ["claude"]);
  // 排序:对端行更大,排在第一
  assert.equal(result.workspaces[0].workspaceKey, "peer:beefcafe");
});

test("mergePeerWorkspaces: 多行同工具按 tool 合并 tools 数组", () => {
  const result = localResult();
  mergePeerWorkspaces(result, [
    peerWsRow({ workspaceName: "d:/other", workspaceKey: "peer:aaa", tools: [{ tool: "codex", totalTokens: 10, requests: 1 }] }),
    peerWsRow({ workspaceName: "d:/other2", workspaceKey: "peer:bbb", tools: [{ tool: "codex", totalTokens: 5, requests: 2 }] }),
  ]);
  const a = result.workspaces.find((w) => w.workspaceKey === "peer:aaa");
  const b = result.workspaces.find((w) => w.workspaceKey === "peer:bbb");
  assert.equal(a.tools.length, 1);
  assert.equal(a.tools[0].totalTokens, 10);
  assert.equal(b.tools[0].requests, 2);
});

test("mergePeerWorkspaces: 空数据返回 null", () => {
  assert.equal(mergePeerWorkspaces(localResult(), []), null);
  assert.equal(mergePeerWorkspaces(localResult(), [peerWsRow({ daily: {}, totalTokens: 0, requests: 0 })]), null);
});

test("peerWorkspaceSummaries: records actual cell tool (never 'all') and filters by tool", () => {
  const fs = require("fs");
  const os = require("os");
  const path = require("path");
  const { peerWorkspaceSummaries, savePeersToCache } = require("../src/sync");
  const prevHome = process.env.USERPROFILE;
  const prevUnixHome = process.env.HOME;
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "dora-peer-ws-"));
  process.env.USERPROFILE = tmpHome;
  process.env.HOME = tmpHome;
  try {
    savePeersToCache([
      {
        version: 4,
        device: "peer-ssh",
        days: { "2026-11-26": { "kimi-code": { k3: { i: 100, o: 10, cr: 0, cc: 0, req: 1 } } } },
        wsNames: { abc123: "demo-ws" },
        wsDaily: {
          "2026-11-26": {
            "kimi-code": { abc123: { i: 100, o: 10, cr: 0, cc: 0, req: 1, credits: 0 } },
            codex: { abc123: { i: 200, o: 20, cr: 0, cc: 0, req: 2, credits: 0 } },
          },
        },
      },
    ]);
    const allTools = peerWorkspaceSummaries("peer-ssh", { tool: "all" });
    assert.equal(allTools.length, 1);
    assert.deepEqual(
      allTools[0].tools.map((t) => t.tool),
      ["codex", "kimi-code"]
    );
    assert.equal(allTools[0].totalTokens, 330);

    const codexOnly = peerWorkspaceSummaries("peer-ssh", { tool: "codex" });
    assert.equal(codexOnly.length, 1);
    assert.deepEqual(codexOnly[0].tools, [{ tool: "codex", totalTokens: 220, requests: 2 }]);

    const agyOnly = peerWorkspaceSummaries("peer-ssh", { tool: "antigravity" });
    assert.equal(agyOnly.length, 0);

    // Multi-device query strings must not drop peers (strip local, match remaining).
    const multi = peerWorkspaceSummaries("local,peer-ssh", { tool: "all" });
    assert.equal(multi.length, 1);
    assert.equal(multi[0].key, "peer:abc123");
  } finally {
    if (prevHome === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevHome;
    if (prevUnixHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevUnixHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("mergePeerUsage: resolved 筛选只并入匹配计价身份的对端记录,且命中率与全站口径一致", () => {
  const result = {
    totals: {
      requests: 0, inputOther: 0, output: 0, inputCacheRead: 0, inputCacheCreation: 0,
      costCny: 0, credits: 0, totalTokens: 0, cacheHitRate: 0,
    },
    models: [],
    daily: [],
    hourly: [],
    workspaces: [],
  };
  const hydrogen = peerRecord({
    tool: "antigravity",
    model: "Gemini 4 Hydrogen (High)",
    modelDisplay: "Gemini 4 Hydrogen (High)",
    modelResolved: "Gemini 4 Hydrogen (High)",
    requests: 10,
    inputOther: 1000,
    output: 500,
    inputCacheRead: 9000,
    inputCacheCreation: 0,
  });
  const neon = peerRecord({
    tool: "antigravity",
    model: "Gemini 4 Neon (XHigh)",
    modelDisplay: "Gemini 4 Neon (XHigh)",
    modelResolved: "Gemini 4 Neon (XHigh)",
    requests: 5,
    inputOther: 2000,
    output: 1000,
    inputCacheRead: 2000,
    inputCacheCreation: 0,
  });
  const merged = mergePeerUsage(result, [hydrogen, neon], {
    device: "all",
    startDay: "2026-11-04",
    endDay: "2026-11-04",
    tool: "antigravity",
    workspace: "all",
    model: "all",
    resolved: "gemini-4-hydrogen",
  });
  assert.ok(merged);
  assert.equal(result.totals.requests, 10);
  assert.equal(result.models.length, 1);
  assert.equal(result.models[0].model, "Gemini 4 Hydrogen (High)");
  // 命中率 = cacheRead / (inputOther + cacheRead + cacheCreation) = 9000 / 10000 = 0.9（不含 output，不含 cacheWrite）
  assert.equal(result.totals.cacheHitRate, 0.9);
  assert.equal(result.models[0].cacheHitRate, 0.9);
});

test("mergePeerWorkspaces: 缓存命中率排除 output 与 cacheCreation 误记分子", () => {
  const result = { workspaces: [] };
  mergePeerWorkspaces(result, [
    peerWsRow({
      daily: { "2026-11-04": { i: 1000, o: 5000, cr: 9000, cc: 0, req: 10, credits: 0 } },
      totalTokens: 15000,
      requests: 10,
    }),
  ]);
  assert.equal(result.workspaces[0].cacheHitRate, 0.9);
});

test("mergePeerUsage: 滚动窗口下对端请求记录按本地小时并入 hourly/hourlyByTool", () => {
  const result = localResult();
  result.hourlyByTool = { labels: ["11-04 10:00"], series: [{ key: "kimi-code", values: [1_000_000], valuesCost: [1.5] }] };
  const now = new Date(2026, 10, 4, 10).getTime();
  const sinceMs = now - 24 * 3600_000; // 覆盖 11-03 10:00 起
  const merged = mergePeerUsage(result, [
    peerRecord({ time: new Date(2026, 10, 4, 10).getTime(), requests: 1, inputOther: 100, output: 50, inputCacheRead: 200, inputCacheCreation: 25, costCny: 0.4, session: "s-a" }),
    peerRecord({ tool: "codex", model: "gpt-6", modelResolved: "gpt-6", time: new Date(2026, 10, 4, 9).getTime(), requests: 1, inputOther: 10, output: 5, inputCacheRead: 20, inputCacheCreation: 0, costCny: 0.2, session: "s-b" }),
  ], {
    device: "all",
    sinceMs,
    tool: "all",
    workspace: "all",
    model: "all",
    resolved: "all",
  });
  assert.ok(merged, "merge happened");
  // hourly: 本机 10:00 + 对端 10:00 合并,对端独有 09:00 补行,按时间排序
  assert.deepStrictEqual(result.hourly.map((h) => h.label), ["11-04 09:00", "11-04 10:00"]);
  const h10 = result.hourly.find((h) => h.label === "11-04 10:00");
  assert.strictEqual(h10.totalTokens, 37_000_000 + 375, "peer hour merged into existing row");
  const h9 = result.hourly.find((h) => h.label === "11-04 09:00");
  assert.strictEqual(h9.totalTokens, 35, "peer-only hour appended");
  // hourlyByTool: 轴 = 合并后的 labels,对端 codex 补新系列
  assert.deepStrictEqual(result.hourlyByTool.labels, ["11-04 09:00", "11-04 10:00"]);
  const byKey = new Map(result.hourlyByTool.series.map((s) => [s.key, s]));
  const kimi = byKey.get("kimi-code");
  assert.deepStrictEqual(kimi.values, [0, 1_000_000], "kimi values aligned to merged labels");
  const claude = byKey.get("claude");
  assert.deepStrictEqual(claude.values, [0, 375], "claude peer merged into existing label");
  const codex = byKey.get("codex");
  assert.deepStrictEqual(codex.values, [35, 0], "codex peer series present");
  assert.deepStrictEqual(codex.valuesCost, [0.2, 0], "codex hourly cost present");
  // dailyByTool 重建不得丢 valuesCost(费用模式折线图依赖它)
  const daySeries = new Map(result.dailyByTool.series.map((x) => [x.key, x]));
  assert.ok(daySeries.get("codex").valuesCost.length === result.dailyByTool.dates.length, "daily valuesCost kept after rebuild");
  assert.ok(daySeries.get("codex").valuesCost.some((v) => v > 0), "daily valuesCost has peer cost");
});

test("mergePeerUsage: dailyByModel includes peer model×day tokens", () => {
  const result = localResult();
  result.dailyByModel = {
    dates: ["2026-11-04"],
    totals: [{ date: "2026-11-04", totalTokens: 100, costCny: 0, requests: 1 }],
    series: [{ key: "local-only", label: "local-only", modelDisplay: "local-only", values: [100] }],
  };
  const t = new Date(2026, 10, 4, 10).getTime();
  mergePeerUsage(result, [
    peerRecord({
      tool: "codex",
      model: "peer-model",
      modelResolved: "peer-model",
      time: t,
      requests: 1,
      inputOther: 40,
      output: 10,
      inputCacheRead: 0,
      inputCacheCreation: 0,
      costCny: 0.05,
      session: "pd1",
    }),
  ], { device: "all", tool: "all", workspace: "all", model: "all", resolved: "all" });
  const series = new Map((result.dailyByModel.series || []).map((s) => [s.key, s]));
  assert.ok(series.has("peer-model"), "peer model series present");
  const idx = result.dailyByModel.dates.indexOf("2026-11-04");
  assert.ok(idx >= 0);
  assert.strictEqual(series.get("peer-model").values[idx], 50);
});

test("mergePeerUsage: same modelResolved from two peer tools merges tools[]", () => {
  const result = localResult();
  const t = new Date(2026, 10, 4, 10).getTime();
  mergePeerUsage(result, [
    peerRecord({
      tool: "claude",
      model: "shared-y",
      modelResolved: "shared-y",
      time: t,
      requests: 1,
      inputOther: 100,
      output: 50,
      inputCacheRead: 0,
      inputCacheCreation: 0,
      costCny: 0.1,
      session: "p1",
    }),
    peerRecord({
      tool: "codex",
      model: "shared-y",
      modelResolved: "shared-y",
      time: t,
      requests: 1,
      inputOther: 200,
      output: 100,
      inputCacheRead: 0,
      inputCacheCreation: 0,
      costCny: 0.2,
      session: "p2",
    }),
  ], { device: "all", tool: "all", workspace: "all", model: "all", resolved: "all" });
  const row = (result.models || []).find((m) => m.modelResolved === "shared-y" || m.model === "shared-y");
  assert.ok(row, "merged peer model");
  assert.deepStrictEqual([...row.tools].sort(), ["claude", "codex"]);
  assert.strictEqual(row.tool, "codex", "primary is highest-token tool");
  assert.strictEqual(row.requests, 2);
});

test("mergePeerRequestDetail: peer workspace filter aggregates tools/models from v7 rows", () => {
  const empty = {
    totals: {
      requests: 0, inputOther: 0, output: 0, inputCacheRead: 0, inputCacheCreation: 0,
      costCny: 0, credits: 0, totalTokens: 0, cacheHitRate: 0, cacheSavedCny: 0,
    },
    daily: [],
    dailyByTool: { dates: [], totals: [], series: [] },
    dailyByModel: { dates: [], totals: [], series: [] },
    tools: [],
    models: [],
  };
  const t = Date.parse("2026-11-28T12:00:00");
  const rows = [
    {
      peerRequest: true,
      device: "box",
      tool: "cursor",
      model: "gpt-5",
      modelDisplay: "GPT-5",
      modelResolved: "gpt-5",
      time: t,
      workspaceKey: "peer:abcd1234",
      workspaceName: "demo",
      inputOther: 100,
      output: 20,
      inputCacheRead: 0,
      inputCacheCreation: 0,
      costCny: 0.01,
      credits: 0,
    },
    {
      peerRequest: true,
      device: "box",
      tool: "cursor",
      model: "gpt-5",
      modelDisplay: "GPT-5",
      modelResolved: "gpt-5",
      time: t,
      workspaceKey: "peer:other",
      workspaceName: "other",
      inputOther: 999,
      output: 0,
      inputCacheRead: 0,
      inputCacheCreation: 0,
      costCny: 0,
      credits: 0,
    },
  ];
  const devices = mergePeerRequestDetail(empty, rows, { workspace: "peer:abcd1234" });
  assert.deepStrictEqual(devices, ["box"]);
  assert.strictEqual(empty.totals.requests, 1);
  assert.strictEqual(empty.totals.totalTokens, 120);
  assert.strictEqual(empty.tools.length, 1);
  assert.strictEqual(empty.tools[0].tool, "cursor");
  assert.strictEqual(empty.models.length, 1);
  assert.ok(empty.peerMerged?.requestDetail);
  assert.ok(empty.dailyByModel.series.some((s) => s.key === "gpt-5"));
});
