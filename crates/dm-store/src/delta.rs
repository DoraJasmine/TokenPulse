//! Per-file incremental delta ingestion, conflict arbitration, and local rollup refresh.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::PathBuf;
use std::sync::LazyLock;

use anyhow::Result;
use dm_core::{
    FileAction, FileContribution, PriceSettings, Pricer, SessionKey, SessionObservationRow,
    SourceDelta, SourceFileCheckpoint, SyncOutcome, Tool, ToolCheckpoint, UsageRow, Workspace,
    cursor_assumed_split,
};
use rusqlite::{OptionalExtension, Transaction, TransactionBehavior, params};

use super::{Writer, refresh_rollups, sessions};

pub(super) const MIGRATION: &str = "
CREATE TABLE source_config_state (
  tool           TEXT PRIMARY KEY NOT NULL,
  parser_version INTEGER NOT NULL,
  config_hash    BLOB NOT NULL
);

CREATE TABLE source_files (
  file_id      INTEGER PRIMARY KEY,
  tool         TEXT NOT NULL,
  path         BLOB NOT NULL,
  priority     INTEGER NOT NULL,
  mtime_ns     INTEGER NOT NULL,
  size         INTEGER NOT NULL,
  deps_hash    BLOB NOT NULL,
  format       INTEGER NOT NULL,
  record_count INTEGER NOT NULL DEFAULT 0,
  cursor_blob  BLOB,
  UNIQUE (tool, path)
);
CREATE INDEX idx_source_files_tool ON source_files(tool);

CREATE TABLE record_conflicts (
  tool           TEXT NOT NULL,
  record_key     BLOB NOT NULL,
  source_file_id INTEGER NOT NULL REFERENCES source_files(file_id) ON DELETE CASCADE,
  priority       INTEGER NOT NULL,
  mtime_ns       INTEGER NOT NULL,
  PRIMARY KEY (tool, record_key, source_file_id)
);
CREATE INDEX idx_conflicts_file ON record_conflicts(source_file_id);

CREATE TABLE session_observations (
  source_file_id  INTEGER NOT NULL REFERENCES source_files(file_id) ON DELETE CASCADE,
  tool            TEXT NOT NULL,
  scope           BLOB NOT NULL,
  session_id      TEXT NOT NULL,
  workspace_key   TEXT NOT NULL,
  workspace_name  TEXT NOT NULL,
  title           TEXT,
  created_at      INTEGER,
  updated_at      INTEGER,
  archived        INTEGER NOT NULL,
  from_state      INTEGER NOT NULL,
  PRIMARY KEY (source_file_id, scope, session_id)
);
CREATE INDEX idx_session_obs_identity ON session_observations(tool, scope, session_id);

CREATE TABLE file_event_counts (
  source_file_id INTEGER NOT NULL REFERENCES source_files(file_id) ON DELETE CASCADE,
  day            TEXT NOT NULL,
  name           TEXT NOT NULL,
  count          INTEGER NOT NULL,
  PRIMARY KEY (source_file_id, day, name)
);

CREATE TABLE cursor_account_cells (
  source_file_id INTEGER NOT NULL REFERENCES source_files(file_id) ON DELETE CASCADE,
  record_key     BLOB NOT NULL,
  time           INTEGER NOT NULL,
  day            TEXT NOT NULL,
  model          TEXT NOT NULL,
  model_display  TEXT NOT NULL,
  model_resolved TEXT NOT NULL,
  raw_tokens     INTEGER NOT NULL,
  PRIMARY KEY (source_file_id, record_key)
);
CREATE INDEX idx_cursor_cells_day ON cursor_account_cells(day);

ALTER TABLE usage_records ADD COLUMN source_file_id INTEGER REFERENCES source_files(file_id) ON DELETE CASCADE;
ALTER TABLE usage_records ADD COLUMN row_seq INTEGER NOT NULL DEFAULT 0;
ALTER TABLE usage_records ADD COLUMN extra TEXT;
CREATE INDEX idx_usage_source_file ON usage_records(source_file_id);
CREATE INDEX idx_usage_time_id ON usage_records(time DESC, id DESC);";

struct DeltaTracker {
    changed: bool,
    dirty_days: BTreeSet<(String, String)>,
    dirty_events: BTreeSet<(String, String)>,
    dirty_sessions: BTreeSet<(Vec<u8>, String)>,
    linked_sessions: BTreeSet<(Vec<u8>, String)>,
    cursor_days: BTreeSet<String>,
    orphan_candidates: Vec<(Vec<u8>, i64)>,
}

impl DeltaTracker {
    fn new() -> Self {
        Self {
            changed: false,
            dirty_days: BTreeSet::new(),
            dirty_events: BTreeSet::new(),
            dirty_sessions: BTreeSet::new(),
            linked_sessions: BTreeSet::new(),
            cursor_days: BTreeSet::new(),
            orphan_candidates: Vec::new(),
        }
    }
}

impl Writer {
    /// Load lightweight per-file checkpoints for `tool` (without historical records).
    ///
    /// # Errors
    ///
    /// Returns a SQLite error if the checkpoint tables cannot be queried.
    pub fn load_checkpoint(&self, tool: Tool) -> Result<Option<ToolCheckpoint>> {
        let Some((parser_version, config_hash)) = self
            .connection
            .query_row(
                "SELECT parser_version, config_hash FROM source_config_state WHERE tool = ?",
                [tool.id()],
                |row| Ok((row.get::<_, u32>(0)?, row.get::<_, Vec<u8>>(1)?)),
            )
            .optional()?
        else {
            return Ok(None);
        };
        let mut stmt = self.connection.prepare(
            "SELECT path, priority, mtime_ns, size, deps_hash, format, record_count, cursor_blob
             FROM source_files WHERE tool = ?",
        )?;
        let files = stmt
            .query_map([tool.id()], |row| {
                Ok(SourceFileCheckpoint {
                    path: row.get(0)?,
                    priority: usize::try_from(row.get::<_, i64>(1)?.max(0)).unwrap_or(0),
                    mtime_ns: row.get(2)?,
                    size: u64::try_from(row.get::<_, i64>(3)?.max(0)).unwrap_or(0),
                    deps_hash: row.get(4)?,
                    format: u8::try_from(row.get::<_, i64>(5)?.clamp(0, 255)).unwrap_or(0),
                    record_count: u64::try_from(row.get::<_, i64>(6)?.max(0)).unwrap_or(0),
                    cursor_blob: row.get(7)?,
                })
            })?
            .collect::<rusqlite::Result<_>>()?;
        Ok(Some(ToolCheckpoint {
            parser_version,
            config_hash,
            files,
        }))
    }

