//! Quota consumption and sample read APIs.
//!
//! Provider cards contribute presentation metadata and usage-attribution context. All sample
//! identity resolution, device scoping, deduplication, and quarantine decisions live in `index`.

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::sync::Arc;

use axum::Json;
use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use chrono::{DateTime, Days, Local, NaiveDate, TimeZone, Utc};
use serde::Deserialize;
use serde_json::json;

use super::estimator::{
    QuotaConsumptionItem, QuotaConsumptionQuery, QuotaSample, UsageEntry, compute_quota_consumption,
};
use super::identity::{AccountIdentity, ingest_account};
use super::index::{ResolvedSampleIndex, SampleBucket};
#[cfg(test)]
use super::sample_time;
use super::{
    ProviderQuota, QuotaService, QuotaVisibility, RETENTION_MS, load_samples, quota_path_matches,
    spawn_background_peer_quota_refresh, store,
};
use crate::app_settings::AppSettings;
use crate::routes::AppState;
use crate::usage_cache::LoadCache;
use dm_core::Tool;
use dm_store::Filter;

#[derive(Default, Deserialize)]
pub struct ConsumptionQuery {
    pub device: Option<String>,
    pub range: Option<String>,
    pub start: Option<String>,
    pub end: Option<String>,
    pub day: Option<String>,
    pub from: Option<i64>,
    pub to: Option<i64>,
    #[serde(alias = "tool")]
    pub provider: Option<String>,
    #[serde(rename = "accountKey")]
    pub account_key: Option<String>,
}

pub(super) fn resolve_consumption_window(
    params: &ConsumptionQuery,
    now: DateTime<Local>,
) -> Option<(i64, i64)> {
    // A day drill-down can inherit the parent chart's exact bounds.
    if let Some(day_raw) = params.day.as_deref() {
        let day = NaiveDate::parse_from_str(day_raw, "%Y-%m-%d").ok()?;
        let from = Local
            .from_local_datetime(&day.and_hms_opt(0, 0, 0)?)
            .earliest()?
            .timestamp_millis();
        let next_day = day.checked_add_days(Days::new(1))?;
        let to = Local
            .from_local_datetime(&next_day.and_hms_opt(0, 0, 0)?)
            .earliest()?
            .timestamp_millis();
        return Some((from, to.checked_sub(1)?));
    }
    if let (Some(from), Some(to)) = (params.from, params.to) {
        return (from <= to).then_some((from, to));
    }
    if let Some(from) = params.from {
        let to = now.timestamp_millis();
        return (from <= to).then_some((from, to));
    }
    if params.to.is_some() {
        return None;
    }
    if let (Some(start_raw), Some(end_raw)) = (params.start.as_deref(), params.end.as_deref()) {
        let start = NaiveDate::parse_from_str(start_raw, "%Y-%m-%d").ok()?;
        let end = NaiveDate::parse_from_str(end_raw, "%Y-%m-%d").ok()?;
        if start > end {
            return None;
        }
        let from = Local
            .from_local_datetime(&start.and_hms_opt(0, 0, 0)?)
            .earliest()?
            .timestamp_millis();
        let end_next = end.checked_add_days(Days::new(1))?;
        let to = Local
            .from_local_datetime(&end_next.and_hms_opt(0, 0, 0)?)
            .earliest()?
            .timestamp_millis();
        return Some((from, to.checked_sub(1)?));
    }
    let now_ms = now.timestamp_millis();
    let today = now.date_naive();
    let start_of_day = |date: NaiveDate| -> Option<i64> {
        Some(
            Local
                .from_local_datetime(&date.and_hms_opt(0, 0, 0)?)
                .earliest()?
                .timestamp_millis(),
        )
    };
    let from = match params.range.as_deref().unwrap_or("today") {
        "24h" => now_ms - 86_400_000,
        "today" => start_of_day(today)?,
        "7d" => start_of_day(today.checked_sub_days(Days::new(6))?)?,
        "14d" => start_of_day(today.checked_sub_days(Days::new(13))?)?,
        "30d" => start_of_day(today.checked_sub_days(Days::new(29))?)?,
        "90d" | "all" => now_ms - RETENTION_MS,
        _ => return None,
    };
    Some((from, now_ms))
}

fn provider_tool_and_label(provider: &str, account_key: &str) -> (&'static str, String) {
    match super::registry::provider_def(provider) {
        Some(def) => (def.tool.map_or(def.id, Tool::id), def.label.to_owned()),
        None => ("unknown", format!("{provider} ({account_key})")),
    }
}

pub(super) fn device_label(device: &str) -> &str {
    match device.trim() {
        "" | "local" => "本机",
        other => other,
    }
}

pub(super) fn sample_device_label(sample: &QuotaSample) -> &str {
    device_label(sample.device.as_deref().unwrap_or("local"))
}

pub(super) fn matches_account_device(device: Option<&str>, devices: &[String]) -> bool {
    devices.is_empty()
        || device.is_none_or(|id| devices.iter().any(|d| device_label(d) == device_label(id)))
}

// Directory-sync devices need not have a configured session peer.
pub(super) fn session_peer_enabled(app: &AppSettings, device: &str) -> Option<bool> {
    app.sync
        .session_peers
        .iter()
        .find(|p| p.device == device)
        .map(|p| p.enabled)
}

fn push_device_label(
    map: &mut BTreeMap<SampleBucket, Vec<String>>,
    bucket: &SampleBucket,
    label: &str,
) {
    let trimmed = label.trim();
    if trimmed.is_empty() {
        return;
    }
    let list = map.entry(bucket.clone()).or_default();
    if !list.iter().any(|existing| existing == trimmed) {
        if trimmed == "本机" {
            list.insert(0, trimmed.to_owned());
        } else {
            list.push(trimmed.to_owned());
        }
    }
}

