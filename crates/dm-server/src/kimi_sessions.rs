//! Safe, explicitly confirmed Kimi Code session write operations
//! (archive, unarchive, delete, delete-workspace) matching legacy `src/sessions.js`.

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use dm_core::Tool;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::routes::AppState;
use crate::usage::WorkerCommand;

const ARCHIVE_DIR: &str = ".kcd-archive";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KimiSessionActionPayload {
    pub workspace_id: Option<String>,
    pub session_id: String,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub confirm: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KimiDeleteWorkspacePayload {
    pub workspace_id: String,
    #[serde(default)]
    pub force: bool,
    #[serde(default)]
    pub confirm: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WriteError {
    ReadOnly,
    ConfirmationRequired,
    InvalidWorkspace,
    InvalidSession,
    PathEscape,
    SymlinkRejected,
    NotFound,
    Exists,
    NotEmpty,
    IoFailed,
}

impl WriteError {
    const fn status(self) -> StatusCode {
        match self {
            Self::ReadOnly => StatusCode::FORBIDDEN,
            Self::ConfirmationRequired
            | Self::InvalidWorkspace
            | Self::InvalidSession
            | Self::PathEscape
            | Self::SymlinkRejected => StatusCode::BAD_REQUEST,
            Self::NotFound => StatusCode::NOT_FOUND,
            Self::Exists | Self::NotEmpty => StatusCode::CONFLICT,
            Self::IoFailed => StatusCode::INTERNAL_SERVER_ERROR,
        }
    }

    const fn code(self) -> &'static str {
        match self {
            Self::ReadOnly => "read_only",
            Self::ConfirmationRequired => "confirmation_required",
            Self::InvalidWorkspace => "invalid_workspace",
            Self::InvalidSession => "invalid_session",
            Self::PathEscape => "path_escape",
            Self::SymlinkRejected => "symlink_rejected",
            Self::NotFound => "not_found",
            Self::Exists => "exists",
            Self::NotEmpty => "not_empty",
            Self::IoFailed => "io_error",
        }
    }
}

fn into_response(result: Result<Value, WriteError>) -> Response {
    match result {
        Ok(body) => Json(body).into_response(),
        Err(err) => (err.status(), Json(json!({ "error": err.code() }))).into_response(),
    }
}

fn valid_session_id(id: &str) -> bool {
    let Some(rest) = id.strip_prefix("session_") else {
        return false;
    };
    rest.len() >= 8 && rest.len() <= 128 && rest.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
}

fn valid_workspace_id(id: &str) -> bool {
    if id.is_empty() || id.len() > 160 || id.contains("..") || id.contains('/') || id.contains('\\')
    {
        return false;
    }
    if let Some(rest) = id.strip_prefix("wd_") {
        return !rest.is_empty()
            && rest
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b));
    }
    if let Some(rest) = id.strip_prefix("wm_") {
        return rest.len() == 36
            && rest.bytes().enumerate().all(|(i, b)| match i {
                8 | 13 | 18 | 23 => b == b'-',
                _ => b.is_ascii_hexdigit(),
            });
    }
    false
}

fn sessions_root(home: &Path) -> PathBuf {
    home.join("sessions")
}

fn ensure_not_symlink(path: &Path) -> Result<(), WriteError> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_symlink() => Err(WriteError::SymlinkRejected),
        Ok(_) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err(WriteError::IoFailed),
    }
}

fn ensure_within_root(root_canon: &Path, target: &Path) -> Result<(), WriteError> {
    let existing = if target.exists() {
        target.canonicalize().map_err(|_| WriteError::IoFailed)?
    } else if let Some(parent) = target.parent() {
        if parent.exists() {
            parent.canonicalize().map_err(|_| WriteError::IoFailed)?
        } else {
            return Ok(());
        }
    } else {
        return Err(WriteError::PathEscape);
    };
    if existing == root_canon || existing.starts_with(root_canon) {
        Ok(())
    } else {
        Err(WriteError::PathEscape)
    }
}

