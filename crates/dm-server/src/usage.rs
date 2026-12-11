use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;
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
use serde::Serialize;
use serde_json::{Value, json};
use tokio::sync::{mpsc as async_mpsc, watch};
use tokio::time::{MissedTickBehavior, interval};
use tokio_util::sync::CancellationToken;

use super::ui_settings::UiSettings;
use super::usage_cache::UsageCache;
use super::usage_paths::{Settings, env_path};
use super::usage_query::{InvalidQuery, LocalUsage, SessionPreviewQuery, SessionQuery, UsageQuery};
use super::watcher;

const FALLBACK_FULL_INTERVAL: Duration = Duration::from_secs(300);
const POLLED_TOOL_INTERVAL: Duration = Duration::from_secs(30);

pub(super) struct Options {
    pub data_dir: PathBuf,
    pub sources: BTreeMap<Tool, Locations>,
    pub legacy_db: Option<PathBuf>,
    pub pricing: Option<PathBuf>,
    pub include_wsl: bool,
}

impl Options {
    pub fn from_env() -> Result<Self> {
        let settings = Settings::load()?;
        let legacy_db = env_path("DORAMONITOR_REWRITE_LEGACY_DB");
        let sources = if legacy_db.is_some() {
            BTreeMap::new()
        } else {
            settings.sources()
        };
        Ok(Self {
            pricing: Some(settings.pricing),
            data_dir: settings.data_dir,
            sources,
            legacy_db,
            include_wsl: settings.include_wsl,
        })
    }
}

#[derive(Clone)]
pub(super) struct SettingsSnapshot {
    pub data_dir: PathBuf,
    pub pricing_file: Option<PathBuf>,
    pub include_wsl: bool,
    pub source_roots: BTreeMap<Tool, Vec<String>>,
}

#[derive(Clone)]
pub(super) struct UsageState {
    query: LocalUsage,
    status: watch::Sender<Status>,
    refresh_tx: Option<async_mpsc::UnboundedSender<()>>,
    settings: Arc<SettingsSnapshot>,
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
        let source_roots: BTreeMap<Tool, Vec<String>> = options
            .sources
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
            .collect();
        let settings = Arc::new(SettingsSnapshot {
            data_dir: options.data_dir.clone(),
            pricing_file: options.pricing.clone(),
            include_wsl: options.include_wsl,
            source_roots,
        });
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
                    refresh_tx: None,
                    settings,
                    legacy: true,
                },
                None,
            ));
        }
        let (writer, reader) =
            Writer::open(&options.data_dir).context("could not open the rewrite usage database")?;
        let mut collectors = Vec::new();
        for source in SOURCES {
            let locations = options
                .sources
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
        let cache = Arc::new(UsageCache::new());
        let (refresh_tx, refresh_rx) = async_mpsc::unbounded_channel();
        let worker = Worker {
            writer,
            collectors,
            cache: Arc::clone(&cache),
            refresh_rx,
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
                refresh_tx: Some(refresh_tx),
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

    pub fn sender(&self) -> watch::Sender<Status> {
        self.status.clone()
    }

    pub fn refresh_sender(&self) -> Option<async_mpsc::UnboundedSender<()>> {
        self.refresh_tx.clone()
    }
}

pub(super) struct Worker {
    writer: Writer,
    collectors: Vec<(Tool, Collector)>,
    cache: Arc<UsageCache>,
    refresh_rx: async_mpsc::UnboundedReceiver<()>,
}

enum ToolWork {
    Full,
    Paths(Vec<PathBuf>),
}

impl Worker {
    pub async fn run(mut self, shutdown: CancellationToken, status: watch::Sender<Status>) {
        let run_id = Utc::now().timestamp_millis();
        let mut revision = 0_u64;

        let watch_roots: Vec<(Tool, Vec<PathBuf>)> = self
            .collectors
            .iter()
            .map(|(tool, collector)| (*tool, collector.watch_roots()))
            .collect();
        let mut watcher_handle = watcher::spawn(watch_roots, shutdown.clone());
        let polled_tools = std::mem::take(&mut watcher_handle.polled_tools);

        let mut fallback_timer = interval(FALLBACK_FULL_INTERVAL);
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
                    Some(()) = self.refresh_rx.recv() => {
                        while self.refresh_rx.try_recv().is_ok() {}
                        self.collectors
                            .iter()
                            .map(|(tool, _)| (*tool, ToolWork::Full))
                            .collect()
                    }
                    _ = polled_timer.tick(), if !polled_tools.is_empty() => {
                        polled_tools
                            .iter()
                            .copied()
                            .map(|tool| (tool, ToolWork::Full))
                            .collect()
                    }
                    _ = fallback_timer.tick() => {
                        self.collectors
                            .iter()
                            .map(|(tool, _)| (*tool, ToolWork::Full))
                            .collect()
                    }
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
        (changed, tools)
    }
}

pub(super) async fn meta(State(state): State<Arc<super::routes::AppState>>) -> Json<Value> {
    let usage = &state.usage;
    let status = usage.status();
    let query = usage.query.clone();
    let (fx_rate, session_counts, hidden_tools) =
        tokio::task::spawn_blocking(move || query.meta_details())
            .await
            .ok()
            .and_then(Result::ok)
            .unwrap_or_else(|| (6.67, BTreeMap::new(), Vec::new()));
    let session_total: u64 = session_counts.values().copied().sum();
    let sessions_by_tool: BTreeMap<&str, u64> = session_counts
        .iter()
        .map(|(tool, count)| (tool.id(), *count))
        .collect();
    let tools: Vec<_> = SOURCES.iter().map(|source| {
        let tool = source.tool;
        json!({
            "id": tool.id(),
            "tool": tool.id(),
            "label": tool.label(),
            "status": if usage.legacy { "read-only" } else { status.tools.get(&tool).copied().unwrap_or("pending") },
            "sessions": session_counts.get(&tool).copied().unwrap_or(0),
        })
    }).collect();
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
        "devices": [{ "id": "local", "label": "Local" }],
    }))
}