fn has_verified_card(
    devices: &BTreeMap<String, BTreeSet<String>>,
    device: &str,
    provider: &str,
) -> bool {
    devices
        .get(device)
        .is_some_and(|providers| providers.contains(provider))
}

fn provider_bucket(
    index: &ResolvedSampleIndex,
    quota: &ProviderQuota,
    device: &str,
) -> Option<(SampleBucket, String)> {
    let bucket = index
        .bucket_for_key_on_device(device, &quota.provider, &quota.account_key)
        .or_else(|| {
            let account = ingest_account(
                device,
                &quota.provider,
                &quota.account_key,
                quota.source.as_deref(),
            )
            .ok()?;
            Some(SampleBucket::from_account(account))
        })?;
    let key = bucket.account_key();
    Some((bucket, key))
}

#[derive(Clone)]
struct ConsumptionIdentity {
    provider: String,
    tool: String,
    label: String,
    attribution_supported: bool,
}

#[expect(
    clippy::too_many_arguments,
    reason = "Internal accumulator passes bucket metadata maps explicitly"
)]
fn note_provider(
    index: &ResolvedSampleIndex,
    quota: &ProviderQuota,
    device: &str,
    card_buckets: &mut BTreeSet<SampleBucket>,
    account_keys: &mut BTreeMap<SampleBucket, String>,
    devices_by_bucket: &mut BTreeMap<SampleBucket, Vec<String>>,
    plan_type_by_bucket: &mut BTreeMap<SampleBucket, String>,
    identities: &mut BTreeMap<(SampleBucket, String), ConsumptionIdentity>,
) {
    let Some((bucket, key)) = provider_bucket(index, quota, device) else {
        return;
    };
    card_buckets.insert(bucket.clone());
    account_keys.entry(bucket.clone()).or_insert(key);
    if let Some(plan) = quota
        .plan_type
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        plan_type_by_bucket
            .entry(bucket.clone())
            .or_insert_with(|| plan.to_owned());
    }
    if quota.available
        && !quota.windows.is_empty()
        && quota
            .account_state
            .as_deref()
            .is_none_or(|state| state == "current")
    {
        push_device_label(devices_by_bucket, &bucket, device_label(device));
    }
    let attribution = !matches!(bucket, SampleBucket::Named { .. })
        && super::registry::provider_def(&quota.provider)
            .is_some_and(|def| def.supports_attribution);
    for window in &quota.windows {
        identities
            .entry((bucket.clone(), window.kind.clone()))
            .or_insert_with(|| ConsumptionIdentity {
                provider: quota.provider.clone(),
                tool: quota.tool.clone(),
                label: quota.label.clone(),
                attribution_supported: attribution,
            });
    }
}

