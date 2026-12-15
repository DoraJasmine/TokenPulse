use std::borrow::Cow;
use std::io::BufRead;
use std::path::Path;

use anyhow::Result;
use dm_core::{Tokens, Tool, Workspace};
use serde_json::Value;

use super::{
    ParsedFile, ParserState, SessionObservation, Signature, count, for_each_event, identity,
    integer, metadata_title, text, timestamp, usage_record,
};

#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
pub(super) struct State {
    is_session: bool,
    session: Option<String>,
    project: Option<String>,
    #[serde(default)]
    conflicting_headers: bool,
    #[serde(default)]
    title_slot_read: bool,
    pending_title: Option<String>,
    #[serde(default)]
    thinking_level: Option<String>,
}

pub(super) fn resume(
    reader: &mut dyn BufRead,
    path: &Path,
    parsed: &mut ParsedFile,
    state: &mut ParserState,
) -> Result<()> {
    if matches!(state, ParserState::Stateless) {
        *state = ParserState::Omp(State::default());
    }
    let ParserState::Omp(state) = state else {
        unreachable!("incompatible OMP parser state");
    };
    let fallback_session = path.file_stem().and_then(|name| name.to_str());
    let first = state.read_title_slot(reader)?;
    let mut observe = |event: &Value| {
        let kind = text(event, "type");
        if kind == Some("session") {
            state.is_session = true;
            if let Some(id) = text(event, "id") {
                state.session = Some(id.to_owned());
            }
            if let Some(cwd) = text(event, "cwd") {
                state.project = Some(cwd.to_owned());
            }
            state.observe_header(event, parsed);
            return;
        }
        if kind == Some("thinking_level_change") {
            state.thinking_level = text(event, "thinkingLevel")
                .or_else(|| text(event, "level"))
                .and_then(dm_core::normalize_reasoning_effort);
            return;
        }
        if !state.is_session {
            return;
        }
        let message = &event["message"];
        let role = text(message, "role");
        let (carrier, inner_time) = match kind {
            Some("message") if matches!(role, Some("user" | "assistant")) => {
                (message, integer(&message["timestamp"]))
            }
            Some("model_usage") => (event, 0),
            // Subagent usage is recorded again in its own transcript, not here.
            _ => return,
        };
        let outer_time = &event["timestamp"];
        let time = if inner_time == 0 {
            timestamp(outer_time)
        } else {
            inner_time
        };
        if let Some(session) = &mut parsed.session
            && time > 0
        {
            session.updated_at = session.updated_at.max(Some(time));
        }
        if kind == Some("message") && role == Some("user") {
            return;
        }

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

        // Fork copies retain both fields. Short entry IDs alone can collide.
        let id = key_part(&event["id"]);
        let signature = format!("{id}|{}", key_part(outer_time));
        let native_id = (!id.is_empty()).then(|| signature.clone());
        let mut record = usage_record(
            Tool::Omp,
            time,
            text(carrier, "model").unwrap_or("unknown"),
            state.project.as_deref(),
            state.session.as_deref().or(fallback_session),
            native_id,
            tokens,
        );
        identity::apply(&mut record, text(carrier, "provider"));
        record.metadata.reasoning_effort =
            omp_effort(carrier, event, state.thinking_level.as_deref());
        let duration = duration(&carrier["duration"]);
        record.metadata.latency_ms = duration;
        record.metadata.duration_ms = duration;
        parsed
            .records
            .push((Some(Signature::Native(signature)), record));
    };
    if let Some(event) = &first {
        observe(event);
    }
    for_each_event(
        reader,
        &[
            "\"session\"",
            "\"usage\"",
            "\"message\"",
            "\"model_usage\"",
            "\"thinking_level_change\"",
        ],
        observe,
    )
}

fn omp_effort(carrier: &Value, event: &Value, fallback: Option<&str>) -> Option<String> {
    text(carrier, "thinkingLevel")
        .or_else(|| text(carrier, "reasoningEffort"))
        .or_else(|| text(carrier, "effort"))
        .or_else(|| text(event, "thinkingLevel"))
        .and_then(dm_core::normalize_reasoning_effort)
        .or_else(|| fallback.map(str::to_owned))
}

impl State {
    fn read_title_slot(&mut self, reader: &mut dyn BufRead) -> Result<Option<Value>> {
        if self.title_slot_read {
            return Ok(None);
        }
        let mut line = Vec::new();
        if !super::transcript::read_log_line(reader, &mut line)? {
            return Ok(None);
        }
        self.title_slot_read = true;
        let event = serde_json::from_str::<Value>(&String::from_utf8_lossy(&line)).ok();
        if let Some(event) = &event
            && text(event, "type") == Some("title")
        {
            self.pending_title = metadata_title(text(event, "title"));
        }
        // A legacy transcript can start with its session header instead of a title slot.
        Ok(event)
    }

