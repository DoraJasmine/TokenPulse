//! Pure account projection and field-level reading reconciliation.
//!
//! This module performs zero I/O, zero database access, and reads no wall clock:
//! callers pass `now_ms` explicitly so every freshness and merge rule is
//! deterministic and trivially testable.

use std::collections::BTreeMap;

use super::{ProviderQuota, QuotaBalance, QuotaWindow, ResetCredits, sample_time};

const RECORDED_STALE_MS: i64 = 2 * 60 * 60_000;
const ROLLOUT_STALE_MS: i64 = 60 * 60_000;
const ACTIVE_STALE_MS: i64 = 25 * 60_000;

/// Canonical freshness strings shared across HTTP responses, `RemoteNode`, and Sync.
pub(crate) const FRESHNESS_LIVE: &str = "live";
pub(crate) const FRESHNESS_RECORDED: &str = "recorded";
pub(crate) const FRESHNESS_CACHED: &str = "cached";
pub(crate) const FRESHNESS_EXPIRED: &str = "expired";
pub(crate) const FRESHNESS_UNAVAILABLE: &str = "unavailable";

/// Priority rank for breaking ties when two sources observed the same field at
/// the same timestamp (higher wins).
fn source_priority(source: Option<&str>) -> u8 {
    match source {
        Some("wham" | "hub-rpc" | "wsl-ide-hub-rpc" | "cli-hub-rpc" | "api-key" | "oauth") => 40,
        Some("oauth-login") => 38,
        Some("agy-cli") => 30,
        Some("rollout") => 25,
        Some("omp-history" | "zcode-log") => 20,
        Some("sync-peer" | "remote-node") => 10,
        _ => 0,
    }
}

/// Whether `source` represents a passive log/history observer rather than an active probe.
pub(crate) fn is_passive_source(source: Option<&str>) -> bool {
    matches!(source, Some("omp-history" | "zcode-log"))
}

fn stale_threshold_ms(source: Option<&str>) -> i64 {
    if is_passive_source(source) {
        RECORDED_STALE_MS
    } else if source == Some("rollout") {
        ROLLOUT_STALE_MS
    } else {
        ACTIVE_STALE_MS
    }
}

fn observed_ms(card: &ProviderQuota) -> i64 {
    card.fetched_at.as_deref().map_or(0, sample_time)
}

fn raw_error_code(reason: Option<&str>) -> Option<String> {
    let raw = reason?.trim();
    if raw.is_empty() || raw == "stale" || raw == "historical_switched" {
        return None;
    }
    Some(raw.strip_prefix("cached_").unwrap_or(raw).to_owned())
}

fn is_cached_fallback(card: &ProviderQuota) -> bool {
    card.reason
        .as_deref()
        .is_some_and(|r| r == "stale" || r.starts_with("cached_"))
}

/// Compute orthogonal `(freshness, last_error)` for a single projected card.
///
/// Guarantees a card never presents contradictory states (for example, a live
/// badge alongside an unresolved probe timeout).
pub(crate) fn resolve_freshness(
    card: &ProviderQuota,
    now_ms: i64,
) -> (&'static str, Option<String>) {
    let last_error = card
        .last_error
        .clone()
        .or_else(|| raw_error_code(card.reason.as_deref()));

    if !card.available || !card.has_reading() {
        return (FRESHNESS_UNAVAILABLE, last_error);
    }

    let has_balances = card.balances.as_ref().is_some_and(|list| !list.is_empty());
    let reset_times: Vec<i64> = card
        .windows
        .iter()
        .filter_map(|w| w.resets_at.as_deref().map(sample_time).filter(|ms| *ms > 0))
        .collect();
    if !card.windows.is_empty()
        && !has_balances
        && reset_times.len() == card.windows.len()
        && reset_times.iter().all(|&ms| ms <= now_ms)
    {
        return (FRESHNESS_EXPIRED, last_error);
    }

    if is_cached_fallback(card) || last_error.is_some() {
        return (FRESHNESS_CACHED, last_error);
    }

    if card.transport_source.as_deref() == Some("sync-peer") {
        return (FRESHNESS_CACHED, None);
    }

    let fetched_ms = observed_ms(card);
    if fetched_ms <= 0 {
        return (FRESHNESS_CACHED, None);
    }

    let age_ms = now_ms.saturating_sub(fetched_ms);
    if age_ms > stale_threshold_ms(card.source.as_deref()) {
        return (FRESHNESS_CACHED, None);
    }

    if is_passive_source(card.source.as_deref()) {
        (FRESHNESS_RECORDED, None)
    } else {
        (FRESHNESS_LIVE, None)
    }
}

/// Populate `freshness` and `last_error` in place using the single pure rule.
pub(crate) fn annotate_card(card: &mut ProviderQuota, now_ms: i64) {
    let (freshness, last_error) = resolve_freshness(card, now_ms);
    card.freshness = Some(freshness.to_owned());
    card.last_error = last_error;
}