#[allow(clippy::too_many_arguments, clippy::too_many_lines)]
pub(super) fn build_consumption_items<'a>(
    cached_providers: &[ProviderQuota],
    remote_peers: &[(String, Vec<ProviderQuota>)],
    peer_summaries: &[Arc<crate::sync::Summary>],
    index: &ResolvedSampleIndex,
    records: impl IntoIterator<Item = &'a UsageEntry, IntoIter: Clone>,
    from_ms: i64,
    to_ms: i64,
    filter_provider: Option<&str>,
    filter_account_key: Option<&str>,
) -> Vec<QuotaConsumptionItem> {
    // The index quarantines polluted observations itself. A verified card additionally proves
    // that a pure legacy default on the same device is stale, even before its first new sample.
    let mut verified_card_devices: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    let summary_cards: Vec<_> = peer_summaries
        .iter()
        .map(|summary| (summary.device.as_str(), summary.peer_provider_quotas()))
        .collect();
    let cards =
        cached_providers
            .iter()
            .map(|quota| ("local", quota))
            .chain(remote_peers.iter().flat_map(|(device, cards)| {
                cards.iter().map(move |quota| (device.as_str(), quota))
            }))
            .chain(
                summary_cards
                    .iter()
                    .flat_map(|(device, cards)| cards.iter().map(move |quota| (*device, quota))),
            );
    let mut kimi_defaults = BTreeMap::<&str, BTreeSet<&str>>::new();
    let mut active_kimi = BTreeSet::new();
    for (device, quota) in cards.clone() {
        match AccountIdentity::decode(&quota.provider, &quota.account_key) {
            Ok(AccountIdentity::Verified { .. }) => {
                verified_card_devices
                    .entry(device.to_owned())
                    .or_default()
                    .insert(quota.provider.clone());
            }
            Ok(AccountIdentity::Credential { .. }) => {
                let key = quota.account_key.as_str();
                kimi_defaults.entry(key).or_default().insert(device);
                if quota.available
                    && !quota.windows.is_empty()
                    && quota
                        .account_state
                        .as_deref()
                        .is_none_or(|s| s == "current")
                {
                    active_kimi.insert((device, key));
                }
            }
            _ => {}
        }
    }
    let mut sampled_kimi = BTreeSet::new();
    let mut suppressed_buckets = BTreeSet::new();
    let mut card_buckets = BTreeSet::new();
    let mut account_keys = BTreeMap::new();
    let mut devices_by_bucket = BTreeMap::new();
    let mut plan_type_by_bucket = BTreeMap::new();
    let mut identities = BTreeMap::new();

    for (device, quota) in cards {
        if has_verified_card(&verified_card_devices, device, &quota.provider)
            && AccountIdentity::decode(&quota.provider, &quota.account_key)
                .is_ok_and(|identity| identity.is_legacy_default())
        {
            continue;
        }
        note_provider(
            index,
            quota,
            device,
            &mut card_buckets,
            &mut account_keys,
            &mut devices_by_bucket,
            &mut plan_type_by_bucket,
            &mut identities,
        );
    }

    for resolved in index.series_heads() {
        let sample = &resolved.sample;
        let device = sample.device.as_deref().unwrap_or("local");
        if resolved.bucket.is_legacy_default()
            && has_verified_card(&verified_card_devices, device, &sample.provider)
        {
            suppressed_buckets.insert(resolved.bucket.clone());
            continue;
        }
        account_keys
            .entry(resolved.bucket.clone())
            .or_insert_with(|| sample.account_key.clone());
        if matches!(resolved.bucket, SampleBucket::Credential { .. }) {
            kimi_defaults
                .entry(sample.account_key.as_str())
                .or_default()
                .insert(device);
        }
        identities
            .entry((resolved.bucket.clone(), sample.window.clone()))
            .or_insert_with(|| {
                let (tool, label) = provider_tool_and_label(&sample.provider, &sample.account_key);
                let supports = super::registry::provider_def(&sample.provider)
                    .is_some_and(|def| def.supports_attribution);
                ConsumptionIdentity {
                    provider: sample.provider.clone(),
                    tool: tool.to_owned(),
                    label,
                    attribution_supported: supports
                        && !matches!(resolved.bucket, SampleBucket::Named { .. }),
                }
            });
    }

    for resolved in index.in_range(from_ms, to_ms) {
        let sample = &resolved.sample;
        if matches!(resolved.bucket, SampleBucket::Credential { .. }) {
            let pair = (
                sample.device.as_deref().unwrap_or("local"),
                sample.account_key.as_str(),
            );
            if active_kimi.contains(&pair) {
                sampled_kimi.insert(pair);
            }
        }
        push_device_label(
            &mut devices_by_bucket,
            &resolved.bucket,
            sample_device_label(sample),
        );
    }

    let records = records.into_iter();
    // Prevent double-counting usage when multiple distinct accounts share the same
    // (provider, device) without account-level usage attribution evidence.
    let mut accounts_per_provider_device: BTreeMap<(String, String), BTreeSet<SampleBucket>> =
        BTreeMap::new();
    for (bucket, _window) in identities.keys() {
        if suppressed_buckets.contains(bucket) {
            continue;
        }
        let provider = bucket.provider().as_str().to_owned();
        let devices = devices_by_bucket.get(bucket).map_or(&[][..], Vec::as_slice);
        for dev in devices {
            accounts_per_provider_device
                .entry((provider.clone(), dev.clone()))
                .or_default()
                .insert(bucket.clone());
        }
    }
    let mut per_bucket: BTreeMap<SampleBucket, Vec<QuotaConsumptionItem>> = BTreeMap::new();
    for ((bucket, window), identity) in identities {
        if suppressed_buckets.contains(&bucket)
            || !filter_provider
                .is_none_or(|provider| quota_path_matches(&identity.provider, provider))
            || filter_account_key.is_some_and(|key| {
                index.bucket_for_key(&identity.provider, key).as_ref() != Some(&bucket)
                    && bucket.account_key() != key
            })
        {
            continue;
        }
        let Some(account_key) = account_keys.get(&bucket) else {
            continue;
        };
        let devices = devices_by_bucket
            .get(&bucket)
            .map_or(&[][..], Vec::as_slice);
        let ambiguous_multi_account = devices.iter().any(|dev| {
            accounts_per_provider_device
                .get(&(identity.provider.clone(), dev.clone()))
                .is_some_and(|set| set.len() > 1)
        });
        let mut item = compute_quota_consumption(
            &QuotaConsumptionQuery {
                provider: &identity.provider,
                tool: &identity.tool,
                label: &identity.label,
                account_key,
                bucket: &bucket,
                window: &window,
                from_ms,
                to_ms,
                attribution_supported: identity.attribution_supported && !ambiguous_multi_account,
            },
            index,
            records
                .clone()
                .filter(|entry| matches_account_device(entry.device.as_deref(), devices)),
        );
        // An old fallback hash may survive a successful /me lookup. Never hide a
        // sampled window, or an empty account still needed on another device.
        if item.status == "no_samples"
            && kimi_defaults
                .get(account_key.as_str())
                .is_some_and(|origins| {
                    origins.iter().all(|device| {
                        sampled_kimi.iter().any(|(active_device, key)| {
                            active_device == device && *key != account_key
                        })
                    })
                })
        {
            continue;
        }
        item.devices = devices.to_vec();
        item.plan_type = plan_type_by_bucket.get(&bucket).cloned();
        per_bucket.entry(bucket).or_default().push(item);
    }
    // Active-in-window gating: unbacked historical sample-only buckets (e.g. an orphan
    // `antigravity:cli:<hash>` with 0 or 1 isolated sample and no active/cached account card)
    // must not render as blank ghost cards unless explicitly requested via `accountKey`.
    let mut items = Vec::new();
    for (bucket, bucket_items) in per_bucket {
        let backed_by_card = card_buckets.contains(&bucket);
        let has_computable_delta = bucket_items.iter().any(|item| item.delta_percent.is_some());
        if filter_account_key.is_none() && !backed_by_card && !has_computable_delta {
            continue;
        }
        items.extend(bucket_items);
    }
    items
}

#[derive(Clone, Eq, PartialEq)]
pub(super) struct SampleKey {
    device: Option<String>,
    visibility: u64,
    disabled: Vec<String>,
    peers: Vec<String>,
    peer_generation: u64,
}