    fn observe_header(&mut self, event: &Value, parsed: &mut ParsedFile) {
        let Some(id) = text(event, "id").filter(|id| !id.trim().is_empty()) else {
            return;
        };
        if self.conflicting_headers {
            return;
        }
        if let Some(session) = &parsed.session {
            if session.id != id {
                self.conflicting_headers = true;
                parsed.session = None;
            }
            return;
        }
        let time = timestamp(&event["timestamp"]);
        let time = (time > 0).then_some(time);
        parsed.session = Some(SessionObservation {
            id: id.to_owned(),
            workspace_scope: None,
            workspace: Workspace::from_path(text(event, "cwd")),
            title: self.pending_title.take(),
            created_at: time,
            updated_at: time,
            archived: false,
            relation: dm_core::SessionRelation::default(),
            first_linkable: parsed.next_record_seq(),
            from_state: false,
        });
    }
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
        let initial = r#"
{"type":"model_usage","id":"stray","usage":{"input":99}}
{"type":"title","title":"test"}
{"type":"session","id":"s","cwd":"/work"}
{"type":"message","id":"short","timestamp":"2026-09-01T12:00:00Z","message":{"role":"assistant","usage":{"input":0}}}
{"type":"message","id":"short","timestamp":"2026-09-01T12:00:00Z","message":{"role":"assistant","timestamp":1790000000000,"duration":123.5,"provider":"proxy","model":"vendor/qfmodel","usage":{"input":2,"output":3,"cacheRead":5,"cacheWrite":7}}}
"#;
        let appended = r#"
{"type":"message","id":"child","message":{"role":"toolResult","details":{"usage":{"input":99}}}}
{"type":"model_usage","id":"short","timestamp":"2026-09-01T12:00:01Z","duration":100,"model":"sn-gfmodel-1017-512k","usage":{"input":11}}
{"type":"model_usage","timestamp":"2026-09-01T12:00:02Z","duration":3600001,"usage":{"input":13}}
"#;
        let path = Path::new("test.jsonl");
        let mut parsed = ParsedFile::default();
        let mut state = ParserState::default();
        resume(&mut initial.as_bytes(), path, &mut parsed, &mut state)?;
        resume(&mut appended.as_bytes(), path, &mut parsed, &mut state)?;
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
        assert_eq!(background.session.as_deref(), Some("s"));
        assert_eq!(background.workspace_key, "/work");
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

    #[test]
    fn fixed_title_slot_survives_restart_but_conflicting_headers_invalidate_the_session()
    -> Result<()> {
        let path = Path::new("filename.jsonl");
        let mut parsed = ParsedFile::default();
        let mut state = ParserState::default();
        let slot = "{\"type\":\"title\",\"title\":\" Title slot \",\"pad\":\"   \"}\n";
        resume(&mut slot.as_bytes(), path, &mut parsed, &mut state)?;
        assert!(parsed.session.is_none());

        let checkpoint = serde_json::to_vec(&(parsed, state))?;
        let (mut parsed, mut state) = serde_json::from_slice(&checkpoint)?;
        let metadata = r#"
{"type":"session","id":"native","timestamp":100,"cwd":"/work"}
{"type":"message","message":{"role":"user","timestamp":200,"content":"Private prompt"}}
{"type":"title","title":"Out-of-slot title"}
"#;
        resume(&mut metadata.as_bytes(), path, &mut parsed, &mut state)?;
        let session = parsed
            .session
            .as_ref()
            .expect("header identifies the session");
        assert_eq!(session.id, "native");
        assert_eq!(session.workspace.key, "/work");
        assert_eq!(session.title.as_deref(), Some("Title slot"));
        assert_eq!(session.created_at, Some(100));
        assert_eq!(session.updated_at, Some(200));
        assert_eq!(parsed.records, []);

        let conflict = r#"{"type":"session","id":"other","cwd":"/other"}"#;
        resume(&mut conflict.as_bytes(), path, &mut parsed, &mut state)?;
        assert!(parsed.session.is_none());
        let checkpoint = serde_json::to_vec(&(parsed, state))?;
        let (mut parsed, mut state) = serde_json::from_slice(&checkpoint)?;
        let appended = r#"
{"type":"session","id":"native","cwd":"/work"}
{"type":"model_usage","id":"call","timestamp":300,"usage":{"input":2}}
"#;
        resume(&mut appended.as_bytes(), path, &mut parsed, &mut state)?;
        assert!(parsed.session.is_none());
        assert_eq!(parsed.records[0].1.session.as_deref(), Some("native"));
        assert_eq!(parsed.records[0].1.tokens.input_other, 2);
        Ok(())
    }
}
