use std::borrow::Cow;
use std::collections::HashMap;
use std::io::BufRead;
use std::path::Path;

use anyhow::Result;
use chrono::DateTime;
use dm_core::{Record, RecordMetadata, SessionRelation, Tokens, Tool, Workspace};
use serde_json::Value;

use super::{
    ParsedFile, ParserState, SessionObservation, Signature, count, local_day, metadata_title, text,
    workspace,
};

const MAX_TURNS: usize = 256;
const MAX_TIMING_TURNS: usize = 128;

#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
struct Turn {
    model: Option<String>,
    project: Option<String>,
    #[serde(default)]
    effort: Option<String>,
}

#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
pub(super) struct State {
    turns: HashMap<String, Turn>,
    latest: Turn,
    timing: TimingState,
    conflicting_session: bool,
}

pub(super) fn resume(
    reader: &mut dyn BufRead,
    path: &Path,
    parsed: &mut ParsedFile,
    state: &mut ParserState,
) -> Result<()> {
    if matches!(state, ParserState::Stateless) {
        *state = ParserState::Codex(State::default());
    }
    let ParserState::Codex(State {
        turns,
        latest,
        timing,
        conflicting_session,
    }) = state
    else {
        unreachable!("incompatible Codex parser state");
    };
    let filename = path.file_name().unwrap_or_default().to_string_lossy();
    let session = [".jsonl.zst", ".jsonl.zstd", ".jsonl"]
        .iter()
        .find_map(|suffix| filename.strip_suffix(suffix))
        .unwrap_or(&filename);
    let mut buffer = Vec::new();
    while super::transcript::read_log_line(reader, &mut buffer)? {
        let line = String::from_utf8_lossy(&buffer);
        if line.contains("\"session_meta\"")
            && let Ok(header) = serde_json::from_str::<HeaderEvent>(&line)
            && header.kind == "session_meta"
        {
            observe_header(header, path, parsed, conflicting_session, latest);
            continue;
        }
        if line.contains("\"thread_settings_applied\"")
            && let Ok(event) = serde_json::from_str::<Value>(&line)
            && (text(&event, "type") == Some("thread_settings_applied")
                || (text(&event, "type") == Some("event_msg")
                    && text(&event["payload"], "type") == Some("thread_settings_applied")))
        {
            let payload = &event["payload"];
            if let Some(model) =
                payload_model(payload).or_else(|| payload_model(&payload["settings"]))
            {
                latest.model = Some(model.to_owned());
            }
            continue;
        }
        if (line.contains("\"token_usage_record\"") || line.contains("\"turn_context\""))
            && serde_json::from_str::<RolloutKind<'_>>(&line).map_or(true, |event| {
                matches!(event.kind.as_ref(), "token_usage_record" | "turn_context")
            })
        {
            let Ok(event) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            process_rollout_event(&event, turns, latest, timing, parsed, session);
            continue;
        }
        if TIMING_MARKERS.iter().any(|marker| line.contains(marker))
            && let Ok(event) = serde_json::from_str::<TimingEvent<'_>>(&line)
        {
            timing.observe(&event);
        }
    }
    prune_turns(turns, timing.active_turn.as_deref());
    timing.prune();
    Ok(())
}

