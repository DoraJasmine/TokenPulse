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

/// Which projection of `/api/usage/query` a summary cache entry holds.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub(crate) enum SummaryView {
    #[default]
    Full,
    /// Heatmap-only `daily` rows; must never be served to a full query.
    Daily,
}

/// Cache key for a usage summary. The view is part of the key so the
/// lightweight daily projection and the full response stay separate entries.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(crate) struct SummaryKey {
    pub sql_filter: Filter,
    pub view: SummaryView,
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

struct CacheEntry<K, V> {
    key: K,
    generation: u64,
    value: Arc<Mutex<Option<V>>>,
}

pub(crate) struct LoadCache<K, V, const CAPACITY: usize> {
    entries: RwLock<VecDeque<CacheEntry<K, V>>>,
}

impl<K: Clone + Eq, V: Clone, const CAPACITY: usize> LoadCache<K, V, CAPACITY> {
    pub(crate) fn new() -> Self {
        Self {
            entries: RwLock::new(VecDeque::new()),
        }
    }

    pub(crate) fn get_or_load(
        &self,
        key: &K,
        generation: u64,
        load: impl FnOnce() -> Result<V>,
    ) -> Result<V> {
        let slot = self.slot(key, generation);
        // Only identical, same-generation callers wait for this synchronous
        // load. A write creates a separate slot even while an old query runs.
        let mut value = slot
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(hit) = value.as_ref() {
            return Ok(hit.clone());
        }
        let loaded = load()?;
        *value = Some(loaded.clone());
        Ok(loaded)
    }

    fn slot(&self, key: &K, generation: u64) -> Arc<Mutex<Option<V>>> {
        let find = |entries: &VecDeque<CacheEntry<K, V>>| {
            entries
                .iter()
                .find(|entry| entry.generation == generation && entry.key == *key)
                .map(|entry| Arc::clone(&entry.value))
        };
        if let Ok(entries) = self.entries.read()
            && let Some(hit) = find(&entries)
        {
            return hit;
        }
        let mut entries = self
            .entries
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(hit) = find(&entries) {
            return hit;
        }
        let value = Arc::new(Mutex::new(None));
        if let Some(first) = entries.front()
            && first.generation > generation
        {
            return value;
        }
        let stale = entries
            .front()
            .is_some_and(|first| first.generation != generation)
            .then(|| std::mem::take(&mut *entries));
        let evicted = (entries.len() >= CAPACITY).then(|| entries.pop_front());
        entries.push_back(CacheEntry {
            key: key.clone(),
            generation,
            value: Arc::clone(&value),
        });
        drop(entries);
        // Large JSON trees must be freed outside the shared lock.
        drop((stale, evicted));
        value
    }
}

/// Versioned in-memory cache that never publishes stale results across writes.
pub(crate) struct UsageCache {
    generation: AtomicU64,
    pricing_stamp: Mutex<PricingStampState>,
    summary: LoadCache<SummaryKey, Arc<Value>, SUMMARY_CAPACITY>,
    counts: RwLock<HashMap<Filter, (u64, u64)>>,
    baselines: LoadCache<BaselineKey, CachedHourlyBaseline, BASELINE_CAPACITY>,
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
            summary: LoadCache::new(),
            counts: RwLock::new(HashMap::new()),
            baselines: LoadCache::new(),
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

    /// Return a cached summary for `key`, or compute it outside the cache lock.
    pub fn get_or_load_summary(
        &self,
        generation: u64,
        key: &SummaryKey,
        load: impl FnOnce() -> Result<Value>,
    ) -> Result<Arc<Value>> {
        self.summary
            .get_or_load(key, generation, || load().map(Arc::new))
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
        generation: u64,
        key: &BaselineKey,
        load: impl FnOnce() -> Result<CachedHourlyBaseline>,
    ) -> Result<CachedHourlyBaseline> {
        self.baselines.get_or_load(key, generation, load)
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use dm_store::Filter;
    use serde_json::json;

    use super::{SummaryKey, SummaryView, UsageCache};

    #[test]
    fn invalidation_during_load_cannot_publish_stale_summary() {
        let cache = UsageCache::new();
        let key = SummaryKey {
            sql_filter: Filter::default(),
            view: SummaryView::Full,
        };
        let loads = AtomicUsize::new(0);

        let first = cache
            .get_or_load_summary(cache.generation(), &key, || {
                loads.fetch_add(1, Ordering::Relaxed);
                cache.invalidate();
                Ok(json!({ "version": 1 }))
            })
            .expect("first load succeeds");
        assert_eq!(*first, json!({ "version": 1 }));

        let second = cache
            .get_or_load_summary(cache.generation(), &key, || {
                loads.fetch_add(1, Ordering::Relaxed);
                Ok(json!({ "version": 2 }))
            })
            .expect("second load succeeds");
        assert_eq!(*second, json!({ "version": 2 }));
        assert_eq!(loads.load(Ordering::Relaxed), 2);

        let third = cache
            .get_or_load_summary(cache.generation(), &key, || {
                loads.fetch_add(1, Ordering::Relaxed);
                Ok(json!({ "version": 3 }))
            })
            .expect("third load hits cache");
        assert_eq!(*third, json!({ "version": 2 }));
        assert_eq!(loads.load(Ordering::Relaxed), 2);
    }

    #[test]
    fn failed_load_is_retried_and_old_completion_cannot_overwrite_fresh_data() {
        let cache = UsageCache::new();
        let key = SummaryKey {
            sql_filter: Filter::default(),
            view: SummaryView::Full,
        };
        let old = cache.generation();
        let error = cache.get_or_load_summary(old, &key, || anyhow::bail!("busy"));
        assert!(error.is_err());
        let first = cache
            .get_or_load_summary(old, &key, || {
                cache.invalidate();
                cache.get_or_load_summary(cache.generation(), &key, || Ok(json!(2)))?;
                Ok(json!(1))
            })
            .expect("retry succeeds");
        assert_eq!(*first, json!(1));
        let current = cache
            .get_or_load_summary(cache.generation(), &key, || Ok(json!(3)))
            .expect("fresh generation retained");
        assert_eq!(*current, json!(2));
    }

    #[test]
    fn daily_view_and_full_view_never_share_a_summary_entry() {
        let cache = UsageCache::new();
        let full = SummaryKey {
            sql_filter: Filter::default(),
            view: SummaryView::Full,
        };
        let daily = SummaryKey {
            sql_filter: Filter::default(),
            view: SummaryView::Daily,
        };
        let generation = cache.generation();

        let first_daily = cache
            .get_or_load_summary(generation, &daily, || Ok(json!({ "view": "daily" })))
            .expect("daily load");
        let first_full = cache
            .get_or_load_summary(generation, &full, || Ok(json!({ "view": "full" })))
            .expect("full load");
        assert_eq!(*first_full, json!({ "view": "full" }));

        let again_daily = cache
            .get_or_load_summary(generation, &daily, || Ok(json!({ "view": "reloaded" })))
            .expect("daily hit");
        let again_full = cache
            .get_or_load_summary(generation, &full, || Ok(json!({ "view": "reloaded" })))
            .expect("full hit");
        assert!(Arc::ptr_eq(&again_daily, &first_daily));
        assert!(Arc::ptr_eq(&again_full, &first_full));
        assert_eq!(*again_full, json!({ "view": "full" }));
        assert_eq!(*again_daily, json!({ "view": "daily" }));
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
