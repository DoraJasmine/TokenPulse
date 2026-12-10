use std::path::Path;

use anyhow::Result;
use dm_core::{Tokens, Tool};
use rusqlite::{Connection, OpenFlags};

use super::{ParsedFile, usage_record};

pub(super) fn parse(path: &Path) -> Result<ParsedFile> {
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let mut query = db.prepare(
        "SELECT m.rowid, CAST(m.model_id AS TEXT), CAST(m.session_id AS TEXT),
                CAST(m.input_tokens AS INTEGER), CAST(m.output_tokens AS INTEGER),
                CAST(m.reasoning_tokens AS INTEGER), CAST(m.cache_creation_input_tokens AS INTEGER),
                CAST(m.cache_read_input_tokens AS INTEGER), CAST(m.started_at AS INTEGER),
                CAST(s.directory AS TEXT)
         FROM model_usage m
         LEFT JOIN session s ON s.id = m.session_id
         WHERE m.started_at < 20000000000000
         ORDER BY m.started_at DESC",
    )?;
    let mut rows = query.query([])?;
    let mut parsed = ParsedFile::default();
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
        let start = number(8)?;
        let time = if (1..100_000_000_000).contains(&start) {
            start * 1000
        } else {
            start
        };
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cache_is_disjoint_and_reasoning_only_fills_missing_output() -> Result<()> {
        let root = tempfile::tempdir()?;
        let path = root.path().join("db.sqlite");
        let db = Connection::open(&path)?;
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
        let records = parse(&path)?.records;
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
}
