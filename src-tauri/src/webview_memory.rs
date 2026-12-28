//! Windows `WebView2` memory optimization and lifecycle suspension without destroying the window.

#[cfg(any(windows, test))]
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

#[cfg(any(target_os = "windows", test))]
const WINDOWS_BROWSER_ARGS: &str = concat!(
    "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,",
    "Translate,OptimizationHints,MediaRouter,msEdgeSidebarV2 ",
    "--disable-background-networking ",
    "--disable-component-update ",
    "--disable-domain-reliability ",
    "--disable-sync ",
    "--disable-extensions ",
    "--disable-default-apps ",
    "--disable-speech-api ",
    "--renderer-process-limit=1 ",
    "--disk-cache-size=10485760 ",
    "--js-flags=--max-old-space-size=128"
);

#[cfg(any(windows, test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct RestoreTransition {
    generation: u64,
    was_hidden: bool,
}

#[cfg(any(windows, test))]
#[derive(Debug)]
struct MemoryState {
    visible: AtomicBool,
    low_memory: AtomicBool,
    suspended: AtomicBool,
    generation: AtomicU64,
}

#[cfg(any(windows, test))]
impl MemoryState {
    fn new() -> Self {
        Self {
            visible: AtomicBool::new(true),
            low_memory: AtomicBool::new(false),
            suspended: AtomicBool::new(false),
            generation: AtomicU64::new(0),
        }
    }

    fn begin_hide(&self) -> u64 {
        self.visible.store(false, Ordering::SeqCst);
        self.generation.fetch_add(1, Ordering::SeqCst) + 1
    }

    fn is_hidden_generation(&self, expected_gen: u64) -> bool {
        !self.visible.load(Ordering::SeqCst)
            && self.generation.load(Ordering::SeqCst) == expected_gen
    }

    fn is_visible_generation(&self, expected_gen: u64) -> bool {
        self.visible.load(Ordering::SeqCst)
            && self.generation.load(Ordering::SeqCst) == expected_gen
    }

    fn begin_minimize(&self) -> bool {
        self.visible.load(Ordering::SeqCst) && !self.low_memory.swap(true, Ordering::SeqCst)
    }

    fn needs_restore(&self) -> bool {
        !self.visible.load(Ordering::SeqCst)
            || self.low_memory.load(Ordering::SeqCst)
            || self.suspended.load(Ordering::SeqCst)
    }

    fn begin_restore(&self) -> Option<RestoreTransition> {
        if !self.needs_restore() {
            return None;
        }
        let was_hidden = !self.visible.swap(true, Ordering::SeqCst);
        let generation = self.generation.fetch_add(1, Ordering::SeqCst) + 1;
        Some(RestoreTransition {
            generation,
            was_hidden,
        })
    }

    fn force_visible_generation(&self) -> u64 {
        self.visible.store(true, Ordering::SeqCst);
        self.generation.fetch_add(1, Ordering::SeqCst) + 1
    }

    fn mark_low_memory(&self) {
        self.low_memory.store(true, Ordering::SeqCst);
    }

    fn mark_restored(&self) {
        self.visible.store(true, Ordering::SeqCst);
        self.low_memory.store(false, Ordering::SeqCst);
        self.suspended.store(false, Ordering::SeqCst);
    }

    fn should_clear_minimize_low(&self) -> bool {
        self.visible.load(Ordering::SeqCst)
            && self.low_memory.load(Ordering::SeqCst)
            && !self.suspended.load(Ordering::SeqCst)
    }

    /// Records `TrySuspend` completion; returns `true` when the window became visible
    /// while suspension was in flight and must be resumed immediately.
    fn on_suspend_completed(&self, succeeded: bool) -> bool {
        if !succeeded {
            return false;
        }
        if self.visible.load(Ordering::SeqCst) {
            self.suspended.store(false, Ordering::SeqCst);
            true
        } else {
            self.suspended.store(true, Ordering::SeqCst);
            false
        }
    }
}

#[cfg(windows)]
mod imp {
    use std::sync::Arc;
    use std::sync::atomic::Ordering;
    use std::time::Duration;

