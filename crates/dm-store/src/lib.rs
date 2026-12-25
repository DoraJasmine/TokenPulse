//! Isolated SQLite storage and read-only access to the old usage table.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fmt::{self, Write};
use std::fs::{self, File, OpenOptions};
use std::ops::{Deref, DerefMut};
use std::path::{Path, PathBuf};
use std::str::FromStr;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;

use anyhow::{Context, Result, ensure};
use dm_core::{
    CheckpointUpdate, IndexedSession, PriceSettings, Pricer, Quote, Record, RecordMetadata,
    ScanCheckpoint, Tokens, Tool, ToolEvent, UsageRow,
};
use fs2::FileExt;
use rusqlite::types::{Value, ValueRef};
use rusqlite::{
    Connection, OpenFlags, OptionalExtension, Row, Transaction, TransactionBehavior, params,
    params_from_iter,
};
use serde::{Serialize, Serializer};

mod delta;
pub mod desktop_host;
pub mod quota_db;
mod quota_usage;
mod sessions;
pub use desktop_host::{HostPreviewEntry, HostPreviewPage, HostPreviewTarget, HostSessionLink};
pub use sessions::{
    SessionHierarchyFilter, SessionListFilter, SessionListItem, SessionListPage, SessionUsage,
};

#[cfg(test)]
mod tests;

const APPLICATION_ID: i32 = 0x444D_5257;
const LEDGER_FILENAME: &str = "usage.sqlite3";
const SCHEMA_V1: &str = "
CREATE TABLE usage_records (
  id INTEGER PRIMARY KEY,
  tool TEXT NOT NULL,
  time INTEGER NOT NULL,
  day TEXT NOT NULL,
  workspace_key TEXT NOT NULL,
  workspace_name TEXT,
  model TEXT,
  model_display TEXT,
  model_resolved TEXT,
  rate_key TEXT,
  i INTEGER NOT NULL,
  o INTEGER NOT NULL,
  cr INTEGER NOT NULL,
  cc INTEGER NOT NULL,
  cs INTEGER,
  cl INTEGER,
  req INTEGER NOT NULL,
  session TEXT,
  native_id TEXT
);
CREATE INDEX idx_usage_day ON usage_records(tool, day);
CREATE INDEX idx_usage_time ON usage_records(tool, time);
CREATE TABLE event_counts (
  tool TEXT NOT NULL,
  day TEXT NOT NULL,
  name TEXT NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (tool, day, name)
);";

const COLLECTOR_CACHE_V2: &str = "
CREATE TABLE scan_state (
  tool TEXT PRIMARY KEY NOT NULL,
  identity BLOB NOT NULL
);
CREATE TABLE scan_files (
  tool TEXT NOT NULL REFERENCES scan_state(tool) ON DELETE CASCADE,
  path BLOB NOT NULL,
  payload BLOB NOT NULL,
  PRIMARY KEY (tool, path)
) WITHOUT ROWID;";

const RECORD_METADATA_V3: &str = "
ALTER TABLE usage_records ADD COLUMN device TEXT DEFAULT 'local';
ALTER TABLE usage_records ADD COLUMN model_provider TEXT;
ALTER TABLE usage_records ADD COLUMN latency_ms INTEGER;
ALTER TABLE usage_records ADD COLUMN first_token_ms INTEGER;
ALTER TABLE usage_records ADD COLUMN duration_ms INTEGER;
ALTER TABLE usage_records ADD COLUMN ttft_approx INTEGER NOT NULL DEFAULT 0;
ALTER TABLE usage_records ADD COLUMN credits REAL NOT NULL DEFAULT 0;
ALTER TABLE usage_records ADD COLUMN est_req INTEGER NOT NULL DEFAULT 0;
ALTER TABLE usage_records ADD COLUMN cost_estimated INTEGER NOT NULL DEFAULT 0;
CREATE INDEX idx_usage_workspace_day ON usage_records(workspace_key, day);
CREATE INDEX idx_usage_session ON usage_records(tool, session) WHERE session IS NOT NULL;";

const KEYED_USAGE_V4: &str = "
ALTER TABLE usage_records ADD COLUMN record_key BLOB;
ALTER TABLE usage_records ADD COLUMN latency_approx INTEGER NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX idx_usage_record_key ON usage_records(tool, record_key);
DELETE FROM scan_state;";

// Keep the summary's group order and the streaming index in sync. Unknown rates
// and inconsistent cache splits still need per-request pricing. Credit-funded
// rows must not suppress the price of cash-funded rows in the same group.
macro_rules! usage_group {
    () => {
        "tool, day, model, model_display, model_resolved, workspace_key, workspace_name, rate_key,
         CASE WHEN rate_key IS NULL OR COALESCE(cs, 0) + COALESCE(cl, 0) > cc THEN id END"
    };
    (credits) => {
        concat!(usage_group!(), ", credits > 0")
    };
}

const USAGE_GROUP_V6: &str = concat!(
    "DROP INDEX idx_usage_day;
     CREATE INDEX idx_usage_day ON usage_records(",
    usage_group!(credits),
    ");"
);

const ROLLUPS_V7: &str = "
CREATE TABLE usage_daily_rollups (
  id INTEGER PRIMARY KEY,
  device TEXT NOT NULL DEFAULT 'local',
  day TEXT NOT NULL,
  tool TEXT NOT NULL,
  min_time INTEGER NOT NULL,
  max_time INTEGER NOT NULL,
  workspace_key TEXT NOT NULL,
  workspace_name TEXT,
  model TEXT,
  model_display TEXT,
  model_resolved TEXT,
  rate_key TEXT,
  has_credits INTEGER NOT NULL DEFAULT 0,
  anomaly_row_id INTEGER NOT NULL DEFAULT 0,
  req INTEGER NOT NULL,
  i INTEGER NOT NULL,
  o INTEGER NOT NULL,
  cr INTEGER NOT NULL,
  cc INTEGER NOT NULL,
  cs INTEGER,
  cl INTEGER,
  credits REAL NOT NULL DEFAULT 0.0
);
CREATE INDEX idx_rollups_tool_day ON usage_daily_rollups(tool, day);
CREATE INDEX idx_rollups_day_tool ON usage_daily_rollups(day, tool);
CREATE INDEX idx_rollups_workspace_day ON usage_daily_rollups(workspace_key, day);
INSERT INTO usage_daily_rollups (
  device, day, tool, min_time, max_time, workspace_key, workspace_name,
  model, model_display, model_resolved, rate_key, has_credits, anomaly_row_id,
  req, i, o, cr, cc, cs, cl, credits
)
SELECT
  COALESCE(device, 'local'), day, tool, MIN(time), MAX(time), workspace_key, workspace_name,
  model, model_display, model_resolved, rate_key,
  CASE WHEN credits > 0 THEN 1 ELSE 0 END,
  COALESCE(CASE WHEN rate_key IS NULL OR COALESCE(cs, 0) + COALESCE(cl, 0) > cc THEN id END, 0),
  SUM(req), SUM(i), SUM(o), SUM(cr), SUM(cc), SUM(cs), SUM(cl), COALESCE(SUM(credits), 0.0)
FROM usage_records
GROUP BY
  COALESCE(device, 'local'), tool, day, model, model_display, model_resolved,
  workspace_key, workspace_name, rate_key,
  CASE WHEN rate_key IS NULL OR COALESCE(cs, 0) + COALESCE(cl, 0) > cc THEN id END,
  CASE WHEN credits > 0 THEN 1 ELSE 0 END;";

macro_rules! effective_gen_ms_sql {
    () => {
        "CASE \
           WHEN duration_ms > 0 THEN duration_ms \
           WHEN latency_ms > 0 AND first_token_ms > 0 AND latency_ms > first_token_ms THEN latency_ms - first_token_ms \
           WHEN latency_ms > 0 THEN latency_ms \
           ELSE NULL \
         END"
    };
}

// Keep the inclusion predicate in sync with dm_core::speed_contribution.
macro_rules! speed_predicate_sql {
    () => {
        concat!(
            "o >= 100 AND (",
            effective_gen_ms_sql!(),
            ") >= 250 AND o <= (",
            effective_gen_ms_sql!(),
            ")"
        )
    };
}

macro_rules! speed_output_sum_sql {
    () => {
        concat!(
            "COALESCE(SUM(CASE WHEN ",
            speed_predicate_sql!(),
            " THEN o ELSE 0 END), 0)"
        )
    };
}

macro_rules! speed_duration_sum_sql {
    () => {
        concat!(
            "COALESCE(SUM(CASE WHEN ",
            speed_predicate_sql!(),
            " THEN (",
            effective_gen_ms_sql!(),
            ") ELSE 0 END), 0)"
        )
    };
}

const SPEED_AND_EFFORT_V9: &str = concat!(
    "ALTER TABLE usage_records ADD COLUMN reasoning_effort TEXT;
     ALTER TABLE usage_daily_rollups ADD COLUMN speed_output INTEGER NOT NULL DEFAULT 0;
     ALTER TABLE usage_daily_rollups ADD COLUMN speed_duration_ms INTEGER NOT NULL DEFAULT 0;
     DELETE FROM usage_daily_rollups;
     INSERT INTO usage_daily_rollups (
       device, day, tool, min_time, max_time, workspace_key, workspace_name,
       model, model_display, model_resolved, rate_key, has_credits, anomaly_row_id,
       req, i, o, cr, cc, cs, cl, credits, speed_output, speed_duration_ms
     )
     SELECT
       COALESCE(device, 'local'), day, tool, MIN(time), MAX(time), workspace_key, workspace_name,
       model, model_display, model_resolved, rate_key,
       CASE WHEN credits > 0 THEN 1 ELSE 0 END,
       COALESCE(CASE WHEN rate_key IS NULL OR COALESCE(cs, 0) + COALESCE(cl, 0) > cc THEN id END, 0),
       SUM(req), SUM(i), SUM(o), SUM(cr), SUM(cc), SUM(cs), SUM(cl), COALESCE(SUM(credits), 0.0), ",
    speed_output_sum_sql!(),
    ", ",
    speed_duration_sum_sql!(),
    " FROM usage_records
      GROUP BY
        COALESCE(device, 'local'), tool, day, model, model_display, model_resolved,
        workspace_key, workspace_name, rate_key,
        CASE WHEN rate_key IS NULL OR COALESCE(cs, 0) + COALESCE(cl, 0) > cc THEN id END,
        CASE WHEN credits > 0 THEN 1 ELSE 0 END;"
);

// Keep the inclusion predicate in sync with dm_core::ttft_contribution.
macro_rules! ttft_aggregate_sql {
    ($value:literal) => {
        concat!(
            "SUM(CASE WHEN est_req = 0 AND req = 1 AND first_token_ms BETWEEN 1 AND 600000 THEN ",
            $value,
            " ELSE 0 END)"
        )
    };
}

macro_rules! ttft_sum_sql {
    () => {
        ttft_aggregate_sql!("first_token_ms")
    };
}

macro_rules! ttft_count_sql {
    () => {
        ttft_aggregate_sql!("1")
    };
}

macro_rules! ttft_approx_count_sql {
    () => {
        ttft_aggregate_sql!("ttft_approx")
    };
}

// The V12/V15/V16 migrations run before V18 adds `tool_instance`.
macro_rules! insert_rollups_sql_pre_v18 {
    ($predicate:literal) => {
        concat!(
            "INSERT INTO usage_daily_rollups (
               device, day, tool, min_time, max_time, workspace_key, workspace_name,
               model, model_display, model_resolved, rate_key, has_credits, anomaly_row_id,
               req, i, o, cr, cc, cs, cl, credits, speed_output, speed_duration_ms,
               ttft_sum_ms, ttft_count, ttft_approx_count
             )
             SELECT
               COALESCE(device, 'local'), day, tool, MIN(time), MAX(time), workspace_key, workspace_name,
               model, model_display, model_resolved, rate_key,
               CASE WHEN credits > 0 THEN 1 ELSE 0 END,
               COALESCE(CASE WHEN rate_key IS NULL OR COALESCE(cs, 0) + COALESCE(cl, 0) > cc THEN id END, 0),
               SUM(req), SUM(i), SUM(o), SUM(cr), SUM(cc), SUM(cs), SUM(cl), COALESCE(SUM(credits), 0.0), ",
            speed_output_sum_sql!(),
            ", ",
            speed_duration_sum_sql!(),
            ", ",
            ttft_sum_sql!(),
            ", ",
            ttft_count_sql!(),
            ", ",
            ttft_approx_count_sql!(),
            " FROM usage_records ",
            $predicate,
            " GROUP BY
                COALESCE(device, 'local'), tool, day, model, model_display, model_resolved,
                workspace_key, workspace_name, rate_key,
                CASE WHEN rate_key IS NULL OR COALESCE(cs, 0) + COALESCE(cl, 0) > cc THEN id END,
                CASE WHEN credits > 0 THEN 1 ELSE 0 END"
        )
    };
}