    /// Commit a per-file incremental delta atomically, refreshing only affected rollups.
    ///
    /// # Errors
    ///
    /// Returns a SQLite error if the transaction fails.
    pub fn apply_delta(&mut self, delta: &SourceDelta) -> Result<SyncOutcome> {
        let tool = delta.tool.id();
        let tx = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut tracker = DeltaTracker::new();
        let price_settings = PriceSettings::default();
        let mut pricer = Pricer::new(&price_settings);

        if delta.reset {
            reset_tool(&tx, delta.tool, &mut tracker)?;
        }

        tx.execute(
            "INSERT INTO source_config_state (tool, parser_version, config_hash) VALUES (?1, ?2, ?3)
             ON CONFLICT(tool) DO UPDATE SET
               parser_version = excluded.parser_version,
               config_hash = excluded.config_hash
             WHERE parser_version IS NOT excluded.parser_version
                OR config_hash IS NOT excluded.config_hash",
            params![tool, delta.parser_version, delta.config_hash],
        )?;

        for action in &delta.actions {
            match action {
                FileAction::TouchStamp(cp) => {
                    let file_id = upsert_source_file(&tx, tool, cp)?;
                    if delta.order_by_mtime {
                        recheck_mtime_conflicts(&tx, delta.tool, file_id, cp, &mut tracker)?;
                    }
                }
                FileAction::Remove { path } => {
                    remove_source_file(&tx, delta.tool, path, &mut tracker)?;
                }
                FileAction::Replace(contrib) => {
                    apply_replace(&tx, delta, contrib, &mut pricer, &mut tracker)?;
                }
                FileAction::Append(contrib) => {
                    apply_append(&tx, delta, contrib, &mut pricer, &mut tracker)?;
                }
            }
        }

        let rescan_paths = collect_rescan_paths(&tx, tool, &tracker.orphan_candidates)?;
        refresh_events(&tx, tool, &tracker.dirty_events, &mut tracker.changed)?;
        if delta.tool == Tool::Antigravity {
            tracker.dirty_sessions.append(&mut tracker.linked_sessions);
        }
        sessions::merge_dirty(&tx, tool, &mut tracker.dirty_sessions)?;

        if matches!(delta.tool, Tool::KimiCode | Tool::Antigravity) {
            let mut affected = tracker.dirty_sessions;
            affected.extend(tracker.linked_sessions);
            sync_session_workspaces(
                &tx,
                tool,
                &affected,
                &mut tracker.dirty_days,
                &mut tracker.changed,
            )?;
        }

        if delta.tool == Tool::Cursor && !tracker.cursor_days.is_empty() {
            reconcile_cursor_days(
                &tx,
                &tracker.cursor_days,
                &mut pricer,
                &mut tracker.dirty_days,
                &mut tracker.changed,
            )?;
        }

        if !tracker.dirty_days.is_empty() {
            refresh_rollups(&tx, tool, &tracker.dirty_days)?;
        }

        tx.commit()?;
        Ok(SyncOutcome {
            changed: tracker.changed,
            rescan_paths,
        })
    }
}

fn reset_tool(
    tx: &Transaction<'_>,
    tool_enum: Tool,
    tracker: &mut DeltaTracker,
) -> rusqlite::Result<()> {
    let tool = tool_enum.id();
    {
        let mut stmt = tx.prepare_cached(
            "SELECT DISTINCT COALESCE(device, 'local'), day FROM usage_records WHERE tool = ?",
        )?;
        let mut rows = stmt.query([tool])?;
        while let Some(row) = rows.next()? {
            let device: String = row.get(0)?;
            let day: String = row.get(1)?;
            if tool_enum == Tool::Cursor {
                tracker.cursor_days.insert(day.clone());
            }
            tracker.dirty_days.insert((device, day));
        }
    }
    tx.execute("DELETE FROM source_files WHERE tool = ?", [tool])?;
    tracker.changed |= tx.execute("DELETE FROM usage_records WHERE tool = ?", [tool])? != 0;
    tracker.changed |= tx.execute("DELETE FROM event_counts WHERE tool = ?", [tool])? != 0;
    tx.execute("DELETE FROM session_aliases WHERE tool = ?", [tool])?;
    tx.execute("DELETE FROM session_index WHERE tool = ?", [tool])?;
    tx.execute("DELETE FROM scan_state WHERE tool = ?", [tool])?;
    Ok(())
}

fn upsert_source_file(
    tx: &Transaction<'_>,
    tool: &str,
    cp: &SourceFileCheckpoint,
) -> rusqlite::Result<i64> {
    let priority = i64::try_from(cp.priority).unwrap_or(i64::MAX);
    let size = i64::try_from(cp.size).unwrap_or(i64::MAX);
    let record_count = i64::try_from(cp.record_count).unwrap_or(i64::MAX);
    let existing: Option<i64> = tx
        .prepare_cached("SELECT file_id FROM source_files WHERE tool = ?1 AND path = ?2")?
        .query_row(params![tool, cp.path], |row| row.get(0))
        .optional()?;
    if let Some(file_id) = existing {
        tx.prepare_cached(
            "UPDATE source_files
             SET priority = ?1, mtime_ns = ?2, size = ?3, deps_hash = ?4,
                 format = ?5, record_count = ?6, cursor_blob = ?7
             WHERE file_id = ?8",
        )?
        .execute(params![
            priority,
            cp.mtime_ns,
            size,
            cp.deps_hash,
            i64::from(cp.format),
            record_count,
            cp.cursor_blob,
            file_id,
        ])?;
        Ok(file_id)
    } else {
        tx.prepare_cached(
            "INSERT INTO source_files
               (tool, path, priority, mtime_ns, size, deps_hash, format, record_count, cursor_blob)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        )?
        .execute(params![
            tool,
            cp.path,
            priority,
            cp.mtime_ns,
            size,
            cp.deps_hash,
            i64::from(cp.format),
            record_count,
            cp.cursor_blob,
        ])?;
        Ok(tx.last_insert_rowid())
    }
}

fn collect_file_effects(
    tx: &Transaction<'_>,
    tool_enum: Tool,
    file_id: i64,
    tracker: &mut DeltaTracker,
) -> rusqlite::Result<()> {
    let tool = tool_enum.id();
    {
        let mut stmt = tx.prepare_cached(
            "SELECT DISTINCT COALESCE(device, 'local'), day
             FROM usage_records WHERE source_file_id = ?",
        )?;
        let mut rows = stmt.query([file_id])?;
        while let Some(row) = rows.next()? {
            let device: String = row.get(0)?;
            let day: String = row.get(1)?;
            if tool_enum == Tool::Cursor {
                tracker.cursor_days.insert(day.clone());
            }
            tracker.dirty_days.insert((device, day));
        }
    }
    if tool_enum == Tool::Cursor {
        let mut stmt = tx.prepare_cached(
            "SELECT DISTINCT day FROM cursor_account_cells WHERE source_file_id = ?",
        )?;
        let mut rows = stmt.query([file_id])?;
        while let Some(row) = rows.next()? {
            tracker.cursor_days.insert(row.get(0)?);
        }
    }
    {
        let mut stmt =
            tx.prepare_cached("SELECT day, name FROM file_event_counts WHERE source_file_id = ?")?;
        let mut rows = stmt.query([file_id])?;
        while let Some(row) = rows.next()? {
            tracker.dirty_events.insert((row.get(0)?, row.get(1)?));
        }
    }
    {
        let mut stmt = tx.prepare_cached(
            "SELECT scope, session_id FROM session_observations WHERE source_file_id = ?",
        )?;
        let mut rows = stmt.query([file_id])?;
        while let Some(row) = rows.next()? {
            tracker.dirty_sessions.insert((row.get(0)?, row.get(1)?));
        }
    }
    {
        let mut stmt = tx.prepare_cached(
            "SELECT c2.record_key, c2.source_file_id
             FROM record_conflicts c1
             JOIN record_conflicts c2
               ON c2.tool = c1.tool AND c2.record_key = c1.record_key
              AND c2.source_file_id != c1.source_file_id
             WHERE c1.tool = ?1 AND c1.source_file_id = ?2",
        )?;
        let mut rows = stmt.query(params![tool, file_id])?;
        while let Some(row) = rows.next()? {
            tracker.orphan_candidates.push((row.get(0)?, row.get(1)?));
        }
    }
    Ok(())
}

