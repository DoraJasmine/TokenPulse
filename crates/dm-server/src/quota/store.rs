//! `dm-server` DTO adapters for the standalone quota database.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex, Weak};

use anyhow::Result;
use chrono::{DateTime, Utc};
use dm_store::quota_db::{
    AccountLifecycle, AccountRecord, FreshProbe, LaneId, ProbeHealth, ProbeSample, ProbeUpdate,
    QuotaStore, SampleRecord, SignedOutProbe, UnavailableProbe, UnavailableReason, ValidProbe,
};

use super::identity::AccountIdentity;
use super::{ProviderQuota, QuotaSample, sample_identity, sample_time};

static STORES: LazyLock<Mutex<BTreeMap<PathBuf, Weak<QuotaStore>>>> =
    LazyLock::new(|| Mutex::new(BTreeMap::new()));

pub(super) fn try_for_dir(data_dir: &Path) -> Result<Arc<QuotaStore>> {
    let mut guard = STORES
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if let Some(store) = guard.get(data_dir).and_then(Weak::upgrade) {
        return Ok(store);
    }
    guard.retain(|_, store| store.strong_count() != 0);
    let store = Arc::new(QuotaStore::open(data_dir)?);
    super::legacy::migrate(&store, data_dir)?;
    guard.insert(data_dir.to_owned(), Arc::downgrade(&store));
    Ok(store)
}

pub(super) fn for_dir(data_dir: &Path) -> Arc<QuotaStore> {
    try_for_dir(data_dir).expect("failed to initialize the standalone quota database")
}

/// Derive the lane strictly from the observation source so switching sources
/// (`wham` -> `rollout` -> `omp-history`) never pollutes another source's lane.
pub(super) fn lane_for_provider(quota: &ProviderQuota) -> LaneId {
    let lane_id = match quota.source.as_deref() {
        Some("agy-cli") => "agy-cli".to_owned(),
        Some("cli-hub-rpc") => "cli-hub".to_owned(),
        Some("hub-rpc" | "wsl-ide-hub-rpc") => "ide-hub".to_owned(),
        Some("wham") => "codex-wham".to_owned(),
        Some("rollout") => "codex-rollout".to_owned(),
        Some("oauth-login" | "oauth") => "kimi-oauth".to_owned(),
        Some("omp-history") => "omp-history".to_owned(),
        Some("zcode-log") => "zcode-log".to_owned(),
        Some("api-key") if quota.provider == "deepseek" => "deepseek-api-key".to_owned(),
        _ if quota.provider == "kimi" && !quota.account_key.starts_with("kimi:default") => {
            format!("kimi-named:{}", quota.account_key)
        }
        _ => format!("{}-default", quota.provider),
    };
    LaneId {
        provider: quota.provider.clone(),
        device_id: "local".to_owned(),
        lane_id,
    }
}

fn identity_kind(quota: &ProviderQuota) -> String {
    AccountIdentity::decode(&quota.provider, &quota.account_key).map_or_else(
        |_| "legacy-unknown".to_owned(),
        |identity| sample_identity(&identity, quota.source.as_deref()).to_owned(),
    )
}

pub(super) fn account_from_provider(
    quota: &ProviderQuota,
    lane: &LaneId,
    lifecycle: AccountLifecycle,
    health: ProbeHealth,
) -> AccountRecord {
    let observed = quota
        .fetched_at
        .as_deref()
        .map(sample_time)
        .filter(|ms| *ms > 0);
    AccountRecord {
        provider: quota.provider.clone(),
        canonical_key: quota.account_key.clone(),
        identity_kind: identity_kind(quota),
        origin: lane.lane_id.clone(),
        display_label: quota.label.clone(),
        plan_type: quota.plan_type.clone(),
        lifecycle,
        probe_health: health,
        unavailable_reason: (health == ProbeHealth::Stale)
            .then_some(UnavailableReason::QuotaUnavailable),
        unavailable_message: quota.reason.clone(),
        last_fresh_at: observed,
        last_seen_at: observed.or_else(|| Some(Utc::now().timestamp_millis())),
        snapshot_json: serde_json::to_string(quota).ok(),
        hidden: false,
        dismissed: false,
    }
}

