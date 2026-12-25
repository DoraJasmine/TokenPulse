//! Shared, read-only local usage contract for the HTTP and CLI entry points.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use anyhow::{Context, Result};
use chrono::{DateTime, Days, Local, NaiveDate, TimeZone, Timelike};
use dm_core::{PriceSettings, Tool};
use dm_store::{
    Filter, PerfBucket, Reader, RecordPage, SessionHierarchyFilter, SessionListFilter, TimedPoint,
    Totals,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::app_settings::AppSettings;
use super::device_visibility::DeviceVisibility;
use super::session_preview;
use super::sync::{PeerCache, PeerCoverage, PeerView};
use super::ui_settings::UiSettings;
use super::usage_cache::{BaselineKey, CachedHourlyBaseline, SummaryKey, SummaryView, UsageCache};
use super::usage_paths::{Settings, wsl_device_scopes};

const HOUR_MS: i64 = 3_600_000;
const DAY_MS: i64 = 86_400_000;

/// Local query parameters. All entry points share these filters and defaults.
#[derive(Clone, Default, Deserialize)]
pub struct UsageQuery {
    pub tool: Option<String>,
    pub workspace: Option<String>,
    pub model: Option<String>,
    pub resolved: Option<String>,
    pub device: Option<String>,
    pub session: Option<String>,
    #[serde(rename = "sessionScope")]
    pub session_scope: Option<String>,
    pub start: Option<String>,
    pub end: Option<String>,
    pub day: Option<String>,
    pub range: Option<String>,
    pub from: Option<i64>,
    pub to: Option<i64>,
    pub limit: Option<u32>,
    pub offset: Option<u32>,
    pub after: Option<String>,
    pub prev: Option<String>,
    /// Optional summary projection. Absent means the full response; `daily`
    /// returns only the per-day rows the 90-day heatmap needs.
    pub view: Option<String>,
}

/// Query parameters for browsing indexed sessions.
#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionQuery {
    pub tool: Option<String>,
    pub workspace: Option<String>,
    pub parent_session_id: Option<String>,
    pub hierarchy: Option<String>,
    pub archived: Option<bool>,
    pub q: Option<String>,
    pub sort_by: Option<String>,
    pub order: Option<String>,
    pub limit: Option<u32>,
    pub offset: Option<u32>,
}

/// Query parameters for on-demand session transcript preview.
#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionPreviewQuery {
    pub tool: Option<String>,
    pub session_id: Option<String>,
    pub session_scope: Option<String>,
    pub limit: Option<u32>,
    pub before: Option<usize>,
}

#[derive(Debug)]
pub(super) struct InvalidQuery(pub &'static str);

impl fmt::Display for InvalidQuery {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(self.0)
    }
}

impl std::error::Error for InvalidQuery {}

impl UsageQuery {
    fn summary_view(&self) -> Result<SummaryView, InvalidQuery> {
        match self.view.as_deref().map(str::trim) {
            None | Some("full") => Ok(SummaryView::Full),
            Some("daily") => Ok(SummaryView::Daily),
            Some(_) => Err(InvalidQuery("invalid_view")),
        }
    }

    fn filter_at(&self, now: DateTime<Local>) -> Result<Filter, InvalidQuery> {
        let today = now.date_naive();
        let range = self.range.as_deref().unwrap_or("all");
        let days = match range {
            "all" | "24h" => None,
            "today" => Some(0),
            "7d" => Some(6),
            "14d" => Some(13),
            "30d" => Some(29),
            "90d" => Some(89),
            _ => return Err(InvalidQuery("invalid_range")),
        };
        let mut start = date(self.start.as_deref())?;
        let mut end = date(self.end.as_deref())?;
        let day = date(self.day.as_deref())?;
        let mut from = self.from;
        let mut to = self.to;
        if start.zip(end).is_some_and(|(start, end)| start > end)
            || from.zip(to).is_some_and(|(from, to)| from > to)
        {
            return Err(InvalidQuery("invalid_bounds"));
        }
        if start.is_none() && end.is_none() && day.is_none() && from.is_none() && to.is_none() {
            if range == "24h" {
                let now = now.timestamp_millis();
                from = Some(now - 86_400_000);
                to = Some(now);
            } else if let Some(days) = days {
                start = today.checked_sub_days(Days::new(days));
                end = Some(today);
            }
        }
        if let Some(day) = day {
            start = Some(start.map_or(day, |start| start.max(day)));
            end = Some(end.map_or(day, |end| end.min(day)));
        }
        let tool = list(self.tool.as_deref());
        let tool_empty = self
            .tool
            .as_deref()
            .is_some_and(|value| value != "all" && (tool.is_empty() || tool == ["__hidden__"]));
        let session = self
            .session
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_owned);
        let session_scope = self
            .session_scope
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(|raw| hex::decode(raw).map_err(|_| InvalidQuery("invalid_session_scope")))
            .transpose()?;
        Ok(Filter {
            tool,
            workspace: list(self.workspace.as_deref()),
            model: list(self.model.as_deref()),
            resolved: list(self.resolved.as_deref()),
            local_device: Vec::new(),
            excluded_device_tools: Vec::new(),
            session,
            session_scope,
            start: start.map(|day| day.to_string()),
            end: end.map(|day| day.to_string()),
            from,
            to,
            empty: tool_empty,
        })
    }

    fn device_selection(&self) -> DeviceSelection {
        let Some(raw) = self.device.as_deref().map(str::trim) else {
            return DeviceSelection {
                query_all_sql: true,
                query_all_peers: false,
                sql_devices: Vec::new(),
                peer_devices: Vec::new(),
            };
        };
        if raw.is_empty() || raw == "all" {
            return DeviceSelection {
                query_all_sql: true,
                query_all_peers: true,
                sql_devices: Vec::new(),
                peer_devices: Vec::new(),
            };
        }
        let mut sql_devices = BTreeSet::new();
        let mut peer_devices = BTreeSet::new();
        for item in raw.split(',').map(str::trim).filter(|s| !s.is_empty()) {
            if item == "local" || item.starts_with("wsl:") {
                sql_devices.insert(item.to_owned());
            } else if item.starts_with("peer:") {
                peer_devices.insert(item.to_owned());
            }
        }
        DeviceSelection {
            query_all_sql: false,
            query_all_peers: false,
            sql_devices: sql_devices.into_iter().collect(),
            peer_devices: peer_devices.into_iter().collect(),
        }
    }

    fn merged_offset(&self) -> Result<Option<u32>, InvalidQuery> {
        match (&self.after, self.offset) {
            (Some(_), Some(_)) => Err(InvalidQuery("conflicting_pagination")),
            (Some(after), None) => {
                if let Some(rest) = after.strip_prefix("m:") {
                    rest.parse::<u32>()
                        .map(Some)
                        .map_err(|_| InvalidQuery("invalid_cursor"))
                } else {
                    Ok(None)
                }
            }
            (None, offset) => Ok(Some(offset.unwrap_or(0))),
        }
    }

    fn position(&self) -> Result<RecordPage, InvalidQuery> {
        match (&self.after, self.offset) {
            (Some(_), Some(_)) => Err(InvalidQuery("conflicting_pagination")),
            (Some(after), None) => after
                .parse()
                .map(RecordPage::After)
                .map_err(|_| InvalidQuery("invalid_cursor")),
            (None, offset) => Ok(RecordPage::Offset(offset.unwrap_or(0))),
        }
    }
}

