/**
 * 对端用量合并 —— 数据整理层。
 *
 * 分层约定:采集/存储/整理在 store/buckets/aggregate 与本模块,
 * server.js 只做路由编排与显示货币转换,前端只做展示。
 * 对端数据不在 SQLite 行存里(来自同步摘要的服务进程内存缓存),
 * 因此合并逻辑独立于 store.js 放在这里,消费 store 的查询结果骨架。
 */

const { dayKey } = require("./aggregate");
const { newBucket, foldRecordInto } = require("./buckets");
const { applyAssumedCacheToAggregate } = require("./assumed-cache");
const { costForUsage } = require("./pricing");

/** Fold peer summary records into per-device day-buckets for /api/summary. */
function peerBucketsFromRecords(peerRecords) {
  const byDevice = new Map();
  for (const rec of peerRecords || []) {
    if (!byDevice.has(rec.device)) {
      byDevice.set(rec.device, newBucket(`${rec.device}:peer`, null));
    }
    foldRecordInto(byDevice.get(rec.device), rec);
  }
  return byDevice;
}

function usageHitRate(t) {
  const denom = (t.inputOther || 0) + (t.inputCacheRead || 0) + (t.inputCacheCreation || 0);
  return denom > 0 ? (t.inputCacheRead || 0) / denom : 0;
}

function peerMatchesResolved(record, resolved) {
  if (!resolved || resolved === "all") return true;
  if (record.modelResolved === resolved || record.priceId === resolved || record.model === resolved) return true;
  const { resolveModelIdentity } = require("./model-identity");
  if (resolveModelIdentity(record.model).pricingKey === resolved) return true;
  const { matchRow } = require("./pricing");
  const row = matchRow(record.model);
  return Boolean(row && row.id === resolved);
}

/**
 * 把对端设备(同步摘要,日/model 粒度)并进当日/模型查询结果。
 * 对端只同步到天:合并 totals/daily/tools/dailyByTool/models/sessions;
 * 滚动窗口(sinceMs,如 24h)内对端请求级记录带真实时间戳,额外按本地
 * 小时分桶并入 hourly/hourlyByTool,保证排行榜与折线图同口径。
 * sinceMs 也用于按记录时间过滤;对端按 std 档估算缓存节省。
 */
const { parseListParam, matchesList } = require("./list-filter");
const { isToolHidden } = require("./tool-visibility");

