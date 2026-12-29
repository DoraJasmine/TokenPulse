use super::{
    AccountIdentity, Digest, Path, ProviderQuota, QuotaSample, RETENTION_MS, Result, Sha256, Utc,
    antigravity, identity, ingest_account, sample_time, store,
};

#[cfg(test)]
pub(super) fn load_samples(data_dir: &Path) -> Vec<QuotaSample> {
    let cutoff = Utc::now().timestamp_millis() - RETENTION_MS;
    store::samples_since(data_dir, cutoff).unwrap_or_default()
}

#[cfg(test)]
pub(crate) fn append_sample(data_dir: &Path, sample: &QuotaSample) -> Result<()> {
    store::append_sample(data_dir, sample).map(|_| ())
}

pub(super) fn load_disk_cached_providers(data_dir: &Path) -> Vec<ProviderQuota> {
    store::providers(data_dir)
        .into_iter()
        .map(|mut quota| {
            if quota.reason.is_none() {
                quota.reason = Some("stale".to_owned());
            }
            quota
        })
        .collect()
}

pub(crate) fn providers_for_sync(data_dir: &Path) -> Vec<ProviderQuota> {
    load_disk_cached_providers(data_dir)
        .into_iter()
        .filter(|quota| {
            quota.account_state.is_none() || quota.account_state.as_deref() == Some("current")
        })
        .collect()
}

pub(crate) fn samples_for_sync(data_dir: &Path, cutoff: i64) -> Vec<QuotaSample> {
    store::samples_since(data_dir, cutoff).unwrap_or_default()
}

pub(super) fn sanitize_sample_error(err: &anyhow::Error) -> String {
    let msg = err.to_string();
    let short: String = msg.chars().take(160).collect();
    format!("quota_sample_write_failed: {short}")
}

pub(super) fn sample_identity(identity: &AccountIdentity, source: Option<&str>) -> &'static str {
    if matches!(identity, AccountIdentity::DeviceLocal { .. }) {
        "device-fallback"
    } else if identity::source_requires_verified(source) {
        "verified-account"
    } else if source.is_some() {
        "observed-account"
    } else {
        "legacy-unknown"
    }
}

fn observation_hash(quota: &ProviderQuota) -> String {
    let payload = serde_json::json!({
        "available": quota.available,
        "reason": quota.reason,
        "planType": quota.plan_type,
        "creditsBalance": quota.credits_balance,
        "resetCredits": quota.reset_credits,
        "windows": quota.windows,
        "balances": quota.balances,
        "fetchedAt": quota.fetched_at,
    });
    let bytes = serde_json::to_vec(&payload).unwrap_or_default();
    hex::encode(Sha256::digest(&bytes))
}

fn record_observation_row(
    data_dir: &Path,
    quota: &ProviderQuota,
    lane: &dm_store::quota_db::LaneId,
) -> bool {
    let Ok(db) = store::try_for_dir(data_dir) else {
        return true;
    };
    let is_signed_out = quota.reason.as_deref() == Some("not_signed_in")
        || (quota.provider == "deepseek" && quota.reason.as_deref() == Some("no_credentials"));
    let (status, error, last_success_json, last_success_at_ms) = if is_signed_out {
        (
            dm_store::quota_db::ObservationStatus::SignedOut,
            None,
            None,
            None,
        )
    } else if quota.available && quota.reason.is_none() && quota.fetched_at.is_some() {
        (
            dm_store::quota_db::ObservationStatus::Ok,
            None,
            serde_json::to_string(quota).ok(),
            quota
                .fetched_at
                .as_deref()
                .map(sample_time)
                .filter(|ms| *ms > 0),
        )
    } else {
        (
            dm_store::quota_db::ObservationStatus::Unavailable,
            quota.reason.clone(),
            None,
            None,
        )
    };
    let now_ms = Utc::now().timestamp_millis();
    let record = dm_store::quota_db::ObservationRecord {
        provider: quota.provider.clone(),
        device_id: "local".to_owned(),
        source_id: quota.source.clone().unwrap_or_else(|| "unknown".to_owned()),
        source_instance_id: lane.lane_id.clone(),
        current_account_key: (!is_signed_out).then(|| quota.account_key.clone()),
        last_success_json,
        last_success_at_ms,
        last_attempt_status: status,
        last_attempt_error: error,
        last_attempt_at_ms: last_success_at_ms.unwrap_or(now_ms),
        content_hash: Some(observation_hash(quota)),
        suppressed: false,
    };
    db.upsert_observation(&record).unwrap_or(true)
}

