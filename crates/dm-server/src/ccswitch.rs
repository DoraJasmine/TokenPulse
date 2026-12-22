//! Idempotent `DoraMonitor` → CC Switch SQLite bridge (`data_source = 'dora_bridge'`).
//!
//! Guarantees:
//! - Deterministic `request_id = dora_bridge:<device>:<tool>:<model>:<day>`.
//! - Dynamic column projection (`PRAGMA table_info(proxy_request_logs)`), writing optional
//!   `latency_ms` / `first_token_ms` / `duration_ms` columns only when present in schema and
//!   backed by authentic timing data.
//! - Uses CC Switch's own `model_pricing` table when available, falling back to `DoraMonitor` USD cost.
//! - Independent sidecar ledger `<dataDir>/cc-switch-bridge-state.db`:
//!   - unchanged row hash never touches `cc-switch.db`;
//!   - rows previously bridged and later archived/pruned by CC Switch's 30-day retention
//!     are NEVER resurrected;
//!   - crash-safe commit order: `cc-switch.db` commits first, sidecar ledger follows.
//! - Coexistence guard: detects `ccs-ssh-sync` (`data_source = 'remote_sync'`) rows and per-tool
//!   watermarks (`MAX(created_at)` per `app_type`); pauses unless `allow_coexist = true`, and
//!   skips rows at/before a tool's `remote_sync` watermark even when coexisting; `reset` only
//!   deletes `data_source = 'dora_bridge'`.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result};
use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use chrono::NaiveDate;
use dm_core::Tool;
use rusqlite::{Connection, OpenFlags, params_from_iter};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio_util::sync::CancellationToken;

static BRIDGE_SYNC: std::sync::Mutex<()> = std::sync::Mutex::new(());

use crate::app_settings::{AppSettings, CcSwitchSettings};
use crate::routes::AppState;
use crate::sync::PeerCache;
use crate::usage::UsageState;
use crate::usage_query::{LocalUsage, UsageQuery};

pub const DATA_SOURCE: &str = "dora_bridge";
pub const CCS_REMOTE_SOURCE: &str = "remote_sync";
const LEDGER_FILE: &str = "cc-switch-bridge-state.db";
/// Only treat `remote_sync` rows as an active plugin conflict when written within the last 10 minutes.
/// Older rows are historical archives safely guarded by per-tool watermarks (`created_at <= wm`).
const ACTIVE_REMOTE_SYNC_WINDOW_SECS: i64 = 600;

fn is_active_remote_sync(watermarks: &BTreeMap<String, i64>, remote_sync_rows: i64) -> bool {
    if remote_sync_rows <= 0 {
        return false;
    }
    let latest = watermarks.values().copied().max().unwrap_or(0);
    if latest <= 0 {
        return false;
    }
    let now = now_unix_secs();
    latest <= now + 300 && now.saturating_sub(latest) <= ACTIVE_REMOTE_SYNC_WINDOW_SECS
}

#[derive(Debug, Clone)]
pub struct BridgeRowInput {
    pub device: String,
    pub tool: String,
    pub model: String,
    pub pricing_model: Option<String>,
    pub day: String,
    pub created_at_sec: Option<i64>,
    pub request_key: Option<String>,
    pub session_id: Option<String>,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub cache_read_tokens: i64,
    pub cache_creation_tokens: i64,
    pub total_cost_usd: f64,
    pub latency_ms: Option<i64>,
    pub first_token_ms: Option<i64>,
    pub duration_ms: Option<i64>,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeSyncReport {
    pub ok: bool,
    pub paused: bool,
    pub pause_reason: Option<String>,
    pub db_path: String,
    pub inserted: usize,
    pub updated: usize,
    pub skipped_unchanged: usize,
    pub skipped_archived: usize,
    pub skipped_watermark: usize,
    pub peer_rows: usize,
    pub local_rows: usize,
    pub remote_sync_rows: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgedDeviceStat {
    pub provider: String,
    pub app_type: String,
    pub rows: i64,
    pub latest_at: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeStatus {
    pub db_path: String,
    pub db_exists: bool,
    pub dora_bridge_rows: i64,
    pub remote_sync_rows: i64,
    pub ledger_rows: i64,
    pub conflict_detected: bool,
    pub connected_peers: usize,
    pub last_sync_at: Option<i64>,
    pub last_error: Option<String>,
    pub last_summary: Option<String>,
    pub bridged_devices: Vec<BridgedDeviceStat>,
    pub watermarks: BTreeMap<String, i64>,
    pub settings: CcSwitchSettings,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct BridgeSyncPayload {
    pub db_path: Option<String>,
    pub allow_coexist: Option<bool>,
    pub include_local: Option<bool>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct BridgeResetPayload {
    pub db_path: Option<String>,
    pub confirm: bool,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct CcSwitchSettingsPatch {
    pub enabled: Option<bool>,
    pub db_path: Option<String>,
    pub interval_sec: Option<u64>,
    pub include_local: Option<bool>,
    pub allow_coexist: Option<bool>,
}

#[derive(Debug, Clone, Copy)]
struct CcModelPrice {
    input: f64,
    output: f64,
    cache_read: f64,
    cache_creation: f64,
}

#[derive(Debug, Clone, Copy, Default)]
struct CostBreakdown {
    input: f64,
    output: f64,
    cache_read: f64,
    cache_creation: f64,
    total: f64,
}

fn format_usd_decimal(usd: f64) -> String {
    if !usd.is_finite() || usd <= 0.0 {
        return "0".to_owned();
    }
    let formatted = format!("{usd:.8}");
    let trimmed = formatted.trim_end_matches('0').trim_end_matches('.');
    if trimmed.is_empty() || trimmed == "-0" {
        "0".to_owned()
    } else {
        trimmed.to_owned()
    }
}

fn default_cc_switch_db() -> PathBuf {
    dirs::home_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(".cc-switch")
        .join("cc-switch.db")
}

fn resolve_db_path(custom: Option<&str>, saved: &str) -> PathBuf {
    match custom.map(str::trim).filter(|s| !s.is_empty()).or_else(|| {
        let trimmed = saved.trim();
        (!trimmed.is_empty()).then_some(trimmed)
    }) {
        Some(raw) => PathBuf::from(raw),
        None => default_cc_switch_db(),
    }
}

fn map_app_type(tool: &str) -> Option<&'static str> {
    match tool {
        "kimi-code" => Some("kimi"),
        "codex" => Some("codex"),
        "claude-code" => Some("claude"),
        "dsh" => Some("dsh"),
        "omp" => Some("omp"),
        "antigravity" => Some("agy"),
        "zcode" => Some("zcode"),
        _ => None,
    }
}

fn sanitize_seg(raw: &str, max_len: usize) -> String {
    raw.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') {
                c
            } else {
                '_'
            }
        })
        .take(max_len)
        .collect()
}

pub(crate) fn deterministic_request_id(row: &BridgeRowInput) -> String {
    if let Some(key) = row
        .request_key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return format!(
            "{DATA_SOURCE}:r:{}:{}",
            sanitize_seg(&row.device, 48),
            sanitize_seg(key, 120),
        );
    }
    format!(
        "{DATA_SOURCE}:{}:{}:{}:{}",
        sanitize_seg(&row.device, 48),
        sanitize_seg(&row.tool, 32),
        sanitize_seg(&row.model, 80),
        sanitize_seg(&row.day, 16)
    )
}

fn row_hash(row: &BridgeRowInput, resolved_cost_usd: f64) -> String {
    let mut h = Sha256::new();
    h.update(format!(
        "v2|{}|{}|{}|{}|{}|{:.8}|{:?}|{:?}|{:?}",
        row.model,
        row.input_tokens,
        row.output_tokens,
        row.cache_read_tokens,
        row.cache_creation_tokens,
        resolved_cost_usd,
        row.latency_ms,
        row.first_token_ms,
        row.duration_ms
    ));
    hex::encode(h.finalize())
}

fn day_to_unix_secs(day: &str) -> i64 {
    NaiveDate::parse_from_str(day, "%Y-%m-%d")
        .ok()
        .and_then(|d| d.and_hms_opt(12, 0, 0))
        .map_or(0, |dt| dt.and_utc().timestamp())
}

fn now_unix_secs() -> i64 {
    i64::try_from(
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs(),
    )
    .unwrap_or(0)
}

fn open_ledger(data_dir: &Path) -> Result<Connection> {
    std::fs::create_dir_all(data_dir)?;
    let conn = Connection::open(data_dir.join(LEDGER_FILE))?;
    conn.busy_timeout(Duration::from_secs(5))?;
    conn.execute_batch(
        "PRAGMA journal_mode = WAL;
         CREATE TABLE IF NOT EXISTS bridged_rows (
            request_id TEXT PRIMARY KEY,
            row_hash TEXT NOT NULL,
            day TEXT NOT NULL,
            written_at INTEGER NOT NULL
        );
         CREATE TABLE IF NOT EXISTS bridge_meta (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );",
    )?;
    Ok(conn)
}

fn read_ledger_meta(conn: &Connection) -> (Option<i64>, Option<String>, Option<String>) {
    let get = |k: &str| -> Option<String> {
        conn.query_row("SELECT value FROM bridge_meta WHERE key = ?1", [k], |r| {
            r.get::<_, String>(0)
        })
        .ok()
        .filter(|s| !s.is_empty())
    };
    let last_sync_at = get("last_sync_at").and_then(|s| s.parse::<i64>().ok());
    let last_error = get("last_error");
    let last_summary = get("last_summary");
    (last_sync_at, last_error, last_summary)
}

fn record_bridge_outcome(data_dir: &Path, summary: Option<&str>, error: Option<&str>) {
    let Ok(conn) = open_ledger(data_dir) else {
        return;
    };
    let now = now_unix_secs().to_string();
    let _ = conn.execute(
        "INSERT OR REPLACE INTO bridge_meta (key, value) VALUES ('last_sync_at', ?1)",
        [&now],
    );
    if let Some(msg) = summary {
        let _ = conn.execute(
            "INSERT OR REPLACE INTO bridge_meta (key, value) VALUES ('last_summary', ?1)",
            [msg],
        );
    }
    match error {
        Some(err) => {
            let _ = conn.execute(
                "INSERT OR REPLACE INTO bridge_meta (key, value) VALUES ('last_error', ?1)",
                [err],
            );
        }
        None => {
            let _ = conn.execute("DELETE FROM bridge_meta WHERE key = 'last_error'", []);
        }
    }
}

fn table_columns(conn: &Connection, table: &str) -> Result<BTreeSet<String>> {
    let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})"))?;
    let mut cols = BTreeSet::new();
    let rows = stmt.query_map([], |r| r.get::<_, String>(1))?;
    for c in rows {
        cols.insert(c?);
    }
    Ok(cols)
}

