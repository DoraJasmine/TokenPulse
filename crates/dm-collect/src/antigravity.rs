use std::borrow::Cow;
use std::collections::HashMap;
use std::fs;
use std::io::ErrorKind;
use std::path::Path;
use std::sync::LazyLock;

use anyhow::Result;
use dm_core::{Tokens, Tool};
use percent_encoding::percent_decode_str;
use regex::Regex;
use rusqlite::{Connection, ErrorCode, OpenFlags, OptionalExtension, Statement};

use super::{ParsedFile, Signature, usage_record};

fn read_db<T>(path: &Path, read: impl Fn(&mut Connection) -> Result<T>) -> Result<T> {
    let direct = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(anyhow::Error::from)
        .and_then(|mut db| read(&mut db));
    if !direct.as_ref().is_err_and(|error| {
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
    }) {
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
    let session = path.file_stem().and_then(|stem| stem.to_str());
    let project = summary_project(path, session)?;
    read_db(path, |db| {
        parse_conversation(db, session, project.as_deref())
    })
}

fn parse_conversation(
    db: &mut Connection,
    session: Option<&str>,
    project: Option<&str>,
) -> Result<ParsedFile> {
    let tx = db.transaction()?;
    let generations = Generations::read(&tx)?;
    let mut query = prepare_variant(
        &tx,
        "SELECT CAST(metadata AS BLOB), idx, step_type FROM steps WHERE metadata IS NOT NULL",
        "SELECT CAST(metadata AS BLOB), NULL, NULL FROM steps WHERE metadata IS NOT NULL",
    )?;
    let mut rows = query.query([])?;
    let mut parsed = ParsedFile::default();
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
            project,
            session,
            native_id,
            tokens,
        );
        if let Some(price) = name.and_then(|name| name.price.as_ref()) {
            record.model_resolved.clone_from(price);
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

fn summary_project(path: &Path, session: Option<&str>) -> Result<Option<String>> {
    let (Some(home), Some(session)) = (path.parent().and_then(Path::parent), session) else {
        return Ok(None);
    };
    let path = home.join("conversation_summaries.db");
    match path.metadata() {
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        result => {
            result?;
        }
    }
    let uris: Option<String> = read_db(&path, |db| {
        Ok(db
            .query_row(
                "SELECT CAST(workspace_uris AS TEXT) FROM conversation_summaries
         WHERE conversation_id = ?1",
                [session],
                |row| row.get(0),
            )
            .optional()?
            .flatten())
    })?;
    Ok(uris.as_deref().and_then(workspace_path))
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
}

fn model_name(response: &str, display: &str) -> Option<ModelName> {
    static EFFORT: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)\s*\((?:xhigh|high|medium|low|minimal|thinking|orchestrator|worker)\)$")
            .expect("valid display effort regex")
    });
    static RESPONSE_TIER: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)[-_](?:xhigh|high|medium|low|minimal|thinking)$")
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

    let cleaned = EFFORT.replace(response.trim(), "");
    let tierless = RESPONSE_TIER.replace(&cleaned, "");
    let response = tierless.trim();
    let raw = display.trim();
    if raw.is_empty() {
        return (!response.is_empty()).then(|| ModelName {
            display: response.to_owned(),
            price: None,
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
        assert_eq!(parsed.records.len(), 1);
        let (signature, record) = &parsed.records[0];
        assert_eq!(signature, &Some(Signature::Native("m".to_owned())));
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
}
