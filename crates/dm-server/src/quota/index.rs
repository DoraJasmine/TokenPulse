//! Account and device buckets for quota samples and interval consumption.

use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet};

use chrono::DateTime;

use super::estimator::QuotaSample;
use super::identity::{
    AccountRef, AccountSlug, CredentialFingerprint, Provider, SubjectHash, ingest_account,
};

/// The identity and device scope used to attribute a quota sample.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub(crate) enum SampleBucket {
    Verified {
        provider: Provider,
        subject: SubjectHash,
    },
    Named {
        device: String,
        provider: Provider,
        slug: AccountSlug,
    },
    // A credential fingerprint groups whichever devices hold the same credential.
    Credential {
        provider: Provider,
        fingerprint: CredentialFingerprint,
    },
    DeviceLocal {
        device: String,
        provider: Provider,
        namespace: String,
    },
}

impl SampleBucket {
    /// Build a bucket from an identity that has already passed the ingest gate.
    /// Legacy defaults are made explicitly device-local in their wire key.
    pub(crate) fn from_account(account: AccountRef) -> Self {
        let AccountRef { device, identity } = account;
        match identity {
            super::identity::AccountIdentity::Verified { provider, subject } => {
                Self::Verified { provider, subject }
            }
            super::identity::AccountIdentity::Named { provider, slug } => Self::Named {
                device,
                provider,
                slug,
            },
            super::identity::AccountIdentity::Credential {
                provider,
                fingerprint,
            } => Self::Credential {
                provider,
                fingerprint,
            },
            super::identity::AccountIdentity::DeviceLocal {
                provider,
                namespace,
            } => {
                let namespace = if namespace.as_str() == "default"
                    || namespace.as_str().starts_with("default@")
                {
                    format!("default@{device}")
                } else {
                    namespace.as_str().to_owned()
                };
                Self::DeviceLocal {
                    device,
                    provider,
                    namespace,
                }
            }
        }
    }

    pub(crate) fn provider(&self) -> Provider {
        match self {
            Self::Verified { provider, .. }
            | Self::Named { provider, .. }
            | Self::Credential { provider, .. }
            | Self::DeviceLocal { provider, .. } => *provider,
        }
    }

    /// Global subjects and Kimi fingerprints span devices.
    pub(crate) fn device(&self) -> Option<&str> {
        match self {
            Self::Verified { .. } | Self::Credential { .. } => None,
            Self::Named { device, .. } | Self::DeviceLocal { device, .. } => Some(device),
        }
    }

    /// Return the existing external JSON representation of this bucket's key.
    pub(crate) fn account_key(&self) -> String {
        match self {
            Self::Verified { provider, subject } => {
                format!("{}:{}", provider.as_str(), subject.as_str())
            }
            Self::Named { provider, slug, .. } => {
                format!("{}:{}", provider.as_str(), slug.as_str())
            }
            Self::Credential {
                provider,
                fingerprint,
                ..
            } => format!("{}:default:{}", provider.as_str(), fingerprint.as_str()),
            Self::DeviceLocal {
                provider,
                namespace,
                ..
            } => format!("{}:{}", provider.as_str(), namespace),
        }
    }

    pub(super) fn is_legacy_default(&self) -> bool {
        matches!(
            self,
            Self::DeviceLocal { namespace, .. } if namespace.starts_with("default@")
        )
    }
}

#[derive(Clone, Debug)]
pub(crate) struct ResolvedSample {
    pub(crate) bucket: SampleBucket,
    pub(crate) sample: QuotaSample,
    pub(crate) sampled_at_ms: i64,
}

struct NormalizedSample {
    resolved: ResolvedSample,
    pure_legacy_default: bool,
}

/// A normalized, deduplicated view of local and remote quota samples.
#[derive(Clone, Debug)]
pub(crate) struct ResolvedSampleIndex {
    samples: Vec<ResolvedSample>,
    by_bucket: BTreeMap<SampleBucket, Vec<usize>>,
    series_heads: Vec<usize>,
    by_key: BTreeMap<String, BTreeMap<String, BTreeSet<SampleBucket>>>,
    #[cfg(test)]
    quarantined: usize,
}

