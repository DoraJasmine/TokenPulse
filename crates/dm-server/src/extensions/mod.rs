//! Local MCP server & Skills discovery, format-preserving atomic writes,
//! pre-write backups with rollback, real MCP JSON-RPC health checks, and Skills CRUD/distribution.

pub(crate) mod cache;
mod health;
pub(crate) mod mcp;
pub(crate) mod skills;
#[cfg(test)]
mod tests;

use std::collections::BTreeSet;
use std::fmt;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use axum::Json;
use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::routes::AppState;

const MAX_BACKUPS_RETAINED: usize = 40;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExtError {
    ReadOnly,
    ConfirmationRequired,
    UnsupportedTool,
    UnsupportedTransport,
    InvalidName,
    InvalidSpec,
    UnauthorizedProject,
    PathEscape,
    SymlinkRejected,
    NotFound,
    Conflict,
    ParseFailed,
    IoFailed,
}

impl ExtError {
    pub const fn status(self) -> StatusCode {
        match self {
            Self::ReadOnly | Self::UnauthorizedProject => StatusCode::FORBIDDEN,
            Self::ConfirmationRequired
            | Self::UnsupportedTool
            | Self::UnsupportedTransport
            | Self::InvalidName
            | Self::InvalidSpec
            | Self::PathEscape
            | Self::SymlinkRejected => StatusCode::BAD_REQUEST,
            Self::NotFound => StatusCode::NOT_FOUND,
            Self::Conflict => StatusCode::CONFLICT,
            Self::ParseFailed => StatusCode::UNPROCESSABLE_ENTITY,
            Self::IoFailed => StatusCode::INTERNAL_SERVER_ERROR,
        }
    }

    pub const fn code(self) -> &'static str {
        match self {
            Self::ReadOnly => "read_only",
            Self::ConfirmationRequired => "confirmation_required",
            Self::UnsupportedTool => "unsupported_tool",
            Self::UnsupportedTransport => "unsupported_transport",
            Self::InvalidName => "invalid_name",
            Self::InvalidSpec => "invalid_spec",
            Self::UnauthorizedProject => "unauthorized_project",
            Self::PathEscape => "path_escape",
            Self::SymlinkRejected => "symlink_rejected",
            Self::NotFound => "not_found",
            Self::Conflict => "conflict",
            Self::ParseFailed => "parse_failed",
            Self::IoFailed => "io_error",
        }
    }
}

impl fmt::Display for ExtError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.code())
    }
}

impl std::error::Error for ExtError {}

