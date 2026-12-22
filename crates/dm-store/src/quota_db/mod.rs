//! Standalone synchronous persistence for quota accounts, lanes, and samples.

use std::fs;
use std::path::Path;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use anyhow::{Context, Result, anyhow, ensure};
use rusqlite::{Connection, OptionalExtension, Row, Transaction, TransactionBehavior, params};

mod types;

pub use types::{
    AccountLifecycle, AccountRecord, AliasRecord, FreshProbe, LaneId, LaneRecord, LegacyImport,
    ObservationRecord, ObservationStatus, ProbeHealth, ProbeSample, ProbeUpdate, QuarantineRecord,
    SampleRecord, SignedOutProbe, TransitionKind, TransitionRecord, UnavailableProbe,
    UnavailableReason, ValidProbe,
};

const DATABASE_FILENAME: &str = "quota.sqlite3";
const CURRENT_SCHEMA_VERSION: u32 = 2;
const LEGACY_IMPORT_MARKER: &str = "legacy_import_v1";
const DATA_REVISION_KEY: &str = "data_revision";

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS quota_accounts (
    provider TEXT NOT NULL,
    canonical_key TEXT NOT NULL,
    identity_kind TEXT NOT NULL,
    origin TEXT NOT NULL,
    display_label TEXT NOT NULL,
    plan_type TEXT,
    lifecycle TEXT NOT NULL CHECK (lifecycle IN ('active', 'switched', 'signed_out', 'cached')),
    probe_health TEXT NOT NULL CHECK (probe_health IN ('fresh', 'stale')),
    unavailable_reason TEXT,
    unavailable_message TEXT,
    last_fresh_at INTEGER,
    last_seen_at INTEGER,
    snapshot_json TEXT,
    hidden INTEGER NOT NULL DEFAULT 0 CHECK (hidden IN (0, 1)),
    dismissed INTEGER NOT NULL DEFAULT 0 CHECK (dismissed IN (0, 1)),
    PRIMARY KEY (provider, canonical_key)
);
CREATE TABLE IF NOT EXISTS quota_lanes (
    provider TEXT NOT NULL,
    device_id TEXT NOT NULL,
    lane_id TEXT NOT NULL,
    canonical_key TEXT,
    last_error_reason TEXT,
    last_error_message TEXT,
    updated_at_ms INTEGER NOT NULL,
    PRIMARY KEY (provider, device_id, lane_id),
    FOREIGN KEY (provider, canonical_key)
        REFERENCES quota_accounts(provider, canonical_key) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS idx_quota_lanes_account
    ON quota_lanes(provider, canonical_key) WHERE canonical_key IS NOT NULL;
CREATE TABLE IF NOT EXISTS quota_transitions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    provider TEXT NOT NULL,
    device_id TEXT NOT NULL,
    lane_id TEXT NOT NULL,
    from_key TEXT,
    to_key TEXT,
    kind TEXT NOT NULL CHECK (kind IN ('switch', 'signed_out')),
    occurred_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_quota_transitions_lane
    ON quota_transitions(provider, device_id, lane_id, id);
CREATE INDEX IF NOT EXISTS idx_quota_transitions_account
    ON quota_transitions(provider, from_key, to_key, id);
CREATE TABLE IF NOT EXISTS quota_samples (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    provider TEXT NOT NULL,
    canonical_key TEXT NOT NULL,
    device_id TEXT,
    window_key TEXT NOT NULL,
    used_percent REAL NOT NULL,
    resets_at TEXT,
    plan_type TEXT,
    capture_source TEXT,
    sampled_at_ms INTEGER NOT NULL,
    source TEXT NOT NULL,
    identity_kind TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_quota_samples_unique ON quota_samples(
    provider, canonical_key, COALESCE(device_id, ''), window_key, sampled_at_ms, source
);
CREATE INDEX IF NOT EXISTS idx_quota_samples_time ON quota_samples(sampled_at_ms);
CREATE INDEX IF NOT EXISTS idx_quota_samples_account
    ON quota_samples(provider, canonical_key, sampled_at_ms);
CREATE TABLE IF NOT EXISTS quota_aliases (
    provider TEXT NOT NULL,
    alias_key TEXT NOT NULL,
    canonical_key TEXT NOT NULL,
    PRIMARY KEY (provider, alias_key)
);
CREATE INDEX IF NOT EXISTS idx_quota_aliases_canonical
    ON quota_aliases(provider, canonical_key);
CREATE TABLE IF NOT EXISTS quota_quarantine (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    provider TEXT NOT NULL,
    canonical_key TEXT NOT NULL,
    device_id TEXT,
    window_key TEXT NOT NULL,
    used_percent REAL NOT NULL,
    resets_at TEXT,
    plan_type TEXT,
    capture_source TEXT,
    sampled_at_ms INTEGER NOT NULL,
    source TEXT NOT NULL,
    identity_kind TEXT,
    reason TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_quota_quarantine_unique ON quota_quarantine(
    provider, canonical_key, COALESCE(device_id, ''), window_key, sampled_at_ms, source
);
CREATE TABLE IF NOT EXISTS quota_migrations (
    name TEXT PRIMARY KEY
);
CREATE TABLE IF NOT EXISTS quota_settings (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL
);";

const SCHEMA_V2: &str = "
CREATE TABLE IF NOT EXISTS quota_observations (
    provider TEXT NOT NULL,
    device_id TEXT NOT NULL,
    source_id TEXT NOT NULL,
    source_instance_id TEXT NOT NULL,
    current_account_key TEXT,
    last_success_json TEXT,
    last_success_at_ms INTEGER,
    last_attempt_status TEXT NOT NULL CHECK (last_attempt_status IN ('ok', 'signed_out', 'unavailable')),
    last_attempt_error TEXT,
    last_attempt_at_ms INTEGER NOT NULL,
    content_hash TEXT,
    suppressed INTEGER NOT NULL DEFAULT 0 CHECK (suppressed IN (0, 1)),
    PRIMARY KEY (provider, device_id, source_id, source_instance_id)
);
CREATE INDEX IF NOT EXISTS idx_quota_observations_account
    ON quota_observations(provider, current_account_key)
    WHERE current_account_key IS NOT NULL;";

const INSERT_SAMPLE: &str = "INSERT OR IGNORE INTO quota_samples (
    provider, canonical_key, device_id, window_key, used_percent, resets_at, plan_type,
    capture_source, sampled_at_ms, source, identity_kind
) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)";

const INSERT_QUARANTINE: &str = "INSERT OR IGNORE INTO quota_quarantine (
    provider, canonical_key, device_id, window_key, used_percent, resets_at, plan_type,
    capture_source, sampled_at_ms, source, identity_kind, reason
) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)";