fn process_rollout_event(
    event: &Value,
    turns: &mut HashMap<String, Turn>,
    latest: &mut Turn,
    timing: &mut TimingState,
    parsed: &mut ParsedFile,
    fallback_session: &str,
) {
    let payload = &event["payload"];
    let turn_id = text(payload, "turn_id");
    let at = text(event, "timestamp").and_then(timestamp_ms);
    match text(event, "type") {
        Some("turn_context") => {
            if let Some(model) = payload_model(payload) {
                latest.model = Some(model.to_owned());
            }
            if let Some(effort) = text(payload, "effort")
                .or_else(|| text(payload, "reasoning_effort"))
                .or_else(|| {
                    payload
                        .get("collaboration_mode")
                        .and_then(|mode| mode.get("settings"))
                        .and_then(|settings| text(settings, "reasoning_effort"))
                })
                .and_then(dm_core::normalize_reasoning_effort)
            {
                latest.effort = Some(effort);
            }
            if let Some(cwd) = text(payload, "cwd") {
                latest.project = Some(cwd.to_owned());
                if let Some(session) = &mut parsed.session
                    && session.workspace.key == "__unknown__"
                {
                    session.workspace = Workspace::from_path(Some(cwd));
                }
            }
            if let Some(id) = turn_id {
                turns.insert(id.to_owned(), latest.clone());
                timing.activate(turn_id);
            }
            timing.timer(turn_id).boundary(at, false);
        }
        Some("token_usage_record") => {
            let estimate = timing.timer(turn_id).finish(at);
            let session = nonempty(text(payload, "thread_id"))
                .or_else(|| parsed.session.as_ref().map(|meta| meta.id.as_str()))
                .or_else(|| nonempty(text(payload, "session_id")))
                .unwrap_or(fallback_session);
            if let Some((signature, mut record)) =
                usage(payload, turns, latest, session, at.unwrap_or_default())
            {
                if let Some((latency, first_token)) = estimate {
                    record.metadata.latency_ms = Some(latency);
                    record.metadata.latency_approx = true;
                    record.metadata.first_token_ms = first_token;
                    record.metadata.ttft_approx = first_token.is_some();
                }
                if record.workspace_key == "__unknown__"
                    && let Some(meta) = &parsed.session
                    && record.session.as_deref() == Some(meta.id.as_str())
                {
                    record.workspace_key.clone_from(&meta.workspace.key);
                    record.workspace_name.clone_from(&meta.workspace.name);
                }
                parsed.records.push((signature, record));
            }
        }
        _ => {}
    }
    if let Some(session) = &mut parsed.session {
        session.updated_at = session.updated_at.max(at);
    }
}

fn prune_turns(turns: &mut HashMap<String, Turn>, keep: Option<&str>) {
    if turns.len() <= MAX_TURNS {
        return;
    }
    let excess = turns.len() - MAX_TURNS;
    let victims: Vec<String> = turns
        .keys()
        .filter(|id| Some(id.as_str()) != keep)
        .take(excess)
        .cloned()
        .collect();
    for id in victims {
        turns.remove(&id);
    }
}

#[derive(serde::Deserialize)]
struct HeaderEvent {
    #[serde(rename = "type")]
    kind: String,
    timestamp: Option<String>,
    payload: Header,
}

#[derive(serde::Deserialize)]
struct Header {
    id: Option<String>,
    thread_id: Option<String>,
    model: Option<String>,
    parent_thread_id: Option<String>,
    forked_from_id: Option<String>,
    #[serde(default)]
    source: Value,
    #[serde(default)]
    thread_source: Value,
    cwd: Option<String>,
    title: Option<String>,
    timestamp: Option<String>,
}

fn nonempty(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|v| !v.is_empty())
}

fn payload_model(payload: &Value) -> Option<&str> {
    nonempty(text(payload, "model")).or_else(|| nonempty(text(&payload["info"], "model")))
}

fn relation(header: &Header, id: &str) -> SessionRelation {
    let source = &header.source;
    let subagent = &source["subagent"];
    let thread_source = nonempty(header.thread_source.as_str())
        .or_else(|| text(&header.thread_source, "type"))
        .or_else(|| text(source, "thread_source"));
    let fork = nonempty(header.forked_from_id.as_deref());
    let parent = nonempty(header.parent_thread_id.as_deref())
        .or_else(|| nonempty(text(&subagent["thread_spawn"], "parent_thread_id")))
        .or_else(|| nonempty(text(subagent, "parent_thread_id")));
    // Only explicit lineage is authoritative. history_base identifies replayed context.
    let markers = [
        thread_source,
        source.as_str(),
        subagent.as_str(),
        text(subagent, "other"),
        text(subagent, "type"),
        text(source, "type"),
    ];
    let matches_source = |name: &str| {
        markers.contains(&Some(name))
            || source.get(name).is_some()
            || subagent.get(name).is_some()
            || header.thread_source.get(name).is_some()
    };
    let origin = if matches_source("guardian_review") || matches_source("guardian") {
        "guardian"
    } else if fork.is_some() || matches_source("fork") {
        "fork"
    } else if matches_source("routine") {
        "routine"
    } else if parent.is_some() || matches_source("subagent") || matches_source("thread_spawn") {
        "subagent"
    } else {
        "user"
    };
    SessionRelation {
        parent_session_id: fork.or(parent).filter(|p| *p != id).map(str::to_owned),
        session_origin: Some(origin.to_owned()),
        thread_source: thread_source.map(str::to_owned),
    }
}