pub(super) fn record_auto_samples(data_dir: &Path, providers: &[ProviderQuota]) -> Result<usize> {
    let db = store::try_for_dir(data_dir)?;
    let cutoff = Utc::now().timestamp_millis() - RETENTION_MS;
    let mut written = 0_usize;

    // Count active accounts sharing each base lane so coexisting multi-account
    // roots never kick each other into `switched`/`stale` on the same lane.
    let mut base_lane_counts = std::collections::HashMap::<(String, String), usize>::new();
    for p in providers {
        if p.account_state
            .as_deref()
            .is_some_and(|state| state != "current")
        {
            continue;
        }
        let base = store::lane_for_provider(p);
        *base_lane_counts
            .entry((base.provider, base.lane_id))
            .or_insert(0) += 1;
    }

    for p in providers {
        if p.account_state
            .as_deref()
            .is_some_and(|state| state != "current")
        {
            continue;
        }
        let Ok(account) = ingest_account("local", &p.provider, &p.account_key, p.source.as_deref())
        else {
            continue;
        };
        let mut lane = store::lane_for_provider(p);
        if base_lane_counts
            .get(&(lane.provider.clone(), lane.lane_id.clone()))
            .copied()
            .unwrap_or(0)
            > 1
        {
            lane.lane_id = format!("{}:{}", lane.lane_id, p.account_key);
        }
        let obs_changed = record_observation_row(data_dir, p, &lane);
        if !p.available || p.reason.is_some() {
            if obs_changed {
                store::apply_provider_with_lane(data_dir, p, &[], lane)?;
            }
            continue;
        }
        let Some(observed_at) = p.fetched_at.as_ref() else {
            if obs_changed {
                store::apply_provider_with_lane(data_dir, p, &[], lane)?;
            }
            continue;
        };
        let observed_ms = sample_time(observed_at);
        if observed_ms < cutoff {
            continue;
        }
        let mut pending = Vec::new();
        for w in &p.windows {
            let last = db
                .latest_local_sample(&p.provider, &p.account_key, &w.kind, cutoff)?
                .filter(|sample| {
                    sample.provider != "antigravity"
                        || antigravity::trusted_cache(sample.capture_source.as_deref())
                });
            let should_write = match last {
                None => true,
                Some(prev) => {
                    let prev_ms = prev.sampled_at_ms;
                    observed_ms > prev_ms
                        && ((prev.used_percent - w.used_percent).abs() >= 0.05
                            || prev.resets_at != w.resets_at
                            || observed_ms - prev_ms >= 10 * 60_000)
                }
            };
            if should_write {
                let sample = QuotaSample {
                    provider: p.provider.clone(),
                    window: w.kind.clone(),
                    sampled_at: observed_at.clone(),
                    used_percent: w.used_percent,
                    resets_at: w.resets_at.clone(),
                    account_key: account.identity.to_wire(),
                    source: "auto".to_owned(),
                    capture_source: Some(p.source.as_deref().unwrap_or("unknown").to_owned()),
                    identity_kind: Some(
                        sample_identity(&account.identity, p.source.as_deref()).to_owned(),
                    ),
                    device: Some(account.device.clone()),
                };
                written += 1;
                pending.push(sample);
            }
        }
        if obs_changed || !pending.is_empty() {
            store::apply_provider_with_lane(data_dir, p, &pending, lane)?;
        }
    }
    Ok(written)
}