function mergePeerUsage(result, records, { device, startDay, endDay, sinceMs, untilMs = null, tool, workspace, model, resolved, fxRate, customPrices, hiddenTools = [] }) {
  // Day-aggregate peer merge has no per-request workspace; concrete peer:ws
  // filters use mergePeerRequestDetail instead.
  if (!result || (workspace && workspace !== "all")) return null;
  // 与 store.usageQuery 一致：仅滚动/当天/<=48h 的窗口按小时分桶，长自定义区间保持按天。
  const hourlyWindow = Boolean(sinceMs && (!untilMs || untilMs - sinceMs <= 48 * 3600_000));
  const toolList = parseListParam(tool);
  const modelList = parseListParam(model);
  const resolvedList = parseListParam(resolved);
  const deviceList = Array.isArray(device) ? device : parseListParam(device);
  const rows = records.filter((r) => {
    if (deviceList) {
      if (!deviceList.includes(r.device)) return false;
    } else if (device !== "all" && r.device !== device) {
      return false;
    }
    if (isToolHidden(hiddenTools, r.device || "local", r.tool)) return false;
    if (sinceMs && Number(r.time || 0) < sinceMs) return false;
    if (untilMs && Number(r.time || 0) >= untilMs) return false;
    const day = dayKey(r.time);
    if (startDay && day < startDay) return false;
    if (endDay && day > endDay) return false;
    if (!matchesList(toolList, r.tool)) return false;
    if (modelList && !modelList.includes(r.model) && !modelList.includes(r.modelResolved)) return false;
    if (resolvedList && !resolvedList.some((id) => peerMatchesResolved(r, id))) return false;
    return true;
  });
  if (!rows.length) return null;

  const zero = () => ({ requests: 0, inputOther: 0, output: 0, inputCacheRead: 0, inputCacheCreation: 0, costCny: 0, credits: 0, totalTokens: 0, cacheSavedCny: 0 });
  const hitRate = usageHitRate;
  // 对端记录不带计价档位,按标准档估算缓存节省(仅影响分时计价类模型)。
  const { priceForCell } = require("./pricing");
  const savedFor = (r) => {
    const price = priceForCell(r.modelResolved || r.model, "std", { fxRate, customPrices });
    if (!price || !Number.isFinite(price.input) || !Number.isFinite(price.cacheHit)) return 0;
    const saved = ((r.inputCacheRead || 0) * (price.input - price.cacheHit)) / 1e6;
    return saved > 0 ? saved : 0;
  };

  const acc = zero();
  const devices = new Set();
  const sessionsByTool = new Map();
  const byDay = new Map();
  const byModel = new Map();
  const byModelDay = new Map();
  const byTool = new Map();
  const byToolDay = new Map();
  const byHourPeer = new Map();
  const byToolHourPeer = new Map();
  const byModelHourPeer = new Map();

  for (const r of rows) {
    const requests = Number.isFinite(Number(r.requests)) ? Number(r.requests) : 1;
    const tokens = (r.inputOther || 0) + (r.output || 0) + (r.inputCacheRead || 0) + (r.inputCacheCreation || 0);
    const saved = savedFor(r);
    const add = (target) => {
      target.requests += requests;
      target.inputOther += r.inputOther || 0;
      target.output += r.output || 0;
      target.inputCacheRead += r.inputCacheRead || 0;
      target.inputCacheCreation += r.inputCacheCreation || 0;
      target.costCny += r.costCny || 0;
      target.cacheSavedCny = (target.cacheSavedCny || 0) + saved;
      target.credits += r.credits || 0;
      target.totalTokens += tokens;
    };
    add(acc);
    devices.add(r.device);
    if (r.session) {
      if (!sessionsByTool.has(r.tool)) sessionsByTool.set(r.tool, new Set());
      sessionsByTool.get(r.tool).add(String(r.session));
    }

    const day = dayKey(r.time);
    // 与 store 路径同口径的模型定价键(大小写归并),小时桶与天桶共用
    const mk = String(r.modelResolved || r.model || "").toLowerCase();
    if (!byDay.has(day)) byDay.set(day, zero());
    add(byDay.get(day));

    if (!byTool.has(r.tool)) byTool.set(r.tool, zero());
    add(byTool.get(r.tool));
    const tk = `${r.tool}\u0000${day}`;
    if (!byToolDay.has(tk)) byToolDay.set(tk, zero());
    add(byToolDay.get(tk));

    // 滚动窗口内按本地小时分桶(与 store 的 day+hour 单元同构)
    if (hourlyWindow) {
      const hh = String(new Date(Number(r.time) || 0).getHours()).padStart(2, "0");
      const hk = `${day}\u0000${hh}`;
      if (!byHourPeer.has(hk)) byHourPeer.set(hk, zero());
      add(byHourPeer.get(hk));
      const thk = `${r.tool}\u0000${day}\u0000${hh}`;
      if (!byToolHourPeer.has(thk)) byToolHourPeer.set(thk, zero());
      add(byToolHourPeer.get(thk));
      const mhk = `${mk}\u0000${day}\u0000${hh}`;
      if (!byModelHourPeer.has(mhk)) byModelHourPeer.set(mhk, zero());
      add(byModelHourPeer.get(mhk));
    }

    if (!byModel.has(mk)) {
      byModel.set(mk, {
        model: r.model,
        modelDisplay: r.modelDisplay || r.model,
        modelResolved: r.modelResolved || r.model,
        tool: r.tool,
        tools: [r.tool],
        _toolTokens: Object.create(null),
        priceId: r.priceId || null,
        costEstimated: Boolean(r.costEstimated),
        estReq: 0,
        ...zero(),
      });
    }
    const mrow = byModel.get(mk);
    add(mrow);
    const tok = (r.inputOther || 0) + (r.output || 0) + (r.inputCacheRead || 0) + (r.inputCacheCreation || 0);
    mrow._toolTokens[r.tool] = (mrow._toolTokens[r.tool] || 0) + tok;
    if (!mrow.tools.includes(r.tool)) mrow.tools.push(r.tool);
    if (r.costEstimated) mrow.costEstimated = true;
    if (!mrow.priceId && r.priceId) mrow.priceId = r.priceId;
    const md = `${mk}\u0000${day}`;
    if (!byModelDay.has(md)) byModelDay.set(md, zero());
    add(byModelDay.get(md));
  }

  for (const key of Object.keys(acc)) result.totals[key] = (result.totals[key] || 0) + acc[key];
  result.totals.cacheHitRate = hitRate(result.totals);

  const dailyMap = new Map((result.daily || []).map((row) => [row.date, row]));
  for (const [date, t] of byDay) {
    const row = dailyMap.get(date) || { date, ...zero() };
    for (const key of Object.keys(zero())) row[key] = (row[key] || 0) + t[key];
    row.cacheHitRate = hitRate(row);
    dailyMap.set(date, row);
  }
  result.daily = [...dailyMap.values()].sort((a, b) => (a.date < b.date ? -1 : 1));

  // 按工具行 + 连续日期的每工具日序列(与 store 路径同构),label/color 由响应层补。
  const toolMap = new Map((result.tools || []).map((row) => [row.tool, row]));
  for (const [id, t] of byTool) {
    const row = toolMap.get(id);
    if (!row) {
      t.tool = id;
      t.cacheHitRate = hitRate(t);
      toolMap.set(id, t);
      continue;
    }
    for (const key of Object.keys(zero())) row[key] = (row[key] || 0) + t[key];
    row.cacheHitRate = hitRate(row);
  }
  result.tools = [...toolMap.values()].sort((a, b) => b.totalTokens - a.totalTokens);

  const dbt = result.dailyByTool || { dates: [], totals: [], series: [] };
  const valueMap = new Map(dbt.series.map((s) => [s.key, new Map(dbt.dates.map((date, i) => [date, s.values[i] || 0]))]));
  // 费用序列与本机 tokens 序列同轴,合并时同步累加,重建时不能丢
  const costMap = new Map(dbt.series.map((s) => [s.key, new Map(dbt.dates.map((date, i) => [date, (s.valuesCost || [])[i] || 0]))]));
  const totalsMap = new Map(dbt.dates.map((date, i) => [date, dbt.totals[i] || { date, totalTokens: 0, costCny: 0, requests: 0 }]));
  for (const [date, t] of byDay) {
    if (!totalsMap.has(date)) totalsMap.set(date, { date, totalTokens: 0, costCny: 0, requests: 0 });
    const row = totalsMap.get(date);
    row.totalTokens += t.totalTokens;
    row.costCny += t.costCny;
    row.requests += t.requests;
  }
  for (const [tk, t] of byToolDay) {
    const [id, date] = tk.split("\u0000");
    if (!valueMap.has(id)) valueMap.set(id, new Map());
    if (!costMap.has(id)) costMap.set(id, new Map());
    const m = valueMap.get(id);
    m.set(date, (m.get(date) || 0) + t.totalTokens);
    costMap.get(id).set(date, (costMap.get(id).get(date) || 0) + t.costCny);
  }
  const mergedDates = [...totalsMap.keys()].sort();
  result.dailyByTool = {
    dates: mergedDates,
    totals: mergedDates.map((date) => totalsMap.get(date)),
    series: [...valueMap.entries()].map(([key, m]) => ({
      key,
      values: mergedDates.map((date) => m.get(date) || 0),
      valuesCost: mergedDates.map((date) => (costMap.get(key) || new Map()).get(date) || 0),
    })),
  };

  // 滚动窗口:对端小时桶并入 hourly(对端独有的小时补行,再按时间排序)
  if (sinceMs && byHourPeer.size) {
    result.hourly = result.hourly || [];
    const rowByLabel = new Map(result.hourly.map((row) => [row.label, row]));
    for (const [hk, t] of byHourPeer) {
      const [d, hh] = hk.split("\u0000");
      const label = `${d.slice(5)} ${hh}:00`;
      const row = rowByLabel.get(label);
      if (row) {
        for (const key of Object.keys(zero())) row[key] = (row[key] || 0) + t[key];
        row.cacheHitRate = hitRate(row);
      } else {
        const nr = { hour: Number(hh), day: d, label, ...t, cacheHitRate: hitRate(t) };
        rowByLabel.set(label, nr);
        result.hourly.push(nr);
      }
    }
    result.hourly.sort((a, b) => {
      const ka = `${a.day || ""} ${String(a.hour).padStart(2, "0")}`;
      const kb = `${b.day || ""} ${String(b.hour).padStart(2, "0")}`;
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    });
  }

  // 滚动窗口:hourlyByTool 以合并后的 hourly labels 为轴重建(含对端)
  if (sinceMs && byToolHourPeer.size) {
    const labels = (result.hourly || []).map((h) => h.label);
    const hbt = result.hourlyByTool || { labels: [], series: [] };
    const map = new Map();
    for (const s of hbt.series || []) {
      map.set(s.key, {
        tokens: new Map((hbt.labels || []).map((l, i) => [l, s.values[i] || 0])),
        cost: new Map((hbt.labels || []).map((l, i) => [l, (s.valuesCost || [])[i] || 0])),
      });
    }
    for (const [thk, t] of byToolHourPeer) {
      const [id, d, hh] = thk.split("\u0000");
      const label = `${d.slice(5)} ${hh}:00`;
      if (!map.has(id)) map.set(id, { tokens: new Map(), cost: new Map() });
      const mm = map.get(id);
      mm.tokens.set(label, (mm.tokens.get(label) || 0) + t.totalTokens);
      mm.cost.set(label, (mm.cost.get(label) || 0) + t.costCny);
    }
    result.hourlyByTool = {
      labels,
      series: [...map.entries()].map(([key, mm]) => ({
        key,
        values: labels.map((l) => mm.tokens.get(l) || 0),
        valuesCost: labels.map((l) => mm.cost.get(l) || 0),
      })),
    };
  }

  // 滚动窗口:hourlyByModel 与 hourlyByTool 同口径并入对端小时桶,
  // 否则按模型趋势会漏掉对端设备(如 WSL)的用量。
  if (sinceMs && byModelHourPeer.size) {
    const labels = (result.hourly || []).map((h) => h.label);
    const hbm = result.hourlyByModel || { labels: [], series: [] };
    const map = new Map();
    const meta = new Map();
    for (const s of hbm.series || []) {
      map.set(s.key, {
        tokens: new Map((hbm.labels || []).map((l, i) => [l, s.values[i] || 0])),
        cost: new Map((hbm.labels || []).map((l, i) => [l, (s.valuesCost || [])[i] || 0])),
      });
      meta.set(s.key, { label: s.label, modelDisplay: s.modelDisplay });
    }
    for (const [mhk, t] of byModelHourPeer) {
      const [id, d, hh] = mhk.split("\u0000");
      const label = `${d.slice(5)} ${hh}:00`;
      if (!map.has(id)) map.set(id, { tokens: new Map(), cost: new Map() });
      const mm = map.get(id);
      mm.tokens.set(label, (mm.tokens.get(label) || 0) + t.totalTokens);
      mm.cost.set(label, (mm.cost.get(label) || 0) + t.costCny);
    }
    result.hourlyByModel = {
      labels,
      series: [...map.entries()]
        .map(([key, mm]) => ({
          key,
          label: meta.get(key)?.label,
          modelDisplay: meta.get(key)?.modelDisplay,
          values: labels.map((l) => mm.tokens.get(l) || 0),
          valuesCost: labels.map((l) => mm.cost.get(l) || 0),
        }))
        .sort((a, b) => b.values.reduce((n, v) => n + v, 0) - a.values.reduce((n, v) => n + v, 0)),
    };
  }

  // 会话数:对端请求级记录带 session id(仅请求窗口内,近似值)。
  if (sessionsByTool.size) {
    result.sessions = result.sessions || { total: 0, byTool: {} };
    for (const [id, set] of sessionsByTool) {
      result.sessions.byTool[id] = (result.sessions.byTool[id] || 0) + set.size;
      result.sessions.total += set.size;
    }
  }

  const modelMap = new Map(
    (result.models || []).map((row) => [String(row.modelResolved || row.model || "").toLowerCase(), row])
  );
  for (const [mk, t] of byModel) {
    const row = modelMap.get(mk);
    if (!row) {
      const rankedPeer = Object.entries(t._toolTokens || {}).sort((a, b) => b[1] - a[1]);
      t.tools = rankedPeer.length ? rankedPeer.map(([id]) => id) : t.tools || [t.tool];
      t.tool = t.tools[0] || t.tool;
      delete t._toolTokens;
      t.cacheHitRate = hitRate(t);
      modelMap.set(mk, t);
      continue;
    }
    const combinedTokens = Object.create(null);
    const localTok = row.totalTokens || 0;
    const primary = row.tool || (row.tools && row.tools[0]);
    if (primary && localTok > 0) combinedTokens[primary] = localTok;
    for (const id of row.tools || (row.tool ? [row.tool] : [])) {
      if (combinedTokens[id] == null) combinedTokens[id] = 0;
    }
    for (const [id, n] of Object.entries(t._toolTokens || {})) {
      combinedTokens[id] = (combinedTokens[id] || 0) + n;
    }
    for (const key of ["requests", "inputOther", "output", "inputCacheRead", "inputCacheCreation", "costCny", "credits", "totalTokens", "estReq", "cacheSavedCny"]) {
      row[key] = (row[key] || 0) + (t[key] || 0);
    }
    row.cacheHitRate = hitRate(row);
    if (t.costEstimated) row.costEstimated = true;
    if (!row.priceId && t.priceId) row.priceId = t.priceId;
    const ranked = Object.entries(combinedTokens).sort((a, b) => b[1] - a[1]);
    row.tools = ranked.length ? ranked.map(([id]) => id) : row.tools || (row.tool ? [row.tool] : []);
    row.tool = row.tools[0] || row.tool || t.tool;
    delete t._toolTokens;
  }
  for (const row of modelMap.values()) {
    if (!row.tools || !row.tools.length) row.tools = row.tool ? [row.tool] : [];
  }
  result.models = [...modelMap.values()].sort((a, b) => b.totalTokens - a.totalTokens);

  // Merge peer model×day into dailyByModel (same axis as local store path).
  if (byModelDay.size) {
    const dbm = result.dailyByModel || { dates: [], totals: [], series: [] };
    const dates = mergedDates.length ? mergedDates : (dbm.dates || []);
    const seriesMap = new Map(
      (dbm.series || [])
        .filter((s) => !s.isOthers)
        .map((s) => [s.key, { ...s, values: new Map((dbm.dates || []).map((d, i) => [d, s.values[i] || 0])) }])
    );
    for (const [md, t] of byModelDay) {
      const [mk, date] = md.split("\u0000");
      if (!seriesMap.has(mk)) {
        const mrow = modelMap.get(mk);
        seriesMap.set(mk, {
          key: mk,
          label: mrow?.modelDisplay || mrow?.model || mk,
          modelDisplay: mrow?.modelDisplay || mrow?.model || mk,
          values: new Map(),
        });
      }
      const s = seriesMap.get(mk);
      s.values.set(date, (s.values.get(date) || 0) + t.totalTokens);
    }
    const rankedKeys = [...seriesMap.keys()].sort((a, b) => {
      const sum = (key) => dates.reduce((n, d) => n + (seriesMap.get(key).values.get(d) || 0), 0);
      return sum(b) - sum(a);
    });
    const TOP = 8;
    const topKeys = rankedKeys.slice(0, TOP);
    const topSet = new Set(topKeys);
    result.dailyByModel = {
      dates,
      totals: result.dailyByTool?.totals || dbm.totals || dates.map((date) => ({ date, totalTokens: 0, costCny: 0, requests: 0 })),
      series: [
        ...topKeys.map((key) => {
          const s = seriesMap.get(key);
          return {
            key,
            label: s.label,
            modelDisplay: s.modelDisplay,
            values: dates.map((date) => s.values.get(date) || 0),
          };
        }),
        ...(rankedKeys.length > TOP
          ? [{
              key: "__others__",
              label: "others",
              modelDisplay: "others",
              isOthers: true,
              values: dates.map((date) => {
                let sum = 0;
                for (const key of rankedKeys) {
                  if (topSet.has(key)) continue;
                  sum += seriesMap.get(key).values.get(date) || 0;
                }
                return sum;
              }),
            }]
          : []),
      ],
    };
  }

  // 合并后再次套用：对端摘要可能把「本机未达 2M」的零命中模型抬过阈值。
  const toolById = new Map((result.tools || []).map((row) => [row.tool, row]));
  applyAssumedCacheToAggregate({
    models: result.models,
    totals: result.totals,
    byTool: toolById,
    reprice: (m) =>
      costForUsage(m.modelResolved || m.model, m, {
        settings: { fxRate, customPrices },
      }),
  });
  for (const m of result.models) {
    if (m.cacheAssumed) m.cacheHitRate = hitRate(m);
  }
  result.tools = [...toolById.values()].sort((a, b) => b.totalTokens - a.totalTokens);
  result.models.sort((a, b) => b.totalTokens - a.totalTokens);

  return { devices: [...devices].sort(), totals: acc };
}

