use std::collections::HashMap;
use std::io::BufRead;
use std::path::Path;

use anyhow::Result;
use dm_core::{Tokens, Tool, Workspace};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::{
    ParsedFile, ParserState, SessionObservation, Signature, count, for_each_event, identity,
    metadata_title, text, timestamp, usage_record,
};

const LATENCY_MS: std::ops::RangeInclusive<i64> = 100..=3_600_000;
const MAX_STEP_STARTS: usize = 256;

type Step = (Option<u64>, Option<u64>);

#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
pub(super) struct State {
    #[serde(with = "step_starts")]
    step_starts: HashMap<Step, i64>,
    session: Option<String>,
    project: Option<String>,
    #[serde(default)]
    conflicting_headers: bool,
}

pub(super) fn resume(
    reader: &mut dyn BufRead,
    path: &Path,
    output: &mut ParsedFile,
    state: &mut ParserState,
) -> Result<()> {
    if matches!(state, ParserState::Stateless) {
        *state = ParserState::Dsh(State::default());
    }
    let ParserState::Dsh(state) = state else {
        unreachable!("expected DSH parser state");
    };

    let session_dir = path.parent();
    let fallback_session = session_dir
        .and_then(Path::file_name)
        .and_then(|name| name.to_str());
    let fallback_project = session_dir
        .and_then(Path::parent)
        .and_then(Path::file_name)
        .and_then(|name| name.to_str());
    for_each_event(
        reader,
        &[
            "\"usage\"",
            "\"session\"",
            "\"step/start\"",
            "\"session/title\"",
            "\"user/message\"",
            "\"assistant/message\"",
        ],
        |event| {
            let data = &event["data"];
            match text(event, "type") {
                Some("session") => {
                    observe_header(event, output, state);
                    return;
                }
                Some("session/title") => {
                    observe_title(event, output);
                    return;
                }
                Some("user/message") => {
                    if let Some(session) = &mut output.session {
                        session.updated_at = session.updated_at.max(dsh_time(&event["time"]));
                    }
                    return;
                }
                Some("step/start") => {
                    let start = dsh_time(&event["time"]).unwrap_or(0);
                    record_step_start(&mut state.step_starts, data, start);
                    return;
                }
                Some("assistant/message") => {}
                _ => return,
            }
            let time = dsh_time(&event["time"]);
            if let Some(session) = &mut output.session {
                session.updated_at = session.updated_at.max(time);
            }

            let message = &data["message"];
            if !message.is_object() {
                return;
            }
            let usage = &data["usage"];
            let tokens = Tokens {
                input_other: count(usage, "inputTokens"),
                output: count(usage, "outputTokens"),
                input_cache_read: count(usage, "cacheReadTokens"),
                input_cache_creation: count(usage, "cacheWriteTokens"),
            };
            if tokens.total() == 0 {
                return;
            }

            let time = time.unwrap_or_default();
            let (latency, first_token) = state
                .step_starts
                .remove(&step(data))
                .and_then(|start| timing(start, time, &data["stream"]))
                .map_or((None, None), |(latency, first_token)| {
                    (Some(latency), first_token)
                });
            let native_id = text(message, "id").map(str::to_owned);
            let signature = native_id.clone().map(Signature::Native);
            let source = &message["source"];
            let mut record = usage_record(
                Tool::Dsh,
                time,
                text(source, "model").unwrap_or("unknown"),
                state.project.as_deref().or(fallback_project),
                state.session.as_deref().or(fallback_session),
                native_id,
                tokens,
            );
            apply_dsh_metadata(&mut record, source, data, latency, first_token);
            output.records.push((signature, record));
        },
    )
}

fn apply_dsh_metadata(
    record: &mut dm_core::Record,
    source: &Value,
    data: &Value,
    latency: Option<i64>,
    first_token: Option<i64>,
) {
    identity::apply(record, text(source, "provider"));
    record.metadata.reasoning_effort = text(source, "effort")
        .or_else(|| text(source, "reasoningEffort"))
        .or_else(|| text(data, "effort"))
        .or_else(|| text(data, "reasoningEffort"))
        .and_then(dm_core::normalize_reasoning_effort);
    record.metadata.latency_ms = latency;
    record.metadata.latency_approx = latency.is_some();
    record.metadata.duration_ms = None;
    record.metadata.first_token_ms = first_token;
    record.metadata.ttft_approx = first_token.is_some();
}

fn observe_title(event: &Value, parsed: &mut ParsedFile) {
    if let Some(session) = &mut parsed.session {
        if let Some(title) =
            metadata_title(text(&event["data"], "title").or_else(|| text(event, "title")))
        {
            session.title = Some(title);
        }
        session.updated_at = session.updated_at.max(dsh_time(&event["time"]));
    }
}

fn record_step_start(step_starts: &mut HashMap<Step, i64>, data: &Value, start: i64) {
    if start <= 0 {
        return;
    }
    step_starts.insert(step(data), start);
    if step_starts.len() > MAX_STEP_STARTS {
        if let Some(oldest) = step_starts
            .iter()
            .min_by_key(|&(_, &ts)| ts)
            .map(|(&key, _)| key)
        {
            step_starts.remove(&oldest);
        }
    }
}

