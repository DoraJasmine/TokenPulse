use std::collections::HashMap;
use std::io::BufRead;
use std::path::Path;

use anyhow::Result;
use dm_core::{Tokens, Tool};
use serde_json::Value;

use super::{
    ParsedFile, Signature, count, for_each_event, text, timestamp, transcript, usage_record,
};

const MAX_CHAIN_HOPS: usize = 32;
const LATENCY_MS: std::ops::RangeInclusive<i64> = 100..=3_600_000;

struct ChainNode {
    parent: Option<String>,
    time: Option<i64>,
    attachment: bool,
}

struct Window {
    first_parent: Option<String>,
    request_ref: Option<String>,
    starts_at_first_block: bool,
    first_output: Option<i64>,
    end: Option<i64>,
}

impl Window {
    fn new(event: &Value, message: &Value, time: Option<i64>) -> Self {
        let index = &event["apiBlockIndex"];
        let starts_at_first_block = index.is_null() || number(index) == Some(0.0);
        Self {
            first_parent: parent(event).map(str::to_owned),
            request_ref: text(event, "requestRef").map(str::to_owned),
            starts_at_first_block,
            first_output: starts_at_first_block
                .then(|| thinking_start(event, message, time?))
                .flatten(),
            end: time,
        }
    }

    fn timing(
        &self,
        chain: &HashMap<String, ChainNode>,
        api_requests: &HashMap<String, i64>,
    ) -> Option<(i64, Option<i64>)> {
        if !self.starts_at_first_block {
            return None;
        }
        let chain_start = chain_start(chain, self.first_parent.as_deref());
        let send = self
            .request_ref
            .as_ref()
            .and_then(|id| api_requests.get(id));
        let start = chain_start.max(send.copied())?;
        let latency = self
            .end?
            .checked_sub(start)
            .filter(|ms| LATENCY_MS.contains(ms))?;
        let first_token = self
            .first_output
            .and_then(|first| first.checked_sub(start))
            .filter(|ms| (1..=latency).contains(ms));
        Some((latency, first_token))
    }
}

pub(super) fn parse(path: &Path) -> Result<ParsedFile> {
    let fallback_project = path
        .parent()
        .and_then(Path::file_name)
        .and_then(|name| name.to_str());
    let fallback_session = path.file_stem().and_then(|name| name.to_str());
    parse_transcript(transcript(path)?, fallback_project, fallback_session)
}

fn parse_transcript(
    reader: impl BufRead,
    fallback_project: Option<&str>,
    fallback_session: Option<&str>,
) -> Result<ParsedFile> {
    let mut output = ParsedFile::default();
    let mut chain = HashMap::new();
    let mut api_requests = HashMap::new();
    let mut windows = HashMap::<String, Window>::new();
    let mut pending_timing = Vec::new();
    for_each_event(
        reader,
        &["\"assistant\"", "\"api-request\"", "\"uuid\""],
        |event| {
            let kind = text(event, "type");
            let time = timestamp(&event["timestamp"]);
            let known_time = (time != 0).then_some(time);
            if let Some(uuid) = uuid(event, "uuid") {
                let attachment = kind == Some("attachment");
                chain.insert(
                    uuid.to_owned(),
                    ChainNode {
                        parent: if attachment {
                            parent(event).map(str::to_owned)
                        } else {
                            None
                        },
                        time: known_time,
                        attachment,
                    },
                );
            }
            if kind == Some("api-request") {
                if let (Some(id), Some(time)) = (text(event, "id"), known_time) {
                    api_requests.insert(id.to_owned(), time);
                }
                return;
            }
            if kind != Some("assistant") {
                return;
            }
            let message = &event["message"];
            let message_id = text(message, "id");
            if let Some(id) = message_id {
                if let Some(window) = windows.get_mut(id) {
                    window.end = window.end.max(known_time);
                } else {
                    windows.insert(id.to_owned(), Window::new(event, message, known_time));
                }
            }

            let (tokens, short, long) = usage_tokens(&message["usage"]);
            if tokens.total() == 0 {
                return;
            }

            let native_id = message_id
                .map(|id| format!("{id}|{}", text(event, "requestId").unwrap_or_default()));
            let signature = native_id.clone().map(Signature::Native);
            let mut record = usage_record(
                Tool::ClaudeCode,
                time,
                text(message, "model").unwrap_or("unknown"),
                text(event, "cwd").or(fallback_project),
                text(event, "sessionId").or(fallback_session),
                native_id,
                tokens,
            );
            record.cache_creation_short = short;
            record.cache_creation_long = long;
            if let Some(id) = message_id.filter(|_| text(message, "stop_reason").is_some()) {
                pending_timing.push((output.records.len(), id.to_owned()));
            }
            output.records.push((signature, record));
        },
    )?;
    for (index, id) in pending_timing {
        if let Some((latency, first_token)) = windows
            .get(&id)
            .and_then(|window| window.timing(&chain, &api_requests))
        {
            let metadata = &mut output.records[index].1.metadata;
            metadata.latency_ms = Some(latency);
            metadata.first_token_ms = first_token;
            metadata.ttft_approx = first_token.is_some();
        }
    }
    Ok(output)
}