fn read_remote_watermarks(
    conn: &Connection,
    has_data_source: bool,
) -> Result<BTreeMap<String, i64>> {
    if !has_data_source {
        return Ok(BTreeMap::new());
    }
    let mut stmt = conn.prepare(
        "SELECT app_type, MAX(created_at) FROM proxy_request_logs WHERE data_source = ?1 GROUP BY app_type",
    )?;
    let rows = stmt.query_map([CCS_REMOTE_SOURCE], |r| Ok((r.get(0)?, r.get(1)?)))?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

fn load_cc_model_pricing(conn: &Connection) -> BTreeMap<String, CcModelPrice> {
    let mut map = BTreeMap::new();
    let Ok(cols) = table_columns(conn, "model_pricing") else {
        return map;
    };
    if !cols.contains("model_id") || !cols.contains("input_cost_per_million") {
        return map;
    }
    let cache_read_expr = if cols.contains("cache_read_cost_per_million") {
        "COALESCE(cache_read_cost_per_million, 0.0)"
    } else {
        "0.0"
    };
    let cache_create_expr = if cols.contains("cache_creation_cost_per_million") {
        "COALESCE(cache_creation_cost_per_million, 0.0)"
    } else {
        "0.0"
    };
    let output_expr = if cols.contains("output_cost_per_million") {
        "COALESCE(output_cost_per_million, 0.0)"
    } else {
        "0.0"
    };
    let sql = format!(
        "SELECT model_id, COALESCE(input_cost_per_million, 0.0), {output_expr}, {cache_read_expr}, {cache_create_expr} FROM model_pricing"
    );
    let Ok(mut stmt) = conn.prepare(&sql) else {
        return map;
    };
    let Ok(rows) = stmt.query_map([], |r| {
        Ok((
            r.get::<_, String>(0)?,
            CcModelPrice {
                input: r.get::<_, f64>(1)?,
                output: r.get::<_, f64>(2)?,
                cache_read: r.get::<_, f64>(3)?,
                cache_creation: r.get::<_, f64>(4)?,
            },
        ))
    }) else {
        return map;
    };
    for (model_id, price) in rows.flatten() {
        map.insert(model_id.to_ascii_lowercase(), price);
    }
    map
}

#[allow(clippy::cast_precision_loss)]
fn resolve_cost_breakdown(
    row: &BridgeRowInput,
    cc_prices: &BTreeMap<String, CcModelPrice>,
) -> CostBreakdown {
    let lookup = |raw: &str| {
        let key = raw.to_ascii_lowercase();
        cc_prices.get(&key).or_else(|| {
            key.rsplit_once('/')
                .and_then(|(_, suffix)| cc_prices.get(suffix))
        })
    };
    let matched = row
        .pricing_model
        .as_deref()
        .and_then(lookup)
        .or_else(|| lookup(&row.model));
    if let Some(p) = matched {
        let input = (row.input_tokens.max(0) as f64) * p.input / 1_000_000.0;
        let output = (row.output_tokens.max(0) as f64) * p.output / 1_000_000.0;
        let cache_read = (row.cache_read_tokens.max(0) as f64) * p.cache_read / 1_000_000.0;
        let cache_creation =
            (row.cache_creation_tokens.max(0) as f64) * p.cache_creation / 1_000_000.0;
        let total = input + output + cache_read + cache_creation;
        if total.is_finite() && total >= 0.0 {
            return CostBreakdown {
                input: input.max(0.0),
                output: output.max(0.0),
                cache_read: cache_read.max(0.0),
                cache_creation: cache_creation.max(0.0),
                total,
            };
        }
    }
    let fallback = if row.total_cost_usd.is_finite() && row.total_cost_usd >= 0.0 {
        row.total_cost_usd
    } else {
        0.0
    };
    CostBreakdown {
        total: fallback,
        ..CostBreakdown::default()
    }
}

fn read_bridged_devices(conn: &Connection, has_data_source: bool) -> Vec<BridgedDeviceStat> {
    let mut bridged_devices = Vec::new();
    let dev_sql = if has_data_source {
        "SELECT provider_id, app_type, COUNT(*), MAX(created_at)
         FROM proxy_request_logs
         WHERE data_source = ?1
         GROUP BY provider_id, app_type
         ORDER BY MAX(created_at) DESC
         LIMIT 24"
    } else {
        "SELECT provider_id, app_type, COUNT(*), MAX(created_at)
         FROM proxy_request_logs
         WHERE request_id GLOB 'dora_bridge:*'
         GROUP BY provider_id, app_type
         ORDER BY MAX(created_at) DESC
         LIMIT 24"
    };
    if let Ok(mut stmt) = conn.prepare(dev_sql) {
        let map_row = |r: &rusqlite::Row<'_>| {
            Ok(BridgedDeviceStat {
                provider: r.get::<_, String>(0)?,
                app_type: r.get::<_, String>(1)?,
                rows: r.get::<_, i64>(2)?,
                latest_at: r.get::<_, i64>(3)?,
            })
        };
        let iter = if has_data_source {
            stmt.query_map([DATA_SOURCE], map_row)
        } else {
            stmt.query_map([], map_row)
        };
        if let Ok(rows) = iter {
            bridged_devices.extend(rows.flatten());
        }
    }
    bridged_devices
}