/**
 * 合并对端的工作区日汇总。对端工作区键是加盐哈希,若本机存在同名
 * 工作区(同一路径)则并入同一行,否则作为独立行追加。
 * 返回参与合并的设备名数组;无数据返回 null。
 */
function mergePeerWorkspaces(result, rows) {
  if (!rows || !rows.length || !Array.isArray(result.workspaces)) return null;
  const byName = new Map();
  const byKey = new Map();
  for (const w of result.workspaces) {
    if (w.workspaceName) byName.set(w.workspaceName, w);
    if (w.workspaceKey) byKey.set(w.workspaceKey, w);
  }
  const devices = new Set();
  let merged = false;
  for (const row of rows) {
    const tokens = Number(row.totalTokens) || 0;
    const requests = Number(row.requests) || 0;
    if (!tokens && !requests) continue;
    for (const d of row.devices || []) devices.add(d);
    const name = row.workspaceName || null;
    // Prefer the decrypted real path (sync.workspaceSecret on both ends):
    // it merges a peer workspace into the same local row when the path
    // exists on both machines; fall back to display-name matching.
    let target = row.resolvedKey ? byKey.get(row.resolvedKey) : null;
    if (!target && name) target = byName.get(name);
    if (!target) {
      target = {
        workspaceKey: row.workspaceKey,
        resolvedKey: row.resolvedKey || null,
        workspaceName: name || `对端工作区 ${String(row.workspaceKey || "").slice(-8)}`,
        requests: 0,
        totalTokens: 0,
        inputOther: 0,
        output: 0,
        inputCacheRead: 0,
        inputCacheCreation: 0,
        credits: 0,
        devices: [],
        tools: [],
      };
      result.workspaces.push(target);
      if (name && !byName.has(name)) byName.set(name, target);
      if (row.resolvedKey && !byKey.has(row.resolvedKey)) byKey.set(row.resolvedKey, target);
    } else if (row.resolvedKey && !target.resolvedKey) {
      target.resolvedKey = row.resolvedKey;
    }
    // Carry the peer's provenance into the merged row: without devices the
    // panel renders "?" and without tools the contributor list is blank — and a
    // same-name LOCAL row must disclose that it also contains peer tokens.
    if (!Array.isArray(target.devices)) target.devices = [];
    for (const d of row.devices || []) {
      if (!target.devices.includes(d)) target.devices.push(d);
    }
    if (!Array.isArray(target.tools)) target.tools = [];
    const toolIndex = new Map(target.tools.map((x, i) => [x.tool, i]));
    for (const t of row.tools || []) {
      const i = toolIndex.get(t.tool);
      if (i == null) {
        toolIndex.set(t.tool, target.tools.length);
        target.tools.push({ ...t });
      } else {
        target.tools[i].totalTokens = (target.tools[i].totalTokens || 0) + (t.totalTokens || 0);
        target.tools[i].requests = (target.tools[i].requests || 0) + (t.requests || 0);
      }
    }
    target.requests += requests;
    target.totalTokens += tokens;
    target.credits += Number(row.credits) || 0;
    for (const c of Object.values(row.daily || {})) {
      target.inputOther += Number(c.i) || 0;
      target.output += Number(c.o) || 0;
      target.inputCacheRead += Number(c.cr) || 0;
      target.inputCacheCreation += Number(c.cc) || 0;
    }
    target.cacheHitRate = usageHitRate(target);
    merged = true;
  }
  if (!merged) return null;
  result.workspaces.sort((a, b) => b.totalTokens - a.totalTokens);
  return [...devices].sort();
}