// The V18 backfill and dirty-day refresh must produce identical buckets.
macro_rules! insert_rollups_sql {
    ($predicate:literal) => {
        concat!(
            "INSERT INTO usage_daily_rollups (
               device, day, tool, tool_instance, min_time, max_time, workspace_key, workspace_name,
               model, model_display, model_resolved, rate_key, has_credits, anomaly_row_id,
               req, i, o, cr, cc, cs, cl, credits, speed_output, speed_duration_ms,
               ttft_sum_ms, ttft_count, ttft_approx_count
             )
             SELECT
               COALESCE(device, 'local'), day, tool, COALESCE(tool_instance, ''), MIN(time), MAX(time), workspace_key, workspace_name,
               model, model_display, model_resolved, rate_key,
               CASE WHEN credits > 0 THEN 1 ELSE 0 END,
               COALESCE(CASE WHEN rate_key IS NULL OR COALESCE(cs, 0) + COALESCE(cl, 0) > cc THEN id END, 0),
               SUM(req), SUM(i), SUM(o), SUM(cr), SUM(cc), SUM(cs), SUM(cl), COALESCE(SUM(credits), 0.0), ",
            speed_output_sum_sql!(),
            ", ",
            speed_duration_sum_sql!(),
            ", ",
            ttft_sum_sql!(),
            ", ",
            ttft_count_sql!(),
            ", ",
            ttft_approx_count_sql!(),
            " FROM usage_records ",
            $predicate,
            " GROUP BY
                COALESCE(device, 'local'), tool, COALESCE(tool_instance, ''), day, model, model_display, model_resolved,
                workspace_key, workspace_name, rate_key,
                CASE WHEN rate_key IS NULL OR COALESCE(cs, 0) + COALESCE(cl, 0) > cc THEN id END,
                CASE WHEN credits > 0 THEN 1 ELSE 0 END"
        )
    };
}

const TTFT_ROLLUP_V12: &str = concat!(
    "ALTER TABLE usage_daily_rollups ADD COLUMN ttft_sum_ms INTEGER NOT NULL DEFAULT 0;
     ALTER TABLE usage_daily_rollups ADD COLUMN ttft_count INTEGER NOT NULL DEFAULT 0;
     ALTER TABLE usage_daily_rollups ADD COLUMN ttft_approx_count INTEGER NOT NULL DEFAULT 0;
     DELETE FROM usage_daily_rollups;",
    insert_rollups_sql_pre_v18!(""),
    ";"
);

// The existing (time DESC, id DESC) and (tool, time) indexes already cover
// request pagination. This partial index serves the dashboard's distinct
// session counts without pulling full request rows for each tool/day.
const READ_INDEXES_V13: &str = "
CREATE INDEX idx_usage_day_sessions ON usage_records(
    tool, day, COALESCE(NULLIF(session_id, ''), NULLIF(session, ''))
) WHERE COALESCE(NULLIF(session_id, ''), NULLIF(session, '')) IS NOT NULL;
CREATE INDEX idx_rollups_device ON usage_daily_rollups(device);
CREATE INDEX idx_session_native_id ON session_index(tool, session_id);
CREATE INDEX idx_session_updated ON session_index(
    COALESCE(updated_at,created_at,0) DESC, tool, session_id, scope
);
CREATE INDEX idx_session_links_parent ON session_links(host_session_id);";

const SPEED_ROLLUP_V15: &str = concat!(
    "DELETE FROM usage_daily_rollups;",
    insert_rollups_sql_pre_v18!(""),
    ";"
);

const SPEED_ROLLUP_V16: &str = concat!(
    "DELETE FROM usage_daily_rollups;",
    insert_rollups_sql_pre_v18!(""),
    ";"
);

const SESSION_PARENT_INDEX_V17: &str = "
CREATE INDEX IF NOT EXISTS idx_session_parent ON session_index(parent_session_id, tool, scope)
WHERE parent_session_id IS NOT NULL AND TRIM(parent_session_id) != '';
CREATE INDEX IF NOT EXISTS idx_session_links_parent_host ON session_links(host_instance_id, parent_host_session_id)
WHERE parent_host_session_id IS NOT NULL AND TRIM(parent_host_session_id) != '';";

const TOOL_INSTANCE_V18: &str = "
ALTER TABLE usage_records ADD COLUMN tool_instance TEXT NOT NULL DEFAULT '';
ALTER TABLE usage_daily_rollups ADD COLUMN tool_instance TEXT NOT NULL DEFAULT '';
ALTER TABLE session_index ADD COLUMN tool_instance TEXT NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS idx_usage_tool_instance_day ON usage_records(tool, tool_instance, day);
CREATE INDEX IF NOT EXISTS idx_rollups_tool_instance_day ON usage_daily_rollups(tool, tool_instance, day);
DROP VIEW IF EXISTS visible_sessions;
CREATE VIEW visible_sessions AS
    SELECT s.* FROM session_index s WHERE NOT EXISTS (
        SELECT 1 FROM session_aliases a
        WHERE a.tool=s.tool AND a.alias_scope=s.scope AND a.session_id=s.session_id
    );";

const MIGRATIONS: &[&str] = &[
    SCHEMA_V1,
    COLLECTOR_CACHE_V2,
    RECORD_METADATA_V3,
    KEYED_USAGE_V4,
    sessions::MIGRATION,
    USAGE_GROUP_V6,
    ROLLUPS_V7,
    delta::MIGRATION,
    SPEED_AND_EFFORT_V9,
    sessions::SESSION_IDENTITIES_V10,
    sessions::SESSION_LINKS_V11,
    TTFT_ROLLUP_V12,
    READ_INDEXES_V13,
    sessions::SESSION_LINKS_ARCHIVED_V14,
    SPEED_ROLLUP_V15,
    SPEED_ROLLUP_V16,
    SESSION_PARENT_INDEX_V17,
    TOOL_INSTANCE_V18,
];

const READER_POOL_CAPACITY: usize = 2;

/// The writer owns a per-directory lock for the lifespan of the scanner.
pub struct Writer {
    connection: Connection,
    _lock: File,
}

/// A handle to a database backed by a small pool of read-only SQLite connections.
#[derive(Clone)]
#[expect(
    clippy::struct_excessive_bools,
    reason = "cached read-only SQLite schema capability flags"
)]
pub struct Reader {
    path: PathBuf,
    record_columns: Arc<str>,
    has_time_index: bool,
    has_credits: bool,
    has_device: bool,
    has_tool_instance: bool,
    has_session_identity: bool,
    has_rollups: bool,
    has_rollup_speed: bool,
    has_rollup_ttft: bool,
    has_timing: bool,
    pool: Arc<Mutex<Vec<Connection>>>,
}

pub(crate) struct PooledConnection {
    pool: Arc<Mutex<Vec<Connection>>>,
    connection: Option<Connection>,
}

impl Deref for PooledConnection {
    type Target = Connection;

    fn deref(&self) -> &Self::Target {
        self.connection
            .as_ref()
            .expect("pooled connection is present until drop")
    }
}

impl DerefMut for PooledConnection {
    fn deref_mut(&mut self) -> &mut Self::Target {
        self.connection
            .as_mut()
            .expect("pooled connection is present until drop")
    }
}

impl Drop for PooledConnection {
    fn drop(&mut self) {
        let Some(connection) = self.connection.take() else {
            return;
        };
        if let Ok(mut pool) = self.pool.lock() {
            if pool.len() < READER_POOL_CAPACITY {
                pool.push(connection);
            }
        }
    }
}

fn configure_writer(connection: &Connection) -> rusqlite::Result<()> {
    connection.busy_timeout(Duration::from_secs(5))?;
    connection.execute_batch(
        "PRAGMA foreign_keys = ON;
         PRAGMA journal_mode = WAL;
         PRAGMA synchronous = NORMAL;
         PRAGMA temp_store = MEMORY;
         PRAGMA cache_size = -8192;",
    )
}

fn configure_reader(connection: &Connection) -> rusqlite::Result<()> {
    connection.busy_timeout(Duration::from_secs(5))?;
    connection.execute_batch(
        "PRAGMA query_only = ON;
         PRAGMA temp_store = MEMORY;
         PRAGMA cache_size = -4096;",
    )
}

impl Writer {
    /// Open an isolated rewrite database and acquire the exclusive writer lock.
    ///
    /// # Errors
    ///
    /// Returns an error for an occupied directory, incompatible database, or SQLite failure.
    pub fn open(directory: &Path) -> Result<(Self, Reader)> {
        fs::create_dir_all(directory)?;
        let lock = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(directory.join("usage.lock"))?;
        FileExt::try_lock_exclusive(&lock).context("usage directory is already in use")?;
        let ledger_path = directory.join(LEDGER_FILENAME);
        let is_new = !ledger_path.exists();
        let mut connection = Connection::open(&ledger_path)?;
        connection.busy_timeout(Duration::from_secs(5))?;
        let (application, version) = ledger_identity(&connection)?;
        if application != APPLICATION_ID {
            let tables: i64 = connection.query_row(
                "SELECT COUNT(*) FROM sqlite_schema WHERE type = 'table'",
                [],
                |row| row.get(0),
            )?;
            ensure!(
                application == 0 && version == 0 && tables == 0,
                "usage database belongs to a different application"
            );
            if is_new || tables == 0 {
                connection.pragma_update(None, "auto_vacuum", "INCREMENTAL")?;
            }
        }
        let applied =
            usize::try_from(version).context("invalid rewrite database schema version")?;
        ensure!(
            applied <= MIGRATIONS.len(),
            "unsupported rewrite database schema"
        );
        ensure!(
            application != APPLICATION_ID || applied > 0,
            "invalid rewrite database schema"
        );
        configure_writer(&connection)?;
        if applied < MIGRATIONS.len() {
            let transaction =
                connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
            for (index, sql) in MIGRATIONS.iter().enumerate().skip(applied) {
                transaction.execute_batch(sql)?;
                if index + 1 == 10 {
                    sessions::backfill_aliases(&transaction)?;
                } else if index + 1 == 18 {
                    backfill_tool_instances(&transaction)?;
                }
                transaction.pragma_update(None, "user_version", index + 1)?;
            }
            transaction.pragma_update(None, "application_id", APPLICATION_ID)?;
            transaction.commit()?;
        }
        let reader = Reader::from_schema(ledger_path, &connection, false)?;
        Ok((
            Self {
                connection,
                _lock: lock,
            },
            reader,
        ))
    }