const SAMPLE_COLUMNS: &str = "provider, canonical_key, device_id, window_key, used_percent,
    resets_at, plan_type, capture_source, sampled_at_ms, source, identity_kind";

/// A clonable handle to the quota-only SQLite database.
///
/// All methods are synchronous. Async callers should use `spawn_blocking`.
#[derive(Clone)]
pub struct QuotaStore {
    connection: Arc<Mutex<Connection>>,
    sample_reader: Arc<Mutex<Connection>>,
}

impl QuotaStore {
    /// Opens `<data_dir>/quota.sqlite3`, creating its independent schema if needed.
    ///
    /// # Errors
    ///
    /// Returns filesystem, SQLite, or schema initialization errors.
    pub fn open(data_dir: &Path) -> Result<Self> {
        fs::create_dir_all(data_dir).with_context(|| {
            format!(
                "failed to create quota data directory {}",
                data_dir.display()
            )
        })?;
        let path = data_dir.join(DATABASE_FILENAME);
        let mut connection = Connection::open(&path)
            .with_context(|| format!("failed to open quota database {}", path.display()))?;
        configure_writer(&connection)?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let stored_version: u32 =
            transaction.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        ensure!(
            stored_version <= CURRENT_SCHEMA_VERSION,
            "quota database schema version {stored_version} is newer than supported version {CURRENT_SCHEMA_VERSION}"
        );
        if stored_version == 0 {
            transaction.execute_batch(SCHEMA)?;
            transaction.pragma_update(None, "user_version", 1_u32)?;
        }
        if stored_version < 2 {
            migrate_v1_to_v2(&transaction)?;
            transaction.pragma_update(None, "user_version", 2_u32)?;
        }
        transaction.commit()?;
        Ok(Self {
            connection: Arc::new(Mutex::new(connection)),
            sample_reader: Arc::new(Mutex::new(crate::open_reader(&path)?)),
        })
    }