pub(super) async fn refresh(State(state): State<Arc<super::routes::AppState>>) -> Json<Value> {
    let queued = state
        .usage
        .refresh_tx
        .as_ref()
        .is_some_and(|tx| tx.send(()).is_ok());
    Json(json!({ "ok": true, "queued": queued }))
}

pub(super) async fn query(
    State(state): State<Arc<super::routes::AppState>>,
    Query(params): Query<UsageQuery>,
) -> Response {
    let query = state.usage.query.clone();
    blocking(move || query.summary(&params)).await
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

pub(super) async fn extensions_get() -> Response {
    blocking(move || {
        Ok(serde_json::to_value(
            super::extensions::scan_local_extensions(),
        )?)
    })
    .await
}

pub(super) async fn settings_get(State(state): State<Arc<super::routes::AppState>>) -> Response {
    let query = state.usage.query.clone();
    let snap = Arc::clone(&state.usage.settings);
    let read_only = state.usage.legacy;
    blocking(move || {
        let pricing = query.current_pricing()?;
        let ui = UiSettings::load_from_dir(&snap.data_dir).unwrap_or_default();
        let sources: Vec<Value> = SOURCES
            .iter()
            .map(|source| {
                json!({
                    "id": source.tool.id(),
                    "label": source.tool.label(),
                    "overrideEnv": source.override_env,
                    "roots": snap.source_roots.get(&source.tool).cloned().unwrap_or_default(),
                })
            })
            .collect();
        Ok(json!({
            "dataDir": snap.data_dir.display().to_string(),
            "pricingFile": snap.pricing_file.as_ref().map(|p| p.display().to_string()),
            "readOnly": read_only,
            "includeWsl": snap.include_wsl,
            "fxRate": pricing.effective_fx_rate(),
            "customPrices": pricing.custom_prices,
            "modelAliases": pricing.model_aliases,
            "hiddenTools": ui.hidden_tools,
            "workspaceAliases": ui.workspace_aliases,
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
    let data_dir = state.usage.settings.data_dir.clone();
    blocking(move || query.save_ui_settings(&data_dir, &payload)).await
}

pub(super) async fn workspace_aliases_get(
    State(state): State<Arc<super::routes::AppState>>,
) -> Response {
    let data_dir = state.usage.settings.data_dir.clone();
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
    let data_dir = state.usage.settings.data_dir.clone();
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
    let pricing_file = state.usage.settings.pricing_file.clone();
    blocking(move || {
        let Some(path) = pricing_file else {
            return Err(InvalidQuery("pricing_not_configured").into());
        };
        query.save_pricing(&path, &payload)
    })
    .await
}

async fn blocking(run: impl FnOnce() -> Result<Value> + Send + 'static) -> Response {
    match tokio::task::spawn_blocking(run).await {
        Ok(Ok(body)) => Json(body).into_response(),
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
