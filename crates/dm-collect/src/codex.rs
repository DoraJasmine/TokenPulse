use std::collections::HashMap;
use std::io::BufRead;

use anyhow::Result;
use chrono::DateTime;
use dm_core::{Record, RecordMetadata, Tokens, Tool};
use serde_json::Value;

use super::{ParsedFile, Signature, count, for_each_event, local_day, text, workspace};

#[derive(Clone, Default)]
struct Turn {
    model: Option<String>,
    project: Option<String>,
}

pub(super) fn parse(reader: impl BufRead, filename: &str) -> Result<ParsedFile> {
    let mut output = ParsedFile::default();
    let mut turns = HashMap::<String, Turn>::new();
    let mut latest = Turn::default();
    let session = [".jsonl.zst", ".jsonl.zstd", ".jsonl"]
        .iter()
        .find_map(|suffix| filename.strip_suffix(suffix))
        .unwrap_or(filename);
    for_each_event(
        reader,
        &["\"token_usage_record\"", "\"turn_context\""],
        |event| {
            let payload = &event["payload"];
            match text(event, "type") {
                Some("turn_context") => {
                    if let Some(model) = text(payload, "model") {
                        latest.model = Some(model.to_owned());
                    }
                    if let Some(cwd) = text(payload, "cwd") {
                        latest.project = Some(cwd.to_owned());
                    }
                    if let Some(id) = text(payload, "turn_id") {
                        turns.insert(id.to_owned(), latest.clone());
                    }
                }
                Some("token_usage_record") => {
                    if let Some(record) = usage(event, payload, &turns, &latest, session) {
                        output.records.push(record);
                    }
                }
                _ => {}
            }
        },
    )?;
    Ok(output)
}

fn usage(
    event: &Value,
    payload: &Value,
    turns: &HashMap<String, Turn>,
    latest: &Turn,
    session: &str,
) -> Option<(Option<Signature>, Record)> {
    let usage = &payload["usage"];
    let cached = count(usage, "cached_input_tokens");
    let tokens = Tokens {
        input_other: (count(usage, "input_tokens") - cached).max(0),
        output: count(usage, "output_tokens"),
        input_cache_read: cached,
        input_cache_creation: count(usage, "cache_write_input_tokens"),
    };
    if tokens.total() == 0 {
        return None;
    }
    let turn = text(payload, "turn_id").and_then(|id| turns.get(id));
    let model = turn
        .and_then(|turn| turn.model.as_ref())
        .or(latest.model.as_ref())
        .map_or("unknown", String::as_str);
    let project = turn
        .and_then(|turn| turn.project.as_ref())
        .or(latest.project.as_ref());
    let (workspace_key, workspace_name) = workspace(project.map(String::as_str));
    let native_id = text(payload, "response_id").map(str::to_owned);
    let signature = native_id.clone().map(Signature::Codex);
    let time = text(event, "timestamp")
        .and_then(|time| DateTime::parse_from_rfc3339(time).ok())
        .map_or(0, |date| date.timestamp_millis().max(0));
    let session = text(payload, "session_id")
        .or_else(|| text(payload, "thread_id"))
        .unwrap_or(session);
    Some((
        signature,
        Record {
            tool: Tool::Codex,
            time,
            day: local_day(time),
            model: model.into(),
            model_resolved: model.into(),
            model_display: model.into(),
            workspace_key,
            workspace_name,
            session: Some(session.into()),
            native_id,
            tokens,
            cache_creation_short: None,
            cache_creation_long: None,
            requests: 1,
            metadata: RecordMetadata::default(),
            rate_key: None,
        },
    ))
}