fn date(value: Option<&str>) -> Result<Option<NaiveDate>, InvalidQuery> {
    value
        .map(|value| {
            NaiveDate::parse_from_str(value, "%Y-%m-%d")
                .ok()
                .filter(|date| date.to_string() == value)
                .ok_or(InvalidQuery("invalid_date"))
        })
        .transpose()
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

struct DeviceSelection {
    query_all_sql: bool,
    query_all_peers: bool,
    sql_devices: Vec<String>,
    peer_devices: Vec<String>,
}

impl DeviceSelection {
    fn run_sql(&self) -> bool {
        self.query_all_sql || !self.sql_devices.is_empty()
    }

    fn peer_arg(&self) -> Option<String> {
        if self.query_all_peers {
            Some("all".to_owned())
        } else if !self.peer_devices.is_empty() {
            Some(self.peer_devices.join(","))
        } else {
            None
        }
    }
}

/// A reader for the local ledger. It never starts a collector or takes the writer lock.
#[derive(Clone)]
pub struct LocalUsage {
    reader: Reader,
    pricing: Option<PathBuf>,
    data_dir: Option<PathBuf>,
    cache: Option<Arc<UsageCache>>,
    peers: Option<Arc<PeerCache>>,
}

impl LocalUsage {
    /// Open the configured rewrite ledger without starting a web server.
    ///
    /// # Errors
    /// Returns an error if configuration is invalid or the rewrite ledger is not available.
    pub fn open() -> Result<Self> {
        let settings = Settings::load()?;
        let reader = Reader::open(&settings.data_dir)
            .context("could not read the rewrite ledger; start TokenPulse first")?;
        Ok(Self::new(
            reader,
            Some(settings.pricing),
            Some(settings.data_dir),
        ))
    }

    pub(super) fn new(reader: Reader, pricing: Option<PathBuf>, data_dir: Option<PathBuf>) -> Self {
        let peers = data_dir
            .as_deref()
            .map(|path| Arc::new(PeerCache::open(path)));
        Self {
            reader,
            pricing,
            data_dir,
            cache: None,
            peers,
        }
    }

    pub(super) fn with_cache(
        reader: Reader,
        pricing: Option<PathBuf>,
        data_dir: Option<PathBuf>,
        cache: Arc<UsageCache>,
    ) -> Self {
        let mut query = Self::new(reader, pricing, data_dir);
        query.cache = Some(cache);
        query
    }

    /// Return totals and dimensions for the selected records.
    ///
    /// # Errors
    /// Returns an error for invalid filters, pricing configuration or SQLite queries.
    pub fn summary(&self, params: &UsageQuery) -> Result<Value> {
        self.shared_summary(params).map(Arc::unwrap_or_clone)
    }

    pub(crate) fn cache_generation(&self) -> Option<u64> {
        self.cache.as_ref().map(|cache| {
            cache.check_pricing(self.pricing.as_deref());
            cache.generation()
        })
    }

    pub(super) fn shared_summary(&self, params: &UsageQuery) -> Result<Arc<Value>> {
        let now = Local::now();
        let view = params.summary_view()?;
        let filter = params.filter_at(now)?;
        // Stamp the entire request before reading settings or prices. An
        // invalidation during a long summary must also retire its baseline.
        let generation = self.cache_generation().unwrap_or_default();
        let selection = params.device_selection();
        let run_sql = selection.run_sql();
        let (ui, visibility) = self.query_settings();
        let allowed_sql_devices = visibility.visible_sql_devices();
        let sql_filter = build_sql_filter(&filter, &selection, &ui, allowed_sql_devices.as_deref());
        let peers = selection
            .peer_arg()
            .and_then(|arg| self.peer_view(Some(&arg), &visibility, &ui))
            .filter(PeerView::has_selection);
        let subday = resolve_subday_window(params, &filter, now);
        let include_hourly = matches!(params.range.as_deref(), Some("24h" | "today"))
            && params.start.is_none()
            && params.end.is_none()
            && params.day.is_none()
            && params.from.is_none()
            && params.to.is_none();
        let is_today_preset = params.range.as_deref() == Some("today")
            && params.start.is_none()
            && params.end.is_none()
            && params.day.is_none()
            && params.from.is_none()
            && params.to.is_none();
        let want_prev = params
            .prev
            .as_deref()
            .is_some_and(|v| v == "1" || v.eq_ignore_ascii_case("true"));
        let ctx = SummaryContext {
            filter: &filter,
            sql_filter: &sql_filter,
            selection: &selection,
            ui: &ui,
            allowed_sql_devices: allowed_sql_devices.as_deref(),
            peers: peers.as_ref(),
            now,
            generation,
        };
        let mut prices = None;
        let mut load = || -> Result<Value> {
            let pricing = prices.insert(self.pricing()?);
            if view == SummaryView::Daily {
                return self.compute_daily(&ctx, pricing);
            }
            let mut val = self.compute_summary(&ctx, subday, include_hourly, pricing)?;
            if is_today_preset {
                self.attach_today_hourly_baseline(&ctx, pricing, &mut val)?;
                self.attach_recent_daily(&ctx, pricing, &mut val)?;
            }
            Ok(val)
        };
        let mut out = if subday.is_none()
            && run_sql
            && peers.is_none()
            && let Some(cache) = &self.cache
        {
            let key = SummaryKey {
                sql_filter: sql_filter.clone(),
                view,
            };
            cache.get_or_load_summary(generation, &key, load)?
        } else {
            Arc::new(load()?)
        };
        if view == SummaryView::Full
            && want_prev
            && let Some((prev_query, compare_mode)) = previous_period_query(params, now)
            && let Ok(prev_filter) = prev_query.filter_at(now)
            && let Some(pricing) = prices.or_else(|| self.pricing().ok())
            && let Ok(prev_totals) = self.compute_totals_only(&prev_filter, &ctx, &pricing)
            && let Some(obj) = Arc::make_mut(&mut out).as_object_mut()
        {
            obj.insert("previousTotals".to_owned(), prev_totals);
            obj.insert("compareMode".to_owned(), json!(compare_mode));
            if compare_mode == "sameTime" {
                obj.insert(
                    "compareUntil".to_owned(),
                    json!(now.format("%H:%M").to_string()),
                );
            }
        }
        Ok(out)
    }

    fn compute_totals_only(
        &self,
        filter: &Filter,
        ctx: &SummaryContext<'_>,
        pricing: &PriceSettings,
    ) -> Result<Value> {
        let sql_filter = build_sql_filter(filter, ctx.selection, ctx.ui, ctx.allowed_sql_devices);
        let mut usage = dm_store::Usage {
            totals: self.reader.usage_totals(&sql_filter, pricing)?,
            ..Default::default()
        };
        if let Some(peers) = ctx.peers {
            peers.aggregate(filter, pricing, &mut usage, None);
        }
        Ok(totals_value(&usage.totals))
    }

    #[expect(
        clippy::cast_precision_loss,
        reason = "token totals fit comfortably in IEEE 754 precision for hourly baseline averages"
    )]
    fn attach_today_hourly_baseline(
        &self,
        ctx: &SummaryContext<'_>,
        pricing: &PriceSettings,
        payload: &mut Value,
    ) -> Result<()> {
        let today = ctx.now.date_naive();
        if let Some(yesterday) = today.checked_sub_days(Days::new(1))
            && let Some(hist_start) = today.checked_sub_days(Days::new(30))
        {
            let mut hist_filter = ctx.filter.clone();
            hist_filter.start = Some(hist_start.format("%Y-%m-%d").to_string());
            hist_filter.end = Some(yesterday.format("%Y-%m-%d").to_string());
            hist_filter.from = None;
            hist_filter.to = None;
            let hist_sql_filter =
                build_sql_filter(&hist_filter, ctx.selection, ctx.ui, ctx.allowed_sql_devices);
            let baseline_key = BaselineKey {
                sql_filter: hist_sql_filter.clone(),
                peer_arg: ctx.selection.peer_arg(),
                peer_generation: self.peer_cache().map_or(0, PeerCache::generation),
                end_day: yesterday.format("%Y-%m-%d").to_string(),
            };
            let run_sql = ctx.selection.run_sql();
            let load_baseline = || -> Result<CachedHourlyBaseline> {
                let mut token_sums = [0_i64; 24];
                let mut cost_sums = [0.0_f64; 24];
                let mut min_day: Option<NaiveDate> = None;
                let mut cached_day: Option<(String, NaiveDate)> = None;
                let mut fold = |time_ms: i64, day_str: &str, tokens: i64, cost_cny: f64| {
                    let parsed_day = match &cached_day {
                        Some((s, d)) if s == day_str => Some(*d),
                        _ => NaiveDate::parse_from_str(day_str, "%Y-%m-%d")
                            .ok()
                            .inspect(|d| cached_day = Some((day_str.to_owned(), *d))),
                    };
                    if let Some(d) = parsed_day {
                        min_day = Some(min_day.map_or(d, |cur| cur.min(d)));
                    }
                    if let Some(dt) = Local.timestamp_millis_opt(time_ms).earliest() {
                        let hr = (dt.hour() as usize).min(23);
                        token_sums[hr] = token_sums[hr].saturating_add(tokens);
                        cost_sums[hr] += cost_cny;
                    }
                };
                if run_sql {
                    self.reader
                        .stream_timed_totals(&hist_sql_filter, pricing, &mut fold)?;
                }
                if let Some(peers) = ctx.peers {
                    peers.stream_timed_totals(&hist_filter, pricing, &mut fold);
                }
                let baseline_days = min_day.map_or(0_u32, |first| {
                    let bounded = first.max(hist_start);
                    u32::try_from(
                        (yesterday - bounded)
                            .num_days()
                            .saturating_add(1)
                            .clamp(1, 30),
                    )
                    .unwrap_or(30)
                });
                let mut hour_avg_tokens = [0.0_f64; 24];
                let mut hour_avg_cost = [0.0_f64; 24];
                if baseline_days > 0 {
                    let divisor = f64::from(baseline_days);
                    for i in 0..24 {
                        hour_avg_tokens[i] = (token_sums[i] as f64) / divisor;
                        hour_avg_cost[i] = cost_sums[i] / divisor;
                    }
                }
                Ok(CachedHourlyBaseline {
                    hour_avg_tokens,
                    hour_avg_cost,
                    baseline_days,
                })
            };
            let baseline = if let Some(cache) = &self.cache {
                cache.get_or_load_baseline(ctx.generation, &baseline_key, load_baseline)?
            } else {
                load_baseline()?
            };
            if let Some(trend) = payload.get_mut("trend").and_then(Value::as_object_mut) {
                trend.insert("hourAverage".to_owned(), json!(baseline.hour_avg_tokens));
                trend.insert("hourAverageCost".to_owned(), json!(baseline.hour_avg_cost));
                trend.insert("hourBaselineDays".to_owned(), json!(baseline.baseline_days));
            }
        }
        Ok(())
    }

    /// Heatmap-only projection of the summary: the same per-day ledger, prices,
    /// device visibility and hidden-tool handling as the full response, with
    /// every ranking, trend and event aggregation skipped.
    fn compute_daily(&self, ctx: &SummaryContext<'_>, pricing: &PriceSettings) -> Result<Value> {
        let mut usage = dm_store::Usage {
            daily: self.reader.daily_totals(ctx.sql_filter, pricing)?,
            ..dm_store::Usage::default()
        };
        if let Some(peers) = ctx.peers {
            peers.aggregate(ctx.filter, pricing, &mut usage, None);
        }
        Ok(daily_payload(&usage.daily))
    }

    fn attach_recent_daily(
        &self,
        ctx: &SummaryContext<'_>,
        pricing: &PriceSettings,
        payload: &mut Value,
    ) -> Result<()> {
        let today = ctx.now.date_naive();
        if let Some(week_start) = today.checked_sub_days(Days::new(6)) {
            let mut week_filter = ctx.filter.clone();
            week_filter.start = Some(week_start.format("%Y-%m-%d").to_string());
            week_filter.end = Some(today.format("%Y-%m-%d").to_string());
            week_filter.from = None;
            week_filter.to = None;
            let week_sql_filter =
                build_sql_filter(&week_filter, ctx.selection, ctx.ui, ctx.allowed_sql_devices);
            let mut week_usage = dm_store::Usage {
                daily: self.reader.daily_totals(&week_sql_filter, pricing)?,
                ..Default::default()
            };
            if let Some(peers) = ctx.peers {
                peers.aggregate(&week_filter, pricing, &mut week_usage, None);
            }
            let empty_totals = Totals::default();
            let recent_daily: Vec<Value> = (0_u64..7)
                .filter_map(|offset| {
                    let day_date = week_start.checked_add_days(Days::new(offset))?;
                    let day_key = day_date.format("%Y-%m-%d").to_string();
                    let totals = week_usage.daily.get(&day_key).unwrap_or(&empty_totals);
                    Some(ranked("date", &day_key, totals))
                })
                .collect();
            if let Some(obj) = payload.as_object_mut() {
                obj.insert("recentDaily".to_owned(), Value::Array(recent_daily));
            }
        }
        Ok(())
    }

    pub(super) fn peer_cache(&self) -> Option<&PeerCache> {
        self.peers.as_deref()
    }

    fn peer_view(
        &self,
        device: Option<&str>,
        visibility: &DeviceVisibility,
        ui: &UiSettings,
    ) -> Option<PeerView> {
        Some(PeerView::load(
            self.peer_cache()?,
            self.data_dir.as_deref()?,
            device,
            ui.hidden_tools.clone(),
            visibility,
        ))
    }

    pub(crate) fn device_visibility(&self) -> DeviceVisibility {
        let Some(dir) = self.data_dir.as_deref() else {
            return DeviceVisibility::default();
        };
        let app = AppSettings::load_from_dir(dir).unwrap_or_default();
        self.visibility_for(&app)
    }

    pub(crate) fn visibility_for(&self, app: &AppSettings) -> DeviceVisibility {
        let Some(dir) = self.data_dir.as_deref() else {
            return DeviceVisibility::default();
        };
        let recorded = self.reader.recorded_devices().unwrap_or_default();
        let scopes = if app.include_wsl == Some(true) {
            // Resolve WSL coverage *before* removing hidden peers to suppress direct-scan copies.
            let peers = self
                .peer_cache()
                .map_or_else(Arc::default, |cache| cache.snapshot(&app.sync));
            wsl_device_scopes(&app.wsl_distros, &peers)
        } else {
            Vec::new()
        };
        DeviceVisibility::load(app, dir, self.peer_cache(), recorded, scopes)
    }

    pub(super) fn devices(&self) -> Vec<Value> {
        let mut devices = vec![json!({
            "id": "local",
            "label": "Local",
            "kind": "local",
            "available": true,
            "coveredSources": [],
        })];
        let (ui, visibility) = self.query_settings();
        if let Some(peer_view) = self.peer_view(None, &visibility, &ui) {
            devices.extend(peer_view.devices());
        }
        let mut seen_wsl = BTreeSet::new();
        for scope in &visibility.scopes {
            if !visibility.sql_visible(&scope.id) {
                continue;
            }
            seen_wsl.insert(&scope.id);
            let covered_sources: Vec<_> = scope.covered_tools.iter().map(|t| t.id()).collect();
            devices.push(json!({
                "id": scope.id, "label": scope.label, "kind": "wsl",
                "available": scope.available, "coveredSources": covered_sources,
            }));
        }
        for id in &visibility.recorded {
            if let Some(rest) = id.strip_prefix("wsl:") {
                let distro = rest.split(':').next().unwrap_or("WSL");
                if visibility.sql_visible(id) && seen_wsl.insert(id) {
                    devices.push(json!({
                        "id": id, "label": format!("WSL · {distro}"), "kind": "wsl",
                        "available": false, "coveredSources": [],
                    }));
                }
            }
        }
        devices
    }

    pub(super) fn meta_details(&self) -> Result<(f64, BTreeMap<String, u64>, Vec<String>)> {
        let pricing = self.pricing()?;
        let (ui, visibility) = self.query_settings();
        let sessions = self
            .reader
            .session_counts_excluding(&visibility.excluded_distros())
            .unwrap_or_default();
        Ok((pricing.effective_fx_rate(), sessions, ui.hidden_tools))
    }

    pub(super) fn save_ui_settings(&self, data_dir: &Path, next: &UiSettings) -> Result<Value> {
        let sanitized = next.sanitized();
        sanitized.save_to_dir(data_dir)?;
        if let Some(cache) = &self.cache {
            cache.invalidate();
        }
        Ok(json!({
            "ok": true,
            "hiddenTools": sanitized.hidden_tools,
            "workspaceAliases": sanitized.workspace_aliases,
        }))
    }

    pub(super) fn session_preview(&self, params: &SessionPreviewQuery) -> Result<Value> {
        let (tool, _) = params
            .tool
            .as_deref()
            .and_then(dm_core::parse_tool_key)
            .ok_or(InvalidQuery("invalid_tool"))?;
        let session_id = params
            .session_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .ok_or(InvalidQuery("missing_session_id"))?;
        let limit = usize::try_from(params.limit.unwrap_or(80)).unwrap_or(80);
        let scope = params
            .session_scope
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(|raw| hex::decode(raw).map_err(|_| InvalidQuery("invalid_session_scope")))
            .transpose()?;
        let visibility = self.device_visibility();
        let mut paths = self
            .reader
            .session_source_files(tool, session_id, scope.as_deref())?;
        paths.retain(|p| visibility.sql_visible(&extract_scope_device(&p.to_string_lossy()).1));
        let mut preview =
            session_preview::load_preview(tool, session_id, &paths, limit, params.before)?;
        if !preview.available && visibility.sql_visible("local") {
            let scope_is_local = scope
                .as_deref()
                .and_then(|raw| std::str::from_utf8(raw).ok())
                .is_none_or(|s| extract_scope_device(s).0);
            if scope_is_local
                && let Some(target) = self.reader.resolve_desktop_host_preview_target(
                    tool,
                    session_id,
                    scope.as_deref(),
                )?
                && let Some(host_preview) = session_preview::load_desktop_host_preview(
                    tool,
                    session_id,
                    &target,
                    limit,
                    params.before,
                )?
            {
                preview = host_preview;
            }
        }
        Ok(serde_json::to_value(preview)?)
    }

    fn query_settings(&self) -> (UiSettings, DeviceVisibility) {
        let Some(dir) = self.data_dir.as_deref() else {
            return (UiSettings::default(), DeviceVisibility::default());
        };
        let app = AppSettings::load_from_dir(dir).unwrap_or_default();
        let visibility = self.visibility_for(&app);
        let ui = UiSettings {
            hidden_tools: app.hidden_tools,
            workspace_aliases: app.workspace_aliases,
        };
        (ui, visibility)
    }

    pub(super) fn reader(&self) -> &Reader {
        &self.reader
    }

    pub(super) fn invalidate_cache(&self) {
        if let Some(cache) = &self.cache {
            cache.invalidate();
        }
    }

    pub(super) fn current_pricing(&self) -> Result<PriceSettings> {
        self.pricing()
    }

    pub(super) fn save_pricing(&self, path: &Path, next: &PriceSettings) -> Result<Value> {
        if !next.fx_rate.is_finite() || next.fx_rate <= 0.0 || next.fx_rate > 1000.0 {
            return Err(InvalidQuery("invalid_fx_rate").into());
        }
        for row in &next.custom_prices {
            if row.model.trim().is_empty() {
                return Err(InvalidQuery("invalid_custom_price").into());
            }
            if !matches!(
                row.currency.to_ascii_uppercase().as_str(),
                "" | "USD" | "CNY"
            ) {
                return Err(InvalidQuery("invalid_currency").into());
            }
            for rate in [
                row.input,
                row.output,
                row.cache_hit,
                row.cache_write,
                row.cache_write_long,
            ]
            .into_iter()
            .flatten()
            {
                if !rate.is_finite() || rate < 0.0 {
                    return Err(InvalidQuery("invalid_rate").into());
                }
            }
        }
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let body = serde_json::to_string_pretty(next)?;
        let temp = path.with_extension("json.tmp");
        std::fs::write(&temp, body)?;
        std::fs::rename(&temp, path)?;
        if let Some(cache) = &self.cache {
            cache.invalidate();
        }
        Ok(json!({
            "ok": true,
            "fxRate": next.effective_fx_rate(),
            "customPrices": next.custom_prices,
            "modelAliases": next.model_aliases,
        }))
    }

    pub(super) fn sessions(&self, params: &SessionQuery) -> Result<Value> {
        let mut tool_keys = Vec::new();
        if let Some(raw_tool) = params.tool.as_deref().map(str::trim) {
            if !raw_tool.is_empty() && raw_tool != "all" {
                for part in raw_tool.split(',') {
                    let id = part.trim();
                    if id.is_empty() || id == "all" {
                        continue;
                    }
                    let _ = dm_core::parse_tool_key(id).ok_or(InvalidQuery("invalid_tool"))?;
                    if !tool_keys.iter().any(|existing| existing == id) {
                        tool_keys.push(id.to_owned());
                    }
                }
            }
        }
        let hierarchy = match params.hierarchy.as_deref().map(str::trim) {
            None | Some("" | "all") => None,
            Some("with-subs") => Some(SessionHierarchyFilter::WithSubs),
            Some("sub-only") => Some(SessionHierarchyFilter::SubOnly),
            Some(_) => return Err(InvalidQuery("invalid_hierarchy").into()),
        };
        let limit = usize::try_from(params.limit.unwrap_or(50)).unwrap_or(50);
        let offset = usize::try_from(params.offset.unwrap_or(0)).unwrap_or(0);
        let pricing = self.pricing()?;
        let (ui, visibility) = self.query_settings();
        let excluded_distros = visibility.excluded_distros();
        let kettu_labels = crate::usage_paths::kettu_agent_labels();
        let filter = SessionListFilter {
            excluded_distros: &excluded_distros,
            tool: None,
            tools: &[],
            tool_keys: &tool_keys,
            workspace: params.workspace.as_deref(),
            parent_session_id: params.parent_session_id.as_deref(),
            hierarchy,
            archived: params.archived,
            search: params.q.as_deref(),
            sort_by: params.sort_by.as_deref(),
            order: params.order.as_deref(),
            limit,
            offset,
        };
        let page = self.reader.list_sessions(&filter, &pricing)?;
        let items: Vec<Value> = page
            .items
            .into_iter()
            .map(|item| session_item_to_json(&item, &ui, &kettu_labels))
            .collect();
        let tool_labels: BTreeMap<String, String> = page
            .tool_counts
            .keys()
            .map(|key| {
                (
                    key.clone(),
                    crate::usage_paths::display_tool_label(key, &kettu_labels),
                )
            })
            .collect();
        let mut result = json!({
            "total": page.total,
            "toolCounts": page.tool_counts,
            "toolLabels": tool_labels,
            "limit": limit.clamp(1, 2000),
            "offset": offset,
        });
        result["items"] = Value::Array(items);
        Ok(result)
    }

    #[expect(
        clippy::too_many_lines,
        reason = "Assembles usage summary payload, subday points, events, and peer session counts"
    )]
    fn compute_summary(
        &self,
        ctx: &SummaryContext<'_>,
        subday: Option<SubdayWindow>,
        include_hourly: bool,
        pricing: &PriceSettings,
    ) -> Result<Value> {
        let filter = ctx.filter;
        let sql_filter = ctx.sql_filter;
        let peers = ctx.peers;
        let run_sql = ctx.selection.run_sql();
        let mut result = self.reader.usage(sql_filter, pricing)?;
        let mut points = if subday.is_some() {
            self.reader.timed_points(sql_filter, pricing)?
        } else {
            Vec::new()
        };
        let coverage = if let Some(peers) = peers {
            peers.aggregate(filter, pricing, &mut result, subday.map(|_| &mut points))
        } else {
            PeerCoverage::complete(self.peer_cache().map_or(0, PeerCache::generation))
        };
        let dates: Vec<String> = result.daily.keys().cloned().collect();

        let includes_local_events = run_sql
            && (sql_filter.local_device.is_empty()
                || sql_filter.local_device.iter().any(|d| d == "local"));
        let event_rows = if includes_local_events {
            self.reader.event_counts(sql_filter).unwrap_or_default()
        } else {
            Vec::new()
        };

        let mut kettu_labels = crate::usage_paths::kettu_agent_labels();
        if let Some(peers) = peers {
            for (slug, label) in peers.tool_labels() {
                kettu_labels.entry(slug).or_insert(label);
            }
        }
        let mut payload =
            summary_payload(&dates, &result, pricing, ctx.ui, event_rows, &kettu_labels);
        let mut session_counts = if run_sql {
            self.reader
                .session_counts_for_filter(sql_filter)
                .unwrap_or_default()
        } else {
            BTreeMap::new()
        };
        let mut includes_peers = peers.is_none();
        if let Some(peers) = peers {
            let (peer_sessions, peer_complete) = peers.session_counts(filter);
            for (tool, count) in peer_sessions {
                *session_counts.entry(tool).or_default() += count;
            }
            includes_peers = peer_complete;
        }
        let total_sessions: u64 = session_counts.values().sum();
        let sessions_by_tool: BTreeMap<String, u64> = session_counts;
        payload["sessions"] = json!({
            "total": total_sessions,
            "byTool": sessions_by_tool,
            "includesPeers": includes_peers,
        });
        payload["coverage"] = serde_json::to_value(&coverage)?;
        if let Some(window) = subday {
            payload["peerHourlyLimited"] = json!(matches!(
                coverage.status,
                "partial_requests" | "aggregate_only"
            ));
            payload["trend"] = build_subday_trend(&points, window, pricing, &kettu_labels);
            if run_sql
                && let Ok(samples) = self.reader.perf_samples(sql_filter, None)
                && let Some(perf_trend) = crate::usage_perf::build_perf_trend(
                    &samples,
                    &result.model_meta,
                    pricing,
                    &kettu_labels,
                )
            {
                payload["perfTrend"] = perf_trend;
            }
            if include_hourly {
                payload["hourlyByTool"] = build_hourly_tool_series(
                    &points,
                    ctx.now,
                    filter.from.is_some(),
                    &kettu_labels,
                );
            }
        } else {
            let slice_start = dates.len().saturating_sub(90);
            let recent_dates = &dates[slice_start..];
            let recent_labels: Vec<String> = recent_dates
                .iter()
                .map(|d| d.get(5..).unwrap_or(d).to_owned())
                .collect();
            let mut trend = json!({
                "granularity": "1d",
                "bucketMs": 86_400_000_i64,
                "labels": recent_labels,
                "rawDates": recent_dates,
            });
            trend["byTool"] = recent_series(&payload["dailyByTool"]["series"], slice_start);
            trend["byModel"] = recent_series(&payload["dailyByModel"]["series"], slice_start);
            if run_sql && !recent_dates.is_empty() {
                let min_day = recent_dates.first().map(String::as_str);
                if let Ok(samples) = self.reader.perf_samples(sql_filter, min_day) {
                    crate::usage_perf::attach_daily_perf(&mut trend, recent_dates, &samples);
                    if let Some(perf_trend) = crate::usage_perf::build_perf_trend(
                        &samples,
                        &result.model_meta,
                        pricing,
                        &kettu_labels,
                    ) {
                        payload["perfTrend"] = perf_trend;
                    }
                }
            }
            payload["trend"] = trend;
        }
        Ok(payload)
    }

    /// Return a page, the full filter's count, and a continuation cursor if more rows exist.
    ///
    /// # Errors
    /// Returns an error for invalid filters, pagination, pricing configuration or SQLite queries.
    #[allow(clippy::too_many_lines)]
    pub fn records(&self, params: &UsageQuery) -> Result<Value> {
        let filter = params.filter_at(Local::now())?;
        let selection = params.device_selection();
        let (ui, visibility) = self.query_settings();
        let allowed_sql_devices = visibility.visible_sql_devices();
        let sql_filter = build_sql_filter(&filter, &selection, &ui, allowed_sql_devices.as_deref());
        let limit = params.limit.unwrap_or(50).clamp(1, 500);
        let pricing = self.pricing()?;

        let peer_rows = selection
            .peer_arg()
            .and_then(|arg| self.peer_view(Some(&arg), &visibility, &ui))
            .filter(PeerView::has_selection)
            .map(|view| view.detail_records(&filter, &pricing))
            .unwrap_or_default();

        if !peer_rows.is_empty() || !selection.run_sql() {
            let offset = if let Some(off) = params.merged_offset()? {
                off
            } else {
                let _ = params.position()?;
                0
            };
            let need = offset.saturating_add(limit).saturating_add(1).min(50_000);
            let (mut merged, local_total) = if selection.run_sql() {
                let page = if let Some(cache) = &self.cache {
                    let (generation, cached_total) =
                        cache.cached_count(self.pricing.as_deref(), &sql_filter);
                    let page = self.reader.records_with_total(
                        &sql_filter,
                        need,
                        RecordPage::Offset(0),
                        &pricing,
                        cached_total,
                    )?;
                    if cached_total.is_none() {
                        cache.put_count(generation, sql_filter, page.total);
                    }
                    page
                } else {
                    self.reader
                        .records(&sql_filter, need, RecordPage::Offset(0), &pricing)?
                };
                (page.rows, page.total)
            } else {
                (Vec::new(), 0)
            };

            let total = local_total.saturating_add(peer_rows.len() as u64);
            merged.extend(peer_rows);
            merged.sort_by(|a, b| {
                b.record
                    .time
                    .cmp(&a.record.time)
                    .then_with(|| a.record.metadata.device.cmp(&b.record.metadata.device))
                    .then_with(|| b.record.native_id.cmp(&a.record.native_id))
            });

            let start = (offset as usize).min(merged.len());
            let end = start.saturating_add(limit as usize).min(merged.len());
            let mut rows: Vec<dm_store::PricedRecord> =
                merged.into_iter().skip(start).take(end - start).collect();
            if !ui.workspace_aliases.is_empty() {
                for row in &mut rows {
                    if let Some(alias) = ui.workspace_aliases.get(&row.record.workspace_key) {
                        alias.clone_into(&mut row.record.workspace_name);
                    }
                }
            }
            let next_offset = offset.saturating_add(u32::try_from(rows.len()).unwrap_or(0));
            let next_cursor = (u64::from(next_offset) < total && !rows.is_empty())
                .then(|| format!("m:{next_offset}"));
            let json_rows = priced_rows_to_json(&rows)?;
            return Ok(json!({
                "rows": json_rows,
                "total": total,
                "limit": limit,
                "offset": offset,
                "nextCursor": next_cursor,
            }));
        }

        let position = params.position()?;
        let mut page = if let Some(cache) = &self.cache {
            let (generation, cached_total) =
                cache.cached_count(self.pricing.as_deref(), &sql_filter);
            let page = self.reader.records_with_total(
                &sql_filter,
                limit,
                position,
                &pricing,
                cached_total,
            )?;
            if cached_total.is_none() {
                cache.put_count(generation, sql_filter, page.total);
            }
            page
        } else {
            self.reader
                .records(&sql_filter, limit, position, &pricing)?
        };
        if !ui.workspace_aliases.is_empty() {
            for row in &mut page.rows {
                if let Some(alias) = ui.workspace_aliases.get(&row.record.workspace_key) {
                    alias.clone_into(&mut row.record.workspace_name);
                }
            }
        }
        let mut value = serde_json::to_value(&page)?;
        value["rows"] = Value::Array(priced_rows_to_json(&page.rows)?);
        Ok(value)
    }

    fn pricing(&self) -> Result<PriceSettings> {
        self.pricing
            .as_deref()
            .map_or_else(|| Ok(PriceSettings::default()), load_pricing)
    }
}