/// Merge candidate cards that share `(device, provider, account_key)` using
/// field-level reconciliation while preserving distinct accounts and devices.
pub(crate) fn merge_device_accounts(cards: Vec<ProviderQuota>, now_ms: i64) -> Vec<ProviderQuota> {
    let mut order: Vec<(String, String, String)> = Vec::new();
    let mut groups: BTreeMap<(String, String, String), Vec<ProviderQuota>> = BTreeMap::new();
    for card in cards {
        let key = (
            card.device.clone(),
            card.provider.clone(),
            card.account_key.clone(),
        );
        if !groups.contains_key(&key) {
            order.push(key.clone());
        }
        groups.entry(key).or_default().push(card);
    }
    let mut out = Vec::with_capacity(order.len());
    for key in order {
        let Some(bucket) = groups.remove(&key) else {
            continue;
        };
        if bucket.len() == 1 {
            if let Some(mut single) = bucket.into_iter().next() {
                annotate_card(&mut single, now_ms);
                out.push(single);
            }
        } else if let Some(merged) = merge_account_cards(&bucket, now_ms) {
            out.push(merged);
        }
    }
    out
}

/// Field-level merge across multiple observations of the SAME account identity.
///
/// Selects the account-level primary card by freshness/timestamp/priority, then
/// merges each window (by `kind`), balance (by `currency`), `credits_balance`,
/// `reset_credits`, and `plan_type` independently so a source missing a field
/// never erases valid data from another source.
pub(crate) fn merge_account_cards(
    candidates: &[ProviderQuota],
    now_ms: i64,
) -> Option<ProviderQuota> {
    if candidates.is_empty() {
        return None;
    }
    let rank = |card: &ProviderQuota| -> (u8, i64, u8) {
        let (freshness, _) = resolve_freshness(card, now_ms);
        let tier = match freshness {
            FRESHNESS_LIVE => 4,
            FRESHNESS_RECORDED => 3,
            FRESHNESS_CACHED => 2,
            FRESHNESS_EXPIRED => 1,
            _ => 0,
        };
        (
            tier,
            observed_ms(card),
            source_priority(card.source.as_deref()),
        )
    };

    let mut ranked: Vec<&ProviderQuota> = candidates.iter().collect();
    ranked.sort_by_key(|a| std::cmp::Reverse(rank(a)));

    let mut merged = ranked[0].clone();
    let mut windows: BTreeMap<String, (i64, u8, QuotaWindow)> = BTreeMap::new();
    let mut balances: BTreeMap<String, (i64, u8, QuotaBalance)> = BTreeMap::new();
    let mut best_credits: Option<(i64, u8, f64)> = None;
    let mut best_reset: Option<(i64, u8, ResetCredits)> = None;
    let mut best_plan: Option<(i64, u8, String)> = None;

    for card in &ranked {
        if !card.available {
            continue;
        }
        let ts = observed_ms(card);
        let prio = source_priority(card.source.as_deref());
        for w in &card.windows {
            let replace = windows
                .get(&w.kind)
                .is_none_or(|(prev_ts, prev_prio, _)| (ts, prio) > (*prev_ts, *prev_prio));
            if replace {
                windows.insert(w.kind.clone(), (ts, prio, w.clone()));
            }
        }
        if let Some(list) = &card.balances {
            for b in list {
                let key = b.currency.to_ascii_uppercase();
                let replace = balances
                    .get(&key)
                    .is_none_or(|(prev_ts, prev_prio, _)| (ts, prio) > (*prev_ts, *prev_prio));
                if replace {
                    balances.insert(key, (ts, prio, b.clone()));
                }
            }
        }
        if let Some(credits) = card.credits_balance
            && best_credits.is_none_or(|(prev_ts, prev_prio, _)| (ts, prio) > (prev_ts, prev_prio))
        {
            best_credits = Some((ts, prio, credits));
        }
        if let Some(rc) = &card.reset_credits {
            let rc_ts = sample_time(&rc.observed_at).max(ts);
            let replace = best_reset
                .as_ref()
                .is_none_or(|(prev_ts, prev_prio, _)| (rc_ts, prio) > (*prev_ts, *prev_prio));
            if replace {
                best_reset = Some((rc_ts, prio, rc.clone()));
            }
        }
        if let Some(plan) = card
            .plan_type
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            && best_plan
                .as_ref()
                .is_none_or(|(prev_ts, prev_prio, _)| (ts, prio) > (*prev_ts, *prev_prio))
        {
            best_plan = Some((ts, prio, plan.to_owned()));
        }
    }

    if !windows.is_empty() {
        merged.windows = windows.into_values().map(|(_, _, w)| w).collect();
    }
    if !balances.is_empty() {
        merged.balances = Some(balances.into_values().map(|(_, _, b)| b).collect());
    }
    if let Some((_, _, credits)) = best_credits {
        merged.credits_balance = Some(credits);
    }
    if let Some((_, _, rc)) = best_reset {
        merged.reset_credits = Some(rc);
    }
    if let Some((_, _, plan)) = best_plan {
        merged.plan_type = Some(plan);
    }

    annotate_card(&mut merged, now_ms);
    Some(merged)
}

