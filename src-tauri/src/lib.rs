mod backend;
mod policy;

use tauri::{Manager, RunEvent, WebviewUrl, WebviewWindowBuilder};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            let _ = open_main_window(app);
        }))
        .plugin(tauri_plugin_shell::init())
        .manage(backend::BackendState::default())
        .invoke_handler(tauri::generate_handler![backend::desktop_bootstrap])
        .setup(|app| {
            tauri::async_runtime::block_on(backend::start(app.handle()))?;
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("failed to build DoraMonitor")
        .run(|app, event| {
            if let RunEvent::ExitRequested { .. } = event {
                backend::shutdown(app);
            }
        });
}

pub fn open_main_window(app: &tauri::AppHandle) -> tauri::Result<()> {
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