fn remove_source_file(
    tx: &Transaction<'_>,
    tool_enum: Tool,
    path: &[u8],
    tracker: &mut DeltaTracker,
) -> rusqlite::Result<()> {
    let tool = tool_enum.id();
    let Some(file_id): Option<i64> = tx
        .prepare_cached("SELECT file_id FROM source_files WHERE tool = ?1 AND path = ?2")?
        .query_row(params![tool, path], |row| row.get(0))
        .optional()?
    else {
        return Ok(());
    };
    collect_file_effects(tx, tool_enum, file_id, tracker)?;
    let had_usage: bool = tx
        .prepare_cached("SELECT EXISTS(SELECT 1 FROM usage_records WHERE source_file_id = ?)")?
        .query_row([file_id], |row| row.get(0))?;
    tx.prepare_cached("DELETE FROM source_files WHERE file_id = ?")?
        .execute([file_id])?;
    tracker.changed |= had_usage;
    Ok(())
}

fn apply_replace(
    tx: &Transaction<'_>,
    delta: &SourceDelta,
    contrib: &FileContribution,
    pricer: &mut Pricer<'_>,
    tracker: &mut DeltaTracker,
) -> Result<()> {
    let tool = delta.tool.id();
    let existing: Option<i64> = tx
        .prepare_cached("SELECT file_id FROM source_files WHERE tool = ?1 AND path = ?2")?
        .query_row(params![tool, contrib.checkpoint.path], |row| row.get(0))
        .optional()?;
    let Some(file_id) = existing else {
        let file_id = upsert_source_file(tx, tool, &contrib.checkpoint)?;
        return write_contribution(tx, file_id, delta, contrib, false, pricer, tracker);
    };

    // Snapshot previous file-owned usage rows so unchanged keys keep their SQLite row `id`.
    let mut prev_rows = HashMap::<Vec<u8>, (i64, String, String)>::new();
    if !contrib.is_account_cache {
        let mut stmt = tx.prepare_cached(
            "SELECT id, record_key, COALESCE(device, 'local'), day
             FROM usage_records WHERE source_file_id = ?",
        )?;
        let mut rows = stmt.query([file_id])?;
        while let Some(row) = rows.next()? {
            prev_rows.insert(row.get(1)?, (row.get(0)?, row.get(2)?, row.get(3)?));
        }
    }

    // Collect previous sidecar effects (events, sessions, cursor cells, conflict runner-ups).
    if delta.tool == Tool::Cursor {
        let mut stmt = tx.prepare_cached(
            "SELECT DISTINCT day FROM cursor_account_cells WHERE source_file_id = ?",
        )?;
        let mut rows = stmt.query([file_id])?;
        while let Some(row) = rows.next()? {
            tracker.cursor_days.insert(row.get(0)?);
        }
    }
    {
        let mut stmt =
            tx.prepare_cached("SELECT day, name FROM file_event_counts WHERE source_file_id = ?")?;
        let mut rows = stmt.query([file_id])?;
        while let Some(row) = rows.next()? {
            tracker.dirty_events.insert((row.get(0)?, row.get(1)?));
        }
    }
    {
        let mut stmt = tx.prepare_cached(
            "SELECT scope, session_id FROM session_observations WHERE source_file_id = ?",
        )?;
        let mut rows = stmt.query([file_id])?;
        while let Some(row) = rows.next()? {
            tracker.dirty_sessions.insert((row.get(0)?, row.get(1)?));
        }
    }
    let mut conflicted_keys = HashSet::<Vec<u8>>::new();
    {
        let mut stmt = tx.prepare_cached(
            "SELECT c2.record_key, c2.source_file_id
             FROM record_conflicts c1
             JOIN record_conflicts c2
               ON c2.tool = c1.tool AND c2.record_key = c1.record_key
              AND c2.source_file_id != c1.source_file_id
             WHERE c1.tool = ?1 AND c1.source_file_id = ?2",
        )?;
        let mut rows = stmt.query(params![tool, file_id])?;
        while let Some(row) = rows.next()? {
            let record_key: Vec<u8> = row.get(0)?;
            let other_id: i64 = row.get(1)?;
            conflicted_keys.insert(record_key.clone());
            tracker.orphan_candidates.push((record_key, other_id));
        }
    }

    tx.prepare_cached("DELETE FROM record_conflicts WHERE source_file_id = ?")?
        .execute([file_id])?;
    tx.prepare_cached("DELETE FROM session_observations WHERE source_file_id = ?")?
        .execute([file_id])?;
    tx.prepare_cached("DELETE FROM file_event_counts WHERE source_file_id = ?")?
        .execute([file_id])?;
    tx.prepare_cached("DELETE FROM cursor_account_cells WHERE source_file_id = ?")?
        .execute([file_id])?;
    let file_id = upsert_source_file(tx, tool, &contrib.checkpoint)?;

    if contrib.is_account_cache {
        write_contribution(tx, file_id, delta, contrib, false, pricer, tracker)
    } else {
        write_replace_contribution(
            tx,
            file_id,
            delta,
            contrib,
            &mut prev_rows,
            &conflicted_keys,
            pricer,
            tracker,
        )
    }
}

#[allow(clippy::too_many_arguments)]
fn write_replace_contribution(
    tx: &Transaction<'_>,
    file_id: i64,
    delta: &SourceDelta,
    contrib: &FileContribution,
    prev_rows: &mut HashMap<Vec<u8>, (i64, String, String)>,
    conflicted_keys: &HashSet<Vec<u8>>,
    pricer: &mut Pricer<'_>,
    tracker: &mut DeltaTracker,
) -> Result<()> {
    let tool = delta.tool.id();
    let incoming_priority = i64::try_from(contrib.checkpoint.priority).unwrap_or(i64::MAX);
    let mut restored_conflicts = false;
    for (offset, row) in contrib.rows.iter().enumerate() {
        let row_seq = i64::try_from(offset).unwrap_or(i64::MAX);
        if let Some((existing_id, old_device, old_day)) = prev_rows.remove(&row.key) {
            update_owned_row_if_changed(
                tx,
                delta.tool,
                existing_id,
                file_id,
                &contrib.checkpoint,
                row,
                row_seq,
                &old_device,
                &old_day,
                pricer,
                tracker,
            )?;
            if conflicted_keys.contains(&row.key) {
                tx.prepare_cached(
                    "INSERT INTO record_conflicts (tool, record_key, source_file_id, priority, mtime_ns)
                     VALUES (?1, ?2, ?3, ?4, ?5)
                     ON CONFLICT(tool, record_key, source_file_id) DO UPDATE SET
                       priority = excluded.priority,
                       mtime_ns = excluded.mtime_ns",
                )?
                .execute(params![
                    tool,
                    row.key,
                    file_id,
                    incoming_priority,
                    contrib.checkpoint.mtime_ns,
                ])?;
                restored_conflicts = true;
            }
        } else {
            upsert_usage_row(
                tx,
                file_id,
                delta,
                &contrib.checkpoint,
                row,
                row_seq,
                pricer,
                tracker,
            )?;
        }
    }
    if restored_conflicts && delta.order_by_mtime {
        recheck_mtime_conflicts(tx, delta.tool, file_id, &contrib.checkpoint, tracker)?;
    }
    if !prev_rows.is_empty() {
        let mut delete = tx.prepare_cached("DELETE FROM usage_records WHERE id = ?")?;
        for (_, (id, old_device, old_day)) in prev_rows.drain() {
            if delete.execute([id])? != 0 {
                tracker.changed = true;
                tracker.dirty_days.insert((old_device, old_day.clone()));
                if delta.tool == Tool::Cursor {
                    tracker.cursor_days.insert(old_day);
                }
            }
        }
    }
    write_sidecars(tx, file_id, delta.tool.id(), contrib, false, tracker)
}