fn observe_header(
    header: HeaderEvent,
    path: &Path,
    parsed: &mut ParsedFile,
    conflicting: &mut bool,
    latest: &mut Turn,
) {
    let payload = header.payload;
    let Some(id) =
        nonempty(payload.thread_id.as_deref()).or_else(|| nonempty(payload.id.as_deref()))
    else {
        return;
    };
    if *conflicting {
        return;
    }
    if let Some(session) = &parsed.session {
        if session.id != id {
            *conflicting = true;
            parsed.session = None;
        }
        return;
    }
    let at = header.timestamp.as_deref().and_then(timestamp_ms);
    let created_at = payload.timestamp.as_deref().and_then(timestamp_ms).or(at);
    // Seed the fallback only until the first explicit context or settings change.
    if latest.model.is_none() {
        latest.model = nonempty(payload.model.as_deref()).map(str::to_owned);
    }
    parsed.session = Some(SessionObservation {
        id: id.to_owned(),
        relation: relation(&payload, id),
        workspace_scope: None,
        workspace: Workspace::from_path(payload.cwd.as_deref()),
        title: metadata_title(payload.title.as_deref()),
        created_at,
        updated_at: at.or(created_at),
        archived: path.starts_with("archived_sessions"),
        first_linkable: parsed.next_record_seq(),
        from_state: false,
    });
}

fn timestamp_ms(time: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(time)
        .ok()
        .map(|date| date.timestamp_millis())
        .filter(|time| *time >= 0)
}

const TIMING_MARKERS: &[&str] = &[
    "\"response_item\"",
    "\"user_message\"",
    "\"item_completed\"",
    "\"task_started\"",
    "\"turn_started\"",
    "\"task_complete\"",
    "\"turn_complete\"",
    "\"turn_aborted\"",
];

#[derive(serde::Deserialize)]
struct RolloutKind<'a> {
    #[serde(rename = "type", borrow)]
    kind: Cow<'a, str>,
}

#[derive(serde::Deserialize)]
struct MetadataText<'a>(#[serde(borrow)] Cow<'a, str>);

// Serde skips unknown fields without allocating strings, arrays or objects for
// message content, reasoning and tool I/O. The projection is order-independent.
#[derive(serde::Deserialize)]
struct TimingEvent<'a> {
    #[serde(rename = "type", borrow)]
    kind: Cow<'a, str>,
    #[serde(borrow)]
    timestamp: Option<MetadataText<'a>>,
    #[serde(borrow)]
    payload: TimingPayload<'a>,
}

#[derive(serde::Deserialize)]
struct TimingPayload<'a> {
    #[serde(rename = "type", borrow)]
    kind: Cow<'a, str>,
    #[serde(borrow)]
    turn_id: Option<MetadataText<'a>>,
    #[serde(default, borrow)]
    role: Cow<'a, str>,
    #[serde(borrow)]
    item: Option<RolloutKind<'a>>,
    started_at_ms: Option<i64>,
}

#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
struct TimingState {
    active_turn: Option<String>,
    anonymous: RequestTimer,
    turns: HashMap<String, RequestTimer>,
}

