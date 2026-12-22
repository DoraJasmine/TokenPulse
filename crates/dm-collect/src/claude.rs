use std::collections::{HashMap, HashSet, VecDeque};
use std::io::BufRead;
use std::path::Path;

use anyhow::Result;
use dm_core::{TimingPatch, Tokens, Tool, Workspace};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::{
    ParsedFile, ParserState, SessionObservation, Signature, count, for_each_event, metadata_title,
    text, timestamp, usage_key, usage_record,
};

const MAX_WINDOWS: usize = 256;
const MAX_CHAIN_NODES: usize = 2048;
const MAX_API_REQUESTS: usize = 512;

const MAX_CHAIN_HOPS: usize = 32;
const LATENCY_MS: std::ops::RangeInclusive<i64> = 100..=3_600_000;
const EVENT_MARKERS: &[&str] = &[
    "\"assistant\"",
    "\"api-request\"",
    "\"uuid\"",
    "\"sessionId\"",
    "\"user\"",
    "\"system\"",
    "\"attachment\"",
    "\"custom-title\"",
    "\"custom_title\"",
    "\"queue-operation\"",
];

#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
pub(super) struct State {
    chain: HashMap<String, ChainNode>,
    api_requests: HashMap<String, i64>,
    windows: HashMap<String, Window>,
    chain_links: HashMap<String, ChainLinks>,
    request_windows: HashMap<String, Vec<String>>,
    #[serde(default)]
    window_order: VecDeque<String>,
    #[serde(default)]
    chain_order: VecDeque<String>,
    #[serde(default)]
    request_order: VecDeque<String>,
}

// Reverse links let a late parent or attachment update just the windows that depend on it.
#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
struct ChainLinks {
    attachments: HashSet<String>,
    windows: Vec<String>,
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]

struct ChainNode {
    parent: Option<String>,
    time: Option<i64>,
    attachment: bool,
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
struct Window {
    first_parent: Option<String>,
    request_ref: Option<String>,
    starts_at_first_block: bool,
    first_output: Option<i64>,
    end: Option<i64>,
    records: Vec<(usize, Vec<u8>)>,
    #[serde(default)]
    has_thinking: bool,
    #[serde(default)]
    effort: Option<String>,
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
            records: Vec::new(),
            has_thinking: has_thinking_signal(event, message),
            effort: extract_effort(event, message),
        }
    }

    fn observe(&mut self, event: &Value, message: &Value, known_time: Option<i64>) -> bool {
        self.has_thinking |= has_thinking_signal(event, message);
        if self.effort.is_none() {
            self.effort = extract_effort(event, message);
        }
        if known_time > self.end {
            self.end = known_time;
            return !self.records.is_empty();
        }
        false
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

pub(super) fn resume(
    reader: &mut dyn BufRead,
    path: &Path,
    parsed: &mut ParsedFile,
    state: &mut ParserState,
) -> Result<()> {
    if matches!(state, ParserState::Stateless) {
        *state = ParserState::Claude(State::default());
    }
    let ParserState::Claude(state) = state else {
        unreachable!("Claude parser received another parser's state");
    };
    let subagent_parent = claude_subagent_parent(path);
    let fallback_project = if subagent_parent.is_some() {
        path.parent()
            .and_then(Path::parent)
            .and_then(Path::parent)
            .and_then(Path::file_name)
            .and_then(|name| name.to_str())
    } else {
        path.parent()
            .and_then(Path::file_name)
            .and_then(|name| name.to_str())
    };
    let fallback_session = path.file_stem().and_then(|name| name.to_str());
    let ctx = ResumeCtx {
        path,
        fallback_project,
        fallback_session,
        subagent_parent,
    };
    let track_chain_changes = !state.chain_links.is_empty();
    let mut changed_chain = HashSet::new();
    let mut dirty_windows = HashSet::new();
    let mut batch_native = HashMap::<String, usize>::new();
    for_each_event(reader, EVENT_MARKERS, |event| {
        handle_event(
            state,
            &ctx,
            parsed,
            event,
            track_chain_changes,
            &mut changed_chain,
            &mut dirty_windows,
            &mut batch_native,
        );
    })?;
    state.mark_chain_windows(&changed_chain, &mut dirty_windows);
    apply_dirty_windows(state, parsed, dirty_windows);
    state.prune();
    Ok(())
}

struct ResumeCtx<'a> {
    path: &'a Path,
    fallback_project: Option<&'a str>,
    fallback_session: Option<&'a str>,
    subagent_parent: Option<&'a str>,
}