// One retained history, not one copy per range or account. Range-dependent
// anchors, coverage, card metadata and device labels are always recomputed.
pub(super) type SampleIndexCache = LoadCache<(SampleKey, Option<i64>), Arc<ResolvedSampleIndex>, 1>;
pub(super) type AttributionCache = LoadCache<Filter, Arc<Vec<UsageEntry>>, 8>;

impl QuotaService {
    fn consumption_index(
        &self,
        data_dir: &Path,
        peers: &[Arc<crate::sync::Summary>],
        selected: impl Fn(&str) -> bool,
        key: SampleKey,
    ) -> anyhow::Result<Arc<ResolvedSampleIndex>> {
        let cutoff = Utc::now().timestamp_millis() - RETENTION_MS;
        let (revision, first_retained) = self.store.sample_span(cutoff)?;
        self.sample_index
            .get_or_load(&(key, first_retained), revision, || {
                let mut samples = store::samples_since(data_dir, cutoff)?;
                samples.retain(|sample| selected(sample.device.as_deref().unwrap_or("local")));
                for peer in peers {
                    samples.extend(peer.peer_quota_samples());
                }
                store::apply_aliases(data_dir, &mut samples);
                Ok(Arc::new(ResolvedSampleIndex::new(samples)))
            })
    }

    #[expect(
        clippy::cast_precision_loss,
        reason = "usage attribution uses floating point totals"
    )]
    fn local_attribution(
        &self,
        from: i64,
        to: i64,
        allowed: Option<Vec<String>>,
    ) -> anyhow::Result<Arc<Vec<UsageEntry>>> {
        let query = self.usage.query();
        let generation = query.cache_generation();
        let reader = query.reader();
        let Some((first, last)) = reader.usage_span(from, to)? else {
            return Ok(Arc::default());
        };
        let filter = Filter {
            empty: allowed.as_ref().is_some_and(Vec::is_empty),
            local_device: allowed.unwrap_or_default(),
            from: Some(first),
            to: last.checked_add(1),
            ..Filter::default()
        };
        let load = || {
            let pricing = query.current_pricing()?;
            let mut groups = BTreeMap::new();
            reader.stream_quota_usage(&filter, &pricing, |row, cost| {
                let device = row
                    .metadata
                    .device
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(super::default_local_device);
                let key = (device, row.tool, row.model_resolved);
                let entry = groups
                    .entry(key)
                    .or_insert_with_key(|(device, tool, model)| UsageEntry {
                        device: Some(device.clone()),
                        time: row.time,
                        tool: *tool,
                        model_resolved: model.clone(),
                        input_other: 0.0,
                        input_cache_read: 0.0,
                        input_cache_creation: 0.0,
                        output: 0.0,
                        cost_cny: 0.0,
                    });
                entry.input_other += row.tokens.input_other as f64;
                entry.input_cache_read += row.tokens.input_cache_read as f64;
                entry.input_cache_creation += row.tokens.input_cache_creation as f64;
                entry.output += row.tokens.output as f64;
                entry.cost_cny += cost;
            })?;
            Ok(Arc::new(groups.into_values().collect()))
        };
        if let Some(generation) = generation.filter(|_| !self.usage.is_legacy()) {
            self.attributed_usage.get_or_load(&filter, generation, load)
        } else {
            load()
        }
    }
}

// Historical snapshots can supply plan metadata but never active device labels.
fn restore_plans(items: &mut [QuotaConsumptionItem], disk: &[ProviderQuota]) {
    for item in items.iter_mut().filter(|item| item.plan_type.is_none()) {
        item.plan_type = disk
            .iter()
            .find(|quota| quota.provider == item.provider && quota.account_key == item.account_key)
            .and_then(|quota| quota.plan_type.clone());
    }
}

/// Pure read-only interval quota consumption endpoint for Insights and Quota drilldowns.
pub async fn quota_consumption_get(
    State(state): State<Arc<AppState>>,
    Query(params): Query<ConsumptionQuery>,
) -> Response {
    let Some((from_ms, to_ms)) = resolve_consumption_window(&params, Local::now()) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "invalid_range" })),
        )
            .into_response();
    };
    let (mut cached_providers, disk) = state.quota.cached_provider_views().await;
    let (mut remote_peers, needs_refresh) = state.quota.read_cached_remote_peers();
    if needs_refresh && !state.remote_node.configured_peer_names().is_empty() {
        spawn_background_peer_quota_refresh(&state);
    }
    let svc = Arc::clone(&state.quota);
    let data_dir = state.usage.snapshot().data_dir;
    match tokio::task::spawn_blocking(move || {
        let app = AppSettings::load_from_dir(&data_dir).unwrap_or_default();
        let peer_generation = svc
            .usage
            .query()
            .peer_cache()
            .map_or(0, crate::sync::PeerCache::generation);
        let visibility = svc.usage.query().visibility_for(&app);
        let selected = |device: &str| {
            visibility.matches(device, params.device.as_deref())
                && session_peer_enabled(&app, device) != Some(false)
        };
        cached_providers.retain(|quota| selected(&quota.device));
        remote_peers.retain(|(device, _)| {
            selected(device) && session_peer_enabled(&app, device) == Some(true)
        });
        let peer_summaries: Vec<_> = visibility
            .summaries
            .iter()
            .filter(|peer| selected(&peer.device))
            .cloned()
            .collect();
        let key = SampleKey {
            device: params.device.clone(),
            visibility: visibility.visibility_version(),
            disabled: app
                .sync
                .session_peers
                .iter()
                .filter(|peer| !peer.enabled)
                .map(|peer| peer.device.clone())
                .collect(),
            peers: peer_summaries
                .iter()
                .map(|peer| peer.device.clone())
                .collect(),
            peer_generation,
        };
        let index = svc.consumption_index(&data_dir, &peer_summaries, selected, key)?;
        let local = svc.local_attribution(from_ms, to_ms, visibility.visible_sql_devices())?;
        let peers: Vec<_> = peer_summaries
            .iter()
            .flat_map(|peer| peer.peer_quota_usage_entries(from_ms, to_ms.saturating_add(1)))
            .collect();
        let records = local
            .iter()
            .filter(|entry| entry.device.as_deref().is_none_or(selected))
            .chain(&peers);
        let mut items = build_consumption_items(
            &cached_providers,
            &remote_peers,
            &peer_summaries,
            &index,
            records,
            from_ms,
            to_ms,
            params.provider.as_deref(),
            params.account_key.as_deref(),
        );
        if selected("local") {
            restore_plans(&mut items, &disk);
        }
        // Same display switch as `/api/quota`; it hides rows and touches no data.
        let tool_visibility = QuotaVisibility::from_settings(&app);
        items.retain(|item| !tool_visibility.is_hidden(&item.provider));
        Ok::<_, anyhow::Error>(json!({
            "from": from_ms,
            "to": to_ms,
            "items": items,
        }))
    })
    .await
    {
        Ok(Ok(body)) => Json(body).into_response(),
        Ok(Err(_)) | Err(_) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "consumption_unavailable" })),
        )
            .into_response(),
    }
}

