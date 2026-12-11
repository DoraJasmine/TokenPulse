//! On-demand, read-only session transcript preview. Never persists message bodies to SQLite.

use std::fs::File;
use std::io::{BufRead, BufReader, Read};
use std::path::Path;

use anyhow::Result;
use chrono::DateTime;
use dm_core::Tool;
use serde::Serialize;
use serde_json::Value;

const MAX_READ_BYTES: u64 = 6 * 1024 * 1024;
const MAX_MESSAGE_CHARS: usize = 4_000;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewMessage {
    pub role: &'static str,
    pub time: i64,
    pub text: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionPreview {
    pub available: bool,
    pub tool: String,
    pub session_id: String,
    pub source_path: Option<String>,
    pub message_count: usize,
    pub truncated: bool,
    pub messages: Vec<PreviewMessage>,
    pub reason: Option<&'static str>,
}

pub fn load_preview(
    tool: Tool,
    session_id: &str,
    paths: &[std::path::PathBuf],
    limit: usize,
) -> Result<SessionPreview> {
    let limit = limit.clamp(1, 200);
    let Some(path) = paths.iter().find(|path| is_previewable(path)) else {
        return Ok(SessionPreview {
            available: false,
            tool: tool.id().to_owned(),
            session_id: session_id.to_owned(),
            source_path: paths.first().map(|p| p.display().to_string()),
            message_count: 0,
            truncated: false,
            messages: Vec::new(),
            reason: Some(if paths.is_empty() {
                "source_file_not_found"
            } else {
                "binary_or_unsupported_format"
            }),
        });
    };

    let (all_messages, read_capped) = read_jsonl_messages(tool, path)?;
    let message_count = all_messages.len();
    let truncated = read_capped || message_count > limit;
    let messages = if message_count > limit {
        all_messages
            .into_iter()
            .skip(message_count - limit)
            .collect()
    } else {
        all_messages
    };

    Ok(SessionPreview {
        available: true,
        tool: tool.id().to_owned(),
        session_id: session_id.to_owned(),
        source_path: Some(path.display().to_string()),
        message_count,
        truncated,
        messages,
        reason: None,
    })
}

fn is_previewable(path: &Path) -> bool {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase);
    matches!(ext.as_deref(), Some("jsonl" | "zst" | "zstd"))
}

fn read_jsonl_messages(tool: Tool, path: &Path) -> Result<(Vec<PreviewMessage>, bool)> {
    let file = File::open(path)?;
    let is_zstd = path
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("zst") || ext.eq_ignore_ascii_case("zstd"));
    let reader: Box<dyn Read> = if is_zstd {
        Box::new(zstd::stream::read::Decoder::new(file)?.take(MAX_READ_BYTES))
    } else {
        Box::new(file.take(MAX_READ_BYTES))
    };
    let mut buf = BufReader::new(reader);
    let mut line = String::new();
    let mut out = Vec::new();
    let mut bytes_read: u64 = 0;
    let mut capped = false;

    loop {
        line.clear();
        let read = buf.read_line(&mut line)?;
        if read == 0 {
            break;
        }
        bytes_read = bytes_read.saturating_add(read as u64);
        if bytes_read >= MAX_READ_BYTES {
            capped = true;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() || !trimmed.starts_with('{') {
            continue;
        }
        let Ok(value) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        if let Some(msg) = extract_message(tool, &value) {
            push_or_merge(&mut out, msg);
        }
        if capped {
            break;
        }
    }
    Ok((out, capped))
}

fn push_or_merge(out: &mut Vec<PreviewMessage>, msg: PreviewMessage) {
    if msg.text.is_empty() {
        return;
    }
    if let Some(last) = out.last_mut() {
        if last.role == "assistant"
            && msg.role == "assistant"
            && (last.time == 0 || msg.time == 0 || (msg.time - last.time).abs() < 2_000)
            && last.text.len() + msg.text.len() < MAX_MESSAGE_CHARS
        {
            if !last.text.ends_with('\n') && !msg.text.starts_with('\n') {
                last.text.push('\n');
            }
            last.text.push_str(&msg.text);
            if msg.time > last.time {
                last.time = msg.time;
            }
            return;
        }
    }
    out.push(msg);
}

fn extract_message(tool: Tool, value: &Value) -> Option<PreviewMessage> {
    let time = parse_time(
        value
            .get("timestamp")
            .or_else(|| value.get("time"))
            .or_else(|| value.get("ts"))
            .or_else(|| value.get("created_at")),
    );
    match tool {
        Tool::ClaudeCode => extract_claude(value, time),
        Tool::Codex => extract_codex(value, time),
        Tool::KimiCode => extract_kimi(value, time),
        Tool::Omp => extract_omp(value, time),
        _ => extract_generic(value, time),
    }
}

