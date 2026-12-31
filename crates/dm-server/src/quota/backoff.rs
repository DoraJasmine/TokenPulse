//! Lightweight in-memory per-lane retry backoff.
//!
//! Keeps scheduling state strictly in memory so retries never pollute SQLite or
//! sync revisions. Supports HTTP `429 Retry-After` seconds and capped exponential
//! backoff (`1m -> 2m -> 5m -> 15m`).

use std::collections::BTreeMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

const BASE_BACKOFF_SECS: u64 = 60;
const MAX_BACKOFF_SECS: u64 = 15 * 60;
const FORCE_MIN_COOLDOWN: Duration = Duration::from_secs(30);

#[derive(Clone, Debug)]
struct LaneBackoff {
    failures: u32,
    last_attempt: Instant,
    next_eligible_at: Instant,
    last_reason: String,
}

#[derive(Default)]
pub(crate) struct BackoffTable {
    lanes: Mutex<BTreeMap<String, LaneBackoff>>,
}

impl BackoffTable {
    /// Whether `lane_key` may execute now. Explicit `force` bypasses normal
    /// backoff while still honouring a short safety cooldown after a recent failure.
    pub(crate) fn can_run(&self, lane_key: &str, now: Instant, force: bool) -> bool {
        let guard = self
            .lanes
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let Some(state) = guard.get(lane_key) else {
            return true;
        };
        if force {
            return now.saturating_duration_since(state.last_attempt) >= FORCE_MIN_COOLDOWN;
        }
        now >= state.next_eligible_at
    }

    pub(crate) fn last_reason(&self, lane_key: &str) -> Option<String> {
        self.lanes
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(lane_key)
            .map(|state| state.last_reason.clone())
    }

    pub(crate) fn record_success(&self, lane_key: &str) {
        self.lanes
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(lane_key);
    }

    pub(crate) fn clear_prefix(&self, prefix: &str) {
        self.lanes
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .retain(|key, _| !key.starts_with(prefix));
    }

    pub(crate) fn record_failure(
        &self,
        lane_key: &str,
        reason: &str,
        retry_after: Option<Duration>,
        now: Instant,
    ) {
        let mut guard = self
            .lanes
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let failures = guard
            .get(lane_key)
            .map_or(1, |prev| prev.failures.saturating_add(1));
        let delay = failure_delay(failures, reason, retry_after);
        guard.insert(
            lane_key.to_owned(),
            LaneBackoff {
                failures,
                last_attempt: now,
                next_eligible_at: now + delay,
                last_reason: reason.to_owned(),
            },
        );
    }
}

fn failure_delay(failures: u32, reason: &str, retry_after: Option<Duration>) -> Duration {
    if let Some(hint) = retry_after {
        return hint.clamp(
            Duration::from_secs(BASE_BACKOFF_SECS),
            Duration::from_secs(MAX_BACKOFF_SECS),
        );
    }
    let secs = match failures {
        0 | 1 => BASE_BACKOFF_SECS,
        2 => 2 * BASE_BACKOFF_SECS,
        3 => 5 * BASE_BACKOFF_SECS,
        _ => MAX_BACKOFF_SECS,
    };
    let boosted = if reason == "http_429" {
        secs.max(2 * BASE_BACKOFF_SECS)
    } else {
        secs
    };
    Duration::from_secs(boosted.min(MAX_BACKOFF_SECS))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backoff_scales_respects_retry_after_and_resets_on_success() {
        let table = BackoffTable::default();
        let t0 = Instant::now();
        assert!(table.can_run("deepseek:api-key", t0, false));

        table.record_failure("deepseek:api-key", "timeout", None, t0);
        assert!(!table.can_run("deepseek:api-key", t0 + Duration::from_secs(10), false));
        assert!(!table.can_run("deepseek:api-key", t0 + Duration::from_secs(10), true));
        assert!(table.can_run("deepseek:api-key", t0 + Duration::from_secs(31), true));
        assert!(table.can_run("deepseek:api-key", t0 + Duration::from_secs(60), false));

        table.record_failure(
            "deepseek:api-key",
            "http_429",
            Some(Duration::from_secs(180)),
            t0 + Duration::from_secs(60),
        );
        assert!(!table.can_run("deepseek:api-key", t0 + Duration::from_secs(200), false));
        assert!(table.can_run("deepseek:api-key", t0 + Duration::from_secs(240), false));

        table.record_success("deepseek:api-key");
        assert!(table.can_run("deepseek:api-key", t0 + Duration::from_secs(241), false));
    }
}