struct SummaryContext<'a> {
    filter: &'a Filter,
    sql_filter: &'a Filter,
    selection: &'a DeviceSelection,
    ui: &'a UiSettings,
    allowed_sql_devices: Option<&'a [String]>,
    peers: Option<&'a PeerView>,
    now: DateTime<Local>,
    generation: u64,
}

fn previous_period_query(
    params: &UsageQuery,
    now: DateTime<Local>,
) -> Option<(UsageQuery, &'static str)> {
    if params.session.is_some() || params.day.is_some() {
        return None;
    }
    let mut prev = UsageQuery {
        tool: params.tool.clone(),
        workspace: params.workspace.clone(),
        model: params.model.clone(),
        resolved: params.resolved.clone(),
        device: params.device.clone(),
        range: Some("all".to_owned()),
        ..UsageQuery::default()
    };
    if let (Some(from), Some(to)) = (params.from, params.to) {
        let span = to.checked_sub(from)?;
        if span <= 0 {
            return None;
        }
        prev.from = Some(from.saturating_sub(span));
        prev.to = Some(from);
        return Some((prev, "period"));
    }
    let today = now.date_naive();
    if params.range.as_deref() == Some("today") {
        let yesterday = today.checked_sub_days(Days::new(1))?;
        let y_start = local_day_start_ms(yesterday)?;
        let y_end_bound = local_day_start_ms(today).unwrap_or(y_start + DAY_MS);
        let naive_same_time = yesterday.and_time(now.time());
        let y_same_time = Local
            .from_local_datetime(&naive_same_time)
            .earliest()
            .or_else(|| Local.from_local_datetime(&naive_same_time).latest())
            .map_or_else(
                || {
                    let today_start = local_day_start_ms(today).unwrap_or(now.timestamp_millis());
                    y_start.saturating_add(now.timestamp_millis().saturating_sub(today_start))
                },
                |dt| dt.timestamp_millis(),
            )
            .clamp(y_start.saturating_add(1), y_end_bound);
        prev.from = Some(y_start);
        prev.to = Some(y_same_time);
        return Some((prev, "sameTime"));
    }
    let span_days: u64 = match params.range.as_deref().unwrap_or("all") {
        "24h" => {
            let end_ms = now.timestamp_millis();
            prev.from = Some(end_ms - 2 * DAY_MS);
            prev.to = Some(end_ms - DAY_MS);
            return Some((prev, "period"));
        }
        "7d" => 7,
        "14d" => 14,
        "30d" => 30,
        "90d" => 90,
        _ => return None,
    };
    let prev_end = today.checked_sub_days(Days::new(span_days))?;
    let prev_start = prev_end.checked_sub_days(Days::new(span_days - 1))?;
    prev.start = Some(prev_start.format("%Y-%m-%d").to_string());
    prev.end = Some(prev_end.format("%Y-%m-%d").to_string());
    Some((prev, "period"))
}

