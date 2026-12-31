use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};
use std::time::Duration;

use anyhow::{Context, Result};
use axum::Json;
use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use chrono::Utc;
use dm_collect::{Collector, Locations, SOURCES, SourceUnavailable};
use dm_core::{PriceSettings, SourceDelta, Tool};
use dm_store::{Reader, Writer};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::{mpsc as async_mpsc, watch};
use tokio::time::{MissedTickBehavior, interval};
use tokio_util::sync::CancellationToken;

use super::app_settings::{AppSettings, AppSettingsPatch};
use super::sync::{PeerCache, Summary};
use super::ui_settings::UiSettings;
use super::usage_cache::UsageCache;
use super::usage_paths::{Settings, env_path, probe_wsl_distros};
use super::usage_query::{InvalidQuery, LocalUsage, SessionPreviewQuery, SessionQuery, UsageQuery};
use super::watcher;

const POLLED_TOOL_INTERVAL: Duration = Duration::from_secs(10);

pub(super) enum WorkerCommand {
    Refresh,
    ReloadSources {
        sources: BTreeMap<Tool, Locations>,
        fallback_interval_sec: u64,
    },
}

pub(super) struct Options {
    pub data_dir: PathBuf,
    pub sources: BTreeMap<Tool, Locations>,
    pub legacy_db: Option<PathBuf>,
    pub pricing: Option<PathBuf>,
    pub include_wsl: bool,
    pub wsl_distros: Vec<String>,
    pub skip_synced_distros: bool,
    pub scan_interval_sec: u64,
    pub path_settings: Option<Settings>,
}

impl Options {
    pub fn from_env() -> Result<Self> {
        let settings = Settings::load()?;
        let app = AppSettings::load_from_dir(&settings.data_dir).unwrap_or_default();
        let include_wsl = app.include_wsl.unwrap_or(settings.include_wsl);
        let wsl_distros = app.wsl_distros.clone();
        let skip_synced_distros = app.skip_synced_distros;
        let scan_interval_sec = app.scan_interval_sec;
        let legacy_db = env_path("DORAMONITOR_REWRITE_LEGACY_DB");
        let sources = if legacy_db.is_some() {
            BTreeMap::new()
        } else {
            let peers = PeerCache::open(&settings.data_dir).snapshot(&app.sync);
            settings.sources_with_wsl(include_wsl, &wsl_distros, skip_synced_distros, &peers)
        };
        Ok(Self {
            pricing: Some(settings.pricing.clone()),
            data_dir: settings.data_dir.clone(),
            sources,
            legacy_db,
            include_wsl,
            wsl_distros,
            skip_synced_distros,
            scan_interval_sec,
            path_settings: Some(settings),
        })
    }
}

#[derive(Clone)]
pub(super) struct SettingsSnapshot {
    pub data_dir: PathBuf,
    pub pricing_file: Option<PathBuf>,
    pub include_wsl: bool,
    pub wsl_distros: Vec<String>,
    pub skip_synced_distros: bool,
    pub scan_interval_sec: u64,
    pub source_roots: BTreeMap<Tool, Vec<String>>,
    pub path_settings: Option<Settings>,
}

