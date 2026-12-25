//! Local-first device synchronization. HTTP usage queries read only the committed peer cache.

mod cache;
pub(crate) mod manifest;
mod summary;
mod transport;
mod ws_crypt;

#[cfg(test)]
mod tests;

use std::collections::BTreeMap;
use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use anyhow::Result;
use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use chrono::{DateTime, Utc};
use dm_core::{PriceSettings, Pricer, Quote};
use dm_store::{Filter, TimedPoint, Usage};
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::{Notify, watch};
use tokio_util::sync::CancellationToken;

use crate::app_settings::{
    AppSettings, LocalSyncBackend, SshSyncBackend, SyncPrivacySettings, SyncSettings,
};
use crate::routes::AppState;
use crate::usage::UsageState;

pub(crate) use cache::atomic_json;
pub(super) use cache::{Cache as PeerCache, peer_id};
use summary::PeerRow;
pub(super) use summary::Summary;

const STATE_FILE: &str = "sync.state";
const DEVICE_FILE: &str = "device-id";
const SALT_FILE: &str = "ws-salt";

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Checkpoint {
    last_attempt_at: Option<String>,
    last_sync: Option<String>,
    error: Option<String>,
}

struct Job {
    settings: SyncSettings,
    cancel: CancellationToken,
}

struct Runtime {
    checkpoint: Checkpoint,
    pending: Option<Job>,
    cancel: Option<CancellationToken>,
}

pub(super) struct SyncService {
    usage: UsageState,
    data_dir: PathBuf,
    runtime: Mutex<Runtime>,
    wake: Notify,
    stage: watch::Sender<&'static str>,
    shutdown: CancellationToken,
}

impl SyncService {
    pub(super) fn new(usage: UsageState, shutdown: CancellationToken) -> Arc<Self> {
        let data_dir = usage.snapshot().data_dir;
        let checkpoint = fs::read(data_dir.join(STATE_FILE))
            .ok()
            .and_then(|data| serde_json::from_slice(&data).ok())
            .unwrap_or_default();
        Arc::new(Self {
            usage,
            data_dir,
            shutdown,
            runtime: Mutex::new(Runtime {
                checkpoint,
                pending: None,
                cancel: None,
            }),
            wake: Notify::new(),
            stage: watch::Sender::new("idle"),
        })
    }