impl TimingState {
    fn observe(&mut self, event: &TimingEvent<'_>) {
        let payload = &event.payload;
        let turn_id = payload
            .turn_id
            .as_ref()
            .map(|id| id.0.as_ref())
            .filter(|id| !id.is_empty());
        let at = || {
            event
                .timestamp
                .as_ref()
                .and_then(|time| timestamp_ms(&time.0))
        };
        match (event.kind.as_ref(), payload.kind.as_ref()) {
            ("response_item", "message") if payload.role == "user" => {
                self.timer(turn_id).boundary(at(), false);
            }
            ("response_item", kind)
                if kind == "reasoning"
                    || (kind == "message" && payload.role == "assistant")
                    || kind.ends_with("_call") =>
            {
                self.timer(turn_id).output(at(), None);
            }
            ("response_item", kind) if kind.ends_with("_output") => {
                self.timer(turn_id).boundary(at(), true);
            }
            ("event_msg", "user_message") => {
                self.timer(turn_id).boundary(at(), false);
            }
            ("event_msg", "item_completed")
                if payload.item.as_ref().is_some_and(|item| {
                    matches!(item.kind.as_ref(), "Reasoning" | "AgentMessage")
                }) =>
            {
                self.timer(turn_id).output(at(), payload.started_at_ms);
            }
            ("event_msg", "task_started" | "turn_started") => {
                self.reset(None);
                self.activate(turn_id);
                self.reset(turn_id);
            }
            ("event_msg", "task_complete" | "turn_complete" | "turn_aborted") => {
                self.reset(turn_id);
            }
            _ => {}
        }
    }

    fn activate(&mut self, turn_id: Option<&str>) {
        if self.active_turn.as_deref() == turn_id {
            return;
        }
        if let Some(previous) = self.active_turn.take() {
            if self
                .turns
                .get(&previous)
                .is_some_and(|timer| timer.boundary_ms.is_none() && timer.output.is_none())
            {
                self.turns.remove(&previous);
            }
        } else {
            self.anonymous = RequestTimer::default();
        }
        self.active_turn = turn_id.map(str::to_owned);
    }

    fn timer(&mut self, turn_id: Option<&str>) -> &mut RequestTimer {
        let Some(turn_id) = turn_id.or(self.active_turn.as_deref()) else {
            return &mut self.anonymous;
        };
        if !self.turns.contains_key(turn_id) {
            self.turns
                .insert(turn_id.to_owned(), RequestTimer::default());
        }
        self.turns.get_mut(turn_id).expect("timer for this turn")
    }

    fn reset(&mut self, turn_id: Option<&str>) {
        if let Some(turn_id) = turn_id.or(self.active_turn.as_deref()) {
            self.turns.remove(turn_id);
        } else {
            self.anonymous = RequestTimer::default();
        }
    }

    fn prune(&mut self) {
        if self.turns.len() <= MAX_TIMING_TURNS {
            return;
        }
        let keep = self.active_turn.as_deref();
        let excess = self.turns.len() - MAX_TIMING_TURNS;
        let victims: Vec<String> = self
            .turns
            .keys()
            .filter(|id| Some(id.as_str()) != keep)
            .take(excess)
            .cloned()
            .collect();
        for id in victims {
            self.turns.remove(&id);
        }
    }
}

const LATENCY_MS: std::ops::RangeInclusive<i64> = 100..=3_600_000;
const SAME_FLUSH_SLACK_MS: i64 = 100;

#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
struct RequestTimer {
    boundary_ms: Option<i64>,
    output: Option<ModelOutput>,
    previous_end_ms: Option<i64>,
}

#[derive(Clone, PartialEq, serde::Serialize, serde::Deserialize)]
struct ModelOutput {
    request_start_ms: Option<i64>,
    first_completion_ms: Option<i64>,
    latest_completion_ms: Option<i64>,
    earliest_item_start_ms: Option<i64>,
    tool_intervened: bool,
}

impl RequestTimer {
    fn boundary(&mut self, at: Option<i64>, tool_result: bool) {
        if let Some(output) = &mut self.output {
            output.tool_intervened |= tool_result;
        }
        self.boundary_ms = at.filter(|at| {
            self.boundary_ms
                .max(self.previous_end_ms)
                .is_none_or(|previous| previous <= *at)
        });
    }