    use tauri::{AppHandle, Manager, Runtime, WebviewWindow, WebviewWindowBuilder, async_runtime};
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
        ICoreWebView2, ICoreWebView2_3, ICoreWebView2_19, ICoreWebView2Controller,
    };
    use webview2_com::TrySuspendCompletedHandler;
    use windows_core::{BOOL, Interface};
    use windows_sys::Win32::UI::WindowsAndMessaging::{SW_HIDE, ShowWindow};

    use super::{MemoryState, RestoreTransition, WINDOWS_BROWSER_ARGS};

    const SUSPEND_DELAY: Duration = Duration::from_secs(2);

    #[derive(Clone)]
    pub(crate) struct WebViewMemoryController {
        state: Arc<MemoryState>,
    }

    impl WebViewMemoryController {
        pub(crate) fn new() -> Self {
            Self {
                state: Arc::new(MemoryState::new()),
            }
        }

        pub(crate) fn configure_builder<R: Runtime, M: Manager<R>>(
            builder: WebviewWindowBuilder<'_, R, M>,
        ) -> WebviewWindowBuilder<'_, R, M> {
            builder.additional_browser_args(WINDOWS_BROWSER_ARGS)
        }

        pub(crate) fn show_main_window(&self, app: &AppHandle) {
            if let Some(window) = app.get_webview_window("main") {
                self.restore_webview(&window);
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }

        pub(crate) fn hide_to_tray(&self, window: &WebviewWindow) {
            let generation = self.state.begin_hide();
            let _ = window.hide();
            ensure_hwnd_hidden(window);

            let immediate_state = Arc::clone(&self.state);
            let immediate_window = window.clone();
            let _ = window.with_webview(move |webview| {
                if !immediate_state.is_hidden_generation(generation) {
                    return;
                }
                // Defense-in-depth: if `tao`'s cached `WindowFlags::VISIBLE` was stale-false
                // after an external Win32 `ShowWindow`, `window.hide()` returns early as a no-op.
                // Force-hide the Win32 HWND before hiding WebView2 so focus does not bounce back.
                ensure_hwnd_hidden(&immediate_window);
                let controller = webview.controller();
                set_controller_visible(&controller, false);
                if let Some(core) = core_webview2(&controller) {
                    set_memory_usage_low(&core, true);
                    immediate_state.mark_low_memory();
                }
            });

            let delayed_state = Arc::clone(&self.state);
            let delayed_window = window.clone();
            async_runtime::spawn(async move {
                tokio::time::sleep(SUSPEND_DELAY).await;
                if !delayed_state.is_hidden_generation(generation) {
                    return;
                }
                let callback_window = delayed_window.clone();
                let _ = delayed_window.with_webview(move |webview| {
                    if !delayed_state.is_hidden_generation(generation) {
                        return;
                    }
                    let controller = webview.controller();
                    if !set_controller_visible(&controller, false) {
                        return;
                    }
                    let Some(core) = core_webview2(&controller) else {
                        return;
                    };
                    set_memory_usage_low(&core, true);
                    delayed_state.mark_low_memory();
                    try_suspend_core(&core, &delayed_state, &callback_window);
                });
            });
        }

        pub(crate) fn on_resized(&self, window: &WebviewWindow) {
            if window.is_minimized().unwrap_or(false) {
                self.enter_minimized_low_memory(window);
            } else if self.state.should_clear_minimize_low()
                || (window.is_visible().unwrap_or(false)
                    && !self.state.visible.load(Ordering::SeqCst))
            {
                self.restore_webview_and_sync_tao(window);
            }
        }

        pub(crate) fn on_external_show(&self, window: &WebviewWindow) {
            if window.is_visible().unwrap_or(false)
                && !window.is_minimized().unwrap_or(false)
                && !self.state.visible.load(Ordering::SeqCst)
            {
                self.restore_webview_and_sync_tao(window);
            }
        }

        pub(crate) fn on_focus_changed(&self, window: &WebviewWindow, focused: bool) {
            if focused {
                if window.is_visible().unwrap_or(false) {
                    self.restore_webview_and_sync_tao(window);
                }
            } else if window.is_minimized().unwrap_or(false) {
                self.enter_minimized_low_memory(window);
            }
        }

        fn enter_minimized_low_memory(&self, window: &WebviewWindow) {
            if !self.state.begin_minimize() {
                return;
            }
            let state = Arc::clone(&self.state);
            let _ = window.with_webview(move |webview| {
                if !state.visible.load(Ordering::SeqCst) || !state.low_memory.load(Ordering::SeqCst)
                {
                    return;
                }
                if let Some(core) = core_webview2(&webview.controller()) {
                    set_memory_usage_low(&core, true);
                }
            });
        }

        fn restore_webview_and_sync_tao(&self, window: &WebviewWindow) {
            let Some(transition) = self.restore_webview(window) else {
                return;
            };
            if transition.was_hidden {
                // Re-sync tao's cached `WindowFlags::VISIBLE` when the window became visible
                // via an external Win32 `ShowWindow` so subsequent `window.hide()` and
                // `window.set_focus()` calls do not treat the window as already hidden.
                let _ = window.show();
            }
        }

        fn restore_webview(&self, window: &WebviewWindow) -> Option<RestoreTransition> {
            let transition = self.state.begin_restore()?;
            let generation = transition.generation;
            let state = Arc::clone(&self.state);
            let _ = window.with_webview(move |webview| {
                if !state.is_visible_generation(generation) {
                    return;
                }
                restore_controller_and_core(&webview.controller(), &state);
            });
            Some(transition)
        }
    }

    #[expect(
        unsafe_code,
        reason = "Force-hide Win32 HWND when tao's cached WindowFlags::VISIBLE is stale"
    )]
    fn ensure_hwnd_hidden(window: &WebviewWindow) {
        if window.is_visible().unwrap_or(false)
            && let Ok(hwnd) = window.hwnd()
        {
            // SAFETY: `hwnd` is the live Win32 handle of `window` returned by Tauri.
            unsafe {
                ShowWindow(hwnd.0, SW_HIDE);
            }
        }
    }

    #[expect(
        unsafe_code,
        reason = "Query ICoreWebView2 from WebView2 controller on the UI thread"
    )]
    fn core_webview2(controller: &ICoreWebView2Controller) -> Option<ICoreWebView2> {
        // SAFETY: `controller` is a valid COM interface pointer accessed on the WebView2 UI thread.
        unsafe { controller.CoreWebView2().ok() }
    }

    #[expect(
        unsafe_code,
        reason = "Update WebView2 controller visibility on the UI thread"
    )]
    fn set_controller_visible(controller: &ICoreWebView2Controller, visible: bool) -> bool {
        // SAFETY: `controller` is a valid COM interface pointer accessed on the WebView2 UI thread.
        unsafe { controller.SetIsVisible(visible).is_ok() }
    }

    #[expect(
        unsafe_code,
        reason = "Set WebView2 memory usage target level via ICoreWebView2_19"
    )]
    fn set_memory_usage_low(core: &ICoreWebView2, low: bool) {
        let Ok(webview19) = core.cast::<ICoreWebView2_19>() else {
            return;
        };
        let level = if low {
            COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW
        } else {
            COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL
        };
        // SAFETY: `webview19` was obtained via `Interface::cast` on the WebView2 UI thread.
        let _ = unsafe { webview19.SetMemoryUsageTargetLevel(level) };
    }

    #[expect(
        unsafe_code,
        reason = "Check WebView2 suspension state and resume via ICoreWebView2_3"
    )]
    fn resume_if_suspended(core: &ICoreWebView2) {
        let Ok(webview3) = core.cast::<ICoreWebView2_3>() else {
            return;
        };
        let mut suspended = BOOL(0);
        // SAFETY: `webview3` is valid on the UI thread and `suspended` is a stack `BOOL` out-param.
        if unsafe { webview3.IsSuspended(&raw mut suspended) }.is_ok() && suspended.as_bool() {
            // SAFETY: `webview3` is currently suspended; `Resume` runs on the WebView2 UI thread.
            let _ = unsafe { webview3.Resume() };
        }
    }

    fn restore_controller_and_core(controller: &ICoreWebView2Controller, state: &MemoryState) {
        if let Some(core) = core_webview2(controller) {
            resume_if_suspended(&core);
            set_controller_visible(controller, true);
            set_memory_usage_low(&core, false);
        } else {
            set_controller_visible(controller, true);
        }
        state.mark_restored();
    }

    #[expect(
        unsafe_code,
        reason = "Suspend hidden WebView2 instance via ICoreWebView2_3::TrySuspend"
    )]
    fn try_suspend_core(core: &ICoreWebView2, state: &Arc<MemoryState>, window: &WebviewWindow) {
        let Ok(webview3) = core.cast::<ICoreWebView2_3>() else {
            return;
        };
        let mut already_suspended = BOOL(0);
        // SAFETY: `webview3` is valid on the UI thread and `already_suspended` is a valid out-param.
        if unsafe { webview3.IsSuspended(&raw mut already_suspended) }.is_ok()
            && already_suspended.as_bool()
        {
            state.suspended.store(true, Ordering::SeqCst);
            return;
        }

        let callback_state = Arc::clone(state);
        let callback_window = window.clone();
        let handler =
            TrySuspendCompletedHandler::create(Box::new(move |error_code, is_successful| {
                let succeeded = error_code.is_ok() && is_successful;
                if callback_state.on_suspend_completed(succeeded) {
                    let generation = callback_state.force_visible_generation();
                    let inner_state = Arc::clone(&callback_state);
                    let _ = callback_window.with_webview(move |webview| {
                        if !inner_state.is_visible_generation(generation) {
                            return;
                        }
                        restore_controller_and_core(&webview.controller(), &inner_state);
                    });
                }
                Ok(())
            }));

        // SAFETY: `controller` visibility was set to `false` on the UI thread immediately prior
        // to calling `TrySuspend`, and `handler` stays alive via COM refcounting until invoked.
        let _ = unsafe { webview3.TrySuspend(&handler) };
    }
}

