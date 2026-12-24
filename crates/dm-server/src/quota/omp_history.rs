//! Quota readings Oh My Pi recorded, joined to the accounts the native collectors report.
//!
//! One plan can be spent through several tools. omp stores what it observed for
//! an account under the same account digest `TokenPulse` uses, so a reading can
//! stand in for the native card of that account. An account keeps one card, and
//! the newest usable reading is the one shown.

use chrono::{DateTime, Utc};
use dm_collect::omp_quota::OmpUsageRow;
use dm_core::Tool;
use serde::Serialize;

use super::identity::AccountIdentity;
use super::registry::{self, QuotaProviderDef};
use super::{
    BTreeMap, Path, ProviderQuota, QuotaWindow, default_local_device, default_local_device_label,
    sample_time,
};

/// Source tag on cards and samples that come from omp's records.
pub(crate) const SOURCE: &str = "omp-history";

/// How far back a reading is still considered. omp records only while it is in
/// use, so an older reading says little about the plan now.
const LOOKBACK_MS: i64 = 24 * 3_600_000;

/// One account's most recent reading, as a card plus the moment omp recorded it.
pub(crate) struct OmpReading {
    pub quota: ProviderQuota,
    pub recorded_at: i64,
}

/// Read the rows omp recorded recently. Blocks on SQLite, so call it off the
/// async runtime. A database that cannot be read yields no rows.
pub(crate) fn read(agent_dir: &Path, now_ms: i64) -> Vec<OmpUsageRow> {
    dm_collect::omp_quota::read_usage_history(agent_dir, now_ms - LOOKBACK_MS).unwrap_or_default()
}

fn iso(ms: Option<i64>) -> Option<String> {
    ms.and_then(|ms| DateTime::<Utc>::from_timestamp_millis(ms).map(|dt| dt.to_rfc3339()))
}

/// The place a window kind takes on a card, the kind and the label shown for
/// it, or `None` for a label this build does not recognise. Labels follow the
/// native collectors, so a window keeps the same kind whichever tool reported it.
fn window_kind(label: &str) -> Option<(u8, &'static str, &'static str)> {
    let lower = label.to_ascii_lowercase();
    let words: Vec<&str> = lower
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|word| !word.is_empty())
        .collect();
    let has = |word: &str| words.contains(&word);
    let counts = |count: &str, units: &[&str]| {
        words
            .windows(2)
            .any(|pair| matches!(pair, [n, unit] if *n == count && units.contains(unit)))
    };
    if (has("monthly") || has("month")) && has("code") {
        Some((3, "bucket:month-code", "Monthly code"))
    } else if has("monthly") || has("month") || has("30d") || counts("30", &["day", "days"]) {
        Some((2, "monthly", "Monthly"))
    } else if has("5h") || counts("5", &["hour", "hours"]) {
        Some((0, "session", "5-hour"))
    } else if has("weekly") || has("week") || has("7d") || counts("7", &["day", "days"]) {
        Some((1, "weekly", "Weekly"))
    } else {
        None
    }
}