#[expect(
    clippy::too_many_lines,
    reason = "Aggregates target DB status, sidecar ledger, watermarks, and per-source summaries in one pass."
)]
pub(crate) fn inspect_status(data_dir: &Path, custom_db: Option<&Path>) -> BridgeStatus {
    let app = AppSettings::load_from_dir(data_dir).unwrap_or_default();
    let settings = app.ccswitch;
    let connected_peers = app
        .sync
        .session_peers
        .iter()
        .filter(|p| p.enabled && !p.device.trim().is_empty())
        .count();
    let db_path = custom_db.map_or_else(
        || resolve_db_path(None, &settings.db_path),
        Path::to_path_buf,
    );
    let (ledger_rows, last_sync_at, last_error, last_summary) =
        open_ledger(data_dir)
            .ok()
            .map_or((0, None, None, None), |c| {
                let count = c
                    .query_row("SELECT COUNT(*) FROM bridged_rows", [], |r| {
                        r.get::<_, i64>(0)
                    })
                    .unwrap_or(0);
                let (ts, err, summary) = read_ledger_meta(&c);
                (count, ts, err, summary)
            });
    if !db_path.is_file() {
        return BridgeStatus {
            db_path: db_path.display().to_string(),
            db_exists: false,
            dora_bridge_rows: 0,
            remote_sync_rows: 0,
            ledger_rows,
            conflict_detected: false,
            connected_peers,
            last_sync_at,
            last_error,
            last_summary,
            bridged_devices: Vec::new(),
            watermarks: BTreeMap::new(),
            settings,
        };
    }
    let Ok(conn) = Connection::open_with_flags(&db_path, OpenFlags::SQLITE_OPEN_READ_ONLY) else {
        return BridgeStatus {
            db_path: db_path.display().to_string(),
            db_exists: true,
            dora_bridge_rows: 0,
            remote_sync_rows: 0,
            ledger_rows,
            conflict_detected: false,
            connected_peers,
            last_sync_at,
            last_error,
            last_summary,
            bridged_devices: Vec::new(),
            watermarks: BTreeMap::new(),
            settings,
        };
    };
    let columns = conn
        .busy_timeout(Duration::from_secs(5))
        .map_err(anyhow::Error::from)
        .and_then(|()| table_columns(&conn, "proxy_request_logs"));
    let has_data_source = columns
        .as_ref()
        .is_ok_and(|cols| cols.contains("data_source"));
    let (dora_bridge_rows, remote_sync_rows) = if has_data_source {
        let dora = conn
            .query_row(
                "SELECT COUNT(*) FROM proxy_request_logs WHERE data_source = ?1",
                [DATA_SOURCE],
                |r| r.get::<_, i64>(0),
            )
            .unwrap_or(0);
        let remote = conn
            .query_row(
                "SELECT COUNT(*) FROM proxy_request_logs WHERE data_source = ?1",
                [CCS_REMOTE_SOURCE],
                |r| r.get::<_, i64>(0),
            )
            .unwrap_or(0);
        (dora, remote)
    } else {
        (0, 0)
    };
    let bridged_devices = read_bridged_devices(&conn, has_data_source);
    let (watermarks, active_conflict, last_error) =
        match columns.and_then(|_| read_remote_watermarks(&conn, has_data_source)) {
            Ok(map) => {
                let conflict = is_active_remote_sync(&map, remote_sync_rows);
                (map, conflict, last_error)
            }
            Err(err) => (
                BTreeMap::new(),
                true,
                Some(format!("读取同步水位失败：{err}")),
            ),
        };
    BridgeStatus {
        db_path: db_path.display().to_string(),
        db_exists: true,
        dora_bridge_rows,
        remote_sync_rows,
        ledger_rows,
        conflict_detected: active_conflict,
        connected_peers,
        last_sync_at,
        last_error,
        last_summary,
        bridged_devices,
        watermarks,
        settings,
    }
}

