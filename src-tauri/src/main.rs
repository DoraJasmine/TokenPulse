#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod autostart;
mod single_instance;
mod webview_memory;
mod window_state;

use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use anyhow::{Context, Result};
use dm_server::LocalServer;
use dm_server::ops::{self, WindowState};
use tauri::menu::{MenuBuilder, MenuItem, MenuItemBuilder};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::window::Color;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent, async_runtime};
use webview_memory::WebViewMemoryController;

const APP_TITLE: &str = "TokenPulse";
const TRAY_ID: &str = "tokenpulse-tray";

fn desktop_platform() -> &'static str {
    #[cfg(target_os = "macos")]
    {
        "macos"
    }
    #[cfg(target_os = "windows")]
    {
        "windows"
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        "linux"
    }
}

fn navigate_window(app: &AppHandle, path: &str, memory: &WebViewMemoryController) {
    memory.show_main_window(app);
    if let Some(window) = app.get_webview_window("main") {
        let script =
            format!("window.dispatchEvent(new CustomEvent('dm:navigate',{{detail:{path:?}}}));");
        let _ = window.eval(&script);
    }
}

fn open_in_browser(url: &str) {
    let Ok(parsed) = url.trim().parse::<tauri::Url>() else {
        return;
    };
    if !matches!(parsed.scheme(), "http" | "https") {
        return;
    }
    let clean = parsed.as_str();
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let _ = Command::new("rundll32.exe")
            .args(["url.dll,FileProtocolHandler", clean])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn();
    }
    #[cfg(target_os = "macos")]
    {
        let _ = Command::new("open").arg(clean).spawn();
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let _ = Command::new("xdg-open").arg(clean).spawn();
    }
}

struct AutostartTrayItem(MenuItem<tauri::Wry>);

fn autostart_menu_label(enabled: bool) -> &'static str {
    if enabled {
        "✓ 开机自启动"
    } else {
        "开机自启动"
    }
}

fn sync_autostart_ui(app: &AppHandle, enabled: bool) {
    if let Some(item) = app.try_state::<AutostartTrayItem>() {
        let _ = item.0.set_text(autostart_menu_label(enabled));
    }
    if let Some(window) = app.get_webview_window("main") {
        let script =
            format!("window.dispatchEvent(new CustomEvent('dm:autostart',{{detail:{enabled}}}));");
        let _ = window.eval(&script);
    }
}

#[tauri::command]
fn get_autostart() -> bool {
    autostart::is_enabled()
}

#[tauri::command]
#[expect(
    clippy::needless_pass_by_value,
    reason = "Tauri command extractor injects AppHandle by value"
)]
fn set_autostart(app: AppHandle, enabled: bool) -> Result<bool, String> {
    autostart::set_enabled(enabled).map_err(|err| err.to_string())?;
    sync_autostart_ui(&app, enabled);
    Ok(enabled)
}

#[tauri::command]
fn open_external_url(url: &str) {
    open_in_browser(url);
}