fn locate_workspace_id_for_session(
    home: &Path,
    session_id: &str,
    prefer_archived: bool,
) -> Option<String> {
    let root = sessions_root(home);
    let search_dirs = if prefer_archived {
        [root.join(ARCHIVE_DIR), root]
    } else {
        [root.clone(), root.join(ARCHIVE_DIR)]
    };
    for base in search_dirs {
        let Ok(entries) = fs::read_dir(&base) else {
            continue;
        };
        for entry in entries.flatten() {
            let name = entry.file_name();
            let Some(ws_id) = name.to_str() else {
                continue;
            };
            if ws_id == ARCHIVE_DIR || !valid_workspace_id(ws_id) {
                continue;
            }
            let candidate = entry.path().join(session_id);
            if candidate.is_dir() {
                return Some(ws_id.to_owned());
            }
        }
    }
    None
}

fn resolve_workspace_id(
    home: &Path,
    explicit: Option<&str>,
    session_id: &str,
    prefer_archived: bool,
) -> Result<String, WriteError> {
    if let Some(ws) = explicit.map(str::trim).filter(|s| !s.is_empty()) {
        if !valid_workspace_id(ws) {
            return Err(WriteError::InvalidWorkspace);
        }
        return Ok(ws.to_owned());
    }
    locate_workspace_id_for_session(home, session_id, prefer_archived).ok_or(WriteError::NotFound)
}

fn count_files_recursive(dir: &Path) -> std::io::Result<usize> {
    let mut count = 0_usize;
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let ft = entry.file_type()?;
        if ft.is_symlink() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "symlink inside session directory",
            ));
        }
        if ft.is_dir() {
            count += count_files_recursive(&entry.path())?;
        } else {
            count += 1;
        }
    }
    Ok(count)
}

fn copy_dir_recursive(src: &Path, dest: &Path) -> std::io::Result<usize> {
    fs::create_dir_all(dest)?;
    let mut copied = 0_usize;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let ft = entry.file_type()?;
        if ft.is_symlink() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "symlink rejected during copy",
            ));
        }
        let target = dest.join(entry.file_name());
        if ft.is_dir() {
            copied += copy_dir_recursive(&entry.path(), &target)?;
        } else {
            fs::copy(entry.path(), target)?;
            copied += 1;
        }
    }
    Ok(copied)
}

fn move_dir_safe(src: &Path, dest: &Path) -> Result<(), WriteError> {
    ensure_not_symlink(src)?;
    if dest.exists() {
        return Err(WriteError::Exists);
    }
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent).map_err(|_| WriteError::IoFailed)?;
    }
    if fs::rename(src, dest).is_ok() {
        return Ok(());
    }
    let expected = count_files_recursive(src).map_err(|_| WriteError::IoFailed)?;
    let copied = copy_dir_recursive(src, dest).map_err(|_| {
        let _ = fs::remove_dir_all(dest);
        WriteError::IoFailed
    })?;
    if copied != expected {
        let _ = fs::remove_dir_all(dest);
        return Err(WriteError::IoFailed);
    }
    fs::remove_dir_all(src).map_err(|_| WriteError::IoFailed)
}

fn scrub_session_index(home: &Path, session_id: &str) {
    let path = home.join("session_index.jsonl");
    let Ok(text) = fs::read_to_string(&path) else {
        return;
    };
    let needle_a = format!("\"sessionId\":\"{session_id}\"");
    let needle_b = format!("\"sessionId\": \"{session_id}\"");
    let needle_c = format!("/{session_id}\"");
    let needle_d = format!("\\{session_id}\"");
    let mut kept = Vec::new();
    let mut removed = 0_usize;
    for line in text.lines() {
        if line.trim().is_empty() {
            continue;
        }
        if line.contains(&needle_a)
            || line.contains(&needle_b)
            || line.contains(&needle_c)
            || line.contains(&needle_d)
        {
            removed += 1;
        } else {
            kept.push(line);
        }
    }
    if removed > 0 {
        let mut out = kept.join("\n");
        if !out.is_empty() {
            out.push('\n');
        }
        let tmp = path.with_extension("jsonl.tmp");
        if fs::write(&tmp, out).is_ok() {
            let _ = fs::rename(&tmp, &path);
        }
    }
}

fn append_session_index(home: &Path, session_id: &str, dest: &Path) {
    let work_dir = fs::read_to_string(dest.join("state.json"))
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .and_then(|v| v.get("workDir").and_then(Value::as_str).map(str::to_owned));
    let entry = json!({
        "sessionId": session_id,
        "sessionDir": dest.display().to_string().replace('\\', "/"),
        "workDir": work_dir,
    });
    let path = home.join("session_index.jsonl");
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(file, "{entry}");
    }
}