fn build_sql_filter(
    base: &Filter,
    selection: &DeviceSelection,
    ui: &UiSettings,
    allowed_all_sql_devices: Option<&[String]>,
) -> Filter {
    let mut filter = base.clone();
    if !selection.run_sql() {
        filter.empty = true;
        return filter;
    }
    if let Some(allowed) = allowed_all_sql_devices {
        filter.local_device = allowed
            .iter()
            .filter(|d| selection.query_all_sql || selection.sql_devices.contains(d))
            .cloned()
            .collect();
        // An empty list normally means no SQL restriction. An empty intersection means no rows.
        filter.empty |= filter.local_device.is_empty();
    } else if !selection.query_all_sql {
        filter.local_device.clone_from(&selection.sql_devices);
    }
    if filter.tool.is_empty() {
        let mut excluded = BTreeSet::new();
        for entry in &ui.hidden_tools {
            match crate::app_settings::split_device_tool_entry(entry) {
                Some((Some(device), tool)) if device == "local" || device.starts_with("wsl:") => {
                    excluded.insert((device.to_owned(), tool.to_owned()));
                }
                Some((None, tool)) => {
                    excluded.insert(("local".to_owned(), tool.to_owned()));
                }
                _ => {}
            }
        }
        filter.excluded_device_tools = excluded.into_iter().collect();
    }
    filter
}

fn priced_rows_to_json(rows: &[dm_store::PricedRecord]) -> Result<Vec<Value>> {
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let mut value = serde_json::to_value(row)?;
        if row.record.metadata.tool_instance.is_some() {
            value["tool"] = Value::String(row.record.tool_key());
        }
        out.push(value);
    }
    Ok(out)
}

fn summary_payload(
    dates: &[String],
    result: &dm_store::Usage,
    pricing: &PriceSettings,
    ui: &UiSettings,
    event_rows: Vec<(String, i64)>,
    kettu_labels: &BTreeMap<String, String>,
) -> Value {
    let daily: Vec<_> = result
        .daily
        .iter()
        .map(|(day, totals)| ranked("date", day, totals))
        .collect();
    let tools: Vec<_> = result
        .tools
        .iter()
        .map(|(tool_key, totals)| {
            let mut value = ranked("tool", tool_key, totals);
            value["label"] = json!(crate::usage_paths::display_tool_label(
                tool_key,
                kettu_labels
            ));
            value
        })
        .collect();
    let models: Vec<_> = result
        .models
        .iter()
        .map(|(model, totals)| {
            let mut value = ranked("model", model, totals);
            if let Some((display, via)) = result.model_meta.get(model) {
                value["modelDisplay"] = json!(
                    pricing
                        .display_alias_for(display.as_str(), model)
                        .unwrap_or(display.as_str())
                );
                value["tools"] = json!(via.iter().collect::<Vec<_>>());
            }
            value
        })
        .collect();
    let workspaces: Vec<_> = result
        .workspaces
        .iter()
        .map(|(key, (name, totals))| {
            let mut value = ranked("workspaceKey", key, totals);
            value["workspaceName"] = json!(ui.display_workspace(key, name));
            if let Some((devices, via)) = result.workspace_meta.get(key) {
                value["devices"] = json!(devices.iter().collect::<Vec<_>>());
                value["tools"] = json!(via.iter().collect::<Vec<_>>());
            } else {
                value["devices"] = json!([]);
                value["tools"] = json!([]);
            }
            value
        })
        .collect();
    let event_total: i64 = event_rows.iter().map(|(_, count)| *count).sum();
    let event_by_name: Vec<_> = event_rows
        .into_iter()
        .map(|(name, count)| json!({ "name": name, "count": count }))
        .collect();
    let mut payload = json!({ "toolEvents": { "total": event_total } });
    payload["totals"] = totals_value(&result.totals);
    payload["daily"] = Value::Array(daily);
    payload["tools"] = Value::Array(tools);
    payload["models"] = Value::Array(models);
    payload["workspaces"] = Value::Array(workspaces);
    payload["dailyByTool"] = build_daily_tool_series(dates, result, kettu_labels);
    payload["dailyByModel"] = build_daily_model_series(dates, result, pricing);
    payload["toolEvents"]["byName"] = Value::Array(event_by_name);
    payload
}

/// Build the `view=daily` body: per-day rows limited to the heatmap columns,
/// with every other summary collection present but empty.
fn daily_payload(daily: &BTreeMap<String, Totals>) -> Value {
    let rows: Vec<_> = daily
        .iter()
        .map(|(day, totals)| {
            json!({
                "date": day,
                "totalTokens": totals.total_tokens,
                "requests": totals.requests,
                "costCny": totals.cost_cny,
                "inputOther": totals.tokens.input_other,
                "inputCacheRead": totals.tokens.input_cache_read,
                "inputCacheCreation": totals.tokens.input_cache_creation,
            })
        })
        .collect();
    json!({
        "view": "daily",
        "daily": rows,
        "tools": [],
        "models": [],
        "workspaces": [],
        "dailyByTool": { "dates": [], "series": [] },
        "dailyByModel": { "dates": [], "series": [] },
        "toolEvents": { "total": 0, "byName": [] },
    })
}

fn totals_value(totals: &Totals) -> Value {
    let mut item = json!(totals);
    item["cacheHitRate"] = json!(totals.cache_hit_rate());
    if let Some(speed) = totals.avg_speed_tok_s() {
        item["avgSpeed"] = json!((speed * 10.0).round() / 10.0);
    }
    if let Some(ms) = totals.avg_ttft_ms() {
        item["avgTtftMs"] = json!(ms);
        item["avgTtftApprox"] = json!(totals.avg_ttft_approx());
        item["ttftSampleCount"] = json!(totals.ttft_count);
    }
    item
}

fn ranked(key: &str, value: impl Serialize, totals: &Totals) -> Value {
    let mut item = totals_value(totals);
    item[key] = json!(value);
    item
}