    fn state(&self) -> MutexGuard<'_, Runtime> {
        self.runtime
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    pub(super) fn subscribe(&self) -> watch::Receiver<&'static str> {
        self.stage.subscribe()
    }

    fn queue(&self, cfg: SyncSettings) -> Result<(), &'static str> {
        if self.usage.is_legacy() {
            return Err("read_only");
        }
        if !cfg.enabled {
            return Err("sync_disabled");
        }
        if !valid_settings(&cfg) {
            return Err("invalid_sync_settings");
        }
        let mut state = self.state();
        if state.cancel.is_some() {
            return Err("sync_busy");
        }
        let cancel = self.shutdown.child_token();
        state.pending = Some(Job {
            settings: cfg,
            cancel: cancel.clone(),
        });
        state.cancel = Some(cancel);
        self.stage.send_replace("queued");
        self.wake.notify_one();
        Ok(())
    }

    fn schedule_due(&self) {
        let Ok(app) = AppSettings::load_from_dir(&self.data_dir) else {
            return;
        };
        if !app.sync.enabled {
            return;
        }
        let previous = self
            .state()
            .checkpoint
            .last_attempt_at
            .as_deref()
            .and_then(|date| DateTime::parse_from_rfc3339(date).ok());
        if previous.is_none_or(|prev| {
            (Utc::now().timestamp() - prev.timestamp()).unsigned_abs() >= app.sync.sync_interval_sec
        }) {
            let _ = self.queue(app.sync);
        }
    }

    pub(super) async fn run(self: Arc<Self>) {
        let mut clock = tokio::time::interval(Duration::from_secs(10));
        clock.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            tokio::select! {
                () = self.shutdown.cancelled() => break,
                _ = clock.tick() => self.schedule_due(),
                () = self.wake.notified() => {},
            }
            let job = self.state().pending.take();
            if let Some(job) = job {
                self.state().checkpoint.last_attempt_at = Some(Utc::now().to_rfc3339());
                self.stage.send_replace("building");
                let result = self.sync_once(job).await;
                self.finish(result);
            }
        }
    }

    fn finish(&self, result: Result<(), &'static str>) {
        let mut state = self.state();
        state.cancel = None;
        if result.is_ok() {
            state.checkpoint.last_sync = Some(Utc::now().to_rfc3339());
        }
        state.checkpoint.error = result.err().map(str::to_owned);
        if atomic_json(&self.data_dir.join(STATE_FILE), &state.checkpoint).is_err() {
            state.checkpoint.error = Some("sync_storage_failed".to_owned());
        }
        self.stage.send_replace("idle");
    }

    async fn sync_once(&self, job: Job) -> Result<(), &'static str> {
        let Job { settings, cancel } = job;
        ensure_running(&cancel)?;
        let path = self.data_dir.clone();
        let usage = self.usage.clone();
        let export_settings = settings.clone();
        let build = tokio::task::spawn_blocking(move || -> Result<_> {
            let id = device_id(&path)?;
            let salt = persistent_random(&path, SALT_FILE, false)?;
            let summary = summary::build(&usage, &export_settings, &id, &salt)?;
            Ok((id, serde_json::to_vec(&summary)?))
        });
        let (id, payload) = build
            .await
            .map_err(|_| "sync_storage_failed")?
            .map_err(|_| "sync_storage_failed")?;
        ensure_running(&cancel)?;
        self.stage.send_replace("transferring");
        let filename = format!("{}.json", safe_device_name(&settings.device_name));
        let peer_payloads = transport::exchange(&settings, &filename, &payload, &id, &cancel)
            .await
            .map_err(|err| transport_error(&err, &cancel))?;
        drop(payload);
        ensure_running(&cancel)?;
        self.stage.send_replace("saving");
        let usage = self.usage.clone();
        let path = self.data_dir.clone();
        let safe_name = safe_device_name(&settings.device_name);
        let manifest_settings = settings.clone();
        let manifest_id = id.clone();
        let manifest_cancel = cancel.clone();
        tokio::task::spawn_blocking(move || {
            let mut peers = BTreeMap::new();
            for bytes in peer_payloads {
                let summary = match summary::decode(&bytes) {
                    Ok(summary) => summary,
                    #[allow(unused_variables)]
                    Err(error) => {
                        #[cfg(debug_assertions)]
                        eprintln!("skipping invalid sync summary: {error:#}");
                        continue;
                    }
                };
                if summary.device_id.as_deref() == Some(id.as_str())
                    || summary.device == settings.device_name
                {
                    continue;
                }
                let key = peer_id(&summary);
                let replace = peers
                    .get(&key)
                    .is_none_or(|old: &Summary| old.generated_at() < summary.generated_at());
                if replace {
                    peers.insert(key, summary);
                }
            }
            ensure_running(&cancel)?;
            let cache = usage.query().peer_cache().ok_or("sync_storage_failed")?;
            cache
                .publish(&path, &settings, peers.into_values().collect())
                .map_err(|_| "sync_storage_failed")?;
            usage.sync_updated();
            Ok::<(), &'static str>(())
        })
        .await
        .map_err(|_| "sync_storage_failed")??;

        // Isolated async manifest exchange (Local / WebDAV / SSH): never fails usage sync.
        manifest::sync_manifest_async(
            &self.data_dir,
            &manifest_settings,
            &manifest_id,
            &safe_name,
            &manifest_cancel,
        )
        .await;
        Ok(())
    }

    fn status(&self) -> Value {
        let app = AppSettings::load_from_dir(&self.data_dir).unwrap_or_default();
        let peers = self
            .usage
            .query()
            .peer_cache()
            .map_or_else(Vec::new, |cache| {
                cache
                    .directory_snapshot(&app.sync)
                    .iter()
                    .map(|peer| {
                        json!({
                            "id": peer_id(peer), "label": peer.device, "generatedAt": peer.generated_at(),
                        })
                    })
                    .collect()
            });
        let manifest_cache = manifest::load_cached(&self.data_dir);
        let state = self.state();
        json!({
            "settings": app.redacted_json(false)["sync"],
            "running": state.cancel.is_some(),
            "stage": *self.stage.borrow(),
            "lastAttemptAt": state.checkpoint.last_attempt_at,
            "lastSync": state.checkpoint.last_sync,
            "error": state.checkpoint.error,
            "peers": peers,
            "manifestSync": {
                "lastSync": manifest_cache.last_sync,
                "error": manifest_cache.error,
                "count": manifest_cache.manifests.len(),
            },
        })
    }
}