pub fn archive_session(
    home: &Path,
    workspace_id: Option<&str>,
    session_id: &str,
) -> Result<Value, WriteError> {
    if !valid_session_id(session_id) {
        return Err(WriteError::InvalidSession);
    }
    let root = sessions_root(home);
    let root_canon = root.canonicalize().map_err(|_| WriteError::NotFound)?;
    let ws_id = resolve_workspace_id(home, workspace_id, session_id, false)?;
    let src = root.join(&ws_id).join(session_id);
    ensure_not_symlink(&root.join(&ws_id))?;
    ensure_not_symlink(&src)?;
    if !src.is_dir() {
        return Err(WriteError::NotFound);
    }
    ensure_within_root(&root_canon, &src)?;
    let dest = root.join(ARCHIVE_DIR).join(&ws_id).join(session_id);
    ensure_within_root(&root_canon, &dest)?;
    move_dir_safe(&src, &dest)?;
    scrub_session_index(home, session_id);
    Ok(json!({
        "ok": true,
        "workspaceId": ws_id,
        "sessionId": session_id,
        "status": "archived",
    }))
}

pub fn unarchive_session(
    home: &Path,
    workspace_id: Option<&str>,
    session_id: &str,
) -> Result<Value, WriteError> {
    if !valid_session_id(session_id) {
        return Err(WriteError::InvalidSession);
    }
    let root = sessions_root(home);
    let root_canon = root.canonicalize().map_err(|_| WriteError::NotFound)?;
    let ws_id = resolve_workspace_id(home, workspace_id, session_id, true)?;
    let src = root.join(ARCHIVE_DIR).join(&ws_id).join(session_id);
    ensure_not_symlink(&root.join(ARCHIVE_DIR).join(&ws_id))?;
    ensure_not_symlink(&src)?;
    if !src.is_dir() {
        return Err(WriteError::NotFound);
    }
    ensure_within_root(&root_canon, &src)?;
    let dest = root.join(&ws_id).join(session_id);
    ensure_within_root(&root_canon, &dest)?;
    move_dir_safe(&src, &dest)?;
    append_session_index(home, session_id, &dest);
    Ok(json!({
        "ok": true,
        "workspaceId": ws_id,
        "sessionId": session_id,
        "status": "active",
    }))
}

pub fn delete_session(
    home: &Path,
    workspace_id: Option<&str>,
    session_id: &str,
    status_hint: Option<&str>,
) -> Result<Value, WriteError> {
    if !valid_session_id(session_id) {
        return Err(WriteError::InvalidSession);
    }
    let root = sessions_root(home);
    let root_canon = root.canonicalize().map_err(|_| WriteError::NotFound)?;
    let prefer_archived = status_hint == Some("archived");
    let ws_id = resolve_workspace_id(home, workspace_id, session_id, prefer_archived)?;
    let active = root.join(&ws_id).join(session_id);
    let archived = root.join(ARCHIVE_DIR).join(&ws_id).join(session_id);
    let target = match status_hint {
        Some("archived") if archived.is_dir() => archived,
        _ if active.is_dir() => active,
        _ if archived.is_dir() => archived,
        _ => return Err(WriteError::NotFound),
    };
    ensure_not_symlink(&target)?;
    ensure_within_root(&root_canon, &target)?;
    fs::remove_dir_all(&target).map_err(|_| WriteError::IoFailed)?;
    scrub_session_index(home, session_id);
    Ok(json!({
        "ok": true,
        "workspaceId": ws_id,
        "sessionId": session_id,
        "deleted": true,
    }))
}

fn dir_has_sessions(dir: &Path) -> bool {
    fs::read_dir(dir).is_ok_and(|entries| {
        entries.flatten().any(|e| {
            e.file_type().is_ok_and(|ft| ft.is_dir())
                && e.file_name().to_str().is_some_and(valid_session_id)
        })
    })
}