#[expect(
    clippy::too_many_arguments,
    reason = "internal per-event parser state accumulator"
)]
fn handle_event(
    state: &mut State,
    ctx: &ResumeCtx<'_>,
    parsed: &mut ParsedFile,
    event: &Value,
    track_chain_changes: bool,
    changed_chain: &mut HashSet<String>,
    dirty_windows: &mut HashSet<String>,
    batch_native: &mut HashMap<String, usize>,
) {
    let kind = text(event, "type");
    let time = timestamp(&event["timestamp"]);
    let known_time = (time != 0).then_some(time);
    observe_session(
        parsed,
        event,
        kind,
        ctx.fallback_session,
        ctx.subagent_parent,
        known_time,
    );
    if let Some(id) = uuid(event, "uuid") {
        let changed = state.update_chain(id, event, kind == Some("attachment"), known_time);
        if changed && track_chain_changes {
            changed_chain.insert(id.to_owned());
        }
    }
    if kind == Some("api-request") {
        if let (Some(id), Some(time)) = (text(event, "id"), known_time)
            && state.api_requests.get(id) != Some(&time)
        {
            if !state.api_requests.contains_key(id) {
                state.request_order.push_back(id.to_owned());
            }
            state.api_requests.insert(id.to_owned(), time);
            if let Some(windows) = state.request_windows.get(id) {
                dirty_windows.extend(windows.iter().cloned());
            }
        }
        return;
    }
    if kind != Some("assistant") {
        return;
    }
    let message = &event["message"];
    let message_id = text(message, "id");
    if let Some(id) = message_id {
        if let Some(window) = state.windows.get_mut(id) {
            if window.observe(event, message, known_time) {
                dirty_windows.insert(id.to_owned());
            }
        } else {
            state.window_order.push_back(id.to_owned());
            state
                .windows
                .insert(id.to_owned(), Window::new(event, message, known_time));
        }
    }

    let (tokens, short, long) = usage_tokens(&message["usage"]);
    if tokens.total() == 0 {
        return;
    }

    let native_id =
        message_id.map(|id| format!("{id}|{}", text(event, "requestId").unwrap_or_default()));
    let signature = native_id.clone().map(Signature::Native);
    let record_session = if ctx.subagent_parent.is_some() {
        ctx.fallback_session.or_else(|| text(event, "sessionId"))
    } else {
        text(event, "sessionId").or(ctx.fallback_session)
    };
    let mut record = usage_record(
        Tool::ClaudeCode,
        time,
        text(message, "model").unwrap_or("unknown"),
        text(event, "cwd").or(ctx.fallback_project),
        record_session,
        native_id,
        tokens,
    );
    record.cache_creation_short = short;
    record.cache_creation_long = long;
    record.metadata.reasoning_effort = resolve_effort(
        event,
        message,
        message_id.and_then(|id| state.windows.get(id)),
    );
    let has_stop = text(message, "stop_reason").is_some();
    let (local_idx, updated) =
        upsert_batch_record(parsed, batch_native, signature, record, has_stop);
    if updated && has_stop {
        track_assistant_timing(
            state,
            ctx.path,
            parsed,
            local_idx,
            message_id,
            dirty_windows,
        );
    }
}

fn track_assistant_timing(
    state: &mut State,
    path: &Path,
    parsed: &ParsedFile,
    local_idx: usize,
    message_id: Option<&str>,
    dirty_windows: &mut HashSet<String>,
) {
    let Some(id) = message_id else {
        return;
    };
    let global_seq = parsed.record_base_seq + local_idx;
    let (stored_sig, stored_rec) = &parsed.records[local_idx];
    let key = usage_key(
        path.as_os_str().as_encoded_bytes(),
        global_seq,
        stored_sig.as_ref(),
        stored_rec,
    );
    if state.track_timing(id, global_seq, key) {
        dirty_windows.insert(id.to_owned());
    }
}

