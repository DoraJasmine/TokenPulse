//! Read-only access to the usage limits that Oh My Pi records for the accounts
//! signed in to it.
//!
//! `usage_history` is omp's internal table and has no documented schema. When
//! its shape is not the one this build recognises, reading returns no rows
//! rather than guessed values.
//!
//! omp identifies an account by an opaque id that can be the credential itself.
//! It is reduced to a short hash where it is read and never leaves this module.

use std::path::Path;

use anyhow::Result;
use rusqlite::Connection;
use sha2::{Digest, Sha256};

/// First 16 hex digits of the SHA-256 of omp's account id. The same digest
/// `TokenPulse` derives from a credential or a vendor account id, so readings
/// can be joined to the account's other quota sources.
fn account_hash(account_id: &str) -> String {
    let digest = hex::encode(Sha256::digest(account_id.as_bytes()));
    format!("{digest:.16}")
}

/// One observation of one usage limit.
#[derive(Clone, Debug, PartialEq)]
pub struct OmpUsageRow {
    /// The name omp gives the vendor, such as `kimi-code` or `openai-codex`.
    pub provider: String,
    /// Hash of the account omp recorded the limit for; see [`account_hash`].
    pub account_hash: String,
    /// Identifies one limit within a provider, such as `openai-codex:primary`.
    /// omp reuses an id for different limits, so it does not decide the window.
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
/// directory, oldest first. Observations recorded together keep their storage
/// order. A directory without an omp database yields no rows.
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
         resets_at, recorded_at FROM usage_history WHERE recorded_at >= ?1 \
         ORDER BY recorded_at, id",
    )?;
    let rows = statement.query_map([since_ms], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, Option<String>>(1)?,
            row.get::<_, Option<String>>(2)?,
            row.get::<_, Option<String>>(3)?,
            row.get::<_, Option<String>>(4)?,
            row.get::<_, Option<f64>>(5)?,
            row.get::<_, Option<String>>(6)?,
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
            && let Some(used_fraction) = used_fraction.filter(|value| value.is_finite())
        {
            out.push(OmpUsageRow {
                provider,
                account_hash: account_hash(&account_id),
                limit_id: limit_id.unwrap_or_default(),
                label: label.unwrap_or_default(),
                window_label: window_label.unwrap_or_default(),
                used_fraction,
                status: status.unwrap_or_default(),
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

    /// `(recorded_at, provider, account_id, limit_id, window label, used share, resets_at)`.
    type SampleRow<'a> = (
        i64,
        &'a str,
        Option<&'a str>,
        &'a str,
        &'a str,
        Option<f64>,
        Option<i64>,
    );
    const SAMPLE_ROWS: &[SampleRow] = &[
        (
            1_000,
            "kimi-code",
            Some("acct-1"),
            "kimi-code:1",
            "5h limit",
            Some(0.25),
            Some(9_000),
        ),
        (
            2_000,
            "kimi-code",
            Some("acct-1"),
            "kimi-code:0",
            "7 Day",
            Some(0.5),
            Some(19_000),
        ),
        (
            3_000,
            "kimi-code",
            Some("acct-1"),
            "kimi-code:2",
            "limit_7d",
            Some(0.504),
            Some(19_000),
        ),
        (
            3_000,
            "kimi-code",
            Some("acct-1"),
            "kimi-code:1",
            "5h limit",
            Some(0.3),
            Some(9_000),
        ),
        (
            4_000,
            "openai-codex",
            Some("acct-2"),
            "openai-codex:primary",
            "5 hours",
            Some(0.02),
            None,
        ),
        (
            5_000,
            "openai-codex",
            None,
            "openai-codex:secondary",
            "7 days",
            Some(0.1),
            None,
        ),
        (
            6_000,
            "google-ai-ultra",
            Some("acct-3"),
            "monthly",
            "Monthly",
            None,
            Some(99_000),
        ),
    ];

    fn sample_db(dir: &Path) {
        let conn = Connection::open(dir.join("agent.db")).expect("open");
        conn.busy_timeout(Duration::from_secs(5)).expect("timeout");
        conn.execute_batch(
            "CREATE TABLE usage_history (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                recorded_at INTEGER NOT NULL,
                provider TEXT NOT NULL,
                account_key TEXT NOT NULL,
                email TEXT,
                account_id TEXT,
                limit_id TEXT NOT NULL,
                label TEXT NOT NULL,
                window_label TEXT,
                used_fraction REAL,
                status TEXT,
                resets_at INTEGER
            );",
        )
        .expect("schema");
        let mut insert = conn
            .prepare(
                "INSERT INTO usage_history (recorded_at, provider, account_key, account_id, limit_id, label, window_label, used_fraction, status, resets_at)
                 VALUES (?1, ?2, '', ?3, ?4, ?5, ?5, ?6, 'ok', ?7)",
            )
            .expect("insert");
        for row in SAMPLE_ROWS {
            insert
                .execute(rusqlite::params![
                    row.0, row.1, row.2, row.3, row.4, row.5, row.6
                ])
                .expect("row");
        }
    }

    #[test]
    fn reads_rows_since_the_cutoff_and_skips_rows_it_cannot_use() -> Result<()> {
        let dir = tempfile::tempdir()?;
        sample_db(dir.path());
        let rows = read_usage_history(dir.path(), 3_000)?;
        // Four rows were recorded at or after the cutoff; the one with no share
        // of use cannot become a percentage.
        assert_eq!(rows.len(), 3);
        // Rows recorded together keep their storage order.
        assert_eq!(rows[0].limit_id, "kimi-code:2");
        assert_eq!(rows[0].used_fraction, 0.504);
        assert_eq!(rows[0].resets_at, Some(19_000));
        assert_eq!(rows[1].limit_id, "kimi-code:1");
        assert_eq!(rows[2].provider, "openai-codex");
        Ok(())
    }

    #[test]
    fn only_a_hash_of_the_account_id_leaves_the_reader() -> Result<()> {
        let dir = tempfile::tempdir()?;
        sample_db(dir.path());
        let rows = read_usage_history(dir.path(), 0)?;
        let Some(kimi) = rows.iter().find(|row| row.limit_id == "kimi-code:1") else {
            anyhow::bail!("the sample row is missing");
        };
        assert_eq!(kimi.account_hash, account_hash("acct-1"));
        assert_eq!(kimi.account_hash.len(), 16);
        assert!(kimi.account_hash.bytes().all(|b| b.is_ascii_hexdigit()));
        assert_ne!(kimi.account_hash, account_hash("acct-2"));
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