    fn output(&mut self, at: Option<i64>, item_start: Option<i64>) {
        // Ignore late writes from the preceding response, but allow fast output
        // when a new boundary has appeared since that response closed.
        if self.output.is_none()
            && at.zip(self.previous_end_ms).is_some_and(|(at, end)| {
                at <= end
                    || (self.boundary_ms.is_none_or(|start| start <= end)
                        && at - end <= SAME_FLUSH_SLACK_MS)
            })
        {
            return;
        }
        let output = self.output.get_or_insert_with(|| ModelOutput {
            request_start_ms: self
                .boundary_ms
                .take()
                .filter(|start| at.is_some_and(|at| *start <= at)),
            first_completion_ms: at,
            latest_completion_ms: at,
            earliest_item_start_ms: None,
            tool_intervened: false,
        });
        output.latest_completion_ms = output
            .latest_completion_ms
            .zip(at)
            .and_then(|(previous, at)| (previous <= at).then_some(at));
        if let Some(started) = item_start.filter(|started| *started > 0) {
            output.earliest_item_start_ms = Some(
                output
                    .earliest_item_start_ms
                    .map_or(started, |earliest| earliest.min(started)),
            );
        }
    }

    fn finish(&mut self, end: Option<i64>) -> Option<(i64, Option<i64>)> {
        self.previous_end_ms = self.previous_end_ms.max(end);
        let output = self.output.take();
        let latest = output
            .as_ref()
            .and_then(|output| output.latest_completion_ms);
        // A boundary after the last output can seed the next request, even when
        // a tool result landed before this usage record. Never include that wait.
        self.boundary_ms = self.boundary_ms.filter(|boundary| {
            latest
                .zip(end)
                .is_some_and(|(latest, end)| (latest..=end).contains(boundary))
        });
        let output = output?;
        let end = end?;
        if output.tool_intervened || latest? > end {
            return None;
        }
        let start = output.request_start_ms?;
        let latency = end
            .checked_sub(start)
            .filter(|ms| LATENCY_MS.contains(ms))?;
        let first_token = output
            .earliest_item_start_ms
            .filter(|at| output.first_completion_ms.is_some_and(|first| *at <= first))
            .and_then(|at| at.checked_sub(start))
            .filter(|ms| (1..=latency).contains(ms));
        Some((latency, first_token))
    }
}