pub(super) fn sample_to_record(sample: &QuotaSample) -> SampleRecord {
    SampleRecord {
        provider: sample.provider.clone(),
        canonical_key: sample.account_key.clone(),
        device_id: sample.device.clone(),
        window_key: sample.window.clone(),
        used_percent: sample.used_percent,
        resets_at: sample.resets_at.clone(),
        plan_type: None,
        capture_source: sample.capture_source.clone(),
        sampled_at_ms: sample_time(&sample.sampled_at),
        source: sample.source.clone(),
        identity_kind: sample.identity_kind.clone(),
    }
}

fn sample_from_record(record: SampleRecord) -> QuotaSample {
    QuotaSample {
        provider: record.provider,
        account_key: record.canonical_key,
        window: record.window_key,
        sampled_at: DateTime::from_timestamp_millis(record.sampled_at_ms)
            .map_or_else(String::new, |value| value.to_rfc3339()),
        used_percent: record.used_percent,
        resets_at: record.resets_at,
        source: record.source,
        device: record.device_id,
        capture_source: record.capture_source,
        identity_kind: record.identity_kind,
    }
}

fn unavailable_reason(reason: Option<&str>) -> UnavailableReason {
    match reason {
        Some("timeout") => UnavailableReason::Timeout,
        Some("hub_not_running" | "cached_hub_not_running") => UnavailableReason::HubNotRunning,
        Some("identity_unavailable") => UnavailableReason::IdentityUnavailable,
        Some("not_signed_in" | "sign_in_expired") => UnavailableReason::CredentialsRejected,
        _ => UnavailableReason::QuotaUnavailable,
    }
}

pub(super) fn apply_provider_with_lane(
    data_dir: &Path,
    quota: &ProviderQuota,
    samples: &[QuotaSample],
    lane: LaneId,
) -> Result<()> {
    let store = try_for_dir(data_dir)?;
    let observed_at_ms = quota
        .fetched_at
        .as_deref()
        .map(sample_time)
        .filter(|ms| *ms > 0)
        .unwrap_or_else(|| Utc::now().timestamp_millis());
    let is_signed_out = quota.reason.as_deref() == Some("not_signed_in")
        || (quota.provider == "deepseek" && quota.reason.as_deref() == Some("no_credentials"));
    if is_signed_out {
        return store.apply_probe(ProbeUpdate::SignedOut(SignedOutProbe {
            lane,
            observed_at_ms,
        }));
    }
    if quota.available && quota.reason.is_none() && quota.fetched_at.is_some() {
        let origin = lane.lane_id.clone();
        let fresh = FreshProbe {
            fresh_at_ms: observed_at_ms,
            snapshot_json: Some(serde_json::to_string(quota)?),
            samples: samples
                .iter()
                .map(|sample| ProbeSample {
                    window_key: sample.window.clone(),
                    used_percent: sample.used_percent,
                    resets_at: sample.resets_at.clone(),
                    capture_source: sample.capture_source.clone(),
                    sampled_at_ms: sample_time(&sample.sampled_at),
                    source: sample.source.clone(),
                })
                .collect(),
        };
        return store.apply_probe(ProbeUpdate::Valid(ValidProbe {
            lane,
            canonical_key: quota.account_key.clone(),
            identity_kind: identity_kind(quota),
            origin,
            display_label: quota.label.clone(),
            plan_type: quota.plan_type.clone(),
            observed_at_ms,
            fresh: Some(fresh),
        }));
    }
    store.apply_probe(ProbeUpdate::Unavailable(UnavailableProbe {
        lane,
        reason: unavailable_reason(quota.reason.as_deref()),
        message: quota.reason.clone(),
        observed_at_ms,
    }))
}

pub(super) fn apply_provider(
    data_dir: &Path,
    quota: &ProviderQuota,
    samples: &[QuotaSample],
) -> Result<()> {
    let lane = lane_for_provider(quota);
    apply_provider_with_lane(data_dir, quota, samples, lane)
}

pub(super) fn write_cached_provider(data_dir: &Path, quota: &ProviderQuota) {
    let _ = apply_provider(data_dir, quota, &[]);
}

