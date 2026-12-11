#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod autostart;
mod single_instance;

use std::process::Command;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use anyhow::{Context, Result};
use dm_server::LocalServer;
use tauri::menu::{MenuBuilder, MenuItemBuilder};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::window::Color;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent, async_runtime};

const APP_TITLE: &str = "DoraMonitor";
const TRAY_ID: &str = "doramonitor-tray";

fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

fn open_in_browser(url: &str) {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let _ = Command::new("cmd")
            .args(["/C", "start", "", url])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn();
    }
    #[cfg(target_os = "macos")]
    {
        let _ = Command::new("open").arg(url).spawn();
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let _ = Command::new("xdg-open").arg(url).spawn();
    }
}

fn setup_tray(
    app: &AppHandle,
    server_url: String,
    server_handle: Arc<std::sync::Mutex<Option<LocalServer>>>,
    quitting: Arc<AtomicBool>,
) -> tauri::Result<()> {
    let show_item = MenuItemBuilder::with_id("show", "显示主窗口").build(app)?;
    let refresh_item = MenuItemBuilder::with_id("refresh", "立即刷新用量").build(app)?;
    let open_web_item = MenuItemBuilder::with_id("open_web", "在浏览器中打开").build(app)?;
    let autostart_label = if autostart::is_enabled() {
        "✓ 开机自启动"
    } else {
        "开机自启动"
    };
    let autostart_item = MenuItemBuilder::with_id("autostart", autostart_label).build(app)?;
    let quit_item = MenuItemBuilder::with_id("quit", "退出 DoraMonitor").build(app)?;

    let menu = MenuBuilder::new(app)
        .item(&show_item)
        .item(&refresh_item)
        .item(&open_web_item)
        .item(&autostart_item)
        .separator()
        .item(&quit_item)
        .build()?;

    let autostart_handle = autostart_item.clone();

    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip(APP_TITLE)
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(move |app, event| match event.id().as_ref() {
            "show" => show_main_window(app),
            "refresh" => {
                if let Ok(guard) = server_handle.lock() {
                    if let Some(server) = guard.as_ref() {
                        let _ = server.trigger_refresh();
                    }
                }
            }
            "open_web" => open_in_browser(&server_url),
            "autostart" => {
                let next = !autostart::is_enabled();
                if autostart::set_enabled(next).is_ok() {
                    let _ = autostart_handle.set_text(if next {
                        "✓ 开机自启动"
                    } else {
                        "开机自启动"
                    });
                }
            }
            "quit" => {
                quitting.store(true, Ordering::SeqCst);
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                let app = tray.app_handle();
                if let Some(window) = app.get_webview_window("main") {
                    if window.is_visible().unwrap_or(false)
                        && !window.is_minimized().unwrap_or(false)
                    {
                        let _ = window.hide();
                    } else {
                        show_main_window(app);
                    }
                }
            }
        });

    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }
    builder.build(app)?;
    Ok(())
}

fn main() -> Result<()> {
    let Some(_instance_guard) = single_instance::acquire(APP_TITLE) else {
        return Ok(());
    };

    let server = async_runtime::block_on(LocalServer::start(0))
        .context("could not start the desktop HTTP server")?;
    let server_url = server.url();
    let url: tauri::Url = server_url.parse().context("invalid local server URL")?;
    let origin = url.origin();
    let server_slot = Arc::new(std::sync::Mutex::new(Some(server)));
    let quitting = Arc::new(AtomicBool::new(false));

    let tray_server = Arc::clone(&server_slot);
    let tray_quitting = Arc::clone(&quitting);
    let close_quitting = Arc::clone(&quitting);
    let tray_url = server_url;

    let app = tauri::Builder::default()
        .setup(move |app| {
            setup_tray(app.handle(), tray_url, tray_server, tray_quitting)?;

            let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
                .title(APP_TITLE)
                .inner_size(1280.0, 840.0)
                .min_inner_size(960.0, 620.0)
                .background_color(Color(15, 23, 42, 255))
                .center()
                .on_navigation(move |target| target.origin() == origin)
                .build()?;

            let close_window = window.clone();
            window.on_window_event(move |event| {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    if !close_quitting.load(Ordering::SeqCst) {
                        api.prevent_close();
                        let _ = close_window.hide();
                    }
                }
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .context("could not initialize Tauri")?;

    let exit_code = app.run_return(|_, _| {});
    let server = server_slot.lock().ok().and_then(|mut guard| guard.take());
    if let Some(server) = server {
        async_runtime::block_on(server.stop()).context("could not stop the desktop HTTP server")?;
    }
    std::process::exit(exit_code);
}