#[derive(Clone)]
pub(super) struct UsageState {
    query: LocalUsage,
    status: watch::Sender<Status>,
    events_tx: tokio::sync::broadcast::Sender<(&'static str, String)>,
    cmd_tx: Option<async_mpsc::UnboundedSender<WorkerCommand>>,
    settings: Arc<RwLock<SettingsSnapshot>>,
    legacy: bool,
}

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Status {
    pub revision: String,
    pub scanned_at: Option<String>,
    tools: BTreeMap<Tool, &'static str>,
}

impl UsageState {
    pub fn initialize(mut options: Options) -> Result<(Self, Option<Worker>)> {
        let status = watch::Sender::new(Status {
            revision: format!("{}:0", Utc::now().timestamp_millis()),
            tools: SOURCES
                .iter()
                .map(|source| (source.tool, "pending"))
                .collect(),
            ..Status::default()
        });
        let source_roots = format_source_roots(&options.sources);
        let settings = Arc::new(RwLock::new(SettingsSnapshot {
            data_dir: options.data_dir.clone(),
            pricing_file: options.pricing.clone(),
            include_wsl: options.include_wsl,
            wsl_distros: options.wsl_distros.clone(),
            skip_synced_distros: options.skip_synced_distros,
            scan_interval_sec: options.scan_interval_sec.clamp(15, 3600),
            source_roots,
            path_settings: options.path_settings.clone(),
        }));
        let (events_tx, _) = tokio::sync::broadcast::channel(64);
        if let Some(path) = options.legacy_db {
            let reader = Reader::legacy(path)
                .context("could not open the legacy usage database read-only")?;
            let cache = Arc::new(UsageCache::new());
            return Ok((
                Self {
                    query: LocalUsage::with_cache(
                        reader,
                        options.pricing,
                        Some(options.data_dir),
                        cache,
                    ),
                    status,
                    events_tx,
                    cmd_tx: None,
                    settings,
                    legacy: true,
                },
                None,
            ));
        }
        let (writer, reader) =
            Writer::open(&options.data_dir).context("could not open the rewrite usage database")?;
        let collectors = build_collectors(&writer, &mut options.sources)?;
        let cache = Arc::new(UsageCache::new());
        let (cmd_tx, cmd_rx) = async_mpsc::unbounded_channel();
        let worker = Worker {
            writer,
            collectors,
            cache: Arc::clone(&cache),
            cmd_rx,
            fallback_interval_sec: options.scan_interval_sec.clamp(15, 3600),
        };
        Ok((
            Self {
                query: LocalUsage::with_cache(
                    reader,
                    options.pricing,
                    Some(options.data_dir),
                    cache,
                ),
                status,
                events_tx,
                cmd_tx: Some(cmd_tx),
                settings,
                legacy: false,
            },
            Some(worker),
        ))
    }

    pub fn status(&self) -> Status {
        self.status.borrow().clone()
    }

    pub fn subscribe(&self) -> watch::Receiver<Status> {
        self.status.subscribe()
    }

    pub fn subscribe_events(&self) -> tokio::sync::broadcast::Receiver<(&'static str, String)> {
        self.events_tx.subscribe()
    }

    pub(crate) fn emit_event(&self, event: &'static str, payload: String) {
        let _ = self.events_tx.send((event, payload));
    }

    pub fn sender(&self) -> watch::Sender<Status> {
        self.status.clone()
    }

    pub(super) fn sync_updated(&self) {
        self.refresh_wsl_sources_if_needed();
        self.notify_sync_updated(false);
    }

    pub(super) fn notify_sync_updated(&self, device_state_changed: bool) {
        self.query.invalidate_cache();
        let rev = format!(
            "sync:{}",
            Utc::now().timestamp_nanos_opt().unwrap_or_default()
        );
        self.status.send_modify(|status| {
            status.revision.clone_from(&rev);
        });
        self.emit_event(
            "sync-updated",
            json!({ "revision": rev, "deviceStateChanged": device_state_changed }).to_string(),
        );
    }

    pub(super) fn refresh_wsl_sources_if_needed(&self) {
        if self.legacy {
            return;
        }
        let snap = self.snapshot();
        if !snap.include_wsl || !snap.skip_synced_distros {
            return;
        }
        let Some(path_settings) = snap.path_settings.as_ref() else {
            return;
        };
        let peers = self.peer_snapshot(&snap.data_dir);
        let new_sources = path_settings.sources_with_wsl(
            snap.include_wsl,
            &snap.wsl_distros,
            snap.skip_synced_distros,
            &peers,
        );
        let updated_roots = format_source_roots(&new_sources);
        if updated_roots == snap.source_roots {
            return;
        }
        if let Some(tx) = self.cmd_tx.as_ref() {
            let _ = tx.send(WorkerCommand::ReloadSources {
                sources: new_sources,
                fallback_interval_sec: snap.scan_interval_sec,
            });
        }
        if let Ok(mut guard) = self.settings.write() {
            guard.source_roots = updated_roots;
        }
        self.query.invalidate_cache();
    }

    fn peer_snapshot(&self, data_dir: &Path) -> Arc<[Arc<Summary>]> {
        let app = AppSettings::load_from_dir(data_dir).unwrap_or_default();
        self.query
            .peer_cache()
            .map_or_else(Arc::default, |cache| cache.snapshot(&app.sync))
    }

    pub fn command_sender(&self) -> Option<async_mpsc::UnboundedSender<WorkerCommand>> {
        self.cmd_tx.clone()
    }