fn observe_header(event: &Value, parsed: &mut ParsedFile, state: &mut State) {
    if let Some(id) = text(event, "id") {
        state.session = Some(id.to_owned());
    }
    if let Some(cwd) = text(event, "cwd") {
        state.project = Some(cwd.to_owned());
    }
    let Some(id) = text(event, "id").filter(|id| !id.trim().is_empty()) else {
        return;
    };
    if state.conflicting_headers {
        return;
    }
    if let Some(session) = &parsed.session {
        if session.id != id {
            state.conflicting_headers = true;
            parsed.session = None;
        }
        return;
    }
    let time = dsh_time(&event["time"]);
    let created_at = dsh_time(&event["createdAt"]).or(time);
    parsed.session = Some(SessionObservation {
        id: id.to_owned(),
        workspace_scope: None,
        workspace: Workspace::from_path(text(event, "cwd")),
        title: None,
        created_at,
        updated_at: time.max(created_at),
        archived: false,
        relation: dm_core::SessionRelation::default(),
        first_linkable: parsed.next_record_seq(),
        from_state: false,
    });
}

// JSON object keys cannot represent step tuples, so checkpoint the map as entries.
mod step_starts {
    use std::fmt;

    use serde::de::{SeqAccess, Visitor};
    use serde::{Deserializer, Serializer};

    use super::{HashMap, Step};

    pub(super) fn serialize<S: Serializer>(
        starts: &HashMap<Step, i64>,
        serializer: S,
    ) -> Result<S::Ok, S::Error> {
        serializer.collect_seq(starts)
    }

    pub(super) fn deserialize<'de, D: Deserializer<'de>>(
        deserializer: D,
    ) -> Result<HashMap<Step, i64>, D::Error> {
        struct Starts;

        impl<'de> Visitor<'de> for Starts {
            type Value = HashMap<Step, i64>;

            fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str("DSH step start entries")
            }

            fn visit_seq<A: SeqAccess<'de>>(self, mut entries: A) -> Result<Self::Value, A::Error> {
                let mut starts = HashMap::new();
                while let Some((step, start)) = entries.next_element()? {
                    starts.insert(step, start);
                }
                Ok(starts)
            }
        }

        deserializer.deserialize_seq(Starts)
    }
}

fn step(data: &Value) -> Step {
    fn index(value: &Value) -> Option<u64> {
        value.as_u64().or_else(|| value.as_str()?.parse().ok())
    }
    (index(&data["turn"]), index(&data["step"]))
}

fn timing(start: i64, end: i64, stream: &Value) -> Option<(i64, Option<i64>)> {
    let latency = end
        .checked_sub(start)
        .filter(|ms| LATENCY_MS.contains(ms))?;
    let earliest = stream.as_array().and_then(|items| {
        items
            .iter()
            .flat_map(|item| [&item["time"], &item["time0"]])
            .filter_map(dsh_time)
            .min()
    });
    let first_token = earliest
        .and_then(|time| time.checked_sub(start))
        .filter(|ms| (0..=latency).contains(ms));
    Some((latency, first_token))
}

