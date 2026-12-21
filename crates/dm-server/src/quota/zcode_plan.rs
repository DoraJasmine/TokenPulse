//! The plan balance `ZCode` recorded, as the quota card of this device's `ZCode`
//! account.
//!
//! A balance says how much of a plan is left, counted in the plan's own unit. A
//! plan grants a balance once (`one_time`) or renews it; either way the balance
//! stops being usable at the end of its period, which the card reports as the
//! window's reset time.

use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;

use chrono::{DateTime, Utc};
use dm_collect::zcode_quota::{self, ZcodePlanBalance, ZcodePlanReading};

use super::registry::QuotaProviderDef;
use super::{
    ProviderQuota, QuotaWindow, WindowAmounts, default_local_device, default_local_device_label,
};

/// Source tag on the card and on the samples taken from it.
pub(crate) const SOURCE: &str = "zcode-log";

/// The log says nothing about who the account is, so the card is the `ZCode`
/// account of this device.
const ACCOUNT_KEY: &str = "zhipu:default";

/// The label of a one-time balance whose name the response left out.
pub(crate) const ONE_TIME_LABEL: &str = "One-time";

/// The label of each recurring window kind.
const KIND_LABELS: &[(&str, &str)] = &[
    ("session", "5-hour"),
    ("weekly", "Weekly"),
    ("monthly", "Monthly"),
];

/// Read the newest plan balance across every root, surfacing read failures
/// instead of pretending no recent record exists.
/// Blocks on file reads, so call it off the async runtime.
pub(crate) fn read(roots: &[PathBuf], now_ms: i64) -> Result<Option<ZcodePlanReading>, ()> {
    let mut best: Option<ZcodePlanReading> = None;
    let mut saw_error = false;
    for root in roots {
        match zcode_quota::read_latest_plan_balance(&zcode_quota::logs_dir(root), now_ms) {
            Ok(Some(reading)) => {
                if best
                    .as_ref()
                    .is_none_or(|prev| reading.observed_at > prev.observed_at)
                {
                    best = Some(reading);
                }
            }
            Ok(None) => {}
            Err(_) => saw_error = true,
        }
    }
    if best.is_some() || !saw_error {
        Ok(best)
    } else {
        Err(())
    }
}

/// The card for this device's `ZCode` account. Without a recent reading, or
/// with a reading that carries no usable balance, the card says why instead.
pub(crate) fn card_from_result(
    def: &'static QuotaProviderDef,
    result: Result<&Option<ZcodePlanReading>, &()>,
) -> ProviderQuota {
    if let Ok(reading) = result {
        card(def, reading.as_ref())
    } else {
        let mut out = card(def, None);
        out.reason = Some("log_read_failed".to_owned());
        out
    }
}

/// The card for this device's `ZCode` account. Without a recent reading, or
/// with a reading that carries no usable balance, the card says why instead.
pub(crate) fn card(
    def: &'static QuotaProviderDef,
    reading: Option<&ZcodePlanReading>,
) -> ProviderQuota {
    let windows = reading.map(|r| windows(&r.balances)).unwrap_or_default();
    let reason = windows.is_empty().then(|| {
        match reading {
            None => "no_recent_record",
            Some(r) if r.plan_count == 0 => "no_active_plan",
            Some(_) => "plan_unrecognised",
        }
        .to_owned()
    });
    ProviderQuota {
        provider: def.id.to_owned(),
        tool: def.tool.map_or(def.id, dm_core::Tool::id).to_owned(),
        label: def.label.to_owned(),
        available: !windows.is_empty(),
        reason,
        source: Some(SOURCE.to_owned()),
        plan_type: reading.and_then(plan_type),
        credits_balance: None,
        reset_credits: None,
        account_key: ACCOUNT_KEY.to_owned(),
        fetched_at: reading.map(|r| iso(r.observed_at)),
        windows,
        device: default_local_device(),
        device_label: default_local_device_label(),
        balances: None,
        account_state: None,
        transport_source: None,
        freshness: None,
        last_error: None,
    }
}

/// The window kind of a renewal period. A period this build does not know
/// yields `None`, since its balances cannot say when they run out.
fn window_kind(period: &str) -> Option<&'static str> {
    match period.trim().to_ascii_lowercase().as_str() {
        "one_time" | "onetime" | "one-time" => Some("one_time"),
        "monthly" | "month" => Some("monthly"),
        "weekly" | "week" => Some("weekly"),
        "session" | "5h" => Some("session"),
        _ => None,
    }
}

/// The place a window takes on a card: shortest period first.
fn rank(kind: &str) -> u8 {
    match kind.split(':').next().unwrap_or_default() {
        "session" => 0,
        "weekly" => 1,
        "monthly" => 2,
        _ => 3,
    }
}