    fn connection(&self) -> Result<MutexGuard<'_, Connection>> {
        self.connection
            .lock()
            .map_err(|_| anyhow!("quota database connection lock is poisoned"))
    }

    /// Atomically reduces one collector outcome into lane, account, transition, and sample state.
    ///
    /// # Errors
    ///
    /// Returns SQLite errors. The entire update rolls back on failure.
    pub fn apply_probe(&self, update: ProbeUpdate) -> Result<()> {
        let mut connection = self.connection()?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        match update {
            ProbeUpdate::Valid(valid) => apply_valid(&transaction, &valid)?,
            ProbeUpdate::Unavailable(unavailable) => {
                apply_unavailable(&transaction, &unavailable)?;
            }
            ProbeUpdate::SignedOut(signed_out) => apply_signed_out(&transaction, &signed_out)?,
        }
        transaction.commit()?;
        Ok(())
    }

    /// Imports a current or archived account snapshot without requiring a quota sample.
    ///
    /// A supplied `current_lane` atomically points that lane at the account and forces its
    /// lifecycle to Active. Without a lane, an account still referenced by any lane remains
    /// Active; otherwise the supplied historical lifecycle is retained. Hidden and dismissed
    /// flags always survive the upsert.
    ///
    /// # Errors
    ///
    /// Returns an error for a provider/lane mismatch or SQLite failure.
    pub fn upsert_account_snapshot(
        &self,
        account: &AccountRecord,
        current_lane: Option<&LaneId>,
    ) -> Result<()> {
        if let Some(lane) = current_lane {
            ensure!(
                lane.provider == account.provider,
                "quota snapshot provider does not match its lane"
            );
        }
        let mut connection = self.connection()?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let previous_key = current_lane
            .map(|lane| lane_account(&transaction, lane))
            .transpose()?
            .flatten();
        let has_lane = current_lane.is_some() || account_has_lane(&transaction, account)?;
        upsert_snapshot(&transaction, account, has_lane)?;
        if let Some(lane) = current_lane {
            let reason = account.unavailable_reason.map(UnavailableReason::as_str);
            upsert_lane(
                &transaction,
                lane,
                LanePointer::Set(Some(&account.canonical_key)),
                reason,
                account.unavailable_message.as_deref(),
                account.last_seen_at.or(account.last_fresh_at).unwrap_or(0),
            )?;
            record_switch(
                &transaction,
                lane,
                previous_key.as_deref(),
                &account.canonical_key,
                account.last_seen_at.or(account.last_fresh_at).unwrap_or(0),
            )?;
        }
        transaction.commit()?;
        Ok(())
    }

    /// Appends manual or legacy normal samples using the same uniqueness key as probe samples.
    /// Returns the number of newly inserted rows.
    ///
    /// # Errors
    ///
    /// Returns SQLite errors. The batch is atomic.
    pub fn append_samples(&self, samples: &[SampleRecord]) -> Result<usize> {
        let mut connection = self.connection()?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut inserted = 0_usize;
        for sample in samples {
            inserted += insert_sample(&transaction, sample)?;
        }
        if inserted > 0 {
            bump_data_revision(&transaction)?;
        }
        transaction.commit()?;
        Ok(inserted)
    }

    /// Deletes a non-active account while deliberately retaining its samples and transitions.
    /// Returns false when the account is absent, Active, or still referenced by a lane.
    ///
    /// # Errors
    ///
    /// Returns SQLite errors.
    pub fn remove_historical_account(&self, provider: &str, canonical_key: &str) -> Result<bool> {
        let mut connection = self.connection()?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let lifecycle = transaction
            .query_row(
                "SELECT lifecycle FROM quota_accounts WHERE provider = ?1 AND canonical_key = ?2",
                params![provider, canonical_key],
                |row| row.get::<_, AccountLifecycle>(0),
            )
            .optional()?;
        let Some(lifecycle) = lifecycle else {
            return Ok(false);
        };
        if lifecycle == AccountLifecycle::Active
            || account_key_has_lane(&transaction, provider, canonical_key)?
        {
            return Ok(false);
        }
        let had_aliases: bool = transaction.query_row(
            "SELECT EXISTS(SELECT 1 FROM quota_aliases WHERE provider = ?1 AND canonical_key = ?2)",
            params![provider, canonical_key],
            |row| row.get(0),
        )?;
        transaction.execute(
            "DELETE FROM quota_accounts WHERE provider = ?1 AND canonical_key = ?2",
            params![provider, canonical_key],
        )?;
        transaction.execute(
            "UPDATE quota_observations SET suppressed = 1
             WHERE provider = ?1 AND current_account_key = ?2",
            params![provider, canonical_key],
        )?;
        if had_aliases {
            let still_has_aliases: bool = transaction.query_row(
                "SELECT EXISTS(SELECT 1 FROM quota_aliases WHERE provider = ?1 AND canonical_key = ?2)",
                params![provider, canonical_key],
                |row| row.get(0),
            )?;
            if !still_has_aliases {
                bump_data_revision(&transaction)?;
            }
        }
        transaction.commit()?;
        Ok(true)
    }

    /// Persist a source lane observation, skipping the write when account pointer,
    /// status, error, and content hash are unchanged. Returns `true` if written.
    ///
    /// # Errors
    ///
    /// Returns SQLite errors.
    pub fn upsert_observation(&self, record: &ObservationRecord) -> Result<bool> {
        let mut connection = self.connection()?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let keep_previous_success = record.last_attempt_status != ObservationStatus::Ok
            && record.last_success_json.is_none();
        if observation_unchanged(&transaction, record, keep_previous_success)? {
            return Ok(false);
        }
        if keep_previous_success {
            transaction.execute(
                "INSERT INTO quota_observations (
                    provider, device_id, source_id, source_instance_id, current_account_key,
                    last_success_json, last_success_at_ms, last_attempt_status,
                    last_attempt_error, last_attempt_at_ms, content_hash, suppressed
                 ) VALUES (?1, ?2, ?3, ?4, ?5, NULL, NULL, ?6, ?7, ?8, ?9, ?10)
                 ON CONFLICT(provider, device_id, source_id, source_instance_id) DO UPDATE SET
                    current_account_key = COALESCE(excluded.current_account_key, quota_observations.current_account_key),
                    last_attempt_status = excluded.last_attempt_status,
                    last_attempt_error = excluded.last_attempt_error,
                    last_attempt_at_ms = excluded.last_attempt_at_ms,
                    content_hash = excluded.content_hash,
                    suppressed = CASE
                        WHEN excluded.suppressed = 1 THEN 1
                        WHEN quota_observations.suppressed = 1
                         AND COALESCE(excluded.current_account_key, quota_observations.current_account_key)
                             IS quota_observations.current_account_key THEN 1
                        ELSE 0
                    END",
                params![
                    record.provider,
                    record.device_id,
                    record.source_id,
                    record.source_instance_id,
                    record.current_account_key,
                    record.last_attempt_status,
                    record.last_attempt_error,
                    record.last_attempt_at_ms,
                    record.content_hash,
                    record.suppressed,
                ],
            )?;
        } else {
            transaction.execute(
                "INSERT INTO quota_observations (
                    provider, device_id, source_id, source_instance_id, current_account_key,
                    last_success_json, last_success_at_ms, last_attempt_status,
                    last_attempt_error, last_attempt_at_ms, content_hash, suppressed
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
                 ON CONFLICT(provider, device_id, source_id, source_instance_id) DO UPDATE SET
                    current_account_key = excluded.current_account_key,
                    last_success_json = COALESCE(excluded.last_success_json, quota_observations.last_success_json),
                    last_success_at_ms = COALESCE(excluded.last_success_at_ms, quota_observations.last_success_at_ms),
                    last_attempt_status = excluded.last_attempt_status,
                    last_attempt_error = excluded.last_attempt_error,
                    last_attempt_at_ms = excluded.last_attempt_at_ms,
                    content_hash = COALESCE(excluded.content_hash, quota_observations.content_hash),
                    suppressed = CASE
                        WHEN excluded.suppressed = 1 THEN 1
                        WHEN quota_observations.suppressed = 1
                         AND excluded.current_account_key IS quota_observations.current_account_key THEN 1
                        ELSE 0
                    END",
                params![
                    record.provider,
                    record.device_id,
                    record.source_id,
                    record.source_instance_id,
                    record.current_account_key,
                    record.last_success_json,
                    record.last_success_at_ms,
                    record.last_attempt_status,
                    record.last_attempt_error,
                    record.last_attempt_at_ms,
                    record.content_hash,
                    record.suppressed,
                ],
            )?;
        }
        transaction.commit()?;
        Ok(true)
    }

    /// Returns all persisted source lane observations ordered deterministically.
    ///
    /// # Errors
    ///
    /// Returns SQLite errors.
    pub fn query_observations(&self) -> Result<Vec<ObservationRecord>> {
        let connection = self.connection()?;
        let mut statement = connection.prepare(
            "SELECT provider, device_id, source_id, source_instance_id, current_account_key,
                    last_success_json, last_success_at_ms, last_attempt_status,
                    last_attempt_error, last_attempt_at_ms, content_hash, suppressed
             FROM quota_observations
             ORDER BY provider, device_id, source_id, source_instance_id",
        )?;
        let rows = statement.query_map([], observation_from_row)?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Sets the persistent hidden flag without changing account state.
    ///
    /// # Errors
    ///
    /// Returns SQLite errors.
    pub fn set_hidden(&self, provider: &str, canonical_key: &str, hidden: bool) -> Result<bool> {
        self.set_account_flag(provider, canonical_key, "hidden", hidden)
    }

    /// Sets the persistent dismissed flag without changing account state.
    ///
    /// # Errors
    ///
    /// Returns SQLite errors.
    pub fn set_dismissed(
        &self,
        provider: &str,
        canonical_key: &str,
        dismissed: bool,
    ) -> Result<bool> {
        self.set_account_flag(provider, canonical_key, "dismissed", dismissed)
    }

    fn set_account_flag(
        &self,
        provider: &str,
        canonical_key: &str,
        column: &str,
        value: bool,
    ) -> Result<bool> {
        debug_assert!(matches!(column, "hidden" | "dismissed"));
        let sql = format!(
            "UPDATE quota_accounts SET {column} = ?3 WHERE provider = ?1 AND canonical_key = ?2"
        );
        let mut connection = self.connection()?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let changed = transaction.execute(&sql, params![provider, canonical_key, value])?;
        transaction.commit()?;
        Ok(changed > 0)
    }

    /// Returns every account, including hidden and dismissed records.
    ///
    /// # Errors
    ///
    /// Returns SQLite or stored-enum decoding errors.
    pub fn query_accounts(&self) -> Result<Vec<AccountRecord>> {
        let connection = self.connection()?;
        let mut statement = connection.prepare(
            "SELECT provider, canonical_key, identity_kind, origin, display_label, plan_type,
                    lifecycle, probe_health, unavailable_reason, unavailable_message,
                    last_fresh_at, last_seen_at, snapshot_json, hidden, dismissed
             FROM quota_accounts
             ORDER BY last_fresh_at IS NULL, last_fresh_at DESC, provider, canonical_key",
        )?;
        let rows = statement.query_map([], account_from_row)?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Returns one account by its canonical identity.
    ///
    /// # Errors
    ///
    /// Returns SQLite or stored-enum decoding errors.
    pub fn query_account(
        &self,
        provider: &str,
        canonical_key: &str,
    ) -> Result<Option<AccountRecord>> {
        let connection = self.connection()?;
        Ok(connection
            .query_row(
                "SELECT provider, canonical_key, identity_kind, origin, display_label, plan_type,
                        lifecycle, probe_health, unavailable_reason, unavailable_message,
                        last_fresh_at, last_seen_at, snapshot_json, hidden, dismissed
                 FROM quota_accounts WHERE provider = ?1 AND canonical_key = ?2",
                params![provider, canonical_key],
                account_from_row,
            )
            .optional()?)
    }

    /// Returns all lane pointers and their latest errors.
    ///
    /// # Errors
    ///
    /// Returns SQLite errors.
    pub fn query_lanes(&self) -> Result<Vec<LaneRecord>> {
        let connection = self.connection()?;
        let mut statement = connection.prepare(
            "SELECT provider, device_id, lane_id, canonical_key, last_error_reason,
                    last_error_message, updated_at_ms
             FROM quota_lanes ORDER BY provider, device_id, lane_id",
        )?;
        let rows = statement.query_map([], lane_from_row)?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Returns account transitions in insertion order.
    ///
    /// # Errors
    ///
    /// Returns SQLite or stored-enum decoding errors.
    pub fn query_transitions(&self) -> Result<Vec<TransitionRecord>> {
        let connection = self.connection()?;
        let mut statement = connection.prepare(
            "SELECT id, provider, device_id, lane_id, from_key, to_key, kind, occurred_at_ms
             FROM quota_transitions ORDER BY id",
        )?;
        let rows = statement.query_map([], transition_from_row)?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Last local observation, including old snapshots without an explicit device.
    ///
    /// # Errors
    ///
    /// Returns SQLite errors.
    pub fn latest_local_sample(
        &self,
        provider: &str,
        key: &str,
        window: &str,
        cutoff: i64,
    ) -> Result<Option<SampleRecord>> {
        let connection = self.connection()?;
        let mut statement = connection.prepare_cached(&format!(
            "SELECT {SAMPLE_COLUMNS} FROM quota_samples
             WHERE provider = ?1 AND canonical_key = ?2 AND window_key = ?3
               AND COALESCE(device_id, '') IN ('', 'local') AND sampled_at_ms >= ?4
             ORDER BY sampled_at_ms DESC, source LIMIT 1"
        ))?;
        Ok(statement
            .query_row(params![provider, key, window, cutoff], sample_from_row)
            .optional()?)
    }

    /// Monotonic data revision (advancing on any sample insertion or alias mutation)
    /// and first retained sample timestamp.
    ///
    /// # Errors
    ///
    /// Returns SQLite errors.
    pub fn sample_span(&self, cutoff: i64) -> Result<(u64, Option<i64>)> {
        let connection = self.connection()?;
        let (revision, first_ts): (u64, Option<i64>) = connection.query_row(
            "SELECT
                COALESCE((SELECT CAST(value_json AS INTEGER) FROM quota_settings WHERE key = ?1), 0),
                (SELECT MIN(sampled_at_ms) FROM quota_samples WHERE sampled_at_ms >= ?2)",
            params![DATA_REVISION_KEY, cutoff],
            |row| {
                let raw = row.get::<_, i64>(0)?.max(0);
                Ok((u64::try_from(raw).unwrap_or(0), row.get(1)?))
            },
        )?;
        Ok((revision, first_ts))
    }

    /// Persist a canonical identity alias (`alias_key -> canonical_key`) for a provider.
    /// No-ops when either key is empty or identical.
    ///
    /// # Errors
    ///
    /// Returns SQLite errors.
    pub fn upsert_alias(&self, provider: &str, alias_key: &str, canonical_key: &str) -> Result<()> {
        let provider = provider.trim();
        let alias_key = alias_key.trim();
        let canonical_key = canonical_key.trim();
        if provider.is_empty()
            || alias_key.is_empty()
            || canonical_key.is_empty()
            || alias_key == canonical_key
        {
            return Ok(());
        }
        let mut connection = self.connection()?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let changed = transaction.execute(
            "INSERT INTO quota_aliases (provider, alias_key, canonical_key)
             VALUES (?1, ?2, ?3)
             ON CONFLICT(provider, alias_key) DO UPDATE
             SET canonical_key = excluded.canonical_key
             WHERE quota_aliases.canonical_key != excluded.canonical_key",
            params![provider, alias_key, canonical_key],
        )?;
        if changed > 0 {
            bump_data_revision(&transaction)?;
        }
        transaction.commit()?;
        Ok(())
    }

    /// Return all persisted canonical identity aliases ordered deterministically.
    ///
    /// # Errors
    ///
    /// Returns SQLite errors.
    pub fn query_aliases(&self) -> Result<Vec<AliasRecord>> {
        let connection = self.sample_reader()?;
        let mut statement = connection.prepare(
            "SELECT provider, alias_key, canonical_key
             FROM quota_aliases
             ORDER BY provider, alias_key",
        )?;
        let rows = statement.query_map([], |row| {
            Ok(AliasRecord {
                provider: row.get(0)?,
                alias_key: row.get(1)?,
                canonical_key: row.get(2)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    // Long trend reads use a separate WAL snapshot, not the sampler's writer lock.
    fn sample_reader(&self) -> Result<MutexGuard<'_, Connection>> {
        self.sample_reader
            .lock()
            .map_err(|_| anyhow!("quota sample reader lock is poisoned"))
    }

    /// Returns normal samples in the half-open `[start_ms, end_ms)` interval.
    ///
    /// # Errors
    ///
    /// Returns SQLite errors.
    pub fn query_samples_in_range(&self, start_ms: i64, end_ms: i64) -> Result<Vec<SampleRecord>> {
        let connection = self.sample_reader()?;
        let sql = format!(
            "SELECT {SAMPLE_COLUMNS} FROM quota_samples
             WHERE sampled_at_ms >= ?1 AND sampled_at_ms < ?2
             ORDER BY sampled_at_ms, provider, canonical_key, device_id, window_key, source"
        );
        let mut statement = connection.prepare(&sql)?;
        let rows = statement.query_map(params![start_ms, end_ms], sample_from_row)?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Returns every normal sample, excluding quarantined observations.
    ///
    /// # Errors
    ///
    /// Returns SQLite errors.
    pub fn query_all_samples(&self) -> Result<Vec<SampleRecord>> {
        let connection = self.sample_reader()?;
        let sql = format!(
            "SELECT {SAMPLE_COLUMNS} FROM quota_samples
             ORDER BY sampled_at_ms, provider, canonical_key, device_id, window_key, source"
        );
        let mut statement = connection.prepare(&sql)?;
        let rows = statement.query_map([], sample_from_row)?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Returns a JSON setting.
    ///
    /// # Errors
    ///
    /// Returns SQLite errors.
    pub fn get_setting(&self, key: &str) -> Result<Option<String>> {
        let connection = self.connection()?;
        Ok(connection
            .query_row(
                "SELECT value_json FROM quota_settings WHERE key = ?1",
                [key],
                |row| row.get(0),
            )
            .optional()?)
    }

    /// Stores a JSON setting.
    ///
    /// # Errors
    ///
    /// Returns SQLite errors.
    pub fn set_setting(&self, key: &str, value_json: &str) -> Result<()> {
        let mut connection = self.connection()?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        transaction.execute(
            "INSERT INTO quota_settings (key, value_json) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json",
            params![key, value_json],
        )?;
        transaction.commit()?;
        Ok(())
    }

    /// Check the migration marker before opening any potentially large legacy files.
    ///
    /// # Errors
    ///
    /// Returns SQLite errors.
    pub fn legacy_imported(&self) -> Result<bool> {
        Ok(self.connection()?.query_row(
            "SELECT EXISTS(SELECT 1 FROM quota_migrations WHERE name = ?1)",
            [LEGACY_IMPORT_MARKER],
            |row| row.get(0),
        )?)
    }

    /// Imports legacy accounts, lanes, samples, aliases, and quarantine exactly once.
    /// Returns true only for the call that applied the batch.
    ///
    /// # Errors
    ///
    /// Returns SQLite errors. Marker and batch writes commit or roll back together.
    pub fn import_legacy_once(&self, batch: &LegacyImport) -> Result<bool> {
        let mut connection = self.connection()?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let already_imported: bool = transaction.query_row(
            "SELECT EXISTS(SELECT 1 FROM quota_migrations WHERE name = ?1)",
            [LEGACY_IMPORT_MARKER],
            |row| row.get(0),
        )?;
        if already_imported {
            return Ok(false);
        }
        for account in &batch.accounts {
            let has_batch_lane = batch.lanes.iter().any(|lane| {
                lane.lane.provider == account.provider
                    && lane.canonical_key.as_deref() == Some(account.canonical_key.as_str())
            });
            let keep_active = has_batch_lane || account_has_lane(&transaction, account)?;
            upsert_snapshot(&transaction, account, keep_active)?;
        }
        for lane in &batch.lanes {
            transaction.execute(
                "INSERT OR IGNORE INTO quota_lanes (
                    provider, device_id, lane_id, canonical_key, last_error_reason,
                    last_error_message, updated_at_ms
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![
                    lane.lane.provider,
                    lane.lane.device_id,
                    lane.lane.lane_id,
                    lane.canonical_key,
                    lane.last_error_reason,
                    lane.last_error_message,
                    lane.updated_at_ms,
                ],
            )?;
        }
        for sample in &batch.samples {
            insert_sample(&transaction, sample)?;
        }
        for alias in &batch.aliases {
            transaction.execute(
                "INSERT INTO quota_aliases (provider, alias_key, canonical_key)
                 VALUES (?1, ?2, ?3)
                 ON CONFLICT(provider, alias_key) DO UPDATE
                 SET canonical_key = excluded.canonical_key",
                params![alias.provider, alias.alias_key, alias.canonical_key],
            )?;
        }
        for quarantined in &batch.quarantine {
            insert_quarantine(&transaction, quarantined)?;
        }
        if !batch.samples.is_empty() || !batch.aliases.is_empty() {
            bump_data_revision(&transaction)?;
        }
        transaction.execute(
            "INSERT INTO quota_migrations (name) VALUES (?1)",
            [LEGACY_IMPORT_MARKER],
        )?;
        transaction.commit()?;
        Ok(true)
    }

    /// Counts quarantined observations without exposing them as normal samples.
    ///
    /// # Errors
    ///
    /// Returns SQLite errors or an invalid negative SQLite count.
    pub fn quarantine_count(&self) -> Result<u64> {
        let connection = self.connection()?;
        let count: i64 =
            connection.query_row("SELECT COUNT(*) FROM quota_quarantine", [], |row| {
                row.get(0)
            })?;
        u64::try_from(count).context("negative quota quarantine count")
    }

    /// Returns quarantined observations separately from normal samples.
    ///
    /// # Errors
    ///
    /// Returns SQLite errors.
    pub fn query_quarantine(&self) -> Result<Vec<QuarantineRecord>> {
        let connection = self.connection()?;
        let sql = format!(
            "SELECT {SAMPLE_COLUMNS}, reason FROM quota_quarantine
             ORDER BY sampled_at_ms, provider, canonical_key, device_id, window_key, source"
        );
        let mut statement = connection.prepare(&sql)?;
        let rows = statement.query_map([], |row| {
            Ok(QuarantineRecord {
                sample: sample_from_row(row)?,
                reason: row.get("reason")?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }
}

fn configure_writer(connection: &Connection) -> rusqlite::Result<()> {
    connection.busy_timeout(Duration::from_secs(5))?;
    connection.execute_batch(
        "PRAGMA foreign_keys = ON;
         PRAGMA journal_mode = WAL;
         PRAGMA synchronous = NORMAL;",
    )
}

fn migrate_v1_to_v2(transaction: &Transaction<'_>) -> Result<()> {
    transaction.execute_batch(SCHEMA_V2)?;
    // Preserve existing lane rows without guessing uncertain origins.
    transaction.execute_batch(
        "INSERT OR IGNORE INTO quota_observations (
            provider, device_id, source_id, source_instance_id, current_account_key,
            last_success_json, last_success_at_ms, last_attempt_status,
            last_attempt_error, last_attempt_at_ms, content_hash, suppressed
         )
         SELECT
            l.provider,
            l.device_id,
            CASE l.lane_id
                WHEN 'codex-wham' THEN 'wham'
                WHEN 'codex-rollout' THEN 'rollout'
                WHEN 'kimi-oauth' THEN 'oauth-login'
                WHEN 'ide-hub' THEN 'hub-rpc'
                WHEN 'cli-hub' THEN 'cli-hub-rpc'
                WHEN 'agy-cli' THEN 'agy-cli'
                WHEN 'omp-history' THEN 'omp-history'
                WHEN 'zcode-log' THEN 'zcode-log'
                WHEN 'deepseek-api-key' THEN 'api-key'
                ELSE 'legacy-unknown'
            END,
            l.lane_id,
            l.canonical_key,
            a.snapshot_json,
            a.last_fresh_at,
            CASE
                WHEN l.canonical_key IS NULL AND l.last_error_reason = 'signed_out' THEN 'signed_out'
                WHEN l.last_error_reason IS NOT NULL THEN 'unavailable'
                ELSE 'ok'
            END,
            l.last_error_message,
            l.updated_at_ms,
            NULL,
            0
         FROM quota_lanes l
         LEFT JOIN quota_accounts a
           ON a.provider = l.provider AND a.canonical_key = l.canonical_key;",
    )?;
    Ok(())
}

fn observation_unchanged(
    transaction: &Transaction<'_>,
    record: &ObservationRecord,
    keep_previous_success: bool,
) -> Result<bool> {
    struct ExistingObservation {
        account_key: Option<String>,
        status: ObservationStatus,
        error: Option<String>,
        hash: Option<String>,
        suppressed: bool,
    }
    if record.last_attempt_status == ObservationStatus::Ok && record.content_hash.is_none() {
        return Ok(false);
    }
    let existing = transaction
        .query_row(
            "SELECT current_account_key, last_attempt_status, last_attempt_error,
                    content_hash, suppressed
             FROM quota_observations
             WHERE provider = ?1 AND device_id = ?2 AND source_id = ?3
               AND source_instance_id = ?4",
            params![
                record.provider,
                record.device_id,
                record.source_id,
                record.source_instance_id,
            ],
            |row| {
                Ok(ExistingObservation {
                    account_key: row.get(0)?,
                    status: row.get(1)?,
                    error: row.get(2)?,
                    hash: row.get(3)?,
                    suppressed: row.get(4)?,
                })
            },
        )
        .optional()?;
    Ok(existing.is_some_and(|prev| {
        let effective_account = if keep_previous_success {
            record
                .current_account_key
                .as_ref()
                .or(prev.account_key.as_ref())
        } else {
            record.current_account_key.as_ref()
        };
        let effective_suppressed = record.suppressed
            || (prev.suppressed && prev.account_key.as_ref() == effective_account);
        prev.account_key.as_ref() == effective_account
            && prev.status == record.last_attempt_status
            && prev.error == record.last_attempt_error
            && prev.hash == record.content_hash
            && prev.suppressed == effective_suppressed
    }))
}

fn observation_from_row(row: &Row<'_>) -> rusqlite::Result<ObservationRecord> {
    Ok(ObservationRecord {
        provider: row.get(0)?,
        device_id: row.get(1)?,
        source_id: row.get(2)?,
        source_instance_id: row.get(3)?,
        current_account_key: row.get(4)?,
        last_success_json: row.get(5)?,
        last_success_at_ms: row.get(6)?,
        last_attempt_status: row.get(7)?,
        last_attempt_error: row.get(8)?,
        last_attempt_at_ms: row.get(9)?,
        content_hash: row.get(10)?,
        suppressed: row.get(11)?,
    })
}

fn bump_data_revision(transaction: &Transaction<'_>) -> Result<()> {
    transaction.execute(
        "INSERT INTO quota_settings (key, value_json) VALUES (?1, '1')
         ON CONFLICT(key) DO UPDATE
         SET value_json = CAST(COALESCE(CAST(value_json AS INTEGER), 0) + 1 AS TEXT)",
        [DATA_REVISION_KEY],
    )?;
    Ok(())
}

fn insert_fresh_samples(
    transaction: &Transaction<'_>,
    valid: &ValidProbe,
    fresh: &FreshProbe,
) -> Result<()> {
    if fresh.samples.is_empty() {
        return Ok(());
    }
    let merged_plan: Option<String> = transaction.query_row(
        "SELECT plan_type FROM quota_accounts
         WHERE provider = ?1 AND canonical_key = ?2",
        params![valid.lane.provider, valid.canonical_key],
        |row| row.get(0),
    )?;
    let mut inserted = 0_usize;
    for sample in &fresh.samples {
        inserted += transaction.execute(
            INSERT_SAMPLE,
            params![
                valid.lane.provider,
                valid.canonical_key,
                valid.lane.device_id,
                sample.window_key,
                sample.used_percent,
                sample.resets_at,
                merged_plan,
                sample.capture_source,
                sample.sampled_at_ms,
                sample.source,
                valid.identity_kind,
            ],
        )?;
    }
    if inserted > 0 {
        bump_data_revision(transaction)?;
    }
    Ok(())
}

fn lane_account(transaction: &Transaction<'_>, lane: &LaneId) -> Result<Option<String>> {
    let key = transaction
        .query_row(
            "SELECT canonical_key FROM quota_lanes
             WHERE provider = ?1 AND device_id = ?2 AND lane_id = ?3",
            params![lane.provider, lane.device_id, lane.lane_id],
            |row| row.get::<_, Option<String>>(0),
        )
        .optional()?;
    Ok(key.flatten())
}

fn account_has_lane(transaction: &Transaction<'_>, account: &AccountRecord) -> Result<bool> {
    account_key_has_lane(transaction, &account.provider, &account.canonical_key)
}

fn account_key_has_lane(
    transaction: &Transaction<'_>,
    provider: &str,
    canonical_key: &str,
) -> Result<bool> {
    Ok(transaction.query_row(
        "SELECT EXISTS(
             SELECT 1 FROM quota_lanes WHERE provider = ?1 AND canonical_key = ?2
         )",
        params![provider, canonical_key],
        |row| row.get(0),
    )?)
}

fn upsert_snapshot(
    transaction: &Transaction<'_>,
    account: &AccountRecord,
    keep_active: bool,
) -> Result<()> {
    let lifecycle = if keep_active {
        AccountLifecycle::Active
    } else {
        account.lifecycle
    };
    transaction.execute(
        "INSERT INTO quota_accounts (
            provider, canonical_key, identity_kind, origin, display_label, plan_type,
            lifecycle, probe_health, unavailable_reason, unavailable_message,
            last_fresh_at, last_seen_at, snapshot_json, hidden, dismissed
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)
         ON CONFLICT(provider, canonical_key) DO UPDATE SET
            identity_kind = excluded.identity_kind,
            origin = excluded.origin,
            display_label = excluded.display_label,
            plan_type = COALESCE(excluded.plan_type, quota_accounts.plan_type),
            lifecycle = excluded.lifecycle,
            probe_health = excluded.probe_health,
            unavailable_reason = excluded.unavailable_reason,
            unavailable_message = excluded.unavailable_message,
            last_fresh_at = CASE
                WHEN excluded.last_fresh_at IS NULL THEN quota_accounts.last_fresh_at
                WHEN quota_accounts.last_fresh_at IS NULL
                    OR excluded.last_fresh_at >= quota_accounts.last_fresh_at
                    THEN excluded.last_fresh_at
                ELSE quota_accounts.last_fresh_at
            END,
            last_seen_at = CASE
                WHEN excluded.last_seen_at IS NULL THEN quota_accounts.last_seen_at
                WHEN quota_accounts.last_seen_at IS NULL
                    OR excluded.last_seen_at >= quota_accounts.last_seen_at
                    THEN excluded.last_seen_at
                ELSE quota_accounts.last_seen_at
            END,
            snapshot_json = CASE
                WHEN excluded.snapshot_json IS NOT NULL
                    AND (quota_accounts.last_fresh_at IS NULL
                        OR (excluded.last_fresh_at IS NOT NULL
                            AND excluded.last_fresh_at >= quota_accounts.last_fresh_at))
                    THEN excluded.snapshot_json
                ELSE quota_accounts.snapshot_json
            END",
        params![
            account.provider,
            account.canonical_key,
            account.identity_kind,
            account.origin,
            account.display_label,
            account.plan_type,
            lifecycle,
            account.probe_health,
            account.unavailable_reason,
            account.unavailable_message,
            account.last_fresh_at,
            account.last_seen_at,
            account.snapshot_json,
            account.hidden,
            account.dismissed,
        ],
    )?;
    Ok(())
}

fn apply_valid(transaction: &Transaction<'_>, valid: &ValidProbe) -> Result<()> {
    let previous_key = lane_account(transaction, &valid.lane)?;
    let fresh_at = valid.fresh.as_ref().map(|fresh| fresh.fresh_at_ms);
    let snapshot_json = valid
        .fresh
        .as_ref()
        .and_then(|fresh| fresh.snapshot_json.as_deref());
    transaction.execute(
        "INSERT INTO quota_accounts (
            provider, canonical_key, identity_kind, origin, display_label, plan_type,
            lifecycle, probe_health, unavailable_reason, unavailable_message,
            last_fresh_at, last_seen_at, snapshot_json, hidden, dismissed
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'active', 'fresh', NULL, NULL,
                   ?7, ?8, ?9, 0, 0)
         ON CONFLICT(provider, canonical_key) DO UPDATE SET
            identity_kind = excluded.identity_kind,
            origin = excluded.origin,
            display_label = excluded.display_label,
            plan_type = COALESCE(excluded.plan_type, quota_accounts.plan_type),
            lifecycle = 'active',
            probe_health = 'fresh',
            unavailable_reason = NULL,
            unavailable_message = NULL,
            last_fresh_at = CASE
                WHEN excluded.last_fresh_at IS NULL THEN quota_accounts.last_fresh_at
                WHEN quota_accounts.last_fresh_at IS NULL
                    OR excluded.last_fresh_at >= quota_accounts.last_fresh_at
                    THEN excluded.last_fresh_at
                ELSE quota_accounts.last_fresh_at
            END,
            last_seen_at = CASE
                WHEN quota_accounts.last_seen_at IS NULL
                    OR excluded.last_seen_at >= quota_accounts.last_seen_at
                    THEN excluded.last_seen_at
                ELSE quota_accounts.last_seen_at
            END,
            snapshot_json = CASE
                WHEN excluded.last_fresh_at IS NOT NULL AND excluded.snapshot_json IS NOT NULL
                    AND (quota_accounts.last_fresh_at IS NULL
                        OR excluded.last_fresh_at >= quota_accounts.last_fresh_at)
                    THEN excluded.snapshot_json
                ELSE quota_accounts.snapshot_json
            END",
        params![
            valid.lane.provider,
            valid.canonical_key,
            valid.identity_kind,
            valid.origin,
            valid.display_label,
            valid.plan_type,
            fresh_at,
            valid.observed_at_ms,
            snapshot_json,
        ],
    )?;
    if let Some(fresh) = &valid.fresh {
        insert_fresh_samples(transaction, valid, fresh)?;
    }
    upsert_lane(
        transaction,
        &valid.lane,
        LanePointer::Set(Some(&valid.canonical_key)),
        None,
        None,
        valid.observed_at_ms,
    )?;
    record_switch(
        transaction,
        &valid.lane,
        previous_key.as_deref(),
        &valid.canonical_key,
        valid.observed_at_ms,
    )?;
    Ok(())
}

fn apply_unavailable(transaction: &Transaction<'_>, unavailable: &UnavailableProbe) -> Result<()> {
    let current_key = lane_account(transaction, &unavailable.lane)?;
    upsert_lane(
        transaction,
        &unavailable.lane,
        LanePointer::Preserve,
        Some(unavailable.reason.as_str()),
        unavailable.message.as_deref(),
        unavailable.observed_at_ms,
    )?;
    if let Some(canonical_key) = current_key {
        transaction.execute(
            "UPDATE quota_accounts SET
                probe_health = 'stale', unavailable_reason = ?3, unavailable_message = ?4
             WHERE provider = ?1 AND canonical_key = ?2
               AND NOT EXISTS (
                   SELECT 1 FROM quota_lanes
                   WHERE provider = ?1 AND canonical_key = ?2 AND last_error_reason IS NULL
               )",
            params![
                unavailable.lane.provider,
                canonical_key,
                unavailable.reason,
                unavailable.message,
            ],
        )?;
    }
    Ok(())
}

fn apply_signed_out(transaction: &Transaction<'_>, signed_out: &SignedOutProbe) -> Result<()> {
    let previous_key = lane_account(transaction, &signed_out.lane)?;
    upsert_lane(
        transaction,
        &signed_out.lane,
        LanePointer::Set(None),
        Some("signed_out"),
        None,
        signed_out.observed_at_ms,
    )?;
    if let Some(from_key) = previous_key {
        transaction.execute(
            "INSERT INTO quota_transitions (
                provider, device_id, lane_id, from_key, to_key, kind, occurred_at_ms
             ) VALUES (?1, ?2, ?3, ?4, NULL, 'signed_out', ?5)",
            params![
                signed_out.lane.provider,
                signed_out.lane.device_id,
                signed_out.lane.lane_id,
                from_key,
                signed_out.observed_at_ms,
            ],
        )?;
        transaction.execute(
            "UPDATE quota_accounts SET
                lifecycle = 'signed_out', probe_health = 'stale',
                unavailable_reason = NULL, unavailable_message = NULL
             WHERE provider = ?1 AND canonical_key = ?2
               AND NOT EXISTS (
                   SELECT 1 FROM quota_lanes
                   WHERE provider = ?1 AND canonical_key = ?2
               )",
            params![signed_out.lane.provider, from_key],
        )?;
    }
    Ok(())
}

#[derive(Clone, Copy)]
enum LanePointer<'a> {
    Preserve,
    Set(Option<&'a str>),
}

fn upsert_lane(
    transaction: &Transaction<'_>,
    lane: &LaneId,
    pointer: LanePointer<'_>,
    error_reason: Option<&str>,
    error_message: Option<&str>,
    observed_at_ms: i64,
) -> Result<()> {
    if let LanePointer::Set(canonical_key @ Some(_)) = pointer {
        transaction.execute(
            "INSERT INTO quota_lanes (
                provider, device_id, lane_id, canonical_key, last_error_reason,
                last_error_message, updated_at_ms
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(provider, device_id, lane_id) DO UPDATE SET
                canonical_key = excluded.canonical_key,
                last_error_reason = excluded.last_error_reason,
                last_error_message = excluded.last_error_message,
                updated_at_ms = excluded.updated_at_ms",
            params![
                lane.provider,
                lane.device_id,
                lane.lane_id,
                canonical_key,
                error_reason,
                error_message,
                observed_at_ms,
            ],
        )?;
    } else if matches!(pointer, LanePointer::Set(None)) {
        transaction.execute(
            "INSERT INTO quota_lanes (
                provider, device_id, lane_id, canonical_key, last_error_reason,
                last_error_message, updated_at_ms
             ) VALUES (?1, ?2, ?3, NULL, ?4, ?5, ?6)
             ON CONFLICT(provider, device_id, lane_id) DO UPDATE SET
                canonical_key = NULL,
                last_error_reason = excluded.last_error_reason,
                last_error_message = excluded.last_error_message,
                updated_at_ms = excluded.updated_at_ms",
            params![
                lane.provider,
                lane.device_id,
                lane.lane_id,
                error_reason,
                error_message,
                observed_at_ms,
            ],
        )?;
    } else {
        transaction.execute(
            "INSERT INTO quota_lanes (
                provider, device_id, lane_id, canonical_key, last_error_reason,
                last_error_message, updated_at_ms
             ) VALUES (?1, ?2, ?3, NULL, ?4, ?5, ?6)
             ON CONFLICT(provider, device_id, lane_id) DO UPDATE SET
                last_error_reason = excluded.last_error_reason,
                last_error_message = excluded.last_error_message,
                updated_at_ms = excluded.updated_at_ms",
            params![
                lane.provider,
                lane.device_id,
                lane.lane_id,
                error_reason,
                error_message,
                observed_at_ms,
            ],
        )?;
    }
    Ok(())
}

fn record_switch(
    transaction: &Transaction<'_>,
    lane: &LaneId,
    previous_key: Option<&str>,
    new_key: &str,
    observed_at_ms: i64,
) -> Result<()> {
    let Some(from_key) = previous_key.filter(|key| *key != new_key) else {
        return Ok(());
    };
    transaction.execute(
        "INSERT INTO quota_transitions (
            provider, device_id, lane_id, from_key, to_key, kind, occurred_at_ms
         ) VALUES (?1, ?2, ?3, ?4, ?5, 'switch', ?6)",
        params![
            lane.provider,
            lane.device_id,
            lane.lane_id,
            from_key,
            new_key,
            observed_at_ms,
        ],
    )?;
    transaction.execute(
        "UPDATE quota_accounts SET
            lifecycle = 'switched', probe_health = 'stale',
            unavailable_reason = NULL, unavailable_message = NULL
         WHERE provider = ?1 AND canonical_key = ?2
           AND NOT EXISTS (
               SELECT 1 FROM quota_lanes WHERE provider = ?1 AND canonical_key = ?2
           )",
        params![lane.provider, from_key],
    )?;
    Ok(())
}

fn insert_sample(transaction: &Transaction<'_>, sample: &SampleRecord) -> Result<usize> {
    Ok(transaction.execute(
        INSERT_SAMPLE,
        params![
            sample.provider,
            sample.canonical_key,
            sample.device_id,
            sample.window_key,
            sample.used_percent,
            sample.resets_at,
            sample.plan_type,
            sample.capture_source,
            sample.sampled_at_ms,
            sample.source,
            sample.identity_kind,
        ],
    )?)
}

fn insert_quarantine(transaction: &Transaction<'_>, quarantined: &QuarantineRecord) -> Result<()> {
    let sample = &quarantined.sample;
    transaction.execute(
        INSERT_QUARANTINE,
        params![
            sample.provider,
            sample.canonical_key,
            sample.device_id,
            sample.window_key,
            sample.used_percent,
            sample.resets_at,
            sample.plan_type,
            sample.capture_source,
            sample.sampled_at_ms,
            sample.source,
            sample.identity_kind,
            quarantined.reason,
        ],
    )?;
    Ok(())
}

fn account_from_row(row: &Row<'_>) -> rusqlite::Result<AccountRecord> {
    Ok(AccountRecord {
        provider: row.get("provider")?,
        canonical_key: row.get("canonical_key")?,
        identity_kind: row.get("identity_kind")?,
        origin: row.get("origin")?,
        display_label: row.get("display_label")?,
        plan_type: row.get("plan_type")?,
        lifecycle: row.get("lifecycle")?,
        probe_health: row.get("probe_health")?,
        unavailable_reason: row.get("unavailable_reason")?,
        unavailable_message: row.get("unavailable_message")?,
        last_fresh_at: row.get("last_fresh_at")?,
        last_seen_at: row.get("last_seen_at")?,
        snapshot_json: row.get("snapshot_json")?,
        hidden: row.get("hidden")?,
        dismissed: row.get("dismissed")?,
    })
}

fn sample_from_row(row: &Row<'_>) -> rusqlite::Result<SampleRecord> {
    Ok(SampleRecord {
        provider: row.get("provider")?,
        canonical_key: row.get("canonical_key")?,
        device_id: row.get("device_id")?,
        window_key: row.get("window_key")?,
        used_percent: row.get("used_percent")?,
        resets_at: row.get("resets_at")?,
        plan_type: row.get("plan_type")?,
        capture_source: row.get("capture_source")?,
        sampled_at_ms: row.get("sampled_at_ms")?,
        source: row.get("source")?,
        identity_kind: row.get("identity_kind")?,
    })
}

fn lane_from_row(row: &Row<'_>) -> rusqlite::Result<LaneRecord> {
    Ok(LaneRecord {
        lane: LaneId {
            provider: row.get("provider")?,
            device_id: row.get("device_id")?,
            lane_id: row.get("lane_id")?,
        },
        canonical_key: row.get("canonical_key")?,
        last_error_reason: row.get("last_error_reason")?,
        last_error_message: row.get("last_error_message")?,
        updated_at_ms: row.get("updated_at_ms")?,
    })
}

fn transition_from_row(row: &Row<'_>) -> rusqlite::Result<TransitionRecord> {
    Ok(TransitionRecord {
        id: row.get("id")?,
        lane: LaneId {
            provider: row.get("provider")?,
            device_id: row.get("device_id")?,
            lane_id: row.get("lane_id")?,
        },
        from_key: row.get("from_key")?,
        to_key: row.get("to_key")?,
        kind: row.get("kind")?,
        occurred_at_ms: row.get("occurred_at_ms")?,
    })
}

#[cfg(test)]
mod tests;