pub fn delete_workspace(home: &Path, workspace_id: &str, force: bool) -> Result<Value, WriteError> {
    if !valid_workspace_id(workspace_id) {
        return Err(WriteError::InvalidWorkspace);
    }
    let root = sessions_root(home);
    let root_canon = root.canonicalize().map_err(|_| WriteError::NotFound)?;
    let active_dir = root.join(workspace_id);
    let arch_dir = root.join(ARCHIVE_DIR).join(workspace_id);
    ensure_not_symlink(&active_dir)?;
    ensure_not_symlink(&arch_dir)?;
    if dir_has_sessions(&active_dir) || dir_has_sessions(&arch_dir) {
        return Err(WriteError::NotEmpty);
    }
    if active_dir.exists() {
        ensure_within_root(&root_canon, &active_dir)?;
        let has_leftovers = fs::read_dir(&active_dir).is_ok_and(|mut it| it.next().is_some());
        if has_leftovers && !force {
            return Err(WriteError::NotEmpty);
        }
        fs::remove_dir_all(&active_dir).map_err(|_| WriteError::IoFailed)?;
    }
    if arch_dir.exists() {
        ensure_within_root(&root_canon, &arch_dir)?;
        fs::remove_dir_all(&arch_dir).map_err(|_| WriteError::IoFailed)?;
    }
    let wp = home.join("workspaces.json");
    if let Ok(text) = fs::read_to_string(&wp) {
        if let Ok(mut raw) = serde_json::from_str::<Value>(&text) {
            if let Some(ws_map) = raw.get_mut("workspaces").and_then(Value::as_object_mut) {
                ws_map.remove(workspace_id);
            }
            if let Some(obj) = raw.as_object_mut() {
                let deleted = obj
                    .entry("deleted_workspace_ids")
                    .or_insert_with(|| Value::Array(Vec::new()));
                if let Some(arr) = deleted.as_array_mut() {
                    if !arr.iter().any(|v| v.as_str() == Some(workspace_id)) {
                        arr.push(Value::String(workspace_id.to_owned()));
                    }
                }
            }
            let tmp = wp.with_extension("json.tmp");
            if let Ok(serialized) = serde_json::to_string_pretty(&raw) {
                if fs::write(&tmp, format!("{serialized}\n")).is_ok() {
                    let _ = fs::rename(&tmp, &wp);
                }
            }
        }
    }
    Ok(json!({
        "ok": true,
        "workspaceId": workspace_id,
        "deleted": true,
    }))
}