function normalizePeerWsKey(key) {
  const s = String(key || "");
  if (!s || s === "all") return null;
  return s.startsWith("peer:") ? s : `peer:${s}`;
}

/**
 * 筛选同步 v6/v7 请求级对端行（peerRequest===true），不含日汇总合成行。
 * workspace 支持 peer:<hash> 或逗号多值。
 */
function filterPeerRequestRows(peerRecords, {
  device = "all",
  fromMs = 0,
  toMs = null,
  tool = "all",
  model = "all",
  resolved = "all",
  workspace = "all",
  hiddenTools = [],
} = {}) {
  const toolList = parseListParam(tool);
  const modelList = parseListParam(model);
  const resolvedList = parseListParam(resolved);
  const deviceList = Array.isArray(device) ? device : parseListParam(device);
  const wsRaw = parseListParam(workspace);
  const wsKeys = wsRaw ? new Set(wsRaw.map(normalizePeerWsKey).filter(Boolean)) : null;
  const rows = [];
  for (const r of peerRecords || []) {
    if (!r || r.peerRequest !== true) continue;
    if (deviceList) {
      if (!deviceList.includes(r.device)) continue;
    } else if (device !== "all" && device !== "local" && r.device !== device) {
      continue;
    }
    if (isToolHidden(hiddenTools, r.device || "local", r.tool)) continue;
    const t = Number(r.time) || 0;
    if (fromMs && t < fromMs) continue;
    if (toMs && t >= toMs) continue;
    if (!matchesList(toolList, r.tool)) continue;
    if (modelList && !modelList.includes(r.model) && !modelList.includes(r.modelResolved)) continue;
    if (resolvedList && !resolvedList.some((id) => peerMatchesResolved(r, id))) continue;
    if (wsKeys) {
      const key = normalizePeerWsKey(r.workspaceKey);
      if (!key || !wsKeys.has(key)) continue;
    }
    rows.push(r);
  }
  rows.sort((a, b) => (Number(b.time) || 0) - (Number(a.time) || 0));
  return rows;
}

