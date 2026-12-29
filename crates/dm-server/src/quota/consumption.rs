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
use futures_util::future::join_all;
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
    ProviderQuota, QuotaService, QuotaVisibility, RETENTION_MS, quota_path_matches,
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
    pub tools: Option<String>,
    #[serde(rename = "accountKey")]
    pub account_key: Option<String>,
}

fn parse_selected_tools(raw: Option<&str>) -> Result<BTreeSet<String>, &'static str> {
    let mut out = BTreeSet::new();
    let Some(raw) = raw else {
        return Ok(out);
    };
    for part in raw.split(',') {
        let trimmed = part.trim();
        if trimmed.is_empty() {
            continue;
        }
        let parsed = dm_core::ToolKey::parse(trimmed).ok_or("invalid_tool")?;
        out.insert(parsed.as_wire());
    }
    Ok(out)
}

fn tool_owns_bucket(
    tool_key: &str,
    provider: &str,
    bucket: &SampleBucket,
    bucket_devices: &[String],
    accounts_per_provider_device: &BTreeMap<(String, String), BTreeSet<SampleBucket>>,
    resolved_bindings: &BTreeMap<(String, String, String), SampleBucket>,
    sandbox_owned_buckets: &BTreeSet<SampleBucket>,
) -> bool {
    let Some(parsed) = dm_core::ToolKey::parse(tool_key) else {
        return false;
    };
    if super::registry::provider_for_tool(parsed.base().id()).is_none_or(|def| def.id != provider) {
        return false;
    }
    // Check explicit device-scoped bindings first.
    let mut matched_binding = false;
    let mut had_any_binding = false;
    for dev in bucket_devices {
        if let Some(bound) =
            resolved_bindings.get(&(dev.clone(), tool_key.to_owned(), provider.to_owned()))
        {
            had_any_binding = true;
            if bound == bucket {
                matched_binding = true;
            }
        }
    }
    if had_any_binding {
        return matched_binding;
    }
    if !parsed.is_sandbox() {
        return !sandbox_owned_buckets.contains(bucket);
    }
    // Unbound Kettu sandbox: fail closed when multiple accounts exist for this
    // provider on any of the bucket's devices (or when another sandbox owns it).
    if sandbox_owned_buckets.contains(bucket) || bucket_devices.is_empty() {
        return false;
    }
    bucket_devices.iter().all(|dev| {
        accounts_per_provider_device
            .get(&(provider.to_owned(), dev.clone()))
            .is_some_and(|set| set.len() <= 1)
    })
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

fn is_retired_consumption_window(provider: &str, window: &str) -> bool {
    provider == "kimi" && matches!(window.to_ascii_lowercase().as_str(), "weekly" | "7d")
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
        if is_retired_consumption_window(&quota.provider, &window.kind) {
            continue;
        }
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

#[cfg(test)]
#[allow(clippy::too_many_arguments)]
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
    build_consumption_items_with_context(
        cached_providers,
        remote_peers,
        peer_summaries,
        index,
        records,
        from_ms,
        to_ms,
        filter_provider,
        filter_account_key,
        &BTreeSet::new(),
        &BTreeMap::new(),
        &BTreeMap::new(),
    )
}

#[allow(clippy::too_many_arguments, clippy::too_many_lines)]
pub(super) fn build_consumption_items_with_context<'a>(
    cached_providers: &[ProviderQuota],
    remote_peers: &[(String, Vec<ProviderQuota>)],
    peer_summaries: &[Arc<crate::sync::Summary>],
    index: &ResolvedSampleIndex,
    records: impl IntoIterator<Item = &'a UsageEntry, IntoIter: Clone>,
    from_ms: i64,
    to_ms: i64,
    filter_provider: Option<&str>,
    filter_account_key: Option<&str>,
    selected_tools: &BTreeSet<String>,
    sandbox_bindings: &BTreeMap<(String, String, String), String>,
    kettu_labels: &BTreeMap<String, String>,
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
        if is_retired_consumption_window(&sample.provider, &sample.window) {
            continue;
        }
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

    // Resolve `(device_label, tool_key, provider) -> SampleBucket` bindings so Kettu sandboxes
    // isolate both usage attribution and tool-linked filtering to their bound account per device.
    let mut resolved_bindings: BTreeMap<(String, String, String), SampleBucket> = BTreeMap::new();
    for ((raw_device, tool_key, provider), raw_account_key) in sandbox_bindings {
        let dev = device_label(raw_device).to_owned();
        let resolved_bucket = index
            .bucket_for_key(provider, raw_account_key)
            .filter(|bucket| {
                account_keys.contains_key(bucket) && !suppressed_buckets.contains(bucket)
            })
            .or_else(|| {
                account_keys
                    .iter()
                    .find(|(bucket, key)| {
                        !suppressed_buckets.contains(*bucket)
                            && bucket.provider().as_str() == provider
                            && key.as_str() == raw_account_key
                    })
                    .map(|(bucket, _)| bucket.clone())
            });
        if let Some(bucket) = resolved_bucket {
            resolved_bindings.insert((dev, tool_key.clone(), provider.clone()), bucket);
        }
    }
    let mut native_bound_buckets: BTreeSet<SampleBucket> = BTreeSet::new();
    let mut sandbox_bound_buckets: BTreeSet<SampleBucket> = BTreeSet::new();
    for ((_dev, tool_key, _provider), bucket) in &resolved_bindings {
        if dm_core::ToolKey::parse(tool_key).is_some_and(|k| k.is_sandbox()) {
            sandbox_bound_buckets.insert(bucket.clone());
        } else {
            native_bound_buckets.insert(bucket.clone());
        }
    }
    let sandbox_owned_buckets: BTreeSet<SampleBucket> = sandbox_bound_buckets
        .difference(&native_bound_buckets)
        .cloned()
        .collect();
    // When Kettu sandbox(es) own specific accounts on a device and exactly one
    // non-sandbox account remains for that `(provider, device)`, bind the native tool to it.
    let mut inferred_native: Vec<((String, String, String), SampleBucket)> = Vec::new();
    for ((provider, dev), buckets) in &accounts_per_provider_device {
        let Some(base_tool) = super::registry::provider_def(provider).and_then(|def| def.tool)
        else {
            continue;
        };
        let native_key = (dev.clone(), base_tool.id().to_owned(), provider.clone());
        if resolved_bindings.contains_key(&native_key) {
            continue;
        }
        if !buckets
            .iter()
            .any(|bucket| sandbox_owned_buckets.contains(bucket))
        {
            continue;
        }
        let remaining: Vec<SampleBucket> = buckets
            .iter()
            .filter(|bucket| !sandbox_owned_buckets.contains(*bucket))
            .cloned()
            .collect();
        if remaining.len() == 1 {
            inferred_native.push((native_key, remaining[0].clone()));
        }
    }
    for (key, bucket) in inferred_native {
        resolved_bindings.insert(key, bucket);
    }
    let mut bound_bucket_devices: BTreeSet<(String, SampleBucket)> = BTreeSet::new();
    for ((dev, _tool_key, _provider), bucket) in &resolved_bindings {
        bound_bucket_devices.insert((dev.clone(), bucket.clone()));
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
            let multi = accounts_per_provider_device
                .get(&(identity.provider.clone(), dev.clone()))
                .is_some_and(|set| set.len() > 1);
            multi && !bound_bucket_devices.contains(&(dev.clone(), bucket.clone()))
        });
        let filtered_records = records.clone().filter(|entry| {
            if !matches_account_device(entry.device.as_deref(), devices) {
                return false;
            }
            let entry_dev = device_label(entry.device.as_deref().unwrap_or("local"));
            let entry_tool_key = if entry.tool_key.is_empty() {
                entry.tool.id()
            } else {
                entry.tool_key.as_str()
            };
            if let Some(bound_bucket) = resolved_bindings.get(&(
                entry_dev.to_owned(),
                entry_tool_key.to_owned(),
                identity.provider.clone(),
            )) {
                return bound_bucket == &bucket;
            }
            accounts_per_provider_device
                .get(&(identity.provider.clone(), entry_dev.to_owned()))
                .is_none_or(|set| set.len() <= 1)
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
                share_attribution_supported: !ambiguous_multi_account,
                selected_tools: (!selected_tools.is_empty()).then_some(selected_tools),
                tool_labels: Some(kettu_labels),
            },
            index,
            filtered_records,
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

    // Track unbound selected-tool usage by `(provider, device_label)` so multi-provider
    // tools like `omp` still match multi-account providers they spent in-range.
    let mut unbound_selected_usage: BTreeSet<(String, String)> = BTreeSet::new();
    if !selected_tools.is_empty() {
        for entry in records {
            if entry.time < from_ms || entry.time > to_ms || entry.total_tokens() <= 0.0 {
                continue;
            }
            let entry_tool_key = if entry.tool_key.is_empty() {
                entry.tool.id()
            } else {
                entry.tool_key.as_str()
            };
            if !selected_tools.contains(entry_tool_key) {
                continue;
            }
            let Some(provider) = super::registry::infer_usage_provider(
                entry.tool,
                entry.model_provider.as_deref(),
                &entry.model_resolved,
            ) else {
                continue;
            };
            let dev_label = device_label(entry.device.as_deref().unwrap_or("local"));
            if resolved_bindings.contains_key(&(
                dev_label.to_owned(),
                entry_tool_key.to_owned(),
                provider.to_owned(),
            )) {
                continue;
            }
            unbound_selected_usage.insert((provider.to_owned(), dev_label.to_owned()));
        }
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
        if !selected_tools.is_empty() {
            let provider = bucket.provider().as_str();
            let devices = devices_by_bucket
                .get(&bucket)
                .map_or(&[][..], Vec::as_slice);
            let has_selected_usage = bucket_items
                .iter()
                .any(|item| item.selected_usage_tokens.unwrap_or(0) > 0);
            let has_native_owner = selected_tools.iter().any(|tool_key| {
                tool_owns_bucket(
                    tool_key,
                    provider,
                    &bucket,
                    devices,
                    &accounts_per_provider_device,
                    &resolved_bindings,
                    &sandbox_owned_buckets,
                )
            });
            let has_unbound_usage = devices.iter().any(|dev| {
                if !unbound_selected_usage.contains(&(provider.to_owned(), dev.clone())) {
                    return false;
                }
                if !sandbox_owned_buckets.contains(&bucket) {
                    return true;
                }
                accounts_per_provider_device
                    .get(&(provider.to_owned(), dev.clone()))
                    .is_some_and(|set| set.iter().all(|b| sandbox_owned_buckets.contains(b)))
            });
            if !has_selected_usage && !has_native_owner && !has_unbound_usage {
                continue;
            }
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
                let tool_key =
                    dm_core::format_tool_key(row.tool, row.metadata.tool_instance.as_deref());
                let model_provider = row.metadata.model_provider.filter(|s| !s.is_empty());
                let key = (device, tool_key, model_provider, row.model_resolved);
                let entry = groups.entry(key).or_insert_with_key(
                    |(device, tool_key, model_provider, model)| UsageEntry {
                        device: Some(device.clone()),
                        time: row.time,
                        tool: row.tool,
                        tool_key: tool_key.clone(),
                        model_provider: model_provider.clone(),
                        model_resolved: model.clone(),
                        input_other: 0.0,
                        input_cache_read: 0.0,
                        input_cache_creation: 0.0,
                        output: 0.0,
                        cost_cny: 0.0,
                    },
                );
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
#[expect(
    clippy::too_many_lines,
    reason = "Coordinates cached views, peer summaries, sandbox bindings, and visibility filters"
)]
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
    let selected_tools = match parse_selected_tools(params.tools.as_deref()) {
        Ok(tools) => tools,
        Err(code) => {
            return (StatusCode::BAD_REQUEST, Json(json!({ "error": code }))).into_response();
        }
    };
    let (mut cached_providers, disk) = state.quota.cached_provider_views().await;
    let (mut remote_peers, needs_refresh) = state.quota.read_cached_remote_peers();
    if needs_refresh && !state.remote_node.configured_peer_names().is_empty() {
        spawn_background_peer_quota_refresh(&state);
    }
    let svc = Arc::clone(&state.quota);
    let snap = state.usage.snapshot();
    let data_dir = snap.data_dir;
    let agy_roots: Vec<std::path::PathBuf> = snap
        .source_roots
        .get(&Tool::Antigravity)
        .into_iter()
        .flatten()
        .map(std::path::PathBuf::from)
        .collect();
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
        let mut kettu_labels = crate::usage_paths::kettu_agent_labels();
        for peer in visibility.summaries.iter() {
            for (tool_key, label) in peer.peer_tool_labels() {
                kettu_labels.entry(tool_key).or_insert(label);
            }
        }
        let agy_contexts = if selected("local") {
            super::antigravity::resolve_contexts(&data_dir, &agy_roots)
        } else {
            Vec::new()
        };
        super::antigravity::enrich_sandbox_labels_with_contexts(
            &mut cached_providers,
            &agy_contexts,
            &kettu_labels,
        );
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
        let sandbox_bindings = if selected("local") {
            super::antigravity::sandbox_account_bindings_from_contexts(&agy_contexts)
        } else {
            BTreeMap::new()
        };
        let mut items = build_consumption_items_with_context(
            &cached_providers,
            &remote_peers,
            &peer_summaries,
            &index,
            records,
            from_ms,
            to_ms,
            params.provider.as_deref(),
            params.account_key.as_deref(),
            &selected_tools,
            &sandbox_bindings,
            &kettu_labels,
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
            "filteredByTools": !selected_tools.is_empty(),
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

fn samples_cutoff_ms(params: &SamplesQuery) -> i64 {
    let hours = params
        .hours
        .unwrap_or(if params.range.as_deref() == Some("7d") {
            168
        } else {
            24
        })
        .clamp(1, 24 * 90);
    Utc::now().timestamp_millis() - hours * 3_600_000
}

fn filter_and_page_samples(
    samples: Vec<QuotaSample>,
    params: &SamplesQuery,
    cutoff: i64,
) -> (Vec<QuotaSample>, usize) {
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
    let cutoff = samples_cutoff_ms(params);
    let mut samples = store::samples_since(data_dir, cutoff).unwrap_or_default();
    for sample in &mut samples {
        if sample.device.is_none() {
            sample.device = Some("local".to_owned());
        }
    }
    filter_and_page_samples(samples, params, cutoff)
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
        let targets: Vec<String> = state
            .remote_node
            .configured_peer_names()
            .into_iter()
            .filter(|name| visibility.matches(name, Some(&device)))
            .collect();
        let fetched = join_all(
            targets
                .into_iter()
                .map(|name| peer_samples(&state, name, &query_string)),
        )
        .await;
        for batch in fetched {
            remote_samples.extend(batch);
        }
    }

    let cutoff = samples_cutoff_ms(&params);
    let data_dir = state.usage.snapshot().data_dir;
    match tokio::task::spawn_blocking(move || {
        let mut samples = store::samples_since(&data_dir, cutoff).unwrap_or_default();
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
        let (samples, total) = filter_and_page_samples(samples, &params, cutoff);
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
            let mut monthly = quota.windows[0].clone();
            monthly.kind = "monthly".into();
            quota.windows.push(monthly);
            quota
        };
        let mut samples = Vec::new();
        for (device, source) in [("local", "api-key"), ("wsl", "oauth-login")] {
            for (window, end) in [("session", 32.0), ("monthly", 14.0), ("weekly", 18.0)] {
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
        // Retired Kimi weekly samples are filtered out; session and monthly stay merged.
        assert_eq!(items.len(), 2);
        for (item, (window, delta)) in items.iter().zip([("monthly", 4.0), ("session", 22.0)]) {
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
            tool_key: Tool::Antigravity.id().to_owned(),
            model_provider: None,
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
            window: "monthly".into(),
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
        card_kimi.windows[0].kind = "monthly".into();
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
            tool_key: Tool::Antigravity.id().to_owned(),
            model_provider: None,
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

    #[test]
    #[expect(
        clippy::too_many_lines,
        reason = "End-to-end multi-provider and Kettu sandbox consumption filter matrix"
    )]
    fn tool_filter_supports_multi_provider_usage_and_kettu_sandbox_isolation() {
        let mut kimi = card("kimi:default:1111222233334444", "Kimi Code", "local");
        kimi.provider = "kimi".into();
        kimi.tool = "kimi-code".into();
        kimi.source = Some("kimi-api".into());

        let mut google = card("google:2222333344445555", "Google AI", "local");
        google.provider = "google".into();
        google.tool = "google".into();
        google.source = Some("omp-history".into());

        let ag_ide = card("antigravity:aaaa1111aaaa1111", "Antigravity", "local");
        let ag_sandbox = card(
            "antigravity:bbbb2222bbbb2222",
            "Antigravity · 学生号",
            "local",
        );

        let usage = [
            // Kimi Code spent both Kimi and Gemini quota
            super::UsageEntry {
                device: Some("local".into()),
                time: sample_time("2026-12-14T01:00:00Z"),
                tool: Tool::KimiCode,
                tool_key: "kimi-code".into(),
                model_provider: Some("kimi-code".into()),
                model_resolved: "kimi-for-coding".into(),
                input_other: 600.0,
                input_cache_read: 0.0,
                input_cache_creation: 0.0,
                output: 0.0,
                cost_cny: 6.0,
            },
            super::UsageEntry {
                device: Some("local".into()),
                time: sample_time("2026-12-14T01:05:00Z"),
                tool: Tool::KimiCode,
                tool_key: "kimi-code".into(),
                model_provider: Some("gemini".into()),
                model_resolved: "gemini-2.5-pro".into(),
                input_other: 250.0,
                input_cache_read: 0.0,
                input_cache_creation: 0.0,
                output: 0.0,
                cost_cny: 2.5,
            },
            // Oh My Pi also spent Kimi and Google AI
            super::UsageEntry {
                device: Some("local".into()),
                time: sample_time("2026-12-14T01:10:00Z"),
                tool: Tool::Omp,
                tool_key: "omp".into(),
                model_provider: Some("kimi-code".into()),
                model_resolved: "k2p5".into(),
                input_other: 400.0,
                input_cache_read: 0.0,
                input_cache_creation: 0.0,
                output: 0.0,
                cost_cny: 4.0,
            },
            super::UsageEntry {
                device: Some("local".into()),
                time: sample_time("2026-12-14T01:15:00Z"),
                tool: Tool::Omp,
                tool_key: "omp".into(),
                model_provider: Some("google-ai-ultra".into()),
                model_resolved: "gemini-2.5-pro".into(),
                input_other: 750.0,
                input_cache_read: 0.0,
                input_cache_creation: 0.0,
                output: 0.0,
                cost_cny: 7.5,
            },
            // Native Antigravity and Kettu sandbox Antigravity
            super::UsageEntry {
                device: Some("local".into()),
                time: sample_time("2026-12-14T01:20:00Z"),
                tool: Tool::Antigravity,
                tool_key: "antigravity".into(),
                model_provider: None,
                model_resolved: "gemini-3-pro".into(),
                input_other: 1_000.0,
                input_cache_read: 0.0,
                input_cache_creation: 0.0,
                output: 0.0,
                cost_cny: 10.0,
            },
            super::UsageEntry {
                device: Some("local".into()),
                time: sample_time("2026-12-14T01:25:00Z"),
                tool: Tool::Antigravity,
                tool_key: "antigravity@kettu:antigravity~agent".into(),
                model_provider: None,
                model_resolved: "gemini-3-pro".into(),
                input_other: 300.0,
                input_cache_read: 0.0,
                input_cache_creation: 0.0,
                output: 0.0,
                cost_cny: 3.0,
            },
        ];

        let mut bindings = BTreeMap::new();
        bindings.insert(
            (
                "本机".to_owned(),
                "antigravity@kettu:antigravity~agent".to_owned(),
                "antigravity".to_owned(),
            ),
            "antigravity:bbbb2222bbbb2222".to_owned(),
        );
        let mut labels = BTreeMap::new();
        labels.insert("antigravity~agent".to_owned(), "学生号".to_owned());

        let from = sample_time("2026-12-14T00:00:00Z");
        let to = sample_time("2026-12-14T23:59:59Z");
        let cards = [kimi, google, ag_ide, ag_sandbox];
        let index = ResolvedSampleIndex::new(Vec::new());

        // 1. Selecting `kimi-code` matches BOTH `kimi` (60% share) and `google` (25% share).
        let sel_kimi = BTreeSet::from(["kimi-code".to_owned()]);
        let kimi_items = build_consumption_items_with_context(
            &cards,
            &[],
            &[],
            &index,
            &usage,
            from,
            to,
            None,
            None,
            &sel_kimi,
            &bindings,
            &labels,
        );
        let kimi_providers: BTreeSet<&str> =
            kimi_items.iter().map(|i| i.provider.as_str()).collect();
        assert_eq!(kimi_providers, BTreeSet::from(["kimi", "google"]));
        let kimi_row = kimi_items.iter().find(|i| i.provider == "kimi").unwrap();
        assert_eq!(kimi_row.selected_usage_share, Some(0.6));
        assert_eq!(kimi_row.contributing_tools.len(), 2);
        let google_row = kimi_items.iter().find(|i| i.provider == "google").unwrap();
        assert_eq!(google_row.selected_usage_share, Some(0.25));
        // Google stays `no_attribution` for official usageTokens while still computing tool shares.
        assert_eq!(google_row.attribution_status, "no_attribution");

        // 2. Selecting `omp` matches `kimi` (40%) and `google` (75%), excludes Antigravity.
        let sel_omp = BTreeSet::from(["omp".to_owned()]);
        let omp_items = build_consumption_items_with_context(
            &cards,
            &[],
            &[],
            &index,
            &usage,
            from,
            to,
            None,
            None,
            &sel_omp,
            &bindings,
            &labels,
        );
        let omp_kimi = omp_items.iter().find(|i| i.provider == "kimi").unwrap();
        assert_eq!(omp_kimi.selected_usage_share, Some(0.4));
        let omp_google = omp_items.iter().find(|i| i.provider == "google").unwrap();
        assert_eq!(omp_google.selected_usage_share, Some(0.75));
        assert_eq!(omp_items.len(), 2);

        // 3. Selecting Kettu sandbox isolates strictly to `bbbb2222bbbb2222` (100% of 300 tokens).
        let sel_sandbox = BTreeSet::from(["antigravity@kettu:antigravity~agent".to_owned()]);
        let sandbox_items = build_consumption_items_with_context(
            &cards,
            &[],
            &[],
            &index,
            &usage,
            from,
            to,
            None,
            None,
            &sel_sandbox,
            &bindings,
            &labels,
        );
        assert_eq!(sandbox_items.len(), 1);
        assert_eq!(sandbox_items[0].account_key, "antigravity:bbbb2222bbbb2222");
        assert_eq!(sandbox_items[0].usage_tokens, Some(300));
        assert_eq!(sandbox_items[0].selected_usage_share, Some(1.0));
        assert_eq!(sandbox_items[0].contributing_tools[0].label, "学生号");

        // 4. Selecting native `antigravity` isolates strictly to `aaaa1111aaaa1111` (1000 tokens).
        let sel_native = BTreeSet::from(["antigravity".to_owned()]);
        let native_items = build_consumption_items_with_context(
            &cards,
            &[],
            &[],
            &index,
            &usage,
            from,
            to,
            None,
            None,
            &sel_native,
            &bindings,
            &labels,
        );
        assert_eq!(native_items.len(), 1);
        assert_eq!(native_items[0].account_key, "antigravity:aaaa1111aaaa1111");
        assert_eq!(native_items[0].usage_tokens, Some(1_000));

        // 5. Unbound Kettu sandbox under multi-account Antigravity must fail closed (0 items).
        let sel_unbound = BTreeSet::from(["antigravity@kettu:antigravity2".to_owned()]);
        let unbound_items = build_consumption_items_with_context(
            &cards,
            &[],
            &[],
            &index,
            &usage,
            from,
            to,
            None,
            None,
            &sel_unbound,
            &bindings,
            &labels,
        );
        assert!(unbound_items.is_empty());

        // 6. Invalid `tools` query parameter is rejected with `invalid_tool`.
        assert_eq!(parse_selected_tools(Some("foo")), Err("invalid_tool"));
        assert_eq!(
            parse_selected_tools(Some("omp,bad-tool")),
            Err("invalid_tool")
        );
        assert_eq!(
            parse_selected_tools(Some("omp,antigravity@kettu:antigravity~agent")),
            Ok(BTreeSet::from([
                "omp".to_owned(),
                "antigravity@kettu:antigravity~agent".to_owned()
            ]))
        );
    }
}