fn row_tool_instance<'a>(checkpoint: &'a SourceFileCheckpoint, row: &'a UsageRow) -> &'a str {
    row.record
        .metadata
        .tool_instance
        .as_deref()
        .filter(|s| dm_core::is_valid_kettu_slug(s))
        .or_else(|| {
            std::str::from_utf8(&checkpoint.path)
                .ok()
                .and_then(dm_core::kettu_slug_from_path)
        })
        .or_else(|| {
            row.session_key
                .as_ref()
                .and_then(|sk| std::str::from_utf8(&sk.scope).ok())
                .and_then(dm_core::kettu_slug_from_path)
        })
        .unwrap_or("")
}

#[allow(clippy::too_many_arguments)]
fn update_owned_row_if_changed(
    tx: &Transaction<'_>,
    tool_enum: Tool,
    existing_id: i64,
    file_id: i64,
    checkpoint: &SourceFileCheckpoint,
    row: &UsageRow,
    row_seq: i64,
    old_device: &str,
    old_day: &str,
    pricer: &mut Pricer<'_>,
    tracker: &mut DeltaTracker,
) -> Result<()> {
    static DIFF_UPDATE_SQL: LazyLock<String> = LazyLock::new(|| {
        let fields = concat!(
            "time,day,workspace_key,workspace_name,model,model_display,model_resolved,rate_key,",
            "i,o,cr,cc,cs,cl,req,session,native_id,device,tool_instance,model_provider,reasoning_effort,latency_ms,",
            "first_token_ms,duration_ms,ttft_approx,credits,est_req,cost_estimated,latency_approx,",
            "session_scope,session_id,source_file_id,row_seq,extra",
        );
        let count = fields.split(',').count();
        let incoming = (1..=count)
            .map(|idx| format!("?{idx}"))
            .collect::<Vec<_>>()
            .join(",");
        let id_param = count + 1;
        format!(
            "UPDATE usage_records SET ({fields}) = ({incoming})
             WHERE id = ?{id_param} AND ({fields}) IS NOT ({incoming})"
        )
    });
    let rec = &row.record;
    let tokens = rec.tokens;
    let metadata = &rec.metadata;
    let device = metadata.device.as_deref().unwrap_or("local");
    let tool_instance = row_tool_instance(checkpoint, row);
    let extra_json = if metadata.extra.is_empty() {
        None
    } else {
        Some(serde_json::to_string(&metadata.extra)?)
    };
    if let Some(session_key) = &row.session_key {
        tracker
            .linked_sessions
            .insert((session_key.scope.clone(), session_key.id.clone()));
    }
    let updated = tx.prepare_cached(&DIFF_UPDATE_SQL)?.execute(params![
        rec.time,
        rec.day,
        rec.workspace_key,
        rec.workspace_name,
        rec.model,
        rec.model_display,
        rec.model_resolved,
        pricer.rate_key(rec),
        tokens.input_other,
        tokens.output,
        tokens.input_cache_read,
        tokens.input_cache_creation,
        rec.cache_creation_short,
        rec.cache_creation_long,
        rec.requests,
        rec.session,
        rec.native_id,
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
        row.session_key.as_ref().map(|key| key.scope.as_slice()),
        row.session_key.as_ref().map(|key| key.id.as_str()),
        file_id,
        row_seq,
        extra_json,
        existing_id,
    ])? != 0;
    if updated {
        tracker.changed = true;
        tracker
            .dirty_days
            .insert((old_device.to_owned(), old_day.to_owned()));
        tracker
            .dirty_days
            .insert((device.to_owned(), rec.day.clone()));
        if tool_enum == Tool::Cursor {
            tracker.cursor_days.insert(old_day.to_owned());
            tracker.cursor_days.insert(rec.day.clone());
        }
    }
    Ok(())
}

fn apply_append(
    tx: &Transaction<'_>,
    delta: &SourceDelta,
    contrib: &FileContribution,
    pricer: &mut Pricer<'_>,
    tracker: &mut DeltaTracker,
) -> Result<()> {
    let file_id = upsert_source_file(tx, delta.tool.id(), &contrib.checkpoint)?;
    if delta.order_by_mtime {
        recheck_mtime_conflicts(tx, delta.tool, file_id, &contrib.checkpoint, tracker)?;
    }
    write_contribution(tx, file_id, delta, contrib, true, pricer, tracker)
}

fn recheck_mtime_conflicts(
    tx: &Transaction<'_>,
    tool_enum: Tool,
    file_id: i64,
    cp: &SourceFileCheckpoint,
    tracker: &mut DeltaTracker,
) -> rusqlite::Result<()> {
    let tool = tool_enum.id();
    let priority = i64::try_from(cp.priority).unwrap_or(i64::MAX);
    tx.prepare_cached(
        "UPDATE record_conflicts SET priority = ?1, mtime_ns = ?2
         WHERE tool = ?3 AND source_file_id = ?4",
    )?
    .execute(params![priority, cp.mtime_ns, tool, file_id])?;

    // If this file's new mtime moved it behind an earlier duplicate contestant,
    // relinquish those conflicted rows so the now-earlier file takes over via rescan.
    let mut stmt = tx.prepare_cached(
        "SELECT c1.record_key, c2.source_file_id, c2.priority, c2.mtime_ns, s2.path
         FROM record_conflicts c1
         JOIN record_conflicts c2
           ON c2.tool = c1.tool AND c2.record_key = c1.record_key
          AND c2.source_file_id != c1.source_file_id
         JOIN source_files s2 ON s2.file_id = c2.source_file_id
         WHERE c1.tool = ?1 AND c1.source_file_id = ?2
         ORDER BY c2.priority, c2.mtime_ns, s2.path",
    )?;
    let mut rows = stmt.query(params![tool, file_id])?;
    let mut relinquished = BTreeMap::<Vec<u8>, Vec<i64>>::new();
    while let Some(row) = rows.next()? {
        let record_key: Vec<u8> = row.get(0)?;
        let other_id: i64 = row.get(1)?;
        let other_priority: i64 = row.get(2)?;
        let other_mtime: i64 = row.get(3)?;
        let other_path: Vec<u8> = row.get(4)?;
        if (other_priority, other_mtime, other_path.as_slice())
            < (priority, cp.mtime_ns, cp.path.as_slice())
        {
            relinquished.entry(record_key).or_default().push(other_id);
        }
    }
    drop(rows);

    if relinquished.is_empty() {
        return Ok(());
    }
    let mut select_row = tx.prepare_cached(
        "SELECT id, COALESCE(device, 'local'), day FROM usage_records
         WHERE tool = ?1 AND record_key = ?2 AND source_file_id = ?3",
    )?;
    let mut delete_row = tx.prepare_cached("DELETE FROM usage_records WHERE id = ?")?;
    for (record_key, other_ids) in relinquished {
        if let Some((id, device, day)) = select_row
            .query_row(params![tool, record_key, file_id], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            })
            .optional()?
        {
            delete_row.execute([id])?;
            tracker.changed = true;
            tracker.dirty_days.insert((device, day.clone()));
            if tool_enum == Tool::Cursor {
                tracker.cursor_days.insert(day);
            }
            for other_id in other_ids {
                tracker
                    .orphan_candidates
                    .push((record_key.clone(), other_id));
            }
        }
    }
    Ok(())
}

