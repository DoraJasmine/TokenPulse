//! Read-only access to the usage limits that Oh My Pi records for the accounts
//! signed in to it.
//!
//! `usage_history` is omp's internal table and has no documented schema. When
//! its shape is not the one this build recognises, reading returns no rows
//! rather than guessed values.

use std::path::Path;

use anyhow::Result;
use rusqlite::Connection;

/// One observation of one usage limit.
///
/// `account_id` identifies the vendor account. Callers only hash it; it is
/// never displayed or stored as is.
#[derive(Clone, Debug, PartialEq)]
pub struct OmpUsageRow {
    /// The name omp gives the vendor, such as `kimi-code` or `openai-codex`.
    pub provider: String,
    pub account_id: String,
    /// Identifies one limit within a provider, such as `openai-codex:primary`.
    pub limit_id: String,
    pub label: String,
    pub window_label: String,
    /// Share of the limit that is already used, between 0 and 1.
    pub used_fraction: f64,
    /// omp's own assessment, such as `ok`, `warning` or `exhausted`.
    pub status: String,
    /// Milliseconds since the Unix epoch.
    pub resets_at: Option<i64>,
    /// Milliseconds since the Unix epoch.
    pub recorded_at: i64,
}

/// Read every observation recorded at or after `since_ms` from the omp agent
/// directory, oldest first. A directory without an omp database yields no rows.
///
/// # Errors
///
/// Returns an error when the database cannot be opened or its `usage_history`
/// table does not have the columns this build reads.
pub fn read_usage_history(agent_dir: &Path, since_ms: i64) -> Result<Vec<OmpUsageRow>> {
    let db = agent_dir.join("agent.db");
    if !db.is_file() {
        return Ok(Vec::new());
    }
    super::sqlite::read_db(&db, |conn| read_rows(conn, since_ms))
}

fn read_rows(conn: &mut Connection, since_ms: i64) -> Result<Vec<OmpUsageRow>> {
    let mut statement = conn.prepare(
        "SELECT provider, account_id, limit_id, label, window_label, used_fraction, status, \
         resets_at, recorded_at FROM usage_history WHERE recorded_at >= ?1 ORDER BY recorded_at",
    )?;
    let rows = statement.query_map([since_ms], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, Option<String>>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, String>(3)?,
            row.get::<_, String>(4)?,
            row.get::<_, f64>(5)?,
            row.get::<_, String>(6)?,
            row.get::<_, Option<i64>>(7)?,
            row.get::<_, i64>(8)?,
        ))
    })?;
    let mut out = Vec::new();
    for row in rows {
        let (
            provider,
            account_id,
            limit_id,
            label,
            window_label,
            used_fraction,
            status,
            resets_at,
            recorded_at,
        ) = row?;
        // An observation without an account cannot be joined to a card, and a
        // non-numeric share cannot be turned into a percentage.
        if let Some(account_id) = account_id.filter(|id| !id.is_empty())
            && used_fraction.is_finite()
        {
            out.push(OmpUsageRow {
                provider,
                account_id,
                limit_id,
                label,
                window_label,
                used_fraction,
                status,
                resets_at,
                recorded_at,
            });
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;

    fn sample_db(dir: &Path) {
        let conn = Connection::open(dir.join("agent.db")).expect("open");
        conn.busy_timeout(Duration::from_secs(5)).expect("timeout");
        conn.execute_batch(
            "CREATE TABLE usage_history (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                recorded_at INTEGER NOT NULL,
                provider TEXT NOT NULL,
                account_key TEXT,
                email TEXT,
                account_id TEXT,
                limit_id TEXT NOT NULL,
                label TEXT NOT NULL,
                window_label TEXT NOT NULL,
                used_fraction REAL NOT NULL,
                status TEXT NOT NULL,
                resets_at INTEGER
            );",
        )
        .expect("schema");
        let mut insert = conn
            .prepare(
                "INSERT INTO usage_history (recorded_at, provider, account_key, email, account_id, limit_id, label, window_label, used_fraction, status, resets_at)
                 VALUES (?1, ?2, '', '', ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            )
            .expect("insert");
        for row in [
            (
                1_000_i64,
                "kimi-code",
                Some("acct-1"),
                "kimi-code:1",
                "5h limit",
                "5h limit",
                0.25,
                "ok",
                Some(9_000_i64),
            ),
            (
                2_000,
                "kimi-code",
                Some("acct-1"),
                "kimi-code:0",
                "Weekly limit",
                "7 Day",
                0.5,
                "warning",
                Some(19_000),
            ),
            (
                3_000,
                "kimi-code",
                Some("acct-1"),
                "kimi-code:2",
                "limit_7d",
                "limit_7d",
                0.5,
                "warning",
                Some(19_000),
            ),
            (
                4_000,
                "openai-codex",
                Some("acct-2"),
                "openai-codex:primary",
                "5 hours",
                "5 hours",
                0.02,
                "ok",
                None,
            ),
            (
                5_000,
                "openai-codex",
                None,
                "openai-codex:secondary",
                "7 days",
                "7 days",
                0.1,
                "ok",
                None,
            ),
            (
                6_000,
                "google-ai-ultra",
                Some("acct-3"),
                "monthly",
                "Monthly allowance",
                "30 days",
                1.0,
                "exhausted",
                Some(99_000),
            ),
        ] {
            insert
                .execute(rusqlite::params![
                    row.0, row.1, row.2, row.3, row.4, row.5, row.6, row.7, row.8
                ])
                .expect("row");
        }
    }

    #[test]
    fn reads_rows_since_the_cutoff_and_skips_rows_without_an_account() -> Result<()> {
        let dir = tempfile::tempdir()?;
        sample_db(dir.path());
        let rows = read_usage_history(dir.path(), 3_000)?;
        // Four rows were recorded at or after the cutoff; the one without an
        // account is left out.
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0].limit_id, "kimi-code:2");
        assert_eq!(rows[0].used_fraction, 0.5);
        assert_eq!(rows[0].resets_at, Some(19_000));
        assert_eq!(rows[1].provider, "openai-codex");
        assert_eq!(rows[2].provider, "google-ai-ultra");
        assert_eq!(rows[2].status, "exhausted");
        assert!(rows.iter().all(|row| row.account_id.starts_with("acct-")));
        Ok(())
    }

    #[test]
    fn a_directory_without_an_omp_database_has_no_rows() -> Result<()> {
        let dir = tempfile::tempdir()?;
        assert_eq!(read_usage_history(dir.path(), 0)?, [] as [OmpUsageRow; 0]);
        Ok(())
    }

    #[test]
    fn an_unrecognised_table_shape_is_an_error_not_a_guess() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let conn = Connection::open(dir.path().join("agent.db"))?;
        conn.execute_batch("CREATE TABLE usage_history (something_else TEXT);")?;
        drop(conn);
        assert!(read_usage_history(dir.path(), 0).is_err());
        Ok(())
    }
}
