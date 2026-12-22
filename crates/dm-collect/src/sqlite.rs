use std::fs;
use std::io::ErrorKind;
use std::path::Path;
use std::time::Duration;

use anyhow::Result;
use rusqlite::{Connection, ErrorCode, OpenFlags};

use super::source::{shm, wal};

fn is_open_or_lock_error<T>(result: &Result<T>) -> bool {
    result.as_ref().is_err_and(|error| {
        error
            .downcast_ref::<rusqlite::Error>()
            .is_some_and(|error| {
                matches!(
                    error.sqlite_error_code(),
                    Some(
                        ErrorCode::DatabaseBusy
                            | ErrorCode::DatabaseLocked
                            | ErrorCode::CannotOpen
                            | ErrorCode::ReadOnly
                            | ErrorCode::SystemIoFailure
                            | ErrorCode::FileLockingProtocolFailed
                    )
                )
            })
    })
}

fn wal_absent_or_empty(path: &Path) -> bool {
    match fs::metadata(wal(path)) {
        Ok(meta) => meta.len() == 0,
        Err(error) if error.kind() == ErrorKind::NotFound => true,
        Err(_) => false,
    }
}

fn immutable_uri(path: &Path) -> Option<String> {
    let absolute = std::path::absolute(path).ok()?;
    let raw = absolute.to_str()?;
    let encoded_tail = |segment: &str| {
        let mut out = String::with_capacity(segment.len() + 16);
        for ch in segment.chars() {
            match ch {
                '\\' => out.push('/'),
                '%' => out.push_str("%25"),
                '?' => out.push_str("%3F"),
                '#' => out.push_str("%23"),
                _ => out.push(ch),
            }
        }
        out
    };
    let uri = if let Some(unc) = raw.strip_prefix(r"\\") {
        // SQLite URI requires an empty authority; Windows UNC `\\server\share\...`
        // is encoded as `file:////server/share/...?immutable=1`.
        format!("file:////{}?immutable=1", encoded_tail(unc))
    } else if raw.starts_with('/') {
        format!("file://{}?immutable=1", encoded_tail(raw))
    } else {
        // Windows drive path `C:\foo\bar.db` -> `file:///C:/foo/bar.db?immutable=1`
        format!("file:///{}?immutable=1", encoded_tail(raw))
    };
    Some(uri)
}

pub(super) fn read_db<T>(path: &Path, read: impl Fn(&mut Connection) -> Result<T>) -> Result<T> {
    let query = |path: &Path, flags| -> Result<T> {
        let mut db = Connection::open_with_flags(path, flags)?;
        db.busy_timeout(Duration::from_secs(5))?;
        read(&mut db)
    };
    // Closed/historical DBs without an active WAL can be read directly with
    // `immutable=1`, avoiding `-shm` creation failures and multi-hundred-MB
    // temp copies over WSL 9P shares. The collector re-checks DB+WAL stamps
    // after parsing, so concurrent writers are still detected.
    if wal_absent_or_empty(path) {
        if let Some(uri) = immutable_uri(path) {
            let immutable = query(
                Path::new(&uri),
                OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_URI,
            );
            // Fall through on any SQLite error (including DatabaseCorrupt / NotADatabase
            // caused by a concurrent writer checkpointing during an unlocked immutable read).
            if immutable
                .as_ref()
                .err()
                .is_none_or(|err| err.downcast_ref::<rusqlite::Error>().is_none())
            {
                return immutable;
            }
        }
    }
    let direct = query(path, OpenFlags::SQLITE_OPEN_READ_ONLY);
    if !is_open_or_lock_error(&direct) {
        return direct;
    }
    // Some live WSL databases cannot be opened directly. SQLite can rebuild
    // its shared-memory index beside a private copy, not beside the source.
    // The collector compares the source DB and WAL stamps after this read.
    let temp = tempfile::tempdir()?;
    let copy = temp.path().join("source.db");
    fs::copy(path, &copy)?;
    match fs::copy(wal(path), wal(&copy)) {
        Ok(_) => {}
        Err(error) if error.kind() == ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    // Copy `-shm` best-effort: on Windows, active writers may hold sharing locks on `-shm`,
    // and SQLite safely rebuilds `-shm` from `-wal` when opening the private copy READ_WRITE.
    if let Err(error) = fs::copy(shm(path), shm(&copy)) {
        let ignorable = matches!(
            error.kind(),
            ErrorKind::NotFound | ErrorKind::PermissionDenied | ErrorKind::WouldBlock
        ) || cfg!(windows) && matches!(error.raw_os_error(), Some(32 | 33));
        if !ignorable {
            return Err(error.into());
        }
    }
    query(&copy, OpenFlags::SQLITE_OPEN_READ_WRITE)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn private_copy_reads_uncheckpointed_wal_and_sets_timeout() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("source #1.db");
        let writer = Connection::open(&path)?;
        writer.busy_timeout(Duration::from_secs(5))?;
        writer.execute_batch(
            "PRAGMA journal_mode=WAL; CREATE TABLE t(x); INSERT INTO t VALUES (42);",
        )?;
        let value: i64 = read_db(&path, |db| {
            let timeout: i64 = db.query_row("PRAGMA busy_timeout", [], |row| row.get(0))?;
            assert_eq!(timeout, 5000);
            if db.is_readonly("main")? {
                return Err(rusqlite::Error::SqliteFailure(
                    rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_BUSY),
                    None,
                )
                .into());
            }
            Ok(db.query_row("SELECT x FROM t", [], |row| row.get(0))?)
        })?;
        assert_eq!(value, 42);
        Ok(())
    }
}