fn write_contribution(
    tx: &Transaction<'_>,
    file_id: i64,
    delta: &SourceDelta,
    contrib: &FileContribution,
    is_append: bool,
    pricer: &mut Pricer<'_>,
    tracker: &mut DeltaTracker,
) -> Result<()> {
    let tool = delta.tool.id();
    if contrib.is_account_cache {
        write_cursor_account_cells(tx, file_id, &contrib.rows, tracker)?;
    } else {
        let base_seq = if is_append {
            contrib
                .checkpoint
                .record_count
                .saturating_sub(contrib.rows.len() as u64)
        } else {
            0
        };
        for (offset, row) in contrib.rows.iter().enumerate() {
            let row_seq = i64::try_from(base_seq.saturating_add(offset as u64)).unwrap_or(i64::MAX);
            upsert_usage_row(
                tx,
                file_id,
                delta,
                &contrib.checkpoint,
                row,
                row_seq,
                pricer,
                tracker,
            )?;
        }
    }

    write_sidecars(tx, file_id, tool, contrib, is_append, tracker)
}

fn write_sidecars(
    tx: &Transaction<'_>,
    file_id: i64,
    tool: &str,
    contrib: &FileContribution,
    is_append: bool,
    tracker: &mut DeltaTracker,
) -> Result<()> {
    if !contrib.timing_patches.is_empty() {
        let mut patch_stmt = tx.prepare_cached(
            "UPDATE usage_records
             SET latency_ms = ?1, latency_approx = ?2, first_token_ms = ?3, ttft_approx = ?4
             WHERE tool = ?5 AND source_file_id = ?6 AND record_key = ?7
               AND (latency_ms, latency_approx, first_token_ms, ttft_approx)
                   IS NOT (?1, ?2, ?3, ?4)
             RETURNING COALESCE(device, 'local'), day",
        )?;
        for patch in &contrib.timing_patches {
            let mut rows = patch_stmt.query(params![
                patch.latency_ms,
                patch.latency_approx,
                patch.first_token_ms,
                patch.ttft_approx,
                tool,
                file_id,
                patch.record_key,
            ])?;
            while let Some(row) = rows.next()? {
                let device: String = row.get(0)?;
                let day: String = row.get(1)?;
                tracker.changed = true;
                tracker.dirty_days.insert((device, day));
            }
        }
    }

    if !contrib.events.is_empty() {
        let mut counts = HashMap::<(&str, &str), i64>::new();
        for event in &contrib.events {
            *counts
                .entry((event.day.as_str(), event.name.as_str()))
                .or_default() += 1;
        }
        let mut stmt = tx.prepare_cached(
            "INSERT INTO file_event_counts (source_file_id, day, name, count)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(source_file_id, day, name) DO UPDATE SET count = count + excluded.count",
        )?;
        for ((day, name), count) in counts {
            stmt.execute(params![file_id, day, name, count])?;
            tracker
                .dirty_events
                .insert((day.to_owned(), name.to_owned()));
        }
    }

    if !contrib.observations.is_empty() || is_append {
        if is_append {
            // Single-file append may refine the session header's title/updated_at/workspace.
            let mut old_obs = tx.prepare_cached(
                "SELECT scope, session_id FROM session_observations WHERE source_file_id = ?",
            )?;
            let mut rows = old_obs.query([file_id])?;
            while let Some(row) = rows.next()? {
                tracker.dirty_sessions.insert((row.get(0)?, row.get(1)?));
            }
            tx.prepare_cached("DELETE FROM session_observations WHERE source_file_id = ?")?
                .execute([file_id])?;
        }
        write_observations(
            tx,
            tool,
            file_id,
            &contrib.observations,
            &mut tracker.dirty_sessions,
        )?;
    }
    Ok(())
}