/// Reduce the rows to the most recent reading of each account.
///
/// A window that has already reset is left out. When omp records one kind of
/// window more than once, the row recorded last wins. Rows of a vendor this
/// build cannot join, or with a window label it does not recognise, are skipped.
pub(crate) fn readings(rows: &[OmpUsageRow], now_ms: i64) -> Vec<OmpReading> {
    struct Account {
        def: &'static QuotaProviderDef,
        key: String,
        plan_type: Option<String>,
        /// Windows by the place they take on the card, with the moment each was recorded.
        windows: BTreeMap<u8, (i64, QuotaWindow)>,
    }
    let mut accounts: BTreeMap<(String, String), Account> = BTreeMap::new();
    for row in rows {
        let Some(vendor) = registry::omp_vendor(&row.provider) else {
            continue;
        };
        let Some((place, kind, label)) =
            window_kind(&row.window_label).or_else(|| window_kind(&row.label))
        else {
            continue;
        };
        // Kimi retired weekly (7d) quota caps; drop stale historical 7d rows from omp records.
        if vendor.def.id == "kimi" && kind == "weekly" {
            continue;
        }
        let identity = match vendor.id_kind {
            registry::OmpAccountIdKind::Credential => {
                AccountIdentity::from_credential_hash(vendor.def.id, &row.account_hash)
            }
            registry::OmpAccountIdKind::Subject => {
                AccountIdentity::from_subject_hash(vendor.def.id, &row.account_hash)
            }
        };
        let Some(identity) = identity else {
            continue;
        };
        let window = QuotaWindow {
            kind: kind.to_owned(),
            label: label.to_owned(),
            used_percent: (row.used_fraction * 100.0).clamp(0.0, 100.0),
            resets_at: iso(row.resets_at),
            amounts: None,
        };
        let account = accounts
            .entry((vendor.def.id.to_owned(), row.account_hash.clone()))
            .or_insert_with(|| Account {
                def: vendor.def,
                key: identity.to_wire(),
                plan_type: vendor.plan_type,
                windows: BTreeMap::new(),
            });
        let replace = account
            .windows
            .get(&place)
            .is_none_or(|(recorded_at, _)| *recorded_at <= row.recorded_at);
        if replace {
            account.windows.insert(place, (row.recorded_at, window));
        }
    }

    accounts
        .into_values()
        .filter_map(|account| {
            let recorded_at = account.windows.values().map(|(at, _)| *at).max()?;
            let windows: Vec<_> = account
                .windows
                .into_values()
                .filter(|(_, window)| {
                    window
                        .resets_at
                        .as_deref()
                        .is_none_or(|resets_at| sample_time(resets_at) > now_ms)
                })
                .map(|(_, window)| window)
                .collect();
            let quota = ProviderQuota {
                provider: account.def.id.to_owned(),
                tool: account.def.tool.map_or(account.def.id, Tool::id).to_owned(),
                label: account.def.label.to_owned(),
                available: !windows.is_empty(),
                reason: None,
                source: Some(SOURCE.to_owned()),
                plan_type: account.plan_type,
                credits_balance: None,
                reset_credits: None,
                account_key: account.key,
                fetched_at: iso(Some(recorded_at)),
                windows,
                device: default_local_device(),
                device_label: default_local_device_label(),
                balances: None,
                account_state: None,
                transport_source: None,
                freshness: None,
                last_error: None,
            };
            Some(OmpReading { quota, recorded_at })
        })
        .collect()
}

/// What became of an account's omp reading.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum OmpReadingStatus {
    /// The native card for the account is usable and at least as new. It is what the page shows.
    Merged,
    /// A newer reading from another source is already stored, so that one stays.
    StoredNewer,
    /// The native card for the account is unavailable, so the reading stands in for it.
    InUse,
    /// No native collector reports this account; the reading is its only card.
    Standalone,
    /// Every window of the reading has reset, so it shows nothing.
    Expired,
}

/// How one account's omp reading was resolved.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OmpAccountState {
    pub provider: String,
    pub label: String,
    pub account_key: String,
    /// When omp recorded the reading.
    pub recorded_at: String,
    /// Windows of the reading that have not reset yet.
    pub windows: usize,
    pub status: OmpReadingStatus,
}