fn usage(
    payload: &Value,
    turns: &HashMap<String, Turn>,
    latest: &Turn,
    session: &str,
    time: i64,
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
    let model = payload_model(payload)
        .or_else(|| turn.and_then(|turn| turn.model.as_deref()))
        .or(latest.model.as_deref())
        .unwrap_or("unknown");
    let project = turn
        .and_then(|turn| turn.project.as_ref())
        .or(latest.project.as_ref());
    let effort = turn
        .and_then(|turn| turn.effort.as_ref())
        .or(latest.effort.as_ref())
        .cloned();
    let (workspace_key, workspace_name) = workspace(project.map(String::as_str));
    let native_id = text(payload, "response_id").map(str::to_owned);
    let signature = native_id.clone().map(Signature::Codex);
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
            metadata: RecordMetadata {
                reasoning_effort: effort,
                ..RecordMetadata::default()
            },
            rate_key: None,
        },
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn assert_timing(record: &Record, latency: Option<i64>, first_token: Option<i64>) {
        assert_eq!(record.metadata.latency_ms, latency);
        assert_eq!(record.metadata.latency_approx, latency.is_some());
        assert_eq!(record.metadata.first_token_ms, first_token);
        assert_eq!(record.metadata.ttft_approx, first_token.is_some());
        assert_eq!(record.metadata.duration_ms, None);
    }

    #[test]
    fn resumed_usage_retains_turn_and_latest_context() -> Result<()> {
        let initial = r#"{"timestamp":"1970-01-01T00:00:00.100Z","type":"turn_context","payload":{"turn_id":"first","model":"first-model","cwd":"/first"}}
{"timestamp":"1970-01-01T00:00:00.200Z","type":"turn_context","payload":{"turn_id":"second","model":"second-model","cwd":"/second"}}
"#;
        let appended = r#"{"timestamp":"1970-01-01T00:00:00.500Z","type":"token_usage_record","payload":{"turn_id":"first","usage":{"input_tokens":1}}}
{"timestamp":"1970-01-01T00:00:00.600Z","type":"token_usage_record","payload":{"thread_id":"explicit-session","usage":{"input_tokens":2}}}
"#;
        let path = Path::new("rollout.jsonl.zst");
        let mut parsed = ParsedFile::default();
        let mut state = ParserState::default();
        resume(&mut initial.as_bytes(), path, &mut parsed, &mut state)?;
        let mut state = serde_json::from_slice(&serde_json::to_vec(&state)?)?;
        resume(&mut appended.as_bytes(), path, &mut parsed, &mut state)?;

        let [(_, earlier), (_, latest)] = parsed.records.as_slice() else {
            panic!("expected one record for each usage event");
        };
        assert_eq!(earlier.model, "first-model");
        assert_eq!(earlier.workspace_key, "/first");
        assert_eq!(earlier.session.as_deref(), Some("rollout"));
        assert_eq!(latest.model, "second-model");
        assert_eq!(latest.workspace_key, "/second");
        assert_eq!(latest.session.as_deref(), Some("explicit-session"));
        assert_timing(earlier, None, None);
        assert_timing(latest, None, None);
        Ok(())
    }

    #[test]
    fn timing_resumes_without_mixing_interleaved_turns_or_saving_message_bodies() -> Result<()> {
        let initial = r#"{"timestamp":"1970-01-01T00:00:00.100Z","type":"turn_context","payload":{"turn_id":"a"}}
{"timestamp":"1970-01-01T00:00:00.250Z","type":"response_item","payload":{"type":"message","role":"user","content":[{"text":"PRIVATE_MESSAGE_BODY"}]}}
{"timestamp":"1970-01-01T00:00:00.700Z","type":"response_item","payload":{"type":"reasoning"}}
{"timestamp":"1970-01-01T00:00:00.800Z","type":"turn_context","payload":{"turn_id":"a"}}
{"timestamp":"1970-01-01T00:00:00.850Z","type":"event_msg","payload":{"type":"item_completed","turn_id":"a","item":{"type":"Reasoning"},"started_at_ms":450}}
{"timestamp":"1970-01-01T00:00:01.100Z","type":"turn_context","payload":{"turn_id":"b"}}
{"timestamp":"1970-01-01T00:00:01.300Z","type":"response_item","payload":{"type":"message","role":"assistant"}}
"#;
        let appended = r#"{"timestamp":"1970-01-01T00:00:01.400Z","type":"event_msg","payload":{"type":"item_completed","turn_id":"a","item":{"type":"AgentMessage"},"started_at_ms":1000}}
{"timestamp":"1970-01-01T00:00:01.700Z","type":"token_usage_record","payload":{"turn_id":"a","usage":{"input_tokens":1}}}
{"timestamp":"1970-01-01T00:00:02.100Z","type":"token_usage_record","payload":{"turn_id":"b","usage":{"input_tokens":2}}}
"#;
        let path = Path::new("rollout.jsonl");
        let mut parsed = ParsedFile::default();
        let mut state = ParserState::default();
        resume(&mut initial.as_bytes(), path, &mut parsed, &mut state)?;
        let checkpoint = serde_json::to_string(&state)?;
        assert!(!checkpoint.contains("PRIVATE_MESSAGE_BODY"));
        let mut state = serde_json::from_str(&checkpoint)?;
        resume(&mut appended.as_bytes(), path, &mut parsed, &mut state)?;

        let [(_, first), (_, second)] = parsed.records.as_slice() else {
            panic!("expected two billed responses");
        };
        assert_timing(first, Some(1_450), Some(200));
        assert_timing(second, Some(1_000), None);
        Ok(())
    }

    #[test]
    fn timing_uses_tool_results_for_the_next_request_without_charging_the_wait() -> Result<()> {
        let events = r#"{"timestamp":"1970-01-01T00:00:00.100Z","type":"turn_context","payload":{"turn_id":"a"}}
{"timestamp":"1970-01-01T00:00:00.300Z","type":"response_item","payload":{"type":"function_call"}}
{"timestamp":"1970-01-01T00:00:00.550Z","type":"token_usage_record","payload":{"turn_id":"a","usage":{"output_tokens":1}}}
{"timestamp":"1970-01-01T00:00:00.551Z","type":"response_item","payload":{"type":"function_call"}}
{"payload": {"output": ["turn_context"], "type": "function_call_output"}, "type": "response_item", "timestamp": "1970-01-01T00:01:00.100Z"}
{"timestamp":"1970-01-01T00:01:00.400Z","type":"response_item","payload":{"type":"reasoning"}}
{"timestamp":"1970-01-01T00:01:00.750Z","type":"event_msg","payload":{"type":"item_completed","turn_id":"a","item":{"type":"Reasoning"},"started_at_ms":60200}}
{"timestamp":"1970-01-01T00:01:00.900Z","type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":{"input_tokens":999}}}}
{"timestamp":"1970-01-01T00:01:01.000Z","type":"token_usage_record","payload":{"turn_id":"a","usage":{"input_tokens":2}}}
{"timestamp":"1970-01-01T00:01:02.000Z","type":"event_msg","payload":{"type":"user_message"}}
{"timestamp":"1970-01-01T00:01:02.250Z","type":"response_item","payload":{"type":"custom_tool_call"}}
{"timestamp":"1970-01-01T00:01:30.000Z","type":"response_item","payload":{"type":"custom_tool_call_output"}}
{"timestamp":"1970-01-01T00:01:30.001Z","type":"token_usage_record","payload":{"turn_id":"a","usage":{"output_tokens":3}}}
{"timestamp":"1970-01-01T00:01:30.400Z","type":"event_msg","payload":{"type":"item_completed","turn_id":"a","item":{"type":"AgentMessage"},"started_at_ms":90100}}
{"timestamp":"1970-01-01T00:01:30.600Z","type":"token_usage_record","payload":{"turn_id":"a","usage":{"input_tokens":4}}}
"#;
        let mut parsed = ParsedFile::default();
        resume(
            &mut events.as_bytes(),
            Path::new("rollout.jsonl"),
            &mut parsed,
            &mut ParserState::default(),
        )?;
        let [(_, call), (_, next), (_, delayed), (_, after_delayed)] = parsed.records.as_slice()
        else {
            panic!("expected only the four per-response usage records");
        };
        assert_timing(call, Some(450), None);
        assert_timing(next, Some(900), Some(100));
        assert_timing(delayed, None, None);
        assert_timing(after_delayed, Some(600), Some(100));
        Ok(())
    }

    #[test]
    fn timing_rejects_aborted_unbounded_or_out_of_order_requests() -> Result<()> {
        let events = r#"{"timestamp":"1970-01-01T00:00:00.100Z","type":"turn_context","payload":{"turn_id":"a"}}
{"timestamp":"1970-01-01T00:00:00.300Z","type":"event_msg","payload":{"type":"item_completed","turn_id":"a","item":{"type":"Reasoning"},"started_at_ms":200}}
{"timestamp":"1970-01-01T00:00:00.400Z","type":"event_msg","payload":{"type":"turn_aborted","turn_id":"a"}}
{"timestamp":"1970-01-01T00:00:00.500Z","type":"token_usage_record","payload":{"turn_id":"a","usage":{"input_tokens":1}}}
{"timestamp":"1970-01-01T00:00:01.000Z","type":"turn_context","payload":{"turn_id":"a"}}
{"timestamp":"1970-01-01T00:00:01.300Z","type":"response_item","payload":{"type":"reasoning"}}
{"timestamp":"1970-01-01T00:00:01.400Z","type":"event_msg","payload":{"type":"task_started","turn_id":"b"}}
{"timestamp":"1970-01-01T00:00:01.600Z","type":"token_usage_record","payload":{"turn_id":"a","usage":{"input_tokens":2}}}
{"timestamp":"1970-01-01T00:00:02.000Z","type":"turn_context","payload":{"turn_id":"b"}}
{"timestamp":"1970-01-01T00:00:01.900Z","type":"response_item","payload":{"type":"reasoning"}}
{"timestamp":"1970-01-01T00:00:02.400Z","type":"token_usage_record","payload":{"turn_id":"b","usage":{"input_tokens":3}}}
{"timestamp":"1970-01-01T00:00:03.000Z","type":"turn_context","payload":{"turn_id":"b"}}
{"timestamp":"1970-01-01T00:00:03.500Z","type":"event_msg","payload":{"type":"item_completed","turn_id":"b","item":{"type":"AgentMessage"},"started_at_ms":3900}}
{"timestamp":"1970-01-01T00:00:04.000Z","type":"token_usage_record","payload":{"turn_id":"b","usage":{"input_tokens":4}}}
{"timestamp":"1970-01-01T00:00:04.200Z","type":"turn_context","payload":{"turn_id":"b"}}
{"type":"response_item","payload":{"type":"reasoning"}}
{"timestamp":"1970-01-01T00:00:05.000Z","type":"token_usage_record","payload":{"turn_id":"b","usage":{"input_tokens":5}}}
"#;
        let mut parsed = ParsedFile::default();
        resume(
            &mut events.as_bytes(),
            Path::new("rollout.jsonl"),
            &mut parsed,
            &mut ParserState::default(),
        )?;
        let [
            (_, aborted),
            (_, reset),
            (_, out_of_order),
            (_, no_ttft),
            (_, missing_timestamp),
        ] = parsed.records.as_slice()
        else {
            panic!("expected billing even for untimed responses");
        };
        for untimed in [aborted, reset, out_of_order, missing_timestamp] {
            assert_timing(untimed, None, None);
        }
        assert_timing(no_ttft, Some(1_000), None);
        Ok(())
    }

    #[test]
    fn guardian_subagent_attributes_to_thread_id_and_uses_payload_model() -> Result<()> {
        let events = r#"{"timestamp":"2026-12-15T07:15:34.643Z","type":"session_meta","payload":{"id":"01a2788e-7e8d-74b2-8f33-85e8b7cc6077","session_id":"01a2788c-7ee6-70c1-9a0a-a231e35f572e","parent_thread_id":"01a2788c-7ee6-70c1-9a0a-a231e35f572e","cwd":"D:\\DoraMonitor-rewrite","source":{"subagent":{"other":"guardian"}},"thread_source":"guardian_review"}}
{"timestamp":"2026-12-15T07:15:37.604Z","type":"turn_context","payload":{"turn_id":"turn-1","cwd":"D:\\DoraMonitor-rewrite"}}
{"timestamp":"2026-12-15T07:15:45.031Z","type":"token_usage_record","payload":{"thread_id":"01a2788e-7e8d-74b2-8f33-85e8b7cc6077","turn_id":"turn-1","session_id":"01a2788c-7ee6-70c1-9a0a-a231e35f572e","response_id":"resp_guardian_1","model":"codex-auto-review","usage":{"input_tokens":21270,"cached_input_tokens":6016,"output_tokens":165}}}
"#;
        let mut parsed = ParsedFile::default();
        resume(
            &mut events.as_bytes(),
            Path::new("rollout-2026-12-15T15-15-34-01a2788e-7e8d-74b2-8f33-85e8b7cc6077.jsonl"),
            &mut parsed,
            &mut ParserState::default(),
        )?;
        let session = parsed.session.as_ref().expect("guardian session metadata");
        assert_eq!(session.id, "01a2788e-7e8d-74b2-8f33-85e8b7cc6077");
        assert_eq!(
            session.relation.parent_session_id.as_deref(),
            Some("01a2788c-7ee6-70c1-9a0a-a231e35f572e")
        );
        assert_eq!(session.relation.session_origin.as_deref(), Some("guardian"));
        assert_eq!(
            session.relation.thread_source.as_deref(),
            Some("guardian_review")
        );
        let [(sig, record)] = parsed.records.as_slice() else {
            panic!("expected single guardian usage record");
        };
        assert_eq!(*sig, Some(Signature::Codex("resp_guardian_1".into())));
        assert_eq!(
            record.session.as_deref(),
            Some("01a2788e-7e8d-74b2-8f33-85e8b7cc6077")
        );
        assert_eq!(record.model, "codex-auto-review");
        assert_eq!(record.tokens.total(), 21_435);
        Ok(())
    }
}
