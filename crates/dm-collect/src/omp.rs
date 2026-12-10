use std::borrow::Cow;
use std::io::BufRead;
use std::path::Path;

use anyhow::Result;
use dm_core::{Tokens, Tool};
use serde_json::Value;

use super::{
    ParsedFile, Signature, count, for_each_event, identity, integer, text, timestamp, transcript,
    usage_record,
};

pub(super) fn parse(path: &Path) -> Result<ParsedFile> {
    let fallback_session = path.file_stem().and_then(|name| name.to_str());
    parse_transcript(transcript(path)?, fallback_session)
}

fn parse_transcript(reader: impl BufRead, fallback_session: Option<&str>) -> Result<ParsedFile> {
    let mut output = ParsedFile::default();
    let mut is_session = false;
    let mut session = None;
    let mut project = None;
    for_each_event(reader, &["\"session\"", "\"usage\""], |event| {
        let kind = text(event, "type");
        if kind == Some("session") {
            is_session = true;
            if let Some(id) = text(event, "id") {
                session = Some(id.to_owned());
            }
            if let Some(cwd) = text(event, "cwd") {
                project = Some(cwd.to_owned());
            }
            return;
        }
        if !is_session {
            return;
        }
        let message = &event["message"];
        let (carrier, inner_time) = match kind {
            Some("message") if text(message, "role") == Some("assistant") => {
                (message, integer(&message["timestamp"]))
            }
            Some("model_usage") => (event, 0),
            // Subagent usage is recorded again in its own transcript, not here.
            _ => return,
        };
        let usage = &carrier["usage"];
        let tokens = Tokens {
            input_other: count(usage, "input"),
            output: count(usage, "output"),
            input_cache_read: count(usage, "cacheRead"),
            input_cache_creation: count(usage, "cacheWrite"),
        };
        if tokens.total() == 0 {
            return;
        }

        let outer_time = &event["timestamp"];
        let time = if inner_time == 0 {
            timestamp(outer_time)
        } else {
            inner_time
        };
        // Fork copies retain both fields. Short entry IDs alone can collide.
        let id = key_part(&event["id"]);
        let signature = format!("{id}|{}", key_part(outer_time));
        let native_id = (!id.is_empty()).then(|| signature.clone());
        let mut record = usage_record(
            Tool::Omp,
            time,
            text(carrier, "model").unwrap_or("unknown"),
            project.as_deref(),
            session.as_deref().or(fallback_session),
            native_id,
            tokens,
        );
        identity::apply(&mut record, text(carrier, "provider"));
        let duration = duration(&carrier["duration"]);
        record.metadata.latency_ms = duration;
        record.metadata.duration_ms = duration;
        output
            .records
            .push((Some(Signature::Native(signature)), record));
    })?;
    Ok(output)
}

fn key_part(value: &Value) -> Cow<'_, str> {
    match value {
        Value::String(value) => Cow::Borrowed(value),
        Value::Number(value) if value.as_f64().is_some_and(|n| n != 0.0) => {
            Cow::Owned(value.to_string())
        }
        Value::Bool(true) => Cow::Borrowed("true"),
        _ => Cow::Borrowed(""),
    }
}

#[expect(
    clippy::cast_possible_truncation,
    reason = "omp supplies fractional milliseconds"
)]
fn duration(value: &Value) -> Option<i64> {
    let raw = value
        .as_f64()
        .or_else(|| value.as_str()?.trim().parse().ok())?;
    (raw > 0.0 && raw <= 3_600_000.0).then(|| raw.round() as i64)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn off_transcript_usage_and_assistant_share_the_fork_key_format() -> Result<()> {
        let jsonl = r#"
{"type":"model_usage","id":"stray","usage":{"input":99}}
{"type":"title","title":"test"}
{"type":"session","id":"s","cwd":"/work"}
{"type":"message","id":"short","timestamp":"2026-09-01T12:00:00Z","message":{"role":"assistant","usage":{"input":0}}}
{"type":"message","id":"short","timestamp":"2026-09-01T12:00:00Z","message":{"role":"assistant","timestamp":1790000000000,"duration":123.5,"provider":"proxy","model":"vendor/qfmodel","usage":{"input":2,"output":3,"cacheRead":5,"cacheWrite":7}}}
{"type":"message","id":"child","message":{"role":"toolResult","details":{"usage":{"input":99}}}}
{"type":"model_usage","id":"short","timestamp":"2026-09-01T12:00:01Z","duration":100,"model":"sn-gfmodel-1017-512k","usage":{"input":11}}
{"type":"model_usage","timestamp":"2026-09-01T12:00:02Z","duration":3600001,"usage":{"input":13}}
"#;
        let parsed = parse_transcript(jsonl.as_bytes(), None)?;
        let [
            (assistant_key, assistant),
            (background_key, background),
            (anonymous_key, anonymous),
        ] = parsed.records.as_slice()
        else {
            panic!("expected usage from the valid session, not from subagent results");
        };
        assert_eq!(
            *assistant_key,
            Some(Signature::Native("short|2026-09-01T12:00:00Z".to_owned()))
        );
        assert_ne!(assistant_key, background_key);
        assert_eq!(
            assistant.native_id.as_deref(),
            Some("short|2026-09-01T12:00:00Z")
        );
        assert_eq!(assistant.time, 1_790_000_000_000);
        assert_eq!(assistant.tokens.input_other, 2);
        assert_eq!(assistant.tokens.input_cache_read, 5);
        assert_eq!(assistant.metadata.latency_ms, Some(124));
        assert_eq!(assistant.metadata.first_token_ms, None);
        assert_eq!(assistant.model_display, "Qwen3.8-Flash");
        assert_eq!(assistant.model_resolved, "qwen3.8-flash");
        assert_eq!(background.metadata.duration_ms, Some(100));
        assert_eq!(background.model_resolved, "glm-5.3-flash");
        assert_eq!(background.model_display, "sn-gfmodel-1017-512k");
        assert_eq!(anonymous.native_id, None);
        assert_eq!(
            *anonymous_key,
            Some(Signature::Native("|2026-09-01T12:00:02Z".to_owned()))
        );
        assert_eq!(anonymous.metadata.latency_ms, None);
        Ok(())
    }
}