/// Bridge daily usage rows into CC Switch's `proxy_request_logs` idempotently.
#[allow(clippy::too_many_lines)]
pub(crate) fn run_bridge_rows(
    data_dir: &Path,
    db_path: &Path,
    rows: &[BridgeRowInput],
    allow_coexist: bool,
) -> Result<BridgeSyncReport> {
    if !db_path.is_file() {
        anyhow::bail!("cc_switch_db_not_found");
    }
    let mut cc_conn = Connection::open(db_path).context("open cc-switch.db")?;
    cc_conn.busy_timeout(Duration::from_secs(5))?;
    let cols = table_columns(&cc_conn, "proxy_request_logs")?;
    for req in [
        "request_id",
        "provider_id",
        "app_type",
        "model",
        "input_tokens",
        "output_tokens",
        "cache_read_tokens",
        "cache_creation_tokens",
        "total_cost_usd",
        "status_code",
        "created_at",
    ] {
        if !cols.contains(req) {
            anyhow::bail!("cc_switch_schema_missing_{req}");
        }
    }
    let has_data_source = cols.contains("data_source");
    let has_latency = cols.contains("latency_ms");
    let has_first_token = cols.contains("first_token_ms");
    let has_duration = cols.contains("duration_ms");
    let has_request_model = cols.contains("request_model");
    let has_pricing_model = cols.contains("pricing_model");
    let has_session_id = cols.contains("session_id");
    let has_input_semantics = cols.contains("input_token_semantics");
    let has_cost_breakdown = cols.contains("input_cost_usd")
        && cols.contains("output_cost_usd")
        && cols.contains("cache_read_cost_usd")
        && cols.contains("cache_creation_cost_usd");
    let has_is_streaming = cols.contains("is_streaming");
    let has_cost_multiplier = cols.contains("cost_multiplier");
    let remote_sync_rows = if has_data_source {
        cc_conn.query_row(
            "SELECT COUNT(*) FROM proxy_request_logs WHERE data_source = ?1",
            [CCS_REMOTE_SOURCE],
            |r| r.get::<_, i64>(0),
        )?
    } else {
        0
    };
    let watermarks = read_remote_watermarks(&cc_conn, has_data_source)?;
    let active_conflict = is_active_remote_sync(&watermarks, remote_sync_rows);
    if active_conflict && !allow_coexist {
        return Ok(BridgeSyncReport {
            ok: true,
            paused: true,
            pause_reason: Some("ccs_ssh_sync_conflict".to_owned()),
            db_path: db_path.display().to_string(),
            remote_sync_rows,
            ..BridgeSyncReport::default()
        });
    }
    let cc_prices = load_cc_model_pricing(&cc_conn);

    let mut ledger = open_ledger(data_dir)?;
    let mut known_hashes: BTreeMap<String, String> = BTreeMap::new();
    {
        let mut stmt = ledger.prepare("SELECT request_id, row_hash FROM bridged_rows")?;
        let iter = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
        for pair in iter {
            let (id, h) = pair?;
            known_hashes.insert(id, h);
        }
    }

    let mut existing_ids: BTreeSet<String> = BTreeSet::new();
    {
        let sql = if has_data_source {
            "SELECT request_id FROM proxy_request_logs WHERE data_source = ?1"
        } else {
            "SELECT request_id FROM proxy_request_logs WHERE request_id GLOB 'dora_bridge:*'"
        };
        let mut stmt = cc_conn.prepare(sql)?;
        if has_data_source {
            let iter = stmt.query_map([DATA_SOURCE], |r| r.get::<_, String>(0))?;
            for id in iter {
                existing_ids.insert(id?);
            }
        } else {
            let iter = stmt.query_map([], |r| r.get::<_, String>(0))?;
            for id in iter {
                existing_ids.insert(id?);
            }
        }
    }

    let mut inserted = 0usize;
    let mut updated = 0usize;
    let mut skipped_unchanged = 0usize;
    let mut skipped_archived = 0usize;
    let mut skipped_watermark = 0usize;
    let mut ledger_updates: Vec<(String, String, String)> = Vec::new();

    // Crash-safe order: commit cc-switch.db FIRST, then sidecar ledger.
    let tx = cc_conn.transaction()?;
    for row in rows {
        let Some(app_type) = map_app_type(&row.tool) else {
            continue;
        };
        let created_at = row
            .created_at_sec
            .filter(|&ts| ts > 0)
            .unwrap_or_else(|| day_to_unix_secs(&row.day));
        if let Some(&wm) = watermarks.get(app_type) {
            if created_at <= wm {
                skipped_watermark += 1;
                continue;
            }
        }
        let req_id = deterministic_request_id(row);
        let cost = resolve_cost_breakdown(row, &cc_prices);
        let total_cost_str = format_usd_decimal(cost.total);
        let hash = row_hash(row, cost.total);

        if let Some(prev_hash) = known_hashes.get(&req_id) {
            if !existing_ids.contains(&req_id) {
                // Row was previously written and subsequently archived/pruned by CC Switch (30-day retention).
                // NEVER resurrect it!
                skipped_archived += 1;
                continue;
            }
            if prev_hash == &hash {
                skipped_unchanged += 1;
                continue;
            }
            let mut sets = vec![
                "input_tokens = ?1",
                "output_tokens = ?2",
                "cache_read_tokens = ?3",
                "cache_creation_tokens = ?4",
                "total_cost_usd = ?5",
            ];
            let mut params: Vec<rusqlite::types::Value> = vec![
                row.input_tokens.into(),
                row.output_tokens.into(),
                row.cache_read_tokens.into(),
                row.cache_creation_tokens.into(),
                total_cost_str.into(),
            ];
            let mut idx = 6usize;
            let mut extra_sets: Vec<String> = Vec::new();
            if has_cost_breakdown {
                extra_sets.push(format!("input_cost_usd = ?{idx}"));
                params.push(format_usd_decimal(cost.input).into());
                idx += 1;
                extra_sets.push(format!("output_cost_usd = ?{idx}"));
                params.push(format_usd_decimal(cost.output).into());
                idx += 1;
                extra_sets.push(format!("cache_read_cost_usd = ?{idx}"));
                params.push(format_usd_decimal(cost.cache_read).into());
                idx += 1;
                extra_sets.push(format!("cache_creation_cost_usd = ?{idx}"));
                params.push(format_usd_decimal(cost.cache_creation).into());
                idx += 1;
            }
            if has_input_semantics {
                extra_sets.push(format!("input_token_semantics = ?{idx}"));
                params.push(2_i64.into());
                idx += 1;
            }
            if has_latency {
                extra_sets.push(format!("latency_ms = ?{idx}"));
                params.push(row.latency_ms.unwrap_or(0).into());
                idx += 1;
            }
            if has_first_token {
                if let Some(v) = row.first_token_ms {
                    extra_sets.push(format!("first_token_ms = ?{idx}"));
                    params.push(v.into());
                    idx += 1;
                }
            }
            if has_duration {
                if let Some(v) = row.duration_ms {
                    extra_sets.push(format!("duration_ms = ?{idx}"));
                    params.push(v.into());
                    idx += 1;
                }
            }
            let set_clause = sets
                .drain(..)
                .map(str::to_owned)
                .chain(extra_sets)
                .collect::<Vec<_>>()
                .join(", ");
            let where_clause = if has_data_source {
                let req_idx = idx;
                let ds_idx = idx + 1;
                params.push(req_id.clone().into());
                params.push(DATA_SOURCE.to_owned().into());
                format!("request_id = ?{req_idx} AND data_source = ?{ds_idx}")
            } else {
                params.push(req_id.clone().into());
                format!("request_id = ?{idx}")
            };
            let update_sql =
                format!("UPDATE proxy_request_logs SET {set_clause} WHERE {where_clause}");
            let affected = tx.execute(&update_sql, params_from_iter(params))?;
            if affected > 0 {
                updated += 1;
                ledger_updates.push((req_id, hash, row.day.clone()));
            }
            continue;
        }

        // Dynamic column projection for INSERT OR IGNORE
        let mut col_names = vec![
            "request_id",
            "provider_id",
            "app_type",
            "model",
            "input_tokens",
            "output_tokens",
            "cache_read_tokens",
            "cache_creation_tokens",
            "total_cost_usd",
            "status_code",
            "created_at",
        ];
        let tool_label = Tool::from_id(&row.tool).map_or(row.tool.as_str(), |t| t.label());
        let provider_id = format!("{} · {tool_label}", row.device);
        let mut values: Vec<rusqlite::types::Value> = vec![
            req_id.clone().into(),
            provider_id.into(),
            app_type.to_owned().into(),
            row.model.clone().into(),
            row.input_tokens.into(),
            row.output_tokens.into(),
            row.cache_read_tokens.into(),
            row.cache_creation_tokens.into(),
            total_cost_str.into(),
            200_i64.into(),
            created_at.into(),
        ];
        if has_cost_breakdown {
            col_names.push("input_cost_usd");
            values.push(format_usd_decimal(cost.input).into());
            col_names.push("output_cost_usd");
            values.push(format_usd_decimal(cost.output).into());
            col_names.push("cache_read_cost_usd");
            values.push(format_usd_decimal(cost.cache_read).into());
            col_names.push("cache_creation_cost_usd");
            values.push(format_usd_decimal(cost.cache_creation).into());
        }
        if has_request_model {
            col_names.push("request_model");
            values.push(row.model.clone().into());
        }
        if has_pricing_model {
            col_names.push("pricing_model");
            values.push(
                row.pricing_model
                    .as_deref()
                    .unwrap_or(&row.model)
                    .to_owned()
                    .into(),
            );
        }
        if has_session_id {
            if let Some(sid) = row.session_id.as_deref().filter(|s| !s.is_empty()) {
                col_names.push("session_id");
                values.push(sid.to_owned().into());
            }
        }
        if has_input_semantics {
            // TokenPulse stores non-cached fresh input in `input_tokens` (CC Switch semantics = 2).
            col_names.push("input_token_semantics");
            values.push(2_i64.into());
        }
        if has_is_streaming {
            col_names.push("is_streaming");
            values.push(0_i64.into());
        }
        if has_cost_multiplier {
            col_names.push("cost_multiplier");
            values.push("1.0".to_owned().into());
        }
        if has_data_source {
            col_names.push("data_source");
            values.push(DATA_SOURCE.to_owned().into());
        }
        if has_latency {
            // CC Switch defines `latency_ms INTEGER NOT NULL` with no default; never omit it.
            col_names.push("latency_ms");
            values.push(row.latency_ms.unwrap_or(0).into());
        }
        if has_first_token {
            if let Some(v) = row.first_token_ms {
                col_names.push("first_token_ms");
                values.push(v.into());
            }
        }
        if has_duration {
            if let Some(v) = row.duration_ms {
                col_names.push("duration_ms");
                values.push(v.into());
            }
        }
        let placeholders = (1..=col_names.len())
            .map(|i| format!("?{i}"))
            .collect::<Vec<_>>()
            .join(", ");
        let insert_sql = format!(
            "INSERT OR IGNORE INTO proxy_request_logs ({}) VALUES ({})",
            col_names.join(", "),
            placeholders
        );
        let changed = tx.execute(&insert_sql, params_from_iter(&values))?;
        if changed > 0 {
            inserted += 1;
        } else {
            // Recover a committed target after a crash only if every projected column agrees.
            let predicates = col_names
                .iter()
                .map(|name| format!("{name} IS ?"))
                .collect::<Vec<_>>()
                .join(" AND ");
            let sql = format!("SELECT EXISTS(SELECT 1 FROM proxy_request_logs WHERE {predicates})");
            if !tx.query_row(&sql, params_from_iter(&values), |r| r.get::<_, bool>(0))? {
                continue;
            }
            skipped_unchanged += 1;
        }
        ledger_updates.push((req_id, hash, row.day.clone()));
    }
    tx.commit()?;

    // Follow with sidecar ledger commit
    let now = now_unix_secs();
    let ltx = ledger.transaction()?;
    for (req_id, hash, day) in ledger_updates {
        ltx.execute(
            "INSERT OR REPLACE INTO bridged_rows (request_id, row_hash, day, written_at)
             VALUES (?1, ?2, ?3, ?4)",
            rusqlite::params![req_id, hash, day, now],
        )?;
    }
    ltx.commit()?;

    let summary_text = format!(
        "新增 {inserted}、更新 {updated}、未变 {skipped_unchanged}、归档跳过 {skipped_archived}、水位线跳过 {skipped_watermark}"
    );
    record_bridge_outcome(data_dir, Some(&summary_text), None);

    Ok(BridgeSyncReport {
        ok: true,
        paused: false,
        pause_reason: None,
        db_path: db_path.display().to_string(),
        inserted,
        updated,
        skipped_unchanged,
        skipped_archived,
        skipped_watermark,
        peer_rows: 0,
        local_rows: 0,
        remote_sync_rows,
    })
}

