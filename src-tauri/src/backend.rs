use serde::Serialize;
use std::sync::Mutex;
use tauri::{AppHandle, Manager};
use tauri_plugin_shell::process::{CommandChild, CommandEvent};
use tauri_plugin_shell::ShellExt;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackendInfo {
    api_origin: String,
    backend_mode: String,
    backend_version: String,
    api_version: u16,
}

pub struct BackendState {
    info: Mutex<Option<BackendInfo>>,
    child: Mutex<Option<CommandChild>>,
}

impl Default for BackendState {
    fn default() -> Self {
        Self {
            info: Mutex::new(None),
            child: Mutex::new(None),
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

pub fn start(app: &AppHandle) -> Result<(), Box<dyn std::error::Error>> {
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
                    let line = String::from_utf8_lossy(&bytes);
                    if let Ok(message) = serde_json::from_slice::<serde_json::Value>(&bytes) {
                        if message.get("type").and_then(|v| v.as_str()) == Some("ready") {
                            let port = message.get("port").and_then(|v| v.as_u64()).unwrap_or(0);
                            let version = message
                                .get("version")
                                .and_then(|v| v.as_str())
                                .unwrap_or("unknown")
                                .to_string();
                            if port > 0 {
                                let info = BackendInfo {
                                    api_origin: format!("http://127.0.0.1:{port}"),
                                    backend_mode: "owned".to_string(),
                                    backend_version: version,
                                    api_version: 1,
                                };
                                *app_handle.state::<BackendState>().info.lock().unwrap() =
                                    Some(info);
                                if let Err(err) = crate::open_main_window(&app_handle) {
                                    eprintln!("failed to open main window: {err}");
                                }
                            }
                        }
                    } else {
                        println!("node: {line}");
                    }
                }
                CommandEvent::Stderr(bytes) => {
                    eprintln!("node: {}", String::from_utf8_lossy(&bytes));
                }
                CommandEvent::Terminated(payload) => {
                    eprintln!("node sidecar exited: {payload:?}");
                }
                _ => {}
            }
        }
    });
    Ok(())
}

pub fn shutdown(app: &AppHandle) {
    let child = app.state::<BackendState>().child.lock().unwrap().take();
    if let Some(mut child) = child {
        if let Err(err) = child.write(b"{\"type\":\"shutdown\"}\n") {
            eprintln!("failed to stop node sidecar gracefully: {err}");
        }
    }
}
