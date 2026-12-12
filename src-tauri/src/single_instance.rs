//! Single-instance desktop guard.

#[cfg(windows)]
mod imp {
    use windows_sys::Win32::Foundation::{CloseHandle, ERROR_ALREADY_EXISTS, GetLastError, HANDLE};
    use windows_sys::Win32::System::Threading::CreateMutexW;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        FindWindowW, SW_RESTORE, SW_SHOW, SetForegroundWindow, ShowWindow,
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
            let title = wide_null(window_title);
            // SAFETY: `FindWindowW` accepts a null class name and valid NUL-terminated window title.
            let existing = unsafe { FindWindowW(std::ptr::null(), title.as_ptr()) };
            if !existing.is_null() {
                // SAFETY: `existing` is a valid top-level window handle returned by `FindWindowW`.
                unsafe {
                    ShowWindow(existing, SW_SHOW);
                    ShowWindow(existing, SW_RESTORE);
                    SetForegroundWindow(existing);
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
