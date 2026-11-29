mod backend;
mod policy;
mod tray;

use std::sync::Mutex;
use tauri::{Manager, RunEvent, WebviewUrl, WebviewWindowBuilder, WindowEvent};

fn log_directory() -> std::path::PathBuf {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(std::path::PathBuf::from)
        .unwrap_or_else(std::env::temp_dir)
        .join(".doramonitor")
        .join("logs")
}

pub struct UiState {
    minimized: Mutex<bool>,
    quitting: Mutex<bool>,
}

impl Default for UiState {
    fn default() -> Self {
        Self {
            minimized: Mutex::new(false),
            quitting: Mutex::new(false),
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(
            tauri_plugin_log::Builder::new()
                .clear_targets()
                .target(tauri_plugin_log::Target::new(
                    tauri_plugin_log::TargetKind::Folder {
                        path: log_directory(),
                        file_name: Some("desktop".to_string()),
                    },
                ))
                .max_file_size(1_000_000)
                .build(),
        )
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            let _ = open_main_window(app);
        }))
        .plugin(tauri_plugin_shell::init())
        .plugin(tray::plugin())
        .manage(backend::BackendState::default())
        .manage(UiState::default())
        .invoke_handler(tauri::generate_handler![backend::desktop_bootstrap])
        .setup(|app| {
            *app.state::<UiState>().minimized.lock().unwrap() =
                std::env::args().any(|arg| arg == "--minimized");
            tray::init(app.handle())?;
            tauri::async_runtime::block_on(backend::start(app.handle()))?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                if let Err(err) = window.destroy() {
                    log::error!("failed to destroy main window: {err}");
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("failed to build DoraMonitor")
        .run(|app, event| {
            if let RunEvent::ExitRequested { api, .. } = event {
                if *app.state::<UiState>().quitting.lock().unwrap() {
                    backend::shutdown(app);
                } else {
                    api.prevent_exit();
                }
            }
        });
}

pub fn should_start_minimized(app: &tauri::AppHandle) -> bool {
    *app.state::<UiState>().minimized.lock().unwrap()
}

pub fn open_main_window(app: &tauri::AppHandle) -> tauri::Result<()> {
    *app.state::<UiState>().minimized.lock().unwrap() = false;
    if let Some(window) = app.get_webview_window("main") {
        window.show()?;
        window.set_focus()?;
        return Ok(());
    }
    WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
        .title("DoraMonitor")
        .inner_size(1280.0, 800.0)
        .min_inner_size(960.0, 640.0)
        .build()?;
    Ok(())
}