function shapePeerRequestRow(r) {
  return {
    time: r.time,
    tool: r.tool,
    model: r.model,
    modelDisplay: r.modelDisplay || r.model,
    modelResolved: r.modelResolved || r.model,
    workspaceKey: r.workspaceKey || null,
    workspaceName: r.workspaceName || null,
    inputOther: r.inputOther || 0,
    output: r.output || 0,
    inputCacheRead: r.inputCacheRead || 0,
    inputCacheCreation: r.inputCacheCreation || 0,
    totalTokens:
      (r.inputOther || 0) + (r.output || 0) + (r.inputCacheRead || 0) + (r.inputCacheCreation || 0),
    requests: 1,
    credits: r.credits || 0,
    costCny: r.costCny || 0,
    costEstimated: !!r.costEstimated,
    session: r.session || null,
    latencyMs: r.latencyMs ?? null,
    firstTokenMs: r.firstTokenMs ?? null,
    durationMs: r.durationMs ?? null,
    nativeId: r.nativeId || null,
    device: r.device || "peer",
    peer: true,
    peerRequest: true,
  };
}

/**
 * 合并本机 recordsPage 与对端 v6 请求级行并分页。
 * peer 集合有界（近 7 天）；本机按需拉取 offset+limit 窗口再合并切片。
 */