    /// Read the file cache last committed with a provider's usage.
    ///
    /// # Errors
    ///
    /// Returns an error if SQLite cannot read the cached state.
    pub fn checkpoint(&self, tool: Tool) -> Result<Option<ScanCheckpoint>> {
        let identity = self
            .connection
            .query_row(
                "SELECT identity FROM scan_state WHERE tool = ?",
                [tool.id()],
                |row| row.get(0),
            )
            .optional()?;
        let Some(identity) = identity else {
            return Ok(None);
        };
        let files = self
            .connection
            .prepare("SELECT path, payload FROM scan_files WHERE tool = ?")?
            .query_map([tool.id()], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<rusqlite::Result<_>>()?;
        Ok(Some(ScanCheckpoint { identity, files }))
    }

    /// Reconcile a full provider snapshot and commit its file cache in the same transaction.
    ///
    /// Returns `true` only if usage or event rows changed. Session metadata and
    /// the file checkpoint are committed even if the usage revision is unchanged.
    ///
    /// # Errors
    ///
    /// Returns a SQLite error if the snapshot cannot be committed.
    pub fn sync(
        &mut self,
        tool: Tool,
        rows: &[UsageRow],
        events: &[ToolEvent],
        sessions: &[IndexedSession],
        checkpoint: &CheckpointUpdate,
    ) -> Result<bool> {
        let tool = tool.id();
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut changed = sync_usage(&transaction, tool, rows)?;
        changed |= sync_events(&transaction, tool, events)?;
        sessions::sync(&transaction, tool, sessions)?;
        {
            transaction.execute(
                "INSERT INTO scan_state(tool, identity) VALUES (?, ?)
                 ON CONFLICT(tool) DO UPDATE SET identity = excluded.identity
                 WHERE identity IS NOT excluded.identity",
                params![tool, checkpoint.identity],
            )?;
            if checkpoint.reset {
                transaction.execute("DELETE FROM scan_files WHERE tool = ?", [tool])?;
            } else if !checkpoint.removed.is_empty() {
                let mut delete =
                    transaction.prepare("DELETE FROM scan_files WHERE tool = ? AND path = ?")?;
                for path in &checkpoint.removed {
                    delete.execute(params![tool, path])?;
                }
            }
            if !checkpoint.changed.is_empty() {
                let mut cache = transaction.prepare_cached(
                    "INSERT INTO scan_files(tool, path, payload) VALUES (?, ?, ?)
                     ON CONFLICT(tool, path) DO UPDATE SET payload = excluded.payload",
                )?;
                for (path, payload) in &checkpoint.changed {
                    cache.execute(params![tool, path, payload])?;
                }
            }
        }
        transaction.commit()?;
        Ok(changed)
    }

    /// Synchronize explicit external desktop host metadata links into `session_links`.
    ///
    /// # Errors
    ///
    /// Returns a SQLite error if the transaction fails.
    pub fn sync_desktop_host_links(&mut self, links: &[HostSessionLink]) -> Result<bool> {
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let changed = sessions::sync_desktop_host_links(&transaction, links)?;
        transaction.commit()?;
        Ok(changed)
    }

    /// Scan local external desktop host state directories and refresh `session_links` when modified.
    ///
    /// # Errors
    ///
    /// Returns an error if scanning or writing metadata links fails.
    pub fn refresh_desktop_host_links(&mut self) -> Result<bool> {
        let dirs = desktop_host::discover_state_dirs();
        let omp_handles = desktop_host::load_omp_acp_handles();
        let mut all_links = Vec::new();
        for dir in &dirs {
            if let Ok(links) = desktop_host::scan_state_dir(dir, &omp_handles) {
                all_links.extend(links);
            }
        }
        self.sync_desktop_host_links(&all_links)
    }
}

#[expect(
    clippy::too_many_lines,
    reason = "Upsert statement binds all 33 usage_records columns atomically"
)]
fn sync_usage(transaction: &Transaction<'_>, tool: &str, rows: &[UsageRow]) -> Result<bool> {
    static UPSERT: LazyLock<String> = LazyLock::new(|| {
        let fields = concat!(
            "time,day,workspace_key,workspace_name,model,model_display,model_resolved,rate_key,",
            "i,o,cr,cc,cs,cl,req,session,native_id,device,tool_instance,model_provider,reasoning_effort,latency_ms,",
            "first_token_ms,duration_ms,ttft_approx,credits,est_req,cost_estimated,latency_approx",
            ",session_scope,session_id",
        );
        let incoming = fields
            .split(',')
            .map(|field| format!("excluded.{field}"))
            .collect::<Vec<_>>()
            .join(",");
        let params = vec!["?"; fields.split(',').count() + 2].join(",");
        format!(
            "INSERT INTO usage_records (tool,record_key,{fields}) VALUES ({params})
             ON CONFLICT(tool,record_key) DO UPDATE SET ({fields}) = ({incoming})
             WHERE ({fields}) IS NOT ({incoming})"
        )
    });
    let keys: HashSet<_> = rows.iter().map(|row| row.key.as_slice()).collect();
    ensure!(
        keys.len() == rows.len(),
        "duplicate usage record key for {tool}"
    );
    let (mut existing, mut stale_ids, mut dirty_days) = existing_usage_days(transaction, tool)?;
    let mut upsert = transaction.prepare_cached(&UPSERT)?;
    let price_settings = PriceSettings::default();
    let mut pricer = Pricer::new(&price_settings);
    let mut changed = false;
    for UsageRow {
        key,
        record,
        session_key,
    } in rows
    {
        let tokens = record.tokens;
        let metadata = &record.metadata;
        let device = metadata.device.as_deref().unwrap_or("local");
        let tool_instance = metadata
            .tool_instance
            .as_deref()
            .filter(|s| dm_core::is_valid_kettu_slug(s))
            .or_else(|| {
                session_key
                    .as_ref()
                    .and_then(|sk| std::str::from_utf8(&sk.scope).ok())
                    .and_then(dm_core::kettu_slug_from_path)
            })
            .unwrap_or("");
        let previous = existing.remove(key.as_slice());
        let affected = upsert.execute(params![
            tool,
            key,
            record.time,
            record.day,
            record.workspace_key,
            record.workspace_name,
            record.model,
            record.model_display,
            record.model_resolved,
            pricer.rate_key(record),
            tokens.input_other,
            tokens.output,
            tokens.input_cache_read,
            tokens.input_cache_creation,
            record.cache_creation_short,
            record.cache_creation_long,
            record.requests,
            record.session,
            record.native_id,
            device,
            tool_instance,
            metadata.model_provider,
            metadata.reasoning_effort,
            metadata.latency_ms,
            metadata.first_token_ms,
            metadata.duration_ms,
            metadata.ttft_approx,
            metadata.credits,
            metadata.estimated_requests,
            metadata.cost_estimated,
            metadata.latency_approx,
            session_key.as_ref().map(|key| key.scope.as_slice()),
            session_key.as_ref().map(|key| key.id.as_str()),
        ])? != 0;
        if affected {
            changed = true;
            dirty_days.insert((device.to_owned(), record.day.clone()));
            if let Some((_, old_device, old_day)) = previous {
                dirty_days.insert((old_device, old_day));
            }
        }
    }
    for (_, (id, old_device, old_day)) in existing {
        stale_ids.push(id);
        dirty_days.insert((old_device, old_day));
    }
    if !stale_ids.is_empty() {
        let mut delete = transaction.prepare_cached("DELETE FROM usage_records WHERE id = ?")?;
        for id in stale_ids {
            changed |= delete.execute([id])? != 0;
        }
    }
    if !dirty_days.is_empty() {
        refresh_rollups(transaction, tool, &dirty_days)?;
    }
    Ok(changed)
}

type ExistingUsageDays = (
    HashMap<Vec<u8>, (i64, String, String)>,
    Vec<i64>,
    BTreeSet<(String, String)>,
);

fn existing_usage_days(
    transaction: &Transaction<'_>,
    tool: &str,
) -> rusqlite::Result<ExistingUsageDays> {
    let mut existing = HashMap::new();
    let mut stale_ids = Vec::new();
    let mut dirty_days = BTreeSet::new();
    let mut select = transaction.prepare_cached(
        "SELECT id, record_key, COALESCE(device, 'local'), day
         FROM usage_records WHERE tool = ?",
    )?;
    let mut existing_rows = select.query([tool])?;
    while let Some(row) = existing_rows.next()? {
        let id: i64 = row.get(0)?;
        let device: String = row.get(2)?;
        let day: String = row.get(3)?;
        match row.get_ref(1)? {
            ValueRef::Null => {
                stale_ids.push(id);
                dirty_days.insert((device, day));
            }
            key => {
                existing.insert(key.as_blob()?.to_vec(), (id, device, day));
            }
        }
    }
    Ok((existing, stale_ids, dirty_days))
}

fn backfill_tool_instances(tx: &Transaction<'_>) -> rusqlite::Result<()> {
    if tx.table_exists(None, "source_files")? {
        let mut updates = Vec::new();
        {
            let mut stmt = tx.prepare("SELECT file_id, path FROM source_files")?;
            let mut rows = stmt.query([])?;
            while let Some(row) = rows.next()? {
                let file_id: i64 = row.get(0)?;
                let raw_path: Vec<u8> = row.get(1)?;
                if let Ok(path_str) = std::str::from_utf8(&raw_path)
                    && let Some(slug) = dm_core::kettu_slug_from_path(path_str)
                {
                    updates.push((file_id, slug.to_owned()));
                }
            }
        }
        let mut upd = tx.prepare_cached(
            "UPDATE usage_records SET tool_instance = ?1 WHERE source_file_id = ?2 AND tool_instance = ''",
        )?;
        for (file_id, slug) in updates {
            upd.execute(params![slug, file_id])?;
        }
    }
    {
        let mut scopes = Vec::new();
        {
            let mut stmt = tx.prepare(
                "SELECT DISTINCT session_scope FROM usage_records
                 WHERE tool_instance = '' AND session_scope IS NOT NULL",
            )?;
            let mut rows = stmt.query([])?;
            while let Some(row) = rows.next()? {
                let raw: Vec<u8> = row.get(0)?;
                let slug = std::str::from_utf8(&raw)
                    .ok()
                    .and_then(dm_core::kettu_slug_from_path)
                    .map(str::to_owned);
                if let Some(slug) = slug {
                    scopes.push((raw, slug));
                }
            }
        }
        let mut upd = tx.prepare_cached(
            "UPDATE usage_records SET tool_instance = ?1
             WHERE session_scope = ?2 AND tool_instance = ''",
        )?;
        for (raw, slug) in scopes {
            upd.execute(params![slug, raw])?;
        }
    }
    if tx.table_exists(None, "session_index")? {
        let mut scopes = Vec::new();
        {
            let mut stmt = tx.prepare("SELECT DISTINCT scope FROM session_index")?;
            let mut rows = stmt.query([])?;
            while let Some(row) = rows.next()? {
                let raw: Vec<u8> = row.get(0)?;
                let slug = std::str::from_utf8(&raw)
                    .ok()
                    .and_then(dm_core::kettu_slug_from_path)
                    .map(str::to_owned);
                if let Some(slug) = slug {
                    scopes.push((raw, slug));
                }
            }
        }
        let mut upd = tx.prepare_cached(
            "UPDATE session_index SET tool_instance = ?1 WHERE scope = ?2 AND tool_instance = ''",
        )?;
        for (raw, slug) in scopes {
            upd.execute(params![slug, raw])?;
        }
    }
    tx.execute("DELETE FROM usage_daily_rollups", [])?;
    tx.execute(insert_rollups_sql!(""), [])?;
    Ok(())
}

fn refresh_rollups(
    transaction: &Transaction<'_>,
    tool: &str,
    dirty_days: &BTreeSet<(String, String)>,
) -> rusqlite::Result<()> {
    let mut delete = transaction.prepare_cached(
        "DELETE FROM usage_daily_rollups WHERE tool = ?1 AND device = ?2 AND day = ?3",
    )?;
    let mut insert = transaction.prepare_cached(insert_rollups_sql!(
        "WHERE tool = ?1 AND COALESCE(device, 'local') = ?2 AND day = ?3"
    ))?;
    for (device, day) in dirty_days {
        delete.execute(params![tool, device, day])?;
        insert.execute(params![tool, device, day])?;
    }
    Ok(())
}

fn sync_events(
    transaction: &Transaction<'_>,
    tool: &str,
    events: &[ToolEvent],
) -> rusqlite::Result<bool> {
    let mut counts = HashMap::<_, i64>::new();
    for event in events {
        *counts
            .entry((event.day.as_str(), event.name.as_str()))
            .or_default() += 1;
    }
    let mut upsert = transaction.prepare_cached(
        "INSERT INTO event_counts (tool, day, name, count) VALUES (?, ?, ?, ?)
         ON CONFLICT(tool, day, name) DO UPDATE SET count = excluded.count
         WHERE count IS NOT excluded.count",
    )?;
    let mut changed = false;
    for (&(day, name), &count) in &counts {
        changed |= upsert.execute(params![tool, day, name, count])? != 0;
    }
    changed |= delete_absent(
        transaction,
        tool,
        "SELECT rowid, day, name FROM event_counts WHERE tool = ?",
        "DELETE FROM event_counts WHERE rowid = ?",
        |row| Ok(counts.contains_key(&(row.get_ref(1)?.as_str()?, row.get_ref(2)?.as_str()?))),
    )?;
    Ok(changed)
}