impl ResolvedSampleIndex {
    pub(crate) fn new(samples: Vec<QuotaSample>) -> Self {
        let (mut candidates, quarantined) = normalize_samples(samples);
        #[cfg(not(test))]
        let _ = quarantined;
        candidates.sort_by(compare_dedup);
        candidates.dedup_by(|a, b| same_dedup_key(a, b));
        candidates.sort_by(compare_output);

        let mut by_bucket = BTreeMap::<SampleBucket, Vec<usize>>::new();
        let mut by_key = BTreeMap::<String, BTreeMap<String, BTreeSet<SampleBucket>>>::new();
        let samples = candidates
            .into_iter()
            .map(|candidate| candidate.resolved)
            .collect::<Vec<_>>();
        let mut series_heads = Vec::new();
        let mut series = BTreeSet::new();
        for (position, resolved) in samples.iter().enumerate() {
            if series.insert((
                &resolved.bucket,
                effective_device(&resolved.sample),
                &resolved.sample.window,
            )) {
                series_heads.push(position);
            }
            if let Some(positions) = by_bucket.get_mut(&resolved.bucket) {
                positions.push(position);
                continue;
            }
            by_bucket.insert(resolved.bucket.clone(), vec![position]);
            insert_key(
                &mut by_key,
                &resolved.bucket,
                resolved.sample.account_key.clone(),
            );
            if resolved.bucket.is_legacy_default() {
                let provider = resolved.bucket.provider().as_str();
                insert_key(&mut by_key, &resolved.bucket, format!("{provider}:default"));
                insert_key(&mut by_key, &resolved.bucket, "default".to_owned());
            }
        }

        Self {
            samples,
            by_bucket,
            series_heads,
            by_key,
            #[cfg(test)]
            quarantined,
        }
    }

    /// Resolve a key only when it identifies one bucket. In particular, a
    /// device-scoped key present on multiple devices is deliberately ambiguous.
    pub(crate) fn bucket_for_key(&self, provider: &str, key: &str) -> Option<SampleBucket> {
        unique_bucket(self.by_key.get(provider)?.get(key)?, None)
    }

    /// Resolve a device-scoped key without guessing between same-named accounts.
    /// Verified buckets match every device because their identity is global.
    pub(crate) fn bucket_for_key_on_device(
        &self,
        device: &str,
        provider: &str,
        key: &str,
    ) -> Option<SampleBucket> {
        unique_bucket(self.by_key.get(provider)?.get(key)?, Some(device))
    }

    pub(crate) fn samples_for(
        &self,
        bucket: &SampleBucket,
        from: i64,
        to: i64,
    ) -> impl Iterator<Item = &ResolvedSample> {
        let positions = self.by_bucket.get(bucket).map_or(&[][..], Vec::as_slice);
        let start = positions.partition_point(|&i| self.samples[i].sampled_at_ms < from);
        positions[start..]
            .iter()
            .map(|&i| &self.samples[i])
            .take_while(move |sample| sample.sampled_at_ms <= to)
    }

    pub(super) fn series_heads(&self) -> impl Iterator<Item = &ResolvedSample> {
        self.series_heads.iter().map(|&i| &self.samples[i])
    }

    pub(super) fn in_range(&self, from: i64, to: i64) -> impl Iterator<Item = &ResolvedSample> {
        let start = self
            .samples
            .partition_point(|sample| sample.sampled_at_ms < from);
        self.samples[start..]
            .iter()
            .take_while(move |sample| sample.sampled_at_ms <= to)
    }

    #[cfg(test)]
    pub(crate) fn samples(&self) -> impl Iterator<Item = &ResolvedSample> {
        self.samples.iter()
    }

    #[cfg(test)]
    pub(crate) fn into_samples(self) -> Vec<QuotaSample> {
        self.samples
            .into_iter()
            .map(|resolved| resolved.sample)
            .collect()
    }

    #[cfg(test)]
    pub(crate) const fn quarantined(&self) -> usize {
        self.quarantined
    }
}

