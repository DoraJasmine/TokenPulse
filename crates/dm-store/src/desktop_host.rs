//! Read-only adapter for local external desktop host session metadata and WAL transcripts.
//!
//! Strict invariants:
//! - Never writes to or checkpoints host SQLite databases (`SQLITE_OPEN_READ_ONLY` + `PRAGMA query_only = ON`).
//! - Never imports token usage, request counts, or costs from host `usage.db`, `turn_end.usage`, or `session_json.usage`.
//! - Never persists raw message bodies or `entries.json` into `TokenPulse`'s `usage.sqlite3`.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::{Duration, UNIX_EPOCH};

use anyhow::Result;
use dm_core::Tool;
use rusqlite::{Connection, OpenFlags};
use serde_json::Value;

const MAX_SESSIONS_JSON_BYTES: u64 = 16 * 1024 * 1024;
const MAX_HANDLES_JSON_BYTES: u64 = 2 * 1024 * 1024;
const MAX_PREVIEW_JSON_BYTES: usize = 8 * 1024 * 1024;
const MAX_PREVIEW_MESSAGES: usize = 4_000;

/// Metadata-only link between a local desktop host thread and a native CLI/IDE session identity.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostSessionLink {
    pub host_instance_id: String,
    pub host_session_id: String,
    pub agent_id: String,
    pub tool: Tool,
    pub acp_session_id: String,
    pub parent_host_session_id: Option<String>,
    pub title: Option<String>,
    pub project_path: Option<String>,
    pub origin: Option<String>,
    pub model: Option<String>,
    pub created_at: Option<i64>,
    pub updated_at: Option<i64>,
    pub archived: bool,
    pub takeover_linked: bool,
}

/// Target descriptor used by `dm-server` to read an on-demand WAL preview from a local desktop host.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostPreviewTarget {
    pub state_dir: PathBuf,
    pub host_session_id: String,
    pub agent_id: String,
    pub acp_session_id: String,
}

/// One sanitized preview entry parsed from the host's `threads.db`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostPreviewEntry {
    pub index: usize,
    pub role: &'static str,
    pub time: i64,
    pub text: String,
}

/// Paginated preview response from the host's `threads.db`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostPreviewPage {
    pub source_path: PathBuf,
    pub messages: Vec<HostPreviewEntry>,
    pub total_messages: usize,
    pub start_index: usize,
    pub has_more_before: bool,
    pub truncated: bool,
}

/// Return true when a candidate title is human-meaningful rather than blank or a bare UUID.
#[must_use]
pub fn is_meaningful_title(raw: &str) -> bool {
    let trimmed = raw.trim();
    !trimmed.is_empty() && !is_uuid_like(trimmed)
}

fn is_uuid_like(s: &str) -> bool {
    let bytes = s.as_bytes();
    if bytes.len() != 36 {
        return false;
    }
    for (idx, b) in bytes.iter().enumerate() {
        let is_dash = matches!(idx, 8 | 13 | 18 | 23);
        if is_dash {
            if *b != b'-' {
                return false;
            }
        } else if !b.is_ascii_hexdigit() {
            return false;
        }
    }
    true
}

/// Map external host `agentId` to `TokenPulse` `Tool`.
/// Recognizes base IDs (`antigravity`, `kimi`), tilde sandbox IDs (`antigravity~agent`),
/// and numbered instance IDs (`antigravity2`, `kimi2`).
#[must_use]
pub fn map_agent_id_to_tool(agent_id: &str) -> Option<Tool> {
    let lower = agent_id.trim().to_ascii_lowercase();
    let candidate = lower
        .split_once('~')
        .map_or(lower.as_str(), |(base, _)| base);
    let match_base = |raw: &str| match raw {
        "antigravity" | "agy" => Some(Tool::Antigravity),
        "codex" | "openai" => Some(Tool::Codex),
        "kimi" | "kimi-code" | "kimicode" => Some(Tool::KimiCode),
        "claude" | "claude-code" | "claudecode" => Some(Tool::ClaudeCode),
        "omp" | "pi" => Some(Tool::Omp),
        "zcode" => Some(Tool::Zcode),
        "dsh" => Some(Tool::Dsh),
        "cursor" | "grok" => Some(Tool::Cursor),
        _ => None,
    };
    match_base(candidate).or_else(|| {
        let stripped =
            candidate.trim_end_matches(|c: char| c.is_ascii_digit() || c == '-' || c == '_');
        (!stripped.is_empty() && stripped != candidate)
            .then(|| match_base(stripped))
            .flatten()
    })
}