fn upsert_batch_record(
    parsed: &mut ParsedFile,
    batch_native: &mut HashMap<String, usize>,
    signature: Option<Signature>,
    mut record: dm_core::Record,
    has_stop: bool,
) -> (usize, bool) {
    if let Some(native) = record.native_id.as_deref()
        && let Some(&existing_idx) = batch_native.get(native)
    {
        let prev = &parsed.records[existing_idx].1;
        let should_upgrade = has_stop
            || record.tokens.output >= prev.tokens.output
            || record.tokens.total() > prev.tokens.total();
        if should_upgrade {
            if record.metadata.reasoning_effort.is_none() {
                record
                    .metadata
                    .reasoning_effort
                    .clone_from(&prev.metadata.reasoning_effort);
            }
            parsed.records[existing_idx].1 = record;
        }
        return (existing_idx, should_upgrade);
    }
    let idx = parsed.records.len();
    if let Some(native) = record.native_id.as_deref() {
        batch_native.insert(native.to_owned(), idx);
    }
    parsed.records.push((signature, record));
    (idx, true)
}

fn apply_dirty_windows(state: &State, parsed: &mut ParsedFile, dirty_windows: HashSet<String>) {
    for id in dirty_windows {
        let Some(window) = state.windows.get(&id) else {
            continue;
        };
        let (latency, first_token) = window
            .timing(&state.chain, &state.api_requests)
            .map_or((None, None), |(latency, first_token)| {
                (Some(latency), first_token)
            });
        for (global_seq, record_key) in &window.records {
            if *global_seq >= parsed.record_base_seq {
                let local_idx = *global_seq - parsed.record_base_seq;
                if let Some((_, record)) = parsed.records.get_mut(local_idx) {
                    let metadata = &mut record.metadata;
                    metadata.latency_ms = latency;
                    metadata.latency_approx = latency.is_some();
                    metadata.first_token_ms = first_token;
                    metadata.ttft_approx = first_token.is_some();
                }
            } else {
                parsed.timing_patches.push(TimingPatch {
                    record_key: record_key.clone(),
                    latency_ms: latency,
                    latency_approx: latency.is_some(),
                    first_token_ms: first_token,
                    ttft_approx: first_token.is_some(),
                });
            }
        }
    }
}