fn normalize_samples(samples: Vec<QuotaSample>) -> (Vec<NormalizedSample>, usize) {
    let mut verified = BTreeSet::new();
    let mut candidates = Vec::with_capacity(samples.len());
    let mut quarantined = 0_usize;

    for mut sample in samples {
        let device = sample.device.as_deref().unwrap_or("local");
        // Old RemoteNode payloads could omit accountKey, whose serde default
        // was the bare string `default`. That one shape is known legacy wire
        // compatibility; every other malformed key remains quarantined.
        let legacy_key =
            (sample.account_key == "default").then(|| format!("{}:default", sample.provider));
        let key = legacy_key.as_deref().unwrap_or(&sample.account_key);
        let Ok(account) = ingest_account(
            device,
            &sample.provider,
            key,
            sample.capture_source.as_deref(),
        ) else {
            quarantined += 1;
            continue;
        };
        let is_default = account.identity.is_legacy_default();
        if is_default && (sample.capture_source.is_some() || sample.identity_kind.is_some()) {
            quarantined += 1;
            continue;
        }

        let bucket = SampleBucket::from_account(account);
        if matches!(bucket, SampleBucket::Verified { .. }) {
            verified.insert((device.to_owned(), bucket.provider()));
        }
        if is_default {
            sample.account_key = bucket.account_key();
        }
        let sampled_at_ms = sample_time(&sample.sampled_at);
        candidates.push(NormalizedSample {
            resolved: ResolvedSample {
                bucket,
                sample,
                sampled_at_ms,
            },
            pure_legacy_default: is_default,
        });
    }

    candidates.retain(|candidate| {
        let keep = !candidate.pure_legacy_default
            || !verified.contains(&(
                effective_device(&candidate.resolved.sample).to_owned(),
                candidate.resolved.bucket.provider(),
            ));
        if !keep {
            quarantined += 1;
        }
        keep
    });
    (candidates, quarantined)
}

fn insert_key(
    index: &mut BTreeMap<String, BTreeMap<String, BTreeSet<SampleBucket>>>,
    bucket: &SampleBucket,
    key: String,
) {
    index
        .entry(bucket.provider().as_str().to_owned())
        .or_default()
        .entry(key)
        .or_default()
        .insert(bucket.clone());
}

fn unique_bucket(buckets: &BTreeSet<SampleBucket>, device: Option<&str>) -> Option<SampleBucket> {
    let mut matching = buckets.iter().filter(|bucket| {
        device.is_none_or(|device| bucket.device().is_none_or(|actual| actual == device))
    });
    let first = matching.next()?;
    matching.next().is_none().then(|| first.clone())
}

fn effective_device(sample: &QuotaSample) -> &str {
    sample.device.as_deref().unwrap_or("local")
}

fn sample_time(value: &str) -> i64 {
    DateTime::parse_from_rfc3339(value).map_or(0, |timestamp| timestamp.timestamp_millis())
}

fn same_dedup_key(a: &NormalizedSample, b: &NormalizedSample) -> bool {
    a.resolved.sampled_at_ms == b.resolved.sampled_at_ms
        && a.resolved.sample.provider == b.resolved.sample.provider
        && a.resolved.sample.account_key == b.resolved.sample.account_key
        && a.resolved.sample.window == b.resolved.sample.window
        && effective_device(&a.resolved.sample) == effective_device(&b.resolved.sample)
}