fn delete_absent(
    transaction: &Transaction<'_>,
    tool: &str,
    select: &str,
    delete: &str,
    mut retained: impl FnMut(&Row<'_>) -> rusqlite::Result<bool>,
) -> rusqlite::Result<bool> {
    // Finish scanning the key index before modifying it. Only stale row IDs are buffered.
    let mut stale = Vec::<i64>::new();
    {
        let mut select = transaction.prepare_cached(select)?;
        let mut rows = select.query([tool])?;
        while let Some(row) = rows.next()? {
            if !retained(row)? {
                stale.push(row.get(0)?);
            }
        }
    }
    let mut changed = false;
    if !stale.is_empty() {
        let mut delete = transaction.prepare_cached(delete)?;
        for id in stale {
            changed |= delete.execute([id])? != 0;
        }
    }
    Ok(changed)
}

impl Reader {
    /// Open an existing rewrite ledger for queries without acquiring a writer lock.
    ///
    /// # Errors
    ///
    /// Returns an error if the ledger is inaccessible or its application or schema is unsupported.
    pub fn open(directory: &Path) -> Result<Self> {
        let path = directory.join(LEDGER_FILENAME);
        let connection = open_reader(&path)?;
        let (application, version) = ledger_identity(&connection)?;
        ensure!(
            application == APPLICATION_ID,
            "usage database belongs to a different application"
        );
        let applied =
            usize::try_from(version).context("invalid rewrite database schema version")?;
        ensure!(
            (1..=MIGRATIONS.len()).contains(&applied),
            "unsupported rewrite database schema"
        );
        Self::with_connection(path, connection, false)
    }

    /// Validate a legacy database without creating a writer or running migrations.
    ///
    /// # Errors
    ///
    /// Returns an error if the file or expected usage table is unavailable.
    pub fn legacy(path: PathBuf) -> Result<Self> {
        let connection = open_reader(&path)?;
        connection.prepare("SELECT tool, time, day, i, o, cr, cc FROM usage_records LIMIT 0")?;
        Self::with_connection(path, connection, true)
    }

    fn with_connection(path: PathBuf, connection: Connection, legacy: bool) -> Result<Self> {
        let reader = Self::from_schema(path, &connection, legacy)?;
        reader
            .pool
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .push(connection);
        Ok(reader)
    }

    fn from_schema(path: PathBuf, connection: &Connection, legacy: bool) -> Result<Self> {
        let names: HashSet<String> = connection
            .prepare("SELECT name FROM pragma_table_info('usage_records')")?
            .query_map([], |row| row.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        let has_rollups = !legacy && connection.table_exists(None, "usage_daily_rollups")?;
        Ok(Self {
            path,
            record_columns: columns(&names).into(),
            has_time_index: !legacy
                && connection.query_row(
                    "SELECT EXISTS(SELECT 1 FROM pragma_index_list('usage_records')
                     WHERE name = 'idx_usage_time_id')",
                    [],
                    |row| row.get(0),
                )?,
            has_credits: names.contains("credits"),
            has_device: names.contains("device"),
            has_tool_instance: names.contains("tool_instance"),
            has_session_identity: names.contains("session_id") && names.contains("session_scope"),
            has_rollups,
            has_rollup_speed: has_rollups && has_rollup_speed(connection)?,
            has_rollup_ttft: has_rollups
                && connection.query_row(
                    "SELECT COUNT(*) = 3 FROM pragma_table_info('usage_daily_rollups')
                     WHERE name IN ('ttft_sum_ms', 'ttft_count', 'ttft_approx_count')",
                    [],
                    |row| row.get(0),
                )?,
            has_timing: names.contains("duration_ms"),
            pool: Arc::new(Mutex::new(Vec::new())),
        })
    }

    pub(crate) fn connection(&self) -> Result<PooledConnection> {
        if let Ok(mut pool) = self.pool.lock() {
            if let Some(connection) = pool.pop() {
                return Ok(PooledConnection {
                    pool: Arc::clone(&self.pool),
                    connection: Some(connection),
                });
            }
        }
        Ok(PooledConnection {
            pool: Arc::clone(&self.pool),
            connection: Some(open_reader(&self.path)?),
        })
    }

    /// Summarize the selected rows under the current pricing settings.
    ///
    /// # Errors
    ///
    /// Returns an error if the read-only SQL query fails.
    pub fn usage(&self, filter: &Filter, settings: &PriceSettings) -> Result<Usage> {
        let mut usage = Usage::default();
        self.read_usage(filter, settings, UsageTarget::Full(&mut usage))?;
        Ok(usage)
    }

    /// Price just the aggregate, without building breakdowns for a comparison period.
    ///
    /// # Errors
    /// Returns an error if the read-only SQL query fails.
    pub fn usage_totals(&self, filter: &Filter, settings: &PriceSettings) -> Result<Totals> {
        let mut totals = Totals::default();
        self.read_usage(filter, settings, UsageTarget::Totals(&mut totals))?;
        Ok(totals)
    }

    /// Price just the daily breakdown for a calendar series.
    ///
    /// # Errors
    /// Returns an error if the read-only SQL query fails.
    pub fn daily_totals(
        &self,
        filter: &Filter,
        settings: &PriceSettings,
    ) -> Result<BTreeMap<String, Totals>> {
        let mut daily = BTreeMap::new();
        self.read_usage(filter, settings, UsageTarget::Daily(&mut daily))?;
        Ok(daily)
    }

    fn read_usage(
        &self,
        filter: &Filter,
        settings: &PriceSettings,
        mut target: UsageTarget<'_>,
    ) -> Result<()> {
        if filter.empty {
            return Ok(());
        }
        let mut connection = self.connection()?;
        let snapshot = connection.transaction()?;
        let mut pricer = Pricer::new(settings);
        if self.has_rollups && filter.session.is_none() && filter.session_scope.is_none() {
            self.usage_from_rollups(&snapshot, filter, &mut pricer, &mut target)?;
        } else {
            self.usage_from_records(&snapshot, filter, None, &mut pricer, &mut target)?;
        }
        let includes_local_legacy =
            filter.local_device.is_empty() || filter.local_device.iter().any(|d| d == "local");
        if includes_local_legacy
            && filter.workspace.is_empty()
            && filter.session.is_none()
            && filter.session_scope.is_none()
            && filter.from.is_none()
            && filter.to.is_none()
            && snapshot.table_exists(None, "usage_daily_legacy")?
        {
            let (clause, values) = filter.legacy_sql();
            let mut select = snapshot.prepare(&format!(
                "SELECT tool, 0, day, model, display, pricing_key, '__legacy__', NULL,
                        NULL, NULL, i, o, cr, cc, cs, cl, req, rate_key, credits
                 FROM usage_daily_legacy {clause}"
            ))?;
            let mut rows = select.query(params_from_iter(values))?;
            while let Some(row) = rows.next()? {
                let mut record = record(row)?;
                record.metadata.credits = row.get(18)?;
                target.add(&record, &pricer.quote(&record), false, None, None);
            }
        }
        Ok(())
    }

    fn usage_from_rollups(
        &self,
        snapshot: &Transaction<'_>,
        filter: &Filter,
        pricer: &mut Pricer<'_>,
        target: &mut UsageTarget<'_>,
    ) -> Result<()> {
        let (day_clause, day_values) = filter.sql_without_time(
            "model_resolved",
            self.has_device,
            self.has_session_identity,
            self.has_tool_instance,
        );
        let speed_cols = if self.has_rollup_speed {
            "speed_output, speed_duration_ms"
        } else {
            "0, 0"
        };
        let ttft_cols = if self.has_rollup_ttft {
            "ttft_sum_ms, ttft_count, ttft_approx_count"
        } else {
            "0, 0, 0"
        };
        let tool_instance_col = if self.has_tool_instance {
            "COALESCE(tool_instance, '')"
        } else {
            "''"
        };
        // For millisecond bounds [from, to), any day that has a rollup bucket
        // crossing a boundary falls back to usage_records; completely contained
        // days are still read directly from usage_daily_rollups.
        let mut partial_days = Vec::<String>::new();
        if filter.from.is_some() || filter.to.is_some() {
            let mut clause = day_clause.clone();
            let mut values = day_values.clone();
            let mut checks = Vec::new();
            if let Some(from) = filter.from {
                checks.push("(min_time < ? AND max_time >= ?)");
                values.push(Value::from(from));
                values.push(Value::from(from));
            }
            if let Some(to) = filter.to {
                checks.push("(min_time < ? AND max_time >= ?)");
                values.push(Value::from(to));
                values.push(Value::from(to));
            }
            let _ = write!(clause, " AND ({})", checks.join(" OR "));
            let mut select = snapshot.prepare(&format!(
                "SELECT DISTINCT day FROM usage_daily_rollups {clause}"
            ))?;
            let mut rows = select.query(params_from_iter(values))?;
            while let Some(row) = rows.next()? {
                partial_days.push(row.get(0)?);
            }
        }

        let mut clause = day_clause;
        let mut values = day_values;
        if let Some(from) = filter.from {
            clause.push_str(" AND min_time >= ?");
            values.push(Value::from(from));
        }
        if let Some(to) = filter.to {
            clause.push_str(" AND max_time < ?");
            values.push(Value::from(to));
        }
        if !partial_days.is_empty() {
            let placeholders = vec!["?"; partial_days.len()].join(",");
            let _ = write!(clause, " AND day NOT IN ({placeholders})");
            values.extend(partial_days.iter().cloned().map(Value::from));
        }
        {
            let mut select = snapshot.prepare(&format!(
                "SELECT tool, min_time, day, model, model_display, model_resolved, workspace_key,
                        workspace_name, NULL, NULL, i, o, cr, cc, cs, cl, req, rate_key, credits,
                        device, {speed_cols}, {ttft_cols}, {tool_instance_col}
                 FROM usage_daily_rollups {clause}
                 ORDER BY tool, day, model, model_display, model_resolved, workspace_key,
                          workspace_name, rate_key, anomaly_row_id, has_credits"
            ))?;
            let mut rows = select.query(params_from_iter(values))?;
            while let Some(row) = rows.next()? {
                target.add_row(row, pricer)?;
            }
        }
        if !partial_days.is_empty() {
            self.usage_from_records(snapshot, filter, Some(&partial_days), pricer, target)?;
        }
        Ok(())
    }

    fn usage_from_records(
        &self,
        snapshot: &Transaction<'_>,
        filter: &Filter,
        only_days: Option<&[String]>,
        pricer: &mut Pricer<'_>,
        target: &mut UsageTarget<'_>,
    ) -> Result<()> {
        let (mut clause, mut values) = filter.sql(
            "model_resolved",
            self.has_device,
            self.has_session_identity,
            self.has_tool_instance,
        );
        if let Some(days) = only_days {
            let placeholders = vec!["?"; days.len()].join(",");
            let _ = write!(clause, " AND day IN ({placeholders})");
            values.extend(days.iter().cloned().map(Value::from));
        }
        let (credits, base_group) = if self.has_credits {
            ("COALESCE(SUM(credits), 0.0)", usage_group!(credits))
        } else {
            ("0.0", usage_group!())
        };
        let (device_expr, mut group) = if self.has_device {
            (
                "COALESCE(device, 'local')",
                format!("{base_group}, COALESCE(device, 'local')"),
            )
        } else {
            ("'local'", base_group.to_owned())
        };
        let tool_instance_expr = if self.has_tool_instance {
            group.push_str(", COALESCE(tool_instance, '')");
            "COALESCE(tool_instance, '')"
        } else {
            "''"
        };
        let (speed_out_expr, speed_dur_expr) = if self.has_timing {
            (speed_output_sum_sql!(), speed_duration_sum_sql!())
        } else {
            ("0", "0")
        };
        // Keep partial-day and session queries consistent with unmigrated rollups.
        let ttft_cols = if self.has_rollup_ttft {
            concat!(
                ttft_sum_sql!(),
                ", ",
                ttft_count_sql!(),
                ", ",
                ttft_approx_count_sql!()
            )
        } else {
            "0, 0, 0"
        };
        let mut select = snapshot.prepare(&format!(
            "SELECT tool, MIN(time), day, model, model_display, model_resolved, workspace_key,
                    workspace_name, NULL, NULL, SUM(i), SUM(o), SUM(cr), SUM(cc),
                    SUM(cs), SUM(cl), SUM(req), rate_key, {credits}, {device_expr},
                    {speed_out_expr}, {speed_dur_expr}, {ttft_cols}, {tool_instance_expr}
             FROM usage_records {clause}
             GROUP BY {group}
             ORDER BY {group}"
        ))?;
        let mut rows = select.query(params_from_iter(values))?;
        while let Some(row) = rows.next()? {
            target.add_row(row, pricer)?;
        }
        Ok(())
    }

    /// Count indexed sessions per tool (returns an empty map for legacy databases).
    ///
    /// Count distinct sessions matching the given usage filter, grouped by tool.
    ///
    /// # Errors
    ///
    /// Returns a SQLite error if `usage_records` cannot be queried.
    pub fn session_counts_for_filter(&self, filter: &Filter) -> Result<BTreeMap<String, u64>> {
        if filter.empty {
            return Ok(BTreeMap::new());
        }
        let connection = self.connection()?;
        let (clause, values) = filter.sql(
            "model_resolved",
            self.has_device,
            self.has_session_identity,
            self.has_tool_instance,
        );
        let session_expr = if self.has_session_identity {
            "COALESCE(NULLIF(session_id, ''), NULLIF(session, ''))"
        } else {
            "NULLIF(session, '')"
        };
        let instance_expr = if self.has_tool_instance {
            "COALESCE(tool_instance, '')"
        } else {
            "''"
        };
        let mut stmt = connection.prepare_cached(&format!(
            "SELECT tool, {instance_expr}, COUNT(DISTINCT {session_expr})
             FROM usage_records {clause}
               AND {session_expr} IS NOT NULL
             GROUP BY tool, {instance_expr}"
        ))?;
        let mut rows = stmt.query(params_from_iter(values))?;
        let mut counts = BTreeMap::new();
        while let Some(row) = rows.next()? {
            let tool_id: String = row.get(0)?;
            let instance: String = row.get(1)?;
            let count: i64 = row.get(2)?;
            let n = u64::try_from(count.max(0)).unwrap_or(0);
            if n > 0 {
                if let Some(tool) = Tool::from_id(&tool_id) {
                    let key = dm_core::format_tool_key(
                        tool,
                        (!instance.is_empty()).then_some(instance.as_str()),
                    );
                    counts.insert(key, n);
                }
            }
        }
        Ok(counts)
    }

    /// # Errors
    ///
    /// Returns a SQLite error if `session_index` cannot be queried.
    pub fn session_counts(&self) -> Result<BTreeMap<String, u64>> {
        self.session_counts_excluding(&[])
    }

    /// Count indexed sessions excluding hidden or covered WSL distributions.
    ///
    /// # Errors
    /// Returns a database error if the index cannot be queried.
    pub fn session_counts_excluding(
        &self,
        excluded_distros: &[String],
    ) -> Result<BTreeMap<String, u64>> {
        let connection = self.connection()?;
        if !connection.table_exists(None, "session_index")? {
            return Ok(BTreeMap::new());
        }
        let table = sessions::session_table(&connection)?;
        let has_inst = sessions::has_tool_instance_column(&connection);
        let (clause, bound) = sessions::build_session_where(
            &SessionListFilter {
                excluded_distros,
                ..Default::default()
            },
            table,
            false,
            false,
            has_inst,
        );
        let inst_expr = if has_inst {
            "COALESCE(s.tool_instance, '')"
        } else {
            "''"
        };
        let mut stmt = connection.prepare(&format!(
            "SELECT s.tool, {inst_expr}, COUNT(*) FROM {table} s{clause} GROUP BY s.tool, {inst_expr}"
        ))?;
        let mut rows = stmt.query(params_from_iter(bound))?;
        let mut counts = BTreeMap::new();
        while let Some(row) = rows.next()? {
            let tool_id: String = row.get(0)?;
            let instance: String = row.get(1)?;
            let count: i64 = row.get(2)?;
            if let Some(tool) = Tool::from_id(&tool_id) {
                let key = dm_core::format_tool_key(
                    tool,
                    (!instance.is_empty()).then_some(instance.as_str()),
                );
                counts.insert(key, u64::try_from(count.max(0)).unwrap_or(0));
            }
        }
        Ok(counts)
    }

    /// Return `(time_ms, tool, total_tokens, cost_cny)` tuples for hourly bucketing.
    ///
    /// Read timestamped `(time_ms, tool, model, model_display, tokens, cost_cny)` points for
    /// sub-day adaptive trend charts (`1h` / `2h` / `3h`).
    ///
    /// # Errors
    ///
    /// Returns a SQLite error if the read-only query fails.
    pub fn timed_points(
        &self,
        filter: &Filter,
        settings: &PriceSettings,
    ) -> Result<Vec<TimedPoint>> {
        if filter.empty {
            return Ok(Vec::new());
        }
        let connection = self.connection()?;
        let (clause, values) = filter.sql(
            "model_resolved",
            self.has_device,
            self.has_session_identity,
            self.has_tool_instance,
        );
        let credits = if self.has_credits { "credits" } else { "0.0" };
        let timing = if self.has_timing {
            "latency_ms, first_token_ms, duration_ms, est_req"
        } else {
            "NULL, NULL, NULL, 0"
        };
        let tool_instance = if self.has_tool_instance {
            "COALESCE(tool_instance, '')"
        } else {
            "''"
        };
        let mut select = connection.prepare_cached(&format!(
            "SELECT tool, time, '', model, model_display, model_resolved, '',
                    '', NULL, NULL, i, o, cr, cc, cs, cl, req, rate_key, {credits}, {timing}, {tool_instance}
             FROM usage_records {clause}"
        ))?;
        let mut rows = select.query(params_from_iter(values))?;
        let mut pricer = Pricer::new(settings);
        let mut points = Vec::new();
        while let Some(row) = rows.next()? {
            let mut rec = record(row)?;
            rec.metadata.credits = row.get(18)?;
            rec.metadata.latency_ms = row.get(19)?;
            rec.metadata.first_token_ms = row.get(20)?;
            rec.metadata.duration_ms = row.get(21)?;
            rec.metadata.estimated_requests = row.get(22)?;
            let instance: String = row.get(23)?;
            if !instance.is_empty() {
                rec.metadata.tool_instance = Some(instance);
            }
            let tool_key = rec.tool_key();
            let quote = pricer.quote(&rec);
            let speed = dm_core::speed_contribution(
                rec.tokens.output,
                rec.metadata.duration_ms,
                rec.metadata.latency_ms,
                rec.metadata.first_token_ms,
            );
            let ttft = record_ttft(&rec);
            let input_total = rec.tokens.input_other
                + rec.tokens.input_cache_read
                + rec.tokens.input_cache_creation;
            let canonical = dm_core::canonical_model_id(&rec.model_resolved)
                .or_else(|| dm_core::canonical_model_id(&rec.model));
            let model_key = canonical.map_or(rec.model_resolved, str::to_owned);
            let model_display = canonical.map_or(rec.model_display, dm_core::model_display);
            points.push(TimedPoint {
                time: rec.time,
                tool: rec.tool,
                tool_key,
                model: model_key,
                model_display,
                tokens: rec.tokens.total(),
                cost_cny: quote.cost_cny,
                perf: PerfBucket::from_contributions(
                    speed,
                    ttft,
                    rec.tokens.input_cache_read,
                    input_total,
                ),
                speed,
                ttft_ms: ttft.map(|(ms, _, _)| ms),
                cache_read: rec.tokens.input_cache_read.max(0),
                cache_write: rec.tokens.input_cache_creation.max(0),
                input_other: rec.tokens.input_other.max(0),
            });
        }
        Ok(points)
    }

    /// Fetch lightweight per-request timing & cache samples for percentile trend charts.
    ///
    /// # Errors
    ///
    /// Returns a SQLite error if the read-only query fails.
    pub fn perf_samples(&self, filter: &Filter, min_day: Option<&str>) -> Result<Vec<PerfSample>> {
        if filter.empty {
            return Ok(Vec::new());
        }
        let connection = self.connection()?;
        let (mut clause, mut values) = filter.sql(
            "model_resolved",
            self.has_device,
            self.has_session_identity,
            self.has_tool_instance,
        );
        if let Some(day) = min_day {
            if clause.is_empty() {
                clause.push_str(" WHERE day >= ?");
            } else {
                clause.push_str(" AND day >= ?");
            }
            values.push(Value::from(day.to_owned()));
        }
        let timing = if self.has_timing {
            "latency_ms, first_token_ms, duration_ms, est_req"
        } else {
            "NULL, NULL, NULL, 0"
        };
        let tool_instance = if self.has_tool_instance {
            "COALESCE(tool_instance, '')"
        } else {
            "''"
        };
        let mut select = connection.prepare_cached(&format!(
            "SELECT tool, time, day, model_resolved, i, o, cr, cc, req, {timing}, {tool_instance}
             FROM usage_records {clause}"
        ))?;
        let mut rows = select.query(params_from_iter(values))?;
        let mut out = Vec::new();
        while let Some(row) = rows.next()? {
            let Some(tool) = Tool::from_id(row.get_ref(0)?.as_str()?) else {
                continue;
            };
            let time: i64 = row.get(1)?;
            let day: String = row.get(2)?;
            let raw_model: String = row.get::<_, Option<String>>(3)?.unwrap_or_default();
            let model = dm_core::canonical_model_id(&raw_model).map_or(raw_model, str::to_owned);
            let input_other: i64 = row.get(4)?;
            let output: i64 = row.get(5)?;
            let cache_read: i64 = row.get(6)?;
            let cache_write: i64 = row.get(7)?;
            let req: i64 = row.get(8)?;
            let latency_ms: Option<i64> = row.get(9)?;
            let first_token_ms: Option<i64> = row.get(10)?;
            let duration_ms: Option<i64> = row.get(11)?;
            let est_req: i64 = row.get(12)?;
            let instance: String = row.get(13)?;
            let tool_key =
                dm_core::format_tool_key(tool, (!instance.is_empty()).then_some(instance.as_str()));
            let speed =
                dm_core::speed_contribution(output, duration_ms, latency_ms, first_token_ms);
            let ttft_ms = dm_core::ttft_contribution(first_token_ms, req, est_req, false)
                .map(|(ms, _, _)| ms);
            out.push(PerfSample {
                tool,
                tool_key,
                time,
                day,
                model,
                speed,
                ttft_ms,
                cache_read: cache_read.max(0),
                cache_write: cache_write.max(0),
                input_other: input_other.max(0),
            });
        }
        Ok(out)
    }

    /// Stream timestamped `(time_ms, day, total_tokens, cost_cny)` tuples without
    /// buffering a `Vec` in memory, suitable for multi-week hourly baseline aggregation.
    ///
    /// # Errors
    ///
    /// Returns a SQLite error if the read-only query fails.
    pub fn stream_timed_totals(
        &self,
        filter: &Filter,
        settings: &PriceSettings,
        mut visit: impl FnMut(i64, &str, i64, f64),
    ) -> Result<()> {
        if filter.empty {
            return Ok(());
        }
        let connection = self.connection()?;
        let (clause, values) = filter.sql(
            "model_resolved",
            self.has_device,
            self.has_session_identity,
            self.has_tool_instance,
        );
        let credits = if self.has_credits { "credits" } else { "0.0" };
        // Pricing only needs the resolved model, timing and token fields. Borrow
        // the day directly from SQLite rather than allocating it per request.
        let mut select = connection.prepare_cached(&format!(
            "SELECT tool, time, '', '', '', COALESCE(model_resolved, model, 'unknown'), '',
                    '', NULL, NULL, i, o, cr, cc, cs, cl, req, rate_key, {credits}, day
             FROM usage_records {clause}"
        ))?;
        let mut rows = select.query(params_from_iter(values))?;
        let mut pricer = Pricer::new(settings);
        while let Some(row) = rows.next()? {
            let mut rec = record(row)?;
            rec.metadata.credits = row.get(18)?;
            let quote = pricer.quote(&rec);
            visit(
                rec.time,
                row.get_ref(19)?.as_str()?,
                rec.tokens.total(),
                quote.cost_cny,
            );
        }
        Ok(())
    }

    /// Read timestamped `(time_ms, tool, tokens, cost_cny)` points for hourly breakdown charts.
    ///
    /// # Errors
    ///
    /// Returns a SQLite error if the read-only query fails.
    pub fn timed_tool_points(
        &self,
        filter: &Filter,
        settings: &PriceSettings,
    ) -> Result<Vec<(i64, Tool, i64, f64)>> {
        Ok(self
            .timed_points(filter, settings)?
            .into_iter()
            .map(|p| (p.time, p.tool, p.tokens, p.cost_cny))
            .collect())
    }

    /// Read a stable request page and its total from the same SQLite snapshot.
    ///
    /// # Errors
    ///
    /// Returns an error if the page or its count could not be read.
    pub fn records(
        &self,
        filter: &Filter,
        limit: u32,
        position: RecordPage,
        settings: &PriceSettings,
    ) -> Result<Page> {
        self.records_with_total(filter, limit, position, settings, None)
    }

    /// Read a request page, optionally reusing a precomputed total count for the same generation.
    ///
    /// # Errors
    ///
    /// Returns an error if the page or its count could not be read.
    pub fn records_with_total(
        &self,
        filter: &Filter,
        limit: u32,
        position: RecordPage,
        settings: &PriceSettings,
        known_total: Option<u64>,
    ) -> Result<Page> {
        let mut connection = self.connection()?;
        let snapshot = connection.transaction()?;
        let (mut clause, mut values) = filter.sql(
            "model_resolved",
            self.has_device,
            self.has_session_identity,
            self.has_tool_instance,
        );
        let count_clause_len = clause.len();
        let count_params_len = values.len();
        let offset = match position {
            RecordPage::Offset(offset) => Some(offset),
            RecordPage::After(cursor) => {
                clause.push_str(" AND (time, id) < (?, ?)");
                values.extend([Value::from(cursor.time), Value::from(cursor.id)]);
                None
            }
        };
        values.push(Value::from(i64::from(limit) + 1));
        let offset_clause = if let Some(offset) = offset {
            values.push(Value::from(i64::from(offset)));
            " OFFSET ?"
        } else {
            ""
        };
        // For an unrestricted feed the supported-tool IN list can otherwise
        // induce a scan and sort of every tool's history before LIMIT.
        let source = if self.has_time_index && filter.is_global_feed() {
            "usage_records INDEXED BY idx_usage_time_id"
        } else {
            "usage_records"
        };
        let mut select = snapshot.prepare_cached(&format!(
            "SELECT {}, id FROM {source} {clause}
             ORDER BY time DESC, id DESC LIMIT ?{offset_clause}",
            self.record_columns
        ))?;
        let mut query = select.query(params_from_iter(&values))?;
        let mut rows = Vec::new();
        let mut pricer = Pricer::new(settings);
        let mut last_cursor = None;
        for index in 0..limit {
            let Some(row) = query.next()? else { break };
            let mut record = record(row)?;
            record.metadata = read_metadata(row)?;
            if let Some(alias) = settings.display_alias_for(&record.model, &record.model_resolved) {
                alias.clone_into(&mut record.model_display);
            } else if let Some(canonical) = dm_core::canonical_model_id(&record.model_resolved)
                .or_else(|| dm_core::canonical_model_id(&record.model))
            {
                record.model_display = dm_core::model_display(canonical);
            }
            if index + 1 == limit {
                last_cursor = Some(RecordCursor {
                    time: record.time,
                    id: row.get("id")?,
                });
            }
            rows.push(PricedRecord {
                total_tokens: record.tokens.total(),
                quote: pricer.quote(&record),
                record,
            });
        }
        let has_more = rows.len() == limit as usize && query.next()?.is_some();
        let next_cursor = last_cursor.filter(|_| has_more);
        let total = if let Some(total) = known_total {
            total
        } else if let Some(start) = offset
            && !has_more
            && (start == 0 || !rows.is_empty())
        {
            u64::from(start) + rows.len() as u64
        } else {
            clause.truncate(count_clause_len);
            snapshot
                .prepare_cached(&format!("SELECT COUNT(*) FROM usage_records {clause}"))?
                .query_row(
                    params_from_iter(values.iter().take(count_params_len)),
                    |row| row.get(0),
                )?
        };
        Ok(Page {
            rows,
            total,
            limit,
            offset,
            next_cursor,
        })
    }

    /// Aggregate top tool-call events (`event_counts`) matching the active filter's tools and day range.
    ///
    /// # Errors
    ///
    /// Returns a SQLite error if the database cannot be queried.
    #[expect(
        clippy::too_many_lines,
        reason = "Routes Kettu sandbox event filtering to per-file counts while keeping base-tool fast path"
    )]
    pub fn event_counts(&self, filter: &Filter) -> Result<Vec<(String, i64)>> {
        if filter.empty {
            return Ok(Vec::new());
        }
        if !filter.local_device.is_empty()
            && !filter.local_device.iter().any(|device| device == "local")
        {
            return Ok(Vec::new());
        }
        let connection = self.connection()?;
        if !connection.table_exists(None, "event_counts")? {
            return Ok(Vec::new());
        }
        let selected_keys: BTreeSet<String> = filter
            .tool
            .iter()
            .filter_map(|raw| dm_core::ToolKey::parse(raw).map(|k| k.as_wire()))
            .collect();
        if !filter.tool.is_empty() && selected_keys.is_empty() {
            return Ok(Vec::new());
        }
        let excluded_local_keys: BTreeSet<String> = filter
            .excluded_device_tools
            .iter()
            .filter(|(dev, _)| dev == "local")
            .filter_map(|(_, raw)| dm_core::ToolKey::parse(raw).map(|k| k.as_wire()))
            .collect();
        let has_sandbox_filter = selected_keys
            .iter()
            .chain(excluded_local_keys.iter())
            .any(|k| k.contains(dm_core::KETTU_TOOL_SEPARATOR));
        let has_file_events = connection.table_exists(None, "file_event_counts")?
            && connection.table_exists(None, "source_files")?
            && connection.query_row(
                "SELECT EXISTS(SELECT 1 FROM file_event_counts LIMIT 1)",
                [],
                |row| row.get::<_, bool>(0),
            )?;
        let use_file_events = has_file_events
            && (has_sandbox_filter
                || connection.query_row(
                    "SELECT EXISTS(SELECT 1 FROM source_files
                     WHERE instr(lower(CAST(path AS TEXT)), '.kettu') > 0 LIMIT 1)",
                    [],
                    |row| row.get::<_, bool>(0),
                )?);
        if use_file_events {
            let mut clauses: Vec<String> = Vec::new();
            let mut values: Vec<Value> = Vec::new();
            if !selected_keys.is_empty() {
                let base_tools: BTreeSet<&str> = selected_keys
                    .iter()
                    .filter_map(|raw| dm_core::base_tool_from_key(raw).map(Tool::id))
                    .collect();
                let placeholders = vec!["?"; base_tools.len()].join(",");
                clauses.push(format!("s.tool IN ({placeholders})"));
                values.extend(base_tools.into_iter().map(|id| Value::from(id.to_owned())));
            }
            if let Some(start) = &filter.start {
                clauses.push("f.day >= ?".to_owned());
                values.push(Value::from(start.clone()));
            }
            if let Some(end) = &filter.end {
                clauses.push("f.day <= ?".to_owned());
                values.push(Value::from(end.clone()));
            }
            let where_sql = if clauses.is_empty() {
                String::new()
            } else {
                format!(" WHERE {}", clauses.join(" AND "))
            };
            let sql = format!(
                "SELECT s.tool, s.path, f.name, SUM(f.count)
                 FROM file_event_counts f
                 JOIN source_files s ON s.file_id = f.source_file_id{where_sql}
                 GROUP BY s.tool, s.path, f.name"
            );
            let mut stmt = connection.prepare(&sql)?;
            let mut totals: BTreeMap<String, i64> = BTreeMap::new();
            let mut rows = stmt.query(params_from_iter(values))?;
            while let Some(row) = rows.next()? {
                let tool_str: String = row.get(0)?;
                let Some(base) = Tool::from_id(&tool_str) else {
                    continue;
                };
                let raw_path: Vec<u8> = row.get(1)?;
                let slug = std::str::from_utf8(&raw_path)
                    .ok()
                    .and_then(dm_core::kettu_slug_from_path);
                let tool_key = dm_core::format_tool_key(base, slug);
                if !selected_keys.is_empty() && !selected_keys.contains(&tool_key) {
                    continue;
                }
                if selected_keys.is_empty() && excluded_local_keys.contains(&tool_key) {
                    continue;
                }
                let name: String = row.get(2)?;
                let count: i64 = row.get(3)?;
                *totals.entry(name).or_default() += count;
            }
            let mut ranked: Vec<(String, i64)> = totals.into_iter().collect();
            ranked.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
            ranked.truncate(30);
            return Ok(ranked);
        }
        if has_sandbox_filter {
            // Do not mix base-tool `event_counts` totals when a specific Kettu sandbox
            // was requested or hidden and per-file event rows are unavailable.
            return Ok(Vec::new());
        }
        let mut clauses: Vec<String> = Vec::new();
        let mut values: Vec<Value> = Vec::new();
        if !selected_keys.is_empty() {
            let base_tools: BTreeSet<&str> = selected_keys
                .iter()
                .filter_map(|raw| dm_core::base_tool_from_key(raw).map(Tool::id))
                .collect();
            let placeholders = vec!["?"; base_tools.len()].join(",");
            clauses.push(format!("tool IN ({placeholders})"));
            values.extend(base_tools.into_iter().map(|id| Value::from(id.to_owned())));
        }
        for tool in &excluded_local_keys {
            if let Some((base, None)) = dm_core::parse_tool_key(tool) {
                clauses.push("tool != ?".to_owned());
                values.push(Value::from(base.id().to_owned()));
            }
        }
        if let Some(start) = &filter.start {
            clauses.push("day >= ?".to_owned());
            values.push(Value::from(start.clone()));
        }
        if let Some(end) = &filter.end {
            clauses.push("day <= ?".to_owned());
            values.push(Value::from(end.clone()));
        }
        let where_sql = if clauses.is_empty() {
            String::new()
        } else {
            format!(" WHERE {}", clauses.join(" AND "))
        };
        let sql = format!(
            "SELECT name, SUM(count) AS total
             FROM event_counts{where_sql}
             GROUP BY name
             ORDER BY total DESC, name ASC
             LIMIT 30"
        );
        let mut stmt = connection.prepare(&sql)?;
        let rows = stmt
            .query_map(params_from_iter(values), |row| {
                Ok((row.get(0)?, row.get(1)?))
            })?
            .collect::<rusqlite::Result<_>>()?;
        Ok(rows)
    }

    /// Look up the local source file path(s) associated with an indexed session for on-demand preview.
    ///
    /// # Errors
    ///
    /// Returns a SQLite error if the database cannot be queried.
    pub fn session_source_files(
        &self,
        tool: Tool,
        session_id: &str,
        scope: Option<&[u8]>,
    ) -> Result<Vec<PathBuf>> {
        let connection = self.connection()?;
        if !connection.table_exists(None, "session_observations")?
            || !connection.table_exists(None, "source_files")?
        {
            return Ok(Vec::new());
        }
        let resolved_scope = match scope {
            Some(raw) => Some(
                self.resolve_session_alias(tool, session_id, raw)?
                    .unwrap_or_else(|| raw.to_vec()),
            ),
            None => None,
        };
        let raw_paths: Vec<Vec<u8>> = if let Some(scope) = resolved_scope.as_deref() {
            let mut stmt = connection.prepare(
                "SELECT DISTINCT sf.path
                 FROM session_observations so
                 JOIN source_files sf ON sf.file_id = so.source_file_id
                 WHERE so.tool = ?1 AND so.session_id = ?2 AND so.scope = ?3
                 ORDER BY sf.mtime_ns DESC
                 LIMIT 8",
            )?;
            stmt.query_map(params![tool.id(), session_id, scope], |row| row.get(0))?
                .collect::<rusqlite::Result<_>>()?
        } else {
            let mut stmt = connection.prepare(
                "SELECT DISTINCT sf.path
                 FROM session_observations so
                 JOIN source_files sf ON sf.file_id = so.source_file_id
                 WHERE so.tool = ?1 AND so.session_id = ?2
                 ORDER BY sf.mtime_ns DESC
                 LIMIT 8",
            )?;
            stmt.query_map(params![tool.id(), session_id], |row| row.get(0))?
                .collect::<rusqlite::Result<_>>()?
        };
        let mut out = Vec::with_capacity(raw_paths.len());
        for bytes in raw_paths {
            #[cfg(unix)]
            {
                use std::os::unix::ffi::OsStringExt;
                out.push(PathBuf::from(std::ffi::OsString::from_vec(bytes)));
            }
            #[cfg(not(unix))]
            {
                if let Ok(text) = String::from_utf8(bytes) {
                    out.push(PathBuf::from(text));
                }
            }
        }
        Ok(out)
    }

    /// Return distinct local/WSL device IDs persisted in the local ledger.
    ///
    /// # Errors
    ///
    /// Returns a SQLite error if the database cannot be queried.
    pub fn recorded_devices(&self) -> Result<Vec<String>> {
        let connection = self.connection()?;
        let sql = if self.has_rollups {
            "SELECT DISTINCT device FROM usage_daily_rollups ORDER BY 1"
        } else if connection.table_exists(None, "usage_records")? {
            "SELECT DISTINCT COALESCE(device, 'local') FROM usage_records ORDER BY 1"
        } else {
            return Ok(vec!["local".to_owned()]);
        };
        let Ok(mut stmt) = connection.prepare_cached(sql) else {
            return Ok(vec!["local".to_owned()]);
        };
        let rows = stmt
            .query_map([], |row| row.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }
}