/**
 * Fill an empty usageQuery-shaped result from peer request-level rows
 * (Phase D: peer workspace / peer device detail inside the request window).
 */
function mergePeerRequestDetail(result, peerRecords, opts = {}) {
  if (!result) return null;
  let rows = filterPeerRequestRows(peerRecords, opts);
  if (opts.startDay) rows = rows.filter((r) => dayKey(r.time) >= opts.startDay);
  if (opts.endDay) rows = rows.filter((r) => dayKey(r.time) <= opts.endDay);
  if (!rows.length) return null;
  const zero = () => ({
    requests: 0, inputOther: 0, output: 0, inputCacheRead: 0, inputCacheCreation: 0,
    costCny: 0, credits: 0, totalTokens: 0, cacheSavedCny: 0,
  });
  const acc = zero();
  const byDay = new Map();
  const byTool = new Map();
  const byToolDay = new Map();
  const byModel = new Map();
  const byModelDay = new Map();
  const devices = new Set();
  for (const r of rows) {
    const tokens = (r.inputOther || 0) + (r.output || 0) + (r.inputCacheRead || 0) + (r.inputCacheCreation || 0);
    const add = (target) => {
      target.requests += 1;
      target.inputOther += r.inputOther || 0;
      target.output += r.output || 0;
      target.inputCacheRead += r.inputCacheRead || 0;
      target.inputCacheCreation += r.inputCacheCreation || 0;
      target.costCny += r.costCny || 0;
      target.credits += r.credits || 0;
      target.totalTokens += tokens;
    };
    add(acc);
    devices.add(r.device);
    const day = dayKey(r.time);
    if (!byDay.has(day)) byDay.set(day, zero());
    add(byDay.get(day));
    if (!byTool.has(r.tool)) byTool.set(r.tool, zero());
    add(byTool.get(r.tool));
    const td = `${r.tool}\u0000${day}`;
    if (!byToolDay.has(td)) byToolDay.set(td, zero());
    add(byToolDay.get(td));
    const mk = String(r.modelResolved || r.model || "").toLowerCase();
    if (!byModel.has(mk)) {
      byModel.set(mk, {
        model: r.model,
        modelDisplay: r.modelDisplay || r.model,
        modelResolved: r.modelResolved || r.model,
        tool: r.tool,
        tools: [],
        _toolTokens: Object.create(null),
        ...zero(),
      });
    }
    const mrow = byModel.get(mk);
    add(mrow);
    mrow._toolTokens[r.tool] = (mrow._toolTokens[r.tool] || 0) + tokens;
    if (!mrow.tools.includes(r.tool)) mrow.tools.push(r.tool);
    const md = `${mk}\u0000${day}`;
    if (!byModelDay.has(md)) byModelDay.set(md, zero());
    add(byModelDay.get(md));
  }
  const hit = usageHitRate;
  acc.cacheHitRate = hit(acc);
  result.totals = { ...result.totals, ...acc, cacheHitRate: acc.cacheHitRate };
  result.daily = [...byDay.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([date, t]) => ({ date, ...t, cacheHitRate: hit(t) }));
  const tools = [...byTool.entries()]
    .map(([id, row]) => ({ tool: id, ...row, cacheHitRate: hit(row) }))
    .sort((a, b) => b.totalTokens - a.totalTokens);
  result.tools = tools;
  for (const m of byModel.values()) {
    const ranked = Object.entries(m._toolTokens || {}).sort((a, b) => b[1] - a[1]);
    m.tools = ranked.map(([id]) => id);
    m.tool = m.tools[0] || m.tool;
    delete m._toolTokens;
  }
  const dates = result.daily.map((d) => d.date);
  result.dailyByTool = {
    dates,
    totals: result.daily.map((d) => ({
      date: d.date,
      totalTokens: d.totalTokens,
      costCny: d.costCny,
      requests: d.requests,
    })),
    series: tools.map((t) => ({
      key: t.tool,
      values: dates.map((date) => (byToolDay.get(`${t.tool}\u0000${date}`) || zero()).totalTokens),
    })),
  };
  const models = [...byModel.values()].sort((a, b) => b.totalTokens - a.totalTokens);
  result.models = models.map((m) => ({ ...m, cacheHitRate: hit(m) }));
  const top = models.slice(0, 8);
  const topKeys = new Set(top.map((m) => m.modelResolved || m.model));
  result.dailyByModel = {
    dates,
    totals: result.dailyByTool.totals,
    series: [
      ...top.map((m) => {
        const mk = m.modelResolved || m.model;
        return {
          key: mk,
          label: m.modelDisplay || m.model,
          modelDisplay: m.modelDisplay || m.model,
          values: dates.map((date) => (byModelDay.get(`${mk}\u0000${date}`) || zero()).totalTokens),
        };
      }),
      ...(models.length > top.length
        ? [{
            key: "__others__",
            label: "others",
            isOthers: true,
            values: dates.map((date) => {
              let sum = 0;
              for (const m of models) {
                const mk = m.modelResolved || m.model;
                if (topKeys.has(mk)) continue;
                sum += (byModelDay.get(`${mk}\u0000${date}`) || zero()).totalTokens;
              }
              return sum;
            }),
          }]
        : []),
    ],
  };
  result.peerMerged = { devices: [...devices].sort(), totals: acc, workspacesIncluded: false, requestDetail: true };
  return [...devices].sort();
}

