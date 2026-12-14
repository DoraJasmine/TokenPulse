use std::borrow::Cow;
use std::collections::HashMap;
use std::fs;
use std::io::ErrorKind;
use std::path::Path;
use std::sync::LazyLock;

use anyhow::Result;
use chrono::DateTime;
use dm_core::{Tokens, Tool, Workspace};
use percent_encoding::percent_decode_str;
use regex::Regex;
use rusqlite::{Connection, ErrorCode, OpenFlags, Statement};

use super::{ParsedFile, SessionObservation, Signature, metadata_title, usage_record};

fn is_open_or_lock_error<T>(result: &Result<T>) -> bool {
    result.as_ref().is_err_and(|error| {
        error
            .downcast_ref::<rusqlite::Error>()
            .is_some_and(|error| {
                matches!(
                    error.sqlite_error_code(),
                    Some(
                        ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked | ErrorCode::CannotOpen
                    )
                )
            })
    })
}

fn wal_absent_or_empty(path: &Path) -> bool {
    match fs::metadata(super::source::wal(path)) {
        Ok(meta) => meta.len() == 0,
        Err(error) if error.kind() == ErrorKind::NotFound => true,
        Err(_) => false,
    }
}

fn immutable_uri(path: &Path) -> Option<String> {
    let raw = path.to_str()?;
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

fn read_db<T>(path: &Path, read: impl Fn(&mut Connection) -> Result<T>) -> Result<T> {
    // Closed/historical DBs without an active WAL can be read directly with
    // `immutable=1`, avoiding `-shm` creation failures and multi-hundred-MB
    // temp copies over WSL 9P shares. The collector re-checks DB+WAL stamps
    // after parsing, so concurrent writers are still detected.
    if wal_absent_or_empty(path) {
        if let Some(uri) = immutable_uri(path) {
            let immutable = Connection::open_with_flags(
                uri,
                OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_URI,
            )
            .map_err(anyhow::Error::from)
            .and_then(|mut db| read(&mut db));
            if !is_open_or_lock_error(&immutable) {
                return immutable;
            }
        }
    }
    let direct = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(anyhow::Error::from)
        .and_then(|mut db| read(&mut db));
    if !is_open_or_lock_error(&direct) {
        return direct;
    }
    // Some live WSL databases cannot be opened directly. SQLite can rebuild
    // its shared-memory index beside a private copy, not beside the source.
    // The collector compares the source DB and WAL stamps after this read.
    let temp = tempfile::tempdir()?;
    let copy = temp.path().join("source.db");
    fs::copy(path, &copy)?;
    match fs::copy(super::source::wal(path), super::source::wal(&copy)) {
        Ok(_) => {}
        Err(error) if error.kind() == ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    let mut db = Connection::open_with_flags(&copy, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    read(&mut db)
}

pub(super) fn parse(path: &Path) -> Result<ParsedFile> {
    if path
        .file_name()
        .is_some_and(|name| name == "transcript.jsonl")
    {
        // The exact native transcript location proves existence; do not open it.
        let session = path
            .ancestors()
            .nth(3)
            .and_then(Path::file_name)
            .and_then(|name| name.to_str())
            .map(unattributed);
        return Ok(ParsedFile {
            session,
            ..ParsedFile::default()
        });
    }
    if path
        .file_name()
        .is_some_and(|name| name == "conversation_summaries.db")
    {
        return read_db(path, parse_summaries);
    }
    let session = path.file_stem().and_then(|stem| stem.to_str());
    read_db(path, |db| parse_conversation(db, session))
}

fn unattributed(id: &str) -> SessionObservation {
    SessionObservation {
        id: id.to_owned(),
        workspace_scope: None,
        workspace: Workspace::from_path(None),
        title: None,
        created_at: None,
        updated_at: None,
        archived: false,
        first_linkable: 0,
        from_state: false,
    }
}

fn parse_conversation(db: &mut Connection, session: Option<&str>) -> Result<ParsedFile> {
    let tx = db.transaction()?;
    let generations = Generations::read(&tx)?;
    let mut query = prepare_variant(
        &tx,
        "SELECT CAST(metadata AS BLOB), idx, step_type FROM steps WHERE metadata IS NOT NULL",
        "SELECT CAST(metadata AS BLOB), NULL, NULL FROM steps WHERE metadata IS NOT NULL",
    )?;
    let mut rows = query.query([])?;
    let mut parsed = ParsedFile {
        session: session.map(unattributed),
        ..ParsedFile::default()
    };
    while let Some(row) = rows.next()? {
        let metadata = row.get_ref(0)?.as_blob()?;
        let Some(usage) = data(metadata, 9) else {
            continue;
        };
        let message = text(data(usage, 7));
        let model_enum = number(usage, 1);
        let name = generations
            .by_message
            .get(message.as_ref())
            .or_else(|| model_enum.and_then(|key| generations.by_enum.get(&key)))
            .map(|&index| &generations.models[index]);
        if name.is_none() && message.is_empty() {
            continue;
        }
        let tokens = Tokens {
            input_other: token_count(usage, 2),
            output: token_count(usage, 3),
            input_cache_creation: token_count(usage, 4),
            input_cache_read: token_count(usage, 5),
        };
        if tokens.total() == 0 {
            continue;
        }
        let time = data(metadata, 1)
            .and_then(|stamp| number(stamp, 1))
            .and_then(|secs| i64::try_from(secs).ok()?.checked_mul(1000))
            .unwrap_or_default();
        let (identity, native_id) = if message.is_empty() {
            let model_enum = model_enum.map_or_else(String::new, |value| value.to_string());
            (
                format!(
                    "anon:{model_enum}:{time}:{}:{}:{}:{}",
                    tokens.input_other,
                    tokens.output,
                    tokens.input_cache_creation,
                    tokens.input_cache_read
                ),
                None,
            )
        } else {
            let message = message.into_owned();
            (message.clone(), Some(message))
        };
        let mut record = usage_record(
            Tool::Antigravity,
            time,
            name.map_or("unknown", |name| &name.display),
            None,
            session,
            native_id,
            tokens,
        );
        if let Some(price) = name.and_then(|name| name.price.as_ref()) {
            record.model_resolved.clone_from(price);
        }
        if let Some(effort) = name.and_then(|name| name.effort.as_ref()) {
            record.metadata.reasoning_effort = Some(effort.clone());
        }
        if row.get::<_, Option<i64>>(2)? == Some(15) && row.get_ref(1)?.as_i64().is_ok() {
            let timing = data(metadata, 20)
                .and_then(|reference| number(reference, 3))
                .and_then(|index| i64::try_from(index).ok())
                .and_then(|index| generations.timing.get(&index));
            if let Some(&(first, streaming)) = timing {
                record.metadata.first_token_ms = first;
                record.metadata.duration_ms = streaming;
                record.metadata.latency_ms =
                    first.zip(streaming).and_then(|(a, b)| a.checked_add(b));
            }
        }
        parsed
            .records
            .push((Some(Signature::Native(identity)), record));
    }
    Ok(parsed)
}

fn prepare_variant<'db>(
    db: &'db Connection,
    full: &str,
    fallback: &str,
) -> rusqlite::Result<Statement<'db>> {
    match db.prepare(full) {
        Err(error) if error.to_string().starts_with("no such column: ") => db.prepare(fallback),
        result => result,
    }
}

fn parse_summaries(db: &mut Connection) -> Result<ParsedFile> {
    let tx = db.transaction()?;
    let columns: Vec<String> = tx
        .prepare("SELECT name FROM pragma_table_info('conversation_summaries')")?
        .query_map([], |row| row.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    let optional = |name: &'static str| {
        if columns
            .iter()
            .any(|column| column.eq_ignore_ascii_case(name))
        {
            name
        } else {
            "NULL"
        }
    };
    let mut query = tx.prepare(&format!(
        "SELECT CAST(conversation_id AS TEXT), CAST({} AS TEXT),
                CAST({} AS TEXT), CAST({} AS TEXT)
         FROM conversation_summaries",
        optional("workspace_uris"),
        optional("title"),
        optional("last_modified_time"),
    ))?;
    let mut rows = query.query([])?;
    let mut parsed = ParsedFile::default();
    while let Some(row) = rows.next()? {
        let Some(id) = row
            .get_ref(0)?
            .as_str_or_null()?
            .filter(|id| !id.trim().is_empty())
        else {
            continue;
        };
        let project = row.get_ref(1)?.as_str_or_null()?.and_then(workspace_path);
        parsed.catalog.insert(
            id.to_owned(),
            SessionObservation {
                id: id.to_owned(),
                workspace_scope: None,
                workspace: Workspace::from_path(project.as_deref()),
                title: metadata_title(row.get_ref(2)?.as_str_or_null()?),
                created_at: None,
                updated_at: row.get_ref(3)?.as_str_or_null()?.and_then(summary_time),
                archived: false,
                first_linkable: 0,
                from_state: true,
            },
        );
    }
    Ok(parsed)
}

fn summary_time(timestamp: &str) -> Option<i64> {
    let timestamp = timestamp.trim();
    let time = if let Ok(time) = timestamp.parse::<i64>() {
        if (1..1_000_000_000_000).contains(&time) {
            time * 1000
        } else {
            time
        }
    } else {
        DateTime::parse_from_rfc3339(timestamp)
            .ok()?
            .timestamp_millis()
    };
    (time > 0).then_some(time)
}

fn workspace_path(json: &str) -> Option<String> {
    let entries: Vec<serde_json::Value> = serde_json::from_str(json).ok()?;
    let uri = entries.first()?.as_str()?;
    if !uri.get(..7)?.eq_ignore_ascii_case("file://") {
        return None;
    }
    let mut path = &uri[7..];
    if path
        .get(..9)
        .is_some_and(|host| host.eq_ignore_ascii_case("localhost"))
    {
        path = &path[9..];
    }
    if !path.starts_with('/') {
        return None;
    }
    let bytes = path.as_bytes();
    let valid_encoding = bytes.iter().enumerate().all(|(index, &byte)| {
        byte != b'%'
            || bytes
                .get(index + 1..index + 3)
                .is_some_and(|digit| digit.iter().all(u8::is_ascii_hexdigit))
    });
    let decoded = if valid_encoding {
        percent_decode_str(path)
            .decode_utf8()
            .unwrap_or(Cow::Borrowed(path))
    } else {
        Cow::Borrowed(path)
    };
    if matches!(decoded.as_bytes(), [b'/', drive, b':', ..] if drive.is_ascii_alphabetic()) {
        return Some(decoded[1..].to_owned());
    }
    Some(decoded.into_owned())
}

#[derive(Default)]
struct Generations {
    models: Vec<ModelName>,
    by_enum: HashMap<u64, usize>,
    by_message: HashMap<String, usize>,
    timing: HashMap<i64, (Option<i64>, Option<i64>)>,
}

impl Generations {
    fn read(db: &Connection) -> Result<Self> {
        let mut out = Self::default();
        let mut query = prepare_variant(
            db,
            "SELECT CAST(data AS BLOB), idx FROM gen_metadata WHERE data IS NOT NULL",
            "SELECT CAST(data AS BLOB), NULL FROM gen_metadata WHERE data IS NOT NULL",
        )?;
        let mut rows = query.query([])?;
        while let Some(row) = rows.next()? {
            let Some(chat) = data(row.get_ref(0)?.as_blob()?, 1) else {
                continue;
            };
            let first = data(chat, 11).and_then(duration_ms);
            let streaming = data(chat, 12).and_then(duration_ms);
            if let (true, Some(index)) = (first.is_some() || streaming.is_some(), row.get(1)?) {
                out.timing.insert(index, (first, streaming));
            }
            let Some(usage) = data(chat, 4) else { continue };
            let message = text(data(usage, 7));
            let model_enum = number(usage, 1).filter(|key| !out.by_enum.contains_key(key));
            if message.is_empty() && model_enum.is_none() {
                continue;
            }
            let Some(name) = model_name(&text(data(chat, 19)), &text(data(chat, 21))) else {
                continue;
            };
            let index = out.models.len();
            out.models.push(name);
            if !message.is_empty() {
                out.by_message.insert(message.into_owned(), index);
            }
            if let Some(key) = model_enum {
                out.by_enum.insert(key, index);
            }
        }
        Ok(out)
    }
}

struct ModelName {
    display: String,
    price: Option<String>,
    effort: Option<String>,
}

fn model_name(response: &str, display: &str) -> Option<ModelName> {
    static EFFORT: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)\s*\((xhigh|max|high|medium|low|minimal|thinking|orchestrator|worker)\)$")
            .expect("valid display effort regex")
    });
    static RESPONSE_TIER: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)[-_](xhigh|max|high|medium|low|minimal|thinking)$")
            .expect("valid response effort regex")
    });
    static WRAPPED: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)^(?:orchestrator|worker)\s*\(([^()]+)\)$")
            .expect("valid wrapped model regex")
    });
    static NAMED: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^([^()]+?)\s*\(([^()]+)\)$").expect("valid named model regex")
    });
    static KNOWN: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"(?i)^(?:gemini|claude|gpt|o[134]|deepseek|qwen|kimi|glm|minimax|hy[34])(?-u:\b)",
        )
        .expect("valid known model regex")
    });

    let raw = display.trim();
    let response_trimmed = response.trim();
    let effort = EFFORT
        .captures(raw)
        .and_then(|caps| caps.get(1))
        .and_then(|m| dm_core::normalize_reasoning_effort(m.as_str()))
        .or_else(|| {
            RESPONSE_TIER
                .captures(response_trimmed)
                .and_then(|caps| caps.get(1))
                .and_then(|m| dm_core::normalize_reasoning_effort(m.as_str()))
        })
        .or_else(|| {
            EFFORT
                .captures(response_trimmed)
                .and_then(|caps| caps.get(1))
                .and_then(|m| dm_core::normalize_reasoning_effort(m.as_str()))
        });

    let cleaned = EFFORT.replace(response_trimmed, "");
    let tierless = RESPONSE_TIER.replace(&cleaned, "");
    let response = tierless.trim();
    if raw.is_empty() {
        return (!response.is_empty()).then(|| ModelName {
            display: response.to_owned(),
            price: None,
            effort,
        });
    }
    let cleaned = EFFORT.replace(raw, "");
    let cleaned = cleaned.trim();
    let display = WRAPPED
        .captures(cleaned)
        .and_then(|m| m.get(1))
        .map_or(cleaned, |inner| inner.as_str().trim());
    let display = if !display.is_empty() {
        display
    } else if !response.is_empty() {
        response
    } else {
        raw
    };
    let slug = |name: &str| {
        name.to_lowercase()
            .split_whitespace()
            .collect::<Vec<_>>()
            .join("-")
    };
    let override_price = NAMED.captures(raw).and_then(|parts| {
        let outer = parts.get(1)?.as_str().trim();
        let inner = parts.get(2)?.as_str().trim();
        if KNOWN.is_match(outer) {
            Some(slug(outer))
        } else if KNOWN.is_match(inner) {
            Some(slug(inner))
        } else if !outer.bytes().any(|b| b.is_ascii_digit())
            && !inner.is_empty()
            && inner.bytes().all(|b| b.is_ascii_alphabetic())
        {
            Some(inner.to_ascii_lowercase())
        } else {
            None
        }
    });
    let price = override_price
        .or_else(|| {
            (!response.is_empty() && response != display && response != raw)
                .then(|| response.to_owned())
        })
        .or_else(|| KNOWN.is_match(display).then(|| slug(display)));
    Some(ModelName {
        display: display.to_owned(),
        price,
        effort,
    })
}