fn ledger_identity(connection: &Connection) -> rusqlite::Result<(i32, i32)> {
    let application = connection.pragma_query_value(None, "application_id", |row| row.get(0))?;
    let version = connection.pragma_query_value(None, "user_version", |row| row.get(0))?;
    Ok((application, version))
}

fn open_reader(path: &Path) -> rusqlite::Result<Connection> {
    let connection = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    configure_reader(&connection)?;
    Ok(connection)
}

fn has_rollup_speed(connection: &Connection) -> rusqlite::Result<bool> {
    connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('usage_daily_rollups') WHERE name = 'speed_output')",
        [],
        |row| row.get(0),
    )
}

enum UsageTarget<'a> {
    Full(&'a mut Usage),
    Totals(&'a mut Totals),
    Daily(&'a mut BTreeMap<String, Totals>),
}

impl UsageTarget<'_> {
    fn add_row(&mut self, row: &Row<'_>, pricer: &mut Pricer<'_>) -> rusqlite::Result<()> {
        let mut record = record(row)?;
        record.metadata.credits = row.get(18)?;
        if matches!(self, Self::Full(_)) {
            record.metadata.device = row.get(19)?;
        }
        let speed = (row.get(20)?, row.get(21)?);
        let ttft = (row.get(22)?, row.get(23)?, row.get(24)?);
        let tool_instance: String = row.get(25)?;
        if !tool_instance.is_empty() {
            record.metadata.tool_instance = Some(tool_instance);
        }
        self.add(
            &record,
            &pricer.quote(&record),
            true,
            Some(speed),
            Some(ttft),
        );
        Ok(())
    }

    fn add(
        &mut self,
        record: &Record,
        quote: &Quote,
        include_workspace: bool,
        speed: Option<(i64, i64)>,
        ttft: Option<(i64, i64, i64)>,
    ) {
        match self {
            Self::Full(usage) => {
                usage.add_record_with_metrics(record, quote, include_workspace, speed, ttft);
            }
            Self::Totals(totals) => totals.add(record, quote, speed, ttft),
            Self::Daily(daily) => daily
                .entry(record.day.clone())
                .or_default()
                .add(record, quote, speed, ttft),
        }
    }
}

fn columns(names: &HashSet<String>) -> String {
    let optional = |name: &'static str, fallback: &'static str| {
        if names.contains(name) { name } else { fallback }
    };
    let mut projection = format!(
        "tool, time, day, model, model_display, model_resolved, workspace_key, workspace_name,
        session, {}, i, o, cr, cc, cs, cl, req, rate_key",
        optional("native_id", "NULL"),
    );
    for (name, fallback) in [
        ("device", "'local'"),
        ("model_provider", "NULL"),
        ("latency_ms", "NULL"),
        ("first_token_ms", "NULL"),
        ("duration_ms", "NULL"),
        ("ttft_approx", "0"),
        ("credits", "0.0"),
        ("est_req", "0"),
        ("latency_approx", "0"),
    ] {
        projection.push_str(", ");
        projection.push_str(optional(name, fallback));
    }
    // The old flag also cached pricing estimates; only opaque Cursor totals
    // carry a source estimate that must survive a price change.
    projection.push_str(if names.contains("ttft_approx") {
        ", cost_estimated"
    } else if names.contains("cost_estimated") {
        ", CASE WHEN tool = 'cursor' AND req = 0 THEN cost_estimated ELSE 0 END"
    } else {
        ", 0"
    });
    projection.push_str(", ");
    projection.push_str(optional("extra", "NULL"));
    projection.push_str(", ");
    projection.push_str(optional("reasoning_effort", "NULL"));
    projection.push_str(", ");
    projection.push_str(optional("tool_instance", "''"));
    projection
}

fn read_metadata(row: &Row<'_>) -> rusqlite::Result<RecordMetadata> {
    let extra_raw: Option<String> = row.get(28)?;
    let extra = extra_raw
        .as_deref()
        .and_then(|json| serde_json::from_str(json).ok())
        .unwrap_or_default();
    let tool_instance: Option<String> = row.get(30)?;
    Ok(RecordMetadata {
        device: row.get(18)?,
        tool_instance: tool_instance.filter(|s| !s.is_empty()),
        model_provider: row.get(19)?,
        reasoning_effort: row.get(29)?,
        latency_ms: row.get(20)?,
        first_token_ms: row.get(21)?,
        duration_ms: row.get(22)?,
        ttft_approx: row.get(23)?,
        credits: row.get(24)?,
        estimated_requests: row.get(25)?,
        latency_approx: row.get(26)?,
        cost_estimated: row.get(27)?,
        extra,
    })
}

fn record(row: &Row<'_>) -> rusqlite::Result<Record> {
    let tool = Tool::from_id(row.get_ref(0)?.as_str()?).ok_or(rusqlite::Error::InvalidQuery)?;
    let model = row
        .get::<_, Option<String>>(3)?
        .unwrap_or_else(|| "unknown".to_owned());
    Ok(Record {
        tool,
        time: row.get(1)?,
        day: row.get(2)?,
        model_display: row
            .get::<_, Option<String>>(4)?
            .unwrap_or_else(|| model.clone()),
        model_resolved: row
            .get::<_, Option<String>>(5)?
            .unwrap_or_else(|| model.clone()),
        model,
        workspace_key: row.get(6)?,
        workspace_name: row
            .get::<_, Option<String>>(7)?
            .unwrap_or_else(|| "未知工作区".to_owned()),
        session: row.get(8)?,
        native_id: row.get(9)?,
        tokens: Tokens {
            input_other: row.get(10)?,
            output: row.get(11)?,
            input_cache_read: row.get(12)?,
            input_cache_creation: row.get(13)?,
        },
        cache_creation_short: row.get(14)?,
        cache_creation_long: row.get(15)?,
        requests: row.get(16)?,
        metadata: RecordMetadata::default(),
        rate_key: row.get(17)?,
    })
}

/// Local filters shared by the summary and the requests table.
#[derive(Clone, Debug, Default, PartialEq, Eq, Hash)]
pub struct Filter {
    pub tool: Vec<String>,
    pub workspace: Vec<String>,
    pub model: Vec<String>,
    pub resolved: Vec<String>,
    pub local_device: Vec<String>,
    pub excluded_device_tools: Vec<(String, String)>,
    pub session: Option<String>,
    pub session_scope: Option<Vec<u8>>,
    pub start: Option<String>,
    pub end: Option<String>,
    pub from: Option<i64>,
    pub to: Option<i64>,
    pub empty: bool,
}

impl Filter {
    fn is_global_feed(&self) -> bool {
        !self.empty
            && self.tool.is_empty()
            && self.workspace.is_empty()
            && self.model.is_empty()
            && self.resolved.is_empty()
            && self.local_device.is_empty()
            && self.excluded_device_tools.is_empty()
            && self.session.is_none()
            && self.session_scope.is_none()
            && self.start.is_none()
            && self.end.is_none()
    }

    fn sql_without_time(
        &self,
        resolved_column: &str,
        has_device: bool,
        has_session_identity: bool,
        has_tool_instance: bool,
    ) -> (String, Vec<Value>) {
        let (mut clause, mut values) = self.sql_common(resolved_column, has_tool_instance);
        if has_device {
            if !self.local_device.is_empty() {
                let placeholders = vec!["?"; self.local_device.len()].join(",");
                let _ = write!(clause, " AND COALESCE(device, 'local') IN ({placeholders})");
                values.extend(self.local_device.iter().cloned().map(Value::from));
            }
            for (device, tool) in &self.excluded_device_tools {
                append_excluded_tool_clause(
                    &mut clause,
                    &mut values,
                    Some(device),
                    tool,
                    has_tool_instance,
                );
            }
        } else {
            if !self.local_device.is_empty()
                && !self.local_device.iter().any(|device| device == "local")
            {
                clause.push_str(" AND 0");
            }
            for (device, tool) in &self.excluded_device_tools {
                if device == "local" {
                    append_excluded_tool_clause(
                        &mut clause,
                        &mut values,
                        None,
                        tool,
                        has_tool_instance,
                    );
                }
            }
        }
        if let Some(session) = &self.session {
            if has_session_identity {
                clause.push_str(" AND (session_id = ? OR session = ?)");
                values.push(Value::from(session.clone()));
                values.push(Value::from(session.clone()));
            } else {
                clause.push_str(" AND session = ?");
                values.push(Value::from(session.clone()));
            }
        }
        if let Some(scope) = &self.session_scope {
            if has_session_identity {
                clause.push_str(" AND session_scope = ?");
                values.push(Value::from(scope.clone()));
            } else {
                clause.push_str(" AND 0");
            }
        }
        (clause, values)
    }

    fn legacy_sql(&self) -> (String, Vec<Value>) {
        let (mut clause, mut values) = self.sql_common("pricing_key", false);
        for (device, tool) in &self.excluded_device_tools {
            if device == "local" {
                append_excluded_tool_clause(&mut clause, &mut values, None, tool, false);
            }
        }
        (clause, values)
    }

    fn sql_common(&self, resolved_column: &str, has_tool_instance: bool) -> (String, Vec<Value>) {
        let placeholders = vec!["?"; Tool::ALL.len()].join(",");
        let mut clause = format!("WHERE tool IN ({placeholders})");
        let mut values: Vec<_> = Tool::ALL
            .iter()
            .map(|tool| Value::from(tool.id().to_owned()))
            .collect();
        if self.empty {
            clause.push_str(" AND 0");
        }
        append_tool_filter(&mut clause, &mut values, &self.tool, has_tool_instance);
        for (column, choices) in [
            ("workspace_key", &self.workspace),
            (resolved_column, &self.resolved),
        ] {
            append_list(&mut clause, &mut values, column, choices);
        }
        if !self.model.is_empty() {
            let mut expanded: Vec<String> = Vec::new();
            for model in &self.model {
                for variant in dm_core::model_identity_variants(model) {
                    let lower = variant.to_ascii_lowercase();
                    if !expanded.iter().any(|existing| existing == &lower) {
                        expanded.push(lower);
                    }
                }
            }
            if !expanded.is_empty() {
                let placeholders = vec!["?"; expanded.len()].join(",");
                let _ = write!(
                    clause,
                    " AND (LOWER(model) IN ({placeholders}) OR LOWER({resolved_column}) IN ({placeholders}))"
                );
                values.extend(expanded.iter().chain(&expanded).cloned().map(Value::from));
            }
        }
        for (predicate, value) in [
            (" AND day >= ?", self.start.clone().map(Value::from)),
            (" AND day <= ?", self.end.clone().map(Value::from)),
        ] {
            if let Some(value) = value {
                clause.push_str(predicate);
                values.push(value);
            }
        }
        (clause, values)
    }

    fn sql(
        &self,
        resolved_column: &str,
        has_device: bool,
        has_session_identity: bool,
        has_tool_instance: bool,
    ) -> (String, Vec<Value>) {
        let (mut clause, mut values) = self.sql_without_time(
            resolved_column,
            has_device,
            has_session_identity,
            has_tool_instance,
        );
        for (predicate, value) in [
            (" AND time >= ?", self.from.map(Value::from)),
            (" AND time < ?", self.to.map(Value::from)),
        ] {
            if let Some(value) = value {
                clause.push_str(predicate);
                values.push(value);
            }
        }
        (clause, values)
    }
}

fn append_tool_filter(
    clause: &mut String,
    values: &mut Vec<Value>,
    choices: &[String],
    has_tool_instance: bool,
) {
    if choices.is_empty() {
        return;
    }
    let mut parts = Vec::with_capacity(choices.len());
    for raw in choices {
        match dm_core::parse_tool_key(raw) {
            Some((base, Some(slug))) if has_tool_instance => {
                parts.push("(tool = ? AND COALESCE(tool_instance, '') = ?)");
                values.push(Value::from(base.id().to_owned()));
                values.push(Value::from(slug.to_owned()));
            }
            Some((_base, Some(_))) => {
                parts.push("0");
            }
            Some((base, None)) if has_tool_instance => {
                parts.push("(tool = ? AND COALESCE(tool_instance, '') = '')");
                values.push(Value::from(base.id().to_owned()));
            }
            Some((base, None)) => {
                parts.push("tool = ?");
                values.push(Value::from(base.id().to_owned()));
            }
            None => {
                parts.push("0");
            }
        }
    }
    let _ = write!(clause, " AND ({})", parts.join(" OR "));
}

fn append_excluded_tool_clause(
    clause: &mut String,
    values: &mut Vec<Value>,
    device: Option<&str>,
    tool: &str,
    has_tool_instance: bool,
) {
    let Some((base, slug)) = dm_core::parse_tool_key(tool) else {
        return;
    };
    if slug.is_some() && !has_tool_instance {
        return;
    }
    match (device, slug, has_tool_instance) {
        (Some(dev), Some(slug), true) => {
            clause.push_str(
                " AND NOT (COALESCE(device, 'local') = ? AND tool = ? AND COALESCE(tool_instance, '') = ?)",
            );
            values.push(Value::from(dev.to_owned()));
            values.push(Value::from(base.id().to_owned()));
            values.push(Value::from(slug.to_owned()));
        }
        (Some(dev), None, true) => {
            clause.push_str(
                " AND NOT (COALESCE(device, 'local') = ? AND tool = ? AND COALESCE(tool_instance, '') = '')",
            );
            values.push(Value::from(dev.to_owned()));
            values.push(Value::from(base.id().to_owned()));
        }
        (Some(dev), None, false) => {
            clause.push_str(" AND NOT (COALESCE(device, 'local') = ? AND tool = ?)");
            values.push(Value::from(dev.to_owned()));
            values.push(Value::from(base.id().to_owned()));
        }
        (None, Some(slug), true) => {
            clause.push_str(" AND NOT (tool = ? AND COALESCE(tool_instance, '') = ?)");
            values.push(Value::from(base.id().to_owned()));
            values.push(Value::from(slug.to_owned()));
        }
        (None, None, true) => {
            clause.push_str(" AND NOT (tool = ? AND COALESCE(tool_instance, '') = '')");
            values.push(Value::from(base.id().to_owned()));
        }
        (None, None, false) => {
            clause.push_str(" AND tool != ?");
            values.push(Value::from(base.id().to_owned()));
        }
        (_, Some(_), false) => {}
    }
}

fn append_list(clause: &mut String, values: &mut Vec<Value>, column: &str, choices: &[String]) {
    if !choices.is_empty() {
        let _ = write!(
            clause,
            " AND {column} IN ({})",
            vec!["?"; choices.len()].join(",")
        );
        values.extend(choices.iter().cloned().map(Value::from));
    }
}

/// A lightweight timestamped record projection for sub-day trend bucketing.
/// Weighted performance accumulators for a single trend bucket.
#[derive(Clone, Copy, Debug, Default)]
pub struct PerfBucket {
    pub speed_output: i64,
    pub speed_duration_ms: i64,
    pub ttft_sum_ms: i64,
    pub ttft_count: i64,
    pub cache_read: i64,
    pub input_total: i64,
}

impl PerfBucket {
    #[must_use]
    pub fn from_contributions(
        speed: Option<(i64, i64)>,
        ttft: Option<(i64, i64, i64)>,
        cache_read: i64,
        input_total: i64,
    ) -> Self {
        let mut bucket = Self::default();
        bucket.add(speed, ttft, cache_read, input_total);
        bucket
    }

    pub fn add(
        &mut self,
        speed: Option<(i64, i64)>,
        ttft: Option<(i64, i64, i64)>,
        cache_read: i64,
        input_total: i64,
    ) {
        if let Some((out, dur_ms)) = speed
            && out > 0
            && dur_ms > 0
        {
            self.speed_output = self.speed_output.saturating_add(out);
            self.speed_duration_ms = self.speed_duration_ms.saturating_add(dur_ms);
        }
        if let Some((sum_ms, count, _)) = ttft
            && sum_ms > 0
            && count > 0
        {
            self.ttft_sum_ms = self.ttft_sum_ms.saturating_add(sum_ms);
            self.ttft_count = self.ttft_count.saturating_add(count);
        }
        if input_total > 0 {
            self.cache_read = self.cache_read.saturating_add(cache_read.max(0));
            self.input_total = self.input_total.saturating_add(input_total);
        }
    }

    pub fn merge(&mut self, other: Self) {
        self.speed_output = self.speed_output.saturating_add(other.speed_output);
        self.speed_duration_ms = self
            .speed_duration_ms
            .saturating_add(other.speed_duration_ms);
        self.ttft_sum_ms = self.ttft_sum_ms.saturating_add(other.ttft_sum_ms);
        self.ttft_count = self.ttft_count.saturating_add(other.ttft_count);
        self.cache_read = self.cache_read.saturating_add(other.cache_read);
        self.input_total = self.input_total.saturating_add(other.input_total);
    }

    #[must_use]
    pub fn avg_speed_tok_s(&self) -> Option<f64> {
        if self.speed_output <= 0 || self.speed_duration_ms <= 0 {
            return None;
        }
        #[expect(clippy::cast_precision_loss, reason = "display ratio")]
        let speed = (self.speed_output as f64) * 1000.0 / (self.speed_duration_ms as f64);
        (speed > 0.0 && speed.is_finite()).then_some((speed * 10.0).round() / 10.0)
    }

    #[must_use]
    pub fn avg_ttft_ms(&self) -> Option<f64> {
        if self.ttft_sum_ms <= 0 || self.ttft_count <= 0 {
            return None;
        }
        #[expect(clippy::cast_precision_loss, reason = "display ratio")]
        let ms = (self.ttft_sum_ms as f64) / (self.ttft_count as f64);
        (ms > 0.0 && ms.is_finite()).then_some(ms.round())
    }

    #[must_use]
    pub fn cache_hit_rate(&self) -> Option<f64> {
        if self.input_total <= 0 {
            return None;
        }
        #[expect(clippy::cast_precision_loss, reason = "display ratio")]
        let rate = (self.cache_read as f64) / (self.input_total as f64);
        rate.is_finite().then_some(rate.clamp(0.0, 1.0))
    }
}

/// Lightweight per-request timing and cache sample for percentile trend charts.
#[derive(Debug, Clone)]
pub struct PerfSample {
    pub tool: Tool,
    pub tool_key: String,
    pub time: i64,
    pub day: String,
    pub model: String,
    pub speed: Option<(i64, i64)>,
    pub ttft_ms: Option<i64>,
    pub cache_read: i64,
    pub cache_write: i64,
    pub input_other: i64,
}

#[derive(Debug)]
pub struct TimedPoint {
    pub time: i64,
    pub tool: Tool,
    pub tool_key: String,
    pub model: String,
    pub model_display: String,
    pub tokens: i64,
    pub cost_cny: f64,
    pub perf: PerfBucket,
    pub speed: Option<(i64, i64)>,
    pub ttft_ms: Option<i64>,
    pub cache_read: i64,
    pub cache_write: i64,
    pub input_other: i64,
}

/// A total, denominated internally in CNY.
#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Totals {
    pub requests: i64,
    pub total_tokens: i64,
    pub credits: f64,
    #[serde(flatten)]
    pub tokens: Tokens,
    pub cost_cny: f64,
    pub cost: f64,
    pub cache_saved_cny: f64,
    /// Requests whose model has no price. Their cost is not in `cost_cny`.
    pub unpriced_requests: i64,
    #[serde(skip)]
    pub speed_output: i64,
    #[serde(skip)]
    pub speed_duration_ms: i64,
    #[serde(skip)]
    pub ttft_sum_ms: i64,
    #[serde(skip)]
    pub ttft_count: i64,
    #[serde(skip)]
    pub ttft_approx_count: i64,
}