fn extract_scope_device(scope: &str) -> (bool, String, String) {
    let rest = [r"\\wsl.localhost\", r"\\wsl$\"]
        .into_iter()
        .find_map(|prefix| {
            let (head, tail) = scope.split_at_checked(prefix.len())?;
            head.eq_ignore_ascii_case(prefix).then_some(tail)
        });
    if let Some(rest) = rest {
        if let Some(distro) = rest.split(['\\', '/']).next().filter(|s| !s.is_empty()) {
            return (false, format!("wsl:{distro}"), format!("WSL · {distro}"));
        }
    }
    (true, "local".to_owned(), "本机".to_owned())
}

type PerfSeries = (Vec<Option<f64>>, Vec<Option<f64>>, Vec<Option<f64>>);

fn perf_series_arrays(buckets: &[PerfBucket]) -> PerfSeries {
    let mut speed = Vec::with_capacity(buckets.len());
    let mut ttft = Vec::with_capacity(buckets.len());
    let mut cache = Vec::with_capacity(buckets.len());
    for bucket in buckets {
        speed.push(bucket.avg_speed_tok_s());
        ttft.push(bucket.avg_ttft_ms());
        cache.push(bucket.cache_hit_rate());
    }
    (speed, ttft, cache)
}

fn recent_series(series: &Value, start: usize) -> Value {
    if start == 0 {
        return series.clone();
    }
    let rows = series.as_array().expect("daily series is an array");
    Value::Array(
        rows.iter()
            .map(|row| {
                let tail = |key: &str| {
                    let values = row[key].as_array().expect("daily values are an array");
                    &values[start..]
                };
                let mut item = json!({
                    "key": row["key"],
                    "label": row["label"],
                    "values": tail("values"),
                    "valuesCost": tail("valuesCost"),
                });
                for opt_key in ["valuesSpeed", "valuesTtft", "valuesCache"] {
                    if let Some(arr) = row[opt_key].as_array() {
                        item[opt_key] = Value::Array(arr[start..].to_vec());
                    }
                }
                item
            })
            .collect(),
    )
}

fn build_daily_tool_series(
    dates: &[String],
    usage: &dm_store::Usage,
    kettu_labels: &BTreeMap<String, String>,
) -> Value {
    let mut active_tools: Vec<&String> = usage.tools.keys().collect();
    active_tools.sort_by(|left, right| {
        let l = usage.tools.get(*left).map_or(0, |t| t.total_tokens);
        let r = usage.tools.get(*right).map_or(0, |t| t.total_tokens);
        r.cmp(&l)
    });
    let series: Vec<Value> = active_tools
        .into_iter()
        .map(|tool_key| {
            let mut values = Vec::with_capacity(dates.len());
            let mut values_cost = Vec::with_capacity(dates.len());
            let mut perf_buckets = Vec::with_capacity(dates.len());
            for day in dates {
                let (tokens, cost) = usage
                    .daily_by_tool
                    .get(&(day.clone(), tool_key.clone()))
                    .copied()
                    .unwrap_or((0, 0.0));
                values.push(tokens);
                values_cost.push(cost);
                perf_buckets.push(
                    usage
                        .daily_perf_by_tool
                        .get(&(day.clone(), tool_key.clone()))
                        .copied()
                        .unwrap_or_default(),
                );
            }
            let (values_speed, values_ttft, values_cache) = perf_series_arrays(&perf_buckets);
            json!({
                "key": tool_key,
                "label": crate::usage_paths::display_tool_label(tool_key, kettu_labels),
                "values": values,
                "valuesCost": values_cost,
                "valuesSpeed": values_speed,
                "valuesTtft": values_ttft,
                "valuesCache": values_cache,
            })
        })
        .collect();
    let mut result = json!({ "dates": dates });
    result["series"] = Value::Array(series);
    result
}

fn build_daily_model_series(
    dates: &[String],
    usage: &dm_store::Usage,
    pricing: &PriceSettings,
) -> Value {
    let mut ranked_models: Vec<(&String, &Totals)> = usage.models.iter().collect();
    ranked_models.sort_by_key(|(_, totals)| std::cmp::Reverse(totals.total_tokens));
    let top: Vec<String> = ranked_models
        .into_iter()
        .take(8)
        .map(|(model, _)| model.clone())
        .collect();
    let series: Vec<Value> = top
        .into_iter()
        .map(|model| {
            let mut values = Vec::with_capacity(dates.len());
            let mut values_cost = Vec::with_capacity(dates.len());
            let mut perf_buckets = Vec::with_capacity(dates.len());
            for day in dates {
                let (tokens, cost) = usage
                    .daily_by_model
                    .get(&(day.clone(), model.clone()))
                    .copied()
                    .unwrap_or((0, 0.0));
                values.push(tokens);
                values_cost.push(cost);
                perf_buckets.push(
                    usage
                        .daily_perf_by_model
                        .get(&(day.clone(), model.clone()))
                        .copied()
                        .unwrap_or_default(),
                );
            }
            let (values_speed, values_ttft, values_cache) = perf_series_arrays(&perf_buckets);
            let display = usage
                .model_meta
                .get(&model)
                .map_or(model.as_str(), |(d, _)| d.as_str());
            let label = pricing
                .display_alias_for(display, &model)
                .unwrap_or(display);
            json!({
                "key": model,
                "label": label,
                "values": values,
                "valuesCost": values_cost,
                "valuesSpeed": values_speed,
                "valuesTtft": values_ttft,
                "valuesCache": values_cache,
            })
        })
        .collect();
    let mut result = json!({ "dates": dates });
    result["series"] = Value::Array(series);
    result
}

#[derive(Clone, Copy)]
struct SubdayWindow {
    start_ms: i64,
    end_ms: i64,
    bucket_ms: i64,
    granularity: &'static str,
    begun_hours: Option<usize>,
}

fn local_day_start_ms(day: NaiveDate) -> Option<i64> {
    let naive = day.and_hms_opt(0, 0, 0)?;
    Local
        .from_local_datetime(&naive)
        .earliest()
        .map(|dt| dt.timestamp_millis())
}

fn rolling_24h_bounds(from_ms: Option<i64>, now: DateTime<Local>) -> (i64, i64) {
    let now_ms = now.timestamp_millis();
    let current_hour_ms = now
        .with_minute(0)
        .and_then(|dt| dt.with_second(0))
        .and_then(|dt| dt.with_nanosecond(0))
        .map_or(now_ms, |dt| dt.timestamp_millis());
    let from = from_ms.unwrap_or(now_ms - DAY_MS);
    let start_ms = Local
        .timestamp_millis_opt(from)
        .earliest()
        .and_then(|dt| dt.with_minute(0)?.with_second(0)?.with_nanosecond(0))
        .map_or(current_hour_ms - 24 * HOUR_MS, |dt| dt.timestamp_millis());
    let end_ms = if now_ms > current_hour_ms {
        current_hour_ms + HOUR_MS
    } else {
        current_hour_ms
    }
    .max(start_ms + HOUR_MS);
    (start_ms, end_ms)
}

fn resolve_subday_window(
    params: &UsageQuery,
    filter: &Filter,
    now: DateTime<Local>,
) -> Option<SubdayWindow> {
    let now_ms = now.timestamp_millis();
    let current_hour_ms = now
        .with_minute(0)
        .and_then(|dt| dt.with_second(0))
        .and_then(|dt| dt.with_nanosecond(0))
        .map_or(now_ms, |dt| dt.timestamp_millis());

    // Single calendar day filter -> full 24 hourly buckets (00:00..23:00), marking elapsed hours for today.
    if let (Some(start), Some(end)) = (filter.start.as_deref(), filter.end.as_deref()) {
        if start == end && filter.from.is_none() && filter.to.is_none() {
            let day = NaiveDate::parse_from_str(start, "%Y-%m-%d").ok()?;
            let day_start = local_day_start_ms(day)?;
            let is_today = day == now.date_naive();
            return Some(SubdayWindow {
                start_ms: day_start,
                end_ms: day_start + DAY_MS,
                bucket_ms: HOUR_MS,
                granularity: "1h",
                begun_hours: is_today.then(|| (now.hour() as usize).saturating_add(1).min(24)),
            });
        }
    }

    // Explicit `24h` rolling preset -> cover the full [from, to) span including the leading partial hour.
    if params.range.as_deref() == Some("24h")
        && params.day.is_none()
        && params.start.is_none()
        && params.end.is_none()
        && params.from.is_none()
        && params.to.is_none()
    {
        let (start_ms, end_ms) = rolling_24h_bounds(filter.from, now);
        return Some(SubdayWindow {
            start_ms,
            end_ms,
            bucket_ms: HOUR_MS,
            granularity: "1h",
            begun_hours: None,
        });
    }

    // Custom [from, to) or short date span <= 5 days -> adaptive 1h / 2h / 3h buckets.
    let (raw_start, raw_end) = if let Some(from) = filter.from {
        (from, filter.to.unwrap_or(now_ms).min(now_ms + HOUR_MS))
    } else if let (Some(start), Some(end)) = (filter.start.as_deref(), filter.end.as_deref()) {
        let s = NaiveDate::parse_from_str(start, "%Y-%m-%d").ok()?;
        let e = NaiveDate::parse_from_str(end, "%Y-%m-%d").ok()?;
        let days = (e - s).num_days();
        if !(0..=4).contains(&days) {
            return None;
        }
        let s_ms = local_day_start_ms(s)?;
        let e_ms = if e >= now.date_naive() {
            current_hour_ms + HOUR_MS
        } else {
            local_day_start_ms(e)? + DAY_MS
        };
        (s_ms, e_ms)
    } else {
        return None;
    };

    let span = (raw_end - raw_start).max(HOUR_MS);
    let (granularity, bucket_ms) = if span <= 36 * HOUR_MS {
        ("1h", HOUR_MS)
    } else if span <= 72 * HOUR_MS {
        ("2h", 2 * HOUR_MS)
    } else if span <= 120 * HOUR_MS {
        ("3h", 3 * HOUR_MS)
    } else {
        return None;
    };

    // Align start down to the local hour multiple so labels are crisp (00:00, 02:00, ...).
    let bucket_hours = u32::try_from(bucket_ms / HOUR_MS).unwrap_or(1);
    let aligned_start = Local
        .timestamp_millis_opt(raw_start)
        .single()
        .and_then(|dt| {
            let h = (dt.hour() / bucket_hours) * bucket_hours;
            dt.with_hour(h)?
                .with_minute(0)?
                .with_second(0)?
                .with_nanosecond(0)
        })
        .map_or(raw_start, |dt| dt.timestamp_millis());
    let aligned_end = raw_end.max(aligned_start + bucket_ms);

    Some(SubdayWindow {
        start_ms: aligned_start,
        end_ms: aligned_end,
        bucket_ms,
        granularity,
        begun_hours: None,
    })
}

fn subday_bucket_labels(bucket_starts: &[i64], fallback_start: i64) -> Vec<String> {
    let first_day = Local
        .timestamp_millis_opt(bucket_starts[0])
        .earliest()
        .map(|dt| dt.date_naive());
    let last_day = Local
        .timestamp_millis_opt(*bucket_starts.last().unwrap_or(&fallback_start))
        .earliest()
        .map(|dt| dt.date_naive());
    let multi_day = first_day != last_day;
    bucket_starts
        .iter()
        .map(|&ms| {
            Local
                .timestamp_millis_opt(ms)
                .earliest()
                .map_or_else(String::new, |dt| {
                    if multi_day {
                        dt.format("%m-%d %H:00").to_string()
                    } else {
                        dt.format("%H:00").to_string()
                    }
                })
        })
        .collect()
}

type ToolTrend = (Vec<i64>, Vec<f64>, Vec<PerfBucket>, i64);
type ModelTrend<'a> = (&'a str, Vec<i64>, Vec<f64>, Vec<PerfBucket>, i64);

fn subday_bucket_starts(window: SubdayWindow) -> Vec<i64> {
    let mut bucket_starts = Vec::new();
    let mut cursor = window.start_ms;
    while cursor < window.end_ms && bucket_starts.len() < 96 {
        bucket_starts.push(cursor);
        cursor += window.bucket_ms;
    }
    if bucket_starts.is_empty() {
        bucket_starts.push(window.start_ms);
    }
    bucket_starts
}

fn build_subday_trend(
    points: &[TimedPoint],
    window: SubdayWindow,
    pricing: &PriceSettings,
    kettu_labels: &BTreeMap<String, String>,
) -> Value {
    let bucket_starts = subday_bucket_starts(window);
    let count = bucket_starts.len();
    let labels = subday_bucket_labels(&bucket_starts, window.start_ms);

    let mut tool_buckets: BTreeMap<&str, ToolTrend> = BTreeMap::new();
    let mut model_buckets: BTreeMap<&str, ModelTrend<'_>> = BTreeMap::new();

    for point in points {
        if point.time < window.start_ms {
            continue;
        }
        let idx =
            usize::try_from((point.time - window.start_ms) / window.bucket_ms).unwrap_or(count);
        if idx >= count {
            continue;
        }
        let tool_entry = tool_buckets
            .entry(point.tool_key.as_str())
            .or_insert_with(|| {
                (
                    vec![0; count],
                    vec![0.0; count],
                    vec![PerfBucket::default(); count],
                    0,
                )
            });
        tool_entry.0[idx] = tool_entry.0[idx].saturating_add(point.tokens);
        tool_entry.1[idx] += point.cost_cny;
        tool_entry.2[idx].merge(point.perf);
        tool_entry.3 = tool_entry.3.saturating_add(point.tokens);

        let model_entry = model_buckets.entry(&point.model).or_insert_with(|| {
            (
                &point.model_display,
                vec![0; count],
                vec![0.0; count],
                vec![PerfBucket::default(); count],
                0,
            )
        });
        model_entry.1[idx] = model_entry.1[idx].saturating_add(point.tokens);
        model_entry.2[idx] += point.cost_cny;
        model_entry.3[idx].merge(point.perf);
        model_entry.4 = model_entry.4.saturating_add(point.tokens);
    }

    let mut tool_list: Vec<_> = tool_buckets.into_iter().collect();
    tool_list.sort_by_key(|item| std::cmp::Reverse(item.1.3));
    let by_tool: Vec<Value> = tool_list
        .into_iter()
        .map(|(tool_key, (values, values_cost, perf, _))| {
            let (values_speed, values_ttft, values_cache) = perf_series_arrays(&perf);
            json!({
                "key": tool_key,
                "label": crate::usage_paths::display_tool_label(tool_key, kettu_labels),
                "values": values,
                "valuesCost": values_cost,
                "valuesSpeed": values_speed,
                "valuesTtft": values_ttft,
                "valuesCache": values_cache,
            })
        })
        .collect();

    let mut model_list: Vec<_> = model_buckets.into_iter().collect();
    model_list.sort_by_key(|item| std::cmp::Reverse(item.1.4));
    model_list.truncate(8);
    let by_model: Vec<Value> = model_list
        .into_iter()
        .map(|(model, (display, values, values_cost, perf, _))| {
            let (values_speed, values_ttft, values_cache) = perf_series_arrays(&perf);
            let label = pricing.display_alias_for(display, model).unwrap_or(display);
            json!({
                "key": model,
                "label": label,
                "values": values,
                "valuesCost": values_cost,
                "valuesSpeed": values_speed,
                "valuesTtft": values_ttft,
                "valuesCache": values_cache,
            })
        })
        .collect();

    let mut out = json!({
        "granularity": window.granularity,
        "bucketMs": window.bucket_ms,
        "labels": labels,
        "bucketStarts": bucket_starts,
    });
    out["byTool"] = Value::Array(by_tool);
    out["byModel"] = Value::Array(by_model);
    crate::usage_perf::attach_subday_perf(
        &mut out,
        window.start_ms,
        window.bucket_ms,
        count,
        points,
    );
    if let Some(begun) = window.begun_hours {
        out["begunHours"] = json!(begun);
    }
    out
}

fn build_hourly_tool_series(
    points: &[TimedPoint],
    now: DateTime<Local>,
    rolling: bool,
    kettu_labels: &BTreeMap<String, String>,
) -> Value {
    let current_hour = now.hour() as usize;
    let current_hour_ms = now
        .with_minute(0)
        .and_then(|d| d.with_second(0))
        .and_then(|d| d.with_nanosecond(0))
        .map_or_else(|| now.timestamp_millis(), |d| d.timestamp_millis());
    let (start_ms, bucket_count) = if rolling {
        let (start, end) = rolling_24h_bounds(None, now);
        let count = usize::try_from((end - start) / HOUR_MS)
            .unwrap_or(24)
            .clamp(1, 26);
        (start, count)
    } else {
        (
            local_day_start_ms(now.date_naive()).unwrap_or(current_hour_ms),
            current_hour.saturating_add(1),
        )
    };
    let labels: Vec<String> = if rolling {
        (0..bucket_count)
            .map(|offset| {
                let ts = start_ms + i64::try_from(offset).unwrap_or(0) * HOUR_MS;
                Local
                    .timestamp_millis_opt(ts)
                    .earliest()
                    .map_or_else(String::new, |dt| dt.format("%H:00").to_string())
            })
            .collect()
    } else {
        (0..bucket_count)
            .map(|hour| format!("{hour:02}:00"))
            .collect()
    };
    let mut buckets = BTreeMap::<&str, (Vec<i64>, Vec<f64>)>::new();
    for point in points {
        if point.time < start_ms {
            continue;
        }
        let Ok(idx) = usize::try_from((point.time - start_ms) / HOUR_MS) else {
            continue;
        };
        if idx >= labels.len() {
            continue;
        }
        let entry = buckets
            .entry(point.tool_key.as_str())
            .or_insert_with(|| (vec![0; labels.len()], vec![0.0; labels.len()]));
        entry.0[idx] = entry.0[idx].saturating_add(point.tokens);
        entry.1[idx] += point.cost_cny;
    }
    let series: Vec<Value> = buckets
        .into_iter()
        .map(|(tool_key, (values, values_cost))| {
            json!({
                "key": tool_key,
                "label": crate::usage_paths::display_tool_label(tool_key, kettu_labels),
                "values": values,
                "valuesCost": values_cost,
            })
        })
        .collect();
    let mut result = json!({ "labels": labels });
    result["series"] = Value::Array(series);
    result
}