#[derive(Default, Deserialize)]
pub struct SamplesQuery {
    #[serde(alias = "tool")]
    pub provider: Option<String>,
    pub window: Option<String>,
    pub hours: Option<i64>,
    pub range: Option<String>,
    #[serde(rename = "accountKey")]
    pub account_key: Option<String>,
    #[serde(rename = "changesOnly")]
    pub changes_only: Option<String>,
    pub device: Option<String>,
    pub limit: Option<usize>,
    pub offset: Option<usize>,
}

fn sample_matches_account(
    index: &ResolvedSampleIndex,
    bucket: &SampleBucket,
    sample: &QuotaSample,
    key: &str,
) -> bool {
    index.bucket_for_key(&sample.provider, key).as_ref() == Some(bucket)
        || bucket.account_key() == key
}

fn filter_and_page_samples(
    samples: Vec<QuotaSample>,
    params: &SamplesQuery,
) -> (Vec<QuotaSample>, usize) {
    let hours = params
        .hours
        .unwrap_or(if params.range.as_deref() == Some("7d") {
            168
        } else {
            24
        })
        .clamp(1, 24 * 90);
    let cutoff = Utc::now().timestamp_millis() - hours * 3_600_000;
    let index = ResolvedSampleIndex::new(samples);
    let mut last_values = BTreeMap::new();
    let mut filtered = Vec::new();
    for entry in index.in_range(cutoff, i64::MAX) {
        let sample = &entry.sample;
        if !params
            .provider
            .as_deref()
            .is_none_or(|provider| quota_path_matches(&sample.provider, provider))
            || params
                .account_key
                .as_deref()
                .is_some_and(|key| !sample_matches_account(&index, &entry.bucket, sample, key))
            || params
                .window
                .as_deref()
                .is_some_and(|kind| !matches!(kind, "" | "all") && kind != sample.window)
        {
            continue;
        }
        if params.changes_only.as_deref() == Some("1") {
            let value = (sample.used_percent, sample.resets_at.clone());
            if last_values
                .insert((entry.bucket.clone(), sample.window.clone()), value.clone())
                .is_some_and(|previous| previous == value)
            {
                continue;
            }
        }
        filtered.push(sample);
    }

    let total = filtered.len();
    if let Some(limit) = params.limit {
        filtered = filtered
            .into_iter()
            .rev()
            .skip(params.offset.unwrap_or(0))
            .take(limit.clamp(1, 500))
            .collect();
    }
    (filtered.into_iter().cloned().collect(), total)
}

pub(crate) fn query_local_samples(
    data_dir: &Path,
    params: &SamplesQuery,
) -> (Vec<QuotaSample>, usize) {
    let mut samples = load_samples(data_dir);
    for sample in &mut samples {
        if sample.device.is_none() {
            sample.device = Some("local".to_owned());
        }
    }
    filter_and_page_samples(samples, params)
}

fn samples_query_string(params: &SamplesQuery) -> String {
    let Ok(mut url) = reqwest::Url::parse("http://localhost/") else {
        return String::new();
    };
    {
        let mut pairs = url.query_pairs_mut();
        if let Some(provider) = params.provider.as_deref() {
            pairs.append_pair("provider", provider);
        }
        if let Some(window) = params.window.as_deref() {
            pairs.append_pair("window", window);
        }
        if let Some(hours) = params.hours {
            pairs.append_pair("hours", &hours.to_string());
        }
        if let Some(range) = params.range.as_deref() {
            pairs.append_pair("range", range);
        }
        if let Some(account_key) = params.account_key.as_deref() {
            pairs.append_pair("accountKey", account_key);
        }
        if let Some(changes_only) = params.changes_only.as_deref() {
            pairs.append_pair("changesOnly", changes_only);
        }
    }
    url.query()
        .map_or_else(String::new, |query| format!("?{query}"))
}