pub(crate) fn reset_bridge(data_dir: &Path, db_path: &Path) -> Result<usize> {
    let mut removed = 0usize;
    if db_path.is_file() {
        let conn = Connection::open(db_path)?;
        conn.busy_timeout(Duration::from_secs(5))?;
        let cols = table_columns(&conn, "proxy_request_logs")?;
        removed = if cols.contains("data_source") {
            conn.execute(
                "DELETE FROM proxy_request_logs WHERE data_source = ?1",
                [DATA_SOURCE],
            )?
        } else {
            conn.execute(
                "DELETE FROM proxy_request_logs WHERE request_id GLOB 'dora_bridge:*'",
                [],
            )?
        };
    }
    let ledger = open_ledger(data_dir)?;
    ledger.execute("DELETE FROM bridged_rows", [])?;
    let _ = ledger.execute("DELETE FROM bridge_meta", []);
    Ok(removed)
}

pub(crate) fn reset_watermark_ledger(data_dir: &Path) -> Result<usize> {
    let ledger = open_ledger(data_dir)?;
    let cleared = ledger.execute("DELETE FROM bridged_rows", [])?;
    Ok(cleared)
}

fn local_request_key(row: &Value, ordinals: &mut BTreeMap<[u8; 32], usize>) -> String {
    if let Some(id) = row["nativeId"].as_str().filter(|id| !id.trim().is_empty()) {
        return id.to_owned();
    }
    let mut hash = Sha256::new();
    for field in ["device", "tool", "model", "modelResolved"] {
        let value = row[field].as_str().unwrap_or_default();
        hash.update((value.len() as u64).to_le_bytes());
        hash.update(value.as_bytes());
    }
    for field in [
        "time",
        "inputOther",
        "output",
        "inputCacheRead",
        "inputCacheCreation",
    ] {
        hash.update(row[field].as_i64().unwrap_or_default().to_le_bytes());
    }
    hash.update(row["credits"].as_f64().unwrap_or_default().to_le_bytes());
    let fingerprint: [u8; 32] = hash.finalize().into();
    let ordinal = ordinals.entry(fingerprint).or_default();
    *ordinal += 1;
    format!("h:{}:{ordinal}", hex::encode(fingerprint))
}