fn usage_tokens(usage: &Value) -> (Tokens, Option<i64>, Option<i64>) {
    let breakdown = &usage["cache_creation"];
    let (short, long) = if breakdown.is_object() {
        (
            Some(ttl(
                breakdown,
                "ephemeral_5m_input_tokens",
                "ephemeral_5m_write_tokens",
            )),
            Some(ttl(
                breakdown,
                "ephemeral_1h_input_tokens",
                "ephemeral_1h_write_tokens",
            )),
        )
    } else {
        (None, None)
    };
    let cache_creation = count(usage, "cache_creation_input_tokens");
    let tokens = Tokens {
        input_other: count(usage, "input_tokens"),
        output: count(usage, "output_tokens"),
        input_cache_read: count(usage, "cache_read_input_tokens"),
        input_cache_creation: if cache_creation == 0 {
            short.unwrap_or(0).saturating_add(long.unwrap_or(0))
        } else {
            cache_creation
        },
    };
    (tokens, short, long)
}

fn ttl(usage: &Value, input: &str, write: &str) -> i64 {
    count(usage, if usage[input].is_null() { write } else { input })
}

fn parent(event: &Value) -> Option<&str> {
    uuid(event, "parentUuid")
}

fn uuid<'event>(event: &'event Value, key: &str) -> Option<&'event str> {
    text(event, key).map(str::trim).filter(|id| !id.is_empty())
}

fn chain_start<'a>(
    chain: &'a HashMap<String, ChainNode>,
    mut cursor: Option<&'a str>,
) -> Option<i64> {
    for _ in 0..MAX_CHAIN_HOPS {
        let node = chain.get(cursor?)?;
        if !node.attachment {
            return node.time;
        }
        cursor = node.parent.as_deref();
    }
    None
}

fn number(value: &Value) -> Option<f64> {
    value
        .as_f64()
        .or_else(|| value.as_str()?.trim().parse().ok())
}

#[expect(
    clippy::cast_possible_truncation,
    reason = "thinking duration rounds to whole milliseconds"
)]
fn thinking_start(event: &Value, message: &Value, end: i64) -> Option<i64> {
    let duration = number(&event["thinkingDurationMs"])?;
    if !duration.is_finite() || duration <= 0.0 || message["content"][0]["type"] != "thinking" {
        return None;
    }
    end.checked_sub(duration.round() as i64)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn timing_includes_attachment_chain_and_usage_less_blocks() -> Result<()> {
        let jsonl = r#"
{"type":"user","uuid":"user","timestamp":"2026-09-01T12:00:00Z"}
{"type":"attachment","uuid":"file","parentUuid":"user","timestamp":"2026-09-01T12:00:00.050Z"}
{"type":"api-request","id":"send","timestamp":"2026-09-01T12:00:00.100Z"}
{"type":"assistant","parentUuid":"file","requestRef":"send","requestId":"req","apiBlockIndex":0,"timestamp":"2026-09-01T12:00:00.600Z","thinkingDurationMs":300,"message":{"id":"msg","content":[{"type":"thinking"}],"usage":{"input_tokens":0}}}
{"type":"assistant","requestId":"req","apiBlockIndex":1,"timestamp":"2026-09-01T12:00:00.650Z","message":{"id":"msg","stop_reason":"end_turn","usage":{"input_tokens":3,"output_tokens":2,"cache_creation":{"ephemeral_5m_input_tokens":5,"ephemeral_1h_write_tokens":7}}}}
{"type":"assistant","requestId":"req","apiBlockIndex":2,"timestamp":"2026-09-01T12:00:00.900Z","message":{"id":"msg"}}
{"type":"assistant","parentUuid":"user","requestId":"other","apiBlockIndex":3,"timestamp":"2026-09-01T12:00:01Z","message":{"id":"partial","stop_reason":"end_turn","usage":{"input_tokens":1}}}
"#;
        let parsed = parse_transcript(jsonl.as_bytes(), Some("project"), Some("session"))?;
        let [(signature, record), (_, partial)] = parsed.records.as_slice() else {
            panic!("expected two billable messages");
        };
        assert_eq!(*signature, Some(Signature::Native("msg|req".to_owned())));
        assert_eq!(record.native_id.as_deref(), Some("msg|req"));
        assert_eq!(record.tokens.input_other, 3);
        assert_eq!(record.tokens.input_cache_creation, 12);
        assert_eq!(
            (record.cache_creation_short, record.cache_creation_long),
            (Some(5), Some(7))
        );
        assert_eq!(record.metadata.latency_ms, Some(800));
        assert_eq!(record.metadata.first_token_ms, Some(200));
        assert!(record.metadata.ttft_approx);
        assert_eq!(partial.metadata.latency_ms, None);
        Ok(())
    }
}
