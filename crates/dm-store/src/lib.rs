//! Isolated SQLite storage and read-only access to the old usage table.

use std::collections::BTreeMap;
use std::fmt::Write;
use std::fs::{self, File, OpenOptions};
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{Context, Result, ensure};
use dm_core::{
    CheckpointUpdate, PriceSettings, Pricer, Quote, Record, RecordMetadata, ScanCheckpoint, Tokens,
    Tool, ToolEvent,
};
use fs2::FileExt;
use rusqlite::types::Value;
use rusqlite::{
    Connection, OpenFlags, OptionalExtension, Row, TransactionBehavior, params, params_from_iter,
};
use serde::Serialize;

#[cfg(test)]
mod tests;

const APPLICATION_ID: i32 = 0x444D_5257;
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

const MIGRATIONS: &[&str] = &[SCHEMA_V1, COLLECTOR_CACHE_V2, RECORD_METADATA_V3];

/// The writer owns a per-directory lock for the lifespan of the scanner.
pub struct Writer {
    connection: Connection,
    _lock: File,
}

/// A path to a database opened read-only for every query.
#[derive(Clone)]
pub struct Reader {
    path: PathBuf,
    has_credits: bool,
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
        let reader = Reader {
            path: directory.join("usage.sqlite3"),
            has_credits: true,
        };
        let mut connection = Connection::open(&reader.path)?;
        connection.busy_timeout(Duration::from_secs(5))?;
        let application: i32 =
            connection.pragma_query_value(None, "application_id", |row| row.get(0))?;
        let version: i32 = connection.pragma_query_value(None, "user_version", |row| row.get(0))?;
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
        connection.pragma_update(None, "foreign_keys", true)?;
        if applied < MIGRATIONS.len() {
            let transaction =
                connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
            for (index, sql) in MIGRATIONS.iter().enumerate().skip(applied) {
                transaction.execute_batch(sql)?;
                transaction.pragma_update(None, "user_version", index + 1)?;
            }
            transaction.pragma_update(None, "application_id", APPLICATION_ID)?;
            transaction.commit()?;
        }
        connection.pragma_update(None, "journal_mode", "WAL")?;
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

    /// Replace a provider's usage and apply its file cache changes in the same transaction.
    ///
    /// # Errors
    ///
    /// Returns a SQLite error if the replacement cannot be committed.
    pub fn replace(
        &mut self,
        tool: Tool,
        records: &[Record],
        events: &[ToolEvent],
        checkpoint: &CheckpointUpdate,
    ) -> Result<()> {
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        transaction.execute("DELETE FROM usage_records WHERE tool = ?", [tool.id()])?;
        transaction.execute("DELETE FROM event_counts WHERE tool = ?", [tool.id()])?;
        {
            let mut insert = transaction.prepare(
                "INSERT INTO usage_records
                 (tool,time,day,workspace_key,workspace_name,model,model_display,model_resolved,rate_key,
                  i,o,cr,cc,cs,cl,req,session,native_id,device,model_provider,latency_ms,
                  first_token_ms,duration_ms,ttft_approx,credits,est_req,cost_estimated)
                 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)"
            )?;
            let price_settings = PriceSettings::default();
            let mut pricer = Pricer::new(&price_settings);
            for row in records {
                let tokens = row.tokens;
                let metadata = &row.metadata;
                insert.execute(params![
                    tool.id(),
                    row.time,
                    row.day,
                    row.workspace_key,
                    row.workspace_name,
                    row.model,
                    row.model_display,
                    row.model_resolved,
                    pricer.rate_key(row),
                    tokens.input_other,
                    tokens.output,
                    tokens.input_cache_read,
                    tokens.input_cache_creation,
                    row.cache_creation_short,
                    row.cache_creation_long,
                    row.requests,
                    row.session,
                    row.native_id,
                    metadata.device.as_deref().unwrap_or("local"),
                    metadata.model_provider,
                    metadata.latency_ms,
                    metadata.first_token_ms,
                    metadata.duration_ms,
                    metadata.ttft_approx,
                    metadata.credits,
                    metadata.estimated_requests,
                    metadata.cost_estimated,
                ])?;
            }
            let mut events_insert = transaction.prepare(
                "INSERT INTO event_counts (tool,day,name,count) VALUES (?,?,?,1)
                 ON CONFLICT(tool,day,name) DO UPDATE SET count = count + 1",
            )?;
            for event in events {
                events_insert.execute(params![tool.id(), event.day, event.name])?;
            }

            transaction.execute(
                "INSERT INTO scan_state(tool, identity) VALUES (?, ?)
                 ON CONFLICT(tool) DO UPDATE SET identity = excluded.identity",
                params![tool.id(), checkpoint.identity],
            )?;
            if checkpoint.reset {
                transaction.execute("DELETE FROM scan_files WHERE tool = ?", [tool.id()])?;
            } else if !checkpoint.removed.is_empty() {
                let mut delete =
                    transaction.prepare("DELETE FROM scan_files WHERE tool = ? AND path = ?")?;
                for path in &checkpoint.removed {
                    delete.execute(params![tool.id(), path])?;
                }
            }
            let mut cache = transaction.prepare(
                "INSERT INTO scan_files(tool, path, payload) VALUES (?, ?, ?)
                 ON CONFLICT(tool, path) DO UPDATE SET payload = excluded.payload",
            )?;
            for (path, payload) in &checkpoint.changed {
                cache.execute(params![tool.id(), path, payload])?;
            }
        }
        transaction.commit()?;
        Ok(())
    }
}

