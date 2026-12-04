"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { n, openReadOnly, emptyRecord, expandHome } = require("./base");
const { costForUsage } = require("../pricing");
const { loadSettings } = require("../settings");

/**
 * MiniMax Code (mcode) adapter.
 *
 * Reads the runtime SQLite database read-only. Official docs put the data
 * root at ~/.minimax (MINIMAX_DATA_DIR, then MAVIS_DATA_DIR). Token rows live
 * in local_runtime_token_usage — the same table CC Switch imports. input_tokens
 * is fresh input (cache is separate). reasoning_tokens are not inside
 * output_tokens, so they are added. Quota is not collected.
 *
 * Message bodies are never loaded. Timing comes from json_extract of the
 * usage object on the matching assistant row.
 */

const SQL = `
SELECT u.id, u.session_id, u.model, u.turn_id, u.ts,
       u.input_tokens, u.output_tokens, u.reasoning_tokens,
       u.cache_read_tokens, u.cache_write_tokens,
       s.workspace_dir,
       (
         SELECT json_extract(h.data_json, '$.model')
         FROM local_runtime_pi_history_rows h
         WHERE h.session_id = u.session_id AND h.created_at_ms = u.ts AND h.role = 'assistant'
           AND TRIM(COALESCE(json_extract(h.data_json, '$.model'), '')) <> ''
         ORDER BY h.id DESC LIMIT 1
       ) AS history_model,
       (
         SELECT json_extract(m.data_json, '$.usage.request_duration_ms')
         FROM local_runtime_message_rows m
         WHERE m.session_id = u.session_id AND m.role = 'assistant'
           AND (u.turn_id IS NULL OR m.turn_id = u.turn_id)
           AND m.created_at_ms >= u.ts
           AND json_extract(m.data_json, '$.usage.input_tokens') = u.input_tokens
           AND json_extract(m.data_json, '$.usage.output_tokens') = u.output_tokens
         ORDER BY m.created_at_ms LIMIT 1
       ) AS request_duration_ms,
       (
         SELECT json_extract(m.data_json, '$.usage.decode_duration_ms')
         FROM local_runtime_message_rows m
         WHERE m.session_id = u.session_id AND m.role = 'assistant'
           AND (u.turn_id IS NULL OR m.turn_id = u.turn_id)
           AND m.created_at_ms >= u.ts
           AND json_extract(m.data_json, '$.usage.input_tokens') = u.input_tokens
           AND json_extract(m.data_json, '$.usage.output_tokens') = u.output_tokens
         ORDER BY m.created_at_ms LIMIT 1
       ) AS decode_duration_ms
FROM local_runtime_token_usage u
LEFT JOIN local_runtime_sessions s ON s.session_id = u.session_id
`;

function dbPathFor(home) {
  return path.join(home, "v2", "sqlite", "runtime-state.sqlite");
}

/** Usage-row model keeps the segment after the first slash. History fallback stays whole. */
function modelName(native, history) {
  const raw = native == null ? "" : String(native).trim();
  if (raw) {
    const slash = raw.indexOf("/");
    const bare = slash >= 0 ? raw.slice(slash + 1).trim() : raw;
    return bare || "unknown";
  }
  const fromHistory = history == null ? "" : String(history).trim();
  return fromHistory || "unknown";
}

function timingOf(requestMs, decodeMs) {
  const request = Number(requestMs);
  if (!Number.isFinite(request) || request <= 0) return { latencyMs: null, firstTokenMs: null };
  const latencyMs = Math.round(request);
  const decode = Number(decodeMs);
  if (!Number.isFinite(decode) || decode < 0 || decode > request) {
    return { latencyMs, firstTokenMs: null };
  }
  return { latencyMs, firstTokenMs: Math.round(request - decode) };
}

function rowToRecord(row, settings) {
  const inputOther = n(row.input_tokens);
  const output = n(row.output_tokens) + n(row.reasoning_tokens);
  const cacheRead = n(row.cache_read_tokens);
  const cacheCreate = n(row.cache_write_tokens);
  if (inputOther + output + cacheRead + cacheCreate <= 0) return null;

  const rec = emptyRecord("minimax-code");
  const ts = n(row.ts);
  rec.time = ts > 0 && ts < 100000000000 ? ts * 1000 : ts;
  rec.model = modelName(row.model, row.history_model);
  rec.modelDisplay = rec.model;
  rec.modelResolved = rec.model;
  rec.inputOther = inputOther;
  rec.output = output;
  rec.inputCacheRead = cacheRead;
  rec.inputCacheCreation = cacheCreate;
  rec.session = row.session_id ? String(row.session_id) : null;
  rec.nativeId = row.id != null && rec.session ? `mcode:${rec.session}:${Number(row.id)}` : null;
  const dir = row.workspace_dir ? String(row.workspace_dir).trim() : "";
  rec.project = dir || null;
  rec.sessionHint = { session: rec.session };
  const timing = timingOf(row.request_duration_ms, row.decode_duration_ms);
  rec.latencyMs = timing.latencyMs;
  rec.firstTokenMs = timing.firstTokenMs;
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
  id: "minimax-code",
  label: "MiniMax Code",

  defaultHome() {
    const explicit = [process.env.MINIMAX_DATA_DIR, process.env.MAVIS_DATA_DIR]
      .map((value) => (value || "").trim())
      .find(Boolean);
    if (explicit) return path.resolve(expandHome(explicit));
    return path.join(os.homedir(), ".minimax");
  },

  isAvailable(home) {
    return fs.existsSync(dbPathFor(home));
  },

  sourceFiles(home) {
    const dbPath = dbPathFor(home);
    return [dbPath, `${dbPath}-wal`];
  },

  scan(home) {
    const dbPath = dbPathFor(home);
    const settings = (() => {
      try {
        return loadSettings();
      } catch {
        return null;
      }
    })();
    const db = openReadOnly(dbPath);
    let rows;
    try {
      rows = db.prepare(SQL).all();
    } finally {
      db.close();
    }
    const records = [];
    for (const row of rows) {
      const rec = rowToRecord(row, settings);
      if (rec) records.push(rec);
    }
    records.sort((a, b) => b.time - a.time);
    return {
      records,
      meta: {
        filesScanned: 1,
        linesSeen: rows.length,
        recordCount: records.length,
        home,
        dbPath,
        errors: [],
      },
    };
  },
};

module.exports = tool;