fn load_pricing(path: &Path) -> Result<PriceSettings> {
    match std::fs::read_to_string(path) {
        Ok(text) => serde_json::from_str(text.trim_start_matches('\u{feff}')).map_err(|error| {
            anyhow::anyhow!(
                "invalid pricing settings: {} at line {}, column {}",
                path.display(),
                error.line(),
                error.column()
            )
        }),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(PriceSettings::default()),
        Err(error) => {
            Err(error).with_context(|| format!("could not read pricing: {}", path.display()))
        }
    }
}

fn session_item_to_json(
    item: &dm_store::SessionListItem,
    ui: &UiSettings,
    kettu_labels: &BTreeMap<String, String>,
) -> Value {
    let total_tokens = item.tokens.total();
    let input_total =
        item.tokens.input_other + item.tokens.input_cache_read + item.tokens.input_cache_creation;
    let cache_hit_rate = if input_total > 0 {
        #[expect(
            clippy::cast_precision_loss,
            reason = "display ratio from token totals"
        )]
        let rate = item.tokens.input_cache_read as f64 / input_total as f64;
        rate
    } else {
        0.0
    };
    let scope_hex = hex::encode(&item.session.key.scope);
    let scope_text = std::str::from_utf8(&item.session.key.scope).unwrap_or_default();
    let (is_local, device, device_label) = extract_scope_device(scope_text);
    let kimi_workspace_id = (item.tool == Tool::KimiCode)
        .then(|| {
            item.session
                .key
                .scope
                .split(|b| *b == 0)
                .nth(1)
                .and_then(|bytes| std::str::from_utf8(bytes).ok())
                .map(str::to_owned)
        })
        .flatten();
    json!({
        "tool": item.tool_key,
        "toolLabel": crate::usage_paths::display_tool_label(&item.tool_key, kettu_labels),
        "sessionId": item.session.key.id,
        "sessionScope": scope_hex,
        "kimiWorkspaceId": kimi_workspace_id,
        "isLocal": is_local,
        "device": device,
        "deviceLabel": device_label,
        "workspaceKey": item.session.workspace.key,
        "workspaceName": ui.display_workspace(&item.session.workspace.key, &item.session.workspace.name),
        "title": item.session.title,
        "createdAt": item.session.created_at,
        "updatedAt": item.session.updated_at,
        "archived": item.session.archived,
        "requests": item.requests,
        "totalTokens": total_tokens,
        "inputOther": item.tokens.input_other,
        "output": item.tokens.output,
        "inputCacheRead": item.tokens.input_cache_read,
        "inputCacheCreation": item.tokens.input_cache_creation,
        "cacheHitRate": cache_hit_rate,
        "costCny": item.cost_cny,
        "unpricedRequests": item.unpriced_requests,
        "primaryModel": item.primary_model,
        "parentSessionId": item.session.relation.parent_session_id,
        "parentTitle": item.parent_title,
        "parentTool": item.parent_tool,
        "sessionOrigin": item.session.relation.session_origin,
        "threadSource": item.session.relation.thread_source,
        "subsessionCount": item.subsession_count,
        "hostLinked": item.host_linked,
        "hostOnly": item.host_only,
        "hostSessionId": item.host_session_id,
        "takeoverLinked": item.takeover_linked,
    })
}

#[cfg(test)]
mod tests {
    use chrono::TimeZone;

    use super::*;

    #[test]
    fn scope_detects_wsl_without_splitting_unicode() {
        assert!(extract_scope_device("中文路径中文路径").0);
        assert_eq!(extract_scope_device(r"\\WSL$\Ubuntu\路径").1, "wsl:Ubuntu");
        assert_eq!(
            extract_scope_device(r"\\wsl.localhost\Debian\路径").1,
            "wsl:Debian"
        );
    }

    #[test]
    fn calendar_and_rolling_ranges_use_different_boundaries() -> Result<()> {
        let now = Local
            .with_ymd_and_hms(2035, 6, 4, 13, 30, 0)
            .single()
            .context("fixed midday fixture")?;
        let week = UsageQuery {
            range: Some("7d".into()),
            ..UsageQuery::default()
        }
        .filter_at(now)?;
        assert_eq!(week.start.as_deref(), Some("2035-05-29"));
        assert_eq!(week.end.as_deref(), Some("2035-06-04"));
        assert_eq!(week.from, None);
        let rolling = UsageQuery {
            range: Some("24h".into()),
            ..UsageQuery::default()
        }
        .filter_at(now)?;
        assert_eq!(rolling.start, None);
        assert_eq!(rolling.from, Some(now.timestamp_millis() - 86_400_000));
        assert_eq!(rolling.to, Some(now.timestamp_millis()));
        Ok(())
    }

    #[test]
    fn device_scope_splits_sql_and_peer_devices_cleanly() -> Result<()> {
        let now = Local::now();
        let wsl = UsageQuery {
            device: Some("wsl:Ubuntu:fixture".into()),
            ..UsageQuery::default()
        };
        assert!(!wsl.filter_at(now)?.empty);
        let wsl_sel = wsl.device_selection();
        assert!(!wsl_sel.query_all_sql);
        assert_eq!(wsl_sel.sql_devices, vec!["wsl:Ubuntu:fixture"]);
        assert_eq!(wsl_sel.peer_devices, Vec::<String>::new());

        let peer_only = UsageQuery {
            device: Some("peer:abc".into()),
            ..UsageQuery::default()
        };
        assert!(!peer_only.filter_at(now)?.empty);
        let peer_sel = peer_only.device_selection();
        assert!(!peer_sel.run_sql());
        assert_eq!(peer_sel.peer_devices, vec!["peer:abc"]);

        let mixed = UsageQuery {
            device: Some("local,wsl:Ubuntu:fixture,peer:abc".into()),
            ..UsageQuery::default()
        };
        let mixed_sel = mixed.device_selection();
        assert!(!mixed_sel.query_all_sql);
        assert_eq!(mixed_sel.sql_devices, vec!["local", "wsl:Ubuntu:fixture"]);
        assert_eq!(mixed_sel.peer_devices, vec!["peer:abc"]);

        let unknown = UsageQuery {
            device: Some("unknown-id".into()),
            ..UsageQuery::default()
        };
        let unknown_sel = unknown.device_selection();
        assert!(!unknown_sel.run_sql());
        assert!(unknown_sel.peer_arg().is_none());

        let all = UsageQuery {
            device: Some("all".into()),
            ..UsageQuery::default()
        };
        let all_sel = all.device_selection();
        assert!(all_sel.query_all_sql && all_sel.query_all_peers);
        assert_eq!(all_sel.sql_devices, Vec::<String>::new());
        Ok(())
    }

    #[test]
    fn subday_window_adapts_granularity_to_span() -> Result<()> {
        let now = Local
            .with_ymd_and_hms(2035, 6, 4, 13, 30, 0)
            .single()
            .context("fixed midday fixture")?;

        let today_q = UsageQuery {
            range: Some("today".into()),
            ..UsageQuery::default()
        };
        let today_w = resolve_subday_window(&today_q, &today_q.filter_at(now)?, now)
            .context("today should use 1h buckets")?;
        assert_eq!(today_w.granularity, "1h");
        assert_eq!(today_w.bucket_ms, 3_600_000);
        assert_eq!(today_w.begun_hours, Some(14));
        assert_eq!(today_w.end_ms - today_w.start_ms, 86_400_000);

        let h24_q = UsageQuery {
            range: Some("24h".into()),
            ..UsageQuery::default()
        };
        let h24_w = resolve_subday_window(&h24_q, &h24_q.filter_at(now)?, now)
            .context("24h should use 1h buckets")?;
        assert_eq!(h24_w.granularity, "1h");

        let two_day_q = UsageQuery {
            start: Some("2035-06-02".into()),
            end: Some("2035-06-04".into()),
            ..UsageQuery::default()
        };
        let two_day_w = resolve_subday_window(&two_day_q, &two_day_q.filter_at(now)?, now)
            .context("<=72h custom range should use 2h buckets")?;
        assert_eq!(two_day_w.granularity, "2h");
        assert_eq!(two_day_w.bucket_ms, 7_200_000);

        let four_day_q = UsageQuery {
            start: Some("2035-05-31".into()),
            end: Some("2035-06-03".into()),
            ..UsageQuery::default()
        };
        let four_day_w = resolve_subday_window(&four_day_q, &four_day_q.filter_at(now)?, now)
            .context("<=120h custom range should use 3h buckets")?;
        assert_eq!(four_day_w.granularity, "3h");
        assert_eq!(four_day_w.bucket_ms, 10_800_000);

        let week_q = UsageQuery {
            range: Some("7d".into()),
            ..UsageQuery::default()
        };
        assert!(resolve_subday_window(&week_q, &week_q.filter_at(now)?, now).is_none());
        Ok(())
    }

    #[test]
    fn subday_trend_populates_both_tools_and_models() -> Result<()> {
        let now = Local
            .with_ymd_and_hms(2035, 6, 4, 13, 30, 0)
            .single()
            .context("fixed midday fixture")?;
        let q = UsageQuery {
            range: Some("today".into()),
            ..UsageQuery::default()
        };
        let w = resolve_subday_window(&q, &q.filter_at(now)?, now).context("today window")?;
        let points = vec![
            TimedPoint {
                time: w.start_ms + 1_000,
                tool: Tool::Codex,
                tool_key: Tool::Codex.id().to_owned(),
                model: "gpt-5".into(),
                model_display: "GPT-5".into(),
                tokens: 1_200,
                cost_cny: 0.42,
                perf: PerfBucket::from_contributions(
                    Some((400, 4000)),
                    Some((650, 1, 0)),
                    800,
                    1000,
                ),
                speed: Some((400, 4000)),
                ttft_ms: Some(650),
                cache_read: 800,
                cache_write: 100,
                input_other: 100,
            },
            TimedPoint {
                time: w.start_ms + 3_600_000 + 5_000,
                tool: Tool::Antigravity,
                tool_key: Tool::Antigravity.id().to_owned(),
                model: "gemini-2.5-pro".into(),
                model_display: "Gemini 2.5 Pro".into(),
                tokens: 3_400,
                cost_cny: 1.15,
                perf: PerfBucket::from_contributions(
                    Some((600, 3000)),
                    Some((420, 1, 0)),
                    1800,
                    2000,
                ),
                speed: Some((600, 3000)),
                ttft_ms: Some(420),
                cache_read: 1800,
                cache_write: 100,
                input_other: 100,
            },
        ];
        let trend = build_subday_trend(&points, w, &PriceSettings::default(), &BTreeMap::new());
        assert_eq!(trend["granularity"], "1h");
        assert_eq!(trend["labels"].as_array().map(Vec::len), Some(24));
        assert_eq!(trend["begunHours"], 14);
        assert_eq!(trend["byTool"].as_array().map(Vec::len), Some(2));
        assert_eq!(trend["byModel"].as_array().map(Vec::len), Some(2));
        assert_eq!(trend["byModel"][0]["key"], "gemini-2.5-pro");
        assert_eq!(trend["byModel"][0]["values"][1], 3_400);
        assert_eq!(trend["byModel"][1]["key"], "gpt-5");
        assert_eq!(trend["byModel"][1]["values"][0], 1_200);
        Ok(())
    }

    #[test]
    fn trend_tail_keeps_daily_model_labels_costs_and_zero_days_aligned() {
        let series = json!([{
            "key": "model",
            "label": "Alias",
            "values": [900, 0, 20],
            "valuesCost": [90.0, 0.0, 2.0],
        }]);
        let tail = recent_series(&series, 1);
        assert_eq!(tail[0]["key"], "model");
        assert_eq!(tail[0]["label"], "Alias");
        assert_eq!(tail[0]["values"], json!([0, 20]));
        assert_eq!(tail[0]["valuesCost"], json!([0.0, 2.0]));
        assert_eq!(recent_series(&series, 0), series);
    }

    #[test]
    fn records_merges_remote_peer_details_with_device_label_and_pagination() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let (usage, _worker) = crate::usage::UsageState::initialize(crate::usage::Options {
            data_dir: dir.path().to_path_buf(),
            sources: dm_collect::SOURCES
                .iter()
                .map(|s| {
                    (
                        s.tool,
                        dm_collect::Locations::new(dir.path().join(s.tool.id())),
                    )
                })
                .collect(),
            legacy_db: None,
            pricing: None,
            include_wsl: false,
            wsl_distros: Vec::new(),
            skip_synced_distros: true,
            scan_interval_sec: 300,
            path_settings: None,
        })?;
        crate::app_settings::AppSettings::update_in_dir(dir.path(), |app| {
            app.sync.session_peers = vec![crate::app_settings::SessionPeerEntry {
                device: "xiaoxin".into(),
                base_url: "ssh-tunnel://192.168.3.175:3849".into(),
                token: "tok".into(),
                enabled: true,
                ssh_tunnel: None,
                ssh_target: None,
            }];
            Ok(())
        })?;