fn safe_device_name(name: &str) -> String {
    name.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '-' | '_') {
                c
            } else {
                '_'
            }
        })
        .collect()
}

pub(crate) fn device_id(path: &Path) -> Result<String> {
    persistent_random(path, DEVICE_FILE, true)
}

/// Build a full read-only usage summary for `RemoteNode` (`GET /api/remote/summary`).
pub(crate) fn build_remote_summary(usage: &UsageState, data_dir: &Path) -> Result<Summary> {
    let app = AppSettings::load_from_dir(data_dir).unwrap_or_default();
    let mut settings = app.sync;
    if settings.device_name.trim().is_empty() {
        let fallback = std::env::var("HOSTNAME")
            .or_else(|_| std::env::var("COMPUTERNAME"))
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "remote".to_owned());
        settings.device_name = fallback;
    }
    settings.privacy.share_usage = true;
    settings.privacy.share_request_details = true;
    settings.privacy.share_quotas = true;
    if settings.privacy.workspace_mode.trim().is_empty()
        || settings.privacy.workspace_mode == "none"
    {
        "auto".clone_into(&mut settings.privacy.workspace_mode);
    }
    if settings.privacy.workspace_mode == "auto" {
        let token = settings.session_node.token.trim();
        if !token.is_empty() {
            settings.workspace_secret = token.to_owned();
        }
    }
    let id = device_id(data_dir)?;
    let salt = persistent_random(data_dir, SALT_FILE, false)?;
    summary::build(usage, &settings, &id, &salt)
}

pub(crate) fn decode_summary(bytes: &[u8]) -> Result<Summary> {
    summary::decode(bytes)
}

fn persistent_random(path: &Path, file: &str, uuid: bool) -> Result<String> {
    let path = path.join(file);
    match fs::read_to_string(&path) {
        Ok(value) if !value.trim().is_empty() => return Ok(value.trim().to_owned()),
        Ok(_) => anyhow::bail!("blank sync identity"),
        Err(err) if err.kind() == io::ErrorKind::NotFound => {}
        Err(err) => return Err(err.into()),
    }
    let mut bytes = [0_u8; 16];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| anyhow::anyhow!("random generation failed"))?;
    if uuid {
        bytes[6] = bytes[6] & 0x0f | 0x40;
        bytes[8] = bytes[8] & 0x3f | 0x80;
    }
    let hex = hex::encode(bytes);
    let value = if uuid {
        format!(
            "{}-{}-{}-{}-{}",
            &hex[..8],
            &hex[8..12],
            &hex[12..16],
            &hex[16..20],
            &hex[20..]
        )
    } else {
        hex
    };
    let mut target = OpenOptions::new().write(true).create_new(true).open(path)?;
    target.write_all(value.as_bytes())?;
    Ok(value)
}

fn ensure_running(cancel: &CancellationToken) -> Result<(), &'static str> {
    if cancel.is_cancelled() {
        Err("sync_cancelled")
    } else {
        Ok(())
    }
}

fn transport_error(error: &anyhow::Error, cancel: &CancellationToken) -> &'static str {
    if cancel.is_cancelled() {
        return "sync_cancelled";
    }
    if error
        .chain()
        .any(|cause| cause.to_string() == "duplicate_device_name")
    {
        return "duplicate_device_name";
    }
    "sync_connection_failed"
}

