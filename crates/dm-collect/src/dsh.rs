use std::collections::HashMap;
use std::io::BufRead;
use std::path::Path;

use anyhow::Result;
use dm_core::{Tokens, Tool};
use serde_json::Value;

use super::{
    ParsedFile, Signature, count, for_each_event, identity, text, timestamp, transcript,
    usage_record,
};

const LATENCY_MS: std::ops::RangeInclusive<i64> = 100..=3_600_000;

type Step = (Option<u64>, Option<u64>);

pub(super) fn parse(path: &Path) -> Result<ParsedFile> {
    let session_dir = path.parent();
    let fallback_session = session_dir
        .and_then(Path::file_name)
        .and_then(|name| name.to_str());
    let fallback_project = session_dir
        .and_then(Path::parent)
        .and_then(Path::file_name)
        .and_then(|name| name.to_str());
    parse_transcript(transcript(path)?, fallback_project, fallback_session)
}

fn parse_transcript(
    reader: impl BufRead,
    fallback_project: Option<&str>,
    fallback_session: Option<&str>,
) -> Result<ParsedFile> {
    let mut output = ParsedFile::default();
    let mut step_starts = HashMap::<Step, i64>::new();
    let mut session = None;
    let mut project = None;
    for_each_event(
        reader,
        &["\"usage\"", "\"session\"", "\"step/start\""],
        |event| {
            let data = &event["data"];
            match text(event, "type") {
                Some("session") => {
                    if let Some(id) = text(event, "id") {
                        session = Some(id.to_owned());
                    }
                    if let Some(cwd) = text(event, "cwd") {
                        project = Some(cwd.to_owned());
                    }
                    return;
                }
                Some("step/start") => {
                    let start = timestamp(&event["time"]);
                    if start > 0 {
                        step_starts.insert(step(data), start);
                    }
                    return;
                }
                Some("assistant/message") => {}
                _ => return,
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

            let time = dsh_time(&event["time"]).unwrap_or_default();
            let (latency, first_token) = step_starts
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
                project.as_deref().or(fallback_project),
                session.as_deref().or(fallback_session),
                native_id,
                tokens,
            );
            identity::apply(&mut record, text(source, "provider"));
            record.metadata.latency_ms = latency;
            record.metadata.duration_ms = latency;
            record.metadata.first_token_ms = first_token;
            record.metadata.ttft_approx = first_token.is_some();
            output.records.push((signature, record));
        },
    )?;
    Ok(output)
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
    fn compressed_frames_share_step_state_until_billable_usage() -> Result<()> {
        let first = br#"
{"type": "session","id":"s","cwd":"/work"}
{"type":"step/start","time":"2026-10-12T00:00:00Z","data":{"turn":1,"step":2}}
"#;
        let second = br#"
{"type":"assistant/message","data":{"turn":1,"step":2,"message":{"id":"r"},"usage":{"outputTokens":0}}}
{"type":"assistant/message","time":1791763201.25,"data":{"turn":1,"step":2,"message":{"id":"r","source":{"provider":"qodercn","model":"DFMODEL"}},"usage":{"inputTokens":2,"cacheReadTokens":11,"cacheWriteTokens":5,"outputTokens":3},"stream":[{"time":"2026-10-12T00:00:00.850Z"},{"time":1791763200500,"time0":1791763200.25}]}}
{"type":"assistant/message","time":1791763202000,"data":{"turn":1,"step":2,"message":{"id":"later"},"usage":{"outputTokens":2}}}
"#;
        let fixture = tempfile::tempdir()?;
        let path = fixture.path().join("session.v4.jsonl.zstd");
        let mut file = std::fs::File::create(&path)?;
        for frame in [first.as_slice(), second.as_slice()] {
            zstd::stream::copy_encode(frame, &mut file, 1)?;
        }
        drop(file);
        let parsed = parse(&path)?;
        let [(signature, record), (_, next)] = parsed.records.as_slice() else {
            panic!("expected two billable messages");
        };
        assert_eq!(*signature, Some(Signature::Native("r".to_owned())));
        assert_eq!(record.native_id.as_deref(), Some("r"));
        assert_eq!(record.session.as_deref(), Some("s"));
        assert_eq!(record.time, 1_791_763_201_250);
        assert_eq!(record.model, "DFMODEL");
        assert_eq!(record.model_display, "DeepSeek-V4.1-Flash");
        assert_eq!(record.model_resolved, "deepseek-flash");
        assert_eq!(record.metadata.model_provider.as_deref(), Some("qodercn"));
        assert_eq!(record.tokens.input_other, 2);
        assert_eq!(record.tokens.input_cache_read, 11);
        assert_eq!(record.tokens.input_cache_creation, 5);
        assert_eq!(record.metadata.latency_ms, Some(1250));
        assert_eq!(record.metadata.duration_ms, Some(1250));
        assert_eq!(record.metadata.first_token_ms, Some(250));
        assert!(record.metadata.ttft_approx);
        assert_eq!(next.metadata.latency_ms, None);
        Ok(())
    }
}