fn into_response<T: Serialize>(result: Result<T, ExtError>) -> Response {
    match result {
        Ok(body) => Json(body).into_response(),
        Err(err) => (err.status(), Json(json!({ "error": err.code() }))).into_response(),
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolExtensionCapabilities {
    pub id: &'static str,
    pub label: &'static str,
    pub mcp_writable: bool,
    pub mcp_format: &'static str,
    pub mcp_transports: Vec<&'static str>,
    pub mcp_config_path: String,
    pub skills_writable: bool,
    pub skills_dir: String,
    pub installed: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerEntry {
    pub tool: &'static str,
    pub tool_label: &'static str,
    pub name: String,
    pub scope: &'static str,
    pub project_path: Option<String>,
    pub transport: &'static str,
    pub target: String,
    pub args: Vec<String>,
    pub env_keys: Vec<String>,
    pub header_keys: Vec<String>,
    pub disabled: bool,
    pub writable: bool,
    pub source_file: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillEntry {
    pub tool: &'static str,
    pub tool_label: &'static str,
    pub dir_name: String,
    pub name: String,
    pub description: Option<String>,
    pub scope: &'static str,
    pub project_path: Option<String>,
    pub group_name: Option<String>,
    pub kind: &'static str,
    pub read_only: bool,
    pub path: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionsInventory {
    pub mcp_servers: Vec<McpServerEntry>,
    pub skills: Vec<SkillEntry>,
    pub tools: Vec<ToolExtensionCapabilities>,
    pub authorized_projects: Vec<String>,
}

#[derive(Debug, Clone)]
pub(crate) struct ExtensionRoots {
    pub home: PathBuf,
    pub data_dir: PathBuf,
    pub authorized_projects: BTreeSet<PathBuf>,
}

impl ExtensionRoots {
    #[cfg(test)]
    pub fn from_home(home: PathBuf, data_dir: PathBuf) -> Self {
        Self {
            home,
            data_dir,
            authorized_projects: BTreeSet::new(),
        }
    }

    pub fn from_state(state: &AppState) -> Result<Self, ExtError> {
        let home = dirs::home_dir().ok_or(ExtError::NotFound)?;
        let data_dir = state.usage.snapshot().data_dir;
        let authorized_projects = collect_authorized_projects(&state.usage, &home);
        Ok(Self {
            home,
            data_dir,
            authorized_projects,
        })
    }

    pub fn authorize_project(&self, raw: &str) -> Result<PathBuf, ExtError> {
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.contains("..") {
            return Err(ExtError::UnauthorizedProject);
        }
        let path = PathBuf::from(trimmed);
        ensure_not_symlink(&path)?;
        let canon = path
            .canonicalize()
            .map_err(|_| ExtError::UnauthorizedProject)?;
        if !canon.is_dir() {
            return Err(ExtError::UnauthorizedProject);
        }
        if self.authorized_projects.contains(&canon) {
            Ok(canon)
        } else {
            Err(ExtError::UnauthorizedProject)
        }
    }
}

pub(crate) fn ensure_not_symlink(path: &Path) -> Result<(), ExtError> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_symlink() => Err(ExtError::SymlinkRejected),
        Ok(_) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err(ExtError::IoFailed),
    }
}

pub(crate) fn ensure_within_root(root_canon: &Path, target: &Path) -> Result<(), ExtError> {
    let probe = if target.exists() {
        target.canonicalize().map_err(|_| ExtError::IoFailed)?
    } else {
        let existing_ancestor = target
            .ancestors()
            .skip(1)
            .find(|anc| anc.exists())
            .ok_or(ExtError::PathEscape)?;
        existing_ancestor
            .canonicalize()
            .map_err(|_| ExtError::IoFailed)?
    };
    if probe == root_canon || probe.starts_with(root_canon) {
        Ok(())
    } else {
        Err(ExtError::PathEscape)
    }
}

/// Create a timestamped backup under `<data_dir>/backups/extensions/` and prune old backups.
pub(crate) fn backup_file(
    data_dir: &Path,
    tool: &str,
    source: &Path,
) -> Result<Option<PathBuf>, ExtError> {
    if !source.exists() {
        return Ok(None);
    }
    ensure_not_symlink(source)?;
    let backup_dir = data_dir.join("backups").join("extensions");
    fs::create_dir_all(&backup_dir).map_err(|_| ExtError::IoFailed)?;
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    let fname = source
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("config");
    let dest = backup_dir.join(format!("{stamp}_{tool}_{fname}"));
    fs::copy(source, &dest).map_err(|_| ExtError::IoFailed)?;
    prune_backups(&backup_dir);
    Ok(Some(dest))
}

fn prune_backups(dir: &Path) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut files: Vec<(String, PathBuf)> = entries
        .flatten()
        .filter(|e| e.file_type().is_ok_and(|ft| ft.is_file()))
        .map(|e| (e.file_name().to_string_lossy().into_owned(), e.path()))
        .collect();
    if files.len() <= MAX_BACKUPS_RETAINED {
        return;
    }
    files.sort_by(|a, b| a.0.cmp(&b.0));
    let remove_count = files.len().saturating_sub(MAX_BACKUPS_RETAINED);
    for (_, path) in files.into_iter().take(remove_count) {
        let _ = fs::remove_file(path);
    }
}

/// Atomic temp-write + rename + read-back verification, rolling back from `backup` on failure.
pub(crate) fn atomic_write_verified<F>(
    target: &Path,
    contents: &str,
    backup: Option<&Path>,
    verify: F,
) -> Result<(), ExtError>
where
    F: FnOnce(&str) -> bool,
{
    ensure_not_symlink(target)?;
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(|_| ExtError::IoFailed)?;
        ensure_not_symlink(parent)?;
    }
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let tmp = target.with_file_name(format!(
        ".{}.{stamp}.tmp",
        target
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("config")
    ));
    if fs::write(&tmp, contents).is_err() {
        let _ = fs::remove_file(&tmp);
        return Err(ExtError::IoFailed);
    }
    if fs::rename(&tmp, target).is_err() {
        let _ = fs::remove_file(&tmp);
        return Err(ExtError::IoFailed);
    }
    let read_ok = fs::read_to_string(target).is_ok_and(|text| verify(&text));
    if !read_ok {
        if let Some(bak) = backup {
            let _ = fs::copy(bak, target);
        }
        return Err(ExtError::ParseFailed);
    }
    Ok(())
}

pub(crate) fn collect_authorized_projects(
    usage: &crate::usage::UsageState,
    home: &Path,
) -> BTreeSet<PathBuf> {
    let mut authorized_projects = BTreeSet::new();
    let home_canon = home.canonicalize().ok();
    if let Ok(summary) = usage
        .query()
        .summary(&crate::usage_query::UsageQuery::default())
    {
        if let Some(arr) = summary.get("workspaces").and_then(Value::as_array) {
            for row in arr {
                if let Some(key) = row.get("workspaceKey").and_then(Value::as_str) {
                    if !key.is_empty() && key != "__unknown__" {
                        let p = PathBuf::from(key);
                        if p.is_dir() {
                            if let Ok(canon) = p.canonicalize() {
                                if canon.parent().is_none() {
                                    continue;
                                }
                                if home_canon.as_deref() == Some(canon.as_path()) {
                                    continue;
                                }
                                authorized_projects.insert(canon);
                            }
                        }
                    }
                }
            }
        }
    }
    authorized_projects
}

pub(crate) fn clean_display_path(path: &Path) -> String {
    strip_windows_verbatim(&path.display().to_string())
}

pub(crate) fn strip_windows_verbatim(raw: &str) -> String {
    if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{unc}")
    } else if let Some(stripped) = raw.strip_prefix(r"\\?\") {
        stripped.to_owned()
    } else {
        raw.to_owned()
    }
}