fn text(value: Option<&[u8]>) -> Cow<'_, str> {
    String::from_utf8_lossy(value.unwrap_or_default())
}

fn token_count(bytes: &[u8], field: u64) -> i64 {
    number(bytes, field).map_or(0, |value| i64::try_from(value).unwrap_or(i64::MAX))
}

fn duration_ms(bytes: &[u8]) -> Option<i64> {
    let secs = number(bytes, 1);
    let nanos = number(bytes, 2);
    if secs.is_none() && nanos.is_none() {
        return None;
    }
    let secs = i64::try_from(secs.unwrap_or_default()).ok()?;
    let nanos = i64::try_from(nanos.unwrap_or_default()).ok()?;
    secs.checked_mul(1000)?.checked_add(nanos / 1_000_000)
}

fn varint(bytes: &mut &[u8]) -> Option<u64> {
    let mut value = 0;
    for shift in (0..64).step_by(7) {
        let (&byte, rest) = bytes.split_first()?;
        *bytes = rest;
        if shift == 63 && byte > 1 {
            return None;
        }
        value |= u64::from(byte & 0x7f) << shift;
        if byte < 0x80 {
            return Some(value);
        }
    }
    None
}

enum Field<'a> {
    Number(u64),
    Data(&'a [u8]),
}