async fn peer_samples(state: &Arc<AppState>, device: String, query: &str) -> Vec<QuotaSample> {
    let cache_key = format!("{device}|{query}");
    if let Some((cached, stale)) = state.quota.read_cached_remote_samples(&cache_key) {
        if stale {
            let background_key = format!("peer-qsamples:{cache_key}");
            if let Some(guard) = crate::extensions::cache::try_begin_refresh(background_key) {
                let background_state = Arc::clone(state);
                let background_device = device.clone();
                let background_query = query.to_owned();
                let background_cache_key = cache_key.clone();
                tokio::spawn(async move {
                    let _guard = guard;
                    if let Some(fresh) = background_state
                        .remote_node
                        .fetch_peer_quota_samples(&background_device, &background_query)
                        .await
                    {
                        background_state
                            .quota
                            .store_remote_samples(background_cache_key, fresh);
                    }
                });
            }
        }
        cached
    } else {
        let fetched = state
            .remote_node
            .fetch_peer_quota_samples(&device, query)
            .await;
        if let Some(fresh) = &fetched {
            state.quota.store_remote_samples(cache_key, fresh.clone());
        }
        fetched.unwrap_or_default()
    }
}

pub async fn quota_samples_get(
    State(state): State<Arc<AppState>>,
    Query(params): Query<SamplesQuery>,
) -> Response {
    let device = params
        .device
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("local")
        .to_owned();
    let query_string = samples_query_string(&params);
    let query = state.usage.query().clone();
    let Ok(visibility) = tokio::task::spawn_blocking(move || query.device_visibility()).await
    else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    let mut remote_samples = Vec::new();
    if device != "local" {
        for name in state.remote_node.configured_peer_names() {
            if visibility.matches(&name, Some(&device)) {
                remote_samples.extend(peer_samples(&state, name, &query_string).await);
            }
        }
    }

    let data_dir = state.usage.snapshot().data_dir;
    match tokio::task::spawn_blocking(move || {
        let mut samples = load_samples(&data_dir);
        for sample in &mut samples {
            sample.device.get_or_insert_with(|| "local".to_owned());
        }
        samples.extend(remote_samples);
        for peer in visibility.visible_summaries().iter() {
            if visibility.matches(&peer.device, Some(&device)) {
                samples.extend(peer.peer_quota_samples());
            }
        }
        samples.retain(|sample| {
            visibility.matches(sample.device.as_deref().unwrap_or("local"), Some(&device))
        });
        let (samples, total) = filter_and_page_samples(samples, &params);
        json!({ "samples": samples, "total": total })
    })
    .await
    {
        Ok(body) => Json(body).into_response(),
        Err(_) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "samples_unavailable" })),
        )
            .into_response(),
    }
}

#[cfg(test)]
mod tests {
    use dm_core::Tool;

    use super::*;

    fn card(account_key: &str, label: &str, device: &str) -> ProviderQuota {
        ProviderQuota {
            provider: "antigravity".into(),
            tool: "antigravity".into(),
            label: label.into(),
            available: true,
            reason: None,
            source: Some("hub-rpc".into()),
            plan_type: None,
            credits_balance: None,
            reset_credits: None,
            account_key: account_key.into(),
            fetched_at: Some("2026-12-14T01:30:00Z".into()),
            windows: vec![super::super::QuotaWindow {
                kind: "session".into(),
                label: "Session".into(),
                used_percent: 0.0,
                resets_at: Some("2026-12-14T06:00:00Z".into()),
                amounts: None,
            }],
            device: device.into(),
            device_label: device_label(device).into(),
            balances: None,
            account_state: None,
            transport_source: None,
            freshness: None,
            last_error: None,
        }
    }

    fn sample(account_key: &str, sampled_at: &str, used_percent: f64) -> QuotaSample {
        QuotaSample {
            provider: "antigravity".into(),
            window: "session".into(),
            sampled_at: sampled_at.into(),
            used_percent,
            resets_at: Some("2026-12-14T06:00:00Z".into()),
            account_key: account_key.into(),
            source: "auto".into(),
            device: None,
            capture_source: None,
            identity_kind: None,
        }
    }

    fn verified_sample(
        account_key: &str,
        sampled_at: &str,
        used_percent: f64,
        device: &str,
    ) -> QuotaSample {
        QuotaSample {
            device: Some(device.into()),
            capture_source: Some("hub-rpc".into()),
            identity_kind: Some("verified-account".into()),
            ..sample(account_key, sampled_at, used_percent)
        }
    }

    #[test]
    fn kimi_defaults_merge_across_devices_and_only_hide_superseded_empty_hashes() {
        let key = "kimi:default:419e080a99cf0338";
        let old = "kimi:default:bc1004b1d150497c";
        let kimi = |key, device| {
            let mut quota = card(key, "Kimi", device);
            quota.provider = "kimi".into();
            quota.tool = "kimi-code".into();
            quota.source = Some("api-key".into());
            let mut weekly = quota.windows[0].clone();
            weekly.kind = "weekly".into();
            quota.windows.push(weekly);
            quota
        };
        let mut samples = Vec::new();
        for (device, source) in [("local", "api-key"), ("wsl", "oauth-login")] {
            for (window, end) in [("session", 32.0), ("weekly", 14.0)] {
                for (time, used) in [
                    ("2026-12-14T00:30:00Z", 10.0),
                    ("2026-12-14T01:30:00Z", end),
                ] {
                    samples.push(QuotaSample {
                        provider: "kimi".into(),
                        device: Some(device.into()),
                        capture_source: Some(source.into()),
                        window: window.into(),
                        ..sample(key, time, used)
                    });
                }
            }
        }
        let local = [kimi(old, "local"), kimi(key, "local")];
        let remote = [("wsl".into(), vec![kimi(key, "wsl")])];
        let items = build_consumption_items(
            &local,
            &remote,
            &[],
            &ResolvedSampleIndex::new(samples),
            &[],
            0,
            i64::MAX,
            None,
            None,
        );
        assert_eq!(items.len(), 2);
        for (item, (window, delta)) in items.iter().zip([("session", 22.0), ("weekly", 4.0)]) {
            assert_eq!(item.account_key, key);
            assert_eq!(item.window, window);
            assert_eq!(item.devices, ["本机", "wsl"]);
            assert_eq!(item.delta_percent, Some(delta));
        }
        let empty = build_consumption_items(
            &local,
            &remote,
            &[],
            &ResolvedSampleIndex::new(vec![]),
            &[],
            0,
            i64::MAX,
            None,
            Some(old),
        );
        assert_eq!(empty.len(), 2);
        assert!(empty.iter().all(|item| item.status == "no_samples"));
    }