#[allow(clippy::too_many_lines)]
pub(crate) fn collect_usage_rows_for_bridge(
    data_dir: &Path,
    query: &LocalUsage,
    include_local: bool,
) -> Result<(Vec<BridgeRowInput>, usize, usize)> {
    let app = AppSettings::load_from_dir(data_dir).unwrap_or_default();
    let pricing = query.current_pricing()?;
    let fx = pricing.effective_fx_rate().max(0.01);

    let disabled_peers: BTreeSet<&str> = app
        .sync
        .session_peers
        .iter()
        .filter(|p| !p.enabled)
        .map(|p| p.device.trim())
        .collect();

    let mut rows = Vec::new();
    let visibility = query.visibility_for(&app);
    let peers = query.peer_cache().map_or_else(
        || PeerCache::open(data_dir).snapshot(&app.sync),
        |cache| cache.snapshot(&app.sync),
    );
    for peer in &*peers {
        if disabled_peers.contains(peer.device.trim()) || !visibility.is_peer_visible(&peer.device)
        {
            continue;
        }
        for r in peer.ccswitch_daily_rows(fx) {
            if map_app_type(&r.tool).is_some() {
                rows.push(r);
            }
        }
    }
    let peer_rows = rows.len();

    let mut local_rows = 0usize;
    if include_local {
        let mut cursor: Option<String> = None;
        let mut ordinals = BTreeMap::new();
        for _ in 0..200 {
            let page = query.records(&UsageQuery {
                range: Some("30d".into()),
                device: None,
                limit: Some(500),
                after: cursor.clone(),
                ..UsageQuery::default()
            })?;
            let Some(arr) = page.get("rows").and_then(Value::as_array) else {
                break;
            };
            if arr.is_empty() {
                break;
            }
            for r in arr {
                let tool = r.get("tool").and_then(Value::as_str).unwrap_or("");
                if Tool::from_id(tool).is_none() || map_app_type(tool).is_none() {
                    continue;
                }
                let device = r
                    .get("device")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("local");
                if device != "local" && !device.starts_with("wsl:") {
                    continue;
                }
                let day = r.get("day").and_then(Value::as_str).unwrap_or("");
                if day.is_empty() {
                    continue;
                }
                let resolved = r
                    .get("modelResolved")
                    .or_else(|| r.get("model"))
                    .and_then(Value::as_str)
                    .unwrap_or("unknown");
                let time_ms = r.get("time").and_then(Value::as_i64).unwrap_or(0);
                let output = r.get("output").and_then(Value::as_i64).unwrap_or(0);
                let req_key = local_request_key(r, &mut ordinals);
                rows.push(BridgeRowInput {
                    device: device.to_owned(),
                    tool: tool.to_owned(),
                    model: resolved.to_owned(),
                    pricing_model: Some(resolved.to_owned()),
                    day: day.to_owned(),
                    created_at_sec: (time_ms > 0).then_some(time_ms / 1000),
                    request_key: Some(req_key),
                    session_id: r.get("session").and_then(Value::as_str).map(str::to_owned),
                    input_tokens: r.get("inputOther").and_then(Value::as_i64).unwrap_or(0),
                    output_tokens: output,
                    cache_read_tokens: r.get("inputCacheRead").and_then(Value::as_i64).unwrap_or(0),
                    cache_creation_tokens: r
                        .get("inputCacheCreation")
                        .and_then(Value::as_i64)
                        .unwrap_or(0),
                    total_cost_usd: r.get("costCny").and_then(Value::as_f64).unwrap_or(0.0) / fx,
                    latency_ms: r
                        .get("latencyMs")
                        .and_then(Value::as_i64)
                        .filter(|v| *v > 0),
                    first_token_ms: r
                        .get("firstTokenMs")
                        .and_then(Value::as_i64)
                        .filter(|v| *v > 0),
                    duration_ms: r
                        .get("durationMs")
                        .and_then(Value::as_i64)
                        .filter(|v| *v > 0),
                });
                local_rows += 1;
            }
            let next = page
                .get("nextCursor")
                .and_then(Value::as_str)
                .map(str::to_owned);
            if next.is_none() || next == cursor {
                break;
            }
            cursor = next;
        }
    }

    Ok((rows, peer_rows, local_rows))
}

pub(crate) async fn run_scheduler(usage: UsageState, shutdown: CancellationToken) {
    let mut last_run: Option<Instant> = None;
    loop {
        tokio::select! {
            () = shutdown.cancelled() => return,
            () = tokio::time::sleep(Duration::from_secs(15)) => {}
        }
        let data_dir = usage.snapshot().data_dir;
        let Ok(app) = AppSettings::load_from_dir(&data_dir) else {
            continue;
        };
        if !app.ccswitch.enabled {
            continue;
        }
        let interval = Duration::from_secs(app.ccswitch.interval_sec.clamp(30, 86_400));
        if last_run.is_some_and(|t| t.elapsed() < interval) {
            continue;
        }
        last_run = Some(Instant::now());
        let query = usage.query().clone();
        let cfg = app.ccswitch.clone();
        let _ = tokio::task::spawn_blocking(move || {
            let _sync = BRIDGE_SYNC
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let db_path = resolve_db_path(None, &cfg.db_path);
            if !db_path.is_file() {
                record_bridge_outcome(&data_dir, None, Some("未找到 cc-switch.db"));
                return;
            }
            match collect_usage_rows_for_bridge(&data_dir, &query, cfg.include_local).and_then(
                |(rows, _, _)| run_bridge_rows(&data_dir, &db_path, &rows, cfg.allow_coexist),
            ) {
                Ok(report) if report.paused => {
                    record_bridge_outcome(
                        &data_dir,
                        Some("检测到 remote_sync 冲突，已自动暂停"),
                        None,
                    );
                }
                Ok(_) => {}
                Err(err) => {
                    eprintln!("ccswitch scheduled bridge sync failed: {err}");
                    record_bridge_outcome(&data_dir, None, Some(&err.to_string()));
                }
            }
        })
        .await;
    }
}

pub(crate) async fn status_get(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let data_dir = state.usage.snapshot().data_dir;
    let status = tokio::task::spawn_blocking(move || inspect_status(&data_dir, None))
        .await
        .unwrap_or_else(|_| BridgeStatus {
            db_path: default_cc_switch_db().display().to_string(),
            db_exists: false,
            dora_bridge_rows: 0,
            remote_sync_rows: 0,
            ledger_rows: 0,
            conflict_detected: false,
            connected_peers: 0,
            last_sync_at: None,
            last_error: None,
            last_summary: None,
            bridged_devices: Vec::new(),
            watermarks: BTreeMap::new(),
            settings: CcSwitchSettings::default(),
        });
    Json(status)
}

pub(crate) async fn settings_put(
    State(state): State<Arc<AppState>>,
    Json(patch): Json<CcSwitchSettingsPatch>,
) -> Response {
    if state.usage.is_legacy() {
        return (StatusCode::FORBIDDEN, Json(json!({ "error": "read_only" }))).into_response();
    }
    let data_dir = state.usage.snapshot().data_dir;
    let result = tokio::task::spawn_blocking(move || {
        AppSettings::update_in_dir(&data_dir, |app| {
            if let Some(v) = patch.enabled {
                app.ccswitch.enabled = v;
            }
            if let Some(v) = patch.db_path {
                v.trim().clone_into(&mut app.ccswitch.db_path);
            }
            if let Some(v) = patch.interval_sec {
                app.ccswitch.interval_sec = v.clamp(30, 86_400);
            }
            if let Some(v) = patch.include_local {
                app.ccswitch.include_local = v;
            }
            if let Some(v) = patch.allow_coexist {
                app.ccswitch.allow_coexist = v;
            }
            Ok(())
        })
        .map(|app| app.ccswitch)
    })
    .await;
    match result {
        Ok(Ok(settings)) => Json(json!({ "ok": true, "settings": settings })).into_response(),
        Ok(Err(err)) => {
            eprintln!("ccswitch settings update failed: {err}");
            (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "ccswitch_settings_failed" })),
            )
                .into_response()
        }
        Err(_) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "ccswitch_settings_failed" })),
        )
            .into_response(),
    }
}