#[allow(clippy::too_many_lines)]
fn setup_tray(
    app: &AppHandle,
    server_url: String,
    server_handle: Weak<LocalServer>,
    quitting: Arc<AtomicBool>,
    pending_bounds: Arc<Mutex<Option<WindowState>>>,
    data_dir: PathBuf,
    memory: WebViewMemoryController,
) -> tauri::Result<()> {
    let show_item = MenuItemBuilder::with_id("show", "显示主窗口").build(app)?;
    let usage_item = MenuItemBuilder::with_id("nav_usage", "用量").build(app)?;
    let quota_item = MenuItemBuilder::with_id("nav_quota", "额度监控").build(app)?;
    let sessions_item = MenuItemBuilder::with_id("nav_sessions", "会话历史").build(app)?;
    let refresh_item = MenuItemBuilder::with_id("refresh", "立即刷新用量").build(app)?;
    let open_web_item = MenuItemBuilder::with_id("open_web", "在浏览器中打开").build(app)?;
    let autostart_item =
        MenuItemBuilder::with_id("autostart", autostart_menu_label(autostart::is_enabled()))
            .build(app)?;
    app.manage(AutostartTrayItem(autostart_item.clone()));
    let quit_item = MenuItemBuilder::with_id("quit", "退出 TokenPulse").build(app)?;

    let menu = MenuBuilder::new(app)
        .item(&show_item)
        .separator()
        .item(&usage_item)
        .item(&quota_item)
        .item(&sessions_item)
        .separator()
        .item(&refresh_item)
        .item(&open_web_item)
        .item(&autostart_item)
        .separator()
        .item(&quit_item)
        .build()?;

    let tooltip_server = server_handle.clone();
    let tooltip_quitting = Arc::clone(&quitting);
    let menu_memory = memory.clone();
    let click_memory = memory;

    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip(APP_TITLE)
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(move |app, event| match event.id().as_ref() {
            "show" => menu_memory.show_main_window(app),
            "nav_usage" => navigate_window(app, "usage", &menu_memory),
            "nav_quota" => navigate_window(app, "quota", &menu_memory),
            "nav_sessions" => navigate_window(app, "sessions", &menu_memory),
            "refresh" => {
                if let Some(server) = server_handle.upgrade() {
                    let _ = server.trigger_refresh();
                }
            }
            "open_web" => open_in_browser(&server_url),
            "autostart" => {
                let next = !autostart::is_enabled();
                if autostart::set_enabled(next).is_ok() {
                    sync_autostart_ui(app, next);
                }
            }
            "quit" => {
                if let Ok(guard) = pending_bounds.lock() {
                    if let Some(st) = *guard {
                        ops::write_window_state(&data_dir, st);
                    }
                }
                quitting.store(true, Ordering::SeqCst);
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(move |tray, event| {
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
                        click_memory.hide_to_tray(&window);
                    } else {
                        click_memory.show_main_window(app);
                    }
                }
            }
        });

    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }
    let tray = builder.build(app)?;

    // Periodically refresh dynamic tray tooltip with today's cost & token count.
    std::thread::spawn(move || {
        let mut first = true;
        loop {
            if !first {
                for _ in 0..30 {
                    if tooltip_quitting.load(Ordering::SeqCst) {
                        return;
                    }
                    std::thread::sleep(Duration::from_secs(1));
                }
            }
            first = false;
            if tooltip_quitting.load(Ordering::SeqCst) {
                break;
            }
            let tip = tooltip_server
                .upgrade()
                .map(|server| server.today_tray_tooltip());
            if let Some(text) = tip {
                let _ = tray.set_tooltip(Some(&text));
            }
        }
    });

    Ok(())
}

