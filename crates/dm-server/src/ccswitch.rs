//! Idempotent `DoraMonitor` → CC Switch SQLite bridge (`data_source = 'dora_bridge'`).
//!
//! Guarantees:
//! - Deterministic `request_id = dora_bridge:<device>:<tool>:<model>:<day>`.
//! - Dynamic column projection (`PRAGMA table_info(proxy_request_logs)`).
//! - Independent sidecar ledger `<dataDir>/cc-switch-bridge-state.db`:
//!   - unchanged row hash never touches `cc-switch.db`;
//!   - rows previously bridged and later archived/pruned by CC Switch's 30-day retention
//!     are NEVER resurrected;
//!   - crash-safe commit order: `cc-switch.db` commits first, sidecar ledger follows.
//! - Coexistence guard: detects `ccs-ssh-sync` (`data_source = 'remote_sync'`) rows and pauses
//!   unless `allow_coexist = true`; `reset` only deletes `data_source = 'dora_bridge'`.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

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

use crate::routes::AppState;
use crate::usage_query::{LocalUsage, UsageQuery};

pub const DATA_SOURCE: &str = "dora_bridge";
pub const CCS_REMOTE_SOURCE: &str = "remote_sync";
const LEDGER_FILE: &str = "cc-switch-bridge-state.db";

