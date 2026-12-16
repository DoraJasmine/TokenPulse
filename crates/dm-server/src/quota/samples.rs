use super::{
    AccountIdentity, Digest, Path, PathBuf, ProviderQuota, QuotaSample, RETENTION_MS, Result,
    Sha256, Utc, antigravity, estimator_dir, identity, ingest_account, sample_time, store,
};

pub(super) fn load_samples(data_dir: &Path) -> Vec<QuotaSample> {
    let cutoff = Utc::now().timestamp_millis() - RETENTION_MS;
    store::samples_since(data_dir, cutoff).unwrap_or_default()
}

#[cfg(test)]
pub(crate) fn append_sample(data_dir: &Path, sample: &QuotaSample) -> Result<()> {
    store::append_sample(data_dir, sample).map(|_| ())
}

pub(super) fn named_kimi_cache_path(data_dir: &Path, account_key: &str) -> PathBuf {
    let hash = hex::encode(Sha256::digest(account_key.as_bytes()));
    estimator_dir(data_dir).join(format!("kimi-account-{hash:.16}.json"))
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

pub(super) fn record_auto_samples(data_dir: &Path, providers: &[ProviderQuota]) -> Result<usize> {
    let db = store::try_for_dir(data_dir)?;
    let cutoff = Utc::now().timestamp_millis() - RETENTION_MS;
    let mut written = 0_usize;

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
        if !p.available || p.reason.is_some() {
            store::apply_provider(data_dir, p, &[])?;
            continue;
        }
        let Some(observed_at) = p.fetched_at.as_ref() else {
            store::apply_provider(data_dir, p, &[])?;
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
        store::apply_provider(data_dir, p, &pending)?;
    }
    Ok(written)
}