fn extract_claude(value: &Value, time: i64) -> Option<PreviewMessage> {
    let kind = value.get("type")?.as_str()?;
    let role = match kind {
        "user" => "user",
        "assistant" => "assistant",
        _ => return None,
    };
    let content = value.get("message")?.get("content")?;
    let text = extract_content_text(content);
    (!text.is_empty()).then(|| PreviewMessage {
        role,
        time,
        text: truncate_text(&text),
    })
}

fn extract_codex(value: &Value, time: i64) -> Option<PreviewMessage> {
    let kind = value.get("type")?.as_str()?;
    if kind == "response_item" {
        let payload = value.get("payload")?;
        if payload.get("type").and_then(Value::as_str) != Some("message") {
            return None;
        }
        let role = match payload.get("role").and_then(Value::as_str)? {
            "user" => "user",
            "assistant" => "assistant",
            _ => return None,
        };
        let text = extract_content_text(payload.get("content")?);
        return (!text.is_empty()).then(|| PreviewMessage {
            role,
            time,
            text: truncate_text(&text),
        });
    }
    if kind == "event_msg" {
        let payload = value.get("payload")?;
        let (role, field) = match payload.get("type").and_then(Value::as_str)? {
            "user_message" => ("user", "message"),
            "agent_message" => ("assistant", "message"),
            _ => return None,
        };
        let text = payload.get(field).and_then(Value::as_str)?.trim();
        return (!text.is_empty()).then(|| PreviewMessage {
            role,
            time,
            text: truncate_text(text),
        });
    }
    None
}

fn extract_kimi(value: &Value, time: i64) -> Option<PreviewMessage> {
    let msg = value.get("message")?;
    let kind = msg.get("type")?.as_str()?;
    let payload = msg.get("payload")?;
    match kind {
        "TurnBegin" => {
            let text = payload
                .get("user_input")
                .map(extract_content_text)
                .unwrap_or_default();
            (!text.is_empty()).then(|| PreviewMessage {
                role: "user",
                time,
                text: truncate_text(&text),
            })
        }
        "ContentPart" => {
            let text = payload
                .get("text")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .trim();
            (!text.is_empty()).then(|| PreviewMessage {
                role: "assistant",
                time,
                text: truncate_text(text),
            })
        }
        _ => None,
    }
}

fn extract_omp(value: &Value, time: i64) -> Option<PreviewMessage> {
    if value.get("type").and_then(Value::as_str) != Some("message") {
        return None;
    }
    let message = value.get("message")?;
    let role = match message.get("role").and_then(Value::as_str)? {
        "user" => "user",
        "assistant" => "assistant",
        _ => return None,
    };
    let text = extract_content_text(message.get("content")?);
    (!text.is_empty()).then(|| PreviewMessage {
        role,
        time,
        text: truncate_text(&text),
    })
}

fn extract_generic(value: &Value, time: i64) -> Option<PreviewMessage> {
    let container = value.get("message").unwrap_or(value);
    let role = match container
        .get("role")
        .or_else(|| value.get("type"))
        .and_then(Value::as_str)?
    {
        "user" | "human" => "user",
        "assistant" | "model" => "assistant",
        _ => return None,
    };
    let content = container
        .get("content")
        .or_else(|| container.get("text"))
        .or_else(|| container.get("parts"))?;
    let text = extract_content_text(content);
    (!text.is_empty()).then(|| PreviewMessage {
        role,
        time,
        text: truncate_text(&text),
    })
}

fn extract_content_text(value: &Value) -> String {
    match value {
        Value::String(text) => text.trim().to_owned(),
        Value::Array(items) => {
            let mut parts = Vec::new();
            for item in items {
                match item {
                    Value::String(text) if !text.trim().is_empty() => {
                        parts.push(text.trim().to_owned());
                    }
                    Value::Object(map) => {
                        let kind = map.get("type").and_then(Value::as_str).unwrap_or_default();
                        if kind == "tool_use" || kind == "function_call" {
                            if let Some(name) = map.get("name").and_then(Value::as_str) {
                                parts.push(format!("[工具调用: {name}]"));
                            }
                            continue;
                        }
                        if kind == "tool_result" || kind == "thinking" {
                            continue;
                        }
                        if let Some(text) = map
                            .get("text")
                            .or_else(|| map.get("output_text"))
                            .or_else(|| map.get("input_text"))
                            .and_then(Value::as_str)
                        {
                            let trimmed = text.trim();
                            if !trimmed.is_empty() {
                                parts.push(trimmed.to_owned());
                            }
                        }
                    }
                    _ => {}
                }
            }
            parts.join("\n")
        }
        Value::Object(map) => map
            .get("text")
            .and_then(Value::as_str)
            .map(|s| s.trim().to_owned())
            .unwrap_or_default(),
        _ => String::new(),
    }
}

const REDACTED: &str = "[redacted: possible secret content]";

fn truncate_text(text: &str) -> String {
    let redacted = redact_secrets(text);
    let mut chars = redacted.chars();
    let collected: String = chars.by_ref().take(MAX_MESSAGE_CHARS).collect();
    if chars.next().is_some() {
        format!("{collected}\n…（内容已截断）")
    } else {
        collected
    }
}