/// Derive the canonical tool key (`<base>` or `<base>@kettu:<slug>`) for a desktop host
/// `agent_id`. Plain base IDs stay native; sandboxed instance IDs preserve their slug.
#[must_use]
pub fn host_agent_tool_key(tool: Tool, agent_id: &str) -> String {
    let trimmed = agent_id.trim();
    let lower = trimmed.to_ascii_lowercase();
    let is_plain_base = matches!(
        lower.as_str(),
        "antigravity"
            | "agy"
            | "codex"
            | "openai"
            | "kimi"
            | "kimi-code"
            | "kimicode"
            | "claude"
            | "claude-code"
            | "claudecode"
            | "omp"
            | "pi"
            | "zcode"
            | "dsh"
            | "cursor"
            | "grok"
    );
    if !is_plain_base
        && map_agent_id_to_tool(trimmed) == Some(tool)
        && dm_core::is_valid_kettu_slug(trimmed)
    {
        dm_core::format_tool_key(tool, Some(trimmed))
    } else {
        tool.id().to_owned()
    }
}

/// Discover local external desktop host state directories on the current platform.
#[must_use]
pub fn discover_state_dirs() -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    #[cfg(windows)]
    {
        if let Some(appdata) = std::env::var_os("APPDATA") {
            candidates.push(PathBuf::from(appdata).join("Kettu").join("state"));
        }
    }
    #[cfg(target_os = "macos")]
    {
        if let Some(home) = std::env::var_os("HOME") {
            candidates.push(
                PathBuf::from(home)
                    .join("Library")
                    .join("Application Support")
                    .join("Kettu")
                    .join("state"),
            );
        }
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if let Some(xdg) = std::env::var_os("XDG_CONFIG_HOME").filter(|v| !v.is_empty()) {
            candidates.push(PathBuf::from(xdg).join("Kettu").join("state"));
        } else if let Some(home) = std::env::var_os("HOME") {
            candidates.push(
                PathBuf::from(home)
                    .join(".config")
                    .join("Kettu")
                    .join("state"),
            );
        }
    }
    candidates
        .into_iter()
        .filter(|dir| dir.join("sessions.json").is_file() || dir.join("threads.db").is_file())
        .collect()
}

/// Compute a fast modification fingerprint across discovered host state directories.
#[must_use]
pub fn state_dirs_fingerprint(dirs: &[PathBuf]) -> Vec<(PathBuf, u64, u128)> {
    let mut out = Vec::new();
    for dir in dirs {
        for name in ["sessions.json", "threads.db", "threads.db-wal"] {
            let p = dir.join(name);
            if let Ok(meta) = fs::metadata(&p) {
                let mtime = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map_or(0, |d| d.as_nanos());
                out.push((p, meta.len(), mtime));
            }
        }
    }
    out
}

/// Read OMP `acp-session-handles.json` redirect maps (`acp_handle_id -> native_session_id`).
#[must_use]
pub fn load_omp_acp_handles() -> HashMap<String, String> {
    let mut dirs = Vec::new();
    if let Some(explicit) = std::env::var_os("PI_CODING_AGENT_DIR").filter(|v| !v.is_empty()) {
        dirs.push(PathBuf::from(explicit));
    }
    if let Some(home) = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")) {
        let home = PathBuf::from(home);
        dirs.push(home.join(".omp").join("agent"));
        dirs.push(home.join(".pi").join("agent"));
    }
    load_omp_acp_handles_from_dirs(&dirs)
}

/// Read OMP ACP handle redirects from explicit agent directories (used in tests and runtime).
#[must_use]
pub fn load_omp_acp_handles_from_dirs(agent_dirs: &[PathBuf]) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for dir in agent_dirs {
        let path = dir.join("acp-session-handles.json");
        let Ok(meta) = fs::metadata(&path) else {
            continue;
        };
        if !meta.is_file() || meta.len() > MAX_HANDLES_JSON_BYTES {
            continue;
        }
        let Ok(file) = File::open(&path) else {
            continue;
        };
        let mut buf = Vec::new();
        if file
            .take(MAX_HANDLES_JSON_BYTES + 1)
            .read_to_end(&mut buf)
            .is_err()
        {
            continue;
        }
        let Ok(Value::Object(obj)) = serde_json::from_slice::<Value>(&buf) else {
            continue;
        };
        for (handle_id, target) in obj {
            if let Some(native_id) = target.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                map.entry(handle_id).or_insert_with(|| native_id.to_owned());
            }
        }
    }
    map
}