    /// Trigger an immediate incremental usage scan and wait briefly for it to complete.
    pub async fn trigger_refresh_and_wait(&self, timeout: Duration) {
        let Some(tx) = self.cmd_tx.as_ref() else {
            return;
        };
        let mut rx = self.status.subscribe();
        let before = rx.borrow().scanned_at.clone();
        if tx.send(WorkerCommand::Refresh).is_err() {
            return;
        }
        let _ = tokio::time::timeout(timeout, async {
            while rx.changed().await.is_ok() {
                if rx.borrow().scanned_at != before {
                    break;
                }
            }
        })
        .await;
    }

    pub fn snapshot(&self) -> SettingsSnapshot {
        self.settings
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }

    pub fn query(&self) -> &LocalUsage {
        &self.query
    }

    pub const fn is_legacy(&self) -> bool {
        self.legacy
    }
}

fn format_source_roots(sources: &BTreeMap<Tool, Locations>) -> BTreeMap<Tool, Vec<String>> {
    sources
        .iter()
        .map(|(tool, loc)| {
            (
                *tool,
                loc.homes
                    .iter()
                    .map(|path| path.display().to_string())
                    .collect(),
            )
        })
        .collect()
}

fn build_collectors(
    writer: &Writer,
    sources: &mut BTreeMap<Tool, Locations>,
) -> Result<Vec<(Tool, Collector)>> {
    let mut collectors = Vec::new();
    for source in SOURCES {
        let locations = sources
            .remove(&source.tool)
            .context("source directory was not configured")?;
        let mut collector = Collector::with_locations(source, locations);
        match writer.load_checkpoint(source.tool) {
            Ok(Some(checkpoint)) => {
                if let Err(error) = collector.restore_checkpoint(checkpoint) {
                    eprintln!("{} usage cache will be rebuilt: {error}", source.tool.id());
                }
            }
            Ok(None) => {}
            Err(error) => eprintln!(
                "{} usage cache could not be read: {error}",
                source.tool.id()
            ),
        }
        collectors.push((source.tool, collector));
    }
    Ok(collectors)
}

pub(super) struct Worker {
    writer: Writer,
    collectors: Vec<(Tool, Collector)>,
    cache: Arc<UsageCache>,
    cmd_rx: async_mpsc::UnboundedReceiver<WorkerCommand>,
    fallback_interval_sec: u64,
}

enum ToolWork {
    Full,
    Paths(Vec<PathBuf>),
}

impl Worker {
    pub async fn run(mut self, shutdown: CancellationToken, status: watch::Sender<Status>) {
        let run_id = Utc::now().timestamp_millis();
        let mut revision = 0_u64;

        let mut watcher_handle = spawn_watcher(&self.collectors, &shutdown);
        let mut polled_tools = std::mem::take(&mut watcher_handle.polled_tools);

        let mut fallback_timer = interval(Duration::from_secs(self.fallback_interval_sec));
        fallback_timer.set_missed_tick_behavior(MissedTickBehavior::Skip);
        let mut polled_timer = interval(POLLED_TOOL_INTERVAL);
        polled_timer.set_missed_tick_behavior(MissedTickBehavior::Skip);
        // Consume the immediate first tick on polled_timer; initial full sweep runs immediately.
        polled_timer.tick().await;

        let mut first_sweep = true;
        loop {
            let plan: BTreeMap<Tool, ToolWork> = if first_sweep {
                first_sweep = false;
                // Consume the immediate first tick on fallback_timer.
                fallback_timer.tick().await;
                self.collectors
                    .iter()
                    .map(|(tool, _)| (*tool, ToolWork::Full))
                    .collect()
            } else {
                tokio::select! {
                    biased;
                    () = shutdown.cancelled() => break,
                    Some(batch) = watcher_handle.receiver.recv() => {
                        let mut plan = BTreeMap::new();
                        for tool in batch.full_scan {
                            plan.insert(tool, ToolWork::Full);
                        }
                        for (tool, paths) in batch.dirty_paths {
                            plan.entry(tool).or_insert(ToolWork::Paths(paths));
                        }
                        plan
                    }
                    Some(cmd) = self.cmd_rx.recv() => {
                        let latest_cmd = self.drain_commands(cmd);
                        if let WorkerCommand::ReloadSources {
                            sources,
                            fallback_interval_sec,
                        } = latest_cmd
                        {
                            let old_watcher = watcher_handle;
                            let _ = tokio::task::spawn_blocking(move || old_watcher.stop()).await;
                            self.reload_sources(sources, fallback_interval_sec);
                            watcher_handle = spawn_watcher(&self.collectors, &shutdown);
                            polled_tools = std::mem::take(&mut watcher_handle.polled_tools);
                            fallback_timer = interval(Duration::from_secs(self.fallback_interval_sec));
                            fallback_timer.set_missed_tick_behavior(MissedTickBehavior::Skip);
                            fallback_timer.tick().await;
                        }
                        self.full_plan()
                    }
                    _ = polled_timer.tick(), if !polled_tools.is_empty() => {
                        polled_tools
                            .iter()
                            .copied()
                            .map(|tool| (tool, ToolWork::Full))
                            .collect()
                    }
                    _ = fallback_timer.tick() => self.full_plan()
                }
            };

            if plan.is_empty() || shutdown.is_cancelled() {
                continue;
            }

            let stop = shutdown.clone();
            let work = tokio::task::spawn_blocking(move || {
                let (changed, tools) = self.execute_plan(&plan, &stop);
                (self, changed, tools)
            })
            .await;

            let Ok((completed, changed, tools)) = work else {
                status.send_modify(|value| {
                    value.tools = SOURCES
                        .iter()
                        .map(|source| (source.tool, "error"))
                        .collect();
                });
                break;
            };
            self = completed;
            if changed {
                self.cache.invalidate();
            }
            status.send_modify(|value| {
                if changed {
                    revision += 1;
                    value.revision = format!("{run_id}:{revision}");
                }
                value.scanned_at = Some(Utc::now().to_rfc3339());
                value.tools.extend(tools);
            });
        }
        let _ = tokio::task::spawn_blocking(move || watcher_handle.stop()).await;
    }