impl Totals {
    /// Mean time to first token, rounded to the nearest positive millisecond.
    #[must_use]
    pub fn avg_ttft_ms(&self) -> Option<i64> {
        if self.ttft_sum_ms <= 0 || self.ttft_count <= 0 {
            return None;
        }
        let whole = self.ttft_sum_ms / self.ttft_count;
        let remainder = self.ttft_sum_ms % self.ttft_count;
        let round_up = remainder >= self.ttft_count - remainder;
        Some((whole + i64::from(round_up)).max(1))
    }

    /// Mark the average approximate only when every sample is approximate.
    #[must_use]
    pub fn avg_ttft_approx(&self) -> bool {
        self.ttft_count > 0 && self.ttft_approx_count == self.ttft_count
    }

    /// Weighted average output speed (`tokens / sec`) over requests with valid generation timing.
    #[must_use]
    #[expect(
        clippy::cast_precision_loss,
        reason = "token and duration totals fit comfortably in IEEE 754 precision for speed display"
    )]
    pub fn avg_speed_tok_s(&self) -> Option<f64> {
        if self.speed_output <= 0 || self.speed_duration_ms <= 0 {
            return None;
        }
        let speed = (self.speed_output as f64) / (self.speed_duration_ms as f64 / 1000.0);
        (speed.is_finite() && speed > 0.0).then_some(speed)
    }

    /// Fraction of prompt input served from cache (`cache_read / total_input`).
    #[must_use]
    #[expect(
        clippy::cast_precision_loss,
        reason = "token totals fit comfortably in IEEE 754 precision for ratio display"
    )]
    pub fn cache_hit_rate(&self) -> f64 {
        let total_input = self
            .tokens
            .input_other
            .saturating_add(self.tokens.input_cache_read)
            .saturating_add(self.tokens.input_cache_creation);
        if total_input <= 0 {
            0.0
        } else {
            self.tokens.input_cache_read as f64 / total_input as f64
        }
    }

    fn add(
        &mut self,
        record: &Record,
        quote: &Quote,
        speed: Option<(i64, i64)>,
        ttft: Option<(i64, i64, i64)>,
    ) {
        self.requests = self.requests.saturating_add(record.requests);
        self.total_tokens = self.total_tokens.saturating_add(record.tokens.total());
        self.credits += record.metadata.credits;
        self.tokens.input_other = self
            .tokens
            .input_other
            .saturating_add(record.tokens.input_other);
        self.tokens.output = self.tokens.output.saturating_add(record.tokens.output);
        self.tokens.input_cache_read = self
            .tokens
            .input_cache_read
            .saturating_add(record.tokens.input_cache_read);
        self.tokens.input_cache_creation = self
            .tokens
            .input_cache_creation
            .saturating_add(record.tokens.input_cache_creation);
        self.cost_cny += quote.cost_cny;
        self.cost = self.cost_cny;
        self.cache_saved_cny += quote.cache_saved_cny;
        self.unpriced_requests = self
            .unpriced_requests
            .saturating_add(quote.unpriced_requests);
        if let Some((out, dur_ms)) = speed
            && out > 0
            && dur_ms > 0
        {
            self.speed_output = self.speed_output.saturating_add(out);
            self.speed_duration_ms = self.speed_duration_ms.saturating_add(dur_ms);
        }
        if let Some((sum, count, approx)) = ttft
            && sum > 0
            && count > 0
        {
            self.ttft_sum_ms = self.ttft_sum_ms.saturating_add(sum);
            self.ttft_count = self.ttft_count.saturating_add(count);
            self.ttft_approx_count = self.ttft_approx_count.saturating_add(approx);
        }
    }
}