function mergeRecordsPage({
  localPage = null,
  localStart = null,
  peerRecords = [],
  device = "all",
  fromMs = 0,
  toMs = null,
  tool = "all",
  model = "all",
  resolved = "all",
  workspace = "all",
  hiddenTools = [],
  limit = 50,
  offset = 0,
}) {
  const lim = Math.min(Math.max(1, limit | 0), 500);
  const off = Math.max(0, offset | 0);
  // Absolute local rank of localPage.rows[0]. A local-only request pushes the
  // offset into SQL, so its rows already begin at `off`; a peer merge must
  // start at rank 0 so the time-interleaved sort sees every row above the
  // window. `localPage.start` carries that rank back from the store.
  const start = Math.max(0, (localStart ?? localPage?.start ?? 0) | 0);
  const includeLocal = device === "all" || device === "local" || (typeof device === "string" && device.includes("local"));
  const includePeer = device !== "local";
  const peer = includePeer
    ? filterPeerRequestRows(peerRecords, { device, fromMs, toMs, tool, model, resolved, workspace, hiddenTools }).map(shapePeerRequestRow)
    : [];

  if (!includeLocal) {
    return {
      rows: peer.slice(off, off + lim),
      total: peer.length,
      limit: lim,
      offset: off,
      peerWindowDays: 7,
    };
  }

  const localRows = ((localPage && localPage.rows) || []).map((r) => ({
    ...r,
    device: r.device || "local",
    peer: false,
  }));
  const localTotal = (localPage && localPage.total) || 0;

  if (!includePeer || !peer.length) {
    return {
      rows: localRows.slice(off - start, off - start + lim),
      total: localTotal,
      limit: lim,
      offset: off,
      peerWindowDays: 7,
    };
  }

  // localRows and peer both begin at absolute rank `start`; shift by it so the
  // page window lines up with the offset the caller asked for.
  const merged = [...localRows, ...peer].sort((a, b) => (Number(b.time) || 0) - (Number(a.time) || 0));
  return {
    rows: merged.slice(off - start, off - start + lim),
    total: localTotal + peer.length,
    limit: lim,
    offset: off,
    peerWindowDays: 7,
  };
}

module.exports = {
  mergePeerUsage,
  mergePeerWorkspaces,
  mergePeerRequestDetail,
  peerBucketsFromRecords,
  usageHitRate,
  peerMatchesResolved,
  filterPeerRequestRows,
  mergeRecordsPage,
};