        let now_ms = chrono::Utc::now().timestamp_millis();
        let day = chrono::Local::now().format("%Y-%m-%d").to_string();
        let peer_summary: crate::sync::Summary = serde_json::from_value(json!({
            "version": 7,
            "device": "xiaoxin",
            "deviceId": "peer-xiaoxin-1",
            "generatedAt": chrono::Utc::now().to_rfc3339(),
            "requestsDays": [day],
            "requests": [
                {"t": now_ms - 10_000, "l": "codex", "m": "gpt-5", "iv": 100, "o": 40, "d": day},
                {"t": now_ms - 5_000, "l": "claude-code", "m": "claude-sonnet-4-6", "iv": 200, "o": 80, "d": day}
            ]
        }))?;
        let cache = usage.query().peer_cache().context("peer_cache")?;
        cache.upsert_remote_peer(dir.path(), "xiaoxin", peer_summary)?;

        let page1 = usage.query().records(&UsageQuery {
            device: Some("all".into()),
            limit: Some(1),
            ..UsageQuery::default()
        })?;
        assert_eq!(page1["total"], 2);
        assert_eq!(page1["rows"].as_array().map(Vec::len), Some(1));
        assert_eq!(page1["rows"][0]["device"], "xiaoxin");
        assert_eq!(page1["rows"][0]["tool"], "claude-code");
        let cursor = page1["nextCursor"]
            .as_str()
            .context("nextCursor")?
            .to_owned();
        assert!(cursor.starts_with("m:"));

