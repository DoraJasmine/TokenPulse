//! Event-driven filesystem watcher with trailing debounce and root self-healing.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::time::{Duration, Instant};

use dm_core::Tool;
use tokio::sync::mpsc as async_mpsc;
use tokio_util::sync::CancellationToken;

const DEBOUNCE_QUIET: Duration = Duration::from_millis(300);
const DEBOUNCE_MAX_WAIT: Duration = Duration::from_secs(1);
const ROOT_SYNC_INTERVAL: Duration = Duration::from_secs(5);

/// Coalesced filesystem notifications delivered to the usage worker.
#[derive(Debug, Default)]
pub(crate) struct WatchBatch {
    pub dirty_paths: BTreeMap<Tool, Vec<PathBuf>>,
    pub full_scan: BTreeSet<Tool>,
}

impl WatchBatch {
    pub fn is_empty(&self) -> bool {
        self.dirty_paths.is_empty() && self.full_scan.is_empty()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum RootWatchAction {
    Watch,
    Unwatch,
}

#[derive(Clone, Copy, Debug, Default)]
struct RootWatchState {
    present: Option<bool>,
    watched: bool,
}

impl RootWatchState {
    fn sync(
        &mut self,
        present: bool,
        invalidated: bool,
        mut update: impl FnMut(RootWatchAction) -> bool,
    ) -> bool {
        let mut changed = self.present.is_some_and(|previous| previous != present) || invalidated;
        if self.watched && (!present || invalidated) {
            update(RootWatchAction::Unwatch);
            self.watched = false;
        }
        if present && !self.watched && update(RootWatchAction::Watch) {
            self.watched = true;
            changed |= self.present.is_some();
        }
        self.present = Some(present);
        changed
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
#[derive(Debug)]
enum RawEvent {
    Changed { tool: Tool, path: PathBuf },
    Rescan { tool: Tool },
    RootReset { tool: Tool, root: PathBuf },
}

fn collect_until_quiet<T>(
    first: T,
    quiet_period: Duration,
    max_wait: Duration,
    mut receive: impl FnMut(Duration) -> Result<T, RecvTimeoutError>,
) -> Vec<T> {
    let mut events = vec![first];
    let started = Instant::now();
    loop {
        let remaining = max_wait.saturating_sub(started.elapsed());
        if remaining.is_zero() {
            break;
        }
        match receive(quiet_period.min(remaining)) {
            Ok(event) => events.push(event),
            Err(RecvTimeoutError::Timeout | RecvTimeoutError::Disconnected) => break,
        }
    }
    events
}

fn is_wsl_unc_path(path: &Path) -> bool {
    let text = path.to_string_lossy();
    let lower = text.to_ascii_lowercase();
    lower.starts_with(r"\\wsl$\") || lower.starts_with(r"\\wsl.localhost\")
}

pub(crate) struct WatcherHandle {
    pub receiver: async_mpsc::UnboundedReceiver<WatchBatch>,
    pub polled_tools: BTreeSet<Tool>,
    cancel: CancellationToken,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl WatcherHandle {
    pub fn stop(mut self) {
        self.cancel.cancel();
        drop(self.receiver);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

/// Start monitoring all configured tool roots and forward debounced batches to the worker.
pub(crate) fn spawn(
    roots_by_tool: Vec<(Tool, Vec<PathBuf>)>,
    shutdown: &CancellationToken,
) -> WatcherHandle {
    let (batch_tx, batch_rx) = async_mpsc::unbounded_channel();
    let mut polled_tools = BTreeSet::new();
    let mut entries = Vec::<(Tool, PathBuf, RootWatchState)>::new();
    let cancel = shutdown.child_token();

    for (tool, roots) in roots_by_tool {
        for root in roots {
            if !platform::supports_native_watch() || is_wsl_unc_path(&root) {
                polled_tools.insert(tool);
            } else {
                entries.push((tool, root, RootWatchState::default()));
            }
        }
    }

    let thread_cancel = cancel.clone();
    let thread = if entries.is_empty() {
        None
    } else {
        std::thread::Builder::new()
            .name("dm-fs-watcher".into())
            .spawn(move || run_watcher_loop(entries, &batch_tx, &thread_cancel))
            .ok()
    };

    WatcherHandle {
        receiver: batch_rx,
        polled_tools,
        cancel,
        thread,
    }
}

fn run_watcher_loop(
    mut entries: Vec<(Tool, PathBuf, RootWatchState)>,
    batch_tx: &async_mpsc::UnboundedSender<WatchBatch>,
    shutdown: &CancellationToken,
) {
    let (raw_tx, raw_rx) = mpsc::channel::<RawEvent>();
    #[allow(clippy::zero_sized_map_values)]
    let mut active = BTreeMap::<(Tool, PathBuf), platform::DirWatch>::new();
    let mut invalidated = BTreeSet::<(Tool, PathBuf)>::new();
    let mut pending_paths = BTreeMap::<Tool, BTreeSet<PathBuf>>::new();
    let mut pending_full = BTreeSet::<Tool>::new();

    while !shutdown.is_cancelled() {
        for (tool, root, state) in &mut entries {
            let key = (*tool, root.clone());
            let reset = invalidated.remove(&key);
            let changed = state.sync(root.is_dir(), reset, |action| match action {
                RootWatchAction::Watch => match platform::DirWatch::start(*tool, root, &raw_tx) {
                    Ok(watch) => {
                        active.insert(key.clone(), watch);
                        true
                    }
                    Err(_) => false,
                },
                RootWatchAction::Unwatch => {
                    active.remove(&key);
                    true
                }
            });
            if changed {
                pending_full.insert(*tool);
            }
        }

        if !pending_paths.is_empty() || !pending_full.is_empty() {
            let mut batch = WatchBatch::default();
            for tool in std::mem::take(&mut pending_full) {
                pending_paths.remove(&tool);
                batch.full_scan.insert(tool);
            }
            for (tool, paths) in std::mem::take(&mut pending_paths) {
                batch.dirty_paths.insert(tool, paths.into_iter().collect());
            }
            if !batch.is_empty() && batch_tx.send(batch).is_err() {
                break;
            }
        }

        let wait_started = Instant::now();
        let first = loop {
            if shutdown.is_cancelled() {
                drop(active);
                return;
            }
            let remaining = ROOT_SYNC_INTERVAL.saturating_sub(wait_started.elapsed());
            if remaining.is_zero() {
                break None;
            }
            match raw_rx.recv_timeout(remaining.min(Duration::from_millis(200))) {
                Ok(event) => break Some(event),
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => {
                    drop(active);
                    return;
                }
            }
        };

        let Some(first) = first else {
            continue;
        };

        let events = collect_until_quiet(first, DEBOUNCE_QUIET, DEBOUNCE_MAX_WAIT, |timeout| {
            if shutdown.is_cancelled() {
                return Err(RecvTimeoutError::Disconnected);
            }
            raw_rx.recv_timeout(timeout.min(Duration::from_millis(100)))
        });

        for event in events {
            match event {
                RawEvent::Changed { tool, path } => {
                    pending_paths.entry(tool).or_default().insert(path);
                }
                RawEvent::Rescan { tool } => {
                    pending_full.insert(tool);
                }
                RawEvent::RootReset { tool, root } => {
                    invalidated.insert((tool, root));
                    pending_full.insert(tool);
                }
            }
        }
    }

    drop(active);
}

#[cfg(windows)]
#[expect(
    unsafe_code,
    reason = "Windows ReadDirectoryChangesW requires FFI for event-driven directory monitoring"
)]
mod platform {
    use std::ffi::OsString;
    use std::io;
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use std::path::Path;
    use std::ptr;
    use std::sync::mpsc::Sender;
    use std::thread::JoinHandle;

    use dm_core::Tool;
    use windows_sys::Win32::Foundation::{
        CloseHandle, ERROR_IO_PENDING, ERROR_NOTIFY_ENUM_DIR, ERROR_OPERATION_ABORTED,
        GetLastError, HANDLE, INVALID_HANDLE_VALUE, WAIT_OBJECT_0,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        CreateFileW, FILE_ACTION_RENAMED_NEW_NAME, FILE_ACTION_RENAMED_OLD_NAME,
        FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OVERLAPPED, FILE_LIST_DIRECTORY,
        FILE_NOTIFY_CHANGE_CREATION, FILE_NOTIFY_CHANGE_DIR_NAME, FILE_NOTIFY_CHANGE_FILE_NAME,
        FILE_NOTIFY_CHANGE_LAST_WRITE, FILE_NOTIFY_CHANGE_SIZE, FILE_NOTIFY_INFORMATION,
        FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING, ReadDirectoryChangesW,
    };
    use windows_sys::Win32::System::IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED};
    use windows_sys::Win32::System::Threading::{
        CreateEventW, INFINITE, ResetEvent, SetEvent, WaitForMultipleObjects,
    };

    use super::RawEvent;

    pub(super) const fn supports_native_watch() -> bool {
        true
    }

    struct OwnedHandle(HANDLE);

    // SAFETY: Win32 directory and event handles are safe to transfer across threads.
    unsafe impl Send for OwnedHandle {}

    impl Drop for OwnedHandle {
        fn drop(&mut self) {
            if !self.0.is_null() && self.0 != INVALID_HANDLE_VALUE {
                // SAFETY: `self.0` is an owned valid Win32 handle.
                unsafe {
                    CloseHandle(self.0);
                }
            }
        }
    }

    pub(super) struct DirWatch {
        stop_event: OwnedHandle,
        thread: Option<JoinHandle<()>>,
    }

    impl DirWatch {
        pub(super) fn start(tool: Tool, root: &Path, tx: &Sender<RawEvent>) -> io::Result<Self> {
            let wide: Vec<u16> = root
                .as_os_str()
                .encode_wide()
                .chain(std::iter::once(0))
                .collect();
            // SAFETY: `wide` is NUL-terminated UTF-16; returned handle is validated below.
            let dir = unsafe {
                CreateFileW(
                    wide.as_ptr(),
                    FILE_LIST_DIRECTORY,
                    FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                    ptr::null(),
                    OPEN_EXISTING,
                    FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OVERLAPPED,
                    ptr::null_mut(),
                )
            };
            if dir == INVALID_HANDLE_VALUE || dir.is_null() {
                return Err(io::Error::last_os_error());
            }
            let dir = OwnedHandle(dir);

            // SAFETY: Creating an unnamed manual-reset event requires no external invariants.
            let stop_raw = unsafe { CreateEventW(ptr::null(), 1, 0, ptr::null()) };
            if stop_raw.is_null() {
                return Err(io::Error::last_os_error());
            }
            // SAFETY: Creating an unnamed manual-reset event for overlapped IO completion.
            let io_raw = unsafe { CreateEventW(ptr::null(), 1, 0, ptr::null()) };
            if io_raw.is_null() {
                let err = io::Error::last_os_error();
                // SAFETY: `stop_raw` was just created and is owned locally.
                unsafe {
                    CloseHandle(stop_raw);
                }
                return Err(err);
            }

            let stop_for_owner = OwnedHandle(stop_raw);
            let stop_for_thread = stop_raw as usize;
            let io_event = OwnedHandle(io_raw);
            let root_path = root.to_path_buf();
            let sender = tx.clone();

            let thread = std::thread::Builder::new()
                .name(format!("dm-watch-{}", tool.id()))
                .spawn(move || {
                    watch_directory_thread(
                        tool,
                        &root_path,
                        &dir,
                        stop_for_thread as HANDLE,
                        &io_event,
                        &sender,
                    );
                })?;

            Ok(Self {
                stop_event: stop_for_owner,
                thread: Some(thread),
            })
        }
    }

    impl Drop for DirWatch {
        fn drop(&mut self) {
            // SAFETY: `stop_event.0` remains alive until after `thread.join()` completes.
            unsafe {
                SetEvent(self.stop_event.0);
            }
            if let Some(thread) = self.thread.take() {
                let _ = thread.join();
            }
        }
    }

    #[expect(
        clippy::cast_possible_truncation,
        reason = "64 KiB fixed watch buffer fits comfortably in u32"
    )]
    fn watch_directory_thread(
        tool: Tool,
        root: &Path,
        dir: &OwnedHandle,
        stop_event: HANDLE,
        io_event: &OwnedHandle,
        tx: &Sender<RawEvent>,
    ) {
        const NOTIFY_FILTER: u32 = FILE_NOTIFY_CHANGE_FILE_NAME
            | FILE_NOTIFY_CHANGE_DIR_NAME
            | FILE_NOTIFY_CHANGE_LAST_WRITE
            | FILE_NOTIFY_CHANGE_SIZE
            | FILE_NOTIFY_CHANGE_CREATION;

        let mut buffer = vec![0_u32; 16_384]; // 64 KiB, 4-byte aligned
        let buffer_bytes = (buffer.len() * std::mem::size_of::<u32>()) as u32;

        loop {
            // SAFETY: `io_event.0` is a valid manual-reset event handle.
            unsafe {
                ResetEvent(io_event.0);
            }
            // SAFETY: Win32 requires a zero-initialized OVERLAPPED before assigning hEvent.
            let mut overlapped: OVERLAPPED = unsafe { std::mem::zeroed() };
            overlapped.hEvent = io_event.0;

            // SAFETY: `dir.0` is an overlapped directory handle; `buffer` and `overlapped`
            // remain pinned on this thread's stack until IO completes or is cancelled below.
            let issued = unsafe {
                ReadDirectoryChangesW(
                    dir.0,
                    buffer.as_mut_ptr().cast(),
                    buffer_bytes,
                    1,
                    NOTIFY_FILTER,
                    ptr::null_mut(),
                    &raw mut overlapped,
                    None,
                )
            };
            if issued == 0 {
                // SAFETY: `GetLastError` reads the calling thread's error code.
                let err = unsafe { GetLastError() };
                if err != ERROR_IO_PENDING {
                    let _ = tx.send(RawEvent::RootReset {
                        tool,
                        root: root.to_path_buf(),
                    });
                    break;
                }
            }

            let handles = [stop_event, io_event.0];
            // SAFETY: Both handles stay valid while this thread runs.
            let wait = unsafe { WaitForMultipleObjects(2, handles.as_ptr(), 0, INFINITE) };
            if wait != WAIT_OBJECT_0 + 1 {
                // SAFETY: The request, directory and buffer stay live through the blocking drain.
                unsafe {
                    CancelIoEx(dir.0, &raw const overlapped);
                    let mut transferred = 0_u32;
                    GetOverlappedResult(dir.0, &raw const overlapped, &raw mut transferred, 1);
                }
                if wait != WAIT_OBJECT_0 {
                    let _ = tx.send(RawEvent::RootReset {
                        tool,
                        root: root.to_path_buf(),
                    });
                }
                break;
            }

            let mut transferred = 0_u32;
            // SAFETY: The request and buffer stay live until this blocking completion returns.
            let ok = unsafe {
                GetOverlappedResult(dir.0, &raw const overlapped, &raw mut transferred, 1)
            };
            if ok == 0 {
                // SAFETY: `GetLastError` reads the calling thread's error code.
                let err = unsafe { GetLastError() };
                if err == ERROR_OPERATION_ABORTED {
                    break;
                }
                let event = if err == ERROR_NOTIFY_ENUM_DIR {
                    RawEvent::Rescan { tool }
                } else {
                    RawEvent::RootReset {
                        tool,
                        root: root.to_path_buf(),
                    }
                };
                let _ = tx.send(event);
                if err != ERROR_NOTIFY_ENUM_DIR {
                    break;
                }
                continue;
            }

            if transferred == 0 {
                let _ = tx.send(RawEvent::Rescan { tool });
                continue;
            }

            // SAFETY: Win32 completed the read into this allocation with byte count bounded by buffer_bytes.
            let bytes = unsafe {
                std::slice::from_raw_parts(buffer.as_ptr().cast::<u8>(), transferred as usize)
            };
            parse_notify_buffer(tool, root, bytes, tx);
        }
    }

    fn parse_notify_buffer(tool: Tool, root: &Path, bytes: &[u8], tx: &Sender<RawEvent>) {
        let header_size = std::mem::size_of::<FILE_NOTIFY_INFORMATION>();
        let mut offset = 0usize;
        loop {
            if offset + header_size > bytes.len() {
                break;
            }
            // SAFETY: `bytes` comes from a 4-byte aligned `Vec<u32>`, and `NextEntryOffset`
            // from Win32 is 4-byte aligned; bounds are checked above.
            let info = unsafe {
                ptr::read_unaligned(bytes.as_ptr().add(offset).cast::<FILE_NOTIFY_INFORMATION>())
            };
            let name_offset = offset + std::mem::offset_of!(FILE_NOTIFY_INFORMATION, FileName);
            let name_bytes = info.FileNameLength as usize;
            if name_offset + name_bytes <= bytes.len() && name_bytes % 2 == 0 {
                let code_units: Vec<u16> = bytes[name_offset..name_offset + name_bytes]
                    .chunks_exact(2)
                    .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
                    .collect();
                let relative = OsString::from_wide(&code_units);
                let full_path = root.join(relative);
                let _ = tx.send(RawEvent::Changed {
                    tool,
                    path: full_path,
                });
                if matches!(
                    info.Action,
                    FILE_ACTION_RENAMED_OLD_NAME | FILE_ACTION_RENAMED_NEW_NAME
                ) && root.join(OsString::from_wide(&code_units)).is_dir()
                {
                    let _ = tx.send(RawEvent::Rescan { tool });
                }
            }
            if info.NextEntryOffset == 0 {
                break;
            }
            let next = offset.saturating_add(info.NextEntryOffset as usize);
            if next <= offset || next >= bytes.len() {
                break;
            }
            offset = next;
        }
    }
}

#[cfg(not(windows))]
mod platform {
    use std::io;
    use std::path::Path;
    use std::sync::mpsc::Sender;

    use dm_core::Tool;

    use super::RawEvent;

    pub(super) const fn supports_native_watch() -> bool {
        false
    }

    pub(super) struct DirWatch;

    impl DirWatch {
        pub(super) fn start(_tool: Tool, _root: &Path, _tx: &Sender<RawEvent>) -> io::Result<Self> {
            Err(io::Error::new(
                io::ErrorKind::Unsupported,
                "native directory watcher not configured on this target",
            ))
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::mpsc;
    use std::time::Duration;

    #[cfg(windows)]
    use dm_core::Tool;
    #[cfg(windows)]
    use tokio_util::sync::CancellationToken;

    #[cfg(windows)]
    use super::spawn;
    use super::{RootWatchAction, RootWatchState, collect_until_quiet, is_wsl_unc_path};

    #[test]
    fn root_watch_state_handles_late_creation_and_recreation() {
        let mut state = RootWatchState::default();
        let mut actions = Vec::new();

        // Missing at startup: no spurious full-scan trigger.
        assert!(!state.sync(false, false, |action| {
            actions.push(action);
            true
        }));
        assert_eq!(actions, []);

        // Created later: watch and trigger full scan.
        assert!(state.sync(true, false, |action| {
            actions.push(action);
            true
        }));
        assert_eq!(actions, [RootWatchAction::Watch]);

        // Stable while present.
        assert!(!state.sync(true, false, |action| {
            actions.push(action);
            true
        }));
        assert_eq!(actions.len(), 1);

        // Recreated / invalidated: unwatch old handle, re-watch, trigger full scan.
        assert!(state.sync(true, true, |action| {
            actions.push(action);
            true
        }));
        assert_eq!(
            actions,
            [
                RootWatchAction::Watch,
                RootWatchAction::Unwatch,
                RootWatchAction::Watch
            ]
        );
    }

    #[test]
    fn collect_until_quiet_coalesces_burst_events() {
        let (tx, rx) = mpsc::channel();
        tx.send("b").expect("send b");
        tx.send("c").expect("send c");
        let events = collect_until_quiet(
            "a",
            Duration::from_millis(20),
            Duration::from_millis(100),
            |timeout| rx.recv_timeout(timeout),
        );
        assert_eq!(events, ["a", "b", "c"]);
    }

    #[test]
    fn detects_wsl_unc_paths() {
        assert!(is_wsl_unc_path(std::path::Path::new(
            r"\\wsl$\Ubuntu\home\user\.grok"
        )));
        assert!(is_wsl_unc_path(std::path::Path::new(
            r"\\wsl.localhost\Ubuntu\home\user\.gemini"
        )));
        assert!(!is_wsl_unc_path(std::path::Path::new(
            r"C:\Users\demo\.codex"
        )));
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn windows_watcher_detects_live_file_write_and_stops_cleanly() {
        let dir = tempfile::tempdir().expect("tempdir");
        let sessions = dir.path().join("sessions");
        std::fs::create_dir_all(&sessions).expect("create sessions dir");

        let shutdown = CancellationToken::new();
        let mut handle = spawn(vec![(Tool::Codex, vec![sessions.clone()])], &shutdown);
        assert!(handle.polled_tools.is_empty());

        tokio::time::sleep(Duration::from_millis(100)).await;
        let rollout = sessions.join("rollout-live.jsonl");
        std::fs::write(&rollout, "{}\n").expect("write rollout");

        let batch = tokio::time::timeout(Duration::from_secs(3), handle.receiver.recv())
            .await
            .expect("watcher delivered batch before timeout")
            .expect("watcher channel stayed open");
        let saw_rollout = batch
            .dirty_paths
            .get(&Tool::Codex)
            .is_some_and(|paths| paths.contains(&rollout))
            || batch.full_scan.contains(&Tool::Codex);
        assert!(saw_rollout);

        shutdown.cancel();
        handle.stop();
    }
}