    #[test]
    fn pro_ultra_and_polluted_default_project_exactly_two_accounts() {
        let pro = "antigravity:a4c8ac0a5f1979d6";
        let ultra = "antigravity:2b4f892c984933f1";
        let mut pro_card = card(pro, "Antigravity Pro", "local");
        pro_card.plan_type = Some("Google AI Pro · Trial".into());
        pro_card.account_state = Some("switched".into());
        let mut ultra_card = card(ultra, "Antigravity Ultra", "local");
        ultra_card.plan_type = Some("Google AI Ultra 5x".into());
        let polluted = |sampled_at: &str, used_percent: f64| QuotaSample {
            capture_source: Some("hub-rpc".into()),
            identity_kind: Some("device-fallback".into()),
            ..sample("antigravity:default", sampled_at, used_percent)
        };

        let items = build_consumption_items(
            &[pro_card, ultra_card],
            &[],
            &[],
            &ResolvedSampleIndex::new(vec![
                verified_sample(pro, "2026-12-14T00:30:00Z", 10.0, "local"),
                verified_sample(pro, "2026-12-14T01:30:00Z", 20.0, "local"),
                verified_sample(ultra, "2026-12-14T00:30:00Z", 30.0, "local"),
                verified_sample(ultra, "2026-12-14T01:30:00Z", 40.0, "local"),
                polluted("2026-12-14T00:45:00Z", 50.0),
                polluted("2026-12-14T01:45:00Z", 90.0),
            ]),
            &[],
            0,
            i64::MAX,
            None,
            None,
        );

        assert_eq!(items.len(), 2);
        let pro_item = items
            .iter()
            .find(|item| item.account_key == pro)
            .expect("Pro");
        assert_eq!(pro_item.plan_type.as_deref(), Some("Google AI Pro · Trial"));
        assert_eq!(pro_item.delta_percent, Some(10.0));
        let ultra_item = items
            .iter()
            .find(|item| item.account_key == ultra)
            .expect("Ultra");
        assert_eq!(ultra_item.plan_type.as_deref(), Some("Google AI Ultra 5x"));
        assert_eq!(ultra_item.delta_percent, Some(10.0));
        assert!(
            !items
                .iter()
                .any(|item| item.account_key.contains("default"))
        );
    }

    #[test]
    fn legacy_single_account_default_still_computes_consumption() {
        let items = build_consumption_items(
            &[],
            &[],
            &[],
            &ResolvedSampleIndex::new(vec![
                sample("antigravity:default", "2026-12-14T00:30:00Z", 5.0),
                sample("antigravity:default", "2026-12-14T01:30:00Z", 12.0),
            ]),
            &[],
            0,
            i64::MAX,
            None,
            None,
        );

        assert_eq!(items.len(), 1);
        assert_eq!(items[0].account_key, "antigravity:default@local");
        assert_eq!(items[0].delta_percent, Some(7.0));
        assert_eq!(items[0].devices, ["本机"]);
    }

    #[test]
    fn verified_account_is_consistent_across_devices() {
        let account = "antigravity:1111222233334444";
        let mut local = card(account, "Antigravity", "local");
        local.plan_type = Some("Google AI Pro".into());
        let wsl = card(account, "Antigravity", "wsl");
        let usage = |device: &str, tokens: f64, cost_cny: f64| UsageEntry {
            device: Some(device.into()),
            time: sample_time("2026-12-14T01:00:00Z"),
            tool: Tool::Antigravity,
            model_resolved: "gemini".into(),
            input_other: tokens,
            input_cache_read: 0.0,
            input_cache_creation: 0.0,
            output: 0.0,
            cost_cny,
        };
        let records = [
            usage("local", 100.0, 1.0),
            usage("wsl", 200.0, 2.0),
            UsageEntry {
                device: None,
                ..usage("other", 50.0, 0.5)
            },
            usage("other", 900.0, 9.0),
        ];

        let items = build_consumption_items(
            &[local],
            &[("wsl".into(), vec![wsl])],
            &[],
            &ResolvedSampleIndex::new(vec![
                verified_sample(account, "2026-12-14T00:30:00Z", 10.0, "local"),
                verified_sample(account, "2026-12-14T01:30:00Z", 20.0, "wsl"),
            ]),
            &records,
            0,
            i64::MAX,
            None,
            None,
        );

        assert_eq!(items.len(), 1);
        assert_eq!(items[0].account_key, account);
        assert_eq!(items[0].devices, ["本机", "wsl"]);
        assert_eq!(items[0].delta_percent, Some(10.0));
        assert_eq!(items[0].plan_type.as_deref(), Some("Google AI Pro"));
        assert_eq!(items[0].usage_tokens, Some(350));
        assert_eq!(items[0].usage_cost_cny, Some(3.5));
    }