fn kimi_local_home(state: &AppState) -> Result<PathBuf, WriteError> {
    if state.usage.is_legacy() {
        return Err(WriteError::ReadOnly);
    }
    let snap = state.usage.snapshot();
    snap.source_roots
        .get(&Tool::KimiCode)
        .and_then(|roots| {
            roots
                .iter()
                .find(|r| !r.starts_with(r"\\wsl.localhost\") && !r.starts_with(r"\\wsl$\"))
        })
        .map(PathBuf::from)
        .ok_or(WriteError::NotFound)
}

fn trigger_refresh(state: &AppState) {
    if let Some(tx) = state.usage.command_sender() {
        let _ = tx.send(WorkerCommand::Refresh);
    }
}

pub async fn archive_post(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<KimiSessionActionPayload>,
) -> Response {
    if !payload.confirm {
        return into_response(Err(WriteError::ConfirmationRequired));
    }
    let home = match kimi_local_home(&state) {
        Ok(h) => h,
        Err(e) => return into_response(Err(e)),
    };
    let result = tokio::task::spawn_blocking(move || {
        archive_session(&home, payload.workspace_id.as_deref(), &payload.session_id)
    })
    .await
    .unwrap_or(Err(WriteError::IoFailed));
    if result.is_ok() {
        trigger_refresh(&state);
    }
    into_response(result)
}

pub async fn unarchive_post(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<KimiSessionActionPayload>,
) -> Response {
    if !payload.confirm {
        return into_response(Err(WriteError::ConfirmationRequired));
    }
    let home = match kimi_local_home(&state) {
        Ok(h) => h,
        Err(e) => return into_response(Err(e)),
    };
    let result = tokio::task::spawn_blocking(move || {
        unarchive_session(&home, payload.workspace_id.as_deref(), &payload.session_id)
    })
    .await
    .unwrap_or(Err(WriteError::IoFailed));
    if result.is_ok() {
        trigger_refresh(&state);
    }
    into_response(result)
}

pub async fn delete_post(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<KimiSessionActionPayload>,
) -> Response {
    if !payload.confirm {
        return into_response(Err(WriteError::ConfirmationRequired));
    }
    let home = match kimi_local_home(&state) {
        Ok(h) => h,
        Err(e) => return into_response(Err(e)),
    };
    let result = tokio::task::spawn_blocking(move || {
        delete_session(
            &home,
            payload.workspace_id.as_deref(),
            &payload.session_id,
            payload.status.as_deref(),
        )
    })
    .await
    .unwrap_or(Err(WriteError::IoFailed));
    if result.is_ok() {
        trigger_refresh(&state);
    }
    into_response(result)
}

pub async fn delete_workspace_post(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<KimiDeleteWorkspacePayload>,
) -> Response {
    if !payload.confirm {
        return into_response(Err(WriteError::ConfirmationRequired));
    }
    let home = match kimi_local_home(&state) {
        Ok(h) => h,
        Err(e) => return into_response(Err(e)),
    };
    let result = tokio::task::spawn_blocking(move || {
        delete_workspace(&home, &payload.workspace_id, payload.force)
    })
    .await
    .unwrap_or(Err(WriteError::IoFailed));
    if result.is_ok() {
        trigger_refresh(&state);
    }
    into_response(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn archive_unarchive_delete_and_workspace_cleanup_round_trip() -> anyhow::Result<()> {
        let dir = tempfile::tempdir()?;
        let home = dir.path();
        let ws = "wd_demo_12345678";
        let sid = "session_12345678-abcd";
        let session_dir = home.join("sessions").join(ws).join(sid);
        fs::create_dir_all(&session_dir)?;
        fs::write(session_dir.join("wire.jsonl"), b"{}\n")?;
        fs::write(
            session_dir.join("state.json"),
            r#"{"title":"Demo","workDir":"/repo/demo"}"#,
        )?;
        fs::write(
            home.join("session_index.jsonl"),
            format!("{{\"sessionId\":\"{sid}\"}}\n"),
        )?;
        fs::write(
            home.join("workspaces.json"),
            format!("{{\"version\":1,\"workspaces\":{{\"{ws}\":{{\"name\":\"demo\"}}}}}}"),
        )?;

        // Reject invalid / traversal IDs.
        assert_eq!(
            archive_session(home, Some("../escape"), sid),
            Err(WriteError::InvalidWorkspace)
        );
        assert_eq!(
            archive_session(home, Some(ws), "../session_12345678"),
            Err(WriteError::InvalidSession)
        );

        // Archive moves to .kcd-archive and scrubs index.
        let archived = archive_session(home, None, sid).expect("archive ok");
        assert_eq!(archived["status"], "archived");
        assert!(!session_dir.exists());
        let arch_path = home.join("sessions").join(ARCHIVE_DIR).join(ws).join(sid);
        assert!(arch_path.join("wire.jsonl").is_file());
        assert!(!fs::read_to_string(home.join("session_index.jsonl"))?.contains(sid));

        // Non-empty workspace cannot be deleted while archived session exists.
        assert_eq!(delete_workspace(home, ws, false), Err(WriteError::NotEmpty));

        // Unarchive restores active dir and re-appends index entry.
        let restored = unarchive_session(home, Some(ws), sid).expect("unarchive ok");
        assert_eq!(restored["status"], "active");
        assert!(session_dir.join("wire.jsonl").is_file());
        assert!(fs::read_to_string(home.join("session_index.jsonl"))?.contains(sid));

        // Delete removes session and scrubs index; then empty workspace can be deleted.
        let deleted = delete_session(home, Some(ws), sid, Some("active")).expect("delete ok");
        assert_eq!(deleted["deleted"], true);
        assert!(!session_dir.exists());

        let ws_del = delete_workspace(home, ws, false).expect("delete empty workspace");
        assert_eq!(ws_del["deleted"], true);
        let wp: Value = serde_json::from_str(&fs::read_to_string(home.join("workspaces.json"))?)?;
        assert!(wp["workspaces"].get(ws).is_none());
        assert!(
            wp["deleted_workspace_ids"]
                .as_array()
                .unwrap()
                .iter()
                .any(|v| v.as_str() == Some(ws))
        );
        Ok(())
    }
}