fn write_cursor_account_cells(
    tx: &Transaction<'_>,
    file_id: i64,
    rows: &[UsageRow],
    tracker: &mut DeltaTracker,
) -> rusqlite::Result<()> {
    let mut stmt = tx.prepare_cached(
        "INSERT INTO cursor_account_cells
           (source_file_id, record_key, time, day, model, model_display, model_resolved, raw_tokens)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
    )?;
    for row in rows {
        let rec = &row.record;
        stmt.execute(params![
            file_id,
            row.key,
            rec.time,
            rec.day,
            rec.model,
            rec.model_display,
            rec.model_resolved,
            rec.tokens.total(),
        ])?;
        tracker.cursor_days.insert(rec.day.clone());
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn upsert_usage_row(
    tx: &Transaction<'_>,
    file_id: i64,
    delta: &SourceDelta,
    checkpoint: &SourceFileCheckpoint,
    row: &UsageRow,
    row_seq: i64,
    pricer: &mut Pricer<'_>,
    tracker: &mut DeltaTracker,
) -> Result<()> {
    let tool = delta.tool.id();
    let rec = &row.record;
    let metadata = &rec.metadata;
    let device = metadata.device.as_deref().unwrap_or("local");
    let extra_json = if metadata.extra.is_empty() {
        None
    } else {
        Some(serde_json::to_string(&metadata.extra)?)
    };
    if let Some(session_key) = &row.session_key {
        tracker
            .linked_sessions
            .insert((session_key.scope.clone(), session_key.id.clone()));
    }

    let existing: Option<(i64, Option<i64>, String, String)> = tx
        .prepare_cached(
            "SELECT id, source_file_id, COALESCE(device, 'local'), day
             FROM usage_records WHERE tool = ?1 AND record_key = ?2",
        )?
        .query_row(params![tool, row.key], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
        })
        .optional()?;

    if let Some(conflict) = existing {
        return resolve_usage_conflict(
            tx,
            file_id,
            delta,
            checkpoint,
            row,
            row_seq,
            device,
            extra_json.as_deref(),
            conflict,
            pricer,
            tracker,
        );
    }

    insert_usage_row(
        tx,
        tool,
        file_id,
        checkpoint,
        row,
        row_seq,
        device,
        extra_json.as_deref(),
        pricer,
    )?;
    tracker.changed = true;
    tracker
        .dirty_days
        .insert((device.to_owned(), rec.day.clone()));
    if delta.tool == Tool::Cursor {
        tracker.cursor_days.insert(rec.day.clone());
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn insert_usage_row(
    tx: &Transaction<'_>,
    tool: &str,
    file_id: i64,
    checkpoint: &SourceFileCheckpoint,
    row: &UsageRow,
    row_seq: i64,
    device: &str,
    extra_json: Option<&str>,
    pricer: &mut Pricer<'_>,
) -> rusqlite::Result<()> {
    static INSERT_SQL: LazyLock<String> = LazyLock::new(|| {
        let fields = concat!(
            "time,day,workspace_key,workspace_name,model,model_display,model_resolved,rate_key,",
            "i,o,cr,cc,cs,cl,req,session,native_id,device,tool_instance,model_provider,reasoning_effort,latency_ms,",
            "first_token_ms,duration_ms,ttft_approx,credits,est_req,cost_estimated,latency_approx,",
            "session_scope,session_id,source_file_id,row_seq,extra",
        );
        let placeholders = vec!["?"; fields.split(',').count() + 2].join(",");
        format!("INSERT INTO usage_records (tool,record_key,{fields}) VALUES ({placeholders})")
    });
    let rec = &row.record;
    let tokens = rec.tokens;
    let metadata = &rec.metadata;
    let tool_instance = row_tool_instance(checkpoint, row);
    tx.prepare_cached(&INSERT_SQL)?.execute(params![
        tool,
        row.key,
        rec.time,
        rec.day,
        rec.workspace_key,
        rec.workspace_name,
        rec.model,
        rec.model_display,
        rec.model_resolved,
        pricer.rate_key(rec),
        tokens.input_other,
        tokens.output,
        tokens.input_cache_read,
        tokens.input_cache_creation,
        rec.cache_creation_short,
        rec.cache_creation_long,
        rec.requests,
        rec.session,
        rec.native_id,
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
        row.session_key.as_ref().map(|key| key.scope.as_slice()),
        row.session_key.as_ref().map(|key| key.id.as_str()),
        file_id,
        row_seq,
        extra_json,
    ])?;
    Ok(())
}

static UPDATE_SQL: LazyLock<String> = LazyLock::new(|| {
    let fields = [
        "time",
        "day",
        "workspace_key",
        "workspace_name",
        "model",
        "model_display",
        "model_resolved",
        "rate_key",
        "i",
        "o",
        "cr",
        "cc",
        "cs",
        "cl",
        "req",
        "session",
        "native_id",
        "device",
        "tool_instance",
        "model_provider",
        "reasoning_effort",
        "latency_ms",
        "first_token_ms",
        "duration_ms",
        "ttft_approx",
        "credits",
        "est_req",
        "cost_estimated",
        "latency_approx",
        "session_scope",
        "session_id",
        "source_file_id",
        "row_seq",
        "extra",
    ];
    let set_clause = fields
        .iter()
        .enumerate()
        .map(|(i, f)| format!("{f} = ?{}", i + 1))
        .collect::<Vec<_>>()
        .join(", ");
    let id_param = fields.len() + 1;
    format!("UPDATE usage_records SET {set_clause} WHERE id = ?{id_param}")
});

#[allow(clippy::too_many_arguments)]
fn resolve_usage_conflict(
    tx: &Transaction<'_>,
    file_id: i64,
    delta: &SourceDelta,
    checkpoint: &SourceFileCheckpoint,
    row: &UsageRow,
    row_seq: i64,
    device: &str,
    extra_json: Option<&str>,
    (existing_id, existing_file_id, old_device, old_day): (i64, Option<i64>, String, String),
    pricer: &mut Pricer<'_>,
    tracker: &mut DeltaTracker,
) -> Result<()> {
    if existing_file_id == Some(file_id) {
        if delta.tool == Tool::ClaudeCode {
            // Claude Code streamed multi-block messages can emit an early partial block
            // in one scan and the final `stop_reason` block with full output_tokens and
            // timing in a later append scan; upgrade the owned row in place.
            update_owned_row_if_changed(
                tx,
                delta.tool,
                existing_id,
                file_id,
                checkpoint,
                row,
                row_seq,
                &old_device,
                &old_day,
                pricer,
                tracker,
            )?;
        }
        return Ok(());
    }
    let tool = delta.tool.id();
    let incoming_priority = i64::try_from(checkpoint.priority).unwrap_or(i64::MAX);

    let Some(other_file_id) = existing_file_id else {
        return claim_row_and_mark_dirty(
            tx,
            existing_id,
            file_id,
            delta.tool,
            checkpoint,
            row,
            row_seq,
            device,
            extra_json,
            old_device,
            old_day,
            pricer,
            tracker,
        );
    };

    let other_meta: Option<(i64, i64, Vec<u8>)> = tx
        .prepare_cached("SELECT priority, mtime_ns, path FROM source_files WHERE file_id = ?")?
        .query_row([other_file_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
        .optional()?;
    let Some((other_priority, other_mtime, other_path)) = other_meta else {
        return Ok(());
    };

    let mut conflict_stmt = tx.prepare_cached(
        "INSERT INTO record_conflicts (tool, record_key, source_file_id, priority, mtime_ns)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(tool, record_key, source_file_id) DO UPDATE SET
           priority = excluded.priority,
           mtime_ns = excluded.mtime_ns",
    )?;
    conflict_stmt.execute(params![
        tool,
        row.key,
        other_file_id,
        other_priority,
        other_mtime
    ])?;
    conflict_stmt.execute(params![
        tool,
        row.key,
        file_id,
        incoming_priority,
        checkpoint.mtime_ns
    ])?;

    let incoming_wins = if delta.order_by_mtime {
        (
            incoming_priority,
            checkpoint.mtime_ns,
            checkpoint.path.as_slice(),
        ) < (other_priority, other_mtime, other_path.as_slice())
    } else {
        (incoming_priority, checkpoint.path.as_slice()) < (other_priority, other_path.as_slice())
    };
    if incoming_wins {
        claim_row_and_mark_dirty(
            tx,
            existing_id,
            file_id,
            delta.tool,
            checkpoint,
            row,
            row_seq,
            device,
            extra_json,
            old_device,
            old_day,
            pricer,
            tracker,
        )?;
    }
    Ok(())
}

#[expect(
    clippy::too_many_arguments,
    reason = "internal conflict-winner helper mirroring update_usage_row_by_id"
)]
fn claim_row_and_mark_dirty(
    tx: &Transaction<'_>,
    existing_id: i64,
    file_id: i64,
    tool: Tool,
    checkpoint: &SourceFileCheckpoint,
    row: &UsageRow,
    row_seq: i64,
    device: &str,
    extra_json: Option<&str>,
    old_device: String,
    old_day: String,
    pricer: &mut Pricer<'_>,
    tracker: &mut DeltaTracker,
) -> Result<()> {
    update_usage_row_by_id(
        tx,
        &UPDATE_SQL,
        existing_id,
        file_id,
        checkpoint,
        row,
        row_seq,
        device,
        extra_json,
        pricer,
    )?;
    tracker.changed = true;
    tracker.dirty_days.insert((old_device, old_day.clone()));
    tracker
        .dirty_days
        .insert((device.to_owned(), row.record.day.clone()));
    if tool == Tool::Cursor {
        tracker.cursor_days.insert(old_day);
        tracker.cursor_days.insert(row.record.day.clone());
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn update_usage_row_by_id(
    tx: &Transaction<'_>,
    sql: &str,
    existing_id: i64,
    file_id: i64,
    checkpoint: &SourceFileCheckpoint,
    row: &UsageRow,
    row_seq: i64,
    device: &str,
    extra_json: Option<&str>,
    pricer: &mut Pricer<'_>,
) -> rusqlite::Result<()> {
    let rec = &row.record;
    let tokens = rec.tokens;
    let metadata = &rec.metadata;
    let tool_instance = row_tool_instance(checkpoint, row);
    tx.prepare_cached(sql)?.execute(params![
        rec.time,
        rec.day,
        rec.workspace_key,
        rec.workspace_name,
        rec.model,
        rec.model_display,
        rec.model_resolved,
        pricer.rate_key(rec),
        tokens.input_other,
        tokens.output,
        tokens.input_cache_read,
        tokens.input_cache_creation,
        rec.cache_creation_short,
        rec.cache_creation_long,
        rec.requests,
        rec.session,
        rec.native_id,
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
        row.session_key.as_ref().map(|key| key.scope.as_slice()),
        row.session_key.as_ref().map(|key| key.id.as_str()),
        file_id,
        row_seq,
        extra_json,
        existing_id,
    ])?;
    Ok(())
}

fn write_observations(
    tx: &Transaction<'_>,
    tool: &str,
    file_id: i64,
    observations: &[SessionObservationRow],
    dirty_sessions: &mut BTreeSet<(Vec<u8>, String)>,
) -> rusqlite::Result<()> {
    let mut stmt = tx.prepare_cached(
        "INSERT INTO session_observations
           (source_file_id, tool, scope, session_id, workspace_key, workspace_name,
            title, created_at, updated_at, archived, from_state, parent_session_id, session_origin, thread_source)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
         ON CONFLICT(source_file_id, scope, session_id) DO UPDATE SET
           workspace_key = excluded.workspace_key,
           workspace_name = excluded.workspace_name,
           title = excluded.title,
           created_at = excluded.created_at,
           updated_at = excluded.updated_at,
           archived = excluded.archived,
           from_state = excluded.from_state,
           parent_session_id = excluded.parent_session_id,
           session_origin = excluded.session_origin,
           thread_source = excluded.thread_source",
    )?;
    for obs in observations {
        stmt.execute(params![
            file_id,
            tool,
            obs.key.scope,
            obs.key.id,
            obs.workspace.key,
            obs.workspace.name,
            obs.title,
            obs.created_at,
            obs.updated_at,
            obs.archived,
            obs.from_state,
            obs.relation.parent_session_id,
            obs.relation.session_origin,
            obs.relation.thread_source,
        ])?;
        dirty_sessions.insert((obs.key.scope.clone(), obs.key.id.clone()));
    }
    Ok(())
}

fn collect_rescan_paths(
    tx: &Transaction<'_>,
    tool: &str,
    candidates: &[(Vec<u8>, i64)],
) -> rusqlite::Result<Vec<PathBuf>> {
    if candidates.is_empty() {
        return Ok(Vec::new());
    }
    let mut exists_stmt = tx.prepare_cached(
        "SELECT EXISTS(SELECT 1 FROM usage_records WHERE tool = ?1 AND record_key = ?2)",
    )?;
    let mut path_stmt = tx.prepare_cached("SELECT path FROM source_files WHERE file_id = ?")?;
    let mut seen_ids = BTreeSet::new();
    let mut paths = Vec::new();
    for (record_key, candidate_file_id) in candidates {
        if seen_ids.contains(candidate_file_id) {
            continue;
        }
        let still_present: bool =
            exists_stmt.query_row(params![tool, record_key], |row| row.get(0))?;
        if !still_present {
            seen_ids.insert(*candidate_file_id);
            if let Some(raw_path) = path_stmt
                .query_row([candidate_file_id], |row| row.get::<_, Vec<u8>>(0))
                .optional()?
            {
                if let Some(path) = path_from_encoded_bytes(&raw_path) {
                    paths.push(path);
                }
            }
        }
    }
    Ok(paths)
}

#[cfg_attr(unix, allow(clippy::unnecessary_wraps))]
fn path_from_encoded_bytes(bytes: &[u8]) -> Option<PathBuf> {
    // SAFETY: Paths were stored from `OsStr::as_encoded_bytes` on the same OS.
    // Validate UTF-8 first on Windows where WTF-8 is used; fallback cleanly if invalid.
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        Some(PathBuf::from(std::ffi::OsStr::from_bytes(bytes)))
    }
    #[cfg(not(unix))]
    {
        std::str::from_utf8(bytes).ok().map(PathBuf::from)
    }
}

fn refresh_events(
    tx: &Transaction<'_>,
    tool: &str,
    dirty_events: &BTreeSet<(String, String)>,
    changed: &mut bool,
) -> rusqlite::Result<()> {
    if dirty_events.is_empty() {
        return Ok(());
    }
    let mut sum_stmt = tx.prepare_cached(
        "SELECT COALESCE(SUM(f.count), 0)
         FROM file_event_counts f
         JOIN source_files s ON s.file_id = f.source_file_id
         WHERE s.tool = ?1 AND f.day = ?2 AND f.name = ?3",
    )?;
    let mut upsert_stmt = tx.prepare_cached(
        "INSERT INTO event_counts (tool, day, name, count) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(tool, day, name) DO UPDATE SET count = excluded.count
         WHERE count IS NOT excluded.count",
    )?;
    let mut delete_stmt =
        tx.prepare_cached("DELETE FROM event_counts WHERE tool = ?1 AND day = ?2 AND name = ?3")?;
    for (day, name) in dirty_events {
        let total: i64 = sum_stmt.query_row(params![tool, day, name], |row| row.get(0))?;
        if total > 0 {
            *changed |= upsert_stmt.execute(params![tool, day, name, total])? != 0;
        } else {
            *changed |= delete_stmt.execute(params![tool, day, name])? != 0;
        }
    }
    Ok(())
}

fn sync_session_workspaces(
    tx: &Transaction<'_>,
    tool: &str,
    sessions: &BTreeSet<(Vec<u8>, String)>,
    dirty_days: &mut BTreeSet<(String, String)>,
    changed: &mut bool,
) -> rusqlite::Result<()> {
    if sessions.is_empty() {
        return Ok(());
    }
    let mut select_session = tx.prepare_cached(
        "SELECT workspace_key, workspace_name FROM session_index
         WHERE tool = ?1 AND scope = ?2 AND session_id = ?3",
    )?;
    let mut select_days = tx.prepare_cached(
        "SELECT DISTINCT COALESCE(device, 'local'), day FROM usage_records
         WHERE tool = ?1 AND session_scope = ?2 AND session_id = ?3
           AND (workspace_key IS NOT ?4 OR workspace_name IS NOT ?5)",
    )?;
    let mut update_rows = tx.prepare_cached(
        "UPDATE usage_records
         SET workspace_key = ?4, workspace_name = ?5
         WHERE tool = ?1 AND session_scope = ?2 AND session_id = ?3
           AND (workspace_key IS NOT ?4 OR workspace_name IS NOT ?5)",
    )?;
    for (scope, session_id) in sessions {
        let Some((ws_key, ws_name)): Option<(String, String)> = select_session
            .query_row(params![tool, scope, session_id], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
            .optional()?
        else {
            continue;
        };
        {
            let mut rows = select_days.query(params![tool, scope, session_id, ws_key, ws_name])?;
            while let Some(row) = rows.next()? {
                dirty_days.insert((row.get(0)?, row.get(1)?));
            }
        }
        *changed |= update_rows.execute(params![tool, scope, session_id, ws_key, ws_name])? != 0;
    }
    Ok(())
}

struct CursorCellRow {
    file_id: i64,
    record_key: Vec<u8>,
    time: i64,
    day: String,
    model: String,
    model_display: String,
    model_resolved: String,
    raw_total: i64,
}

fn reconcile_cursor_days(
    tx: &Transaction<'_>,
    days: &BTreeSet<String>,
    pricer: &mut Pricer<'_>,
    dirty_days: &mut BTreeSet<(String, String)>,
    changed: &mut bool,
) -> rusqlite::Result<()> {
    for day in days {
        reconcile_one_cursor_day(tx, day, pricer, dirty_days, changed)?;
    }
    Ok(())
}

fn reconcile_one_cursor_day(
    tx: &Transaction<'_>,
    day: &str,
    pricer: &mut Pricer<'_>,
    dirty_days: &mut BTreeSet<(String, String)>,
    changed: &mut bool,
) -> rusqlite::Result<()> {
    let deleted = tx
        .prepare_cached(
            "DELETE FROM usage_records
             WHERE tool = 'cursor' AND session = 'cursor' AND req = 0 AND day = ?",
        )?
        .execute([day])?;
    if deleted > 0 {
        *changed = true;
        dirty_days.insert(("local".to_owned(), day.to_owned()));
    }

    let mut measured = HashMap::<String, i64>::new();
    {
        let mut stmt = tx.prepare_cached(
            "SELECT LOWER(COALESCE(model, 'unknown')), SUM(i + o + cr + cc)
             FROM usage_records
             WHERE tool = 'cursor' AND req > 0 AND day = ?
             GROUP BY LOWER(COALESCE(model, 'unknown'))",
        )?;
        let mut rows = stmt.query([day])?;
        while let Some(row) = rows.next()? {
            measured.insert(row.get(0)?, row.get(1)?);
        }
    }

    let cells: Vec<CursorCellRow> = {
        let mut stmt = tx.prepare_cached(
            "SELECT source_file_id, record_key, time, day, model, model_display, model_resolved, raw_tokens
             FROM cursor_account_cells WHERE day = ? ORDER BY record_key",
        )?;
        stmt.query_map([day], |row| {
            Ok(CursorCellRow {
                file_id: row.get(0)?,
                record_key: row.get(1)?,
                time: row.get(2)?,
                day: row.get(3)?,
                model: row.get(4)?,
                model_display: row.get(5)?,
                model_resolved: row.get(6)?,
                raw_total: row.get(7)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?
    };

    let mut insert_cell = tx.prepare_cached(
        "INSERT INTO usage_records
           (tool, record_key, time, day, workspace_key, workspace_name, model, model_display,
            model_resolved, rate_key, i, o, cr, cc, cs, cl, req, session, native_id, device,
            model_provider, reasoning_effort, latency_ms, first_token_ms, duration_ms, ttft_approx, credits,
            est_req, cost_estimated, latency_approx, session_scope, session_id, source_file_id,
            row_seq, extra)
         VALUES
           ('cursor', ?1, ?2, ?3, '__unknown__', '未知工作区', ?4, ?5, ?6, ?7,
            ?8, ?9, ?10, ?11, NULL, NULL, 0, 'cursor', NULL, 'local',
            NULL, NULL, NULL, NULL, NULL, 0, 0.0, 0, 1, 0, NULL, NULL, ?12, 0, NULL)",
    )?;

    let mut seen_keys = HashSet::<Vec<u8>>::new();
    let mut remaining_measured = measured;
    for cell in cells {
        if !seen_keys.insert(cell.record_key.clone()) {
            continue;
        }
        let model_key = cell.model.to_lowercase();
        let available = remaining_measured.get(&model_key).copied().unwrap_or(0);
        let deducted = available.min(cell.raw_total.max(0));
        if let Some(rem) = remaining_measured.get_mut(&model_key) {
            *rem = rem.saturating_sub(deducted);
        }
        let residual = cell.raw_total - deducted;
        if residual <= 0 {
            continue;
        }
        let tokens = cursor_assumed_split(residual);
        let record = cursor_residual_record(&cell, tokens);
        let rate_key = pricer.rate_key(&record);
        insert_cell.execute(params![
            cell.record_key,
            cell.time,
            cell.day,
            cell.model,
            cell.model_display,
            cell.model_resolved,
            rate_key,
            tokens.input_other,
            tokens.output,
            tokens.input_cache_read,
            tokens.input_cache_creation,
            cell.file_id,
        ])?;
        *changed = true;
        dirty_days.insert(("local".to_owned(), day.to_owned()));
    }
    Ok(())
}

fn cursor_residual_record(cell: &CursorCellRow, tokens: dm_core::Tokens) -> dm_core::Record {
    dm_core::Record {
        tool: Tool::Cursor,
        time: cell.time,
        day: cell.day.clone(),
        model: cell.model.clone(),
        model_display: cell.model_display.clone(),
        model_resolved: cell.model_resolved.clone(),
        workspace_key: "__unknown__".into(),
        workspace_name: "未知工作区".into(),
        session: Some("cursor".into()),
        native_id: None,
        tokens,
        cache_creation_short: None,
        cache_creation_long: None,
        requests: 0,
        metadata: dm_core::RecordMetadata {
            cost_estimated: true,
            ..dm_core::RecordMetadata::default()
        },
        rate_key: None,
    }
}

pub(super) fn merge_observations(
    observations: Vec<SessionObservationRow>,
) -> Option<SessionObservationRow> {
    let mut iter = observations.into_iter();
    let mut current = iter.next()?;
    for other in iter {
        if (current.archived && !other.archived)
            || (current.archived == other.archived
                && (other.from_state, other.updated_at) > (current.from_state, current.updated_at))
        {
            let mut preferred = other;
            fill_observation(&mut preferred, &current);
            current = preferred;
        } else {
            fill_observation(&mut current, &other);
        }
    }
    Some(current)
}

fn fill_observation(target: &mut SessionObservationRow, fallback: &SessionObservationRow) {
    if target.workspace.key == "__unknown__" && fallback.workspace.key != "__unknown__" {
        target.workspace = fallback.workspace.clone();
    }
    if target.title.is_none() {
        target.title.clone_from(&fallback.title);
    }
    if target.relation.session_origin.is_none() {
        target.relation.clone_from(&fallback.relation);
    }
    target.created_at = target.created_at.or(fallback.created_at);
    target.updated_at = target.updated_at.or(fallback.updated_at);
}

#[allow(dead_code)]
fn _keep_imports(_: BTreeMap<String, Workspace>, _: SessionKey) {}