    fn full_plan(&self) -> BTreeMap<Tool, ToolWork> {
        self.collectors
            .iter()
            .map(|(tool, _)| (*tool, ToolWork::Full))
            .collect()
    }

    fn drain_commands(&mut self, initial: WorkerCommand) -> WorkerCommand {
        let mut latest = initial;
        while let Ok(next_cmd) = self.cmd_rx.try_recv() {
            if matches!(next_cmd, WorkerCommand::ReloadSources { .. }) {
                latest = next_cmd;
            }
        }
        latest
    }

    fn reload_sources(
        &mut self,
        mut sources: BTreeMap<Tool, Locations>,
        fallback_interval_sec: u64,
    ) {
        match build_collectors(&self.writer, &mut sources) {
            Ok(new_collectors) => {
                self.collectors = new_collectors;
            }
            Err(error) => {
                eprintln!("could not reload collectors: {error}");
            }
        }
        self.fallback_interval_sec = fallback_interval_sec.clamp(15, 3600);
    }

    fn execute_plan(
        &mut self,
        plan: &BTreeMap<Tool, ToolWork>,
        stop: &CancellationToken,
    ) -> (bool, BTreeMap<Tool, &'static str>) {
        // Phase A: discover and parse targeted tools in parallel (zero DB access).
        let scanned: Vec<(usize, Tool, Result<Option<SourceDelta>>)> =
            std::thread::scope(|scope| {
                let mut handles = Vec::new();
                for (index, (tool, collector)) in self.collectors.iter_mut().enumerate() {
                    let Some(work) = plan.get(tool) else {
                        continue;
                    };
                    let tool = *tool;
                    handles.push(scope.spawn(move || {
                        if stop.is_cancelled() {
                            return (index, tool, Ok(None));
                        }
                        let result = match work {
                            ToolWork::Full => collector.scan_delta(),
                            ToolWork::Paths(paths) => collector.scan_paths_delta(paths),
                        };
                        (index, tool, result)
                    }));
                }
                handles
                    .into_iter()
                    .map(|handle| {
                        handle.join().unwrap_or_else(|_| {
                            (
                                usize::MAX,
                                Tool::Codex,
                                Err(anyhow::anyhow!("scanner thread panicked")),
                            )
                        })
                    })
                    .collect()
            });

        // Phase B: serialize SQLite commits on the single writer thread.
        let mut changed = false;
        let mut tools = BTreeMap::new();
        for (index, tool, result) in scanned {
            if stop.is_cancelled() || index >= self.collectors.len() {
                break;
            }
            let commit_result = result.and_then(|delta| {
                if let Some(delta) = delta {
                    let outcome = self.writer.apply_delta(&delta)?;
                    changed |= outcome.changed;
                    self.collectors[index].1.commit();
                    // If a removed/replaced winner had duplicate runner-ups, rescan only those files.
                    if !outcome.rescan_paths.is_empty() {
                        if let Some(followup) = self.collectors[index]
                            .1
                            .force_rescan_paths_delta(&outcome.rescan_paths)?
                        {
                            let followup_outcome = self.writer.apply_delta(&followup)?;
                            changed |= followup_outcome.changed;
                            self.collectors[index].1.commit();
                        }
                    }
                }
                Ok(())
            });
            let state = match commit_result {
                Ok(()) => "ready",
                Err(error) if error.is::<SourceUnavailable>() => "unavailable",
                Err(error) => {
                    eprintln!("{} usage scan failed: {error}", tool.id());
                    "error"
                }
            };
            tools.insert(tool, state);
        }
        if !stop.is_cancelled() {
            if let Ok(links_changed) = self.writer.refresh_desktop_host_links() {
                changed |= links_changed;
            }
        }
        (changed, tools)
    }
}

fn spawn_watcher(
    collectors: &[(Tool, Collector)],
    shutdown: &CancellationToken,
) -> watcher::WatcherHandle {
    let watch_roots: Vec<(Tool, Vec<PathBuf>)> = collectors
        .iter()
        .map(|(tool, collector)| (*tool, collector.watch_roots()))
        .collect();
    watcher::spawn(watch_roots, shutdown)
}

pub(super) async fn meta(State(state): State<Arc<super::routes::AppState>>) -> Json<Value> {
    let usage = &state.usage;
    let status = usage.status();
    let query = usage.query.clone();
    let data_dir = usage.snapshot().data_dir;
    let (fx_rate, session_counts, hidden_tools, devices, kettu_labels, peer_kettu_keys) =
        tokio::task::spawn_blocking(move || {
            let (fx, sessions, hidden) = query.meta_details()?;
            let devices = query.devices();
            let mut labels = crate::usage_paths::kettu_agent_labels();
            let mut peer_keys = std::collections::BTreeSet::new();
            if let Some(cache) = query.peer_cache() {
                let app = AppSettings::load_from_dir(&data_dir).unwrap_or_default();
                for peer in cache.snapshot(&app.sync).iter() {
                    for (slug, label) in peer.peer_tool_labels() {
                        labels.entry(slug).or_insert(label);
                    }
                    for key in peer.peer_kettu_tool_keys() {
                        peer_keys.insert(key);
                    }
                }
            }
            Ok::<_, anyhow::Error>((fx, sessions, hidden, devices, labels, peer_keys))
        })
        .await
        .ok()
        .and_then(Result::ok)
        .unwrap_or_else(|| {
            (
                6.67,
                BTreeMap::new(),
                Vec::new(),
                vec![json!({"id": "local", "label": "Local"})],
                BTreeMap::new(),
                std::collections::BTreeSet::new(),
            )
        });
    let session_total: u64 = session_counts.values().copied().sum();
    let sessions_by_tool: BTreeMap<String, u64> = session_counts.clone();
    let mut tools: Vec<Value> = SOURCES
        .iter()
        .map(|source| {
            let tool = source.tool;
            json!({
                "id": tool.id(),
                "tool": tool.id(),
                "label": tool.label(),
                "status": if usage.legacy { "read-only" } else { status.tools.get(&tool).copied().unwrap_or("pending") },
                "sessions": session_counts.get(tool.id()).copied().unwrap_or(0),
            })
        })
        .collect();
    let mut extra_keys: std::collections::BTreeSet<String> =
        crate::usage_paths::kettu_tool_keys_from_roots(&usage.snapshot().source_roots)
            .into_iter()
            .map(|(_, key)| key)
            .collect();
    extra_keys.extend(peer_kettu_keys);
    for key in session_counts.keys() {
        if key.contains(dm_core::KETTU_TOOL_SEPARATOR) {
            extra_keys.insert(key.clone());
        }
    }
    for key in extra_keys {
        if let Some((base, _)) = dm_core::parse_tool_key(&key) {
            tools.push(json!({
                "id": key,
                "tool": key,
                "label": crate::usage_paths::display_tool_label(&key, &kettu_labels),
                "status": if usage.legacy { "read-only" } else { status.tools.get(&base).copied().unwrap_or("pending") },
                "sessions": session_counts.get(&key).copied().unwrap_or(0),
            }));
        }
    }
    Json(json!({
        "storeEnabled": true,
        "readOnly": usage.legacy,
        "scannedAt": status.scanned_at,
        "revision": status.revision,
        "fxRate": fx_rate,
        "hiddenTools": hidden_tools,
        "sessions": {
            "total": session_total,
            "byTool": sessions_by_tool,
        },
        "tools": tools,
        "devices": devices,
    }))
}

pub(super) async fn refresh(State(state): State<Arc<super::routes::AppState>>) -> Response {
    if state.usage.is_legacy() {
        return failure(StatusCode::FORBIDDEN, "read_only");
    }
    let queued = state
        .usage
        .cmd_tx
        .as_ref()
        .is_some_and(|tx| tx.send(WorkerCommand::Refresh).is_ok());
    state.remote_node.wake_summary_sync();
    Json(json!({ "ok": true, "queued": queued })).into_response()
}

pub(super) async fn query(
    State(state): State<Arc<super::routes::AppState>>,
    Query(params): Query<UsageQuery>,
) -> Response {
    let query = state.usage.query.clone();
    blocking(move || query.shared_summary(&params)).await
}

pub(super) async fn records(
    State(state): State<Arc<super::routes::AppState>>,
    Query(params): Query<UsageQuery>,
) -> Response {
    let query = state.usage.query.clone();
    blocking(move || query.records(&params)).await
}

pub(super) async fn sessions(
    State(state): State<Arc<super::routes::AppState>>,
    Query(params): Query<SessionQuery>,
) -> Response {
    let query = state.usage.query.clone();
    blocking(move || query.sessions(&params)).await
}

pub(super) async fn session_preview(
    State(state): State<Arc<super::routes::AppState>>,
    Query(params): Query<SessionPreviewQuery>,
) -> Response {
    let query = state.usage.query.clone();
    blocking(move || query.session_preview(&params)).await
}

pub(super) async fn wsl_distros_get(State(state): State<Arc<super::routes::AppState>>) -> Response {
    let snap = state.usage.snapshot();
    let usage = state.usage.clone();
    blocking(move || {
        let peers = usage.peer_snapshot(&snap.data_dir);
        let mut distros = probe_wsl_distros(&peers);
        if let Ok(app) = AppSettings::load_from_dir(&snap.data_dir) {
            let names: Vec<String> = distros.iter().map(|d| d.name.clone()).collect();
            for peer in &app.sync.session_peers {
                if let Some(matched) = crate::remote_node::detect_wsl_distro_for_peer(
                    &peer.device,
                    &peer.base_url,
                    &names,
                ) {
                    if let Some(info) = distros
                        .iter_mut()
                        .find(|d| d.name.eq_ignore_ascii_case(&matched))
                    {
                        if info.covered_by_peer_label.is_none() {
                            info.covered_by_peer_label = Some(peer.device.clone());
                        }
                        if info.covered_by_peer.is_none() {
                            info.covered_by_peer = Some(format!("peer:{}", peer.device));
                        }
                    }
                }
            }
        }
        Ok(json!({
            "supported": cfg!(windows),
            "includeWsl": snap.include_wsl,
            "skipSyncedDistros": snap.skip_synced_distros,
            "selectedDistros": snap.wsl_distros,
            "distros": distros,
        }))
    })
    .await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct WslSettingsPayload {
    pub include_wsl: bool,
    #[serde(default)]
    pub wsl_distros: Option<Vec<String>>,
    #[serde(default)]
    pub skip_synced_distros: Option<bool>,
}

pub(super) async fn wsl_settings_put(
    State(state): State<Arc<super::routes::AppState>>,
    Json(payload): Json<WslSettingsPayload>,
) -> Response {
    if state.usage.legacy {
        return failure(StatusCode::FORBIDDEN, "read_only");
    }
    let patch = AppSettingsPatch {
        include_wsl: Some(payload.include_wsl),
        wsl_distros: payload.wsl_distros,
        skip_synced_distros: payload.skip_synced_distros,
        ..AppSettingsPatch::default()
    };
    apply_app_settings_patch(state, patch).await
}

pub(super) async fn app_settings_put(
    State(state): State<Arc<super::routes::AppState>>,
    Json(patch): Json<AppSettingsPatch>,
) -> Response {
    if state.usage.legacy {
        return failure(StatusCode::FORBIDDEN, "read_only");
    }
    if !patch.has_valid_quota_account() {
        return failure(StatusCode::BAD_REQUEST, "invalid_quota_account");
    }
    apply_app_settings_patch(state, patch).await
}

async fn apply_app_settings_patch(
    state: Arc<super::routes::AppState>,
    patch: AppSettingsPatch,
) -> Response {
    let invalidate_quota = patch.aliyun_quota.is_some()
        || patch.clear_aliyun_quota == Some(true)
        || patch.kimi_api_key.is_some()
        || patch.clear_kimi_api_key == Some(true)
        || patch.kimi_quota_account.is_some()
        || patch.remove_kimi_quota_account.is_some()
        || patch.codex_quota_oauth.is_some()
        || patch.enable_agy_cli_quota.is_some();
    let usage = state.usage.clone();
    let quota = state.quota.clone();
    blocking(move || {
        let snap = usage.snapshot();
        let app = AppSettings::update_in_dir(&snap.data_dir, |app| {
            app.apply_patch(patch);
            Ok(())
        })?;
        if invalidate_quota {
            quota.invalidate_cache();
        }

        let next_wsl = app.include_wsl.unwrap_or(snap.include_wsl);
        let next_distros = app.wsl_distros.clone();
        let next_skip_synced = app.skip_synced_distros;
        let next_interval = app.scan_interval_sec;
        let needs_reload = next_wsl != snap.include_wsl
            || next_distros != snap.wsl_distros
            || next_skip_synced != snap.skip_synced_distros
            || next_interval != snap.scan_interval_sec;

        let mut updated_roots = snap.source_roots.clone();
        if needs_reload {
            if let Some(path_settings) = snap.path_settings.as_ref() {
                let peers = usage.peer_snapshot(&snap.data_dir);
                let new_sources = path_settings.sources_with_wsl(
                    next_wsl,
                    &next_distros,
                    next_skip_synced,
                    &peers,
                );
                updated_roots = format_source_roots(&new_sources);
                if let Some(tx) = usage.cmd_tx.as_ref() {
                    let _ = tx.send(WorkerCommand::ReloadSources {
                        sources: new_sources,
                        fallback_interval_sec: next_interval,
                    });
                }
            }
            if let Ok(mut guard) = usage.settings.write() {
                guard.include_wsl = next_wsl;
                guard.wsl_distros.clone_from(&next_distros);
                guard.skip_synced_distros = next_skip_synced;
                guard.scan_interval_sec = next_interval;
                guard.source_roots.clone_from(&updated_roots);
            }
        }

        usage.query.invalidate_cache();
        let sources = serialize_sources(&updated_roots, &usage.query, &app);
        Ok(json!({
            "ok": true,
            "reloaded": needs_reload,
            "app": app.redacted_json(next_wsl),
            "sources": sources,
        }))
    })
    .await
}

fn serialize_sources(
    roots: &BTreeMap<Tool, Vec<String>>,
    query: &LocalUsage,
    app: &AppSettings,
) -> Vec<Value> {
    let crate::usage_paths::SplitSourceRoots {
        native: native_roots,
        sandboxes: sandbox_roots,
    } = crate::usage_paths::split_source_roots_by_kettu(roots);
    let mut kettu_labels = crate::usage_paths::kettu_agent_labels();
    let mut extra_kettu_keys = std::collections::BTreeSet::new();
    if let Some(cache) = query.peer_cache() {
        for peer in cache.snapshot(&app.sync).iter() {
            for (slug, label) in peer.peer_tool_labels() {
                kettu_labels.entry(slug).or_insert(label);
            }
            for key in peer.peer_kettu_tool_keys() {
                extra_kettu_keys.insert(key);
            }
        }
    }
    for key in sandbox_roots.keys() {
        extra_kettu_keys.insert(key.clone());
    }
    for entry in &app.hidden_tools {
        if let Some((_, tool)) = crate::app_settings::split_device_tool_entry(entry)
            && tool.contains(dm_core::KETTU_TOOL_SEPARATOR)
        {
            extra_kettu_keys.insert(tool.to_owned());
        }
    }

    let mut out: Vec<Value> = SOURCES
        .iter()
        .map(|source| {
            let list = native_roots.get(&source.tool).cloned().unwrap_or_default();
            let installed = list.iter().any(|p| Path::new(p).exists());
            json!({
                "id": source.tool.id(),
                "label": source.tool.label(),
                "overrideEnv": source.override_env,
                "roots": list,
                "installed": installed,
            })
        })
        .collect();
    for key in extra_kettu_keys {
        let list = sandbox_roots
            .get(&key)
            .map(|(_, paths)| paths.clone())
            .unwrap_or_default();
        let installed = list.iter().any(|p| Path::new(p).exists());
        out.push(json!({
            "id": key,
            "label": crate::usage_paths::display_tool_label(&key, &kettu_labels),
            "overrideEnv": "",
            "roots": list,
            "installed": installed,
        }));
    }
    out
}

pub(super) async fn settings_get(State(state): State<Arc<super::routes::AppState>>) -> Response {
    let query = state.usage.query.clone();
    let snap = state.usage.snapshot();
    let read_only = state.usage.legacy;
    blocking(move || {
        let pricing = query.current_pricing()?;
        let app = AppSettings::load_from_dir(&snap.data_dir).unwrap_or_default();
        let sources = serialize_sources(&snap.source_roots, &query, &app);
        Ok(json!({
            "dataDir": snap.data_dir.display().to_string(),
            "pricingFile": snap.pricing_file.as_ref().map(|p| p.display().to_string()),
            "readOnly": read_only,
            "includeWsl": snap.include_wsl,
            "wslDistros": snap.wsl_distros,
            "skipSyncedDistros": snap.skip_synced_distros,
            "scanIntervalSec": snap.scan_interval_sec,
            "fxRate": pricing.effective_fx_rate(),
            "customPrices": pricing.custom_prices,
            "modelAliases": pricing.model_aliases,
            "hiddenTools": app.hidden_tools,
            "workspaceAliases": app.workspace_aliases,
            "app": app.redacted_json(snap.include_wsl),
            "catalog": dm_core::catalog_entries(),
            "sources": sources,
        }))
    })
    .await
}

pub(super) async fn ui_settings_put(
    State(state): State<Arc<super::routes::AppState>>,
    Json(payload): Json<UiSettings>,
) -> Response {
    if state.usage.legacy {
        return failure(StatusCode::FORBIDDEN, "read_only");
    }
    let query = state.usage.query.clone();
    let data_dir = state.usage.snapshot().data_dir;
    blocking(move || query.save_ui_settings(&data_dir, &payload)).await
}

pub(super) async fn workspace_aliases_get(
    State(state): State<Arc<super::routes::AppState>>,
) -> Response {
    let data_dir = state.usage.snapshot().data_dir;
    blocking(move || {
        let ui = UiSettings::load_from_dir(&data_dir).unwrap_or_default();
        Ok(json!({ "aliases": ui.workspace_aliases }))
    })
    .await
}

pub(super) async fn workspace_aliases_put(
    State(state): State<Arc<super::routes::AppState>>,
    Json(aliases): Json<BTreeMap<String, String>>,
) -> Response {
    if state.usage.legacy {
        return failure(StatusCode::FORBIDDEN, "read_only");
    }
    let query = state.usage.query.clone();
    let data_dir = state.usage.snapshot().data_dir;
    blocking(move || {
        let mut ui = UiSettings::load_from_dir(&data_dir).unwrap_or_default();
        ui.workspace_aliases = aliases;
        query.save_ui_settings(&data_dir, &ui)
    })
    .await
}

pub(super) async fn pricing_put(
    State(state): State<Arc<super::routes::AppState>>,
    Json(payload): Json<PriceSettings>,
) -> Response {
    if state.usage.legacy {
        return failure(StatusCode::FORBIDDEN, "read_only");
    }
    let query = state.usage.query.clone();
    let pricing_file = state.usage.snapshot().pricing_file;
    blocking(move || {
        let Some(path) = pricing_file else {
            return Err(InvalidQuery("pricing_not_configured").into());
        };
        query.save_pricing(&path, &payload)
    })
    .await
}

async fn blocking<T: serde::Serialize + Send + 'static>(
    run: impl FnOnce() -> Result<T> + Send + 'static,
) -> Response {
    // Serialize large usage pages on the blocking pool as well as querying
    // them, so chart and session payloads do not stall async network tasks.
    match tokio::task::spawn_blocking(move || run().map(|body| Json(body).into_response())).await {
        Ok(Ok(response)) => response,
        Ok(Err(error)) if error.is::<InvalidQuery>() => {
            let code = error
                .downcast_ref::<InvalidQuery>()
                .expect("matched query error")
                .0;
            failure(StatusCode::BAD_REQUEST, code)
        }
        Ok(Err(error)) => {
            eprintln!("usage query failed: {error}");
            failure(StatusCode::INTERNAL_SERVER_ERROR, "usage_unavailable")
        }
        Err(error) => {
            eprintln!("usage query task failed: {error}");
            failure(StatusCode::INTERNAL_SERVER_ERROR, "usage_unavailable")
        }
    }
}

fn failure(status: StatusCode, code: &'static str) -> Response {
    (status, Json(json!({ "error": code }))).into_response()
}