#[cfg(not(windows))]
mod imp {
    use tauri::{AppHandle, Manager, Runtime, WebviewWindow, WebviewWindowBuilder};

    #[derive(Clone)]
    pub(crate) struct WebViewMemoryController;

    impl WebViewMemoryController {
        pub(crate) fn new() -> Self {
            Self
        }

        pub(crate) fn configure_builder<R: Runtime, M: Manager<R>>(
            builder: WebviewWindowBuilder<'_, R, M>,
        ) -> WebviewWindowBuilder<'_, R, M> {
            builder
        }

        #[expect(
            clippy::unused_self,
            reason = "Matches Windows WebViewMemoryController method signature"
        )]
        pub(crate) fn show_main_window(&self, app: &AppHandle) {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }

        #[expect(
            clippy::unused_self,
            reason = "Matches Windows WebViewMemoryController method signature"
        )]
        pub(crate) fn hide_to_tray(&self, window: &WebviewWindow) {
            let _ = window.hide();
        }

        #[expect(
            clippy::unused_self,
            reason = "Matches Windows WebViewMemoryController method signature"
        )]
        pub(crate) fn on_resized(&self, _window: &WebviewWindow) {}

        #[expect(
            clippy::unused_self,
            reason = "Matches Windows WebViewMemoryController method signature"
        )]
        pub(crate) fn on_external_show(&self, _window: &WebviewWindow) {}

        #[expect(
            clippy::unused_self,
            reason = "Matches Windows WebViewMemoryController method signature"
        )]
        pub(crate) fn on_focus_changed(&self, _window: &WebviewWindow, _focused: bool) {}
    }
}

