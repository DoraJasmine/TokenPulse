use std::collections::BTreeMap;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result};
use axum::Json;
use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use chrono::{Days, Local, NaiveDate, Utc};
use dm_collect::{Collector, Locations, SOURCES, SourceUnavailable};
use dm_core::{PriceSettings, Tool};
use dm_store::{Filter, Reader, Totals, Writer};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::watch;
use tokio::time::{MissedTickBehavior, interval};
use tokio_util::sync::CancellationToken;

use super::usage_paths::{env_path, sources};

pub(super) struct Options {
    pub data_dir: PathBuf,
    pub sources: BTreeMap<Tool, Locations>,
    pub legacy_db: Option<PathBuf>,
    pub pricing: Option<PathBuf>,
}

impl Options {
    pub fn from_env() -> Result<Self> {
        let home = dirs::home_dir().context("could not determine the user home directory")?;
        let data_dir = env_path("DORAMONITOR_REWRITE_DATA_DIR")
            .unwrap_or_else(|| home.join(".doramonitor-rewrite"));
        let legacy_db = env_path("DORAMONITOR_REWRITE_LEGACY_DB");
        let sources = if legacy_db.is_some() {
            BTreeMap::new()
        } else {
            sources(&home)
        };
        Ok(Self {
            pricing: Some(
                env_path("DORAMONITOR_REWRITE_PRICING")
                    .unwrap_or_else(|| data_dir.join("pricing.json")),
            ),
            data_dir,
            sources,
            legacy_db,
        })
    }
}