/// A local usage response before serialization of its dimensions.
#[derive(Default)]
pub struct Usage {
    pub totals: Totals,
    pub daily: BTreeMap<String, Totals>,
    pub tools: BTreeMap<String, Totals>,
    pub models: BTreeMap<String, Totals>,
    pub model_meta: BTreeMap<String, (String, BTreeSet<String>)>,
    pub workspaces: BTreeMap<String, (String, Totals)>,
    pub workspace_meta: BTreeMap<String, (BTreeSet<String>, BTreeSet<String>)>,
    pub daily_by_tool: BTreeMap<(String, String), (i64, f64)>,
    pub daily_by_model: BTreeMap<(String, String), (i64, f64)>,
    pub daily_perf_by_tool: BTreeMap<(String, String), PerfBucket>,
    pub daily_perf_by_model: BTreeMap<(String, String), PerfBucket>,
}

fn record_ttft(record: &Record) -> Option<(i64, i64, i64)> {
    dm_core::ttft_contribution(
        record.metadata.first_token_ms,
        record.requests,
        record.metadata.estimated_requests,
        record.metadata.ttft_approx,
    )
}

impl Usage {
    /// Fold a priced single record using its own timing metadata.
    pub fn add_record(&mut self, record: &Record, quote: &Quote, include_workspace: bool) {
        let speed = dm_core::speed_contribution(
            record.tokens.output,
            record.metadata.duration_ms,
            record.metadata.latency_ms,
            record.metadata.first_token_ms,
        );
        self.add_record_with_metrics(record, quote, include_workspace, speed, record_ttft(record));
    }