        let page2 = usage.query().records(&UsageQuery {
            device: Some("all".into()),
            limit: Some(1),
            after: Some(cursor),
            ..UsageQuery::default()
        })?;
        assert_eq!(page2["rows"].as_array().map(Vec::len), Some(1));
        assert_eq!(page2["rows"][0]["device"], "xiaoxin");
        assert_eq!(page2["rows"][0]["tool"], "codex");
        assert!(page2["nextCursor"].is_null());
        Ok(())
    }

    #[test]
    fn previous_period_today_aligns_to_yesterday_same_time() -> Result<()> {
        let now = Local
            .with_ymd_and_hms(2035, 6, 4, 13, 30, 0)
            .single()
            .context("fixed midday fixture")?;
        let q = UsageQuery {
            range: Some("today".into()),
            ..UsageQuery::default()
        };
        let (prev, mode) = previous_period_query(&q, now).context("today comparison")?;
        assert_eq!(mode, "sameTime");
        let expected_from = Local
            .with_ymd_and_hms(2035, 6, 3, 0, 0, 0)
            .single()
            .context("y_start")?
            .timestamp_millis();
        let expected_to = Local
            .with_ymd_and_hms(2035, 6, 3, 13, 30, 0)
            .single()
            .context("y_to")?
            .timestamp_millis();
        assert_eq!(prev.from, Some(expected_from));
        assert_eq!(prev.to, Some(expected_to));
        Ok(())
    }

    #[test]
    fn today_summary_includes_24h_baseline_and_recent_daily() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store_path = dir.path();
        let (mut writer, reader) = dm_store::Writer::open(store_path)?;
        let now = Local::now();
        let today = now.date_naive();
        let yesterday = today.checked_sub_days(Days::new(1)).context("yesterday")?;
        let yesterday_str = yesterday.format("%Y-%m-%d").to_string();
        let today_str = today.format("%Y-%m-%d").to_string();
        let y_noon = Local
            .from_local_datetime(&yesterday.and_hms_opt(12, 0, 0).context("noon")?)
            .earliest()
            .context("y_noon")?
            .timestamp_millis();
        let y_late = Local
            .from_local_datetime(&yesterday.and_hms_opt(22, 0, 0).context("late")?)
            .earliest()
            .context("y_late")?
            .timestamp_millis();
        let t_morning = local_day_start_ms(today).context("today start")? + 1_000;
        let mk_row =
            |key: &[u8], time: i64, day: String, input: i64, output: i64| dm_core::UsageRow {
                key: key.to_vec(),
                record: dm_core::Record {
                    tool: Tool::Codex,
                    time,
                    day,
                    model: "gpt-5".into(),
                    model_display: "GPT-5".into(),
                    model_resolved: "gpt-5".into(),
                    workspace_key: "/proj".into(),
                    workspace_name: "proj".into(),
                    session: None,
                    native_id: None,
                    tokens: dm_core::Tokens {
                        input_other: input,
                        output,
                        ..dm_core::Tokens::default()
                    },
                    cache_creation_short: None,
                    cache_creation_long: None,
                    requests: 1,
                    metadata: dm_core::RecordMetadata {
                        first_token_ms: (time == t_morning).then_some(321),
                        ttft_approx: true,
                        ..dm_core::RecordMetadata::default()
                    },
                    rate_key: None,
                },
                session_key: None,
            };
        writer.sync(
            Tool::Codex,
            &[
                mk_row(b"r1", y_noon, yesterday_str.clone(), 1_000, 200),
                mk_row(b"r2", y_late, yesterday_str, 500, 100),
                mk_row(b"r3", t_morning, today_str, 200, 50),
            ],
            &[],
            &[],
            &dm_core::CheckpointUpdate {
                identity: Vec::new(),
                reset: false,
                changed: BTreeMap::new(),
                removed: Vec::new(),
            },
        )?;
        drop(writer);

        let query = LocalUsage::with_cache(
            reader,
            None,
            Some(store_path.to_path_buf()),
            Arc::new(UsageCache::new()),
        );
        let res = query.summary(&UsageQuery {
            range: Some("today".into()),
            prev: Some("1".into()),
            ..UsageQuery::default()
        })?;
        assert_eq!(res["compareMode"], "sameTime");
        assert_eq!(res["trend"]["labels"].as_array().map(Vec::len), Some(24));
        assert_eq!(
            res["trend"]["hourAverage"].as_array().map(Vec::len),
            Some(24)
        );
        assert_eq!(res["trend"]["hourBaselineDays"], 1);
        assert_eq!(res["trend"]["hourAverage"][12], 1200.0);
        assert_eq!(res["trend"]["hourAverage"][22], 600.0);
        assert_eq!(res["recentDaily"].as_array().map(Vec::len), Some(7));
        assert_eq!(res["recentDaily"][6]["totalTokens"], 250);
        assert_today_ttft(&query, now, &res)
    }

    const DAILY_COLUMNS: [&str; 7] = [
        "date",
        "totalTokens",
        "requests",
        "costCny",
        "inputOther",
        "inputCacheRead",
        "inputCacheCreation",
    ];

    fn assert_daily_matches_full(full: &Value, daily: &Value) {
        assert_eq!(daily["view"], "daily");
        let (full_days, daily_days) = (full["daily"].as_array(), daily["daily"].as_array());
        assert_eq!(daily_days.map(Vec::len), full_days.map(Vec::len));
        for (full_row, daily_row) in full_days.unwrap().iter().zip(daily_days.unwrap()) {
            for column in DAILY_COLUMNS {
                assert_eq!(daily_row[column], full_row[column], "column {column}");
            }
            assert_eq!(
                daily_row.as_object().map(serde_json::Map::len),
                Some(DAILY_COLUMNS.len())
            );
        }
        for key in ["tools", "models", "workspaces"] {
            assert_eq!(daily[key], json!([]));
        }
        for key in ["dailyByTool", "dailyByModel"] {
            assert_eq!(daily[key], json!({ "dates": [], "series": [] }));
        }
        assert_eq!(daily["toolEvents"], json!({ "total": 0, "byName": [] }));
        for key in [
            "totals",
            "trend",
            "previousTotals",
            "recentDaily",
            "coverage",
            "sessions",
        ] {
            assert!(daily.get(key).is_none(), "{key} must be skipped");
        }
    }

    /// Three days of Codex + Claude Code rows with cache tokens across two workspaces.
    /// Keeps the store directory alive for as long as the queries run.
    struct DailyFixture {
        query: LocalUsage,
        store_path: PathBuf,
        first_day: String,
        _dir: tempfile::TempDir,
    }

    fn daily_fixture() -> Result<DailyFixture> {
        let dir = tempfile::tempdir()?;
        let store_path = dir.path();
        let (mut writer, reader) = dm_store::Writer::open(store_path)?;
        let today = Local::now().date_naive();
        let days = [
            today
                .checked_sub_days(Days::new(2))
                .context("two days ago")?,
            today.checked_sub_days(Days::new(1)).context("yesterday")?,
            today,
        ];
        let day_keys: Vec<String> = days
            .iter()
            .map(|day| day.format("%Y-%m-%d").to_string())
            .collect();
        let checkpoint = dm_core::CheckpointUpdate {
            identity: Vec::new(),
            reset: false,
            changed: BTreeMap::new(),
            removed: Vec::new(),
        };
        let codex = [
            daily_row(
                b"c0",
                Tool::Codex,
                &day_keys[0],
                3,
                "/proj",
                (1_000, 4_000, 200),
            )?,
            daily_row(b"c1", Tool::Codex, &day_keys[1], 5, "/other", (700, 0, 0))?,
            daily_row(
                b"c2",
                Tool::Codex,
                &day_keys[2],
                1,
                "/proj",
                (300, 900, 100),
            )?,
        ];
        let claude = [
            daily_row(
                b"k0",
                Tool::ClaudeCode,
                &day_keys[1],
                9,
                "/proj",
                (2_000, 8_000, 600),
            )?,
            daily_row(
                b"k1",
                Tool::ClaudeCode,
                &day_keys[2],
                2,
                "/other",
                (100, 0, 300),
            )?,
        ];
        writer.sync(Tool::Codex, &codex, &[], &[], &checkpoint)?;
        writer.sync(Tool::ClaudeCode, &claude, &[], &[], &checkpoint)?;
        drop(writer);

        let query = LocalUsage::with_cache(
            reader,
            None,
            Some(store_path.to_path_buf()),
            Arc::new(UsageCache::new()),
        );
        Ok(DailyFixture {
            query,
            store_path: store_path.to_path_buf(),
            first_day: day_keys[0].clone(),
            _dir: dir,
        })
    }

    /// One stored request at `hour` on `day`, carrying `(input_other, cache_read, cache_creation)`.
    fn daily_row(
        key: &[u8],
        tool: Tool,
        day: &str,
        hour: u32,
        workspace: &str,
        tokens: (i64, i64, i64),
    ) -> Result<dm_core::UsageRow> {
        let (input_other, cache_read, cache_creation) = tokens;
        let date = NaiveDate::parse_from_str(day, "%Y-%m-%d").context("fixture day")?;
        let time =
            local_day_start_ms(date).context("fixture day start")? + i64::from(hour) * HOUR_MS;
        Ok(dm_core::UsageRow {
            key: key.to_vec(),
            record: dm_core::Record {
                tool,
                time,
                day: day.to_owned(),
                model: "gpt-5".into(),
                model_display: "GPT-5".into(),
                model_resolved: "gpt-5".into(),
                workspace_key: workspace.into(),
                workspace_name: workspace.into(),
                session: None,
                native_id: None,
                tokens: dm_core::Tokens {
                    input_other,
                    output: 50,
                    input_cache_read: cache_read,
                    input_cache_creation: cache_creation,
                },
                cache_creation_short: None,
                cache_creation_long: None,
                requests: 1,
                metadata: dm_core::RecordMetadata::default(),
                rate_key: None,
            },
            session_key: None,
        })
    }

    #[test]
    fn daily_view_matches_full_daily_and_never_shares_its_cache() -> Result<()> {
        let fixture = daily_fixture()?;
        let (query, first_day) = (&fixture.query, fixture.first_day.as_str());
        let params = UsageQuery {
            range: Some("90d".into()),
            prev: Some("1".into()),
            ..UsageQuery::default()
        };
        let daily_params = UsageQuery {
            view: Some("daily".into()),
            ..params.clone()
        };

        // Daily first on a fresh cache: the full entry must still compute in full.
        let daily = query.shared_summary(&daily_params)?;
        let full = query.shared_summary(&params)?;
        assert_eq!(full["daily"].as_array().map(Vec::len), Some(3));
        assert_eq!(full["models"].as_array().map(Vec::len), Some(1));
        assert_eq!(full["tools"].as_array().map(Vec::len), Some(2));
        assert_eq!(full["workspaces"].as_array().map(Vec::len), Some(2));
        assert!(full["previousTotals"].is_object());
        assert!(full["trend"].is_object());
        assert_daily_matches_full(&full, &daily);
        let rows = daily["daily"].as_array().context("daily rows")?;
        assert_eq!(rows[0]["date"], first_day);
        assert_eq!(rows[1]["inputCacheRead"], 8_000);
        assert_eq!(rows[1]["inputOther"], 2_700);
        assert_eq!(rows[1]["inputCacheCreation"], 600);
        assert_eq!(rows[1]["requests"], 2);
        assert_eq!(rows[2]["inputCacheCreation"], 400);

        // Neither entry may be served for the other view at the same filter.
        // (`prev` copies the cached full entry to attach `previousTotals`, so the
        // identity check uses the plain full query.)
        let plain = UsageQuery {
            range: Some("90d".into()),
            ..UsageQuery::default()
        };
        let plain_full = query.shared_summary(&plain)?;
        assert_eq!(plain_full["models"].as_array().map(Vec::len), Some(1));
        assert!(Arc::ptr_eq(&query.shared_summary(&plain)?, &plain_full));
        assert!(Arc::ptr_eq(&query.shared_summary(&daily_params)?, &daily));
        Ok(())
    }

    #[test]
    fn daily_view_honors_tool_workspace_and_hidden_tool_filters() -> Result<()> {
        let fixture = daily_fixture()?;
        let query = &fixture.query;
        let params = UsageQuery {
            range: Some("90d".into()),
            ..UsageQuery::default()
        };
        let daily_params = UsageQuery {
            view: Some("daily".into()),
            ..params.clone()
        };

        // Hidden tools, tool and workspace filters apply identically to both views.
        let scoped = UsageQuery {
            tool: Some("codex".into()),
            workspace: Some("/other".into()),
            range: Some("90d".into()),
            ..UsageQuery::default()
        };
        let scoped_daily = UsageQuery {
            view: Some("daily".into()),
            ..scoped.clone()
        };
        let scoped_full = query.shared_summary(&scoped)?;
        let scoped_daily = query.shared_summary(&scoped_daily)?;
        assert_eq!(scoped_daily["daily"].as_array().map(Vec::len), Some(1));
        assert_eq!(scoped_daily["daily"][0]["totalTokens"], 750);
        assert_daily_matches_full(&scoped_full, &scoped_daily);

        AppSettings::update_in_dir(&fixture.store_path, |app| {
            app.hidden_tools = vec!["claude-code".into()];
            Ok(())
        })?;
        query.invalidate_cache();
        let hidden_full = query.shared_summary(&params)?;
        let hidden_daily = query.shared_summary(&daily_params)?;
        assert_eq!(hidden_full["tools"].as_array().map(Vec::len), Some(1));
        assert_eq!(hidden_daily["daily"][1]["requests"], 1);
        assert_ne!(hidden_daily["daily"][1]["inputCacheRead"], 8_000);
        assert_daily_matches_full(&hidden_full, &hidden_daily);

        let unknown = UsageQuery {
            view: Some("weekly".into()),
            ..UsageQuery::default()
        };
        let error = query
            .shared_summary(&unknown)
            .expect_err("unknown view is rejected");
        assert_eq!(
            error.downcast_ref::<InvalidQuery>().map(|e| e.0),
            Some("invalid_view")
        );
        Ok(())
    }

    fn assert_today_ttft(query: &LocalUsage, now: DateTime<Local>, res: &Value) -> Result<()> {
        let params = UsageQuery {
            range: Some("today".into()),
            ..UsageQuery::default()
        };
        let filter = params.filter_at(now)?;
        let ctx = SummaryContext {
            filter: &filter,
            sql_filter: &filter,
            selection: &params.device_selection(),
            ui: &UiSettings::default(),
            allowed_sql_devices: None,
            peers: None,
            now,
            generation: 0,
        };
        let quick = query.compute_totals_only(&filter, &ctx, &PriceSettings::default())?;
        for item in [
            &quick,
            &res["totals"],
            &res["tools"][0],
            &res["models"][0],
            &res["daily"][0],
            &res["workspaces"][0],
        ] {
            assert_eq!(item["avgTtftMs"], 321);
            assert_eq!(item["avgTtftApprox"], true);
            assert_eq!(item["ttftSampleCount"], 1);
            assert!(item.get("ttftSumMs").is_none());
        }
        for key in ["avgTtftMs", "avgTtftApprox", "ttftSampleCount"] {
            assert!(res["recentDaily"][5].get(key).is_none());
        }
        Ok(())
    }

    #[test]
    fn remote_peer_session_drilldown_aggregates_summary_and_filters_records() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let (usage, _worker) = crate::usage::UsageState::initialize(crate::usage::Options {
            data_dir: dir.path().to_path_buf(),
            sources: dm_collect::SOURCES
                .iter()
                .map(|s| {
                    (
                        s.tool,
                        dm_collect::Locations::new(dir.path().join(s.tool.id())),
                    )
                })
                .collect(),
            legacy_db: None,
            pricing: None,
            include_wsl: false,
            wsl_distros: Vec::new(),
            skip_synced_distros: true,
            scan_interval_sec: 300,
            path_settings: None,
        })?;
        crate::app_settings::AppSettings::update_in_dir(dir.path(), |app| {
            app.sync.session_peers = vec![crate::app_settings::SessionPeerEntry {
                device: "xiaoxin".into(),
                base_url: "ssh-tunnel://192.168.3.175:3849".into(),
                token: "tok".into(),
                enabled: true,
                ssh_tunnel: None,
                ssh_target: None,
            }];
            Ok(())
        })?;

        let now_ms = chrono::Utc::now().timestamp_millis();
        let day = chrono::Local::now().format("%Y-%m-%d").to_string();
        let sid_target = "11111111-2222-3333-4444-555555555555";
        let sid_other = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
        let peer_summary: crate::sync::Summary = serde_json::from_value(json!({
            "version": 7,
            "device": "xiaoxin",
            "deviceId": "peer-xiaoxin-1",
            "generatedAt": chrono::Utc::now().to_rfc3339(),
            "days": {
                (&day): {
                    "codex": {
                        "gpt-5": { "i": 900, "o": 300, "req": 4 }
                    }
                }
            },
            "requestsDays": [&day],
            "requests": [
                { "i": "r-target", "t": now_ms - 10_000, "l": "codex", "m": "gpt-5", "iv": 100, "o": 40, "d": &day, "s": sid_target },
                { "i": "r-other", "t": now_ms - 5_000, "l": "codex", "m": "gpt-5", "iv": 500, "o": 200, "d": &day, "s": sid_other }
            ]
        }))?;
        let cache = usage.query().peer_cache().context("peer_cache")?;
        cache.upsert_remote_peer(dir.path(), "xiaoxin", peer_summary)?;

        let peer_device_id = usage
            .query()
            .devices()
            .into_iter()
            .find(|d| d["label"] == "xiaoxin")
            .and_then(|d| d["id"].as_str().map(str::to_owned))
            .context("peer device id")?;

        let drill_query = UsageQuery {
            device: Some(peer_device_id),
            session: Some(sid_target.to_owned()),
            range: Some("all".into()),
            ..UsageQuery::default()
        };
        let summary = usage.query().summary(&drill_query)?;
        assert_eq!(summary["totals"]["totalTokens"], 140);
        assert_eq!(summary["totals"]["requests"], 1);

        let records = usage.query().records(&drill_query)?;
        assert_eq!(records["total"], 1);
        let rows = records["rows"].as_array().context("records rows")?;
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["nativeId"], "r-target");
        assert_eq!(rows[0]["totalTokens"], 140);

        // Session drilldowns opened from the sessions list address the peer by its
        // configured device name (`peer:<device>`) rather than the stable peer id.
        let by_name_query = UsageQuery {
            device: Some("peer:xiaoxin".to_owned()),
            session: Some(sid_target.to_owned()),
            range: Some("all".into()),
            ..UsageQuery::default()
        };
        let summary = usage.query().summary(&by_name_query)?;
        assert_eq!(summary["totals"]["totalTokens"], 140);
        assert_eq!(summary["totals"]["requests"], 1);
        let records = usage.query().records(&by_name_query)?;
        assert_eq!(records["total"], 1);
        let rows = records["rows"].as_array().context("records rows")?;
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["nativeId"], "r-target");

        // An unknown peer name must not leak another peer's session.
        let unknown_query = UsageQuery {
            device: Some("peer:someone-else".to_owned()),
            ..by_name_query
        };
        let records = usage.query().records(&unknown_query)?;
        assert_eq!(records["total"], 0);
        Ok(())
    }

    #[test]
    fn rolling_24h_trend_and_hourly_series_include_leading_partial_hour() -> Result<()> {
        let now = Local
            .with_ymd_and_hms(2035, 6, 4, 16, 35, 0)
            .single()
            .context("fixed mid-hour fixture")?;
        let q = UsageQuery {
            range: Some("24h".into()),
            ..UsageQuery::default()
        };
        let filter = q.filter_at(now)?;
        let from_ms = filter.from.context("24h from")?;
        let to_ms = filter.to.context("24h to")?;
        let window =
            resolve_subday_window(&q, &filter, now).context("24h should produce subday window")?;
        assert!(window.start_ms <= from_ms);
        assert!(to_ms <= window.end_ms);

        // Point inside the leading partial hour [yesterday 16:35, yesterday 17:00)
        // and point inside the trailing partial hour [today 16:00, today 16:35).
        let leading_time = from_ms + 5 * 60_000;
        let trailing_time = to_ms - 5 * 60_000;
        let mk_point = |time: i64, tokens: i64| TimedPoint {
            time,
            tool: Tool::Codex,
            tool_key: Tool::Codex.id().to_owned(),
            model: "gemini-neon".into(),
            model_display: "Gemini Neon".into(),
            tokens,
            cost_cny: 1.0,
            perf: PerfBucket::default(),
            speed: None,
            ttft_ms: None,
            cache_read: 0,
            cache_write: 0,
            input_other: tokens,
        };
        let points = vec![
            mk_point(leading_time, 1_000),
            mk_point(trailing_time, 2_500),
        ];

        let mut pricing = PriceSettings::default();
        pricing
            .model_aliases
            .insert("gemini-4-neon".into(), "Canonical Neon".into());

        let trend = build_subday_trend(&points, window, &pricing, &BTreeMap::new());
        let labels = trend["labels"].as_array().context("trend labels")?;
        assert_eq!(labels.len(), 25);
        let tool_vals = trend["byTool"][0]["values"]
            .as_array()
            .context("byTool values")?;
        let tool_sum: i64 = tool_vals.iter().filter_map(Value::as_i64).sum();
        assert_eq!(tool_sum, 3_500);
        assert_eq!(tool_vals[0], 1_000);
        assert_eq!(tool_vals[24], 2_500);
        // Canonical alias resolution applies through display_alias_for.
        assert_eq!(trend["byModel"][0]["label"], "Canonical Neon");

        let hourly = build_hourly_tool_series(&points, now, true, &BTreeMap::new());
        let hourly_vals = hourly["series"][0]["values"]
            .as_array()
            .context("hourly values")?;
        assert_eq!(hourly_vals.len(), 25);
        assert_eq!(hourly_vals[0], 1_000);
        assert_eq!(hourly_vals[24], 2_500);
        Ok(())
    }

    #[test]
    fn summary_and_daily_model_series_use_display_alias_for_precedence() {
        let mut pricing = PriceSettings::default();
        pricing
            .model_aliases
            .insert("gemini-4-neon".into(), "Canonical Neon".into());
        pricing
            .model_aliases
            .insert("Gemini Carbon".into(), "Raw Carbon".into());
        pricing
            .model_aliases
            .insert("gemini-4-carbon".into(), "Canonical Carbon".into());

        let mut usage = dm_store::Usage::default();
        let day = "2035-06-04".to_owned();
        usage.models.insert("gemini-neon".into(), Totals::default());
        usage.model_meta.insert(
            "gemini-neon".into(),
            (
                "Gemini Neon".into(),
                BTreeSet::from(["antigravity".to_owned()]),
            ),
        );
        usage
            .daily_by_model
            .insert((day.clone(), "gemini-neon".into()), (100, 0.1));

        usage
            .models
            .insert("gemini-4-carbon".into(), Totals::default());
        usage.model_meta.insert(
            "gemini-4-carbon".into(),
            (
                "Gemini Carbon".into(),
                BTreeSet::from(["antigravity".to_owned()]),
            ),
        );
        usage
            .daily_by_model
            .insert((day.clone(), "gemini-4-carbon".into()), (200, 0.2));

        let payload = summary_payload(
            std::slice::from_ref(&day),
            &usage,
            &pricing,
            &UiSettings::default(),
            Vec::new(),
            &BTreeMap::new(),
        );
        let models = payload["models"].as_array().expect("models array");
        let neon = models
            .iter()
            .find(|m| m["model"] == "gemini-neon")
            .expect("neon row");
        assert_eq!(neon["modelDisplay"], "Canonical Neon");
        let carbon = models
            .iter()
            .find(|m| m["model"] == "gemini-4-carbon")
            .expect("carbon row");
        assert_eq!(carbon["modelDisplay"], "Raw Carbon");

        let series = payload["dailyByModel"]["series"]
            .as_array()
            .expect("dailyByModel series");
        let neon_s = series
            .iter()
            .find(|m| m["key"] == "gemini-neon")
            .expect("neon series");
        assert_eq!(neon_s["label"], "Canonical Neon");
        let carbon_s = series
            .iter()
            .find(|m| m["key"] == "gemini-4-carbon")
            .expect("carbon series");
        assert_eq!(carbon_s["label"], "Raw Carbon");
    }
}
