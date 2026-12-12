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
const STATUS_CACHE_FILE: &str = "status.cache";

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
        "ledgerPresent": dir.join("usage.sqlite3").is_file(),
    }))
}

/// Gracefully stop a running background `TokenPulse` server recorded in `server.json`.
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
        .context("TokenPulse server is not running; start it with `tokenpulse web`")?;
    if probe_health(&st.url).await.is_none() {
        anyhow::bail!("TokenPulse server is not reachable at {}", st.url);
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

/// Format a compact single-line today usage status for `plain` or `tmux` status bars,
/// updating `<data_dir>/status.cache` atomically.
///
/// # Errors
/// Returns an error if settings or the local ledger cannot be opened.
#[allow(clippy::cast_precision_loss)]
pub fn status_line(style: &str) -> Result<String> {
    let dir = data_dir()?;
    let local = LocalUsage::open()?;
    let summary = local.summary(&crate::usage_query::UsageQuery {
        range: Some("today".to_owned()),
        device: Some("all".to_owned()),
        ..crate::usage_query::UsageQuery::default()
    })?;
    let totals = summary.get("totals");
    let tokens = totals
        .and_then(|t| t.get("totalTokens"))
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let reqs = totals
        .and_then(|t| t.get("requests"))
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let cost_cny = totals
        .and_then(|t| t.get("costCny"))
        .and_then(Value::as_f64)
        .unwrap_or(0.0);
    let app = crate::app_settings::AppSettings::load_from_dir(&dir).unwrap_or_default();
    let fx = local
        .current_pricing()
        .map_or(6.67, |p| p.effective_fx_rate().max(0.01));
    let cost_str = if app.currency.eq_ignore_ascii_case("USD") {
        format!("${:.2}", cost_cny / fx)
    } else {
        format!("¥{cost_cny:.2}")
    };
    let tok_str = if tokens >= 1_000_000 {
        format!("{:.1}M", (tokens as f64) / 1_000_000.0)
    } else if tokens >= 1_000 {
        format!("{:.1}K", (tokens as f64) / 1_000.0)
    } else {
        tokens.to_string()
    };
    let plain = format!("{cost_str} · {tok_str} tok ({reqs} req)");
    if fs::create_dir_all(&dir).is_ok() {
        let tmp = dir.join(format!(".{STATUS_CACHE_FILE}.{}.tmp", std::process::id()));
        if fs::write(&tmp, format!("{plain}\n")).is_ok() {
            let _ = fs::rename(&tmp, dir.join(STATUS_CACHE_FILE));
        }
    }
    if style.eq_ignore_ascii_case("tmux") {
        Ok(format!(
            "#[fg=cyan]TokenPulse#[default] {cost_str} · {tok_str}"
        ))
    } else {
        Ok(plain)
    }
}

/// Advisory file lock held for the lifetime of a single desktop process instance.
pub struct ProcessLock {
    file: std::fs::File,
}

impl Drop for ProcessLock {
    fn drop(&mut self) {
        let _ = fs2::FileExt::unlock(&self.file);
    }
}

/// Attempt to acquire a non-blocking exclusive process lock inside the `TokenPulse` data directory.
///
/// Returns `Some(ProcessLock)` if the lock is acquired, and `None` when another live instance
/// holds the lock or the lock file cannot be prepared.
#[must_use]
pub fn try_acquire_single_instance_lock(lock_name: &str) -> Option<ProcessLock> {
    let Ok(dir) = data_dir() else {
        return None;
    };
    try_acquire_lock_in_dir(&dir, lock_name)
}

fn try_acquire_lock_in_dir(dir: &Path, lock_name: &str) -> Option<ProcessLock> {
    if fs::create_dir_all(dir).is_err() {
        return None;
    }
    let path = dir.join(lock_name);
    let Ok(file) = fs::OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .truncate(false)
        .open(&path)
    else {
        return None;
    };
    fs2::FileExt::try_lock_exclusive(&file)
        .ok()
        .map(|()| ProcessLock { file })
}

/// Explicit opt-in read-only check against GitHub Releases (never called automatically).
pub(crate) async fn version_check_get() -> axum::response::Response {
    use axum::response::IntoResponse;
    let current = env!("CARGO_PKG_VERSION");
    let checked_at = Utc::now().to_rfc3339();
    let Ok(client) = reqwest::Client::builder()
        .timeout(Duration::from_secs(5))
        .build()
    else {
        return axum::Json(json!({
            "ok": false,
            "currentVersion": current,
            "latestVersion": Value::Null,
            "hasUpdate": false,
            "releaseUrl": "https://github.com/DoraJasmine/TokenPulse/releases",
            "checkedAt": checked_at,
            "error": "http_client_error",
        }))
        .into_response();
    };
    let resp = client
        .get("https://api.github.com/repos/DoraJasmine/TokenPulse/releases/latest")
        .header("User-Agent", format!("TokenPulse/{current}"))
        .header("Accept", "application/vnd.github+json")
        .send()
        .await;
    match resp {
        Ok(r) if r.status().is_success() => {
            let body = r.json::<Value>().await.unwrap_or_else(|_| json!({}));
            let tag = body
                .get("tag_name")
                .and_then(Value::as_str)
                .map(|s| s.trim_start_matches('v').to_owned());
            let release_url = body
                .get("html_url")
                .and_then(Value::as_str)
                .unwrap_or("https://github.com/DoraJasmine/TokenPulse/releases");
            let has_update = tag
                .as_deref()
                .is_some_and(|latest| !latest.is_empty() && latest != current);
            axum::Json(json!({
                "ok": true,
                "currentVersion": current,
                "latestVersion": tag,
                "hasUpdate": has_update,
                "releaseUrl": release_url,
                "checkedAt": checked_at,
                "error": Value::Null,
            }))
            .into_response()
        }
        _ => axum::Json(json!({
            "ok": false,
            "currentVersion": current,
            "latestVersion": Value::Null,
            "hasUpdate": false,
            "releaseUrl": "https://github.com/DoraJasmine/TokenPulse/releases",
            "checkedAt": checked_at,
            "error": "network_unreachable",
        }))
        .into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn single_instance_lock_blocks_second_holder_until_dropped() {
        let dir = tempfile::tempdir().expect("tempdir");
        let first = try_acquire_lock_in_dir(dir.path(), "tokenpulse-desktop.lock");
        assert!(first.is_some(), "first instance should acquire lock");

        let second = try_acquire_lock_in_dir(dir.path(), "tokenpulse-desktop.lock");
        assert!(
            second.is_none(),
            "second instance should fail while first lock is held"
        );

        drop(first);

        let third = try_acquire_lock_in_dir(dir.path(), "tokenpulse-desktop.lock");
        assert!(
            third.is_some(),
            "lock should be acquirable again after first guard drops"
        );
    }
}