pub(crate) fn scan_with_roots(roots: &ExtensionRoots) -> ExtensionsInventory {
    let mcp_servers = mcp::scan_all(roots);
    let skill_entries = skills::scan_all(roots);
    let tools = mcp::tool_capabilities(roots);
    let authorized_projects = roots
        .authorized_projects
        .iter()
        .map(|p| clean_display_path(p))
        .collect();
    ExtensionsInventory {
        mcp_servers,
        skills: skill_entries,
        tools,
        authorized_projects,
    }
}

pub(crate) fn sanitize_home_display_path(home: &Path, raw_path: &str) -> String {
    let cleaned_raw = strip_windows_verbatim(raw_path);
    let cleaned_home = clean_display_path(home);
    let path = Path::new(&cleaned_raw);
    if let Ok(rel) = path.strip_prefix(Path::new(&cleaned_home)) {
        let rel_str = rel.to_string_lossy().replace('\\', "/");
        if rel_str.is_empty() {
            return "~".to_owned();
        }
        return format!("~/{rel_str}");
    }
    String::new()
}

pub(crate) fn sanitize_remote_display_path(home: &Path, raw_path: &str) -> String {
    let home_hint = sanitize_home_display_path(home, raw_path);
    if !home_hint.is_empty() {
        return home_hint;
    }
    strip_windows_verbatim(raw_path)
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
pub struct ExtensionsQuery {
    pub refresh: Option<String>,
}

pub async fn extensions_get(
    State(state): State<Arc<AppState>>,
    Query(query): Query<ExtensionsQuery>,
) -> Response {
    let force_refresh = matches!(query.refresh.as_deref(), Some("1" | "true" | "yes"));
    let data_dir = state.usage.snapshot().data_dir;

    if !force_refresh
        && let Some((cached, needs_refresh)) = cache::read_local_cached(&data_dir, false)
    {
        if needs_refresh
            && let Some(guard) =
                cache::try_begin_refresh(format!("ext:local:{}", data_dir.display()))
        {
            let bg_state = Arc::clone(&state);
            let bg_dir = data_dir.clone();
            tokio::spawn(async move {
                let _guard = guard;
                let _ = tokio::task::spawn_blocking(move || {
                    if let Ok(roots) = ExtensionRoots::from_state(&bg_state) {
                        let _ = cache::refresh_local_incremental(
                            &bg_dir,
                            &roots,
                            false,
                            false,
                            scan_with_roots,
                        );
                    }
                })
                .await;
            });
        }
        return Json(cached).into_response();
    }

    let result = tokio::task::spawn_blocking(move || {
        let roots = ExtensionRoots::from_state(&state)?;
        let val = cache::refresh_local_incremental(
            &data_dir,
            &roots,
            false,
            force_refresh,
            scan_with_roots,
        )
        .ok_or(ExtError::IoFailed)?;
        Ok(val)
    })
    .await
    .unwrap_or(Err(ExtError::IoFailed));
    into_response(result)
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ExtensionDeviceOption {
    id: String,
    label: String,
    source: &'static str,
    device: String,
    read_only: bool,
}

pub async fn extensions_devices_get(State(state): State<Arc<AppState>>) -> Response {
    let data_dir = state.usage.snapshot().data_dir;
    let live_peers = state.remote_node.configured_peer_names();
    let result = tokio::task::spawn_blocking(move || {
        let mut devices = vec![ExtensionDeviceOption {
            id: "local".to_owned(),
            label: "本机".to_owned(),
            source: "local",
            device: "local".to_owned(),
            read_only: false,
        }];
        let mut seen_names: BTreeSet<String> = BTreeSet::new();
        for name in live_peers {
            let trimmed = name.trim();
            if trimmed.is_empty() {
                continue;
            }
            if seen_names.insert(trimmed.to_ascii_lowercase()) {
                devices.push(ExtensionDeviceOption {
                    id: format!("peer:{trimmed}"),
                    label: trimmed.to_owned(),
                    source: "remote-node",
                    device: trimmed.to_owned(),
                    read_only: true,
                });
            }
        }
        let saved_manifests = crate::sync::manifest::load_cached(&data_dir);
        for mf in saved_manifests.manifests {
            let trimmed = mf.device.trim();
            if trimmed.is_empty() {
                continue;
            }
            if seen_names.insert(trimmed.to_ascii_lowercase()) {
                devices.push(ExtensionDeviceOption {
                    id: format!("manifest:{trimmed}"),
                    label: trimmed.to_owned(),
                    source: "manifest",
                    device: trimmed.to_owned(),
                    read_only: true,
                });
            }
        }
        let app = crate::app_settings::AppSettings::load_from_dir(&data_dir).unwrap_or_default();
        if app.include_wsl.unwrap_or(false) {
            let selected_set: BTreeSet<String> = app
                .wsl_distros
                .iter()
                .map(|s| s.to_ascii_lowercase())
                .collect();
            let probed = cache::cached_wsl_distros();
            let reachable_names: Vec<String> = probed
                .iter()
                .filter(|d| d.reachable)
                .map(|d| d.name.clone())
                .collect();
            // Skip any WSL distro already covered by an existing live remote-node peer (e.g. peer "wsl" -> 127.0.0.1:3849)
            let mut covered_distros: BTreeSet<String> = BTreeSet::new();
            for peer in &app.sync.session_peers {
                if let Some(d) = crate::remote_node::detect_wsl_distro_for_peer(
                    &peer.device,
                    &peer.base_url,
                    &reachable_names,
                ) {
                    covered_distros.insert(d.to_ascii_lowercase());
                }
            }
            for info in probed {
                if !info.reachable || info.readable_homes.is_empty() {
                    continue;
                }
                let lower_name = info.name.to_ascii_lowercase();
                if !selected_set.is_empty() && !selected_set.contains(&lower_name) {
                    continue;
                }
                if seen_names.contains(&lower_name)
                    || covered_distros.contains(&lower_name)
                    || info
                        .covered_by_peer
                        .as_deref()
                        .is_some_and(|p| seen_names.contains(&p.to_ascii_lowercase()))
                {
                    continue;
                }
                devices.push(ExtensionDeviceOption {
                    id: format!("wsl:{}", info.name),
                    label: format!("WSL · {}", info.name),
                    source: "wsl",
                    device: info.name,
                    read_only: true,
                });
            }
        }
        json!({ "devices": devices })
    })
    .await;
    match result {
        Ok(body) => Json(body).into_response(),
        Err(_) => into_response::<Value>(Err(ExtError::IoFailed)),
    }
}

pub async fn extensions_wsl_get(
    State(state): State<Arc<AppState>>,
    axum::extract::Path(distro): axum::extract::Path<String>,
) -> Response {
    let data_dir = state.usage.snapshot().data_dir;
    let result = tokio::task::spawn_blocking(move || {
        let trimmed = distro.trim();
        if trimmed.is_empty()
            || trimmed.contains("..")
            || trimmed.contains('/')
            || trimmed.contains('\\')
        {
            return Err(ExtError::InvalidName);
        }
        let info = cache::cached_wsl_distros()
            .into_iter()
            .find(|d| d.name.eq_ignore_ascii_case(trimmed))
            .ok_or(ExtError::NotFound)?;
        if !info.reachable || info.readable_homes.is_empty() {
            return Err(ExtError::NotFound);
        }
        let mut merged = ExtensionsInventory {
            mcp_servers: Vec::new(),
            skills: Vec::new(),
            tools: Vec::new(),
            authorized_projects: Vec::new(),
        };
        let mut seen_mcp: BTreeSet<(String, String)> = BTreeSet::new();
        let mut seen_skills: BTreeSet<(String, String)> = BTreeSet::new();
        for home_str in info.readable_homes {
            let home = PathBuf::from(&home_str);
            if !home.is_dir() {
                continue;
            }
            let roots = ExtensionRoots {
                home: home.clone(),
                data_dir: data_dir.clone(),
                authorized_projects: BTreeSet::new(),
            };
            let inv = scan_with_roots(&roots);
            if merged.tools.is_empty() {
                merged.tools = inv.tools;
            } else {
                for (dst, src) in merged.tools.iter_mut().zip(inv.tools.iter()) {
                    dst.installed |= src.installed;
                }
            }
            for mut srv in inv.mcp_servers {
                if srv.scope != "global" {
                    continue;
                }
                if seen_mcp.insert((srv.tool.to_owned(), srv.name.clone())) {
                    srv.source_file = sanitize_home_display_path(&home, &srv.source_file);
                    srv.writable = false;
                    merged.mcp_servers.push(srv);
                }
            }
            for mut sk in inv.skills {
                if seen_skills.insert((sk.tool.to_owned(), sk.dir_name.clone())) {
                    sk.path = sanitize_home_display_path(&home, &sk.path);
                    sk.read_only = true;
                    merged.skills.push(sk);
                }
            }
        }
        Ok(merged)
    })
    .await
    .unwrap_or(Err(ExtError::IoFailed));
    into_response(result)
}

pub async fn mcp_upsert_post(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<mcp::McpUpsertPayload>,
) -> Response {
    if state.usage.is_legacy() {
        return into_response::<Value>(Err(ExtError::ReadOnly));
    }
    let usage = state.usage.clone();
    let result = tokio::task::spawn_blocking(move || {
        let roots = ExtensionRoots::from_state(&state)?;
        mcp::upsert_server(&roots, &payload)
    })
    .await
    .unwrap_or(Err(ExtError::IoFailed));
    if result.is_ok() {
        cache::invalidate_local(&usage.snapshot().data_dir);
        usage.emit_event("extensions-updated", json!({ "kind": "mcp" }).to_string());
    }
    into_response(result)
}

pub async fn mcp_toggle_post(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<mcp::McpTogglePayload>,
) -> Response {
    if state.usage.is_legacy() {
        return into_response::<Value>(Err(ExtError::ReadOnly));
    }
    let usage = state.usage.clone();
    let result = tokio::task::spawn_blocking(move || {
        let roots = ExtensionRoots::from_state(&state)?;
        mcp::toggle_server(&roots, &payload)
    })
    .await
    .unwrap_or(Err(ExtError::IoFailed));
    if result.is_ok() {
        cache::invalidate_local(&usage.snapshot().data_dir);
        usage.emit_event("extensions-updated", json!({ "kind": "mcp" }).to_string());
    }
    into_response(result)
}

pub async fn mcp_delete_post(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<mcp::McpDeletePayload>,
) -> Response {
    if state.usage.is_legacy() {
        return into_response::<Value>(Err(ExtError::ReadOnly));
    }
    if !payload.confirm {
        return into_response::<Value>(Err(ExtError::ConfirmationRequired));
    }
    let usage = state.usage.clone();
    let result = tokio::task::spawn_blocking(move || {
        let roots = ExtensionRoots::from_state(&state)?;
        mcp::delete_server(&roots, &payload)
    })
    .await
    .unwrap_or(Err(ExtError::IoFailed));
    if result.is_ok() {
        cache::invalidate_local(&usage.snapshot().data_dir);
        usage.emit_event("extensions-updated", json!({ "kind": "mcp" }).to_string());
    }
    into_response(result)
}

pub async fn mcp_health_post(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<health::McpHealthPayload>,
) -> Response {
    if state.usage.is_legacy() {
        return into_response::<Value>(Err(ExtError::ReadOnly));
    }
    let roots = match tokio::task::spawn_blocking(move || ExtensionRoots::from_state(&state))
        .await
        .unwrap_or(Err(ExtError::IoFailed))
    {
        Ok(r) => r,
        Err(e) => return into_response::<Value>(Err(e)),
    };
    let result = health::probe_local_server(&roots, &payload).await;
    into_response(result)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillReadQuery {
    pub tool: String,
    pub dir_name: String,
}

pub async fn skill_read_get(
    State(state): State<Arc<AppState>>,
    Query(query): Query<SkillReadQuery>,
) -> Response {
    let result = tokio::task::spawn_blocking(move || {
        let roots = ExtensionRoots::from_state(&state)?;
        skills::read_skill_content(&roots, &query.tool, &query.dir_name)
    })
    .await
    .unwrap_or(Err(ExtError::IoFailed));
    into_response(result)
}

pub async fn skill_save_post(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<skills::SkillSavePayload>,
) -> Response {
    if state.usage.is_legacy() {
        return into_response::<Value>(Err(ExtError::ReadOnly));
    }
    let usage = state.usage.clone();
    let result = tokio::task::spawn_blocking(move || {
        let roots = ExtensionRoots::from_state(&state)?;
        skills::save_skill(&roots, &payload)
    })
    .await
    .unwrap_or(Err(ExtError::IoFailed));
    if result.is_ok() {
        cache::invalidate_local(&usage.snapshot().data_dir);
        usage.emit_event(
            "extensions-updated",
            json!({ "kind": "skills" }).to_string(),
        );
    }
    into_response(result)
}

pub async fn skill_distribute_post(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<skills::SkillDistributePayload>,
) -> Response {
    if state.usage.is_legacy() {
        return into_response::<Value>(Err(ExtError::ReadOnly));
    }
    let usage = state.usage.clone();
    let result = tokio::task::spawn_blocking(move || {
        let roots = ExtensionRoots::from_state(&state)?;
        skills::distribute_skill(&roots, &payload)
    })
    .await
    .unwrap_or(Err(ExtError::IoFailed));
    if result.is_ok() {
        cache::invalidate_local(&usage.snapshot().data_dir);
        usage.emit_event(
            "extensions-updated",
            json!({ "kind": "skills" }).to_string(),
        );
    }
    into_response(result)
}

pub async fn skill_import_post(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<skills::SkillImportPayload>,
) -> Response {
    if state.usage.is_legacy() {
        return into_response::<Value>(Err(ExtError::ReadOnly));
    }
    let usage = state.usage.clone();
    let result = tokio::task::spawn_blocking(move || {
        let roots = ExtensionRoots::from_state(&state)?;
        skills::import_skill_dir(&roots, &payload)
    })
    .await
    .unwrap_or(Err(ExtError::IoFailed));
    if result.is_ok() {
        cache::invalidate_local(&usage.snapshot().data_dir);
        usage.emit_event(
            "extensions-updated",
            json!({ "kind": "skills" }).to_string(),
        );
    }
    into_response(result)
}

pub async fn skill_delete_post(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<skills::SkillDeletePayload>,
) -> Response {
    if state.usage.is_legacy() {
        return into_response::<Value>(Err(ExtError::ReadOnly));
    }
    if !payload.confirm {
        return into_response::<Value>(Err(ExtError::ConfirmationRequired));
    }
    let usage = state.usage.clone();
    let result = tokio::task::spawn_blocking(move || {
        let roots = ExtensionRoots::from_state(&state)?;
        skills::delete_skill(&roots, &payload)
    })
    .await
    .unwrap_or(Err(ExtError::IoFailed));
    if result.is_ok() {
        cache::invalidate_local(&usage.snapshot().data_dir);
        usage.emit_event(
            "extensions-updated",
            json!({ "kind": "skills" }).to_string(),
        );
    }
    into_response(result)
}