impl Reader {
    /// Validate a legacy database without creating a writer or running migrations.
    ///
    /// # Errors
    ///
    /// Returns an error if the file or expected usage table is unavailable.
    pub fn legacy(path: PathBuf) -> Result<Self> {
        let mut reader = Self {
            path,
            has_credits: false,
        };
        let connection = reader.connection()?;
        connection.prepare("SELECT tool, time, day, i, o, cr, cc FROM usage_records LIMIT 0")?;
        reader.has_credits = connection.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('usage_records') WHERE name = 'credits')",
            [],
            |row| row.get(0),
        )?;
        Ok(reader)
    }

    fn connection(&self) -> Result<Connection> {
        let connection = Connection::open_with_flags(&self.path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        connection.busy_timeout(Duration::from_secs(5))?;
        Ok(connection)
    }

    /// Summarize the selected rows under the current pricing settings.
    ///
    /// # Errors
    ///
    /// Returns an error if the read-only SQL query fails.
    pub fn usage(&self, filter: &Filter, settings: &PriceSettings) -> Result<Usage> {
        let mut connection = self.connection()?;
        let snapshot = connection.transaction()?;
        let (clause, values) = filter.sql("model_resolved");
        // Unknown rates in pre-migration rows still need per-request classification.
        // Keep inconsistent cache splits separate so clamping remains per request.
        let (credits, credit_group) = if self.has_credits {
            ("COALESCE(SUM(credits), 0.0)", ", credits > 0")
        } else {
            ("0.0", "")
        };
        let mut select = snapshot.prepare(&format!(
            "SELECT tool, MIN(time), day, model, model_display, model_resolved, workspace_key,
                    workspace_name, NULL, NULL, SUM(i), SUM(o), SUM(cr), SUM(cc),
                    SUM(cs), SUM(cl), SUM(req), rate_key, {credits}
             FROM usage_records {clause}
             GROUP BY tool, day, model, model_display, model_resolved, workspace_key,
                      workspace_name, rate_key,
                      CASE WHEN rate_key IS NULL OR COALESCE(cs,0) + COALESCE(cl,0) > cc THEN id END
                      {credit_group}"
        ))?;
        let mut rows = select.query(params_from_iter(values))?;
        let mut usage = Usage::default();
        let mut pricer = Pricer::new(settings);
        while let Some(row) = rows.next()? {
            let mut record = record(row)?;
            record.metadata.credits = row.get(18)?;
            usage.add(&record, &pricer.quote(&record), true);
        }
        if filter.workspace.is_empty()
            && filter.from.is_none()
            && filter.to.is_none()
            && snapshot.table_exists(None, "usage_daily_legacy")?
        {
            let (clause, values) = filter.sql("pricing_key");
            let mut select = snapshot.prepare(&format!(
                "SELECT tool, 0, day, model, display, pricing_key, '__legacy__', NULL,
                        NULL, NULL, i, o, cr, cc, cs, cl, req, rate_key, credits
                 FROM usage_daily_legacy {clause}"
            ))?;
            let mut rows = select.query(params_from_iter(values))?;
            while let Some(row) = rows.next()? {
                let mut record = record(row)?;
                record.metadata.credits = row.get(18)?;
                usage.add(&record, &pricer.quote(&record), false);
            }
        }
        Ok(usage)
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
        offset: u32,
        settings: &PriceSettings,
    ) -> Result<Page> {
        let mut connection = self.connection()?;
        let snapshot = connection.transaction()?;
        let (clause, mut values) = filter.sql("model_resolved");
        let total = snapshot.query_row(
            &format!("SELECT COUNT(*) FROM usage_records {clause}"),
            params_from_iter(&values),
            |row| row.get(0),
        )?;
        values.extend([i64::from(limit).into(), i64::from(offset).into()]);
        let mut select = snapshot.prepare(&format!(
            "SELECT {} FROM usage_records {clause} ORDER BY time DESC, id DESC LIMIT ? OFFSET ?",
            columns(&snapshot)?
        ))?;
        let mut query = select.query(params_from_iter(values))?;
        let mut rows = Vec::new();
        let mut pricer = Pricer::new(settings);
        while let Some(row) = query.next()? {
            let record = record(row)?;
            let mut record = record;
            record.metadata = read_metadata(row)?;
            rows.push(PricedRecord {
                total_tokens: record.tokens.total(),
                quote: pricer.quote(&record),
                record,
            });
        }
        Ok(Page {
            rows,
            total,
            limit,
            offset,
        })
    }
}