#[cfg(test)]
mod tests {
    use chrono::DateTime;

    use super::*;
    use crate::quota::{QuotaBalance, ResetCreditDetailState};

    const NOW: i64 = 1_797_700_000_000;

    fn iso(ms: i64) -> String {
        DateTime::from_timestamp_millis(ms)
            .map(|dt| dt.to_rfc3339())
            .expect("iso")
    }

    fn base(source: &str, fetched_at_ms: i64) -> ProviderQuota {
        ProviderQuota {
            provider: "openai".into(),
            tool: "codex".into(),
            label: "Codex (OpenAI)".into(),
            available: true,
            reason: None,
            source: Some(source.into()),
            plan_type: None,
            credits_balance: None,
            reset_credits: None,
            account_key: "openai:1111222233334444".into(),
            fetched_at: Some(iso(fetched_at_ms)),
            windows: Vec::new(),
            device: "local".into(),
            device_label: "本机".into(),
            balances: None,
            account_state: None,
            transport_source: None,
            freshness: None,
            last_error: None,
        }
    }

    #[test]
    fn freshness_is_orthogonal_to_errors_and_never_claims_live_when_stale() {
        let mut live = base("wham", NOW - 60_000);
        live.windows.push(QuotaWindow {
            kind: "session".into(),
            label: "5-hour".into(),
            used_percent: 20.0,
            resets_at: Some(iso(NOW + 3_600_000)),
            amounts: None,
        });
        assert_eq!(resolve_freshness(&live, NOW), (FRESHNESS_LIVE, None));

        // Raw timeout reason from a DB fallback must map to cached + last_error, never live.
        let mut timeout = live.clone();
        timeout.reason = Some("timeout".into());
        assert_eq!(
            resolve_freshness(&timeout, NOW),
            (FRESHNESS_CACHED, Some("timeout".into()))
        );

        let mut recorded = live.clone();
        recorded.source = Some("omp-history".into());
        recorded.fetched_at = Some(iso(NOW - 30 * 60_000));
        assert_eq!(
            resolve_freshness(&recorded, NOW),
            (FRESHNESS_RECORDED, None)
        );

        let mut expired = live.clone();
        expired.windows[0].resets_at = Some(iso(NOW - 1_000));
        assert_eq!(resolve_freshness(&expired, NOW), (FRESHNESS_EXPIRED, None));

        let mut balance_only = base("api-key", NOW - 60_000);
        balance_only.provider = "deepseek".into();
        balance_only.balances = Some(vec![QuotaBalance {
            currency: "CNY".into(),
            total: 12.5,
            granted: None,
            topped_up: None,
            limit: None,
            label: None,
            caption: None,
            details: None,
        }]);
        assert_eq!(
            resolve_freshness(&balance_only, NOW),
            (FRESHNESS_LIVE, None)
        );
    }

    #[test]
    fn merge_keeps_unique_fields_from_each_source_and_picks_newest_window() {
        let mut wham = base("wham", NOW - 20 * 60_000);
        wham.plan_type = Some("Pro 5x".into());
        wham.credits_balance = Some(10.0);
        wham.reset_credits = Some(ResetCredits {
            available_count: 2,
            observed_at: iso(NOW - 20 * 60_000),
            detail_state: ResetCreditDetailState::Available,
            next_expiry_at: None,
            expiring_within_7d: Some(0),
            expires: Some(Vec::new()),
        });
        wham.windows.push(QuotaWindow {
            kind: "session".into(),
            label: "5-hour".into(),
            used_percent: 15.0,
            resets_at: Some(iso(NOW + 3_600_000)),
            amounts: None,
        });

        let mut omp = base("omp-history", NOW - 2 * 60_000);
        omp.windows.push(QuotaWindow {
            kind: "session".into(),
            label: "5-hour".into(),
            used_percent: 42.0,
            resets_at: Some(iso(NOW + 3_600_000)),
            amounts: None,
        });

        let merged = merge_account_cards(&[wham, omp], NOW).expect("merged");
        assert_eq!(merged.windows[0].used_percent, 42.0);
        assert_eq!(merged.plan_type.as_deref(), Some("Pro 5x"));
        assert_eq!(merged.credits_balance, Some(10.0));
        assert_eq!(
            merged.reset_credits.as_ref().map(|r| r.available_count),
            Some(2)
        );
        assert_eq!(merged.freshness.as_deref(), Some(FRESHNESS_LIVE));
    }
}