    /// Fold a priced record or pre-aggregated bucket with explicit speed and TTFT contributions.
    pub fn add_record_with_metrics(
        &mut self,
        record: &Record,
        quote: &Quote,
        include_workspace: bool,
        speed: Option<(i64, i64)>,
        ttft: Option<(i64, i64, i64)>,
    ) {
        let tool_key = record.tool_key();
        let canonical = dm_core::canonical_model_id(&record.model_resolved)
            .or_else(|| dm_core::canonical_model_id(&record.model));
        let model_key = canonical.map_or_else(|| record.model_resolved.clone(), str::to_owned);
        let default_display =
            canonical.map_or_else(|| record.model_display.clone(), dm_core::model_display);
        self.totals.add(record, quote, speed, ttft);
        self.daily
            .entry(record.day.clone())
            .or_default()
            .add(record, quote, speed, ttft);
        self.tools
            .entry(tool_key.clone())
            .or_default()
            .add(record, quote, speed, ttft);
        self.models
            .entry(model_key.clone())
            .or_default()
            .add(record, quote, speed, ttft);
        let meta = self
            .model_meta
            .entry(model_key.clone())
            .or_insert_with(|| (default_display, BTreeSet::new()));
        meta.1.insert(tool_key.clone());
        let tokens_total = record.tokens.total();
        let input_total = record.tokens.input_other
            + record.tokens.input_cache_read
            + record.tokens.input_cache_creation;
        let tool_cell = self
            .daily_by_tool
            .entry((record.day.clone(), tool_key.clone()))
            .or_default();
        tool_cell.0 = tool_cell.0.saturating_add(tokens_total);
        tool_cell.1 += quote.cost_cny;
        self.daily_perf_by_tool
            .entry((record.day.clone(), tool_key))
            .or_default()
            .add(speed, ttft, record.tokens.input_cache_read, input_total);
        let model_cell = self
            .daily_by_model
            .entry((record.day.clone(), model_key.clone()))
            .or_default();
        model_cell.0 = model_cell.0.saturating_add(tokens_total);
        model_cell.1 += quote.cost_cny;
        self.daily_perf_by_model
            .entry((record.day.clone(), model_key))
            .or_default()
            .add(speed, ttft, record.tokens.input_cache_read, input_total);
        if include_workspace {
            self.add_workspace_record_with_metrics(record, quote, speed, ttft);
        }
    }

    /// Fold a workspace-only bucket without duplicating the overall usage totals.
    pub fn add_workspace_record(&mut self, record: &Record, quote: &Quote) {
        let speed = dm_core::speed_contribution(
            record.tokens.output,
            record.metadata.duration_ms,
            record.metadata.latency_ms,
            record.metadata.first_token_ms,
        );
        self.add_workspace_record_with_metrics(record, quote, speed, record_ttft(record));
    }

    /// Fold a workspace-only bucket with explicit speed and TTFT contributions.
    pub fn add_workspace_record_with_metrics(
        &mut self,
        record: &Record,
        quote: &Quote,
        speed: Option<(i64, i64)>,
        ttft: Option<(i64, i64, i64)>,
    ) {
        self.workspaces
            .entry(record.workspace_key.clone())
            .or_insert_with(|| (record.workspace_name.clone(), Totals::default()))
            .1
            .add(record, quote, speed, ttft);
        let device = record
            .metadata
            .device
            .as_deref()
            .filter(|value| !value.is_empty())
            .unwrap_or("local");
        let meta = self
            .workspace_meta
            .entry(record.workspace_key.clone())
            .or_default();
        meta.0.insert(device.to_owned());
        meta.1.insert(record.tool_key());
    }
}

/// The projection of one stored request with its current price.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PricedRecord {
    #[serde(flatten)]
    pub record: Record,
    #[serde(flatten)]
    pub quote: Quote,
    pub total_tokens: i64,
}

/// The ordering key of the final request in a page, encoded as `time:id`.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct RecordCursor {
    pub time: i64,
    pub id: i64,
}

impl fmt::Display for RecordCursor {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "{}:{}", self.time, self.id)
    }
}

impl FromStr for RecordCursor {
    type Err = anyhow::Error;

    fn from_str(value: &str) -> Result<Self> {
        let (time, id) = value
            .split_once(':')
            .context("invalid record cursor: expected time:id")?;
        Ok(Self {
            time: time.parse().context("invalid record cursor time")?,
            id: id.parse().context("invalid record cursor id")?,
        })
    }
}

impl Serialize for RecordCursor {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_str(self)
    }
}

/// Where to start reading a page in descending `(time, id)` order.
#[derive(Clone, Copy, Debug)]
pub enum RecordPage {
    Offset(u32),
    After(RecordCursor),
}

/// One stable page of locally collected requests.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Page {
    pub rows: Vec<PricedRecord>,
    pub total: u64,
    pub limit: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub offset: Option<u32>,
    pub next_cursor: Option<RecordCursor>,
}