/// `name` reduced to the characters a window kind may carry.
fn slug(name: &str) -> String {
    let mut out = String::new();
    for ch in name.chars().filter(char::is_ascii) {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
        } else if !out.ends_with('-') {
            out.push('-');
        }
    }
    let trimmed = out.trim_matches('-');
    let short = trimmed.get(..40.min(trimmed.len())).unwrap_or_default();
    if short.is_empty() {
        "balance".to_owned()
    } else {
        short.trim_matches('-').to_owned()
    }
}

fn iso(ms: i64) -> String {
    DateTime::<Utc>::from_timestamp_millis(ms)
        .map(|dt| dt.to_rfc3339())
        .unwrap_or_default()
}

/// The plan name of the card when its balances all belong to one named plan.
fn plan_type(reading: &ZcodePlanReading) -> Option<String> {
    let mut names = reading
        .balances
        .iter()
        .map(|balance| balance.plan_name.as_str())
        .filter(|name| !name.is_empty());
    let first = names.next()?;
    names.all(|name| name == first).then(|| first.to_owned())
}

/// One window per balance. Balances of one kind keep the kind on its own while
/// they are alone; once several run at the same time each gets its name
/// appended, or its plan and name when their names are alike.
fn windows(balances: &[ZcodePlanBalance]) -> Vec<QuotaWindow> {
    let mut of_kind: BTreeMap<&'static str, usize> = BTreeMap::new();
    let mut of_name: BTreeMap<(&'static str, String), usize> = BTreeMap::new();
    for balance in balances {
        if let Some(kind) = window_kind(&balance.period) {
            *of_kind.entry(kind).or_default() += 1;
            *of_name.entry((kind, slug(&balance.name))).or_default() += 1;
        }
    }
    let plan_names: BTreeSet<&str> = balances
        .iter()
        .map(|balance| balance.plan_name.as_str())
        .filter(|name| !name.is_empty())
        .collect();
    let name_the_plan = plan_names.len() > 1;

    let mut out: Vec<QuotaWindow> = Vec::new();
    for balance in balances {
        let Some(base) = window_kind(&balance.period) else {
            continue;
        };
        let kind = if of_kind.get(base).copied().unwrap_or_default() > 1 {
            let alike = of_name
                .get(&(base, slug(&balance.name)))
                .copied()
                .unwrap_or_default()
                > 1;
            let suffix = if alike {
                slug(&format!("{} {}", balance.plan_name, balance.name))
            } else {
                slug(&balance.name)
            };
            format!("{base}:{suffix}")
        } else {
            base.to_owned()
        };
        if out.iter().any(|window| window.kind == kind) {
            continue;
        }
        let name = if !balance.name.is_empty() {
            balance.name.clone()
        } else if base == "one_time" {
            ONE_TIME_LABEL.to_owned()
        } else {
            KIND_LABELS
                .iter()
                .find(|(known, _)| *known == base)
                .map_or(base, |(_, label)| *label)
                .to_owned()
        };
        let label = if name_the_plan && !balance.plan_name.is_empty() {
            format!("{} · {}", balance.plan_name, name)
        } else {
            name
        };
        out.push(QuotaWindow {
            kind,
            label,
            used_percent: (balance.used / balance.total * 100.0).clamp(0.0, 100.0),
            resets_at: balance
                .period_end
                .and_then(DateTime::<Utc>::from_timestamp_millis)
                .map(|dt| dt.to_rfc3339()),
            amounts: Some(WindowAmounts {
                used: balance.used,
                total: balance.total,
                unit: balance.unit.clone(),
            }),
        });
    }
    out.sort_by(|a, b| {
        rank(&a.kind)
            .cmp(&rank(&b.kind))
            .then_with(|| a.label.cmp(&b.label))
    });
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn def() -> &'static QuotaProviderDef {
        super::super::registry::provider_def("zhipu").expect("zhipu is registered")
    }

    fn balance(period: &str, name: &str, used: f64, total: f64) -> ZcodePlanBalance {
        ZcodePlanBalance {
            plan_name: "ZCODE WEEKEND BUILD".to_owned(),
            name: name.to_owned(),
            period: period.to_owned(),
            unit: "token".to_owned(),
            total,
            used,
            remaining: total - used,
            period_start: Some(1_796_605_200_000 - 86_400_000),
            period_end: Some(1_796_605_200_000),
        }
    }

    fn reading(balances: Vec<ZcodePlanBalance>) -> ZcodePlanReading {
        ZcodePlanReading {
            observed_at: 1_797_656_400_000,
            plan_count: 1,
            balances,
        }
    }

    fn kinds(card: &ProviderQuota) -> Vec<&str> {
        card.windows.iter().map(|w| w.kind.as_str()).collect()
    }

    #[test]
    fn a_one_time_balance_becomes_one_window_with_its_amounts() {
        let reading = reading(vec![balance(
            "one_time",
            "GLM-5.4",
            90_630_953.0,
            100_000_000.0,
        )]);
        let card = card(def(), Some(&reading));
        assert_eq!(card.provider, "zhipu");
        assert_eq!(card.tool, "zcode");
        assert_eq!(card.label, "ZCode");
        assert_eq!(card.account_key, "zhipu:default");
        assert_eq!(card.source.as_deref(), Some(SOURCE));
        assert_eq!(card.plan_type.as_deref(), Some("ZCODE WEEKEND BUILD"));
        assert_eq!(
            card.fetched_at.as_deref(),
            Some("2026-12-19T05:00:00+00:00")
        );
        assert!(card.available);
        assert_eq!(card.reason, None);
        let [window] = card.windows.as_slice() else {
            panic!("one window");
        };
        assert_eq!(window.kind, "one_time");
        assert_eq!(window.label, "GLM-5.4");
        assert!((window.used_percent - 90.630_953).abs() < 1e-9);
        // A one-time balance does not reset; it runs out.
        assert_eq!(
            window.resets_at.as_deref(),
            Some("2026-12-07T01:00:00+00:00")
        );
        assert_eq!(
            window.amounts,
            Some(WindowAmounts {
                used: 90_630_953.0,
                total: 100_000_000.0,
                unit: "token".to_owned(),
            })
        );
    }

    #[test]
    fn concurrent_balances_of_one_kind_are_told_apart_by_name() {
        let reading = reading(vec![
            balance("one_time", "GLM-5.4 Air", 1.0, 10.0),
            balance("one_time", "GLM-5.4", 2.0, 10.0),
        ]);
        let card = card(def(), Some(&reading));
        assert_eq!(kinds(&card), ["one_time:glm-5-4", "one_time:glm-5-4-air"]);
        assert_eq!(card.windows[0].label, "GLM-5.4");
        assert_eq!(card.windows[1].label, "GLM-5.4 Air");
    }

    #[test]
    fn recurring_periods_become_the_matching_window_kind() {
        let reading = reading(vec![
            balance("monthly", "", 1.0, 4.0),
            balance("Weekly", "Weekly cap", 1.0, 2.0),
        ]);
        let card = card(def(), Some(&reading));
        // Shortest period first, whichever order the response listed them in.
        assert_eq!(kinds(&card), ["weekly", "monthly"]);
        assert_eq!(card.windows[0].label, "Weekly cap");
        // A nameless recurring balance takes the label of its kind.
        assert_eq!(card.windows[1].label, "Monthly");
    }

    #[test]
    fn a_nameless_one_time_balance_gets_a_generic_label() {
        let reading = reading(vec![balance("one_time", "", 0.0, 10.0)]);
        let card = card(def(), Some(&reading));
        assert_eq!(card.windows[0].label, ONE_TIME_LABEL);
        assert_eq!(card.windows[0].used_percent, 0.0);
    }

    #[test]
    fn balances_that_are_alike_are_told_apart_by_plan() {
        let mut other = balance("one_time", "GLM-5.4", 1.0, 10.0);
        other.plan_name = "ZCODE PRO".to_owned();
        let reading = reading(vec![balance("one_time", "GLM-5.4", 1.0, 10.0), other]);
        let card = card(def(), Some(&reading));
        assert_eq!(card.plan_type, None);
        assert_eq!(
            kinds(&card),
            [
                "one_time:zcode-pro-glm-5-4",
                "one_time:zcode-weekend-build-glm-5-4"
            ]
        );
        assert_eq!(card.windows[0].label, "ZCODE PRO · GLM-5.4");
        assert_eq!(card.windows[1].label, "ZCODE WEEKEND BUILD · GLM-5.4");
    }

    #[test]
    fn without_a_usable_balance_the_card_says_why() {
        let absent = card(def(), None);
        assert!(!absent.available);
        assert_eq!(absent.reason.as_deref(), Some("no_recent_record"));
        assert_eq!(absent.fetched_at, None);
        assert!(absent.windows.is_empty());

        let no_plan = ZcodePlanReading {
            plan_count: 0,
            ..reading(Vec::new())
        };
        let no_plan = card(def(), Some(&no_plan));
        assert_eq!(no_plan.reason.as_deref(), Some("no_active_plan"));
        assert_eq!(
            no_plan.fetched_at.as_deref(),
            Some("2026-12-19T05:00:00+00:00")
        );

        let unknown = reading(vec![balance("fortnightly", "GLM-5.4", 1.0, 10.0)]);
        let card = card(def(), Some(&unknown));
        assert!(!card.available);
        assert_eq!(card.reason.as_deref(), Some("plan_unrecognised"));
        assert!(card.windows.is_empty());
    }
}