/// Extract the parent session ID when `path` is a Claude Code subagent transcript:
/// `<project>/<parent_session_id>/subagents/<agent_stem>.jsonl`.
fn claude_subagent_parent(path: &Path) -> Option<&str> {
    let parent_dir = path.parent()?;
    if parent_dir.file_name()?.to_str()? != "subagents" {
        return None;
    }
    parent_dir
        .parent()?
        .file_name()?
        .to_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn resolve_session_title(
    event: &Value,
    kind: Option<&str>,
    subagent_parent: Option<&str>,
) -> (Option<String>, Option<String>) {
    let explicit_title = metadata_title(match kind {
        Some("custom-title" | "custom_title") => text(event, "title")
            .or_else(|| text(event, "customTitle"))
            .or_else(|| text(&event["data"], "title")),
        Some("queue-operation") if text(event, "operation") == Some("set_title") => {
            text(event, "title")
        }
        _ => None,
    });
    let fallback_title = subagent_parent.and_then(|_| {
        metadata_title(
            text(event, "agentName")
                .or_else(|| text(event, "subagentType"))
                .or_else(|| text(event, "slug")),
        )
    });
    (explicit_title, fallback_title)
}

fn observe_session(
    parsed: &mut ParsedFile,
    event: &Value,
    kind: Option<&str>,
    stem: Option<&str>,
    subagent_parent: Option<&str>,
    time: Option<i64>,
) {
    if !matches!(
        kind,
        Some(
            "user"
                | "assistant"
                | "system"
                | "attachment"
                | "queue-operation"
                | "custom-title"
                | "custom_title"
        )
    ) {
        return;
    }
    let Some(stem) = stem.filter(|stem| !stem.trim().is_empty()) else {
        return;
    };
    let mut relation = dm_core::SessionRelation::default();
    if let Some(dir_parent) = subagent_parent {
        let ev_session = text(event, "sessionId")
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let is_sidechain = event["isSidechain"].as_bool() == Some(true);
        let agent_id = text(event, "agentId")
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let corroborated = is_sidechain
            || agent_id.is_some()
            || ev_session == Some(dir_parent)
            || ev_session == Some(stem);
        if !corroborated && parsed.session.is_none() {
            return;
        }
        let parent_id = ev_session.filter(|id| *id != stem).unwrap_or(dir_parent);
        if parent_id != stem {
            relation.parent_session_id = Some(parent_id.to_owned());
        }
        relation.session_origin = Some("subagent".to_owned());
        relation.thread_source = text(event, "agentName")
            .or_else(|| text(event, "subagentType"))
            .or_else(|| text(event, "slug"))
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .or_else(|| Some("claude_subagent".to_owned()));
    } else {
        match text(event, "sessionId") {
            // Forks copy rows from another session. They cannot identify or update this file.
            Some(id) if id != stem => return,
            None if parsed.session.is_none() => return,
            _ => {}
        }
    }

    let cwd = text(event, "cwd");
    let (explicit_title, fallback_title) = resolve_session_title(event, kind, subagent_parent);
    let title = explicit_title.clone().or(fallback_title);
    if let Some(session) = &mut parsed.session {
        if session.workspace.key == "__unknown__"
            && let Some(cwd) = cwd.filter(|cwd| !cwd.trim().is_empty())
        {
            session.workspace = Workspace::from_path(Some(cwd));
        }
        if explicit_title.is_some() || (title.is_some() && session.title.is_none()) {
            session.title = title;
        }
        if session.relation.parent_session_id.is_none() && relation.parent_session_id.is_some() {
            session.relation.parent_session_id = relation.parent_session_id;
        }
        if session.relation.session_origin.is_none() && relation.session_origin.is_some() {
            session.relation.session_origin = relation.session_origin;
        }
        if let Some(time) = time {
            session.created_at = Some(session.created_at.map_or(time, |created| created.min(time)));
            session.updated_at = session.updated_at.max(Some(time));
        }
    } else {
        parsed.session = Some(SessionObservation {
            id: stem.to_owned(),
            workspace_scope: None,
            workspace: Workspace::from_path(cwd),
            title,
            created_at: time,
            updated_at: time,
            archived: false,
            relation,
            first_linkable: parsed.next_record_seq(),
            from_state: false,
        });
    }
}

impl State {
    fn track_timing(&mut self, id: &str, record_seq: usize, record_key: Vec<u8>) -> bool {
        let window = self
            .windows
            .get_mut(id)
            .expect("message window was just seen");
        if !window.starts_at_first_block {
            return false;
        }
        if window.records.is_empty() {
            if let Some(parent) = &window.first_parent {
                self.chain_links
                    .entry(parent.clone())
                    .or_default()
                    .windows
                    .push(id.to_owned());
            }
            if let Some(request) = &window.request_ref {
                self.request_windows
                    .entry(request.clone())
                    .or_default()
                    .push(id.to_owned());
            }
        }
        window.records.push((record_seq, record_key));
        true
    }

    fn prune(&mut self) {
        while self.windows.len() > MAX_WINDOWS {
            let Some(oldest) = self.window_order.pop_front() else {
                break;
            };
            if let Some(window) = self.windows.remove(&oldest) {
                if let Some(parent) = window.first_parent {
                    if let Some(links) = self.chain_links.get_mut(&parent) {
                        links.windows.retain(|item| item != &oldest);
                        if links.windows.is_empty() && links.attachments.is_empty() {
                            self.chain_links.remove(&parent);
                        }
                    }
                }
                if let Some(req) = window.request_ref {
                    if let Some(windows) = self.request_windows.get_mut(&req) {
                        windows.retain(|item| item != &oldest);
                        if windows.is_empty() {
                            self.request_windows.remove(&req);
                        }
                    }
                }
            }
        }
        while self.chain.len() > MAX_CHAIN_NODES {
            let Some(oldest) = self.chain_order.pop_front() else {
                break;
            };
            if let Some(node) = self.chain.remove(&oldest) {
                if let Some(parent) = node.parent {
                    if let Some(links) = self.chain_links.get_mut(&parent) {
                        links.attachments.remove(&oldest);
                        if links.windows.is_empty() && links.attachments.is_empty() {
                            self.chain_links.remove(&parent);
                        }
                    }
                }
            }
        }
        while self.api_requests.len() > MAX_API_REQUESTS {
            let Some(oldest) = self.request_order.pop_front() else {
                break;
            };
            self.api_requests.remove(&oldest);
            self.request_windows.remove(&oldest);
        }
    }

    fn update_chain(
        &mut self,
        id: &str,
        event: &Value,
        attachment: bool,
        time: Option<i64>,
    ) -> bool {
        let parent = if attachment { parent(event) } else { None };
        let time = if attachment { None } else { time };
        if self.chain.get(id).is_some_and(|node| {
            node.parent.as_deref() == parent && node.time == time && node.attachment == attachment
        }) {
            return false;
        }
        if !self.chain.contains_key(id) {
            self.chain_order.push_back(id.to_owned());
        }
        let old_parent = self
            .chain
            .insert(
                id.to_owned(),
                ChainNode {
                    parent: parent.map(str::to_owned),
                    time,
                    attachment,
                },
            )
            .and_then(|node| node.parent);
        if old_parent.as_deref() != parent {
            if let Some(old_parent) = old_parent
                && let std::collections::hash_map::Entry::Occupied(mut entry) =
                    self.chain_links.entry(old_parent)
            {
                let links = entry.get_mut();
                links.attachments.remove(id);
                if links.attachments.is_empty() && links.windows.is_empty() {
                    entry.remove();
                }
            }
            if let Some(parent) = parent {
                self.chain_links
                    .entry(parent.to_owned())
                    .or_default()
                    .attachments
                    .insert(id.to_owned());
            }
        }
        true
    }

    fn mark_chain_windows(&self, changed: &HashSet<String>, windows: &mut HashSet<String>) {
        let mut visited = HashSet::new();
        let mut queue = VecDeque::new();
        // Traverse from all changes together so each node is reached at its shortest depth.
        for id in changed {
            if let Some(links) = self.chain_links.get(id) {
                visited.insert(id.as_str());
                queue.push_back((links, 1));
            }
        }
        while let Some((links, hops)) = queue.pop_front() {
            windows.extend(links.windows.iter().cloned());
            if hops < MAX_CHAIN_HOPS {
                queue.extend(links.attachments.iter().filter_map(|id| {
                    let links = self.chain_links.get(id)?;
                    visited.insert(id.as_str()).then_some((links, hops + 1))
                }));
            }
        }
    }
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

fn resolve_effort(event: &Value, message: &Value, window: Option<&Window>) -> Option<String> {
    extract_effort(event, message)
        .or_else(|| window.and_then(|w| w.effort.clone()))
        .or_else(|| {
            (has_thinking_signal(event, message) || window.is_some_and(|w| w.has_thinking))
                .then(|| "thinking".to_owned())
        })
}

fn has_thinking_signal(event: &Value, message: &Value) -> bool {
    if number(&event["thinkingDurationMs"]).is_some_and(|v| v.is_finite() && v > 0.0) {
        return true;
    }
    message["content"].as_array().is_some_and(|items| {
        items
            .iter()
            .any(|item| text(item, "type") == Some("thinking"))
    })
}

fn extract_effort(event: &Value, message: &Value) -> Option<String> {
    text(event, "effort")
        .or_else(|| text(event, "thinkingEffort"))
        .or_else(|| text(event, "reasoningEffort"))
        .or_else(|| text(message, "effort"))
        .or_else(|| {
            message
                .get("output_config")
                .and_then(|cfg| text(cfg, "effort"))
        })
        .and_then(dm_core::normalize_reasoning_effort)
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
        let mut parsed = ParsedFile::default();
        resume(
            &mut jsonl.as_bytes(),
            Path::new("project/session.jsonl"),
            &mut parsed,
            &mut ParserState::default(),
        )?;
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

    #[test]
    fn late_stream_and_request_times_update_a_checkpointed_record() -> Result<()> {
        let initial = r#"{"type":"attachment","uuid":"file","parentUuid":"user"}
{"type":"api-request","id":"send","timestamp":"2026-09-01T12:00:00.100Z"}
{"type":"assistant","parentUuid":"file","requestRef":"send","requestId":"req","apiBlockIndex":0,"timestamp":"2026-09-01T12:00:00.600Z","thinkingDurationMs":300,"message":{"id":"msg","content":[{"type":"thinking"}]}}
{"type":"assistant","requestId":"req","apiBlockIndex":1,"timestamp":"2026-09-01T12:00:00.650Z","message":{"id":"msg","stop_reason":"end_turn","usage":{"output_tokens":2}}}
"#;
        let path = Path::new("project/session.jsonl");
        let mut parsed = ParsedFile::default();
        let mut state = ParserState::default();
        resume(&mut initial.as_bytes(), path, &mut parsed, &mut state)?;
        assert_eq!(parsed.records[0].1.metadata.latency_ms, Some(550));

        let checkpoint = serde_json::to_vec(&(parsed, state))?;
        let (mut parsed, mut state) = serde_json::from_slice(&checkpoint)?;
        let stream = r#"{"type":"assistant","apiBlockIndex":2,"timestamp":"2026-09-01T12:00:00.900Z","message":{"id":"msg"}}
"#;
        resume(&mut stream.as_bytes(), path, &mut parsed, &mut state)?;
        assert_eq!(parsed.records[0].1.metadata.latency_ms, Some(800));

        let parent = r#"{"type":"user","uuid":"user","timestamp":"2026-09-01T12:00:00.200Z"}
"#;
        resume(&mut parent.as_bytes(), path, &mut parsed, &mut state)?;
        let metadata = &parsed.records[0].1.metadata;
        assert_eq!(metadata.latency_ms, Some(700));
        assert_eq!(metadata.first_token_ms, Some(100));
        assert!(metadata.ttft_approx);

        let request = r#"{"type":"api-request","id":"send","timestamp":"2026-09-01T12:00:00.850Z"}
"#;
        resume(&mut request.as_bytes(), path, &mut parsed, &mut state)?;
        let [(_, record)] = parsed.records.as_slice() else {
            panic!("expected only the originally billed record");
        };
        assert_eq!(record.tokens.output, 2);
        assert_eq!(record.metadata.latency_ms, None);
        assert_eq!(record.metadata.first_token_ms, None);
        assert!(!record.metadata.ttft_approx);
        Ok(())
    }

    #[test]
    fn session_metadata_requires_corroboration_and_ignores_fork_copies() -> Result<()> {
        let path = Path::new("encoded-directory/own.jsonl");
        let mut parsed = ParsedFile::default();
        let mut state = ParserState::default();
        let uncorroborated = r#"
{"type":"assistant","sessionId":"parent","cwd":"/foreign","timestamp":100,"message":{"usage":{"output_tokens":1}}}
{"type":"assistant","timestamp":200,"message":{"usage":{"output_tokens":2}}}
{"type":"custom-title","title":"Uncorroborated title"}
{"type":"unknown","sessionId":"own","title":"Not native metadata"}
"#;
        resume(
            &mut uncorroborated.as_bytes(),
            path,
            &mut parsed,
            &mut state,
        )?;
        assert!(parsed.session.is_none());

        let own = r#"{"type":"user","sessionId":"own","timestamp":300,"cwd":"/work","displayTitle":"Not a title event","message":{"content":"Private prompt"}}"#;
        resume(&mut own.as_bytes(), path, &mut parsed, &mut state)?;
        let session = parsed
            .session
            .as_ref()
            .expect("native user metadata identifies the session");
        assert_eq!(session.first_linkable, 2);
        assert_eq!(session.workspace.key, "/work");
        assert_eq!(session.title, None);

        let checkpoint = serde_json::to_vec(&(parsed, state))?;
        let (mut parsed, mut state) = serde_json::from_slice(&checkpoint)?;
        let appended = r#"
{"type":"assistant","timestamp":400,"message":{"usage":{"output_tokens":3}}}
{"type":"assistant","sessionId":"parent","timestamp":900,"message":{"usage":{"output_tokens":4}}}
{"type":"queue-operation","operation":"set_title","title":" Explicit title "}
{"type":"custom-title","sessionId":"parent","title":"Copied title"}
"#;
        resume(&mut appended.as_bytes(), path, &mut parsed, &mut state)?;
        let session = parsed
            .session
            .as_ref()
            .expect("session survives continuation");
        assert_eq!(session.id, "own");
        assert_eq!(session.title.as_deref(), Some("Explicit title"));
        assert_eq!(session.created_at, Some(300));
        assert_eq!(session.updated_at, Some(400));
        assert_eq!(parsed.records[2].1.session.as_deref(), Some("own"));
        assert_eq!(parsed.records[3].1.session.as_deref(), Some("parent"));
        Ok(())
    }

    #[test]
    fn multi_block_streaming_keeps_final_stop_reason_tokens_and_timing() -> Result<()> {
        let jsonl = r#"
{"type":"user","uuid":"u1","timestamp":"2026-09-01T12:00:00Z"}
{"type":"assistant","parentUuid":"u1","requestId":"req1","apiBlockIndex":0,"timestamp":"2026-09-01T12:00:00.400Z","thinkingDurationMs":150,"message":{"id":"msg1","stop_reason":null,"content":[{"type":"thinking"}],"usage":{"input_tokens":100,"output_tokens":5}}}
{"type":"assistant","requestId":"req1","apiBlockIndex":1,"timestamp":"2026-09-01T12:00:01.000Z","message":{"id":"msg1","stop_reason":"end_turn","content":[{"type":"text"}],"usage":{"input_tokens":100,"output_tokens":500}}}
"#;
        let mut parsed = ParsedFile::default();
        resume(
            &mut jsonl.as_bytes(),
            Path::new("project/session.jsonl"),
            &mut parsed,
            &mut ParserState::default(),
        )?;
        let [(sig, rec)] = parsed.records.as_slice() else {
            panic!("expected one deduplicated assistant record");
        };
        assert_eq!(*sig, Some(Signature::Native("msg1|req1".to_owned())));
        assert_eq!(rec.tokens.output, 500);
        assert_eq!(rec.metadata.latency_ms, Some(1000));
        assert_eq!(rec.metadata.first_token_ms, Some(250));
        Ok(())
    }

    #[test]
    fn claude_subagent_file_links_parent_and_tracks_own_usage() -> Result<()> {
        let path = Path::new("encoded-project/parent-123/subagents/agent-a1b2c3.jsonl");
        let mut parsed = ParsedFile::default();
        let mut state = ParserState::default();
        let jsonl = r#"
{"type":"user","isSidechain":true,"agentId":"a1b2c3","sessionId":"parent-123","cwd":"/repo","slug":"Explore codebase","timestamp":"2026-09-01T12:00:00Z","message":{"content":"Find auth middleware"}}
{"type":"assistant","isSidechain":true,"agentId":"a1b2c3","sessionId":"parent-123","cwd":"/repo","timestamp":"2026-09-01T12:00:02Z","requestId":"req-1","message":{"id":"msg-1","model":"claude-sonnet-4-5","stop_reason":"end_turn","usage":{"input_tokens":120,"output_tokens":45}}}
{"type":"custom-title","isSidechain":true,"agentId":"a1b2c3","sessionId":"parent-123","title":"Auth middleware lookup","timestamp":"2026-09-01T12:00:03Z"}
"#;
        resume(&mut jsonl.as_bytes(), path, &mut parsed, &mut state)?;
        let session = parsed.session.as_ref().expect("subagent session created");
        assert_eq!(session.id, "agent-a1b2c3");
        assert_eq!(session.workspace.key, "/repo");
        assert_eq!(session.title.as_deref(), Some("Auth middleware lookup"));
        assert_eq!(
            session.relation.parent_session_id.as_deref(),
            Some("parent-123")
        );
        assert_eq!(session.relation.session_origin.as_deref(), Some("subagent"));
        assert_eq!(parsed.records.len(), 1);
        assert_eq!(parsed.records[0].1.session.as_deref(), Some("agent-a1b2c3"));
        assert_eq!(parsed.records[0].1.tokens.total(), 165);
        Ok(())
    }
}