/// Scan a single external desktop host state directory for lightweight session links.
///
/// Strictly reads only metadata (`sessions.json`, `threads` table, and takeover ID references).
///
/// # Errors
///
/// Returns an error if reading or parsing metadata fails unexpectedly.
pub fn scan_state_dir<S: std::hash::BuildHasher>(
    state_dir: &Path,
    omp_handles: &HashMap<String, String, S>,
) -> Result<Vec<HostSessionLink>> {
    let host_instance_id = state_dir.to_string_lossy().into_owned();
    let mut by_key: BTreeMap<(String, String, String), HostSessionLink> = BTreeMap::new();
    let mut host_meta: HashMap<String, HostSessionMeta> = HashMap::new();

    // 1. Parse `sessions.json` metadata when present.
    let sessions_json = state_dir.join("sessions.json");
    if let Ok(meta) = fs::metadata(&sessions_json)
        && meta.is_file()
        && meta.len() <= MAX_SESSIONS_JSON_BYTES
        && let Ok(file) = File::open(&sessions_json)
    {
        let mut buf = Vec::new();
        if file
            .take(MAX_SESSIONS_JSON_BYTES + 1)
            .read_to_end(&mut buf)
            .is_ok()
            && let Ok(root) = serde_json::from_slice::<Value>(&buf)
            && let Some(arr) = root.get("sessions").and_then(Value::as_array)
        {
            for item in arr {
                ingest_session_json_item(
                    &host_instance_id,
                    item,
                    omp_handles,
                    &mut host_meta,
                    &mut by_key,
                );
            }
        }
    }

    // 2. Parse `threads.db` (SQLite WAL read-only) for missing threads and cross-tool takeover IDs.
    let db_path = state_dir.join("threads.db");
    if db_path.is_file()
        && let Ok(conn) = open_readonly_wal(&db_path)
    {
        ingest_threads_db(
            &conn,
            &host_instance_id,
            omp_handles,
            &mut host_meta,
            &mut by_key,
        );
    }

    // Mark any host thread linked to >= 2 distinct native identities as `takeover_linked`.
    let mut counts_per_host: HashMap<String, usize> = HashMap::new();
    for link in by_key.values() {
        *counts_per_host
            .entry(link.host_session_id.clone())
            .or_default() += 1;
    }
    let mut out: Vec<HostSessionLink> = by_key.into_values().collect();
    for link in &mut out {
        if counts_per_host
            .get(&link.host_session_id)
            .copied()
            .unwrap_or(0)
            > 1
        {
            link.takeover_linked = true;
        }
    }
    Ok(out)
}

#[derive(Clone, Default)]
struct HostSessionMeta {
    parent_host_session_id: Option<String>,
    title: Option<String>,
    project_path: Option<String>,
    origin: Option<String>,
    model: Option<String>,
    created_at: Option<i64>,
    updated_at: Option<i64>,
    archived: bool,
}

fn parse_host_archived(item: &Value) -> bool {
    if item.get("archived").and_then(Value::as_bool) == Some(true) {
        return true;
    }
    match item.get("archivedAt") {
        Some(Value::Number(n)) => n.as_i64().is_some_and(|v| v > 0),
        Some(Value::String(s)) => !s.trim().is_empty(),
        Some(Value::Bool(b)) => *b,
        _ => false,
    }
}

fn extract_host_title(item: &Value) -> Option<String> {
    non_empty_str(item.get("customTitle"))
        .filter(|t| is_meaningful_title(t))
        .or_else(|| non_empty_str(item.get("title")).filter(|t| is_meaningful_title(t)))
}