/// Redact PEM private keys, known provider API tokens, and credential assignments.
fn redact_secrets(input: &str) -> String {
    // 1. Strip PEM private key blocks.
    let mut working = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(begin) = rest.find("-----BEGIN ") {
        let after_begin = &rest[begin..];
        if let Some(key_pos) = after_begin.find("PRIVATE KEY-----") {
            working.push_str(&rest[..begin]);
            working.push_str(REDACTED);
            let search_end = &after_begin[key_pos..];
            if let Some(end_marker) = search_end.find("-----END ") {
                let tail = &search_end[end_marker..];
                if let Some(close) = tail.find("-----") {
                    let after_open = &tail[close + 5..];
                    if let Some(final_close) = after_open.find("-----") {
                        rest = &after_open[final_close + 5..];
                        continue;
                    }
                }
            }
            rest = "";
            break;
        }
        working.push_str(&rest[..begin + 11]);
        rest = &rest[begin + 11..];
    }
    working.push_str(rest);

    // 2. Redact line-by-line secret assignments and high-entropy provider key prefixes.
    let mut lines_out = Vec::new();
    for line in working.lines() {
        lines_out.push(redact_line(line));
    }
    let mut joined = lines_out.join("\n");
    if working.ends_with('\n') {
        joined.push('\n');
    }
    joined
}

fn redact_line(line: &str) -> String {
    let lower = line.to_ascii_lowercase();
    for marker in [
        "api_key",
        "api-key",
        "apikey",
        "authorization: bearer ",
        "authorization: token ",
        "x-api-key:",
        "x-dora-session-token:",
        "access_token",
        "secret_key",
        "client_secret",
    ] {
        if let Some(pos) = lower.find(marker) {
            let after = &line[pos + marker.len()..];
            let trimmed = after.trim_start_matches([' ', ':', '=', '"', '\'']);
            if trimmed.len() >= 8 && !trimmed.starts_with("[redacted") {
                let prefix = &line[..pos + marker.len()];
                return format!("{prefix} {REDACTED}");
            }
        }
    }

    let prefixes = [
        "sk-ant-",
        "sk-proj-",
        "sk-",
        "ghp_",
        "gho_",
        "github_pat_",
        "xoxb-",
        "xoxp-",
        "AIza",
        "AKIA",
    ];
    let mut out = String::with_capacity(line.len());
    let mut i = 0;
    let bytes = line.as_bytes();
    while i < bytes.len() {
        let slice = &line[i..];
        let matched = prefixes.iter().find(|&&p| slice.starts_with(p));
        if let Some(&prefix) = matched {
            let boundary_ok =
                i == 0 || !bytes[i - 1].is_ascii_alphanumeric() && bytes[i - 1] != b'_';
            if boundary_ok {
                let mut end = i + prefix.len();
                while end < bytes.len()
                    && (bytes[end].is_ascii_alphanumeric() || matches!(bytes[end], b'-' | b'_'))
                {
                    end += 1;
                }
                if end - (i + prefix.len()) >= 12 {
                    out.push_str(REDACTED);
                    i = end;
                    continue;
                }
            }
        }
        let ch = slice.chars().next().unwrap_or('\0');
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn parse_time(value: Option<&Value>) -> i64 {
    let Some(value) = value else {
        return 0;
    };
    if let Some(num) = value.as_i64() {
        return if (1..1_000_000_000_000).contains(&num) {
            num * 1000
        } else {
            num
        };
    }
    if let Some(num) = value.as_f64() {
        if num.is_finite() && num > 0.0 {
            #[expect(
                clippy::cast_possible_truncation,
                reason = "epoch timestamps fit safely in i64"
            )]
            let ms = if num < 1e12 {
                (num * 1000.0) as i64
            } else {
                num as i64
            };
            return ms;
        }
    }
    if let Some(text) = value.as_str() {
        if let Ok(dt) = DateTime::parse_from_rfc3339(text.trim()) {
            return dt.timestamp_millis();
        }
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redact_secrets_masks_keys_headers_and_pems_without_corrupting_normal_text() {
        let sample = "Hello world\nOPENAI_API_KEY=sk-proj-abcdef1234567890XYZ\nAuthorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload\nToken: ghp_1234567890abcdefghij\n-----BEGIN OPENSSH PRIVATE KEY-----\nabcdef\n-----END OPENSSH PRIVATE KEY-----\nDone";
        let out = redact_secrets(sample);
        assert!(out.contains("Hello world"));
        assert!(out.contains("Done"));
        assert!(!out.contains("sk-proj-abcdef1234567890XYZ"));
        assert!(!out.contains("eyJhbGciOiJIUzI1NiJ9"));
        assert!(!out.contains("ghp_1234567890abcdefghij"));
        assert!(!out.contains("OPENSSH PRIVATE KEY"));
        assert!(out.contains(REDACTED));
    }
}