fn valid_settings(settings: &SyncSettings) -> bool {
    let name = settings.device_name.trim();
    if name.is_empty()
        || name.len() > 80
        || name.chars().any(char::is_control)
        || matches!(name.to_ascii_lowercase().as_str(), "local" | "all")
    {
        return false;
    }
    match settings.backend.as_str() {
        "local" => Path::new(settings.local.path.trim()).is_absolute(),
        "webdav" => crate::app_settings::valid_webdav_url(&settings.webdav.url).is_some(),
        "ssh" => !settings.ssh.host.trim().is_empty() && settings.ssh.port != 0,
        _ => false,
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SyncConfigInput {
    enabled: bool,
    backend: String,
    device_name: String,
    sync_interval_sec: u64,
    privacy: SyncPrivacySettings,
    workspace_secret: Option<String>,
    #[serde(default)]
    clear_workspace_secret: bool,
    local: LocalSyncBackend,
    webdav: WebDavInput,
    ssh: SshSyncBackend,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WebDavInput {
    url: String,
    username: String,
    password: Option<String>,
    #[serde(default)]
    clear_password: bool,
}

impl SyncConfigInput {
    fn apply(self, settings: &mut SyncSettings) -> Result<(), &'static str> {
        let clean = |s: String| s.trim().to_owned();
        settings.enabled = self.enabled;
        settings.backend = self.backend;
        settings.device_name = clean(self.device_name);
        settings.sync_interval_sec = self.sync_interval_sec.clamp(60, 86_400);
        settings.local.path = clean(self.local.path);
        settings.webdav.url = clean(self.webdav.url);
        settings.webdav.username = clean(self.webdav.username);
        if self.webdav.clear_password {
            settings.webdav.password.clear();
        } else if let Some(password) = self.webdav.password.filter(|s| !s.trim().is_empty()) {
            settings.webdav.password = password;
        }
        if self.clear_workspace_secret {
            settings.workspace_secret.clear();
        } else if let Some(secret) = self.workspace_secret.filter(|s| !s.trim().is_empty()) {
            settings.workspace_secret = clean(secret);
        }
        settings.ssh = self.ssh;
        settings.privacy = self.privacy;
        if settings.privacy.preset == "strict" {
            settings.privacy.share_config_manifest = false;
            settings.privacy.advertise_session_node = false;
        }
        if !matches!(
            settings.privacy.preset.as_str(),
            "standard" | "strict" | "custom"
        ) || !matches!(
            settings.privacy.workspace_mode.as_str(),
            "auto" | "hashed" | "none"
        ) || !matches!(settings.backend.as_str(), "local" | "webdav" | "ssh")
            || !settings.webdav.url.is_empty()
                && crate::app_settings::valid_webdav_url(&settings.webdav.url).is_none()
            || settings.enabled && !valid_settings(settings)
        {
            return Err("invalid_sync_settings");
        }
        Ok(())
    }
}

fn response(result: Result<(), &'static str>) -> Response {
    match result {
        Ok(()) => Json(json!({"ok": true})).into_response(),
        Err(error) => {
            let status = match error {
                "read_only" => StatusCode::FORBIDDEN,
                "sync_busy" | "duplicate_device_name" => StatusCode::CONFLICT,
                "sync_connection_failed" => StatusCode::BAD_GATEWAY,
                "sync_storage_failed" => StatusCode::INTERNAL_SERVER_ERROR,
                _ => StatusCode::BAD_REQUEST,
            };
            (status, Json(json!({"error": error}))).into_response()
        }
    }
}

pub(super) async fn get(State(state): State<Arc<AppState>>) -> Json<Value> {
    Json(state.sync.status())
}

pub(super) async fn manifests_get(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let data_dir = state.usage.snapshot().data_dir;
    let saved = tokio::task::spawn_blocking(move || {
        let visibility = state.usage.query().device_visibility();
        let mut saved = manifest::load_cached(&data_dir);
        saved
            .manifests
            .retain(|mf| visibility.is_peer_visible(&mf.device));
        saved
    })
    .await
    .unwrap_or_default();
    Json(saved)
}

pub(super) async fn manifests_apply_post(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<manifest::ApplyPeerMcpDraftPayload>,
) -> Response {
    if state.usage.is_legacy() {
        return (StatusCode::FORBIDDEN, Json(json!({ "error": "read_only" }))).into_response();
    }
    let usage = state.usage.clone();
    let result = tokio::task::spawn_blocking(move || {
        let roots = crate::extensions::ExtensionRoots::from_state(&state)?;
        manifest::apply_peer_mcp_draft(&roots, &payload)
    })
    .await
    .unwrap_or(Err(crate::extensions::ExtError::IoFailed));
    match result {
        Ok(body) => {
            usage.emit_event("extensions-updated", json!({ "kind": "mcp" }).to_string());
            Json(body).into_response()
        }
        Err(err) => (err.status(), Json(json!({ "error": err.code() }))).into_response(),
    }
}

pub(super) async fn start(State(state): State<Arc<AppState>>) -> Response {
    let result = AppSettings::load_from_dir(&state.sync.data_dir)
        .map_err(|_| "sync_storage_failed")
        .and_then(|app| state.sync.queue(app.sync));
    response(result)
}

pub(super) async fn cancel(State(state): State<Arc<AppState>>) -> Response {
    if state.usage.is_legacy() {
        return response(Err("read_only"));
    }
    if let Some(token) = state.sync.state().cancel.as_ref() {
        state.sync.stage.send_replace("cancelling");
        token.cancel();
    }
    response(Ok(()))
}

pub(super) async fn test(State(state): State<Arc<AppState>>) -> Response {
    if state.usage.is_legacy() {
        return response(Err("read_only"));
    }
    let Ok(app) = AppSettings::load_from_dir(&state.sync.data_dir) else {
        return response(Err("sync_storage_failed"));
    };
    if !valid_settings(&app.sync) {
        return response(Err("invalid_sync_settings"));
    }
    response(
        transport::test(&app.sync)
            .await
            .map_err(|err| transport_error(&err, &state.sync.shutdown)),
    )
}

pub(super) async fn put(
    State(state): State<Arc<AppState>>,
    Json(input): Json<SyncConfigInput>,
) -> Response {
    if state.usage.is_legacy() {
        return response(Err("read_only"));
    }
    let result = tokio::task::spawn_blocking(move || {
        let runtime = state.sync.state();
        if runtime.cancel.is_some() {
            return Err("sync_busy");
        }
        let path = &state.sync.data_dir;
        AppSettings::update_in_dir(path, |app| {
            input.apply(&mut app.sync).map_err(anyhow::Error::msg)
        })
        .map_err(|err| {
            if err.to_string() == "invalid_sync_settings" {
                "invalid_sync_settings"
            } else {
                "sync_storage_failed"
            }
        })?;
        state.usage.sync_updated();
        Ok(())
    })
    .await
    .unwrap_or(Err("sync_storage_failed"));
    response(result)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct PeerCoverage {
    pub status: &'static str,
    pub peer_total_tokens: i64,
    pub peer_timed_tokens: i64,
    pub aggregate_only_tokens: i64,
    pub has_unknown_cost: bool,
    pub peer_generation: u64,
}

impl PeerCoverage {
    pub(super) const fn complete(peer_generation: u64) -> Self {
        Self {
            status: "complete",
            peer_total_tokens: 0,
            peer_timed_tokens: 0,
            aggregate_only_tokens: 0,
            has_unknown_cost: false,
            peer_generation,
        }
    }
}

pub(super) struct PeerView {
    summaries: Arc<[Arc<Summary>]>,
    device: Option<String>,
    secret: String,
    peer_secrets: std::collections::HashMap<String, String>,
    hidden: Vec<String>,
    generation: u64,
}

impl PeerView {
    pub(super) fn load(
        cache: &PeerCache,
        data_dir: &Path,
        device: Option<&str>,
        hidden: Vec<String>,
        visibility: &crate::device_visibility::DeviceVisibility,
    ) -> Self {
        let settings = AppSettings::load_from_dir(data_dir)
            .unwrap_or_default()
            .sync;
        let peer_secrets = settings
            .session_peers
            .iter()
            .filter(|p| !p.token.trim().is_empty())
            .map(|p| (p.device.clone(), p.token.trim().to_owned()))
            .collect();
        Self {
            summaries: visibility.visible_summaries(),
            device: device.map(str::to_owned),
            secret: settings.workspace_secret,
            peer_secrets,
            hidden,
            generation: cache.generation(),
        }
    }

    fn secret_for(&self, peer: &Summary) -> &str {
        self.peer_secrets
            .get(&peer.device)
            .map(String::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or(self.secret.as_str())
    }

    pub(super) fn devices(&self) -> Vec<Value> {
        self.summaries
            .iter()
            .map(|peer| {
                json!({
                    "id": peer_id(peer),
                    "label": peer.device,
                    "kind": "peer",
                    "available": true,
                })
            })
            .collect()
    }

    fn selected(&self) -> impl Iterator<Item = &Summary> {
        self.summaries.iter().map(AsRef::as_ref).filter(|peer| {
            self.device.as_deref().is_some_and(|selection| {
                if selection == "all" {
                    return true;
                }
                let key = peer_id(peer);
                selection
                    .split(',')
                    .map(str::trim)
                    .any(|id| id == key || id.strip_prefix("peer:") == Some(peer.device.as_str()))
            })
        })
    }

    pub(super) fn has_selection(&self) -> bool {
        self.selected().next().is_some()
    }

    fn filter_for(&self, filter: &Filter, peer: &Summary) -> Filter {
        let id = peer_id(peer);
        let mut filter = filter.clone();
        if !filter.tool.is_empty() {
            return filter;
        }
        let mut excluded = Vec::new();
        for entry in &self.hidden {
            if let Some((Some(device), hidden_tool)) =
                crate::app_settings::split_device_tool_entry(entry)
                && (device == peer.device || device == id)
            {
                excluded.push((peer.device.clone(), hidden_tool.to_owned()));
            }
        }
        filter.excluded_device_tools = excluded;
        filter
    }

    pub(super) fn session_counts(&self, filter: &Filter) -> (BTreeMap<String, u64>, bool) {
        let mut seen: BTreeMap<String, std::collections::BTreeSet<(String, String)>> =
            BTreeMap::new();
        let mut complete = true;
        for peer in self.selected() {
            let filter = self.filter_for(filter, peer);
            if filter.empty {
                continue;
            }
            if peer.has_uncovered_daily_in_window(&filter) {
                complete = false;
            }
            for row in peer.timed_rows(&filter, self.secret_for(peer)) {
                if let Some(sid) = row.record.session.as_deref().filter(|s| !s.is_empty()) {
                    seen.entry(row.record.tool_key())
                        .or_default()
                        .insert((peer.device.clone(), sid.to_owned()));
                }
            }
        }
        let counts = seen
            .into_iter()
            .map(|(tool, set)| (tool, u64::try_from(set.len()).unwrap_or(0)))
            .collect();
        (counts, complete)
    }

    pub(super) fn tool_labels(&self) -> BTreeMap<String, String> {
        let mut labels = BTreeMap::new();
        for peer in self.selected() {
            for (tool_key, label) in peer.peer_tool_labels() {
                labels.entry(tool_key).or_insert(label);
            }
        }
        labels
    }

    pub(super) fn detail_records(
        &self,
        filter: &Filter,
        pricing: &PriceSettings,
    ) -> Vec<dm_store::PricedRecord> {
        let mut pricer = Pricer::new(pricing);
        let mut out = Vec::new();
        for peer in self.selected() {
            let filter = self.filter_for(filter, peer);
            if filter.empty {
                continue;
            }
            for mut row in peer.timed_rows(&filter, self.secret_for(peer)) {
                row.record.metadata.device = Some(peer.device.clone());
                let quote = quote(&mut pricer, &row);
                let total_tokens = row.record.tokens.total();
                out.push(dm_store::PricedRecord {
                    record: row.record,
                    quote,
                    total_tokens,
                });
            }
        }
        out
    }

    pub(super) fn aggregate(
        &self,
        filter: &Filter,
        pricing: &PriceSettings,
        usage: &mut Usage,
        timed: Option<&mut Vec<TimedPoint>>,
    ) -> PeerCoverage {
        let mut pricer = Pricer::new(pricing);
        let mut timed = timed;
        let want_timed = timed.is_some();
        let mut peer_total_tokens = 0_i64;
        let mut peer_timed_tokens = 0_i64;
        let mut aggregate_only_tokens = 0_i64;
        let mut has_unknown_cost = false;
        let mut uncovered_in_window = false;
        for peer in self.selected() {
            let filter = self.filter_for(filter, peer);
            if filter.empty {
                continue;
            }
            if want_timed && peer.has_uncovered_daily_in_window(&filter) {
                uncovered_in_window = true;
            }
            let secret = self.secret_for(peer);
            for row in peer.rows(&filter, secret) {
                let tok = row.record.tokens.total();
                peer_total_tokens = peer_total_tokens.saturating_add(tok);
                if !row.from_detail {
                    aggregate_only_tokens = aggregate_only_tokens.saturating_add(tok);
                }
                has_unknown_cost |= row.unknown_cost;
                usage.add_record_with_metrics(
                    &row.record,
                    &quote(&mut pricer, &row),
                    false,
                    row.speed,
                    row.ttft,
                );
            }
            for mut row in peer.workspace_rows(&filter, secret) {
                has_unknown_cost |= row.unknown_cost;
                if row.record.metadata.device.is_none() {
                    row.record.metadata.device = Some(peer.device.clone());
                }
                usage.add_workspace_record_with_metrics(
                    &row.record,
                    &quote(&mut pricer, &row),
                    row.speed,
                    row.ttft,
                );
            }
            if let Some(points) = timed.as_deref_mut() {
                for row in peer.timed_rows(&filter, secret) {
                    let tokens = row.record.tokens.total();
                    peer_timed_tokens = peer_timed_tokens.saturating_add(tokens);
                    let cost_cny = quote(&mut pricer, &row).cost_cny;
                    let input_total = row.record.tokens.input_other
                        + row.record.tokens.input_cache_read
                        + row.record.tokens.input_cache_creation;
                    let tool_key = row.record.tool_key();
                    points.push(TimedPoint {
                        time: row.record.time,
                        tool: row.record.tool,
                        tool_key,
                        model: row.record.model_resolved,
                        model_display: row.record.model_display,
                        tokens,
                        cost_cny,
                        perf: dm_store::PerfBucket::from_contributions(
                            row.speed,
                            row.ttft,
                            row.record.tokens.input_cache_read,
                            input_total,
                        ),
                        speed: row.speed,
                        ttft_ms: row.ttft.map(|(ms, _, _)| ms),
                        cache_read: row.record.tokens.input_cache_read.max(0),
                        cache_write: row.record.tokens.input_cache_creation.max(0),
                        input_other: row.record.tokens.input_other.max(0),
                    });
                }
            }
        }
        let status = if want_timed && (aggregate_only_tokens > 0 || uncovered_in_window) {
            if peer_timed_tokens == 0 {
                "aggregate_only"
            } else {
                "partial_requests"
            }
        } else {
            "complete"
        };
        PeerCoverage {
            status,
            peer_total_tokens,
            peer_timed_tokens,
            aggregate_only_tokens,
            has_unknown_cost,
            peer_generation: self.generation,
        }
    }

    /// Stream cached remote request timestamps within `filter` without accumulating a combined vector.
    pub(super) fn stream_timed_totals(
        &self,
        filter: &Filter,
        pricing: &PriceSettings,
        mut visit: impl FnMut(i64, &str, i64, f64),
    ) {
        let mut pricer = Pricer::new(pricing);
        for peer in self.selected() {
            let scoped = self.filter_for(filter, peer);
            if scoped.empty {
                continue;
            }
            let secret = self.secret_for(peer);
            for row in peer.timed_rows(&scoped, secret) {
                let tokens = row.record.tokens.total();
                let cost_cny = quote(&mut pricer, &row).cost_cny;
                visit(row.record.time, &row.record.day, tokens, cost_cny);
            }
        }
    }
}

fn quote(pricer: &mut Pricer<'_>, row: &PeerRow) -> Quote {
    if row.record.model == "unknown"
        && row.record.native_id.is_none()
        && !row.record.workspace_key.is_empty()
    {
        return Quote {
            cost_cny: row.cost_cny.unwrap_or_default(),
            cache_saved_cny: 0.0,
            price_id: String::new(),
            cost_estimated: row.unknown_cost,
            unpriced_requests: row.unpriced_requests,
        };
    }
    let mut quote = pricer.quote(&row.record);
    // Do not adopt a peer's cost when this device has no price for the model;
    // older peers may still send a fallback-priced amount.
    if quote.unpriced_requests == 0
        && let Some(cost_cny) = row.cost_cny
    {
        quote.cost_cny = cost_cny;
    }
    quote
}
