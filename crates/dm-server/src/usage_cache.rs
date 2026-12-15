//! Generation-guarded query and count caches for the local HTTP server.

use std::collections::{HashMap, VecDeque};
use std::io;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::SystemTime;

use anyhow::Result;
use dm_store::Filter;
use serde_json::Value;

const SUMMARY_CAPACITY: usize = 32;
const COUNT_CAPACITY: usize = 256;
const BASELINE_CAPACITY: usize = 16;

/// Cache key for the 30-day per-hour usage baseline shown on Today charts.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(crate) struct BaselineKey {
    pub sql_filter: Filter,
    pub peer_arg: Option<String>,
    pub peer_generation: u64,
    pub end_day: String,
}

/// Averaged 24-hour distribution over up to 30 trailing history days.
#[derive(Clone, Debug)]
pub(crate) struct CachedHourlyBaseline {
    pub hour_avg_tokens: [f64; 24],
    pub hour_avg_cost: [f64; 24],
    pub baseline_days: u32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct PricingStamp {
    modified: Option<SystemTime>,
    len: u64,
}

fn read_pricing_stamp(path: Option<&Path>) -> Option<PricingStamp> {
    let path = path?;
    match std::fs::metadata(path) {
        Ok(metadata) => Some(PricingStamp {
            modified: metadata.modified().ok(),
            len: metadata.len(),
        }),
        Err(error) if error.kind() == io::ErrorKind::NotFound => None,
        // On transient metadata errors, invalidate on next read by returning a distinct sentinel.
        Err(_) => Some(PricingStamp {
            modified: None,
            len: u64::MAX,
        }),
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum PricingStampState {
    Unchecked,
    Checked(Option<PricingStamp>),
}

/// Versioned in-memory cache that never publishes stale results across writes.
pub(crate) struct UsageCache {
    generation: AtomicU64,
    pricing_stamp: Mutex<PricingStampState>,
    summary: RwLock<VecDeque<(Filter, u64, Arc<Value>)>>,
    counts: RwLock<HashMap<Filter, (u64, u64)>>,
    baselines: RwLock<VecDeque<(BaselineKey, u64, CachedHourlyBaseline)>>,
}

impl Default for UsageCache {
    fn default() -> Self {
        Self::new()
    }
}

impl UsageCache {
    #[must_use]
    pub fn new() -> Self {
        Self {
            generation: AtomicU64::new(1),
            pricing_stamp: Mutex::new(PricingStampState::Unchecked),
            summary: RwLock::new(VecDeque::new()),
            counts: RwLock::new(HashMap::new()),
            baselines: RwLock::new(VecDeque::new()),
        }
    }

    /// Advance the cache generation so in-flight and cached reads will not serve stale data.
    pub fn invalidate(&self) {
        self.generation.fetch_add(1, Ordering::AcqRel);
    }

    /// Check whether the pricing override file changed and invalidate if so.
    pub fn check_pricing(&self, pricing_path: Option<&Path>) {
        let current = read_pricing_stamp(pricing_path);
        let mut slot = self
            .pricing_stamp
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        match *slot {
            PricingStampState::Checked(previous) if previous != current => {
                *slot = PricingStampState::Checked(current);
                drop(slot);
                self.invalidate();
            }
            PricingStampState::Unchecked => {
                *slot = PricingStampState::Checked(current);
            }
            PricingStampState::Checked(_) => {}
        }
    }

    pub fn generation(&self) -> u64 {
        self.generation.load(Ordering::Acquire)
    }

    /// Return a cached summary for `filter`, or compute it outside the cache lock.
    pub fn get_or_load_summary(
        &self,
        pricing_path: Option<&Path>,
        filter: &Filter,
        load: impl FnOnce() -> Result<Value>,
    ) -> Result<Arc<Value>> {
        self.check_pricing(pricing_path);
        let generation = self.generation();
        if let Ok(entries) = self.summary.read()
            && let Some((_, _, value)) = entries
                .iter()
                .find(|(key, version, _)| key == filter && *version == generation)
        {
            return Ok(Arc::clone(value));
        }
        let value = Arc::new(load()?);
        if self.generation() == generation {
            let mut entries = self
                .summary
                .write()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if self.generation() != generation {
                return Ok(value);
            }
            entries.retain(|(key, version, _)| *version == generation && key != filter);
            if entries.len() >= SUMMARY_CAPACITY {
                entries.pop_front();
            }
            entries.push_back((filter.clone(), generation, Arc::clone(&value)));
        }
        Ok(value)
    }

    /// Look up a cached total count for `filter` at the current generation.
    pub fn cached_count(&self, pricing_path: Option<&Path>, filter: &Filter) -> (u64, Option<u64>) {
        self.check_pricing(pricing_path);
        let generation = self.generation();
        let cached = self.counts.read().ok().and_then(|entries| {
            entries
                .get(filter)
                .filter(|(version, _)| *version == generation)
                .map(|(_, total)| *total)
        });
        (generation, cached)
    }

    /// Record a total count if no write invalidated the cache since `generation` was captured.
    pub fn put_count(&self, generation: u64, filter: Filter, total: u64) {
        if self.generation() != generation {
            return;
        }
        let mut entries = self
            .counts
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if self.generation() != generation {
            return;
        }
        entries.retain(|_, (version, _)| *version == generation);
        if entries.len() >= COUNT_CAPACITY {
            entries.clear();
        }
        entries.insert(filter, (generation, total));
    }

    /// Return a cached 30-day hourly baseline or compute it outside the cache lock.
    pub fn get_or_load_baseline(
        &self,
        pricing_path: Option<&Path>,
        key: &BaselineKey,
        load: impl FnOnce() -> Result<CachedHourlyBaseline>,
    ) -> Result<CachedHourlyBaseline> {
        self.check_pricing(pricing_path);
        let generation = self.generation();
        if let Ok(entries) = self.baselines.read()
            && let Some((_, _, cached)) = entries
                .iter()
                .find(|(entry_key, version, _)| entry_key == key && *version == generation)
        {
            return Ok(cached.clone());
        }
        let computed = load()?;
        if self.generation() == generation {
            let mut entries = self
                .baselines
                .write()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if self.generation() != generation {
                return Ok(computed);
            }
            entries.retain(|(entry_key, version, _)| *version == generation && entry_key != key);
            if entries.len() >= BASELINE_CAPACITY {
                entries.pop_front();
            }
            entries.push_back((key.clone(), generation, computed.clone()));
        }
        Ok(computed)
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use dm_store::Filter;
    use serde_json::json;

    use super::UsageCache;

    #[test]
    fn invalidation_during_load_cannot_publish_stale_summary() {
        let cache = UsageCache::new();
        let filter = Filter::default();
        let loads = AtomicUsize::new(0);

        let first = cache
            .get_or_load_summary(None, &filter, || {
                loads.fetch_add(1, Ordering::Relaxed);
                cache.invalidate();
                Ok(json!({ "version": 1 }))
            })
            .expect("first load succeeds");
        assert_eq!(*first, json!({ "version": 1 }));

        let second = cache
            .get_or_load_summary(None, &filter, || {
                loads.fetch_add(1, Ordering::Relaxed);
                Ok(json!({ "version": 2 }))
            })
            .expect("second load succeeds");
        assert_eq!(*second, json!({ "version": 2 }));
        assert_eq!(loads.load(Ordering::Relaxed), 2);

        let third = cache
            .get_or_load_summary(None, &filter, || {
                loads.fetch_add(1, Ordering::Relaxed);
                Ok(json!({ "version": 3 }))
            })
            .expect("third load hits cache");
        assert_eq!(*third, json!({ "version": 2 }));
        assert_eq!(loads.load(Ordering::Relaxed), 2);
    }

    #[test]
    fn count_cache_respects_generation_and_pricing_file_changes() {
        let dir = tempfile::tempdir().expect("tempdir");
        let pricing = dir.path().join("pricing.json");
        std::fs::write(&pricing, r#"{"fxRate":7.0}"#).expect("write initial pricing");

        let cache = UsageCache::new();
        let filter = Filter::default();
        let (gen1, hit) = cache.cached_count(Some(&pricing), &filter);
        assert_eq!(hit, None);
        cache.put_count(gen1, filter.clone(), 42);
        assert_eq!(
            cache.cached_count(Some(&pricing), &filter),
            (gen1, Some(42))
        );

        std::fs::write(&pricing, r#"{"fxRate":7.25,"customPrices":[]}"#).expect("update pricing");
        let (gen2, hit) = cache.cached_count(Some(&pricing), &filter);
        assert!(gen2 > gen1);
        assert_eq!(hit, None);
    }
}