pub(crate) async fn sync_post(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<BridgeSyncPayload>,
) -> Response {
    if state.usage.is_legacy() {
        return (StatusCode::FORBIDDEN, Json(json!({ "error": "read_only" }))).into_response();
    }
    let data_dir = state.usage.snapshot().data_dir;
    let query = state.usage.query().clone();
    let result = tokio::task::spawn_blocking(move || {
        let _sync = BRIDGE_SYNC
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let saved = AppSettings::load_from_dir(&data_dir)
            .map(|a| a.ccswitch)
            .unwrap_or_default();
        let db_path = resolve_db_path(payload.db_path.as_deref(), &saved.db_path);
        let allow_coexist = payload.allow_coexist.unwrap_or(saved.allow_coexist);
        let include_local = payload.include_local.unwrap_or(saved.include_local);
        let result = collect_usage_rows_for_bridge(&data_dir, &query, include_local).and_then(
            |(rows, peer_rows, local_rows)| {
                let mut report = run_bridge_rows(&data_dir, &db_path, &rows, allow_coexist)?;
                report.peer_rows = peer_rows;
                report.local_rows = local_rows;
                Ok(report)
            },
        );
        if let Err(ref err) = result {
            record_bridge_outcome(&data_dir, None, Some(&err.to_string()));
        }
        result
    })
    .await;
    match result {
        Ok(Ok(report)) => Json(report).into_response(),
        Ok(Err(err)) => {
            eprintln!("ccswitch bridge sync failed: {err}");
            (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "bridge_sync_failed", "message": err.to_string() })),
            )
                .into_response()
        }
        Err(_) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "bridge_failed" })),
        )
            .into_response(),
    }
}

pub(crate) async fn reset_post(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<BridgeResetPayload>,
) -> Response {
    if state.usage.is_legacy() {
        return (StatusCode::FORBIDDEN, Json(json!({ "error": "read_only" }))).into_response();
    }
    if !payload.confirm {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "confirmation_required" })),
        )
            .into_response();
    }
    let data_dir = state.usage.snapshot().data_dir;
    let result = tokio::task::spawn_blocking(move || {
        let _sync = BRIDGE_SYNC
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let saved = AppSettings::load_from_dir(&data_dir)
            .map(|a| a.ccswitch)
            .unwrap_or_default();
        let db_path = resolve_db_path(payload.db_path.as_deref(), &saved.db_path);
        reset_bridge(&data_dir, &db_path)
    })
    .await;
    match result {
        Ok(Ok(removed)) => Json(json!({ "ok": true, "removed": removed })).into_response(),
        Ok(Err(err)) => {
            eprintln!("ccswitch bridge reset failed: {err}");
            (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "bridge_reset_failed" })),
            )
                .into_response()
        }
        Err(_) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "bridge_reset_failed" })),
        )
            .into_response(),
    }
}