pub(crate) use imp::WebViewMemoryController;

#[cfg(test)]
mod tests {
    use super::{MemoryState, WINDOWS_BROWSER_ARGS};

    #[test]
    fn windows_browser_args_preserve_wry_defaults_and_caps() {
        for required in [
            "msWebOOUI",
            "msPdfOOUI",
            "msSmartScreenProtection",
            "--disable-background-networking",
            "--renderer-process-limit=1",
            "--disk-cache-size=10485760",
            "--js-flags=--max-old-space-size=128",
        ] {
            assert!(
                WINDOWS_BROWSER_ARGS.contains(required),
                "missing expected WebView2 arg `{required}`"
            );
        }
    }

    #[test]
    fn hide_then_quick_show_cancels_delayed_suspend() {
        let state = MemoryState::new();
        let hide_gen = state.begin_hide();
        assert!(state.is_hidden_generation(hide_gen));

        let transition = state.begin_restore().expect("hide should need restore");
        assert!(transition.was_hidden);
        assert!(state.is_visible_generation(transition.generation));
        assert!(!state.is_hidden_generation(hide_gen));
    }

    #[test]
    fn restore_distinguishes_hidden_wakeup_from_minimized_low_memory() {
        let state = MemoryState::new();
        assert!(state.begin_minimize());
        let from_minimized = state
            .begin_restore()
            .expect("minimized low-memory state should need restore");
        assert!(
            !from_minimized.was_hidden,
            "minimized restore must not report hidden-to-visible transition"
        );
        state.mark_restored();

        let _ = state.begin_hide();
        let from_hidden = state
            .begin_restore()
            .expect("hidden state should need restore");
        assert!(
            from_hidden.was_hidden,
            "hidden restore must flag tao visibility resync"
        );
        assert!(
            state.begin_restore().is_none(),
            "subsequent restore while already visible and normal-memory must be a no-op"
        );
    }

    #[test]
    fn inflight_suspend_completion_resumes_when_window_is_visible() {
        let state = MemoryState::new();
        let _ = state.begin_hide();
        state.mark_low_memory();

        // User wakes the window before TrySuspendCompletedHandler fires.
        let _ = state.begin_restore().expect("hidden window needs restore");
        assert!(state.on_suspend_completed(true));
        let force_gen = state.force_visible_generation();
        assert!(state.is_visible_generation(force_gen));
        assert!(!state.suspended.load(std::sync::atomic::Ordering::SeqCst));

        // Failed suspend keeps suspended=false.
        let _ = state.begin_hide();
        assert!(!state.on_suspend_completed(false));
        assert!(!state.suspended.load(std::sync::atomic::Ordering::SeqCst));

        // Normal completion while still hidden marks suspended=true.
        assert!(!state.on_suspend_completed(true));
        assert!(state.suspended.load(std::sync::atomic::Ordering::SeqCst));
        assert!(state.needs_restore());
    }

    #[test]
    fn minimize_and_unminimize_toggle_low_memory_idempotently() {
        let state = MemoryState::new();
        assert!(state.begin_minimize());
        assert!(!state.begin_minimize());
        assert!(state.should_clear_minimize_low());

        state.mark_restored();
        assert!(!state.should_clear_minimize_low());
        assert!(!state.needs_restore());
    }
}
