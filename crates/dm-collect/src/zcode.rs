use std::path::Path;

use anyhow::Result;
use dm_core::{Tokens, Tool, Workspace};
use rusqlite::Connection;

use super::{ParsedFile, SessionObservation, metadata_title, usage_record};

pub(super) fn parse(path: &Path) -> Result<ParsedFile> {
    super::sqlite::read_db(path, parse_db)
}

fn parse_db(db: &mut Connection) -> Result<ParsedFile> {
    let tx = db.transaction()?;
    let columns: Vec<String> = tx
        .prepare("SELECT name FROM pragma_table_info('session')")?
        .query_map([], |row| row.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    let has_column = |name: &str| {
        columns
            .iter()
            .any(|column| column.eq_ignore_ascii_case(name))
    };
    let optional = |name: &'static str| if has_column(name) { name } else { "NULL" };
    let directory = if has_column("directory") {
        "s.directory"
    } else {
        "NULL"
    };
    let mut parsed = ParsedFile::default();
    read_catalog(&tx, optional, &mut parsed)?;
    let mut query = tx.prepare(&format!(
        "SELECT m.rowid, CAST(m.model_id AS TEXT), CAST(m.session_id AS TEXT),
                CAST(m.input_tokens AS INTEGER), CAST(m.output_tokens AS INTEGER),
                CAST(m.reasoning_tokens AS INTEGER), CAST(m.cache_creation_input_tokens AS INTEGER),
                CAST(m.cache_read_input_tokens AS INTEGER), CAST(m.started_at AS INTEGER),
                CAST({directory} AS TEXT)
         FROM model_usage m
         LEFT JOIN session s ON s.id = m.session_id
         WHERE m.started_at < 20000000000000
         ORDER BY m.started_at DESC",
    ))?;
    let mut rows = query.query([])?;
    while let Some(row) = rows.next()? {
        let number = |column: usize| -> rusqlite::Result<i64> {
            Ok(row.get::<_, Option<i64>>(column)?.unwrap_or_default())
        };
        // Cache tokens are included in prompt input; reasoning is included in output.
        let input = number(3)?.max(0);
        let read = number(7)?.clamp(0, input);
        let creation = number(6)?.clamp(0, input - read);
        let output = number(4)?;
        let tokens = Tokens {
            input_other: input - read - creation,
            output: if output > 0 {
                output
            } else {
                number(5)?.max(0)
            },
            input_cache_read: read,
            input_cache_creation: creation,
        };
        if tokens.total() == 0 {
            continue;
        }
        let rowid: i64 = row.get(0)?;
        let model: Option<String> = row.get(1)?;
        let session: Option<String> = row.get(2)?;
        let project: Option<String> = row.get(9)?;
        let time = epoch_ms(number(8)?);
        let record = usage_record(
            Tool::Zcode,
            time,
            model
                .as_deref()
                .filter(|s| !s.is_empty())
                .unwrap_or("unknown"),
            project.as_deref().map(str::trim).filter(|s| !s.is_empty()),
            session.as_deref().filter(|s| !s.is_empty()),
            Some(format!("zcode:{rowid}")),
            tokens,
        );
        // The rowid identifies requests only within this database.
        parsed.records.push((None, record));
    }
    Ok(parsed)
}

fn read_catalog(
    db: &Connection,
    optional: impl Fn(&'static str) -> &'static str,
    parsed: &mut ParsedFile,
) -> Result<()> {
    let mut query = db.prepare(&format!(
        "SELECT CAST(id AS TEXT), CAST({} AS TEXT), CAST({} AS TEXT),
                CAST({} AS TEXT), CAST({} AS TEXT), CAST({} AS INTEGER),
                CAST({} AS INTEGER), CAST({} AS INTEGER)
         FROM session WHERE {} IS NULL",
        optional("directory"),
        optional("cwd"),
        optional("owner_project_path"),
        optional("title"),
        optional("time_created"),
        optional("time_updated"),
        optional("time_archived"),
        optional("time_deleted"),
    ))?;
    let mut rows = query.query([])?;
    while let Some(row) = rows.next()? {
        let Some(id) = row
            .get_ref(0)?
            .as_str_or_null()?
            .filter(|id| !id.trim().is_empty())
        else {
            continue;
        };
        let mut project = None;
        for index in 1..=3 {
            if let Some(path) = row
                .get_ref(index)?
                .as_str_or_null()?
                .filter(|path| !path.trim().is_empty())
            {
                project = Some(path);
                break;
            }
        }
        let time = |index| {
            row.get::<_, Option<i64>>(index)
                .map(|time| time.filter(|&time| time > 0).map(epoch_ms))
        };
        parsed.catalog.insert(
            id.to_owned(),
            SessionObservation {
                id: id.to_owned(),
                workspace_scope: None,
                workspace: Workspace::from_path(project),
                title: metadata_title(row.get_ref(4)?.as_str_or_null()?),
                created_at: time(5)?,
                updated_at: time(6)?,
                archived: time(7)?.is_some(),
                relation: dm_core::SessionRelation::default(),
                first_linkable: 0,
                from_state: true,
            },
        );
    }
    Ok(())
}

fn epoch_ms(time: i64) -> i64 {
    if (1..100_000_000_000).contains(&time) {
        time * 1000
    } else {
        time
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cache_is_disjoint_and_reasoning_only_fills_missing_output() -> Result<()> {
        let root = tempfile::tempdir()?;
        let path = root.path().join("db.sqlite");
        let db = Connection::open(&path)?;
        db.busy_timeout(std::time::Duration::from_secs(5))?;
        db.execute_batch(
            "CREATE TABLE session (id TEXT, directory TEXT);
             INSERT INTO session VALUES ('s', '  /work/demo  ');
             CREATE TABLE model_usage (
                 model_id TEXT, session_id TEXT, input_tokens INTEGER, output_tokens INTEGER,
                 reasoning_tokens INTEGER, cache_creation_input_tokens INTEGER,
                 cache_read_input_tokens INTEGER, started_at INTEGER
             );
             INSERT INTO model_usage VALUES
                 ('glm', 's', 100, 5, 2, 40, 80, 1700000000),
                 ('glm', 's', 0, 0, 3, 0, 0, 1700000001000),
                 ('glm', 's', 0, 0, 0, 0, 0, 1700000002000);",
        )?;
        let parsed = parse(&path)?;
        assert_eq!(parsed.catalog["s"].workspace.key, "/work/demo");
        assert_eq!(parsed.catalog["s"].title, None);
        let records = parsed.records;
        assert_eq!(records.len(), 2);
        let first = &records[1].1;
        assert_eq!(first.native_id.as_deref(), Some("zcode:1"));
        assert_eq!(first.time, 1_700_000_000_000);
        assert_eq!(first.workspace_name, "demo");
        assert_eq!(first.tokens.input_cache_read, 80);
        assert_eq!(first.tokens.input_cache_creation, 20);
        assert_eq!(first.tokens.input_other, 0);
        assert_eq!(first.tokens.output, 5);
        assert_eq!(records[0].1.tokens.output, 3);
        Ok(())
    }

    #[test]
    fn reads_native_session_metadata_without_losing_orphan_or_deleted_usage() -> Result<()> {
        let root = tempfile::tempdir()?;
        let path = root.path().join("db.sqlite");
        let db = Connection::open(&path)?;
        db.busy_timeout(std::time::Duration::from_secs(5))?;
        db.execute_batch(
            "CREATE TABLE session (
                 id TEXT PRIMARY KEY, cwd TEXT, owner_project_path TEXT, title TEXT,
                 time_created INTEGER, time_updated INTEGER, time_archived INTEGER,
                 time_deleted INTEGER
             );
             INSERT INTO session VALUES
                 ('live', '/work/cwd', '/work/owner', '  Native title  ',
                  1700000000, 1700000010000, NULL, NULL),
                 ('idle', ' ', '/work/fallback', NULL, NULL, 0, 1700000010000, NULL),
                 ('deleted', NULL, NULL, 'Deleted title', NULL, NULL, NULL, 1700000010000);
             CREATE TABLE model_usage (
                 model_id TEXT, session_id TEXT, input_tokens INTEGER, output_tokens INTEGER,
                 reasoning_tokens INTEGER, cache_creation_input_tokens INTEGER,
                 cache_read_input_tokens INTEGER, started_at INTEGER
             );
             INSERT INTO model_usage VALUES
                 ('glm', 'live', 10, 0, 0, 0, 0, 1700000000000),
                 ('glm', 'live ', 20, 0, 0, 0, 0, 1700000001000),
                 ('glm', 'deleted', 30, 0, 0, 0, 0, 1700000002000);",
        )?;

        let parsed = parse(&path)?;
        let live = &parsed.catalog["live"];
        assert_eq!(live.title.as_deref(), Some("Native title"));
        assert_eq!(live.workspace.key, "/work/cwd");
        assert_eq!(live.created_at, Some(1_700_000_000_000));
        assert_eq!(live.updated_at, Some(1_700_000_010_000));
        assert!(!live.archived);
        let idle = &parsed.catalog["idle"];
        assert_eq!(idle.workspace.key, "/work/fallback");
        assert_eq!(idle.updated_at, None);
        assert!(idle.archived);
        assert!(!parsed.catalog.contains_key("live "));
        assert!(!parsed.catalog.contains_key("deleted"));
        let usage: Vec<_> = parsed
            .records
            .iter()
            .map(|(_, record)| (record.session.as_deref(), record.tokens.input_other))
            .collect();
        assert_eq!(
            usage,
            [
                (Some("deleted"), 30),
                (Some("live "), 20),
                (Some("live"), 10)
            ]
        );
        Ok(())
    }
}