/// Sort duplicates together and choose their survivor independently of input
/// order. The first eight comparisons are the compatibility dedup key; the rest
/// only provide a deterministic winner for conflicting duplicate payloads.
fn compare_dedup(a: &NormalizedSample, b: &NormalizedSample) -> Ordering {
    a.resolved
        .sampled_at_ms
        .cmp(&b.resolved.sampled_at_ms)
        .then_with(|| a.resolved.sample.provider.cmp(&b.resolved.sample.provider))
        .then_with(|| {
            a.resolved
                .sample
                .account_key
                .cmp(&b.resolved.sample.account_key)
        })
        .then_with(|| a.resolved.sample.window.cmp(&b.resolved.sample.window))
        .then_with(|| {
            effective_device(&a.resolved.sample).cmp(effective_device(&b.resolved.sample))
        })
        .then_with(|| a.resolved.bucket.cmp(&b.resolved.bucket))
        .then_with(|| {
            a.resolved
                .sample
                .sampled_at
                .cmp(&b.resolved.sample.sampled_at)
        })
        .then_with(|| {
            a.resolved
                .sample
                .used_percent
                .total_cmp(&b.resolved.sample.used_percent)
        })
        .then_with(|| {
            a.resolved
                .sample
                .resets_at
                .cmp(&b.resolved.sample.resets_at)
        })
        .then_with(|| a.resolved.sample.source.cmp(&b.resolved.sample.source))
        .then_with(|| a.resolved.sample.device.cmp(&b.resolved.sample.device))
        .then_with(|| {
            a.resolved
                .sample
                .capture_source
                .cmp(&b.resolved.sample.capture_source)
        })
        .then_with(|| {
            a.resolved
                .sample
                .identity_kind
                .cmp(&b.resolved.sample.identity_kind)
        })
}