#[expect(
    clippy::cast_possible_truncation,
    reason = "dsh timestamps use whole milliseconds"
)]
fn dsh_time(value: &Value) -> Option<i64> {
    let number = value
        .as_f64()
        .or_else(|| value.as_str()?.trim().parse().ok());
    if let Some(number) = number.filter(|number| number.is_finite() && *number > 0.0) {
        let millis = if number < 1e12 {
            number * 1000.0
        } else {
            number
        };
        return Some(millis.floor() as i64);
    }
    let time = timestamp(value);
    (time > 0).then_some(time)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compressed_frames_keep_step_and_session_state_after_restart() -> Result<()> {
        let first = br#"
{"type": "session","id":"s","cwd":"/work"}
{"type":"step/start","time":"2026-10-12T00:00:00Z","data":{"turn":1,"step":2}}
"#;
        let second = br#"
{"type":"assistant/message","data":{"turn":1,"step":2,"message":{"id":"r"},"usage":{"outputTokens":0}}}
{"type":"assistant/message","time":1791763201.25,"data":{"turn":1,"step":2,"message":{"id":"r","source":{"provider":"qodercn","model":"DFMODEL"}},"usage":{"inputTokens":2,"cacheReadTokens":11,"cacheWriteTokens":5,"outputTokens":3},"stream":[{"time":"2026-10-12T00:00:00.850Z"},{"time":1791763200500,"time0":1791763200.25}]}}
{"type":"assistant/message","time":1791763202000,"data":{"turn":1,"step":2,"message":{"id":"later"},"usage":{"outputTokens":2}}}
"#;
        let path = Path::new("fallback-project/fallback-session/session.v4.jsonl.zstd");
        let mut parsed = ParsedFile::default();
        let mut state = ParserState::default();
        resume_frame(first, path, &mut parsed, &mut state)?;
        let mut state = serde_json::from_slice(&serde_json::to_vec(&state)?)?;
        resume_frame(second, path, &mut parsed, &mut state)?;
        let [(signature, record), (_, next)] = parsed.records.as_slice() else {
            panic!("expected two billable messages");
        };
        assert_eq!(*signature, Some(Signature::Native("r".to_owned())));
        assert_eq!(record.native_id.as_deref(), Some("r"));
        assert_eq!(record.session.as_deref(), Some("s"));
        assert_eq!(record.workspace_key, "/work");
        assert_eq!(record.time, 1_791_763_201_250);
        assert_eq!(record.model, "DFMODEL");
        assert_eq!(record.model_display, "DeepSeek-V4.1-Flash");
        assert_eq!(record.model_resolved, "deepseek-flash");
        assert_eq!(record.metadata.model_provider.as_deref(), Some("qodercn"));
        assert_eq!(record.tokens.input_other, 2);
        assert_eq!(record.tokens.input_cache_read, 11);
        assert_eq!(record.tokens.input_cache_creation, 5);
        assert_eq!(record.metadata.latency_ms, Some(1250));
        assert_eq!(record.metadata.duration_ms, None);
        assert_eq!(record.metadata.first_token_ms, Some(250));
        assert_eq!(
            dm_core::effective_generation_ms(
                record.metadata.duration_ms,
                record.metadata.latency_ms,
                record.metadata.first_token_ms,
            ),
            Some(1000)
        );
        assert!(record.metadata.ttft_approx);
        assert_eq!(next.metadata.latency_ms, None);
        Ok(())
    }

    #[test]
    fn explicit_header_controls_metadata_through_conflicting_frames() -> Result<()> {
        let path = Path::new("encoded/own/session.v4.jsonl.zstd");
        let mut parsed = ParsedFile::default();
        let mut state = ParserState::default();
        let before_header = br#"
{"type":"assistant/message","time":1790000000,"data":{"message":{"id":"fallback"},"usage":{"outputTokens":1}}}
"#;
        resume_frame(before_header, path, &mut parsed, &mut state)?;
        assert!(parsed.session.is_none());
        assert_eq!(parsed.records[0].1.session.as_deref(), Some("own"));

        let metadata = br#"
{"type":"session","id":"own","cwd":"/work","createdAt":1790000001}
{"type":"user/message","time":1790000002,"data":{"message":{"content":"Private prompt"}}}
{"type":"session/title","time":1790000003,"data":{"title":" Renamed "}}
"#;
        resume_frame(metadata, path, &mut parsed, &mut state)?;
        let session = parsed
            .session
            .as_ref()
            .expect("header identifies the session");
        assert_eq!(session.first_linkable, 1);
        assert_eq!(session.workspace.key, "/work");
        assert_eq!(session.created_at, Some(1_790_000_001_000));
        assert_eq!(session.updated_at, Some(1_790_000_003_000));
        assert_eq!(session.title.as_deref(), Some("Renamed"));

        let conflict = br#"{"type":"session","id":"other","cwd":"/other"}"#;
        resume_frame(conflict, path, &mut parsed, &mut state)?;
        assert!(parsed.session.is_none());
        let checkpoint = serde_json::to_vec(&(parsed, state))?;
        let (mut parsed, mut state) = serde_json::from_slice(&checkpoint)?;
        let appended = br#"
{"type":"session","id":"own","cwd":"/work"}
{"type":"assistant/message","time":1790000004,"data":{"message":{"id":"explicit"},"usage":{"outputTokens":2}}}
"#;
        resume_frame(appended, path, &mut parsed, &mut state)?;
        assert!(parsed.session.is_none());
        assert_eq!(parsed.records[1].1.session.as_deref(), Some("own"));
        assert_eq!(parsed.records[1].1.tokens.output, 2);
        Ok(())
    }

    #[test]
    fn numeric_unix_second_step_start_computes_latency_and_ttft() -> Result<()> {
        let frame = br#"
{"type":"step/start","time":1791763200.0,"data":{"turn":1,"step":1}}
{"type":"assistant/message","time":1791763202.5,"data":{"turn":1,"step":1,"message":{"id":"m1","source":{"model":"deepseek-v4"}},"usage":{"inputTokens":10,"outputTokens":200},"stream":[{"time":1791763200.5}]}}
"#;
        let mut parsed = ParsedFile::default();
        let mut state = ParserState::default();
        resume_frame(
            frame,
            Path::new("p/s/session.v4.jsonl.zstd"),
            &mut parsed,
            &mut state,
        )?;
        let [(_, rec)] = parsed.records.as_slice() else {
            panic!("expected one billable message");
        };
        assert_eq!(rec.metadata.latency_ms, Some(2500));
        assert_eq!(rec.metadata.first_token_ms, Some(500));
        assert_eq!(rec.metadata.duration_ms, None);
        Ok(())
    }

    fn resume_frame(
        frame: &[u8],
        path: &Path,
        parsed: &mut ParsedFile,
        state: &mut ParserState,
    ) -> Result<()> {
        let compressed = zstd::stream::encode_all(frame, 1)?;
        let decoder = zstd::stream::read::Decoder::new(compressed.as_slice())?;
        resume(&mut std::io::BufReader::new(decoder), path, parsed, state)
    }
}
