//! Runtime lifecycle (`server.json`) and CLI operations (`status`, `stop`, `tools`, `sync`, `ccswitch`).

use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{Context, Result};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::ccswitch;
use crate::extensions::{ExtensionRoots, scan_with_roots};
use crate::usage_paths::Settings;
use crate::usage_query::LocalUsage;

const SERVER_STATE_FILE: &str = "server.json";
const WINDOW_STATE_FILE: &str = "window-state.json";

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowState {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub maximized: bool,
}

/// Read persisted desktop window geometry from `<data_dir>/window-state.json`.
#[must_use]
pub fn read_window_state(data_dir: &Path) -> Option<WindowState> {
    let raw = fs::read_to_string(data_dir.join(WINDOW_STATE_FILE)).ok()?;
    let state: WindowState = serde_json::from_str(&raw).ok()?;
    if state.width < 640 || state.height < 420 || state.width > 16_384 || state.height > 16_384 {
        return None;
    }
    Some(state)
}

/// Atomically persist desktop window geometry to `<data_dir>/window-state.json`.
pub fn write_window_state(data_dir: &Path, state: WindowState) {
    if fs::create_dir_all(data_dir).is_ok() {
        let tmp = data_dir.join(format!(".{WINDOW_STATE_FILE}.{}.tmp", std::process::id()));
        if let Ok(body) = serde_json::to_vec_pretty(&state) {
            if fs::write(&tmp, body).is_ok() {
                let _ = fs::rename(&tmp, data_dir.join(WINDOW_STATE_FILE));
            }
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeState {
    pub pid: u32,
    pub port: u16,
    pub url: String,
    pub started_at: String,
}

/// Resolve the configured rewrite data directory without starting a server.
///
/// # Errors
/// Returns an error if settings cannot be loaded.
pub fn data_dir() -> Result<PathBuf> {
    Ok(Settings::load()?.data_dir)
}

pub(crate) fn write_runtime_state(data_dir: &Path, port: u16, url: &str) {
    let state = RuntimeState {
        pid: std::process::id(),
        port,
        url: url.to_owned(),
        started_at: Utc::now().to_rfc3339(),
    };
    if fs::create_dir_all(data_dir).is_ok() {
        let tmp = data_dir.join(format!(".{SERVER_STATE_FILE}.{}.tmp", state.pid));
        if let Ok(body) = serde_json::to_vec_pretty(&state) {
            if fs::write(&tmp, body).is_ok() {
                let _ = fs::rename(&tmp, data_dir.join(SERVER_STATE_FILE));
            }
        }
    }
}

pub(crate) fn clear_runtime_state(data_dir: &Path) {
    let path = data_dir.join(SERVER_STATE_FILE);
    if let Ok(raw) = fs::read_to_string(&path) {
        if let Ok(state) = serde_json::from_str::<RuntimeState>(&raw) {
            if state.pid == std::process::id() {
                let _ = fs::remove_file(&path);
            }
        }
    }
}

/// Serialize a runtime state snapshot as JSON for CLI output.
///
/// # Errors
/// Returns an error if serialization fails.
pub fn format_runtime_state(state: &RuntimeState) -> Result<String> {
    Ok(serde_json::to_string(state)?)
}

/// Read the last recorded runtime state file (`server.json`).
#[must_use]
pub fn read_runtime_state(data_dir: &Path) -> Option<RuntimeState> {
    let raw = fs::read_to_string(data_dir.join(SERVER_STATE_FILE)).ok()?;
    serde_json::from_str(&raw).ok()
}

fn loopback_client(timeout_sec: u64) -> Result<reqwest::Client> {
    Ok(reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(timeout_sec))
        .build()?)
}

/// Probe a local server's `/api/health` endpoint.
pub async fn probe_health(url: &str) -> Option<Value> {
    let client = loopback_client(2).ok()?;
    let resp = client.get(format!("{url}/api/health")).send().await.ok()?;
    if !resp.status().is_success() {
        return None;
    }
    resp.json::<Value>().await.ok()
}

/// Inspect running daemon status (or offline ledger summary if stopped).
///
/// # Errors
/// Returns an error if settings cannot be loaded.
pub async fn status_json() -> Result<Value> {
    let dir = data_dir()?;
    let state = read_runtime_state(&dir);
    let mut running = false;
    let mut health = Value::Null;
    let mut url = None;
    let mut pid = None;
    if let Some(ref st) = state {
        if let Some(h) = probe_health(&st.url).await {
            let live_pid = h.get("pid").and_then(Value::as_u64);
            if live_pid == Some(u64::from(st.pid)) {
                running = true;
                health = h;
                url = Some(st.url.clone());
                pid = Some(st.pid);
            }
        }
    }
    Ok(json!({
        "running": running,
        "pid": pid,
        "url": url,
        "dataDir": dir.display().to_string(),
        "health": health,
        "ledgerPresent": dir.join("usage.db").is_file(),
    }))
}

/// Gracefully stop a running background `DoraMonitor` server recorded in `server.json`.
///
/// # Errors
/// Returns an error if settings cannot be loaded or the HTTP shutdown call fails.
pub async fn stop_running() -> Result<Value> {
    let dir = data_dir()?;
    let Some(st) = read_runtime_state(&dir) else {
        return Ok(json!({ "ok": true, "stopped": false, "reason": "not_running" }));
    };
    let Some(health) = probe_health(&st.url).await else {
        let _ = fs::remove_file(dir.join(SERVER_STATE_FILE));
        return Ok(json!({ "ok": true, "stopped": false, "reason": "stale_state_cleaned" }));
    };
    if health.get("pid").and_then(Value::as_u64) != Some(u64::from(st.pid)) {
        let _ = fs::remove_file(dir.join(SERVER_STATE_FILE));
        return Ok(json!({ "ok": true, "stopped": false, "reason": "pid_mismatch" }));
    }
    let client = loopback_client(5)?;
    let resp = client
        .post(format!("{}/api/admin/shutdown", st.url))
        .header("Origin", &st.url)
        .send()
        .await
        .context("requesting graceful server shutdown")?;
    if !resp.status().is_success() {
        anyhow::bail!("shutdown rejected with HTTP {}", resp.status());
    }
    // Wait briefly for server socket to close.
    for _ in 0..20 {
        tokio::time::sleep(Duration::from_millis(150)).await;
        if probe_health(&st.url).await.is_none() {
            break;
        }
    }
    let _ = fs::remove_file(dir.join(SERVER_STATE_FILE));
    Ok(json!({ "ok": true, "stopped": true, "pid": st.pid, "url": st.url }))
}

/// Inspect all 8 usage tool roots and 9 MCP/Skills extension tool capabilities offline.
///
/// # Errors
/// Returns an error if settings cannot be loaded.
pub fn tools_json() -> Result<Value> {
    let settings = Settings::load()?;
    let sources = settings.sources_with_wsl(false, &[], true, &[]);
    let usage_tools: Vec<Value> = dm_collect::SOURCES
        .iter()
        .map(|src| {
            let roots = sources
                .get(&src.tool)
                .map(|loc| {
                    loc.homes
                        .iter()
                        .map(|p| {
                            json!({
                                "path": p.display().to_string(),
                                "exists": p.exists(),
                            })
                        })
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            let installed = roots.iter().any(|r| r["exists"] == true);
            json!({
                "id": src.tool.id(),
                "label": src.tool.label(),
                "installed": installed,
                "roots": roots,
            })
        })
        .collect();
    let ext_tools = dirs::home_dir().map_or_else(Vec::new, |home| {
        let roots = ExtensionRoots {
            home,
            data_dir: settings.data_dir.clone(),
            authorized_projects: std::collections::BTreeSet::new(),
        };
        scan_with_roots(&roots).tools
    });
    Ok(json!({
        "dataDir": settings.data_dir.display().to_string(),
        "usageTools": usage_tools,
        "extensionTools": ext_tools,
    }))
}

/// Query or trigger sync on a running local server.
///
/// # Errors
/// Returns an error if no server is running or the HTTP call fails.
pub async fn sync_action(run_now: bool) -> Result<Value> {
    let dir = data_dir()?;
    let st = read_runtime_state(&dir)
        .context("DoraMonitor server is not running; start it with `doramonitor web`")?;
    if probe_health(&st.url).await.is_none() {
        anyhow::bail!("DoraMonitor server is not reachable at {}", st.url);
    }
    let client = loopback_client(15)?;
    let resp = if run_now {
        client
            .post(format!("{}/api/sync", st.url))
            .header("Origin", &st.url)
            .send()
            .await?
    } else {
        client.get(format!("{}/api/sync", st.url)).send().await?
    };
    let status = resp.status();
    let body = resp.json::<Value>().await.unwrap_or_else(|_| json!({}));
    if !status.is_success() {
        anyhow::bail!("sync request failed (HTTP {status}): {body}");
    }
    Ok(body)
}

/// Offline CC Switch bridge status via CLI.
///
/// # Errors
/// Returns an error if settings cannot be loaded.
pub fn ccswitch_status(db_path: Option<&Path>) -> Result<Value> {
    let dir = data_dir()?;
    Ok(serde_json::to_value(ccswitch::inspect_status(
        &dir, db_path,
    ))?)
}

/// Offline CC Switch bridge sync via CLI (bridges synced peers + optional local ledger to `cc-switch.db`).
///
/// # Errors
/// Returns an error if local ledger or target DB cannot be read/written.
pub fn ccswitch_sync(
    db_path: Option<&Path>,
    allow_coexist: bool,
    include_local: bool,
) -> Result<Value> {
    let dir = data_dir()?;
    let target = db_path.map_or_else(
        || {
            dirs::home_dir()
                .unwrap_or_else(|| PathBuf::from("."))
                .join(".cc-switch")
                .join("cc-switch.db")
        },
        Path::to_path_buf,
    );
    let local = LocalUsage::open()?;
    let (rows, peer_rows, local_rows) =
        ccswitch::collect_usage_rows_for_bridge(&dir, &local, include_local)?;
    let mut report = ccswitch::run_bridge_rows(&dir, &target, &rows, allow_coexist)?;
    report.peer_rows = peer_rows;
    report.local_rows = local_rows;
    Ok(serde_json::to_value(report)?)
}

/// Clear only the sidecar watermark ledger without modifying `cc-switch.db`.
///
/// # Errors
/// Returns an error if confirmation is missing or SQLite fails.
pub fn ccswitch_watermark_reset(confirm: bool) -> Result<Value> {
    anyhow::ensure!(confirm, "pass --confirm to clear the bridge ledger");
    let dir = data_dir()?;
    let cleared = ccswitch::reset_watermark_ledger(&dir)?;
    Ok(json!({ "ok": true, "cleared": cleared }))
}

/// Reset `dora_bridge` rows in `cc-switch.db` and clear sidecar ledger.
///
/// # Errors
/// Returns an error if confirmation is missing or SQLite fails.
pub fn ccswitch_reset(db_path: Option<&Path>, confirm: bool) -> Result<Value> {
    anyhow::ensure!(confirm, "pass --confirm to reset dora_bridge rows");
    let dir = data_dir()?;
    let target = db_path.map_or_else(
        || {
            dirs::home_dir()
                .unwrap_or_else(|| PathBuf::from("."))
                .join(".cc-switch")
                .join("cc-switch.db")
        },
        Path::to_path_buf,
    );
    let removed = ccswitch::reset_bridge(&dir, &target)?;
    Ok(json!({ "ok": true, "removed": removed }))
}