pub(crate) async fn watermark_reset_post(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<BridgeResetPayload>,
) -> Response {
    if state.usage.is_legacy() {
        return (StatusCode::FORBIDDEN, Json(json!({ "error": "read_only" }))).into_response();
    }
    if !payload.confirm {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "confirmation_required" })),
        )
            .into_response();
    }
    let data_dir = state.usage.snapshot().data_dir;
    match tokio::task::spawn_blocking(move || {
        let _sync = BRIDGE_SYNC
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        reset_watermark_ledger(&data_dir)
    })
    .await
    {
        Ok(Ok(cleared)) => Json(json!({ "ok": true, "cleared": cleared })).into_response(),
        Ok(Err(err)) => {
            eprintln!("ccswitch watermark reset failed: {err}");
            (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "watermark_reset_failed" })),
            )
                .into_response()
        }
        Err(_) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "watermark_reset_failed" })),
        )
            .into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_keys_ignore_page_shifts_and_distinguish_duplicates() {
        let row = json!({"tool":"codex", "time": 10, "output": 5});
        let mut counts = BTreeMap::new();
        let first = local_request_key(&row, &mut counts);
        assert_ne!(first, local_request_key(&row, &mut counts));
        counts.clear();
        local_request_key(&json!({"time":11}), &mut counts);
        assert_eq!(first, local_request_key(&row, &mut counts));
        assert_eq!(
            local_request_key(&json!({"nativeId":"known"}), &mut counts),
            "known"
        );
    }

    fn create_mock_cc_switch_db(path: &Path) -> Result<()> {
        let conn = Connection::open(path)?;
        conn.busy_timeout(Duration::from_secs(5))?;
        conn.execute_batch(
            "CREATE TABLE proxy_request_logs (
                request_id TEXT PRIMARY KEY,
                provider_id TEXT NOT NULL,
                app_type TEXT NOT NULL,
                model TEXT NOT NULL,
                request_model TEXT,
                input_tokens INTEGER NOT NULL DEFAULT 0,
                output_tokens INTEGER NOT NULL DEFAULT 0,
                cache_read_tokens INTEGER NOT NULL DEFAULT 0,
                cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
                input_cost_usd TEXT NOT NULL DEFAULT '0',
                output_cost_usd TEXT NOT NULL DEFAULT '0',
                cache_read_cost_usd TEXT NOT NULL DEFAULT '0',
                cache_creation_cost_usd TEXT NOT NULL DEFAULT '0',
                total_cost_usd TEXT NOT NULL DEFAULT '0',
                latency_ms INTEGER NOT NULL,
                first_token_ms INTEGER,
                duration_ms INTEGER,
                status_code INTEGER NOT NULL,
                session_id TEXT,
                is_streaming INTEGER NOT NULL DEFAULT 0,
                cost_multiplier TEXT NOT NULL DEFAULT '1.0',
                created_at INTEGER NOT NULL,
                data_source TEXT NOT NULL DEFAULT 'proxy',
                pricing_model TEXT,
                input_token_semantics INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE model_pricing (
                model_id TEXT PRIMARY KEY,
                input_cost_per_million REAL NOT NULL,
                output_cost_per_million REAL NOT NULL,
                cache_read_cost_per_million REAL NOT NULL,
                cache_creation_cost_per_million REAL NOT NULL
            );",
        )?;
        Ok(())
    }

    #[test]
    #[expect(
        clippy::too_many_lines,
        reason = "end-to-end idempotency, archive, watermark, and reset scenario"
    )]
    fn bridge_is_idempotent_prevents_30d_resurrection_and_respects_ccs_coexistence() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let data_dir = dir.path().join("data");
        let cc_db = dir.path().join("cc-switch.db");
        create_mock_cc_switch_db(&cc_db)?;

        // Seed CC Switch model_pricing so cost resolves from cc-switch.db
        {
            let conn = Connection::open(&cc_db)?;
            conn.busy_timeout(Duration::from_secs(5))?;
            conn.execute(
                "INSERT INTO model_pricing VALUES ('gpt-5', 2.0, 10.0, 0.5, 0.0)",
                [],
            )?;
        }

        let mut rows = vec![
            BridgeRowInput {
                device: "laptop".into(),
                tool: "codex".into(),
                model: "gpt-5".into(),
                pricing_model: Some("gpt-5".into()),
                day: "2026-04-01".into(),
                created_at_sec: None,
                request_key: None,
                session_id: None,
                input_tokens: 1_000_000,
                output_tokens: 500_000,
                cache_read_tokens: 200_000,
                cache_creation_tokens: 0,
                total_cost_usd: 0.05,
                latency_ms: Some(1200),
                first_token_ms: Some(450),
                duration_ms: Some(3200),
            },
            // Untimed row (latency_ms = None) MUST succeed even with `latency_ms INTEGER NOT NULL`!
            BridgeRowInput {
                device: "laptop".into(),
                tool: "kimi-code".into(),
                model: "kimi-k2".into(),
                pricing_model: Some("kimi-k2".into()),
                day: "2026-04-01".into(),
                created_at_sec: Some(day_to_unix_secs("2026-04-01") + 60),
                request_key: Some("req-untimed-1".into()),
                session_id: Some("sess-1".into()),
                input_tokens: 1000,
                output_tokens: 200,
                cache_read_tokens: 0,
                cache_creation_tokens: 0,
                total_cost_usd: 0.002,
                latency_ms: None,
                first_token_ms: None,
                duration_ms: None,
            },
        ];

        // First run inserts both rows with CC Switch TEXT pricing ($2 + $5 + $0.1 = $7.1) and semantics=2
        let r1 = run_bridge_rows(&data_dir, &cc_db, &rows, false)?;
        assert_eq!(r1.inserted, 2);
        assert_eq!(r1.updated, 0);
        {
            let conn = Connection::open(&cc_db)?;
            conn.busy_timeout(Duration::from_secs(5))?;
            let (provider, cost, lat, ft, dur, sem): (String, String, i64, Option<i64>, Option<i64>, i64) =
                conn.query_row(
                    "SELECT provider_id, total_cost_usd, latency_ms, first_token_ms, duration_ms, input_token_semantics
                     FROM proxy_request_logs WHERE app_type = 'codex'",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
                )?;
            assert_eq!(provider, "laptop · Codex");
            assert_eq!(cost, "7.1");
            assert_eq!(lat, 1200);
            assert_eq!(ft, Some(450));
            assert_eq!(dur, Some(3200));
            assert_eq!(sem, 2);

            let (kimi_lat, kimi_cost): (i64, String) = conn.query_row(
                "SELECT latency_ms, total_cost_usd FROM proxy_request_logs WHERE app_type = 'kimi'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            assert_eq!(kimi_lat, 0);
            assert_eq!(kimi_cost, "0.002");
        }

        // Repeat with identical data -> skipped_unchanged, zero duplicate rows
        let r2 = run_bridge_rows(&data_dir, &cc_db, &rows, false)?;
        assert_eq!(r2.inserted, 0);
        assert_eq!(r2.updated, 0);
        assert_eq!(r2.skipped_unchanged, 2);

        // Update token counts -> updates existing row in place
        rows[0].output_tokens = 600_000;
        let r3 = run_bridge_rows(&data_dir, &cc_db, &rows, false)?;
        assert_eq!(r3.updated, 1);

        // Simulate CC Switch 30-day rollup_and_prune deleting the bridged rows
        {
            let conn = Connection::open(&cc_db)?;
            conn.busy_timeout(Duration::from_secs(5))?;
            conn.execute("DELETE FROM proxy_request_logs", [])?;
        }
        // Re-running bridge MUST NOT resurrect the archived rows!
        let r4 = run_bridge_rows(&data_dir, &cc_db, &rows, false)?;
        assert_eq!(r4.inserted, 0);
        assert_eq!(r4.updated, 0);
        assert_eq!(r4.skipped_archived, 2);
        assert_eq!(inspect_status(&data_dir, Some(&cc_db)).dora_bridge_rows, 0);

        // Watermark reset clears ledger without touching cc-switch.db
        assert_eq!(reset_watermark_ledger(&data_dir)?, 2);
        assert_eq!(inspect_status(&data_dir, Some(&cc_db)).ledger_rows, 0);

        // Keep only the codex row for watermark coexistence assertions
        rows.truncate(1);

        // Insert a historical (old) remote_sync row on codex -> NOT an active conflict,
        // so bridge proceeds automatically while skipping rows at/before the watermark.
        let wm_ts = day_to_unix_secs("2026-04-02");
        {
            let conn = Connection::open(&cc_db)?;
            conn.busy_timeout(Duration::from_secs(5))?;
            conn.execute(
                "INSERT INTO proxy_request_logs (request_id, provider_id, app_type, model, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, total_cost_usd, latency_ms, status_code, created_at, data_source)
                 VALUES ('ccs:1','p','codex','gpt-5',1,1,0,0,'0.01',100,200,?1,'remote_sync')",
                [wm_ts],
            )?;
        }
        let r5 = run_bridge_rows(&data_dir, &cc_db, &rows, false)?;
        assert!(!r5.paused);
        assert_eq!(r5.skipped_watermark, 1);
        assert_eq!(r5.inserted, 0);

        // Insert a recent (active within last 10m) remote_sync row -> pauses when allow_coexist=false
        let active_ts = now_unix_secs() - 30;
        {
            let conn = Connection::open(&cc_db)?;
            conn.busy_timeout(Duration::from_secs(5))?;
            conn.execute(
                "INSERT INTO proxy_request_logs (request_id, provider_id, app_type, model, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, total_cost_usd, latency_ms, status_code, created_at, data_source)
                 VALUES ('ccs:active','p','claude','claude-4',1,1,0,0,'0.01',100,200,?1,'remote_sync')",
                [active_ts],
            )?;
        }
        let r5_active = run_bridge_rows(&data_dir, &cc_db, &rows, false)?;
        assert!(r5_active.paused);
        assert_eq!(
            r5_active.pause_reason.as_deref(),
            Some("ccs_ssh_sync_conflict")
        );

        // With allow_coexist=true, row on 2026-04-01 <= codex watermark 2026-04-02 is still skipped!
        let r6 = run_bridge_rows(&data_dir, &cc_db, &rows, true)?;
        assert!(!r6.paused);
        assert_eq!(r6.skipped_watermark, 1);
        assert_eq!(r6.inserted, 0);

        // Row on 2026-04-03 > codex watermark IS inserted!
        rows[0].day = "2026-04-03".into();
        let r7 = run_bridge_rows(&data_dir, &cc_db, &rows, true)?;
        assert_eq!(r7.inserted, 1);

        // Reset deletes ONLY dora_bridge rows, leaving remote_sync untouched
        reset_bridge(&data_dir, &cc_db)?;
        let st = inspect_status(&data_dir, Some(&cc_db));
        assert_eq!(st.remote_sync_rows, 2);
        assert_eq!(st.dora_bridge_rows, 0);
        assert_eq!(st.watermarks.get("codex"), Some(&wm_ts));
        assert_eq!(st.ledger_rows, 0);
        Ok(())
    }
}