fn ingest_session_json_item<S: std::hash::BuildHasher>(
    host_instance_id: &str,
    item: &Value,
    omp_handles: &HashMap<String, String, S>,
    host_meta: &mut HashMap<String, HostSessionMeta>,
    by_key: &mut BTreeMap<(String, String, String), HostSessionLink>,
) {
    let Some(host_session_id) = non_empty_str(item.get("id")) else {
        return;
    };
    let title = extract_host_title(item);
    let project_path = non_empty_str(item.get("projectPath"));
    let parent_host_session_id = non_empty_str(item.get("parentId"));
    let origin = non_empty_str(item.get("origin"));
    let model = non_empty_str(item.get("model"));
    let created_at = parse_timestamp_ms(item.get("createdAt"));
    let updated_at = parse_timestamp_ms(item.get("updatedAt"));
    let archived = parse_host_archived(item);

    let meta = HostSessionMeta {
        parent_host_session_id: parent_host_session_id.clone(),
        title: title.clone(),
        project_path: project_path.clone(),
        origin: origin.clone(),
        model: model.clone(),
        created_at,
        updated_at,
        archived,
    };
    host_meta.insert(host_session_id.clone(), meta);

    let Some(agent_id) = non_empty_str(item.get("agentId")) else {
        return;
    };
    let Some(tool) = map_agent_id_to_tool(&agent_id) else {
        return;
    };

    let Some(raw_acp_id) = non_empty_str(item.get("acpSessionId")) else {
        return;
    };
    let acp_session_id = resolve_native_session_id(tool, &raw_acp_id, omp_handles);
    let key = (
        host_session_id.clone(),
        tool.id().to_owned(),
        acp_session_id.clone(),
    );
    by_key.insert(
        key,
        HostSessionLink {
            host_instance_id: host_instance_id.to_owned(),
            host_session_id,
            agent_id,
            tool,
            acp_session_id,
            parent_host_session_id,
            title,
            project_path,
            origin,
            model,
            created_at,
            updated_at,
            archived,
            takeover_linked: false,
        },
    );
}

fn ingest_threads_db<S: std::hash::BuildHasher>(
    conn: &Connection,
    host_instance_id: &str,
    omp_handles: &HashMap<String, String, S>,
    host_meta: &mut HashMap<String, HostSessionMeta>,
    by_key: &mut BTreeMap<(String, String, String), HostSessionLink>,
) {
    ingest_threads_table(conn, host_instance_id, omp_handles, host_meta, by_key);
    ingest_takeover_entries(conn, host_instance_id, omp_handles, host_meta, by_key);
}

fn ingest_threads_table<S: std::hash::BuildHasher>(
    conn: &Connection,
    host_instance_id: &str,
    omp_handles: &HashMap<String, String, S>,
    host_meta: &mut HashMap<String, HostSessionMeta>,
    by_key: &mut BTreeMap<(String, String, String), HostSessionLink>,
) {
    if let Ok(mut stmt) = conn.prepare(
        "SELECT session_id, agent_id, acp_session_id, session_json, updated_at FROM threads",
    ) && let Ok(rows) = stmt.query_map([], |row| {
        Ok((
            row.get::<_, Option<String>>(0)?,
            row.get::<_, Option<String>>(1)?,
            row.get::<_, Option<String>>(2)?,
            row.get::<_, Option<String>>(3)?,
            row.get::<_, Option<i64>>(4)?,
        ))
    }) {
        for row in rows.flatten() {
            let (Some(host_session_id), agent_col, acp_col, session_json, updated_col) = row else {
                continue;
            };
            let parsed = session_json
                .as_deref()
                .and_then(|raw| serde_json::from_str::<Value>(raw).ok());
            let meta = merge_thread_meta(
                host_meta.get(&host_session_id).cloned().unwrap_or_default(),
                parsed.as_ref(),
                updated_col,
            );
            host_meta.insert(host_session_id.clone(), meta.clone());

            let agent_id = agent_col.filter(|s| !s.trim().is_empty()).or_else(|| {
                parsed
                    .as_ref()
                    .and_then(|v| non_empty_str(v.get("agentId")))
            });
            let acp_raw = acp_col.filter(|s| !s.trim().is_empty()).or_else(|| {
                parsed
                    .as_ref()
                    .and_then(|v| non_empty_str(v.get("acpSessionId")))
            });
            let (Some(agent_id), Some(acp_raw)) = (agent_id, acp_raw) else {
                continue;
            };
            let Some(tool) = map_agent_id_to_tool(&agent_id) else {
                continue;
            };
            let acp_session_id = resolve_native_session_id(tool, &acp_raw, omp_handles);

            let key = (
                host_session_id.clone(),
                tool.id().to_owned(),
                acp_session_id.clone(),
            );
            by_key
                .entry(key)
                .and_modify(|existing| {
                    existing.archived |= meta.archived;
                    if existing.parent_host_session_id.is_none() {
                        existing
                            .parent_host_session_id
                            .clone_from(&meta.parent_host_session_id);
                    }
                    if existing.title.is_none() {
                        existing.title.clone_from(&meta.title);
                    }
                    if existing.project_path.is_none() {
                        existing.project_path.clone_from(&meta.project_path);
                    }
                    if existing.origin.is_none() {
                        existing.origin.clone_from(&meta.origin);
                    }
                    if existing.model.is_none() {
                        existing.model.clone_from(&meta.model);
                    }
                    if existing.created_at.is_none() {
                        existing.created_at = meta.created_at;
                    }
                    existing.updated_at = match (existing.updated_at, meta.updated_at) {
                        (Some(a), Some(b)) => Some(a.max(b)),
                        (a, b) => a.or(b),
                    };
                })
                .or_insert(HostSessionLink {
                    host_instance_id: host_instance_id.to_owned(),
                    host_session_id,
                    agent_id,
                    tool,
                    acp_session_id,
                    parent_host_session_id: meta.parent_host_session_id,
                    title: meta.title,
                    project_path: meta.project_path,
                    origin: meta.origin,
                    model: meta.model,
                    created_at: meta.created_at,
                    updated_at: meta.updated_at,
                    archived: meta.archived,
                    takeover_linked: false,
                });
        }
    }
}