#[derive(Clone)]
pub(super) struct UsageState {
    reader: Reader,
    pricing: Option<PathBuf>,
    status: watch::Sender<Status>,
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
        if let Some(path) = options.legacy_db {
            let reader = Reader::legacy(path)
                .context("could not open the legacy usage database read-only")?;
            return Ok((
                Self {
                    reader,
                    pricing: options.pricing,
                    status,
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
            match writer.checkpoint(source.tool) {
                Ok(Some(checkpoint)) => {
                    if let Err(error) = collector.restore(checkpoint) {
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
        let worker = Worker { writer, collectors };
        Ok((
            Self {
                reader,
                pricing: options.pricing,
                status,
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
}

pub(super) struct Worker {
    writer: Writer,
    collectors: Vec<(Tool, Collector)>,
}

impl Worker {
    pub async fn run(mut self, shutdown: CancellationToken, status: watch::Sender<Status>) {
        let mut timer = interval(Duration::from_secs(15));
        timer.set_missed_tick_behavior(MissedTickBehavior::Skip);
        let run_id = Utc::now().timestamp_millis();
        let mut revision = 0_u64;
        loop {
            tokio::select! {
                biased;
                () = shutdown.cancelled() => break,
                _ = timer.tick() => {}
            }
            let stop = shutdown.clone();
            let work = tokio::task::spawn_blocking(move || {
                let mut changed = false;
                let mut tools = BTreeMap::new();
                for (tool, collector) in &mut self.collectors {
                    if stop.is_cancelled() {
                        break;
                    }
                    let result = collector.scan().and_then(|batch| {
                        if let Some(batch) = batch {
                            self.writer.replace(
                                batch.tool,
                                &batch.records,
                                &batch.events,
                                &batch.checkpoint,
                            )?;
                            collector.applied();
                            changed = true;
                        }
                        Ok(())
                    });
                    let state = match result {
                        Ok(()) => "ready",
                        Err(error) if error.is::<SourceUnavailable>() => "unavailable",
                        Err(error) => {
                            eprintln!("{} usage scan failed: {error}", tool.id());
                            "error"
                        }
                    };
                    tools.insert(*tool, state);
                }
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
            status.send_modify(|value| {
                if changed {
                    revision += 1;
                    value.revision = format!("{run_id}:{revision}");
                }
                value.scanned_at = Some(Utc::now().to_rfc3339());
                value.tools.extend(tools);
            });
        }
    }
}

#[derive(Default, Deserialize)]
pub(super) struct Params {
    tool: Option<String>,
    workspace: Option<String>,
    model: Option<String>,
    resolved: Option<String>,
    device: Option<String>,
    start: Option<String>,
    end: Option<String>,
    day: Option<String>,
    range: Option<String>,
    from: Option<i64>,
    to: Option<i64>,
    limit: Option<u32>,
    offset: Option<u32>,
}

impl Params {
    fn filter(&self, default_range: &str) -> Result<Filter, &'static str> {
        let range = self.range.as_deref().unwrap_or(default_range);
        let today = Local::now().date_naive();
        let mut start = self.start.clone();
        let mut end = self.end.clone();
        let mut from = self.from;
        let mut to = self.to;
        for day in [&start, &end, &self.day].into_iter().flatten() {
            if NaiveDate::parse_from_str(day, "%Y-%m-%d")
                .map_or(true, |date| date.to_string() != *day)
            {
                return Err("invalid_date");
            }
        }
        if self.from.is_some() || self.to.is_some() {
            start = None;
            end = None;
        } else if start.is_none() && end.is_none() && self.day.is_none() {
            let days = match range {
                "all" => None,
                "24h" => {
                    let now = Utc::now().timestamp_millis();
                    from = Some(now - 86_400_000);
                    to = Some(now);
                    None
                }
                "today" => Some(0),
                "7d" => Some(6),
                "14d" => Some(13),
                "30d" => Some(29),
                "90d" => Some(89),
                _ => return Err("invalid_range"),
            };
            if let Some(days) = days {
                start = today
                    .checked_sub_days(Days::new(days))
                    .map(|day| day.to_string());
                end = Some(today.to_string());
            }
        }
        if let Some(day) = &self.day {
            start = start.max(Some(day.clone()));
            end = end.map_or_else(|| Some(day.clone()), |end| Some(end.min(day.clone())));
        }
        let devices = list(self.device.as_deref());
        let tool = list(self.tool.as_deref());
        let empty = (!devices.is_empty() && !devices.iter().any(|value| value == "local"))
            || self
                .tool
                .as_deref()
                .is_some_and(|value| value != "all" && tool.is_empty());
        Ok(Filter {
            tool,
            workspace: list(self.workspace.as_deref()),
            model: list(self.model.as_deref()),
            resolved: list(self.resolved.as_deref()),
            start,
            end,
            from,
            to,
            empty,
        })
    }
}

fn list(value: Option<&str>) -> Vec<String> {
    value
        .filter(|value| *value != "all")
        .map_or_else(Vec::new, |value| {
            value
                .split(',')
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .take(100)
                .map(str::to_owned)
                .collect()
        })
}

pub(super) async fn meta(State(state): State<Arc<super::routes::AppState>>) -> Json<Value> {
    let usage = &state.usage;
    let status = usage.status();
    let tools: Vec<_> = SOURCES.iter().map(|source| {
        let tool = source.tool;
        json!({
        "id": tool.id(), "tool": tool.id(), "label": tool.label(),
        "status": if usage.legacy { "read-only" } else { status.tools.get(&tool).copied().unwrap_or("pending") },
        })
    }).collect();
    Json(json!({
        "storeEnabled": true,
        "readOnly": usage.legacy,
        "scannedAt": status.scanned_at,
        "revision": status.revision,
        "tools": tools,
        "devices": [{ "id": "local", "label": "Local" }],
    }))
}

pub(super) async fn query(
    State(state): State<Arc<super::routes::AppState>>,
    Query(params): Query<Params>,
) -> Response {
    let filter = match params.filter("30d") {
        Ok(filter) => filter,
        Err(error) => return failure(StatusCode::BAD_REQUEST, error),
    };
    let usage = state.usage.clone();
    blocking(move || {
        let result = usage.reader.usage(&filter, &load_pricing(usage.pricing.as_deref())?)?;
        let daily: Vec<_> = result.daily.iter().map(|(day, totals)| ranked("date", day, totals)).collect();
        let tools: Vec<_> = result.tools.iter().map(|(tool, totals)| {
            let mut value = ranked("tool", tool.id(), totals);
            value["label"] = json!(tool.label());
            value
        }).collect();
        let models: Vec<_> = result.models.iter().map(|(model, totals)| ranked("model", model, totals)).collect();
        let workspaces: Vec<_> = result.workspaces.iter().map(|(key, (name, totals))| {
            let mut value = ranked("workspaceKey", key, totals);
            value["workspaceName"] = json!(name);
            value
        }).collect();
        Ok(json!({ "totals": result.totals, "daily": daily, "tools": tools, "models": models, "workspaces": workspaces }))
    }).await
}

fn ranked(key: &str, value: impl Serialize, totals: &Totals) -> Value {
    let mut item = json!(totals);
    item[key] = json!(value);
    item
}

pub(super) async fn records(
    State(state): State<Arc<super::routes::AppState>>,
    Query(params): Query<Params>,
) -> Response {
    let filter = match params.filter("all") {
        Ok(filter) => filter,
        Err(error) => return failure(StatusCode::BAD_REQUEST, error),
    };
    let usage = state.usage.clone();
    blocking(move || {
        let page = usage.reader.records(
            &filter,
            params.limit.unwrap_or(50).clamp(1, 500),
            params.offset.unwrap_or(0),
            &load_pricing(usage.pricing.as_deref())?,
        )?;
        Ok(serde_json::to_value(page)?)
    })
    .await
}

fn load_pricing(path: Option<&Path>) -> Result<PriceSettings> {
    let Some(path) = path else {
        return Ok(PriceSettings::default());
    };
    match std::fs::read_to_string(path) {
        Ok(text) => Ok(serde_json::from_str(text.trim_start_matches('\u{feff}'))
            .context("invalid rewrite pricing settings")?),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(PriceSettings::default()),
        Err(error) => Err(error.into()),
    }
}

async fn blocking(run: impl FnOnce() -> Result<Value> + Send + 'static) -> Response {
    match tokio::task::spawn_blocking(run).await {
        Ok(Ok(body)) => Json(body).into_response(),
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
