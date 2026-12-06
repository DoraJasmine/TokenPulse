"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { n, openReadOnly, emptyRecord, expandHome } = require("./base");
const { zcodeDefaultHome } = require("../tool-roots");
const { costForUsage } = require("../pricing");
const { loadSettings } = require("../settings");

/**
 * ZCode tool adapter — reads model_usage from ~/.zcode/cli/db/db.sqlite
 * (SQLite, opened read-only; WAL databases are safe to read concurrently).
 *
 * Each row is one model request with full token accounting and timestamps.
 */
const SQL_ALL = `
SELECT m.rowid AS usage_rowid, m.model_id, m.session_id, m.input_tokens, m.output_tokens, m.reasoning_tokens,
       m.cache_creation_input_tokens, m.cache_read_input_tokens,
       m.computed_total_tokens, m.started_at, m.status,
       s.directory AS session_directory
FROM model_usage m
LEFT JOIN session s ON s.id = m.session_id
WHERE m.started_at < 20000000000000
ORDER BY m.started_at DESC
`;

// Rows without a finished status still carry usage; count them like
// kimicode-dashboard counts in-flight kimi turns — a request happened.
// BUT rows whose status is error/cancelled and that carry no tokens at all
// are not requests: counting them inflated the request total and put empty
// rows in "recent activity". Every other provider drops all-zero records.
function toolRowToRecord(row, settings) {
  const rec = emptyRecord("zcode");
  const startedMs = n(row.started_at);
  // zcode stores ms epoch already; guard against second-precision rows.
  rec.time = startedMs > 0 && startedMs < 100000000000 ? startedMs * 1000 : startedMs;
  rec.model = String(row.model_id || "unknown");
  rec.modelDisplay = rec.model;
  rec.modelResolved = rec.model;
  // input_tokens is the TOTAL prompt input: computed_total_tokens equals
  // input_tokens + output_tokens on every local row, and cache_read is a
  // component inside it (OpenAI-style prompt_tokens convention). Subtract
  // the cache components so tokens don't double count and the cache hit
  // rate reflects reality (~97% for GLM plans, not ~48%).
  const totalInput = n(row.input_tokens);
  const cacheRead = Math.min(n(row.cache_read_input_tokens), totalInput);
  const cacheCreate = Math.min(n(row.cache_creation_input_tokens), totalInput - cacheRead);
  rec.inputCacheRead = cacheRead;
  rec.inputCacheCreation = cacheCreate;
  rec.inputOther = Math.max(0, totalInput - cacheRead - cacheCreate);
  // reasoning_tokens is already contained in output_tokens on current builds
  // (verified: computed_total_tokens == input_tokens + output_tokens on every
  // local row). Adding it would double-count reasoning the moment a model
  // starts reporting it separately, so only fall back to it when output is 0.
  const outputTokens = n(row.output_tokens);
  rec.output = outputTokens > 0 ? outputTokens : n(row.reasoning_tokens);
  if (rec.inputOther + rec.inputCacheRead + rec.inputCacheCreation + rec.output <= 0) {
    return null;
  }
  rec.session = row.session_id ? String(row.session_id) : null;
  // Append-only table: the rowid is a stable per-request identity for
  // request-level sync / CC Switch bridging.
  rec.nativeId = row.usage_rowid != null ? `zcode:${Number(row.usage_rowid)}` : null;
  // Session workspace: the session row carries the real working directory
  // (verified against the live db — model_usage alone has no workspace, the
  // join is what makes ZCode usage attributable, contra tools.md's old note).
  const dir = row.session_directory ? String(row.session_directory).trim() : "";
  rec.project = dir || null;
  rec.sessionHint = { session: rec.session };
  const cost = costForUsage(rec.model, {
    time: rec.time,
    inputOther: rec.inputOther,
    output: rec.output,
    inputCacheRead: rec.inputCacheRead,
    inputCacheCreation: rec.inputCacheCreation,
  }, { settings });
  rec.costCny = cost.total;
  rec.costEstimated = cost.estimated;
  rec.priceId = cost.priceId;
  return rec;
}

const tool = {
  id: "zcode",
  label: "ZCode",

  defaultHome() {
    return zcodeDefaultHome();
  },

  isAvailable(home) {
    return fs.existsSync(path.join(home, "cli", "db", "db.sqlite"));
  },

  scan(home) {
    const dbPath = path.join(home, "cli", "db", "db.sqlite");
    const records = [];
    const errors = [];
    let rowCount = 0;

    const settings = (() => {
      try {
        return loadSettings();
      } catch {
        return null;
      }
    })();
    let db;
    try {
      // 库打开失败(WAL 短暂不可读等)按异常上抛,由 collect 保留上次扫描
      // 结果;若此处吞掉返回空记录,行存的空扫描守卫之外还会有一次真实清空。
      db = openReadOnly(dbPath);
    } catch (err) {
      errors.push({ file: dbPath, message: String(err && err.message ? err.message : err) });
      throw err;
    }
    try {
      const rows = db.prepare(SQL_ALL).all();
      rowCount = rows.length;
      for (const row of rows) {
        const rec = toolRowToRecord(row, settings);
        if (rec) records.push(rec);
      }
    } catch (err) {
      errors.push({ file: dbPath, message: String(err && err.message ? err.message : err) });
    } finally {
      db.close();
    }

    records.sort((a, b) => b.time - a.time);

    return {
      records,
      meta: {
        filesScanned: 1,
        linesSeen: rowCount,
        recordCount: records.length,
        home,
        dbPath,
        errors: errors.slice(0, 20),
      },
    };
  },
};

module.exports = tool;