pub(super) fn write_cached_provider_with_lane(data_dir: &Path, quota: &ProviderQuota, lane: &str) {
    let lane = LaneId {
        provider: quota.provider.clone(),
        device_id: "local".to_owned(),
        lane_id: lane.to_owned(),
    };
    let _ = apply_provider_with_lane(data_dir, quota, &[], lane);
}

/// Bind a dedicated persistent lane to an active-but-uncovered account (such as a Kettu
/// sandbox whose CLI daemon is idle while the IDE hub reports another account) so its
/// persisted lifecycle remains `Active` with `ProbeHealth::Stale` across subsequent rounds
/// without overwriting `last_fresh_at` or writing synthetic samples.
pub(super) fn retain_active_lane_snapshot(data_dir: &Path, quota: &ProviderQuota, lane_id: &str) {
    let Ok(store) = try_for_dir(data_dir) else {
        return;
    };
    let lane = LaneId {
        provider: quota.provider.clone(),
        device_id: "local".to_owned(),
        lane_id: lane_id.to_owned(),
    };
    let observed_at_ms = Utc::now().timestamp_millis();
    let _ = store.apply_probe(ProbeUpdate::Valid(ValidProbe {
        lane: lane.clone(),
        canonical_key: quota.account_key.clone(),
        identity_kind: identity_kind(quota),
        origin: lane_id.to_owned(),
        display_label: quota.label.clone(),
        plan_type: quota.plan_type.clone(),
        observed_at_ms,
        fresh: None,
    }));
    let _ = store.apply_probe(ProbeUpdate::Unavailable(UnavailableProbe {
        lane,
        reason: UnavailableReason::HubNotRunning,
        message: Some("stale".to_owned()),
        observed_at_ms,
    }));
}

pub(super) fn archive_provider(data_dir: &Path, quota: &ProviderQuota) {
    let store = for_dir(data_dir);
    let lane = lane_for_provider(quota);
    let existing = store
        .query_account(&quota.provider, &quota.account_key)
        .ok()
        .flatten();
    let health = if quota.available && quota.reason.is_none() {
        ProbeHealth::Fresh
    } else {
        existing
            .as_ref()
            .map_or(ProbeHealth::Stale, |current| current.probe_health)
    };
    let mut account = account_from_provider(
        quota,
        &lane,
        existing
            .as_ref()
            .map_or(AccountLifecycle::Cached, |current| current.lifecycle),
        health,
    );
    if let Some(existing) = existing {
        account.hidden = existing.hidden;
        account.dismissed = existing.dismissed;
        account.plan_type = quota.plan_type.clone().or(existing.plan_type);
        if health != ProbeHealth::Fresh {
            account.unavailable_reason = existing.unavailable_reason.or(account.unavailable_reason);
            account.unavailable_message =
                existing.unavailable_message.or(account.unavailable_message);
        }
    }
    let _ = store.upsert_account_snapshot(&account, None);
}

pub(super) fn read_cached_provider(data_dir: &Path, account_key: &str) -> Option<ProviderQuota> {
    let store = for_dir(data_dir);
    let provider = account_key.split(':').next()?;
    let mut account = store.query_account(provider, account_key).ok().flatten();
    if account.is_none() && account_key == "openai:default" {
        let mut candidates = store
            .query_accounts()
            .ok()?
            .into_iter()
            .filter(|candidate| candidate.provider == "openai");
        let first = candidates.next();
        if candidates.next().is_none() {
            account = first;
        }
    }
    let account = account?;
    let mut quota: ProviderQuota = serde_json::from_str(&account.snapshot_json?).ok()?;
    if !quota.available || !quota.has_reading() {
        return None;
    }
    if quota.provider == "openai" && quota.account_key != account_key {
        quota.reset_credits = None;
        quota.credits_balance = None;
    }
    account_key.clone_into(&mut quota.account_key);
    quota.reason = Some("stale".to_owned());
    Some(quota)
}

