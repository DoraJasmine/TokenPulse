use crate::policy::{compatible_health, may_stop_backend, retry_delay_ms, BackendOwnership};
use serde::{Deserialize, Serialize};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Manager};
use tauri_plugin_shell::process::{CommandChild, CommandEvent};
use tauri_plugin_shell::ShellExt;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackendInfo {
    api_origin: String,
    backend_mode: String,
    backend_version: String,
    api_version: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Health {
    product: String,
    version: String,
    api_version: u64,
}

pub struct BackendState {
    info: Mutex<Option<BackendInfo>>,
    child: Mutex<Option<CommandChild>>,
    quitting: Mutex<bool>,
    failures: Mutex<u32>,
}

impl Default for BackendState {
    fn default() -> Self {
        Self {
            info: Mutex::new(None),
            child: Mutex::new(None),
            quitting: Mutex::new(false),
            failures: Mutex::new(0),
        }
    }
}

#[tauri::command]
pub fn desktop_bootstrap(state: tauri::State<'_, BackendState>) -> Result<BackendInfo, String> {
    state
        .info
        .lock()
        .map_err(|_| "backend state poisoned".to_string())?
        .clone()
        .ok_or_else(|| "backend is not ready".to_string())
}

fn set_info(app: &AppHandle, info: BackendInfo) {
    *app.state::<BackendState>().info.lock().unwrap() = Some(info);
    if !crate::should_start_minimized(app) {
        if let Err(err) = crate::open_main_window(app) {
            log::error!("failed to open main window: {err}");
        }
    }
}

async fn attach_existing(app: &AppHandle) -> Result<(), String> {
    let port = std::env::var("DORAMONITOR_DESKTOP_PORT")
        .ok()
        .and_then(|value| value.parse::<u16>().ok())
        .unwrap_or(3847);
    let api_origin = format!("http://127.0.0.1:{port}");
    let health = reqwest::Client::new()
        .get(format!("{api_origin}/api/health"))
        .timeout(Duration::from_millis(900))
        .send()
        .await
        .map_err(|err| err.to_string())?
        .json::<Health>()
        .await
        .map_err(|err| err.to_string())?;
    if !compatible_health(&health.product, health.api_version) {
        return Err("incompatible backend".to_string());
    }
    set_info(
        app,
        BackendInfo {
            api_origin,
            backend_mode: "attached".to_string(),
            backend_version: health.version,
            api_version: health.api_version,
        },
    );
    Ok(())
}

pub async fn start(app: &AppHandle) -> Result<(), Box<dyn std::error::Error>> {
    if attach_existing(app).await.is_ok() {
        return Ok(());
    }
    start_owned(app)?;
    Ok(())
}

fn start_owned(app: &AppHandle) -> Result<(), Box<dyn std::error::Error>> {
    if *app.state::<BackendState>().quitting.lock().unwrap() {
        return Ok(());
    }
    let resource_dir = app.path().resource_dir()?;
    let (mut events, child) = app
        .shell()
        .sidecar("dora-node")?
        .current_dir(resource_dir)
        .args([
            "--max-old-space-size=192",
            "resources/runtime/src/server.js",
            "--managed",
            "--with-daemon",
            "--host",
            "127.0.0.1",
            "--port",
            "0",
            "--no-open",
        ])
        .spawn()?;
    *app.state::<BackendState>().child.lock().unwrap() = Some(child);
    let app_handle = app.clone();
    tauri::async_runtime::spawn(async move {
        while let Some(event) = events.recv().await {
            match event {
                CommandEvent::Stdout(bytes) => {
                    if let Ok(message) = serde_json::from_slice::<serde_json::Value>(&bytes) {
                        if message.get("type").and_then(|v| v.as_str()) == Some("ready") {
                            let port = message.get("port").and_then(|v| v.as_u64()).unwrap_or(0);
                            let version = message
                                .get("version")
                                .and_then(|v| v.as_str())
                                .unwrap_or("unknown")
                                .to_string();
                            if port > 0 {
                                set_info(
                                    &app_handle,
                                    BackendInfo {
                                        api_origin: format!("http://127.0.0.1:{port}"),
                                        backend_mode: "owned".to_string(),
                                        backend_version: version,
                                        api_version: 1,
                                    },
                                );
                            }
                        }
                    } else {
                        log::info!("node: {}", String::from_utf8_lossy(&bytes));
                    }
                }
                CommandEvent::Stderr(bytes) => {
                    log::error!("node: {}", String::from_utf8_lossy(&bytes));
                }
                CommandEvent::Terminated(payload) => {
                    log::error!("node sidecar exited: {payload:?}");
                    recover_owned(app_handle.clone()).await;
                }
                _ => {}
            }
        }
    });
    Ok(())
}

async fn recover_owned(app: AppHandle) {
    loop {
        if *app.state::<BackendState>().quitting.lock().unwrap() {
            return;
        }
        app.state::<BackendState>().child.lock().unwrap().take();
        *app.state::<BackendState>().info.lock().unwrap() = None;
        let failure = {
            let state = app.state::<BackendState>();
            let mut failures = state.failures.lock().unwrap();
            let current = *failures;
            *failures += 1;
            current
        };
        let Some(delay) = retry_delay_ms(failure) else {
            log::error!("node sidecar retry budget exhausted");
            return;
        };
        tokio::time::sleep(Duration::from_millis(delay)).await;
        if *app.state::<BackendState>().quitting.lock().unwrap() {
            return;
        }
        match start_owned(&app) {
            Ok(()) => return,
            Err(err) => log::error!("failed to restart node sidecar: {err}"),
        }
    }
}

pub fn refresh(app: &AppHandle) {
    let origin = app
        .state::<BackendState>()
        .info
        .lock()
        .unwrap()
        .as_ref()
        .map(|info| info.api_origin.clone());
    let Some(origin) = origin else {
        log::error!("cannot sync before the backend is ready");
        return;
    };
    tauri::async_runtime::spawn(async move {
        match reqwest::Client::new()
            .post(format!("{origin}/api/sync"))
            .send()
            .await
        {
            Ok(response) => log::info!("manual sync completed with HTTP {}", response.status()),
            Err(err) => log::error!("manual sync failed: {err}"),
        }
    });
}

pub fn shutdown(app: &AppHandle) {
    *app.state::<BackendState>().quitting.lock().unwrap() = true;
    let child = app.state::<BackendState>().child.lock().unwrap().take();
    let ownership = if child.is_some() {
        BackendOwnership::Owned
    } else {
        BackendOwnership::Attached
    };
    if may_stop_backend(ownership) {
        if let Some(mut child) = child {
            if let Err(err) = child.write(b"{\"type\":\"shutdown\"}\n") {
                log::error!("failed to stop node sidecar gracefully: {err}");
            }
        }
    }
}