fn compare_output(a: &NormalizedSample, b: &NormalizedSample) -> Ordering {
    a.resolved
        .sampled_at_ms
        .cmp(&b.resolved.sampled_at_ms)
        .then_with(|| a.resolved.bucket.cmp(&b.resolved.bucket))
        .then_with(|| {
            effective_device(&a.resolved.sample).cmp(effective_device(&b.resolved.sample))
        })
        .then_with(|| a.resolved.sample.window.cmp(&b.resolved.sample.window))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(
        provider: &str,
        account_key: &str,
        device: Option<&str>,
        sampled_at: &str,
        used_percent: f64,
    ) -> QuotaSample {
        QuotaSample {
            provider: provider.to_owned(),
            window: "session".to_owned(),
            sampled_at: sampled_at.to_owned(),
            used_percent,
            resets_at: Some("2026-12-14T06:00:00Z".to_owned()),
            account_key: account_key.to_owned(),
            source: "auto".to_owned(),
            device: device.map(str::to_owned),
            capture_source: None,
            identity_kind: None,
        }
    }

    fn verified(sample: &mut QuotaSample) {
        sample.capture_source = Some("hub-rpc".to_owned());
        sample.identity_kind = Some("verified-account".to_owned());
    }

    #[test]
    fn pro_ultra_and_polluted_default_form_only_two_verified_buckets() {
        let pro = "antigravity:a4c8ac0a5f1979d6";
        let ultra = "antigravity:2b4f892c984933f1";
        let mut first = sample(
            "antigravity",
            pro,
            Some("local"),
            "2026-12-14T00:30:00Z",
            10.0,
        );
        verified(&mut first);
        let mut second = sample(
            "antigravity",
            ultra,
            Some("local"),
            "2026-12-14T01:30:00Z",
            20.0,
        );
        verified(&mut second);
        let mut polluted = sample(
            "antigravity",
            "antigravity:default",
            Some("local"),
            "2026-12-14T00:45:00Z",
            90.0,
        );
        polluted.capture_source = Some("hub-rpc".to_owned());
        polluted.identity_kind = Some("device-fallback".to_owned());

        let index = ResolvedSampleIndex::new(vec![polluted, second, first]);
        assert_eq!(index.quarantined(), 1);
        assert_eq!(index.samples().count(), 2);
        assert!(index.bucket_for_key("antigravity", pro).is_some());
        assert!(index.bucket_for_key("antigravity", ultra).is_some());
        assert!(
            index
                .bucket_for_key("antigravity", "antigravity:default")
                .is_none()
        );
    }

    #[test]
    fn pure_legacy_default_survives_only_without_a_verified_device_account() {
        let legacy = sample(
            "openai",
            "openai:default",
            None,
            "2026-12-14T00:30:00Z",
            10.0,
        );
        let index = ResolvedSampleIndex::new(vec![legacy.clone()]);
        assert_eq!(index.quarantined(), 0);
        let retained = index.into_samples();
        assert_eq!(retained.len(), 1);
        assert_eq!(retained[0].account_key, "openai:default@local");
        assert_eq!(retained[0].device, None);

        let mut current = sample(
            "openai",
            "openai:1111222233334444",
            Some("local"),
            "2026-12-14T01:30:00Z",
            20.0,
        );
        current.capture_source = Some("wham".to_owned());
        current.identity_kind = Some("verified-account".to_owned());
        let index = ResolvedSampleIndex::new(vec![legacy, current]);
        assert_eq!(index.quarantined(), 1);
        assert_eq!(index.samples().count(), 1);
    }

    #[test]
    fn verified_account_merges_devices_without_merging_device_scoped_accounts() {
        let key = "antigravity:a4c8ac0a5f1979d6";
        let mut local = sample(
            "antigravity",
            key,
            Some("local"),
            "2026-12-14T00:30:00Z",
            10.0,
        );
        verified(&mut local);
        let mut wsl = sample(
            "antigravity",
            key,
            Some("wsl"),
            "2026-12-14T01:30:00Z",
            20.0,
        );
        verified(&mut wsl);
        let index = ResolvedSampleIndex::new(vec![local, wsl]);
        let bucket = index
            .bucket_for_key("antigravity", key)
            .expect("verified bucket");
        assert_eq!(bucket.device(), None);
        assert_eq!(index.samples_for(&bucket, 0, i64::MAX).count(), 2);
        assert_eq!(
            index.bucket_for_key_on_device("wsl", "antigravity", key),
            Some(bucket)
        );

        let first = sample(
            "kimi",
            "kimi:work",
            Some("local"),
            "2026-12-14T00:30:00Z",
            10.0,
        );
        let second = sample(
            "kimi",
            "kimi:work",
            Some("wsl"),
            "2026-12-14T01:30:00Z",
            20.0,
        );
        let index = ResolvedSampleIndex::new(vec![first, second]);
        assert!(index.bucket_for_key("kimi", "kimi:work").is_none());
        assert_ne!(
            index.bucket_for_key_on_device("local", "kimi", "kimi:work"),
            index.bucket_for_key_on_device("wsl", "kimi", "kimi:work")
        );
    }

    #[test]
    fn legacy_remote_defaults_are_scoped_and_local_remote_duplicates_are_stable() {
        let local = sample("antigravity", "default", None, "2026-12-14T00:30:00Z", 20.0);
        let duplicate = sample(
            "antigravity",
            "default",
            Some("local"),
            "2026-12-14T00:30:00.000+00:00",
            10.0,
        );
        let remote = sample(
            "antigravity",
            "default",
            Some("wsl"),
            "2026-12-14T00:30:00Z",
            30.0,
        );
        let inputs = vec![local, duplicate, remote];
        let mut reversed = inputs.clone();
        reversed.reverse();

        let index = ResolvedSampleIndex::new(inputs);
        let reversed = ResolvedSampleIndex::new(reversed);
        assert_eq!(index.quarantined(), 0);
        assert_eq!(index.samples().count(), 2);
        let samples = index.into_samples();
        let reversed = reversed.into_samples();
        assert_eq!(samples[0].account_key, "antigravity:default@local");
        assert_eq!(samples[1].account_key, "antigravity:default@wsl");
        assert!((samples[0].used_percent - 10.0).abs() < f64::EPSILON);
        for (left, right) in samples.iter().zip(&reversed) {
            assert_eq!(left.account_key, right.account_key);
            assert_eq!(left.sampled_at, right.sampled_at);
            assert_eq!(left.used_percent, right.used_percent);
            assert_eq!(left.device, right.device);
        }
        let scoped = ResolvedSampleIndex::new(samples);
        assert!(
            scoped
                .bucket_for_key("antigravity", "antigravity:default")
                .is_none()
        );
        assert!(
            scoped
                .bucket_for_key_on_device("local", "antigravity", "antigravity:default")
                .is_some()
        );
        assert!(
            scoped
                .bucket_for_key_on_device("wsl", "antigravity", "default")
                .is_some()
        );
    }
}