fn merge_thread_meta(
    existing: HostSessionMeta,
    parsed: Option<&Value>,
    updated_col: Option<i64>,
) -> HostSessionMeta {
    HostSessionMeta {
        parent_host_session_id: existing
            .parent_host_session_id
            .or_else(|| parsed.and_then(|v| non_empty_str(v.get("parentId")))),
        title: existing
            .title
            .or_else(|| parsed.and_then(extract_host_title)),
        project_path: existing
            .project_path
            .or_else(|| parsed.and_then(|v| non_empty_str(v.get("projectPath")))),
        origin: existing
            .origin
            .or_else(|| parsed.and_then(|v| non_empty_str(v.get("origin")))),
        model: existing
            .model
            .or_else(|| parsed.and_then(|v| non_empty_str(v.get("model")))),
        created_at: existing
            .created_at
            .or_else(|| parsed.and_then(|v| parse_timestamp_ms(v.get("createdAt")))),
        updated_at: [
            existing.updated_at,
            updated_col,
            parsed.and_then(|v| parse_timestamp_ms(v.get("updatedAt"))),
        ]
        .into_iter()
        .flatten()
        .max(),
        archived: existing.archived || parsed.is_some_and(parse_host_archived),
    }
}

fn ingest_takeover_entries<S: std::hash::BuildHasher>(
    conn: &Connection,
    host_instance_id: &str,
    omp_handles: &HashMap<String, String, S>,
    host_meta: &HashMap<String, HostSessionMeta>,
    by_key: &mut BTreeMap<(String, String, String), HostSessionLink>,
) {
    // Collect cross-tool `takeover` entry references so both the prior and successor native
    // sessions resolve to the shared host thread while keeping usage strictly separated.
    if let Ok(mut stmt) =
        conn.prepare("SELECT session_id, json FROM entries WHERE kind = 'takeover'")
        && let Ok(rows) = stmt.query_map([], |row| {
            Ok((
                row.get::<_, Option<String>>(0)?,
                row.get::<_, Option<String>>(1)?,
            ))
        })
    {
        for row in rows.flatten() {
            let (Some(host_session_id), Some(raw_json)) = row else {
                continue;
            };
            let Ok(v) = serde_json::from_str::<Value>(&raw_json) else {
                continue;
            };
            let meta = host_meta.get(&host_session_id).cloned().unwrap_or_default();
            for (agent_field, session_field) in [
                ("fromAgentId", "fromAcpSessionId"),
                ("toAgentId", "toAcpSessionId"),
                ("previousAgentId", "previousAcpSessionId"),
                ("agentId", "acpSessionId"),
            ] {
                let (Some(agent_id), Some(raw_acp)) = (
                    non_empty_str(v.get(agent_field)),
                    non_empty_str(v.get(session_field)),
                ) else {
                    continue;
                };
                let Some(tool) = map_agent_id_to_tool(&agent_id) else {
                    continue;
                };
                let acp_session_id = resolve_native_session_id(tool, &raw_acp, omp_handles);
                let key = (
                    host_session_id.clone(),
                    tool.id().to_owned(),
                    acp_session_id.clone(),
                );
                by_key
                    .entry(key)
                    .and_modify(|existing| {
                        existing.takeover_linked = true;
                        existing.archived |= meta.archived;
                    })
                    .or_insert(HostSessionLink {
                        host_instance_id: host_instance_id.to_owned(),
                        host_session_id: host_session_id.clone(),
                        agent_id,
                        tool,
                        acp_session_id,
                        parent_host_session_id: meta.parent_host_session_id.clone(),
                        title: meta.title.clone(),
                        project_path: meta.project_path.clone(),
                        origin: meta.origin.clone(),
                        model: meta.model.clone(),
                        created_at: meta.created_at,
                        updated_at: meta.updated_at,
                        archived: meta.archived,
                        takeover_linked: true,
                    });
            }
        }
    }
}

