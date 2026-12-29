//! Single-instance desktop guard.

#[cfg(windows)]
mod imp {
    use std::path::PathBuf;
    use std::sync::{Arc, Mutex};
    use std::thread::{self, JoinHandle};

    use windows_sys::Win32::Foundation::{
        CloseHandle, ERROR_ALREADY_EXISTS, GetLastError, HANDLE, HWND, LPARAM, WAIT_OBJECT_0,
    };
    use windows_sys::Win32::System::Threading::{
        CreateEventW, CreateMutexW, EVENT_MODIFY_STATE, INFINITE, OpenEventW, OpenProcess,
        PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW, SetEvent,
        WaitForMultipleObjects,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        ASFW_ANY, AllowSetForegroundWindow, EnumWindows, GetWindowTextW, GetWindowThreadProcessId,
        IsIconic, SW_RESTORE, SW_SHOW, SetForegroundWindow, ShowWindow,
    };

    const MUTEX_NAME: &str = "Local\\TokenPulseSingleInstance";
    const ACTIVATE_EVENT_NAME: &str = "Local\\TokenPulseActivate";

    struct KernelHandle(HANDLE);

    #[expect(
        unsafe_code,
        reason = "Win32 kernel synchronization handles are safe to send across threads"
    )]
    // SAFETY: Win32 mutex and event handles are kernel objects whose wait/signal/close
    // operations are thread-safe when lifetime is managed by RAII (`Drop` / `Arc`).
    unsafe impl Send for KernelHandle {}

    #[expect(
        unsafe_code,
        reason = "Win32 kernel synchronization handles are safe to share across threads"
    )]
    // SAFETY: See above; `KernelHandle` exposes only thread-safe Win32 event/handle operations.
    unsafe impl Sync for KernelHandle {}

    impl KernelHandle {
        fn new(handle: HANDLE) -> Option<Self> {
            if handle.is_null() {
                None
            } else {
                Some(Self(handle))
            }
        }

        fn raw(&self) -> HANDLE {
            self.0
        }

        #[expect(unsafe_code, reason = "signal Win32 event kernel object")]
        fn signal(&self) {
            // SAFETY: `self.0` is a valid Win32 event handle owned by this wrapper.
            unsafe {
                SetEvent(self.0);
            }
        }
    }

    impl Drop for KernelHandle {
        #[expect(unsafe_code, reason = "release Win32 kernel handle on drop")]
        fn drop(&mut self) {
            // SAFETY: `self.0` is a live handle exclusively owned by this `KernelHandle`.
            unsafe {
                CloseHandle(self.0);
            }
        }
    }

    pub(crate) struct ActivationWatcher {
        activate_event: Option<KernelHandle>,
        stop_event: Option<Arc<KernelHandle>>,
        worker: Arc<Mutex<Option<JoinHandle<()>>>>,
    }

    impl ActivationWatcher {
        pub(crate) fn start(self, on_activate: impl Fn() + Send + 'static) {
            let (Some(activate_event), Some(stop_event)) = (self.activate_event, self.stop_event)
            else {
                return;
            };
            let worker = Arc::clone(&self.worker);
            if let Ok(handle) = thread::Builder::new()
                .name("tokenpulse-activate".into())
                .spawn(move || {
                    wait_for_activation(&stop_event, &activate_event, &on_activate);
                })
                && let Ok(mut guard) = worker.lock()
            {
                *guard = Some(handle);
            }
        }
    }

    #[expect(
        unsafe_code,
        reason = "wait on Win32 stop and activation events in dedicated listener thread"
    )]
    fn wait_for_activation(
        stop_event: &KernelHandle,
        activate_event: &KernelHandle,
        on_activate: &dyn Fn(),
    ) {
        let handles = [stop_event.raw(), activate_event.raw()];
        loop {
            // SAFETY: both handles remain alive for the entire duration of `WaitForMultipleObjects`.
            let wait = unsafe { WaitForMultipleObjects(2, handles.as_ptr(), 0, INFINITE) };
            if wait == WAIT_OBJECT_0 + 1 {
                on_activate();
            } else {
                break;
            }
        }
    }

    pub(crate) struct InstanceGuard {
        _mutex: Option<KernelHandle>,
        activate_event: Mutex<Option<KernelHandle>>,
        stop_event: Option<Arc<KernelHandle>>,
        worker: Arc<Mutex<Option<JoinHandle<()>>>>,
    }

    impl InstanceGuard {
        pub(crate) fn take_activation_watcher(&self) -> ActivationWatcher {
            let activate_event = self
                .activate_event
                .lock()
                .ok()
                .and_then(|mut guard| guard.take());
            ActivationWatcher {
                activate_event,
                stop_event: self.stop_event.clone(),
                worker: Arc::clone(&self.worker),
            }
        }
    }

    impl Drop for InstanceGuard {
        fn drop(&mut self) {
            if let Some(stop_event) = &self.stop_event {
                stop_event.signal();
            }
            if let Ok(mut guard) = self.worker.lock()
                && let Some(handle) = guard.take()
            {
                let _ = handle.join();
            }
        }
    }

    fn wide_null(text: &str) -> Vec<u16> {
        text.encode_utf16().chain(std::iter::once(0)).collect()
    }

    struct EnumState<'a> {
        prefix: &'a str,
        current_exe: Option<PathBuf>,
        found: HWND,
        found_pid: u32,
    }

    #[expect(unsafe_code, reason = "query window process ID via Win32 API")]
    fn window_pid(hwnd: HWND) -> Option<u32> {
        let mut pid = 0_u32;
        // SAFETY: `hwnd` is a valid window handle from `EnumWindows` and `pid` is writable.
        let thread = unsafe { GetWindowThreadProcessId(hwnd, &raw mut pid) };
        if thread == 0 || pid == 0 {
            None
        } else {
            Some(pid)
        }
    }

    #[expect(
        unsafe_code,
        reason = "verify matched window belongs to the same executable"
    )]
    fn pid_matches_current_exe(pid: u32, current_exe: &std::path::Path) -> bool {
        // SAFETY: requesting only limited query access for image path inspection.
        let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if process.is_null() {
            return false;
        }
        let mut buf = [0_u16; 1024];
        let mut len = u32::try_from(buf.len()).unwrap_or(1024);
        // SAFETY: `process` is a live handle and `buf`/`len` are valid writable buffers.
        let ok = unsafe { QueryFullProcessImageNameW(process, 0, buf.as_mut_ptr(), &raw mut len) };
        // SAFETY: close the process handle returned by `OpenProcess`.
        unsafe {
            CloseHandle(process);
        }
        if ok == 0 || len == 0 {
            return false;
        }
        let Some(slice) = buf.get(..len as usize) else {
            return false;
        };
        let path = PathBuf::from(String::from_utf16_lossy(slice));
        path.file_name()
            .and_then(|n| n.to_str())
            .zip(current_exe.file_name().and_then(|n| n.to_str()))
            .is_some_and(|(a, b)| a.eq_ignore_ascii_case(b))
    }

    #[expect(
        unsafe_code,
        reason = "Win32 EnumWindows callback matching dynamic TokenPulse window title"
    )]
    unsafe extern "system" fn match_window_title(hwnd: HWND, lparam: LPARAM) -> i32 {
        // SAFETY: `lparam` points to the live `EnumState` passed to `EnumWindows`.
        let state = unsafe { &mut *(lparam as *mut EnumState<'_>) };
        let mut buf = [0_u16; 256];
        // SAFETY: `buf` is a valid writable UTF-16 buffer of length 256.
        let len = unsafe { GetWindowTextW(hwnd, buf.as_mut_ptr(), 256) };
        if let Ok(len) = usize::try_from(len)
            && len > 0
            && let Some(slice) = buf.get(..len)
        {
            let title = String::from_utf16_lossy(slice);
            let title_matches = title == state.prefix
                || title
                    .strip_prefix(state.prefix)
                    .is_some_and(|rest| rest.starts_with(" — ") || rest.starts_with(" - "));
            if title_matches {
                let pid = window_pid(hwnd);
                let exe_matches = match (&state.current_exe, pid) {
                    (Some(exe), Some(pid)) => pid_matches_current_exe(pid, exe),
                    (Some(_), None) => false,
                    (None, _) => true,
                };
                if exe_matches {
                    state.found = hwnd;
                    state.found_pid = pid.unwrap_or(0);
                    return 0; // Stop enumeration
                }
            }
        }
        1
    }

    #[expect(unsafe_code, reason = "signal primary instance activation event")]
    fn signal_activation_event(event_name: &str) -> bool {
        let wide = wide_null(event_name);
        // SAFETY: `wide` is a valid NUL-terminated UTF-16 string.
        let handle = unsafe { OpenEventW(EVENT_MODIFY_STATE, 0, wide.as_ptr()) };
        let Some(event) = KernelHandle::new(handle) else {
            return false;
        };
        event.signal();
        true
    }

    #[expect(
        unsafe_code,
        reason = "create Win32 named auto-reset activation event and unnamed stop event"
    )]
    fn create_activation_events(
        event_name: &str,
    ) -> (Option<KernelHandle>, Option<Arc<KernelHandle>>) {
        let wide = wide_null(event_name);
        // SAFETY: `wide` is a valid NUL-terminated UTF-16 string; auto-reset, initially nonsignaled.
        let activate =
            KernelHandle::new(unsafe { CreateEventW(std::ptr::null(), 0, 0, wide.as_ptr()) });
        // SAFETY: unnamed manual-reset stop event, initially nonsignaled.
        let stop =
            KernelHandle::new(unsafe { CreateEventW(std::ptr::null(), 1, 0, std::ptr::null()) })
                .map(Arc::new);
        (activate, stop)
    }

    #[expect(
        unsafe_code,
        reason = "Windows named mutex and existing window activation"
    )]
    pub(crate) fn acquire_named(
        window_title: &str,
        mutex_name: &str,
        activate_event_name: &str,
    ) -> Option<InstanceGuard> {
        let name = wide_null(mutex_name);
        // SAFETY: `name` is a valid NUL-terminated UTF-16 string.
        let handle = unsafe { CreateMutexW(std::ptr::null(), 0, name.as_ptr()) };
        let Some(mutex) = KernelHandle::new(handle) else {
            // Do not block launch if mutex creation unexpectedly fails.
            return Some(InstanceGuard {
                _mutex: None,
                activate_event: Mutex::new(None),
                stop_event: None,
                worker: Arc::new(Mutex::new(None)),
            });
        };
        // SAFETY: `GetLastError` reads thread-local error state immediately after `CreateMutexW`.
        if unsafe { GetLastError() } == ERROR_ALREADY_EXISTS {
            let mut state = EnumState {
                prefix: window_title,
                current_exe: std::env::current_exe().ok(),
                found: std::ptr::null_mut(),
                found_pid: 0,
            };
            // SAFETY: `state` outlives the synchronous `EnumWindows` call.
            unsafe {
                EnumWindows(Some(match_window_title), (&raw mut state) as LPARAM);
            }
            let foreground_pid = if state.found_pid != 0 {
                state.found_pid
            } else {
                ASFW_ANY
            };
            // SAFETY: grants foreground activation permission to the primary instance before waking it.
            unsafe {
                AllowSetForegroundWindow(foreground_pid);
            }
            if !signal_activation_event(activate_event_name) && !state.found.is_null() {
                // Legacy fallback when the running primary instance predates the named activation
                // event. Avoid unconditional `SW_RESTORE` so maximized windows stay maximized.
                // SAFETY: `state.found` is a valid top-level window handle returned by `EnumWindows`.
                unsafe {
                    ShowWindow(state.found, SW_SHOW);
                    if IsIconic(state.found) != 0 {
                        ShowWindow(state.found, SW_RESTORE);
                    }
                    SetForegroundWindow(state.found);
                }
            }
            drop(mutex);
            return None;
        }
        let (activate_event, stop_event) = create_activation_events(activate_event_name);
        Some(InstanceGuard {
            _mutex: Some(mutex),
            activate_event: Mutex::new(activate_event),
            stop_event,
            worker: Arc::new(Mutex::new(None)),
        })
    }

    pub(crate) fn acquire(window_title: &str) -> Option<InstanceGuard> {
        acquire_named(window_title, MUTEX_NAME, ACTIVATE_EVENT_NAME)
    }

    #[cfg(test)]
    mod tests {
        use std::sync::mpsc;
        use std::time::{Duration, SystemTime, UNIX_EPOCH};

        use super::acquire_named;

        #[test]
        fn secondary_instance_signals_primary_activation_listener() {
            let suffix = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_or(0, |d| d.as_nanos());
            let pid = std::process::id();
            let mutex_name = format!("Local\\TokenPulseTestMutex_{pid}_{suffix}");
            let event_name = format!("Local\\TokenPulseTestActivate_{pid}_{suffix}");

            let primary = acquire_named("TokenPulseTestNoWindow", &mutex_name, &event_name)
                .expect("primary instance should acquire test mutex");
            let watcher = primary.take_activation_watcher();
            let (tx, rx) = mpsc::channel();
            watcher.start(move || {
                let _ = tx.send(());
            });

            let secondary = acquire_named("TokenPulseTestNoWindow", &mutex_name, &event_name);
            assert!(secondary.is_none(), "secondary instance must exit early");
            assert!(
                rx.recv_timeout(Duration::from_secs(2)).is_ok(),
                "primary activation callback should fire when secondary instance launches"
            );

            drop(primary);
        }
    }
}

#[cfg(not(windows))]
mod imp {
    pub(crate) struct ActivationWatcher;

    impl ActivationWatcher {
        #[expect(
            clippy::unused_self,
            reason = "Matches Windows ActivationWatcher method signature"
        )]
        pub(crate) fn start(self, _on_activate: impl Fn() + Send + 'static) {}
    }

    pub(crate) struct InstanceGuard {
        _lock: dm_server::ops::ProcessLock,
    }

    impl InstanceGuard {
        #[expect(
            clippy::unused_self,
            reason = "Matches Windows InstanceGuard method signature"
        )]
        pub(crate) fn take_activation_watcher(&self) -> ActivationWatcher {
            ActivationWatcher
        }
    }

    pub(crate) fn acquire(_window_title: &str) -> Option<InstanceGuard> {
        let lock = dm_server::ops::try_acquire_single_instance_lock("tokenpulse-desktop.lock")?;
        Some(InstanceGuard { _lock: lock })
    }
}

pub(crate) use imp::acquire;
