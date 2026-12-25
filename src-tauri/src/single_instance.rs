//! Single-instance desktop guard.

#[cfg(windows)]
mod imp {
    use std::path::PathBuf;

    use windows_sys::Win32::Foundation::{
        CloseHandle, ERROR_ALREADY_EXISTS, GetLastError, HANDLE, HWND, LPARAM,
    };
    use windows_sys::Win32::System::Threading::{
        CreateMutexW, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetWindowTextW, GetWindowThreadProcessId, SW_RESTORE, SW_SHOW,
        SetForegroundWindow, ShowWindow,
    };

    pub(crate) struct InstanceGuard {
        handle: HANDLE,
    }

    impl Drop for InstanceGuard {
        #[expect(unsafe_code, reason = "release Windows named mutex handle on exit")]
        fn drop(&mut self) {
            if !self.handle.is_null() {
                // SAFETY: `self.handle` was created by `CreateMutexW` and is owned exclusively by this guard.
                unsafe {
                    CloseHandle(self.handle);
                }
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
    }

    #[expect(
        unsafe_code,
        reason = "verify matched window belongs to the same executable"
    )]
    fn window_matches_current_exe(hwnd: HWND, current_exe: &std::path::Path) -> bool {
        let mut pid = 0_u32;
        // SAFETY: `hwnd` is a valid window handle from `EnumWindows` and `pid` is writable.
        let thread = unsafe { GetWindowThreadProcessId(hwnd, &raw mut pid) };
        if thread == 0 || pid == 0 {
            return false;
        }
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
            if title_matches
                && state
                    .current_exe
                    .as_deref()
                    .is_none_or(|exe| window_matches_current_exe(hwnd, exe))
            {
                state.found = hwnd;
                return 0; // Stop enumeration
            }
        }
        1
    }

    #[expect(
        unsafe_code,
        reason = "Windows named mutex and existing window activation"
    )]
    pub(crate) fn acquire(window_title: &str) -> Option<InstanceGuard> {
        let name = wide_null("Local\\TokenPulseSingleInstance");
        // SAFETY: `name` is a valid NUL-terminated UTF-16 string.
        let handle = unsafe { CreateMutexW(std::ptr::null(), 0, name.as_ptr()) };
        if handle.is_null() {
            // Do not block launch if mutex creation unexpectedly fails.
            return Some(InstanceGuard {
                handle: std::ptr::null_mut(),
            });
        }
        // SAFETY: `GetLastError` reads thread-local error state immediately after `CreateMutexW`.
        if unsafe { GetLastError() } == ERROR_ALREADY_EXISTS {
            let mut state = EnumState {
                prefix: window_title,
                current_exe: std::env::current_exe().ok(),
                found: std::ptr::null_mut(),
            };
            // SAFETY: `state` outlives the synchronous `EnumWindows` call.
            unsafe {
                EnumWindows(Some(match_window_title), (&raw mut state) as LPARAM);
            }
            if !state.found.is_null() {
                // SAFETY: `state.found` is a valid top-level window handle returned by `EnumWindows`.
                unsafe {
                    ShowWindow(state.found, SW_SHOW);
                    ShowWindow(state.found, SW_RESTORE);
                    SetForegroundWindow(state.found);
                }
            }
            // SAFETY: Close the duplicate handle before exiting.
            unsafe {
                CloseHandle(handle);
            }
            return None;
        }
        Some(InstanceGuard { handle })
    }
}

#[cfg(not(windows))]
mod imp {
    pub(crate) struct InstanceGuard {
        _lock: dm_server::ops::ProcessLock,
    }

    pub(crate) fn acquire(_window_title: &str) -> Option<InstanceGuard> {
        let lock = dm_server::ops::try_acquire_single_instance_lock("tokenpulse-desktop.lock")?;
        Some(InstanceGuard { _lock: lock })
    }
}

pub(crate) use imp::acquire;