// Keep the valid prefix of a torn protobuf message; never consume another row.
fn field(mut bytes: &[u8], number: u64, wire_type: u64) -> Option<Field<'_>> {
    while !bytes.is_empty() {
        let key = varint(&mut bytes)?;
        let wire = key & 7;
        let matches = key >> 3 == number && wire == wire_type;
        match wire {
            0 => {
                let value = varint(&mut bytes)?;
                if matches {
                    return Some(Field::Number(value));
                }
            }
            1 => bytes = bytes.get(8..)?,
            2 => {
                let len = usize::try_from(varint(&mut bytes)?).ok()?;
                let (value, remaining) = bytes.split_at_checked(len)?;
                bytes = remaining;
                if matches {
                    return Some(Field::Data(value));
                }
            }
            5 => bytes = bytes.get(4..)?,
            _ => return None,
        }
    }
    None
}

fn data(bytes: &[u8], key: u64) -> Option<&[u8]> {
    match field(bytes, key, 2)? {
        Field::Data(value) => Some(value),
        Field::Number(_) => None,
    }
}

fn number(bytes: &[u8], key: u64) -> Option<u64> {
    match field(bytes, key, 0)? {
        Field::Number(value) => Some(value),
        Field::Data(_) => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_rendered_model_and_timing_after_fixed_width_fields() -> Result<()> {
        let root = tempfile::tempdir()?;
        let path = root.path().join("session.db");
        let db = Connection::open(&path)?;
        db.execute_batch(
            "CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
             CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB);",
        )?;

        let mut chat = vec![
            0x15,
            0,
            0,
            0,
            0, // Unrelated fixed32 field.
            0x22,
            5,
            8,
            5,
            0x3a,
            1,
            b'm', // Usage enum and message ID.
            0x5a,
            4,
            0x10,
            0x80,
            0xf1,
            0x2b, // Submillisecond first-token duration.
            0x62,
            2,
            8,
            2, // Streaming took 2 seconds.
            0xaa,
            1,
            u8::try_from(b"Gemini 4 (Thinking)".len())?,
        ];
        chat.extend_from_slice(b"Gemini 4 (Thinking)");
        let mut generation = vec![0x0a, u8::try_from(chat.len())?];
        generation.extend(chat);
        db.execute("INSERT INTO gen_metadata VALUES (1, ?1)", [generation])?;
        let step = [
            0x0a, 2, 8, 42, // Timestamp.
            0x4a, 7, 8, 5, 0x10, 8, 0x3a, 1, b'm', // 8 tokens and a message ID.
            0xa2, 1, 2, 0x18, 1, // Generation reference.
            0x52, 0xff, // Torn unrelated field; valid prefix still counts.
        ];
        db.execute("INSERT INTO steps VALUES (1, 15, ?1)", [step.as_slice()])?;
        // A torn usage field from another row must not produce a phantom record.
        db.execute("INSERT INTO steps VALUES (2, 15, X'4A071008')", [])?;
        drop(db);

        let parsed = parse(&path)?;
        let session = parsed.session.as_ref().expect("identity from the DB stem");
        assert_eq!(session.id, "session");
        assert_eq!(session.updated_at, None);
        assert_eq!(parsed.records.len(), 1);
        let (signature, record) = &parsed.records[0];
        assert_eq!(signature, &Some(Signature::Native("m".to_owned())));
        assert_eq!(record.session.as_deref(), Some(session.id.as_str()));
        assert_eq!(record.time, 42_000);
        assert_eq!(record.model, "Gemini 4");
        assert_eq!(record.model_resolved, "gemini-4");
        assert_eq!(record.tokens.input_other, 8);
        assert_eq!(record.metadata.first_token_ms, Some(0));
        assert_eq!(record.metadata.duration_ms, Some(2000));
        assert_eq!(record.metadata.latency_ms, Some(2000));
        Ok(())
    }

    #[test]
    fn reads_legacy_blob_only_tables_but_reports_missing_usage_schema() -> Result<()> {
        let root = tempfile::tempdir()?;
        let path = root.path().join("legacy.db");
        let db = Connection::open(&path)?;
        db.execute_batch(
            "CREATE TABLE gen_metadata (data BLOB);
             INSERT INTO gen_metadata VALUES (X'0A0B22020805AA010478686967');
             CREATE TABLE steps (metadata BLOB);
             INSERT INTO steps VALUES (X'4A0408051006');",
        )?;
        let parsed = parse(&path)?;
        assert_eq!(parsed.records.len(), 1);
        let (signature, record) = &parsed.records[0];
        assert_eq!(
            signature,
            &Some(Signature::Native("anon:5:0:6:0:0:0".to_owned()))
        );
        assert_eq!(record.native_id, None);
        assert_eq!(record.model, "xhig");
        assert_eq!(record.metadata.latency_ms, None);

        db.execute("DROP TABLE steps", [])?;
        assert!(parse(&path).is_err());
        Ok(())
    }

    #[test]
    fn reads_standalone_summary_metadata_without_using_previews() -> Result<()> {
        let root = tempfile::tempdir()?;
        let path = root.path().join("conversation_summaries.db");
        let db = Connection::open(&path)?;
        db.execute_batch(
            r#"CREATE TABLE conversation_summaries (
                 conversation_id TEXT PRIMARY KEY, workspace_uris TEXT, title TEXT,
                 last_modified_time TEXT, preview TEXT
             );
             INSERT INTO conversation_summaries VALUES
                 ('native', '["file:///d%3A/Work%20Space","file:///elsewhere"]',
                  '  Native title  ', '2026-12-06 10:00:00+00:00', 'Unrelated preview'),
                 ('native ', NULL, NULL, '1700000000', 'Private preview'),
                 ('undated', NULL, NULL, '0001-01-01 00:00:00+00:00', 'Private preview');"#,
        )?;

        let parsed = parse(&path)?;
        assert_eq!(parsed.records, []);
        let native = &parsed.catalog["native"];
        assert_eq!(native.title.as_deref(), Some("Native title"));
        assert_eq!(native.workspace.key, r"D:\Work Space");
        assert_eq!(native.updated_at, Some(1_796_551_200_000));
        assert!(native.from_state);
        let preview_only = &parsed.catalog["native "];
        assert_eq!(preview_only.title, None);
        assert_eq!(preview_only.updated_at, Some(1_700_000_000_000));
        assert_eq!(parsed.catalog["undated"].updated_at, None);
        Ok(())
    }

    #[test]
    fn reads_workspace_only_summaries_but_requires_the_native_table() -> Result<()> {
        let root = tempfile::tempdir()?;
        let path = root.path().join("conversation_summaries.db");
        let db = Connection::open(&path)?;
        db.execute_batch(
            r#"CREATE TABLE conversation_summaries (conversation_id TEXT, workspace_uris TEXT);
             INSERT INTO conversation_summaries VALUES ('legacy', '["file:///work/legacy"]');"#,
        )?;
        let parsed = parse(&path)?;
        let legacy = &parsed.catalog["legacy"];
        assert_eq!(legacy.workspace.key, "/work/legacy");
        assert_eq!(legacy.updated_at, None);

        db.execute("DROP TABLE conversation_summaries", [])?;
        assert!(parse(&path).is_err());
        Ok(())
    }

    #[test]
    fn different_thinking_efforts_resolve_to_one_model_and_preserve_effort() {
        let high = model_name("gemini-4-neon-high", "Gemini 4 Neon (High)").expect("high model");
        let low = model_name("gemini-4-neon-low", "Gemini 4 Neon (Low)").expect("low model");
        assert_eq!(high.display, "Gemini 4 Neon");
        assert_eq!(low.display, "Gemini 4 Neon");
        assert_eq!(high.price.as_deref(), Some("gemini-4-neon"));
        assert_eq!(low.price.as_deref(), Some("gemini-4-neon"));
        assert_eq!(high.effort.as_deref(), Some("high"));
        assert_eq!(low.effort.as_deref(), Some("low"));
    }
}