fn resolve_native_session_id<S: std::hash::BuildHasher>(
    tool: Tool,
    raw_acp_id: &str,
    omp_handles: &HashMap<String, String, S>,
) -> String {
    if tool == Tool::Omp
        && let Some(mapped) = omp_handles.get(raw_acp_id)
    {
        return mapped.clone();
    }
    raw_acp_id.to_owned()
}

/// Open a desktop host SQLite database strictly read-only with WAL visibility and zero writes.
fn open_readonly_wal(db_path: &Path) -> Result<Connection> {
    let conn = Connection::open_with_flags(
        db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    conn.busy_timeout(Duration::from_secs(5))?;
    conn.pragma_update(None, "query_only", "ON")?;
    Ok(conn)
}

/// Read an on-demand paginated transcript preview from the external host's `threads.db`.
///
/// Maps `user`, `agent`, `tool`, `subagent`, `takeover`, `session_message`; skips `thought`,
/// `turn_end`, and unknown kinds; never reads or returns usage figures.
///
/// # Errors
///
/// Returns a SQLite error if opening or querying `threads.db` fails.
pub fn read_thread_preview(
    target: &HostPreviewTarget,
    limit: usize,
    before: Option<usize>,
) -> Result<Option<HostPreviewPage>> {
    let db_path = target.state_dir.join("threads.db");
    if !db_path.is_file() {
        return Ok(None);
    }
    let conn = open_readonly_wal(&db_path)?;
    let thread_session_id = resolve_thread_id(&conn, target)?;
    let Some(thread_session_id) = thread_session_id else {
        return Ok(None);
    };

    let mut stmt = conn.prepare(
        "SELECT pos, kind, json
         FROM entries
         WHERE session_id = ?1
           AND kind IN ('user', 'agent', 'tool', 'subagent', 'takeover', 'session_message')
         ORDER BY pos DESC",
    )?;
    let rows = stmt.query_map([&thread_session_id], |row| {
        Ok((
            row.get::<_, i64>(0)?,
            row.get::<_, Option<String>>(1)?,
            row.get::<_, Option<String>>(2)?,
        ))
    })?;

    let mut all_messages = Vec::new();
    let mut bytes_read = 0_usize;
    let mut read_capped = false;
    let mut seen_entry_ids = BTreeSet::new();

    for row in rows {
        let Ok((_pos, Some(kind), Some(raw_json))) = row else {
            continue;
        };
        bytes_read = bytes_read.saturating_add(raw_json.len());
        if bytes_read > MAX_PREVIEW_JSON_BYTES || all_messages.len() >= MAX_PREVIEW_MESSAGES {
            read_capped = true;
            break;
        }
        let Ok(value) = serde_json::from_str::<Value>(&raw_json) else {
            continue;
        };
        if let Some(entry_id) = non_empty_str(value.get("id"))
            && !seen_entry_ids.insert(entry_id)
        {
            continue;
        }
        if let Some((role, time, text)) = map_host_entry(&kind, &value) {
            all_messages.push(HostPreviewEntry {
                index: 0,
                role,
                time,
                text,
            });
        }
    }

    if all_messages.is_empty() {
        return Ok(None);
    }

    all_messages.reverse();
    for (idx, msg) in all_messages.iter_mut().enumerate() {
        msg.index = idx;
    }

    let limit = limit.clamp(1, 300);
    let total_messages = all_messages.len();
    let end_index = before.map_or(total_messages, |cursor| cursor.min(total_messages));
    let start_index = end_index.saturating_sub(limit);
    let has_more_before = start_index > 0;
    let truncated = read_capped || has_more_before;
    let messages = all_messages
        .into_iter()
        .skip(start_index)
        .take(end_index.saturating_sub(start_index))
        .collect();

    Ok(Some(HostPreviewPage {
        source_path: db_path,
        messages,
        total_messages,
        start_index,
        has_more_before,
        truncated,
    }))
}

fn resolve_thread_id(conn: &Connection, target: &HostPreviewTarget) -> Result<Option<String>> {
    if !target.host_session_id.is_empty() {
        let mut stmt =
            conn.prepare("SELECT session_id FROM threads WHERE session_id = ?1 LIMIT 1")?;
        if let Some(id) = stmt
            .query_map([&target.host_session_id], |r| r.get::<_, String>(0))?
            .flatten()
            .next()
        {
            return Ok(Some(id));
        }
    }
    if !target.agent_id.is_empty() && !target.acp_session_id.is_empty() {
        let mut stmt = conn.prepare(
            "SELECT session_id FROM threads WHERE agent_id = ?1 AND acp_session_id = ?2 ORDER BY updated_at DESC LIMIT 1",
        )?;
        if let Some(id) = stmt
            .query_map([&target.agent_id, &target.acp_session_id], |r| {
                r.get::<_, String>(0)
            })?
            .flatten()
            .next()
        {
            return Ok(Some(id));
        }
    }
    if !target.acp_session_id.is_empty() {
        let mut stmt = conn.prepare(
            "SELECT session_id FROM threads WHERE acp_session_id = ?1 ORDER BY updated_at DESC LIMIT 1",
        )?;
        if let Some(id) = stmt
            .query_map([&target.acp_session_id], |r| r.get::<_, String>(0))?
            .flatten()
            .next()
        {
            return Ok(Some(id));
        }
    }
    Ok(None)
}

fn map_host_entry(kind: &str, value: &Value) -> Option<(&'static str, i64, String)> {
    let time = parse_timestamp_ms(value.get("at"))
        .or_else(|| parse_timestamp_ms(value.get("timestamp")))
        .unwrap_or(0);
    match kind {
        "user" => {
            let text = extract_user_content(value.get("content"));
            (!text.is_empty()).then_some(("user", time, text))
        }
        "agent" => {
            let mut parts = Vec::new();
            if let Some(md) = non_empty_str(value.get("markdown")) {
                parts.push(md);
            }
            if let Some(atts) = value.get("attachments").and_then(Value::as_array)
                && !atts.is_empty()
            {
                parts.push(format!("[附件 ×{}]", atts.len()));
            }
            let text = parts.join("\n");
            (!text.is_empty()).then_some(("assistant", time, text))
        }
        "tool" => {
            let title = non_empty_str(value.get("title"))
                .or_else(|| non_empty_str(value.get("toolKind")))
                .unwrap_or_else(|| "tool".to_owned());
            let status = non_empty_str(value.get("status"));
            let line = match status {
                Some(st) => format!("[工具] {title} ({st})"),
                None => format!("[工具] {title}"),
            };
            Some(("tool", time, line))
        }
        "subagent" => {
            let sid = non_empty_str(value.get("sessionId")).unwrap_or_default();
            let text = if sid.is_empty() {
                "[子代理会话]".to_owned()
            } else {
                format!("[子代理会话] {sid}")
            };
            Some(("system", time, text))
        }
        "takeover" => {
            let from = non_empty_str(value.get("fromAgentId"));
            let to = non_empty_str(value.get("toAgentId"))
                .or_else(|| non_empty_str(value.get("agentId")));
            let text = match (from, to) {
                (Some(a), Some(b)) => format!("[跨工具接管] {a} → {b}"),
                (None, Some(b)) => format!("[跨工具接管] 切换至 {b}"),
                _ => "[跨工具接管]".to_owned(),
            };
            Some(("system", time, text))
        }
        "session_message" => {
            let text = non_empty_str(value.get("text"))
                .or_else(|| non_empty_str(value.get("message")))
                .or_else(|| non_empty_str(value.get("markdown")))?;
            Some(("system", time, text))
        }
        // `thought`, `turn_end`, and unknown entry kinds are intentionally skipped.
        _ => None,
    }
}

fn extract_user_content(content: Option<&Value>) -> String {
    match content {
        Some(Value::String(s)) => s.trim().to_owned(),
        Some(Value::Array(items)) => {
            let mut parts = Vec::new();
            let mut attachments = 0_usize;
            for item in items {
                match item {
                    Value::String(s) => {
                        let trimmed = s.trim();
                        if !trimmed.is_empty() {
                            parts.push(trimmed.to_owned());
                        }
                    }
                    Value::Object(map) => {
                        let kind = map.get("type").and_then(Value::as_str).unwrap_or_default();
                        if matches!(kind, "image" | "file" | "attachment" | "resource") {
                            attachments += 1;
                            continue;
                        }
                        if let Some(t) = map
                            .get("text")
                            .or_else(|| map.get("markdown"))
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                        {
                            parts.push(t.to_owned());
                        }
                    }
                    _ => {}
                }
            }
            if attachments > 0 {
                parts.push(format!("[附件 ×{attachments}]"));
            }
            parts.join("\n")
        }
        Some(Value::Object(map)) => map
            .get("text")
            .or_else(|| map.get("markdown"))
            .and_then(Value::as_str)
            .map(|s| s.trim().to_owned())
            .unwrap_or_default(),
        _ => String::new(),
    }
}

fn non_empty_str(v: Option<&Value>) -> Option<String> {
    v.and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

fn parse_timestamp_ms(v: Option<&Value>) -> Option<i64> {
    let v = v?;
    if let Some(n) = v.as_i64() {
        if n <= 0 {
            return None;
        }
        return Some(if n < 10_000_000_000 { n * 1000 } else { n });
    }
    let raw = v.as_str()?.trim();
    parse_iso8601_ms(raw)
}

/// Minimal dependency-free RFC3339 / ISO-8601 UTC timestamp parser returning epoch milliseconds.
fn parse_iso8601_ms(raw: &str) -> Option<i64> {
    let s = raw.trim();
    if s.len() < 19 {
        return None;
    }
    let year: i64 = s.get(0..4)?.parse().ok()?;
    let month: i64 = s.get(5..7)?.parse().ok()?;
    let day: i64 = s.get(8..10)?.parse().ok()?;
    let hour: i64 = s.get(11..13)?.parse().ok()?;
    let min: i64 = s.get(14..16)?.parse().ok()?;
    let sec: i64 = s.get(17..19)?.parse().ok()?;
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || !(0..=23).contains(&hour)
        || !(0..=59).contains(&min)
        || !(0..=60).contains(&sec)
    {
        return None;
    }
    let mut rest = s.get(19..).unwrap_or_default();
    let mut ms: i64 = 0;
    if let Some(after_dot) = rest.strip_prefix('.') {
        let frac_len = after_dot.bytes().take_while(u8::is_ascii_digit).count();
        let frac = &after_dot[..frac_len];
        ms = match frac.len() {
            0 => 0,
            1 => frac.parse::<i64>().ok()? * 100,
            2 => frac.parse::<i64>().ok()? * 10,
            _ => frac.get(0..3)?.parse::<i64>().ok()?,
        };
        rest = &after_dot[frac_len..];
    }
    let mut tz_offset_secs: i64 = 0;
    if let Some(sign) = rest.bytes().next()
        && (sign == b'+' || sign == b'-')
        && rest.len() >= 6
    {
        let oh: i64 = rest.get(1..3)?.parse().ok()?;
        let om: i64 = rest.get(4..6)?.parse().ok()?;
        tz_offset_secs = (oh * 3600 + om * 60) * if sign == b'+' { 1 } else { -1 };
    }
    let days = days_from_civil(year, month, day);
    let secs = days * 86_400 + hour * 3_600 + min * 60 + sec - tz_offset_secs;
    Some(secs * 1_000 + ms)
}

/// Howard Hinnant's civil-from-days inverse (days since 1970-01-01).
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = year - i64::from(month <= 2);
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = month + if month > 2 { -3 } else { 9 };
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}