fn provider_from_account(account: AccountRecord) -> Option<ProviderQuota> {
    let mut quota: ProviderQuota = serde_json::from_str(&account.snapshot_json?).ok()?;
    quota.plan_type = account.plan_type.or(quota.plan_type);
    quota.account_state = match account.lifecycle {
        AccountLifecycle::Active => None,
        AccountLifecycle::Switched => Some("switched".to_owned()),
        AccountLifecycle::SignedOut => Some("signed-out".to_owned()),
        AccountLifecycle::Cached => Some("cached".to_owned()),
    };
    if account.probe_health == ProbeHealth::Stale {
        let raw = account.unavailable_message.filter(|m| !m.trim().is_empty());
        quota.last_error = raw.as_deref().filter(|m| *m != "stale").map(str::to_owned);
        quota.freshness = Some("cached".to_owned());
        quota.reason = Some(match raw.as_deref() {
            None | Some("stale") => "stale".to_owned(),
            Some(code) if code.starts_with("cached_") => code.to_owned(),
            Some(code) => format!("cached_{code}"),
        });
    }
    Some(quota)
}

pub(super) fn query_providers(data_dir: &Path) -> Result<Vec<ProviderQuota>> {
    Ok(for_dir(data_dir)
        .query_accounts()?
        .into_iter()
        .filter_map(provider_from_account)
        .collect())
}

pub(super) fn providers(data_dir: &Path) -> Vec<ProviderQuota> {
    query_providers(data_dir).unwrap_or_default()
}

pub(super) fn upsert_alias(data_dir: &Path, provider: &str, alias_key: &str, canonical_key: &str) {
    if let Ok(store) = try_for_dir(data_dir) {
        let _ = store.upsert_alias(provider, alias_key, canonical_key);
    }
}

pub(super) fn aliases(data_dir: &Path) -> BTreeMap<(String, String), String> {
    try_for_dir(data_dir)
        .ok()
        .and_then(|store| store.query_aliases().ok())
        .map(|records| {
            records
                .into_iter()
                .map(|r| ((r.provider, r.alias_key), r.canonical_key))
                .collect()
        })
        .unwrap_or_default()
}

pub(super) fn apply_aliases_with_map(
    aliases: &BTreeMap<(String, String), String>,
    samples: &mut [QuotaSample],
) {
    if aliases.is_empty() {
        return;
    }
    for sample in samples {
        for _ in 0..4 {
            let Some(next) = aliases.get(&(sample.provider.clone(), sample.account_key.clone()))
            else {
                break;
            };
            if next == &sample.account_key {
                break;
            }
            sample.account_key.clone_from(next);
        }
    }
}

pub(super) fn apply_aliases(data_dir: &Path, samples: &mut [QuotaSample]) {
    let map = aliases(data_dir);
    apply_aliases_with_map(&map, samples);
}

pub(super) fn samples_since(data_dir: &Path, cutoff: i64) -> Result<Vec<QuotaSample>> {
    let store = try_for_dir(data_dir)?;
    let alias_map: BTreeMap<(String, String), String> = store
        .query_aliases()
        .unwrap_or_default()
        .into_iter()
        .map(|r| ((r.provider, r.alias_key), r.canonical_key))
        .collect();
    let mut out: Vec<QuotaSample> = store
        .query_samples_in_range(cutoff, i64::MAX)?
        .into_iter()
        .filter(|sample| {
            sample.provider != "antigravity"
                || super::antigravity::trusted_cache(sample.capture_source.as_deref())
        })
        .map(sample_from_record)
        .collect();
    apply_aliases_with_map(&alias_map, &mut out);
    Ok(out)
}

#[cfg(test)]
pub(super) fn samples(data_dir: &Path) -> Vec<QuotaSample> {
    samples_since(data_dir, i64::MIN).expect("read samples")
}

#[cfg(test)]
pub(super) fn append_sample(data_dir: &Path, sample: &QuotaSample) -> Result<usize> {
    try_for_dir(data_dir)?.append_samples(&[sample_to_record(sample)])
}

pub(super) fn remove_account(data_dir: &Path, provider: &str, account_key: &str) -> Result<usize> {
    Ok(usize::from(
        for_dir(data_dir).remove_historical_account(provider, account_key)?,
    ))
}

pub(super) fn get_setting(data_dir: &Path, key: &str) -> Option<String> {
    try_for_dir(data_dir)
        .ok()
        .and_then(|store| store.get_setting(key).ok())
        .flatten()
}

pub(super) fn set_setting(data_dir: &Path, key: &str, value: &str) -> Result<()> {
    try_for_dir(data_dir)?.set_setting(key, value)
}