fn columns(connection: &Connection) -> Result<String> {
    let names: Vec<String> = connection
        .prepare("SELECT name FROM pragma_table_info('usage_records')")?
        .query_map([], |row| row.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    let optional = |name: &'static str, fallback: &'static str| {
        if names.iter().any(|column| column == name) {
            name
        } else {
            fallback
        }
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
    ] {
        projection.push_str(", ");
        projection.push_str(optional(name, fallback));
    }
    // The old flag also cached pricing estimates; only opaque Cursor totals
    // carry a source estimate that must survive a price change.
    projection.push_str(if names.iter().any(|column| column == "ttft_approx") {
        ", cost_estimated"
    } else if names.iter().any(|column| column == "cost_estimated") {
        ", CASE WHEN tool = 'cursor' AND req = 0 THEN cost_estimated ELSE 0 END"
    } else {
        ", 0"
    });
    Ok(projection)
}

fn read_metadata(row: &Row<'_>) -> rusqlite::Result<RecordMetadata> {
    Ok(RecordMetadata {
        device: row.get(18)?,
        model_provider: row.get(19)?,
        latency_ms: row.get(20)?,
        first_token_ms: row.get(21)?,
        duration_ms: row.get(22)?,
        ttft_approx: row.get(23)?,
        credits: row.get(24)?,
        estimated_requests: row.get(25)?,
        cost_estimated: row.get(26)?,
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
#[derive(Default)]
pub struct Filter {
    pub tool: Vec<String>,
    pub workspace: Vec<String>,
    pub model: Vec<String>,
    pub resolved: Vec<String>,
    pub start: Option<String>,
    pub end: Option<String>,
    pub from: Option<i64>,
    pub to: Option<i64>,
    pub empty: bool,
}

impl Filter {
    fn sql(&self, resolved_column: &str) -> (String, Vec<Value>) {
        let placeholders = vec!["?"; Tool::ALL.len()].join(",");
        let mut clause = format!("WHERE tool IN ({placeholders})");
        let mut values: Vec<_> = Tool::ALL
            .iter()
            .map(|tool| Value::from(tool.id().to_owned()))
            .collect();
        if self.empty {
            clause.push_str(" AND 0");
        }
        for (column, choices) in [
            ("tool", &self.tool),
            ("workspace_key", &self.workspace),
            (resolved_column, &self.resolved),
        ] {
            append_list(&mut clause, &mut values, column, choices);
        }
        if !self.model.is_empty() {
            let placeholders = vec!["?"; self.model.len()].join(",");
            let _ = write!(
                clause,
                " AND (model IN ({placeholders}) OR {resolved_column} IN ({placeholders}))"
            );
            values.extend(
                self.model
                    .iter()
                    .chain(&self.model)
                    .cloned()
                    .map(Value::from),
            );
        }
        for (predicate, value) in [
            (" AND day >= ?", self.start.clone().map(Value::from)),
            (" AND day <= ?", self.end.clone().map(Value::from)),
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
}

impl Totals {
    fn add(&mut self, record: &Record, quote: &Quote) {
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
    }
}

/// A local usage response before serialization of its dimensions.
#[derive(Default)]
pub struct Usage {
    pub totals: Totals,
    pub daily: BTreeMap<String, Totals>,
    pub tools: BTreeMap<Tool, Totals>,
    pub models: BTreeMap<String, Totals>,
    pub workspaces: BTreeMap<String, (String, Totals)>,
}

impl Usage {
    fn add(&mut self, record: &Record, quote: &Quote, include_workspace: bool) {
        self.totals.add(record, quote);
        self.daily
            .entry(record.day.clone())
            .or_default()
            .add(record, quote);
        self.tools
            .entry(record.tool)
            .or_default()
            .add(record, quote);
        self.models
            .entry(record.model_resolved.clone())
            .or_default()
            .add(record, quote);
        if include_workspace {
            self.workspaces
                .entry(record.workspace_key.clone())
                .or_insert_with(|| (record.workspace_name.clone(), Totals::default()))
                .1
                .add(record, quote);
        }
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

/// One stable page of locally collected requests.
#[derive(Serialize)]
pub struct Page {
    pub rows: Vec<PricedRecord>,
    pub total: u64,
    pub limit: u32,
    pub offset: u32,
}