#[derive(Debug, Clone)]
pub struct BridgeRowInput {
    pub device: String,
    pub tool: String,
    pub model: String,
    pub day: String,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub cache_read_tokens: i64,
    pub cache_creation_tokens: i64,
    pub total_cost_usd: f64,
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
    pub remote_sync_rows: i64,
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
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeSyncPayload {
    #[serde(default)]
    pub db_path: Option<String>,
    #[serde(default)]
    pub allow_coexist: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeResetPayload {
    #[serde(default)]
    pub db_path: Option<String>,
    #[serde(default)]
    pub confirm: bool,
}

fn default_cc_switch_db() -> PathBuf {
    dirs::home_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(".cc-switch")
        .join("cc-switch.db")
}

fn resolve_db_path(custom: Option<&str>) -> PathBuf {
    match custom.map(str::trim).filter(|s| !s.is_empty()) {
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
    format!(
        "{DATA_SOURCE}:{}:{}:{}:{}",
        sanitize_seg(&row.device, 48),
        sanitize_seg(&row.tool, 32),
        sanitize_seg(&row.model, 80),
        sanitize_seg(&row.day, 16)
    )
}

fn row_hash(row: &BridgeRowInput) -> String {
    let mut h = Sha256::new();
    h.update(format!(
        "{}|{}|{}|{}|{:.6}",
        row.input_tokens,
        row.output_tokens,
        row.cache_read_tokens,
        row.cache_creation_tokens,
        row.total_cost_usd
    ));
    hex::encode(h.finalize())
}

fn day_to_unix_secs(day: &str) -> i64 {
    NaiveDate::parse_from_str(day, "%Y-%m-%d")
        .ok()
        .and_then(|d| d.and_hms_opt(12, 0, 0))
        .map_or(0, |dt| dt.and_utc().timestamp())
}

fn open_ledger(data_dir: &Path) -> Result<Connection> {
    std::fs::create_dir_all(data_dir)?;
    let conn = Connection::open(data_dir.join(LEDGER_FILE))?;
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS bridged_rows (
            request_id TEXT PRIMARY KEY,
            row_hash TEXT NOT NULL,
            day TEXT NOT NULL,
            written_at INTEGER NOT NULL
        );",
    )?;
    Ok(conn)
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

pub(crate) fn inspect_status(data_dir: &Path, db_path: &Path) -> BridgeStatus {
    let ledger_rows = open_ledger(data_dir)
        .ok()
        .and_then(|c| {
            c.query_row("SELECT COUNT(*) FROM bridged_rows", [], |r| {
                r.get::<_, i64>(0)
            })
            .ok()
        })
        .unwrap_or(0);
    if !db_path.is_file() {
        return BridgeStatus {
            db_path: db_path.display().to_string(),
            db_exists: false,
            dora_bridge_rows: 0,
            remote_sync_rows: 0,
            ledger_rows,
            conflict_detected: false,
        };
    }
    let Ok(conn) = Connection::open_with_flags(db_path, OpenFlags::SQLITE_OPEN_READ_ONLY) else {
        return BridgeStatus {
            db_path: db_path.display().to_string(),
            db_exists: true,
            dora_bridge_rows: 0,
            remote_sync_rows: 0,
            ledger_rows,
            conflict_detected: false,
        };
    };
    let cols = table_columns(&conn, "proxy_request_logs").unwrap_or_default();
    let (dora_bridge_rows, remote_sync_rows) = if cols.contains("data_source") {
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
    BridgeStatus {
        db_path: db_path.display().to_string(),
        db_exists: true,
        dora_bridge_rows,
        remote_sync_rows,
        ledger_rows,
        conflict_detected: remote_sync_rows > 0,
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
    let remote_sync_rows = if has_data_source {
        cc_conn
            .query_row(
                "SELECT COUNT(*) FROM proxy_request_logs WHERE data_source = ?1",
                [CCS_REMOTE_SOURCE],
                |r| r.get::<_, i64>(0),
            )
            .unwrap_or(0)
    } else {
        0
    };
    if remote_sync_rows > 0 && !allow_coexist {
        return Ok(BridgeSyncReport {
            ok: true,
            paused: true,
            pause_reason: Some("ccs_ssh_sync_conflict".to_owned()),
            db_path: db_path.display().to_string(),
            remote_sync_rows,
            ..BridgeSyncReport::default()
        });
    }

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
            "SELECT request_id FROM proxy_request_logs WHERE request_id LIKE 'dora_bridge:%'"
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
    let mut ledger_updates: Vec<(String, String, String)> = Vec::new();

    // Crash-safe order: commit cc-switch.db FIRST, then sidecar ledger.
    let tx = cc_conn.transaction()?;
    for row in rows {
        let Some(app_type) = map_app_type(&row.tool) else {
            continue;
        };
        let req_id = deterministic_request_id(row);
        let hash = row_hash(row);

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
            let update_sql = if has_data_source {
                "UPDATE proxy_request_logs
                 SET input_tokens = ?1, output_tokens = ?2, cache_read_tokens = ?3,
                     cache_creation_tokens = ?4, total_cost_usd = ?5
                 WHERE request_id = ?6 AND data_source = ?7"
            } else {
                "UPDATE proxy_request_logs
                 SET input_tokens = ?1, output_tokens = ?2, cache_read_tokens = ?3,
                     cache_creation_tokens = ?4, total_cost_usd = ?5
                 WHERE request_id = ?6"
            };
            let affected = if has_data_source {
                tx.execute(
                    update_sql,
                    rusqlite::params![
                        row.input_tokens,
                        row.output_tokens,
                        row.cache_read_tokens,
                        row.cache_creation_tokens,
                        row.total_cost_usd,
                        &req_id,
                        DATA_SOURCE
                    ],
                )?
            } else {
                tx.execute(
                    update_sql,
                    rusqlite::params![
                        row.input_tokens,
                        row.output_tokens,
                        row.cache_read_tokens,
                        row.cache_creation_tokens,
                        row.total_cost_usd,
                        &req_id
                    ],
                )?
            };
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
        let provider_id = format!("{} · {}", row.device, row.tool);
        let created_at = day_to_unix_secs(&row.day);
        let mut values: Vec<rusqlite::types::Value> = vec![
            req_id.clone().into(),
            provider_id.into(),
            app_type.to_owned().into(),
            row.model.clone().into(),
            row.input_tokens.into(),
            row.output_tokens.into(),
            row.cache_read_tokens.into(),
            row.cache_creation_tokens.into(),
            row.total_cost_usd.into(),
            200_i64.into(),
            created_at.into(),
        ];
        if has_data_source {
            col_names.push("data_source");
            values.push(DATA_SOURCE.to_owned().into());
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
        let changed = tx.execute(&insert_sql, params_from_iter(values))?;
        if changed > 0 {
            inserted += 1;
        }
        ledger_updates.push((req_id, hash, row.day.clone()));
    }
    tx.commit()?;

    // Follow with sidecar ledger commit
    let now = i64::try_from(
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs(),
    )
    .unwrap_or(0);
    let ltx = ledger.transaction()?;
    for (req_id, hash, day) in ledger_updates {
        ltx.execute(
            "INSERT OR REPLACE INTO bridged_rows (request_id, row_hash, day, written_at)
             VALUES (?1, ?2, ?3, ?4)",
            rusqlite::params![req_id, hash, day, now],
        )?;
    }
    ltx.commit()?;

    Ok(BridgeSyncReport {
        ok: true,
        paused: false,
        pause_reason: None,
        db_path: db_path.display().to_string(),
        inserted,
        updated,
        skipped_unchanged,
        skipped_archived,
        remote_sync_rows,
    })
}

pub(crate) fn reset_bridge(data_dir: &Path, db_path: &Path) -> Result<usize> {
    let mut removed = 0usize;
    if db_path.is_file() {
        let conn = Connection::open(db_path)?;
        let cols = table_columns(&conn, "proxy_request_logs")?;
        removed = if cols.contains("data_source") {
            conn.execute(
                "DELETE FROM proxy_request_logs WHERE data_source = ?1",
                [DATA_SOURCE],
            )?
        } else {
            conn.execute(
                "DELETE FROM proxy_request_logs WHERE request_id LIKE 'dora_bridge:%'",
                [],
            )?
        };
    }
    let ledger = open_ledger(data_dir)?;
    ledger.execute("DELETE FROM bridged_rows", [])?;
    Ok(removed)
}

pub(crate) fn collect_usage_rows_for_bridge(query: &LocalUsage) -> Result<Vec<BridgeRowInput>> {
    let summary = query.summary(&UsageQuery {
        range: Some("30d".into()),
        device: Some("all".into()),
        ..UsageQuery::default()
    })?;
    let pricing = query.current_pricing()?;
    let fx = pricing.effective_fx_rate().max(0.01);
    let mut rows = Vec::new();
    // Aggregate per tool/model using local ledger records (bounded to recent 30d)
    let page = query.records(&UsageQuery {
        range: Some("30d".into()),
        limit: Some(500),
        ..UsageQuery::default()
    })?;
    let mut grouped: BTreeMap<(String, String, String, String), BridgeRowInput> = BTreeMap::new();
    if let Some(arr) = page.get("rows").and_then(Value::as_array) {
        for r in arr {
            let tool = r.get("tool").and_then(Value::as_str).unwrap_or("");
            if Tool::from_id(tool).is_none() || map_app_type(tool).is_none() {
                continue;
            }
            let model = r
                .get("modelResolved")
                .or_else(|| r.get("model"))
                .and_then(Value::as_str)
                .unwrap_or("unknown");
            let day = r.get("day").and_then(Value::as_str).unwrap_or("");
            if day.is_empty() {
                continue;
            }
            let device = r
                .get("device")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .unwrap_or("local");
            let key = (
                device.to_owned(),
                tool.to_owned(),
                model.to_owned(),
                day.to_owned(),
            );
            let slot = grouped.entry(key).or_insert_with(|| BridgeRowInput {
                device: device.to_owned(),
                tool: tool.to_owned(),
                model: model.to_owned(),
                day: day.to_owned(),
                input_tokens: 0,
                output_tokens: 0,
                cache_read_tokens: 0,
                cache_creation_tokens: 0,
                total_cost_usd: 0.0,
            });
            slot.input_tokens += r.get("inputOther").and_then(Value::as_i64).unwrap_or(0);
            slot.output_tokens += r.get("output").and_then(Value::as_i64).unwrap_or(0);
            slot.cache_read_tokens += r.get("inputCacheRead").and_then(Value::as_i64).unwrap_or(0);
            slot.cache_creation_tokens += r
                .get("inputCacheCreation")
                .and_then(Value::as_i64)
                .unwrap_or(0);
            slot.total_cost_usd += r.get("costCny").and_then(Value::as_f64).unwrap_or(0.0) / fx;
        }
    }
    let _ = summary;
    rows.extend(grouped.into_values());
    Ok(rows)
}

pub(crate) async fn status_get(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let data_dir = state.usage.snapshot().data_dir;
    let status =
        tokio::task::spawn_blocking(move || inspect_status(&data_dir, &default_cc_switch_db()))
            .await
            .unwrap_or_else(|_| BridgeStatus {
                db_path: default_cc_switch_db().display().to_string(),
                db_exists: false,
                dora_bridge_rows: 0,
                remote_sync_rows: 0,
                ledger_rows: 0,
                conflict_detected: false,
            });
    Json(status)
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
    let db_path = resolve_db_path(payload.db_path.as_deref());
    let result = tokio::task::spawn_blocking(move || {
        let rows = collect_usage_rows_for_bridge(&query)?;
        run_bridge_rows(&data_dir, &db_path, &rows, payload.allow_coexist)
    })
    .await;
    match result {
        Ok(Ok(report)) => Json(report).into_response(),
        Ok(Err(err)) => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": err.to_string() })),
        )
            .into_response(),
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
    let db_path = resolve_db_path(payload.db_path.as_deref());
    match tokio::task::spawn_blocking(move || reset_bridge(&data_dir, &db_path)).await {
        Ok(Ok(removed)) => Json(json!({ "ok": true, "removed": removed })).into_response(),
        Ok(Err(err)) => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": err.to_string() })),
        )
            .into_response(),
        Err(_) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "bridge_reset_failed" })),
        )
            .into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn create_mock_cc_switch_db(path: &Path) -> Result<()> {
        let conn = Connection::open(path)?;
        conn.execute_batch(
            "CREATE TABLE proxy_request_logs (
                request_id TEXT PRIMARY KEY,
                provider_id TEXT NOT NULL,
                app_type TEXT NOT NULL,
                model TEXT NOT NULL,
                input_tokens INTEGER NOT NULL,
                output_tokens INTEGER NOT NULL,
                cache_read_tokens INTEGER NOT NULL,
                cache_creation_tokens INTEGER NOT NULL,
                total_cost_usd REAL NOT NULL,
                status_code INTEGER NOT NULL,
                created_at INTEGER NOT NULL,
                data_source TEXT NOT NULL DEFAULT 'proxy'
            );",
        )?;
        Ok(())
    }

    #[test]
    fn bridge_is_idempotent_prevents_30d_resurrection_and_respects_ccs_coexistence() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let data_dir = dir.path().join("data");
        let cc_db = dir.path().join("cc-switch.db");
        create_mock_cc_switch_db(&cc_db)?;

        let mut rows = vec![BridgeRowInput {
            device: "laptop".into(),
            tool: "codex".into(),
            model: "gpt-5".into(),
            day: "2026-04-01".into(),
            input_tokens: 1_000,
            output_tokens: 400,
            cache_read_tokens: 200,
            cache_creation_tokens: 0,
            total_cost_usd: 0.05,
        }];

        // First run inserts 1 row
        let r1 = run_bridge_rows(&data_dir, &cc_db, &rows, false)?;
        assert_eq!(r1.inserted, 1);
        assert_eq!(r1.updated, 0);

        // Repeat with identical data -> skipped_unchanged, zero duplicate rows
        let r2 = run_bridge_rows(&data_dir, &cc_db, &rows, false)?;
        assert_eq!(r2.inserted, 0);
        assert_eq!(r2.updated, 0);
        assert_eq!(r2.skipped_unchanged, 1);

        // Update token counts -> updates existing row in place
        rows[0].output_tokens = 600;
        let r3 = run_bridge_rows(&data_dir, &cc_db, &rows, false)?;
        assert_eq!(r3.updated, 1);

        // Simulate CC Switch 30-day rollup_and_prune deleting the bridged row
        {
            let conn = Connection::open(&cc_db)?;
            conn.execute("DELETE FROM proxy_request_logs", [])?;
        }
        // Re-running bridge MUST NOT resurrect the archived row!
        let r4 = run_bridge_rows(&data_dir, &cc_db, &rows, false)?;
        assert_eq!(r4.inserted, 0);
        assert_eq!(r4.updated, 0);
        assert_eq!(r4.skipped_archived, 1);
        assert_eq!(inspect_status(&data_dir, &cc_db).dora_bridge_rows, 0);

        // Insert a ccs-ssh-sync remote_sync row -> conflict pauses bridge when allow_coexist=false
        {
            let conn = Connection::open(&cc_db)?;
            conn.execute(
                "INSERT INTO proxy_request_logs VALUES ('ccs:1','p','codex','gpt-5',1,1,0,0,0.01,200,1700000000,'remote_sync')",
                [],
            )?;
        }
        let r5 = run_bridge_rows(&data_dir, &cc_db, &rows, false)?;
        assert!(r5.paused);
        assert_eq!(r5.pause_reason.as_deref(), Some("ccs_ssh_sync_conflict"));

        // Reset deletes ONLY dora_bridge rows, leaving remote_sync untouched
        reset_bridge(&data_dir, &cc_db)?;
        let st = inspect_status(&data_dir, &cc_db);
        assert_eq!(st.remote_sync_rows, 1);
        assert_eq!(st.ledger_rows, 0);
        Ok(())
    }
}
