//! Persisted window geometry with multi-monitor visibility clamping.

use std::path::Path;

use dm_server::ops::{self, WindowState};
use tauri::{PhysicalPosition, PhysicalSize, WebviewWindow};

const MIN_WIDTH: u32 = 960;
const MIN_HEIGHT: u32 = 620;
const MIN_VISIBLE_X: i32 = 120;
const MIN_VISIBLE_Y: i32 = 80;

/// Restore persisted window bounds if at least a usable region overlaps an available monitor.
pub fn restore(window: &WebviewWindow, data_dir: &Path) {
    let Some(saved) = ops::read_window_state(data_dir) else {
        let _ = window.center();
        return;
    };
    let width = saved.width.max(MIN_WIDTH);
    let height = saved.height.max(MIN_HEIGHT);

    let visible = window
        .available_monitors()
        .is_ok_and(|monitors| is_visible_on_any(&monitors, saved.x, saved.y, width, height));

    let _ = window.set_size(PhysicalSize::new(width, height));
    if visible {
        let _ = window.set_position(PhysicalPosition::new(saved.x, saved.y));
    } else {
        let _ = window.center();
    }
    if saved.maximized {
        let _ = window.maximize();
    }
}

/// Capture the current non-minimized window bounds.
#[must_use]
pub fn capture(window: &WebviewWindow) -> Option<WindowState> {
    if window.is_minimized().unwrap_or(false) {
        return None;
    }
    let maximized = window.is_maximized().unwrap_or(false);
    let pos = window.outer_position().ok()?;
    let size = window.inner_size().ok()?;
    if size.width < 400 || size.height < 300 {
        return None;
    }
    Some(WindowState {
        x: pos.x,
        y: pos.y,
        width: size.width,
        height: size.height,
        maximized,
    })
}

fn is_visible_on_any(monitors: &[tauri::Monitor], x: i32, y: i32, width: u32, height: u32) -> bool {
    let w = i32::try_from(width).unwrap_or(1280);
    let h = i32::try_from(height).unwrap_or(840);
    let win_right = x.saturating_add(w);
    let win_bottom = y.saturating_add(h);
    monitors.iter().any(|m| {
        let mp = m.position();
        let ms = m.size();
        let mw = i32::try_from(ms.width).unwrap_or(1920);
        let mh = i32::try_from(ms.height).unwrap_or(1080);
        let mon_right = mp.x.saturating_add(mw);
        let mon_bottom = mp.y.saturating_add(mh);
        let overlap_x = win_right.min(mon_right) - x.max(mp.x);
        let overlap_y = win_bottom.min(mon_bottom) - y.max(mp.y);
        overlap_x >= MIN_VISIBLE_X && overlap_y >= MIN_VISIBLE_Y
    })
}