#[allow(clippy::too_many_lines)]
fn main() -> Result<()> {
    let Some(instance_guard) = single_instance::acquire(APP_TITLE) else {
        return Ok(());
    };
    let activation_watcher = instance_guard.take_activation_watcher();

    // If a lightweight headless `tokenpulse-cli web` daemon is currently holding `usage.lock`
    // (for example, started remotely via SSH while the desktop GUI was closed), ask it to stop
    // gracefully so the desktop app smoothly takes over the ledger and RemoteNode listener.
    let stopped_headless = async_runtime::block_on(async {
        if let Ok(dir) = ops::data_dir()
            && ops::read_runtime_state(&dir).is_some()
        {
            return ops::stop_running().await.is_ok();
        }
        false
    });
    if stopped_headless {
        std::thread::sleep(Duration::from_millis(180));
    }

    let server = async_runtime::block_on(LocalServer::start(0))
        .context("could not start the desktop HTTP server")?;
    let server_url = server.url();
    let data_dir = server.data_dir().to_path_buf();
    let server_shutdown = server.shutdown_token();
    let url: tauri::Url = server_url.parse().context("invalid local server URL")?;
    let origin = url.origin();
    let mut server = Arc::new(server);
    let quitting = Arc::new(AtomicBool::new(false));
    let pending_bounds: Arc<Mutex<Option<WindowState>>> = Arc::new(Mutex::new(None));
    let memory = WebViewMemoryController::new();

    let tray_server = Arc::downgrade(&server);
    let tray_quitting = Arc::clone(&quitting);
    let tray_bounds = Arc::clone(&pending_bounds);
    let tray_data_dir = data_dir.clone();
    let tray_memory = memory.clone();
    let close_quitting = Arc::clone(&quitting);
    let close_bounds = Arc::clone(&pending_bounds);
    let close_data_dir = data_dir.clone();
    let event_memory = memory.clone();
    let setup_memory = memory.clone();
    let activate_memory = memory.clone();
    let exit_quitting = Arc::clone(&quitting);
    let exit_bounds = Arc::clone(&pending_bounds);
    let exit_data_dir = data_dir.clone();
    let tray_url = server_url;

    let init_script = format!(
        "window.__DM_DESKTOP__ = {{ platform: {:?}, version: {:?} }};",
        desktop_platform(),
        env!("CARGO_PKG_VERSION")
    );

    let app = tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            open_external_url,
            get_autostart,
            set_autostart
        ])
        .setup(move |app| {
            let exit_handle = app.handle().clone();
            async_runtime::spawn(async move {
                server_shutdown.cancelled().await;
                if let Ok(guard) = exit_bounds.lock() {
                    if let Some(st) = *guard {
                        ops::write_window_state(&exit_data_dir, st);
                    }
                }
                exit_quitting.store(true, Ordering::SeqCst);
                exit_handle.exit(0);
            });

            setup_tray(
                app.handle(),
                tray_url,
                tray_server,
                tray_quitting,
                tray_bounds,
                tray_data_dir,
                tray_memory,
            )?;

            let mut builder = WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
                .title(APP_TITLE)
                .inner_size(1320.0, 860.0)
                .min_inner_size(960.0, 620.0)
                .background_color(Color(15, 23, 42, 255))
                .initialization_script(&init_script)
                .on_navigation(move |target| {
                    if target.origin() == origin {
                        return true;
                    }
                    if matches!(target.scheme(), "http" | "https") {
                        open_in_browser(target.as_str());
                    }
                    false
                })
                .on_new_window(move |target, _features| {
                    if matches!(target.scheme(), "http" | "https") {
                        open_in_browser(target.as_str());
                    }
                    tauri::webview::NewWindowResponse::Deny
                });

            #[cfg(not(target_os = "macos"))]
            {
                builder = builder.decorations(false);
            }
            #[cfg(target_os = "macos")]
            {
                builder = builder
                    .title_bar_style(tauri::TitleBarStyle::Overlay)
                    .hidden_title(true);
            }

            builder = WebViewMemoryController::configure_builder(builder);

            let window = builder.build()?;
            window_state::restore(&window, &close_data_dir);
            // Explicitly show, unminimize, and focus the main window on startup so
            // relaunches triggered from a silent installer or background updater never stay hidden.
            setup_memory.show_main_window(app.handle());

            let activate_app = app.handle().clone();
            activation_watcher.start(move || {
                let handle = activate_app.clone();
                let mem = activate_memory.clone();
                let _ = activate_app.run_on_main_thread(move || {
                    mem.show_main_window(&handle);
                });
            });

            let event_window = window.clone();
            window.on_window_event(move |event| match event {
                WindowEvent::Moved(_) => {
                    if let Some(st) = window_state::capture(&event_window) {
                        if let Ok(mut guard) = close_bounds.lock() {
                            *guard = Some(st);
                        }
                    }
                    event_memory.on_external_show(&event_window);
                }
                WindowEvent::Resized(_) => {
                    if let Some(st) = window_state::capture(&event_window) {
                        if let Ok(mut guard) = close_bounds.lock() {
                            *guard = Some(st);
                        }
                    }
                    event_memory.on_resized(&event_window);
                }
                WindowEvent::Focused(focused) => {
                    event_memory.on_focus_changed(&event_window, *focused);
                }
                WindowEvent::CloseRequested { api, .. } => {
                    if let Some(st) = window_state::capture(&event_window) {
                        ops::write_window_state(&close_data_dir, st);
                    } else if let Ok(guard) = close_bounds.lock() {
                        if let Some(st) = *guard {
                            ops::write_window_state(&close_data_dir, st);
                        }
                    }
                    if !close_quitting.load(Ordering::SeqCst) {
                        api.prevent_close();
                        event_memory.hide_to_tray(&event_window);
                    }
                }
                _ => {}
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .context("could not initialize Tauri")?;

    let reopen_memory = memory.clone();
    let exit_code = app.run_return(move |app_handle, event| {
        #[cfg(target_os = "macos")]
        if let tauri::RunEvent::Reopen {
            has_visible_windows: false,
            ..
        } = event
        {
            reopen_memory.show_main_window(app_handle);
        }
        #[cfg(not(target_os = "macos"))]
        let _ = (&app_handle, &event, &reopen_memory);
    });
    if let Ok(guard) = pending_bounds.lock() {
        if let Some(st) = *guard {
            ops::write_window_state(&data_dir, st);
        }
    }
    quitting.store(true, Ordering::SeqCst);
    // Only an in-flight tray callback can still own a strong reference; bound the wait
    // so a stalled tooltip query can never hang desktop exit indefinitely.
    let mut owned_server = None;
    for _ in 0..300 {
        match Arc::try_unwrap(server) {
            Ok(owned) => {
                owned_server = Some(owned);
                break;
            }
            Err(shared) => server = shared,
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    if let Some(owned) = owned_server {
        async_runtime::block_on(owned.stop()).context("could not stop the desktop HTTP server")?;
    }
    drop(instance_guard);
    std::process::exit(exit_code);
}