    #[test]
    fn unbacked_orphan_cli_bucket_with_no_computable_delta_is_suppressed() {
        let verified_key = "antigravity:2b4f892c984933f1";
        let orphan_cli_key = "antigravity:cli:34b3c34fc97f402f";
        let mut active = card(verified_key, "Antigravity", "local");
        active.plan_type = Some("Google AI Ultra 5x".into());

        // Orphan CLI bucket has only 1 isolated sample from 2 days ago (no active card, no delta).
        let orphan_sample = QuotaSample {
            device: Some("wsl".into()),
            capture_source: Some("agy-cli".into()),
            identity_kind: Some("cli-fallback".into()),
            ..sample(orphan_cli_key, "2026-12-15T10:00:00Z", 5.0)
        };
        let index = ResolvedSampleIndex::new(vec![
            verified_sample(verified_key, "2026-12-17T08:00:00Z", 10.0, "local"),
            verified_sample(verified_key, "2026-12-17T09:00:00Z", 15.0, "local"),
            orphan_sample,
        ]);

        // Today window: orphan has 0 in-range samples -> must NOT appear as a blank card.
        let today_from = sample_time("2026-12-17T00:00:00Z");
        let today_to = sample_time("2026-12-17T23:59:59Z");
        let today_items = build_consumption_items(
            &[active.clone()],
            &[],
            &[],
            &index,
            &[],
            today_from,
            today_to,
            None,
            None,
        );
        assert_eq!(today_items.len(), 1);
        assert_eq!(today_items[0].account_key, verified_key);

        // 7d window: orphan has 1 sample (insufficient, delta=None) -> still suppressed!
        let week_from = sample_time("2026-12-11T00:00:00Z");
        let week_items = build_consumption_items(
            &[active],
            &[],
            &[],
            &index,
            &[],
            week_from,
            today_to,
            None,
            None,
        );
        assert_eq!(week_items.len(), 1);
        assert_eq!(week_items[0].account_key, verified_key);

        // Explicit drill-down by accountKey still resolves the orphan bucket for diagnostics.
        let direct = build_consumption_items(
            &[],
            &[],
            &[],
            &index,
            &[],
            week_from,
            today_to,
            None,
            Some(orphan_cli_key),
        );
        assert_eq!(direct.len(), 1);
        assert_eq!(direct[0].account_key, orphan_cli_key);
    }

    #[test]
    fn quota_aliases_merge_kimi_fallback_history_into_canonical_account() {
        let dir = tempfile::tempdir().expect("tempdir");
        let old = "kimi:default:bc1004b1d150497c";
        let canonical = "kimi:default:419e080a99cf0338";

        let mk = |key: &str, ts: &str, used: f64| QuotaSample {
            provider: "kimi".into(),
            window: "weekly".into(),
            device: Some("local".into()),
            capture_source: Some("api-key".into()),
            ..sample(key, ts, used)
        };
        store::append_sample(dir.path(), &mk(old, "2026-12-13T10:00:00Z", 10.0)).unwrap();
        store::append_sample(dir.path(), &mk(old, "2026-12-14T10:00:00Z", 24.0)).unwrap();
        store::append_sample(dir.path(), &mk(canonical, "2026-12-14T11:00:00Z", 25.0)).unwrap();
        store::append_sample(dir.path(), &mk(canonical, "2026-12-16T10:00:00Z", 66.0)).unwrap();

        let mut card_kimi = card(canonical, "Kimi Code", "local");
        card_kimi.provider = "kimi".into();
        card_kimi.tool = "kimi-code".into();
        card_kimi.plan_type = Some("Allegretto".into());
        card_kimi.windows[0].kind = "weekly".into();
        store::write_cached_provider(dir.path(), &card_kimi);

        store::upsert_alias(dir.path(), "kimi", old, canonical);

        let folded = store::samples_since(dir.path(), 0).expect("samples_since");
        assert_eq!(folded.len(), 4);
        assert!(folded.iter().all(|s| s.account_key == canonical));

        let items = build_consumption_items(
            &[card_kimi],
            &[],
            &[],
            &ResolvedSampleIndex::new(folded),
            &[],
            sample_time("2026-12-11T00:00:00Z"),
            sample_time("2026-12-17T23:59:59Z"),
            None,
            None,
        );
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].account_key, canonical);
        assert_eq!(items[0].plan_type.as_deref(), Some("Allegretto"));
        assert_eq!(items[0].delta_percent, Some(56.0));
    }

    #[test]
    fn unattributable_and_multi_account_same_device_buckets_report_no_attribution() {
        let mut zhipu = card("zhipu:default", "ZCode", "local");
        zhipu.provider = "zhipu".into();
        zhipu.tool = "zcode".into();
        zhipu.source = Some("zcode-log".into());

        let mut google = card("google:1111222233334444", "Google AI", "local");
        google.provider = "google".into();
        google.tool = "google".into();
        google.source = Some("omp-history".into());

        let ag_one = card("antigravity:aaaa1111aaaa1111", "Antigravity", "local");
        let ag_two = card("antigravity:bbbb2222bbbb2222", "Antigravity", "local");

        let usage = [super::UsageEntry {
            device: Some("local".into()),
            time: sample_time("2026-12-14T01:30:00Z"),
            tool: Tool::Antigravity,
            model_resolved: "gemini-3-pro".into(),
            input_other: 1_000.0,
            input_cache_read: 0.0,
            input_cache_creation: 0.0,
            output: 200.0,
            cost_cny: 1.5,
        }];
        let items = build_consumption_items(
            &[zhipu, google, ag_one, ag_two],
            &[],
            &[],
            &ResolvedSampleIndex::new(Vec::new()),
            &usage,
            sample_time("2026-12-14T00:00:00Z"),
            sample_time("2026-12-14T23:59:59Z"),
            None,
            None,
        );
        assert_eq!(items.len(), 4);
        for item in &items {
            assert_eq!(
                item.attribution_status, "no_attribution",
                "{} {} should not be attributed",
                item.provider, item.account_key
            );
            assert_eq!(item.usage_tokens, None);
            assert_eq!(item.usage_cost_cny, None);
        }
    }
}