/// Keep one card per account. A reading stands in for the account's native card
/// unless a usable reading that is at least as new exists elsewhere. Returns how
/// each reading ended up, for the settings panel.
pub(crate) fn resolve(
    cards: &mut Vec<ProviderQuota>,
    readings: Vec<OmpReading>,
    stored: &[ProviderQuota],
) -> Vec<OmpAccountState> {
    let mut states = Vec::with_capacity(readings.len());
    for reading in readings {
        let quota = reading.quota;
        let state = OmpAccountState {
            provider: quota.provider.clone(),
            label: quota.label.clone(),
            account_key: quota.account_key.clone(),
            recorded_at: quota.fetched_at.clone().unwrap_or_default(),
            windows: quota.windows.len(),
            status: OmpReadingStatus::Expired,
        };
        let same_account = |card: &ProviderQuota| {
            card.provider == state.provider && card.account_key == state.account_key
        };
        let at_least_as_new = |card: &ProviderQuota| {
            card.available
                && !card.windows.is_empty()
                && card
                    .fetched_at
                    .as_deref()
                    .is_some_and(|at| sample_time(at) >= reading.recorded_at)
        };
        let outcome = match cards.iter_mut().find(|card| same_account(card)) {
            Some(card) if card.source.as_deref() != Some(SOURCE) && at_least_as_new(card) => {
                OmpReadingStatus::Merged
            }
            _ if quota.windows.is_empty() => OmpReadingStatus::Expired,
            // A stored omp snapshot is an earlier delivery of this same reading.
            _ if stored.iter().any(|card| {
                card.source.as_deref() != Some(SOURCE)
                    && same_account(card)
                    && at_least_as_new(card)
            }) =>
            {
                OmpReadingStatus::StoredNewer
            }
            Some(card) => {
                *card = quota;
                OmpReadingStatus::InUse
            }
            None => {
                cards.push(quota);
                OmpReadingStatus::Standalone
            }
        };
        states.push(OmpAccountState {
            status: outcome,
            ..state
        });
    }
    states
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: i64 = 1_700_000_000_000;
    const HOUR: i64 = 3_600_000;
    const KIMI: &str = "aaaa1111aaaa1111";
    const CODEX: &str = "bbbb2222bbbb2222";
    const GOOGLE: &str = "cccc3333cccc3333";

    fn row(provider: &str, account: &str, label: &str, used: f64, resets_in: i64) -> OmpUsageRow {
        OmpUsageRow {
            provider: provider.to_owned(),
            account_hash: account.to_owned(),
            limit_id: String::new(),
            label: label.to_owned(),
            window_label: label.to_owned(),
            used_fraction: used,
            status: "ok".to_owned(),
            resets_at: Some(NOW + resets_in),
            recorded_at: NOW - 60_000,
        }
    }

    fn kimi_reading(used: f64, recorded_at: i64) -> OmpReading {
        OmpReading {
            quota: ProviderQuota {
                provider: "kimi".to_owned(),
                tool: "kimi-code".to_owned(),
                label: "Kimi Code".to_owned(),
                available: true,
                reason: None,
                source: Some(SOURCE.to_owned()),
                plan_type: None,
                credits_balance: None,
                reset_credits: None,
                account_key: "kimi:default:1111222233334444".to_owned(),
                fetched_at: iso(Some(recorded_at)),
                windows: vec![QuotaWindow {
                    kind: "weekly".to_owned(),
                    label: "Weekly".to_owned(),
                    used_percent: used,
                    resets_at: iso(Some(NOW + HOUR)),
                    amounts: None,
                }],
                device: default_local_device(),
                device_label: default_local_device_label(),
                balances: None,
                account_state: None,
                transport_source: None,
                freshness: None,
                last_error: None,
            },
            recorded_at,
        }
    }

    fn native_kimi(available: bool, fetched_at: i64) -> ProviderQuota {
        let mut card = kimi_reading(10.0, fetched_at).quota;
        card.source = Some("api-key".to_owned());
        card.available = available;
        card.reason = (!available).then(|| "timeout".to_owned());
        card.fetched_at = iso(Some(fetched_at));
        if !available {
            card.windows.clear();
        }
        card
    }

    #[test]
    fn each_account_keeps_its_newest_reading_with_one_window_per_kind() {
        let rows = [
            row("kimi-code", KIMI, "5h limit", 0.2, HOUR),
            row("kimi-code", KIMI, "7 Day", 0.5, 7 * HOUR),
            // Recorded in the same instant: the more precise share comes last.
            row("kimi-code", KIMI, "limit_7d", 0.504, 7 * HOUR),
            // Monthly total and Monthly code must stay distinct and never overwrite each other.
            row("kimi-code", KIMI, "Monthly total", 0.7098, 20 * 24 * HOUR),
            row("kimi-code", KIMI, "Monthly code", 0.69, 20 * 24 * HOUR),
            // An older recording of the same window does not replace the newer one.
            OmpUsageRow {
                recorded_at: NOW - 2 * HOUR,
                ..row("kimi-code", KIMI, "5h limit", 0.9, HOUR)
            },
            row("openai-codex", CODEX, "5 hours", 0.3, HOUR),
            row("openai-codex", CODEX, "30 days", 0.4, 30 * 24 * HOUR),
            row("google-ai-ultra", GOOGLE, "Monthly", 0.7, 20 * 24 * HOUR),
        ];
        let readings = readings(&rows, NOW);
        assert_eq!(readings.len(), 3);
        let card = |provider: &str| {
            readings
                .iter()
                .find(|reading| reading.quota.provider == provider)
                .map(|reading| &reading.quota)
        };

        let kimi = card("kimi").expect("the Kimi account is read");
        assert_eq!(kimi.account_key, format!("kimi:default:{KIMI}"));
        assert_eq!(kimi.tool, "kimi-code");
        assert_eq!(kimi.source.as_deref(), Some(SOURCE));
        // Legacy Kimi 7d rows are dropped while 5h, monthly total, and monthly code stay distinct.
        assert_eq!(kimi.windows.len(), 3);
        assert!(kimi.windows.iter().all(|w| w.kind != "weekly"));
        assert_eq!(kimi.windows[0].kind, "session");
        assert_eq!(kimi.windows[0].used_percent, 20.0);
        assert_eq!(kimi.windows[1].kind, "monthly");
        assert!((kimi.windows[1].used_percent - 70.98).abs() < 1e-6);
        assert_eq!(kimi.windows[2].kind, "bucket:month-code");
        assert!((kimi.windows[2].used_percent - 69.0).abs() < 1e-6);

        let codex = card("openai").expect("the Codex account is read");
        assert_eq!(codex.account_key, format!("openai:{CODEX}"));
        assert_eq!(codex.tool, "codex");
        let kinds: Vec<&str> = codex.windows.iter().map(|w| w.kind.as_str()).collect();
        assert_eq!(kinds, ["session", "monthly"]);

        let google = card("google").expect("the Google account is read");
        assert_eq!(google.provider, "google");
        assert_eq!(google.tool, "google");
        assert_eq!(google.plan_type.as_deref(), Some("ultra"));
        assert_eq!(google.windows[0].kind, "monthly");
    }

    #[test]
    fn windows_that_already_reset_are_left_out() {
        let rows = [
            row("openai-codex", CODEX, "5 hours", 0.3, -1),
            row("openai-codex", CODEX, "7 days", 0.4, 24 * HOUR),
        ];
        let live = readings(&rows, NOW);
        assert_eq!(live.len(), 1);
        assert_eq!(live[0].quota.windows.len(), 1);
        assert_eq!(live[0].quota.windows[0].kind, "weekly");

        let expired = readings(&[row("openai-codex", CODEX, "5 hours", 0.3, -1)], NOW);
        assert!(!expired[0].quota.available);
        assert_eq!(expired[0].quota.windows.len(), 0);
    }

    #[test]
    fn rows_this_build_cannot_join_are_skipped() {
        let rows = [
            row("google-antigravity", KIMI, "Weekly", 0.1, HOUR),
            row("kimi-code", "zz", "tokens per minute", 0.1, HOUR),
            OmpUsageRow {
                account_hash: "not a digest".to_owned(),
                ..row("kimi-code", "zz", "5h limit", 0.1, HOUR)
            },
        ];
        assert_eq!(readings(&rows, NOW).len(), 0);
    }

    #[test]
    fn window_labels_follow_the_native_collectors() {
        for (label, expected) in [
            ("5h limit", Some((0, "session", "5-hour"))),
            ("5 hours", Some((0, "session", "5-hour"))),
            ("Weekly limit", Some((1, "weekly", "Weekly"))),
            ("7 Day", Some((1, "weekly", "Weekly"))),
            ("limit_7d", Some((1, "weekly", "Weekly"))),
            ("Monthly total", Some((2, "monthly", "Monthly"))),
            (
                "Monthly code",
                Some((3, "bucket:month-code", "Monthly code")),
            ),
            ("Monthly allowance", Some((2, "monthly", "Monthly"))),
            ("30 days", Some((2, "monthly", "Monthly"))),
            ("requests per minute", None),
            ("", None),
        ] {
            assert_eq!(window_kind(label), expected, "{label}");
        }
    }

    #[test]
    fn a_usable_native_card_supplies_the_account() {
        let mut cards = vec![native_kimi(true, NOW)];
        let states = resolve(&mut cards, vec![kimi_reading(40.0, NOW - HOUR)], &[]);
        assert_eq!(states[0].status, OmpReadingStatus::Merged);
        assert_eq!(states[0].windows, 1);
        assert_eq!(cards.len(), 1);
        assert_eq!(cards[0].source.as_deref(), Some("api-key"));
        assert_eq!(cards[0].windows[0].used_percent, 10.0);
    }

    #[test]
    fn a_reading_newer_than_the_native_card_replaces_it() {
        let mut cards = vec![native_kimi(true, NOW - 2 * HOUR)];
        let states = resolve(&mut cards, vec![kimi_reading(40.0, NOW - HOUR)], &[]);
        assert_eq!(states[0].status, OmpReadingStatus::InUse);
        assert_eq!(cards.len(), 1);
        assert_eq!(cards[0].windows[0].used_percent, 40.0);
    }

    #[test]
    fn an_unavailable_native_card_yields_to_the_reading() {
        let mut cards = vec![native_kimi(false, NOW)];
        let states = resolve(&mut cards, vec![kimi_reading(40.0, NOW - HOUR)], &[]);
        assert_eq!(states[0].status, OmpReadingStatus::InUse);
        // The reading takes the native card's place instead of adding a second card.
        assert_eq!(cards.len(), 1);
        assert!(cards[0].available);
        assert_eq!(cards[0].reason, None);
        assert_eq!(cards[0].windows[0].used_percent, 40.0);
    }

    #[test]
    fn a_newer_stored_reading_keeps_the_native_card_and_its_cached_snapshot() {
        let mut cards = vec![native_kimi(false, NOW)];
        let mut stored = native_kimi(true, NOW - 30 * 60_000);
        stored.reason = Some("stale".to_owned());
        let states = resolve(
            &mut cards,
            vec![kimi_reading(40.0, NOW - HOUR)],
            std::slice::from_ref(&stored),
        );
        assert_eq!(states[0].status, OmpReadingStatus::StoredNewer);
        assert_eq!(cards.len(), 1);
        // Unavailable cards are swapped for the stored snapshot when the page is built.
        assert!(!cards[0].available);
        assert_eq!(cards[0].reason.as_deref(), Some("timeout"));
    }

    #[test]
    fn an_earlier_delivery_of_the_same_reading_does_not_count_as_newer() {
        let mut cards = vec![native_kimi(false, NOW)];
        // The previous sampling round stored this very reading.
        let mut stored = kimi_reading(40.0, NOW - HOUR).quota;
        stored.reason = Some("stale".to_owned());
        let states = resolve(
            &mut cards,
            vec![kimi_reading(40.0, NOW - HOUR)],
            std::slice::from_ref(&stored),
        );
        assert_eq!(states[0].status, OmpReadingStatus::InUse);
        assert!(cards[0].available);
    }

    #[test]
    fn an_account_without_a_native_card_gets_one_from_the_reading() {
        let mut cards = Vec::new();
        let states = resolve(&mut cards, vec![kimi_reading(40.0, NOW - HOUR)], &[]);
        assert_eq!(states[0].status, OmpReadingStatus::Standalone);
        assert_eq!(cards.len(), 1);
        assert_eq!(states[0].account_key, "kimi:default:1111222233334444");
    }

    #[test]
    fn a_reading_whose_windows_all_reset_changes_nothing() {
        let mut cards = vec![native_kimi(false, NOW)];
        let mut reading = kimi_reading(40.0, NOW - HOUR);
        reading.quota.windows.clear();
        reading.quota.available = false;
        let states = resolve(&mut cards, vec![reading], &[]);
        assert_eq!(states[0].status, OmpReadingStatus::Expired);
        assert_eq!(states[0].windows, 0);
        let [card] = cards.as_slice() else {
            panic!("the native card is kept");
        };
        assert!(!card.available);
        assert_eq!(card.reason.as_deref(), Some("timeout"));
        assert_eq!(card.source.as_deref(), Some("api-key"));
    }
}
