//! Official quota consumption from observed windows and optional usage attribution.

use std::collections::{BTreeMap, BTreeSet};

use chrono::DateTime;
use dm_core::Tool;
use serde::{Deserialize, Serialize};

use crate::quota::index::{ResolvedSampleIndex, SampleBucket};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaSample {
    pub provider: String,
    pub window: String,
    pub sampled_at: String,
    pub used_percent: f64,
    #[serde(default)]
    pub resets_at: Option<String>,
    #[serde(default = "default_account_key")]
    pub account_key: String,
    #[serde(default = "default_sample_source")]
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capture_source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub identity_kind: Option<String>,
}

fn default_account_key() -> String {
    "default".to_owned()
}

fn default_sample_source() -> String {
    "auto".to_owned()
}

#[derive(Debug, Clone)]
pub struct UsageEntry {
    pub device: Option<String>,
    pub time: i64,
    pub tool: Tool,
    pub tool_key: String,
    pub model_provider: Option<String>,
    pub model_resolved: String,
    pub input_other: f64,
    pub input_cache_read: f64,
    pub input_cache_creation: f64,
    pub output: f64,
    pub cost_cny: f64,
}

impl UsageEntry {
    #[must_use]
    pub fn total_tokens(&self) -> f64 {
        self.input_other + self.input_cache_read + self.input_cache_creation + self.output
    }
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ToolUsageShare {
    pub tool: String,
    pub label: String,
    pub tokens: i64,
    pub cost_cny: f64,
    pub share: f64,
}

#[derive(Debug, Clone)]
pub struct QuotaConsumptionQuery<'a> {
    pub provider: &'a str,
    pub tool: &'a str,
    pub label: &'a str,
    pub account_key: &'a str,
    pub bucket: &'a SampleBucket,
    pub window: &'a str,
    pub from_ms: i64,
    pub to_ms: i64,
    pub attribution_supported: bool,
    pub share_attribution_supported: bool,
    pub selected_tools: Option<&'a BTreeSet<String>>,
    pub tool_labels: Option<&'a BTreeMap<String, String>>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaConsumptionItem {
    pub provider: String,
    pub tool: String,
    pub label: String,
    pub account_key: String,
    pub window: String,
    pub status: &'static str,
    pub attribution_status: &'static str,
    pub delta_percent: Option<f64>,
    pub start_used_percent: Option<f64>,
    pub end_used_percent: Option<f64>,
    pub observed_start: Option<String>,
    pub observed_end: Option<String>,
    pub reset_count: u32,
    pub crossed_reset: bool,
    pub sample_count: usize,
    pub in_range_sample_count: usize,
    pub has_offline_gap: bool,
    pub sample_coverage: &'static str,
    pub usage_tokens: Option<i64>,
    pub usage_cost_cny: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selected_usage_tokens: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selected_usage_cost_cny: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selected_usage_share: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_usage_tokens: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_usage_cost_cny: Option<f64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub contributing_tools: Vec<ToolUsageShare>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub devices: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan_type: Option<String>,
}

fn collect_window_observations<'a>(
    query: &QuotaConsumptionQuery<'_>,
    samples: &'a ResolvedSampleIndex,
) -> Vec<(i64, &'a QuotaSample)> {
    const LEADING: i64 = 6 * 3_600_000;
    const TRAILING: i64 = 30 * 60_000;
    let mut observations: Vec<(i64, &'a QuotaSample)> = Vec::new();
    let mut before = None;
    for entry in samples.samples_for(
        query.bucket,
        query.from_ms.saturating_sub(LEADING),
        i64::MAX,
    ) {
        let t = entry.sampled_at_ms;
        let sample = &entry.sample;
        if t <= 0
            || sample.window != query.window
            || !sample.used_percent.is_finite()
            || sample.used_percent < 0.0
        {
            continue;
        }
        if t < query.from_ms {
            before = Some((t, sample));
            continue;
        }
        if t > query.to_ms {
            if !observations.is_empty()
                && t.saturating_sub(query.to_ms) <= TRAILING
                && observations.last().is_some_and(|(time, prev)| {
                    *time < query.to_ms && same_reset_chain(prev, sample)
                })
            {
                observations.push((t, sample));
            }
            break;
        }
        if let Some(prev) = before.take()
            && t > query.from_ms
            && same_reset_chain(prev.1, sample)
        {
            observations.push(prev);
        }
        observations.push((t, sample));
    }
    observations
}

struct ComputedAttribution {
    usage_tokens: Option<i64>,
    usage_cost_cny: Option<f64>,
    attribution_status: &'static str,
    selected_usage_tokens: Option<i64>,
    selected_usage_cost_cny: Option<f64>,
    selected_usage_share: Option<f64>,
    total_usage_tokens: Option<i64>,
    total_usage_cost_cny: Option<f64>,
    contributing_tools: Vec<ToolUsageShare>,
}

fn empty_consumption_item(
    query: &QuotaConsumptionQuery<'_>,
    status: &'static str,
    sample_coverage: &'static str,
    only: Option<&QuotaSample>,
    usage: ComputedAttribution,
) -> QuotaConsumptionItem {
    QuotaConsumptionItem {
        provider: query.provider.to_owned(),
        tool: query.tool.to_owned(),
        label: query.label.to_owned(),
        account_key: query.account_key.to_owned(),
        window: query.window.to_owned(),
        status,
        attribution_status: usage.attribution_status,
        delta_percent: None,
        start_used_percent: only.map(|s| s.used_percent),
        end_used_percent: only.map(|s| s.used_percent),
        observed_start: only.map(|s| s.sampled_at.clone()),
        observed_end: only.map(|s| s.sampled_at.clone()),
        reset_count: 0,
        crossed_reset: false,
        sample_count: usize::from(only.is_some()),
        in_range_sample_count: usize::from(
            only.is_some_and(|s| {
                (query.from_ms..=query.to_ms).contains(&parse_iso_ms(&s.sampled_at))
            }),
        ),
        has_offline_gap: false,
        sample_coverage,
        usage_tokens: usage.usage_tokens,
        usage_cost_cny: usage.usage_cost_cny,
        selected_usage_tokens: usage.selected_usage_tokens,
        selected_usage_cost_cny: usage.selected_usage_cost_cny,
        selected_usage_share: usage.selected_usage_share,
        total_usage_tokens: usage.total_usage_tokens,
        total_usage_cost_cny: usage.total_usage_cost_cny,
        contributing_tools: usage.contributing_tools,
        devices: Vec::new(),
        plan_type: None,
    }
}

#[expect(
    clippy::cast_possible_truncation,
    clippy::too_many_lines,
    reason = "Aggregates window usage totals and per-tool share breakdown in a single pass"
)]
fn compute_attribution<'a>(
    query: &QuotaConsumptionQuery<'_>,
    records: impl IntoIterator<Item = &'a UsageEntry>,
) -> ComputedAttribution {
    if !query.attribution_supported && !query.share_attribution_supported {
        return ComputedAttribution {
            usage_tokens: None,
            usage_cost_cny: None,
            attribution_status: "no_attribution",
            selected_usage_tokens: None,
            selected_usage_cost_cny: None,
            selected_usage_share: None,
            total_usage_tokens: None,
            total_usage_cost_cny: None,
            contributing_tools: Vec::new(),
        };
    }

    let mut tok = 0.0_f64;
    let mut cost = 0.0_f64;
    let mut per_tool: BTreeMap<String, (f64, f64)> = BTreeMap::new();
    for entry in records {
        if entry.time >= query.from_ms
            && entry.time <= query.to_ms
            && belongs_to_provider(entry, query.provider, query.window)
        {
            let entry_tok = entry.total_tokens();
            tok += entry_tok;
            cost += entry.cost_cny;
            let tool_key = if entry.tool_key.is_empty() {
                entry.tool.id().to_owned()
            } else {
                entry.tool_key.clone()
            };
            let agg = per_tool.entry(tool_key).or_insert((0.0, 0.0));
            agg.0 += entry_tok;
            agg.1 += entry.cost_cny;
        }
    }

    let round4 = |v: f64| (v * 10_000.0).round() / 10_000.0;
    let (usage_tokens, usage_cost_cny, attribution_status) = if query.attribution_supported {
        (Some(tok.round() as i64), Some(round4(cost)), "attributed")
    } else {
        (None, None, "no_attribution")
    };

    if !query.share_attribution_supported || tok <= 0.0 {
        return ComputedAttribution {
            usage_tokens,
            usage_cost_cny,
            attribution_status,
            selected_usage_tokens: None,
            selected_usage_cost_cny: None,
            selected_usage_share: None,
            total_usage_tokens: None,
            total_usage_cost_cny: None,
            contributing_tools: Vec::new(),
        };
    }

    let empty_labels = BTreeMap::new();
    let labels = query.tool_labels.unwrap_or(&empty_labels);
    let share_of = |t: f64, c: f64| -> f64 {
        let raw = if cost > 1e-9 {
            c / cost
        } else if tok > 0.0 {
            t / tok
        } else {
            0.0
        };
        round4(raw.clamp(0.0, 1.0))
    };

    let mut contributing_tools: Vec<ToolUsageShare> = per_tool
        .iter()
        .filter(|(_, (t, _))| *t > 0.0)
        .map(|(tool_key, (t, c))| ToolUsageShare {
            tool: tool_key.clone(),
            label: crate::usage_paths::display_tool_label(tool_key, labels),
            tokens: t.round() as i64,
            cost_cny: round4(*c),
            share: share_of(*t, *c),
        })
        .collect();
    contributing_tools.sort_by(|a, b| {
        b.share
            .total_cmp(&a.share)
            .then_with(|| b.tokens.cmp(&a.tokens))
            .then_with(|| a.tool.cmp(&b.tool))
    });

    let (selected_usage_tokens, selected_usage_cost_cny, selected_usage_share) =
        if let Some(selected) = query.selected_tools.filter(|s| !s.is_empty()) {
            let mut sel_tok = 0.0_f64;
            let mut sel_cost = 0.0_f64;
            for (tool_key, (t, c)) in &per_tool {
                if selected.contains(tool_key) {
                    sel_tok += *t;
                    sel_cost += *c;
                }
            }
            (
                Some(sel_tok.round() as i64),
                Some(round4(sel_cost)),
                Some(share_of(sel_tok, sel_cost)),
            )
        } else {
            (None, None, None)
        };

    ComputedAttribution {
        usage_tokens,
        usage_cost_cny,
        attribution_status,
        selected_usage_tokens,
        selected_usage_cost_cny,
        selected_usage_share,
        total_usage_tokens: Some(tok.round() as i64),
        total_usage_cost_cny: Some(round4(cost)),
        contributing_tools,
    }
}

#[must_use]
#[allow(clippy::cast_possible_truncation)]
pub fn compute_quota_consumption<'a>(
    query: &QuotaConsumptionQuery<'_>,
    samples: &ResolvedSampleIndex,
    records: impl IntoIterator<Item = &'a UsageEntry>,
) -> QuotaConsumptionItem {
    let usage = compute_attribution(query, records);

    let obs = collect_window_observations(query, samples);
    if obs.is_empty() {
        return empty_consumption_item(query, "no_samples", "none", None, usage);
    }
    if obs.len() == 1 {
        return empty_consumption_item(query, "insufficient", "partial", Some(obs[0].1), usage);
    }

    let mut delta = 0.0_f64;
    let mut reset_count = 0_u32;
    let mut max_gap_ms = 0_i64;
    let cycle_ms = window_cycle_ms(query.window);
    let mut seg_start_used = obs[0].1.used_percent;
    let mut seg_end_used = seg_start_used;
    let mut confirmed_used = seg_start_used;
    let mut seg_peak = seg_start_used;
    for pair in obs.windows(2) {
        let (t0, prev) = pair[0];
        let (t1, curr) = pair[1];
        let gap = t1.saturating_sub(t0);
        max_gap_ms = max_gap_ms.max(gap);
        let exceeded_cycle = prev.used_percent > 0.05
            && (prev.resets_at.is_none() || curr.resets_at.is_none())
            && cycle_ms.is_some_and(|c| gap >= c);
        // Check out-of-band resets against the running segment peak too so multi-step
        // drops (e.g. 30 -> 20 -> 10 -> 0) still break the cycle.
        let cliff_reset = prev.used_percent > 0.05
            && (is_out_of_band_reset(seg_peak, curr.used_percent)
                || (prev.resets_at.is_none()
                    && curr.resets_at.is_none()
                    && seg_peak - curr.used_percent >= 20.0
                    && curr.used_percent <= 10.0));
        if !exceeded_cycle && !cliff_reset && same_reset_chain(prev, curr) {
            // Net out small reservation jitter. A larger correction must not
            // erase usage already observed or count its recovery twice.
            if prev.used_percent - curr.used_percent > 1.0 {
                confirmed_used = confirmed_used.max(prev.used_percent);
            }
            seg_peak = seg_peak.max(curr.used_percent);
            seg_end_used = confirmed_used.max(curr.used_percent);
        } else {
            delta += (seg_end_used - seg_start_used).max(0.0);
            reset_count += 1;
            seg_start_used = 0.0;
            confirmed_used = 0.0;
            seg_peak = curr.used_percent;
            seg_end_used = curr.used_percent;
        }
    }
    delta += (seg_end_used - seg_start_used).max(0.0);

    let crossed_reset = reset_count > 0;
    let has_offline_gap = detect_offline_gap(query, &obs, max_gap_ms);
    let partial = crossed_reset || has_offline_gap;

    QuotaConsumptionItem {
        provider: query.provider.to_owned(),
        tool: query.tool.to_owned(),
        label: query.label.to_owned(),
        account_key: query.account_key.to_owned(),
        window: query.window.to_owned(),
        status: if crossed_reset { "reset" } else { "available" },
        attribution_status: usage.attribution_status,
        delta_percent: Some((delta * 100.0).round() / 100.0),
        start_used_percent: obs.first().map(|(_, s)| s.used_percent),
        end_used_percent: obs.last().map(|(_, s)| s.used_percent),
        observed_start: obs.first().map(|(_, s)| s.sampled_at.clone()),
        observed_end: obs.last().map(|(_, s)| s.sampled_at.clone()),
        reset_count,
        crossed_reset,
        sample_count: obs.len(),
        in_range_sample_count: obs
            .iter()
            .filter(|(t, _)| (query.from_ms..=query.to_ms).contains(t))
            .count(),
        has_offline_gap,
        sample_coverage: if partial { "partial" } else { "full" },
        usage_tokens: usage.usage_tokens,
        usage_cost_cny: usage.usage_cost_cny,
        selected_usage_tokens: usage.selected_usage_tokens,
        selected_usage_cost_cny: usage.selected_usage_cost_cny,
        selected_usage_share: usage.selected_usage_share,
        total_usage_tokens: usage.total_usage_tokens,
        total_usage_cost_cny: usage.total_usage_cost_cny,
        contributing_tools: usage.contributing_tools,
        devices: Vec::new(),
        plan_type: None,
    }
}

fn detect_offline_gap(
    query: &QuotaConsumptionQuery<'_>,
    obs: &[(i64, &QuotaSample)],
    max_gap_ms: i64,
) -> bool {
    let now_ms = chrono::Utc::now().timestamp_millis();
    // Clamp upper bound to `now` when the selected range extends into the future (e.g. "today" ending at 24:00),
    // while preserving historical ranges whose `to_ms` is already in the past.
    let effective_to = if query.from_ms <= now_ms && query.to_ms > now_ms {
        now_ms
    } else {
        query.to_ms
    };
    let span_ms = effective_to.saturating_sub(query.from_ms).max(1);
    let covered_start = obs
        .first()
        .map_or(effective_to, |(t, _)| (*t).max(query.from_ms));
    let covered_end = obs
        .last()
        .map_or(query.from_ms, |(t, _)| (*t).min(effective_to));
    let covered_ms = covered_end.saturating_sub(covered_start);
    let leading_gap_ms = covered_start.saturating_sub(query.from_ms);
    let trailing_gap_ms = effective_to.saturating_sub(covered_end);
    let gap_threshold_ms = if is_weekly_window(query.window) || is_monthly_window(query.window) {
        6 * 3_600_000
    } else {
        2 * 3_600_000
    };
    max_gap_ms > gap_threshold_ms
        || leading_gap_ms > gap_threshold_ms
        || trailing_gap_ms > gap_threshold_ms
        || (span_ms > 3_600_000 && covered_ms.saturating_mul(2) < span_ms)
}

fn is_weekly_window(window: &str) -> bool {
    let lower = window.to_ascii_lowercase();
    lower.contains("week") || lower.contains("7d")
}

fn is_monthly_window(window: &str) -> bool {
    let lower = window.to_ascii_lowercase();
    lower.contains("month") || lower.contains("30d")
}

fn window_cycle_ms(window: &str) -> Option<i64> {
    let lower = window.to_ascii_lowercase();
    if is_weekly_window(&lower) {
        Some(7 * 24 * 3_600_000)
    } else if is_monthly_window(&lower) {
        // Use 31 days when `resets_at` is absent so 31-day calendar months never trigger a false reset.
        Some(31 * 24 * 3_600_000)
    } else if lower == "session" || lower.contains("5h") {
        Some(5 * 3_600_000)
    } else {
        None
    }
}

fn resets_differ(prev: Option<&str>, curr: Option<&str>) -> bool {
    let (Some(a), Some(b)) = (prev, curr) else {
        return false;
    };
    if a == b {
        return false;
    }
    let ta = parse_iso_ms(a);
    let tb = parse_iso_ms(b);
    if ta > 0 && tb > 0 {
        // Ignore <= 2 min server clock / rounding drift, and do not treat an earlier
        // deadline shift (e.g. upstream billing-anchor correction) as a new cycle;
        // genuine resets back near 0% are already caught by `is_out_of_band_reset`.
        tb.saturating_sub(ta) > 120_000
    } else {
        true
    }
}

fn is_out_of_band_reset(prev_used: f64, curr_used: f64) -> bool {
    let drop = prev_used - curr_used;
    // Detect holiday/event quota resets back to ~100% remaining even when upstream
    // preserves `resets_at` (including silent drops from light usage back near 0%,
    // while staying well above ~1% reservation jitter).
    (drop >= 5.0 && curr_used <= 0.5)
        || (drop >= 15.0 && curr_used <= 1.0)
        || (drop >= 30.0 && curr_used <= 10.0)
        || (drop >= 50.0 && curr_used <= 20.0)
}

fn same_reset_chain(prev: &QuotaSample, curr: &QuotaSample) -> bool {
    // When the previous sample had effectively zero usage (idle sliding window, e.g. Antigravity
    // rolling `resetsAt = now + 5h` while at 0%), advancing `resetsAt` is NOT a quota reset.
    if prev.used_percent <= 0.05 {
        return true;
    }
    if is_out_of_band_reset(prev.used_percent, curr.used_percent) {
        return false;
    }
    if prev.resets_at.is_none() && curr.resets_at.is_none() {
        return !(prev.used_percent - curr.used_percent >= 20.0 && curr.used_percent <= 10.0);
    }
    !resets_differ(prev.resets_at.as_deref(), curr.resets_at.as_deref())
}

fn parse_iso_ms(raw: &str) -> i64 {
    DateTime::parse_from_rfc3339(raw).map_or(0, |dt| dt.timestamp_millis())
}

fn is_third_party_window(window: &str) -> bool {
    let lower = window.to_ascii_lowercase();
    lower.starts_with("bucket:3p-") || lower.starts_with("bucket:3p_")
}

pub(super) fn belongs_to_provider(entry: &UsageEntry, provider: &str, window: &str) -> bool {
    let inferred = crate::quota::registry::infer_usage_provider(
        entry.tool,
        entry.model_provider.as_deref(),
        &entry.model_resolved,
    );
    if inferred != Some(provider) {
        return false;
    }
    if provider == "antigravity" {
        return entry.model_resolved.to_ascii_lowercase().contains("gemini")
            != is_third_party_window(window);
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_sample(ts: &str, pct: f64, reset: &str) -> QuotaSample {
        QuotaSample {
            provider: "openai".into(),
            window: "session".into(),
            sampled_at: ts.into(),
            used_percent: pct,
            resets_at: Some(reset.into()),
            account_key: "openai:default".into(),
            source: "auto".into(),
            device: None,
            capture_source: None,
            identity_kind: None,
        }
    }

    fn mk_usage(ts: &str, input: f64, cache_read: f64, output: f64, cost: f64) -> UsageEntry {
        UsageEntry {
            device: None,
            time: parse_iso_ms(ts),
            tool: Tool::Codex,
            tool_key: Tool::Codex.id().to_owned(),
            model_provider: None,
            model_resolved: "gpt-5".into(),
            input_other: input,
            input_cache_read: cache_read,
            input_cache_creation: 0.0,
            output,
            cost_cny: cost,
        }
    }

    #[test]
    #[expect(
        clippy::too_many_lines,
        reason = "Covers stable, zero, reset, insufficient, and no-attribution scenarios together"
    )]
    fn quota_consumption_handles_stable_zero_reset_insufficient_and_no_attribution() {
        let samples = vec![
            mk_sample("2026-06-01T09:50:00Z", 10.0, "2026-06-01T15:00:00Z"),
            mk_sample("2026-06-01T10:30:00Z", 22.5, "2026-06-01T15:00:00Z"),
            mk_sample("2026-06-01T11:30:00Z", 22.5, "2026-06-01T15:00:00Z"),
            // Reset occurs before 15:30:
            mk_sample("2026-06-01T15:30:00Z", 8.0, "2026-06-01T20:00:00Z"),
            mk_sample("2026-06-01T16:30:00Z", 15.0, "2026-06-01T20:00:00Z"),
        ];
        let records = vec![
            mk_usage("2026-06-01T10:15:00Z", 5_000.0, 20_000.0, 1_000.0, 0.5),
            mk_usage("2026-06-01T16:00:00Z", 4_000.0, 10_000.0, 500.0, 0.3),
        ];
        let index = ResolvedSampleIndex::new(samples.clone());
        let bucket = index
            .bucket_for_key("openai", "openai:default")
            .expect("default bucket");

        // 1. Stable window using pre-range anchor (10% -> 22.5% = +12.5%)
        let stable = compute_quota_consumption(
            &QuotaConsumptionQuery {
                provider: "openai",
                tool: "codex",
                label: "Codex",
                account_key: "openai:default",
                bucket: &bucket,
                window: "session",
                from_ms: parse_iso_ms("2026-06-01T10:00:00Z"),
                to_ms: parse_iso_ms("2026-06-01T11:00:00Z"),
                attribution_supported: true,
                share_attribution_supported: true,
                selected_tools: None,
                tool_labels: None,
            },
            &index,
            &records,
        );
        assert_eq!(stable.status, "available");
        assert_eq!(stable.delta_percent, Some(12.5));
        assert!(!stable.crossed_reset);
        assert_eq!(stable.attribution_status, "attributed");
        assert_eq!(stable.usage_tokens, Some(26_000));

        // 2. Zero consumption between 10:30 and 11:30
        let zero = compute_quota_consumption(
            &QuotaConsumptionQuery {
                provider: "openai",
                tool: "codex",
                label: "Codex",
                account_key: "openai:default",
                bucket: &bucket,
                window: "session",
                from_ms: parse_iso_ms("2026-06-01T10:30:00Z"),
                to_ms: parse_iso_ms("2026-06-01T12:00:00Z"),
                attribution_supported: true,
                share_attribution_supported: true,
                selected_tools: None,
                tool_labels: None,
            },
            &index,
            &records,
        );
        assert_eq!(zero.status, "available");
        assert_eq!(zero.delta_percent, Some(0.0));

        // 3. Cross-reset window (10%->22.5% = 12.5%, reset -> 8% -> 15% = +15% => 27.5%)
        let crossed = compute_quota_consumption(
            &QuotaConsumptionQuery {
                provider: "openai",
                tool: "codex",
                label: "Codex",
                account_key: "openai:default",
                bucket: &bucket,
                window: "session",
                from_ms: parse_iso_ms("2026-06-01T10:00:00Z"),
                to_ms: parse_iso_ms("2026-06-01T17:00:00Z"),
                attribution_supported: false,
                share_attribution_supported: false,
                selected_tools: None,
                tool_labels: None,
            },
            &index,
            &records,
        );
        assert_eq!(crossed.status, "reset");
        assert!(crossed.crossed_reset);
        assert_eq!(crossed.reset_count, 1);
        assert_eq!(crossed.delta_percent, Some(27.5));
        assert_eq!(crossed.sample_coverage, "partial");
        assert_eq!(crossed.attribution_status, "no_attribution");
        assert_eq!(crossed.usage_tokens, None);
        assert_eq!(crossed.usage_cost_cny, None);

        // 4. Empty range -> no_samples
        let empty = compute_quota_consumption(
            &QuotaConsumptionQuery {
                provider: "openai",
                tool: "codex",
                label: "Codex",
                account_key: "openai:default",
                bucket: &bucket,
                window: "session",
                from_ms: parse_iso_ms("2026-05-01T00:00:00Z"),
                to_ms: parse_iso_ms("2026-05-02T00:00:00Z"),
                attribution_supported: true,
                share_attribution_supported: true,
                selected_tools: None,
                tool_labels: None,
            },
            &index,
            &records,
        );
        assert_eq!(empty.status, "no_samples");
        assert_eq!(empty.delta_percent, None);
    }

    #[test]
    #[allow(clippy::too_many_lines)]
    fn idle_rolling_resets_at_drift_does_not_inflate_reset_count() {
        let samples = vec![
            QuotaSample {
                provider: "antigravity".into(),
                window: "session".into(),
                sampled_at: "2026-12-13T03:36:47Z".into(),
                used_percent: 0.0,
                resets_at: Some("2026-12-13T08:36:14Z".into()),
                account_key: "antigravity:default".into(),
                source: "auto".into(),
                device: Some("local".into()),
                capture_source: None,
                identity_kind: None,
            },
            QuotaSample {
                provider: "antigravity".into(),
                window: "session".into(),
                sampled_at: "2026-12-13T03:42:47Z".into(),
                used_percent: 0.0,
                resets_at: Some("2026-12-13T08:41:16Z".into()),
                account_key: "antigravity:default".into(),
                source: "auto".into(),
                device: Some("local".into()),
                capture_source: None,
                identity_kind: None,
            },
            QuotaSample {
                provider: "antigravity".into(),
                window: "session".into(),
                sampled_at: "2026-12-13T05:32:47Z".into(),
                used_percent: 0.0,
                resets_at: Some("2026-12-13T10:32:32Z".into()),
                account_key: "antigravity:default".into(),
                source: "auto".into(),
                device: Some("local".into()),
                capture_source: None,
                identity_kind: None,
            },
            QuotaSample {
                provider: "antigravity".into(),
                window: "session".into(),
                sampled_at: "2026-12-13T05:38:47Z".into(),
                used_percent: 1.2,
                resets_at: Some("2026-12-13T10:33:16Z".into()),
                account_key: "antigravity:default".into(),
                source: "auto".into(),
                device: Some("local".into()),
                capture_source: None,
                identity_kind: None,
            },
            QuotaSample {
                provider: "antigravity".into(),
                window: "session".into(),
                sampled_at: "2026-12-13T10:34:47Z".into(),
                used_percent: 5.7,
                resets_at: Some("2026-12-13T10:33:16Z".into()),
                account_key: "antigravity:default".into(),
                source: "auto".into(),
                device: Some("local".into()),
                capture_source: None,
                identity_kind: None,
            },
            QuotaSample {
                provider: "antigravity".into(),
                window: "session".into(),
                sampled_at: "2026-12-13T10:36:47Z".into(),
                used_percent: 0.0,
                resets_at: Some("2026-12-13T15:33:16Z".into()),
                account_key: "antigravity:default".into(),
                source: "auto".into(),
                device: Some("local".into()),
                capture_source: None,
                identity_kind: None,
            },
            QuotaSample {
                provider: "antigravity".into(),
                window: "session".into(),
                sampled_at: "2026-12-13T14:29:44Z".into(),
                used_percent: 16.0,
                resets_at: Some("2026-12-13T15:33:16Z".into()),
                account_key: "antigravity:default".into(),
                source: "auto".into(),
                device: Some("local".into()),
                capture_source: None,
                identity_kind: None,
            },
        ];
        let index = ResolvedSampleIndex::new(samples);
        let bucket = index
            .bucket_for_key("antigravity", "antigravity:default")
            .expect("device-local bucket");
        let res = compute_quota_consumption(
            &QuotaConsumptionQuery {
                provider: "antigravity",
                tool: "antigravity",
                label: "Antigravity",
                account_key: "antigravity:default",
                bucket: &bucket,
                window: "session",
                from_ms: parse_iso_ms("2026-12-13T00:00:00Z"),
                to_ms: parse_iso_ms("2026-12-13T15:00:00Z"),
                attribution_supported: false,
                share_attribution_supported: false,
                selected_tools: None,
                tool_labels: None,
            },
            &index,
            &[],
        );
        assert_eq!(res.reset_count, 1);
        assert!(res.crossed_reset);
        assert_eq!(res.delta_percent, Some(21.7));

        // Offline gap: app stopped for 8h (>5h session cycle) with resets_at=None while active
        let offline_samples = vec![
            QuotaSample {
                provider: "kimi".into(),
                window: "session".into(),
                sampled_at: "2026-12-13T02:00:00Z".into(),
                used_percent: 12.0,
                resets_at: None,
                account_key: "kimi:default".into(),
                source: "auto".into(),
                device: Some("local".into()),
                capture_source: None,
                identity_kind: None,
            },
            QuotaSample {
                provider: "kimi".into(),
                window: "session".into(),
                sampled_at: "2026-12-13T10:00:00Z".into(),
                used_percent: 18.0,
                resets_at: None,
                account_key: "kimi:default".into(),
                source: "auto".into(),
                device: Some("local".into()),
                capture_source: None,
                identity_kind: None,
            },
        ];
        let offline_index = ResolvedSampleIndex::new(offline_samples);
        let offline_bucket = offline_index
            .bucket_for_key("kimi", "kimi:default")
            .expect("device-local bucket");
        let offline = compute_quota_consumption(
            &QuotaConsumptionQuery {
                provider: "kimi",
                tool: "kimi-code",
                label: "Kimi",
                account_key: "kimi:default",
                bucket: &offline_bucket,
                window: "session",
                from_ms: parse_iso_ms("2026-12-13T00:00:00Z"),
                to_ms: parse_iso_ms("2026-12-13T12:00:00Z"),
                attribution_supported: false,
                share_attribution_supported: false,
                selected_tools: None,
                tool_labels: None,
            },
            &offline_index,
            &[],
        );
        assert_eq!(offline.sample_coverage, "partial");
        assert_eq!(offline.reset_count, 1);
        assert_eq!(offline.delta_percent, Some(18.0));
    }

    #[test]
    fn quota_ultra_weekly_reconciliation_preserves_observed_usage() {
        let reset = "2026-12-18T12:19:26Z";
        let samples = [54.969, 62.755, 60.755, 60.755]
            .into_iter()
            .enumerate()
            .map(|(hour, used)| QuotaSample {
                provider: "antigravity".into(),
                account_key: "antigravity:aaaa1111aaaa1111".into(),
                window: "weekly".into(),
                ..mk_sample(&format!("2026-12-14T0{hour}:00:00Z"), used, reset)
            })
            .collect::<Vec<_>>();
        let index = ResolvedSampleIndex::new(samples.clone());
        let bucket = index
            .bucket_for_key("antigravity", "antigravity:aaaa1111aaaa1111")
            .expect("device-local bucket");
        let query = QuotaConsumptionQuery {
            provider: "antigravity",
            tool: "antigravity",
            label: "Ultra",
            account_key: "antigravity:aaaa1111aaaa1111",
            bucket: &bucket,
            window: "weekly",
            from_ms: parse_iso_ms(&samples[0].sampled_at),
            to_ms: parse_iso_ms(&samples[3].sampled_at),
            attribution_supported: true,
            share_attribution_supported: true,
            selected_tools: None,
            tool_labels: None,
        };
        let item = compute_quota_consumption(&query, &index, &[]);
        assert_eq!(item.reset_count, 0);
        assert_eq!(item.delta_percent, Some(7.79));
        assert_eq!(item.end_used_percent, Some(60.755));
        assert_eq!(item.status, "available");
        assert!(!item.crossed_reset && !item.has_offline_gap);
        assert_eq!(item.sample_coverage, "full");
        let drop_index = ResolvedSampleIndex::new(samples[1..].to_vec());
        let drop_bucket = drop_index
            .bucket_for_key("antigravity", "antigravity:aaaa1111aaaa1111")
            .expect("device-local bucket");
        let drop_only = compute_quota_consumption(
            &QuotaConsumptionQuery {
                bucket: &drop_bucket,
                ..query
            },
            &drop_index,
            &[],
        );
        assert_eq!(drop_only.delta_percent, Some(0.0));
    }

    #[test]
    fn quota_reset_requires_a_new_cycle_or_a_large_drop_without_timestamps() {
        let mut prev = mk_sample("2026-12-14T00:00:00Z", 30.0, "2026-12-14T05:00:00Z");
        let mut curr = mk_sample("2026-12-14T00:10:00Z", 10.0, "2026-12-14T05:02:00Z");
        assert!(same_reset_chain(&prev, &curr));
        curr.resets_at = Some("2026-12-14T10:00:00Z".into());
        assert!(!same_reset_chain(&prev, &curr));
        curr.resets_at = None;
        assert!(same_reset_chain(&prev, &curr));
        prev.resets_at = None;
        assert!(!same_reset_chain(&prev, &curr));
        curr.used_percent = 28.0;
        assert!(same_reset_chain(&prev, &curr));
        prev.used_percent = 60.0;
        assert!(same_reset_chain(&prev, &curr));
    }

    #[test]
    fn holiday_reset_to_zero_with_unchanged_resets_at_starts_new_cycle() {
        let reset = "2026-12-25T12:19:26Z";
        let samples = vec![
            QuotaSample {
                provider: "antigravity".into(),
                account_key: "antigravity:2b4f891111222233".into(),
                window: "weekly".into(),
                ..mk_sample("2026-12-24T22:00:00Z", 85.0, reset)
            },
            QuotaSample {
                provider: "antigravity".into(),
                account_key: "antigravity:2b4f891111222233".into(),
                window: "weekly".into(),
                ..mk_sample("2026-12-24T23:31:00Z", 87.26, reset)
            },
            // Out-of-band provider reset drops straight to 0% without changing `resets_at`.
            QuotaSample {
                provider: "antigravity".into(),
                account_key: "antigravity:2b4f891111222233".into(),
                window: "weekly".into(),
                ..mk_sample("2026-12-24T23:37:00Z", 0.0, reset)
            },
            QuotaSample {
                provider: "antigravity".into(),
                account_key: "antigravity:2b4f891111222233".into(),
                window: "weekly".into(),
                ..mk_sample("2026-12-25T03:00:00Z", 22.04, reset)
            },
        ];
        let index = ResolvedSampleIndex::new(samples);
        let bucket = index
            .bucket_for_key("antigravity", "antigravity:2b4f891111222233")
            .expect("device-local bucket");
        let item = compute_quota_consumption(
            &QuotaConsumptionQuery {
                provider: "antigravity",
                tool: "antigravity",
                label: "Antigravity",
                account_key: "antigravity:2b4f891111222233",
                bucket: &bucket,
                window: "weekly",
                from_ms: parse_iso_ms("2026-12-24T16:00:00Z"),
                to_ms: parse_iso_ms("2026-12-25T04:00:00Z"),
                attribution_supported: true,
                share_attribution_supported: true,
                selected_tools: None,
                tool_labels: None,
            },
            &index,
            &[],
        );
        assert_eq!(item.status, "reset");
        assert!(item.crossed_reset);
        assert_eq!(item.reset_count, 1);
        // Pre-reset (87.26 - 85.0 = 2.26) + post-reset (22.04) = 24.30%
        assert_eq!(item.delta_percent, Some(24.3));

        // Reset caught after modest usage still breaks the chain; partial 25% refund does not.
        let prev_exhausted = mk_sample("2026-12-25T00:00:00Z", 100.0, reset);
        let after_burst = mk_sample("2026-12-25T00:06:00Z", 15.0, reset);
        assert!(!same_reset_chain(&prev_exhausted, &after_burst));

        let prev_mid = mk_sample("2026-12-25T00:00:00Z", 70.98, reset);
        let partial_refund = mk_sample("2026-12-25T00:06:00Z", 46.0, reset);
        assert!(same_reset_chain(&prev_mid, &partial_refund));

        // Light usage reset straight to 0% is also detected.
        let prev_light = mk_sample("2026-12-25T00:00:00Z", 20.0, reset);
        let reset_zero = mk_sample("2026-12-25T00:06:00Z", 0.0, reset);
        assert!(!same_reset_chain(&prev_light, &reset_zero));
    }

    #[test]
    fn silent_reset_to_zero_from_light_usage_starts_new_cycle() {
        let reset = "2027-01-01T12:19:26Z";
        let mk = |at: &str, used: f64| QuotaSample {
            provider: "antigravity".into(),
            account_key: "antigravity:2b4f891111222233".into(),
            window: "weekly".into(),
            ..mk_sample(at, used, reset)
        };
        let samples = vec![
            mk("2026-12-28T15:57:39Z", 9.49),
            mk("2026-12-28T16:09:39Z", 9.44),
            mk("2026-12-28T21:27:39Z", 8.56),
            mk("2026-12-28T21:35:39Z", 0.0),
            mk("2026-12-29T08:54:46Z", 32.30),
        ];
        let index = ResolvedSampleIndex::new(samples);
        let bucket = index
            .bucket_for_key("antigravity", "antigravity:2b4f891111222233")
            .expect("device-local bucket");
        let item = compute_quota_consumption(
            &QuotaConsumptionQuery {
                provider: "antigravity",
                tool: "antigravity",
                label: "Antigravity",
                account_key: "antigravity:2b4f891111222233",
                bucket: &bucket,
                window: "weekly",
                from_ms: parse_iso_ms("2026-12-28T16:00:00Z"),
                to_ms: parse_iso_ms("2026-12-29T09:00:00Z"),
                attribution_supported: false,
                share_attribution_supported: false,
                selected_tools: None,
                tool_labels: None,
            },
            &index,
            &[],
        );
        assert_eq!(item.status, "reset");
        assert!(item.crossed_reset);
        assert_eq!(item.reset_count, 1);
        assert_eq!(item.delta_percent, Some(32.3));

        // Guard against false resets on ~1% jitter and transient 2% spikes while catching
        // >= 5% drops back near 0% (including tiny post-reset activity above 0.05%).
        let pair = |a, b| {
            same_reset_chain(
                &mk("2026-12-28T20:00:00Z", a),
                &mk("2026-12-28T20:06:00Z", b),
            )
        };
        assert!(pair(1.0, 0.01));
        assert!(pair(2.0, 0.0));
        assert!(pair(8.0, 2.0));
        assert!(!pair(5.5, 0.5));
        assert!(!pair(8.56, 0.0));
        assert!(!pair(8.56, 0.3));
        assert!(!pair(14.99, 0.06));
    }

    #[test]
    fn silent_reset_to_zero_handles_multi_step_and_range_boundary() {
        let reset = "2027-01-01T12:19:26Z";
        let mk = |at: &str, used: f64| QuotaSample {
            provider: "antigravity".into(),
            account_key: "antigravity:2b4f891111222233".into(),
            window: "weekly".into(),
            ..mk_sample(at, used, reset)
        };
        let run = |samples: Vec<QuotaSample>, from: &str, to: &str| {
            let index = ResolvedSampleIndex::new(samples);
            let bucket = index
                .bucket_for_key("antigravity", "antigravity:2b4f891111222233")
                .expect("device-local bucket");
            compute_quota_consumption(
                &QuotaConsumptionQuery {
                    provider: "antigravity",
                    tool: "antigravity",
                    label: "Antigravity",
                    account_key: "antigravity:2b4f891111222233",
                    bucket: &bucket,
                    window: "weekly",
                    from_ms: parse_iso_ms(from),
                    to_ms: parse_iso_ms(to),
                    attribution_supported: false,
                    share_attribution_supported: false,
                    selected_tools: None,
                    tool_labels: None,
                },
                &index,
                &[],
            )
        };

        // Multi-step descent from light usage to 0% still splits via segment peak.
        let ms_item = run(
            vec![
                mk("2026-12-28T16:00:00Z", 9.0),
                mk("2026-12-28T17:00:00Z", 4.0),
                mk("2026-12-28T18:00:00Z", 0.0),
                mk("2026-12-28T19:00:00Z", 12.0),
            ],
            "2026-12-28T15:00:00Z",
            "2026-12-28T20:00:00Z",
        );
        assert_eq!(ms_item.status, "reset");
        assert_eq!(ms_item.reset_count, 1);
        assert_eq!(ms_item.delta_percent, Some(12.0));

        // Cumulative ~1% jitter across steps does not falsely trigger a reset.
        let jitter_item = run(
            vec![
                mk("2026-12-28T16:00:00Z", 2.1),
                mk("2026-12-28T17:00:00Z", 1.0),
                mk("2026-12-28T18:00:00Z", 0.0),
            ],
            "2026-12-28T15:00:00Z",
            "2026-12-28T19:00:00Z",
        );
        assert_eq!(jitter_item.status, "available");
        assert_eq!(jitter_item.reset_count, 0);
    }

    #[test]
    fn backward_resets_at_adjustment_stays_in_same_cycle() {
        let mk = |at: &str, used: f64, reset: &str| QuotaSample {
            provider: "kimi".into(),
            account_key: "kimi:default:419e080a99cf0338".into(),
            window: "monthly".into(),
            ..mk_sample(at, used, reset)
        };
        let index = ResolvedSampleIndex::new(vec![
            mk("2026-12-28T09:05:39Z", 67.81, "2027-01-01T00:00:00Z"),
            mk("2026-12-29T07:58:46Z", 74.35, "2027-01-01T00:00:00Z"),
            mk("2026-12-29T08:08:46Z", 74.35, "2026-12-31T03:34:42Z"),
            mk("2026-12-29T09:04:46Z", 75.32, "2026-12-31T03:34:42Z"),
        ]);
        let bucket = index
            .bucket_for_key("kimi", "kimi:default:419e080a99cf0338")
            .expect("kimi bucket");
        let item = compute_quota_consumption(
            &QuotaConsumptionQuery {
                provider: "kimi",
                tool: "kimi-code",
                label: "Kimi Code",
                account_key: "kimi:default:419e080a99cf0338",
                bucket: &bucket,
                window: "monthly",
                from_ms: parse_iso_ms("2026-12-28T09:00:00Z"),
                to_ms: parse_iso_ms("2026-12-29T09:10:00Z"),
                attribution_supported: false,
                share_attribution_supported: false,
                selected_tools: None,
                tool_labels: None,
            },
            &index,
            &[],
        );
        assert_eq!(item.status, "available");
        assert_eq!(item.reset_count, 0);
        assert_eq!(item.delta_percent, Some(7.51));
    }

    #[test]
    fn silent_reset_to_zero_drops_pre_range_anchor() {
        let reset = "2027-01-01T12:19:26Z";
        let mk = |at: &str, used: f64| QuotaSample {
            provider: "antigravity".into(),
            account_key: "antigravity:2b4f891111222233".into(),
            window: "weekly".into(),
            ..mk_sample(at, used, reset)
        };
        let index = ResolvedSampleIndex::new(vec![
            mk("2026-12-28T15:57:39Z", 9.49),
            mk("2026-12-28T16:09:39Z", 0.0),
            mk("2026-12-29T08:54:46Z", 32.30),
        ]);
        let bucket = index
            .bucket_for_key("antigravity", "antigravity:2b4f891111222233")
            .expect("device-local bucket");
        let b_item = compute_quota_consumption(
            &QuotaConsumptionQuery {
                provider: "antigravity",
                tool: "antigravity",
                label: "Antigravity",
                account_key: "antigravity:2b4f891111222233",
                bucket: &bucket,
                window: "weekly",
                from_ms: parse_iso_ms("2026-12-28T16:00:00Z"),
                to_ms: parse_iso_ms("2026-12-29T09:00:00Z"),
                attribution_supported: false,
                share_attribution_supported: false,
                selected_tools: None,
                tool_labels: None,
            },
            &index,
            &[],
        );
        assert_eq!(b_item.reset_count, 0);
        assert_eq!(b_item.delta_percent, Some(32.3));
    }

    #[test]
    fn multi_step_descent_to_zero_breaks_cycle_via_segment_peak() {
        let reset = "2026-12-25T12:19:26Z";
        // Multi-step descent to zero with unchanged `resets_at` still breaks the cycle via segment peak.
        let multi_step = vec![
            QuotaSample {
                provider: "antigravity".into(),
                account_key: "antigravity:2b4f891111222233".into(),
                window: "weekly".into(),
                ..mk_sample("2026-12-24T20:00:00Z", 30.0, reset)
            },
            QuotaSample {
                provider: "antigravity".into(),
                account_key: "antigravity:2b4f891111222233".into(),
                window: "weekly".into(),
                ..mk_sample("2026-12-24T21:00:00Z", 20.0, reset)
            },
            QuotaSample {
                provider: "antigravity".into(),
                account_key: "antigravity:2b4f891111222233".into(),
                window: "weekly".into(),
                ..mk_sample("2026-12-24T22:00:00Z", 10.0, reset)
            },
            QuotaSample {
                provider: "antigravity".into(),
                account_key: "antigravity:2b4f891111222233".into(),
                window: "weekly".into(),
                ..mk_sample("2026-12-24T23:00:00Z", 0.0, reset)
            },
            QuotaSample {
                provider: "antigravity".into(),
                account_key: "antigravity:2b4f891111222233".into(),
                window: "weekly".into(),
                ..mk_sample("2026-12-25T01:00:00Z", 15.0, reset)
            },
        ];
        let ms_index = ResolvedSampleIndex::new(multi_step);
        let ms_bucket = ms_index
            .bucket_for_key("antigravity", "antigravity:2b4f891111222233")
            .expect("device-local bucket");
        let ms_item = compute_quota_consumption(
            &QuotaConsumptionQuery {
                provider: "antigravity",
                tool: "antigravity",
                label: "Antigravity",
                account_key: "antigravity:2b4f891111222233",
                bucket: &ms_bucket,
                window: "weekly",
                from_ms: parse_iso_ms("2026-12-24T19:00:00Z"),
                to_ms: parse_iso_ms("2026-12-25T02:00:00Z"),
                attribution_supported: true,
                share_attribution_supported: true,
                selected_tools: None,
                tool_labels: None,
            },
            &ms_index,
            &[],
        );
        assert_eq!(ms_item.status, "reset");
        assert_eq!(ms_item.reset_count, 1);
        assert_eq!(ms_item.delta_percent, Some(15.0));
    }

    #[test]
    fn quota_antigravity_separates_third_party_models() {
        let reset = "2026-12-14T05:00:00Z";
        let samples = [12.250, 11.068, 13.068]
            .into_iter()
            .enumerate()
            .map(|(hour, used)| QuotaSample {
                provider: "antigravity".into(),
                account_key: "antigravity:aaaa1111aaaa1111".into(),
                window: "bucket:3p-5h".into(),
                ..mk_sample(&format!("2026-12-14T0{hour}:00:00Z"), used, reset)
            })
            .collect::<Vec<_>>();
        let usage = |model: &str, tokens| UsageEntry {
            tool: Tool::Antigravity,
            tool_key: Tool::Antigravity.id().to_owned(),
            model_resolved: model.into(),
            ..mk_usage("2026-12-14T01:30:00Z", tokens, 0.0, 0.0, 1.0)
        };
        let records = [usage("claude", 123.0), usage("gemini", 456.0)];
        let from_ms = parse_iso_ms(&samples[0].sampled_at);
        let to_ms = parse_iso_ms(&samples[2].sampled_at);
        let index = ResolvedSampleIndex::new(samples.clone());
        let bucket = index
            .bucket_for_key("antigravity", "antigravity:aaaa1111aaaa1111")
            .expect("device-local bucket");
        let query = QuotaConsumptionQuery {
            provider: "antigravity",
            tool: "antigravity",
            label: "Ultra",
            account_key: "antigravity:aaaa1111aaaa1111",
            bucket: &bucket,
            window: "bucket:3p-5h",
            from_ms,
            to_ms,
            attribution_supported: true,
            share_attribution_supported: true,
            selected_tools: None,
            tool_labels: None,
        };
        let item = compute_quota_consumption(&query, &index, &records);
        assert_eq!(item.reset_count, 0);
        assert_eq!(item.usage_tokens, Some(123));
        let gemini = compute_quota_consumption(
            &QuotaConsumptionQuery {
                window: "session",
                ..query
            },
            &index,
            &records,
        );
        assert_eq!(gemini.usage_tokens, Some(456));
    }

    #[test]
    fn quota_consumption_ignores_transient_spikes_and_rollbacks_within_same_cycle() {
        let reset = Some("2026-12-18T12:19:26Z".to_owned());
        let mk = |at: &str, used: f64| QuotaSample {
            provider: "antigravity".into(),
            window: "weekly".into(),
            sampled_at: at.into(),
            used_percent: used,
            resets_at: reset.clone(),
            account_key: "antigravity:2b4f892c984933f1".into(),
            source: "hub".into(),
            device: Some("local".into()),
            capture_source: None,
            identity_kind: None,
        };
        let samples = vec![
            mk("2026-12-14T00:05:00Z", 29.0),
            mk("2026-12-14T01:00:00Z", 31.3),
            mk("2026-12-14T01:04:00Z", 32.0), // transient reservation spike (+0.7)
            mk("2026-12-14T01:08:00Z", 31.3), // reconciled back (-0.7)
            mk("2026-12-14T02:00:00Z", 32.9),
            mk("2026-12-14T02:04:00Z", 33.6), // transient spike (+0.7)
            mk("2026-12-14T02:08:00Z", 32.9), // reconciled back (-0.7)
            mk("2026-12-14T09:00:00Z", 44.5),
            mk("2026-12-14T09:04:00Z", 44.3), // slight rollback (-0.2)
        ];
        let index = ResolvedSampleIndex::new(samples);
        let bucket = index
            .bucket_for_key("antigravity", "antigravity:2b4f892c984933f1")
            .expect("verified bucket");
        let res = compute_quota_consumption(
            &QuotaConsumptionQuery {
                provider: "antigravity",
                tool: "antigravity",
                label: "Antigravity",
                account_key: "antigravity:2b4f892c984933f1",
                bucket: &bucket,
                window: "weekly",
                from_ms: parse_iso_ms("2026-12-14T00:00:00Z"),
                to_ms: parse_iso_ms("2026-12-14T10:00:00Z"),
                attribution_supported: false,
                share_attribution_supported: false,
                selected_tools: None,
                tool_labels: None,
            },
            &index,
            &[],
        );
        assert_eq!(res.reset_count, 0);
        // Exact net delta = 44.3 - 29.0 = 15.3% (NOT inflated 16.9% from summing positive jitters)
        assert_eq!(res.delta_percent, Some(15.3));
    }

    #[test]
    fn quota_consumption_separates_crossed_reset_from_offline_gap_and_counts_in_range() {
        let mk = |at: &str, used: f64, reset: &str| QuotaSample {
            provider: "openai".into(),
            window: "session".into(),
            sampled_at: at.into(),
            used_percent: used,
            resets_at: Some(reset.into()),
            account_key: "openai:1111222233334444".into(),
            source: "auto".into(),
            device: Some("local".into()),
            capture_source: Some("wham".into()),
            identity_kind: Some("verified-account".into()),
        };
        let samples = vec![
            // Leading anchor before from_ms
            mk("2026-12-14T00:30:00Z", 10.0, "2026-12-14T02:00:00Z"),
            // Continuous dense samples across a reset boundary (no offline gap!)
            mk("2026-12-14T01:30:00Z", 40.0, "2026-12-14T02:00:00Z"),
            mk("2026-12-14T02:30:00Z", 20.0, "2026-12-14T07:00:00Z"),
            mk("2026-12-14T03:30:00Z", 35.0, "2026-12-14T07:00:00Z"),
        ];
        let index = ResolvedSampleIndex::new(samples);
        let bucket = index
            .bucket_for_key("openai", "openai:1111222233334444")
            .expect("verified bucket");
        let res = compute_quota_consumption(
            &QuotaConsumptionQuery {
                provider: "openai",
                tool: "codex",
                label: "Codex",
                account_key: "openai:1111222233334444",
                bucket: &bucket,
                window: "session",
                from_ms: parse_iso_ms("2026-12-14T01:00:00Z"),
                to_ms: parse_iso_ms("2026-12-14T04:00:00Z"),
                attribution_supported: false,
                share_attribution_supported: false,
                selected_tools: None,
                tool_labels: None,
            },
            &index,
            &[],
        );
        assert!(res.crossed_reset);
        assert!(!res.has_offline_gap);
        assert_eq!(res.sample_count, 4);
        assert_eq!(res.in_range_sample_count, 3);
        assert_eq!(res.delta_percent, Some(65.0));
    }

    #[test]
    fn verified_bucket_merges_devices_but_excludes_other_accounts_and_sourced_defaults() {
        let sample =
            |at: &str, used_percent: f64, account_key: &str, device: &str, verified: bool| {
                QuotaSample {
                    provider: "antigravity".into(),
                    window: "session".into(),
                    sampled_at: at.into(),
                    used_percent,
                    resets_at: Some("2026-12-14T05:00:00Z".into()),
                    account_key: account_key.into(),
                    source: "auto".into(),
                    device: Some(device.into()),
                    capture_source: Some("hub-rpc".into()),
                    identity_kind: verified.then(|| "verified-account".into()),
                }
            };
        let account = "antigravity:1111222233334444";
        let samples = vec![
            sample("2026-12-14T00:00:00Z", 10.0, account, "device-a", true),
            sample(
                "2026-12-14T00:20:00Z",
                95.0,
                "antigravity:default",
                "device-a",
                false,
            ),
            sample(
                "2026-12-14T00:40:00Z",
                90.0,
                "antigravity:5555666677778888",
                "device-a",
                true,
            ),
            sample("2026-12-14T01:00:00Z", 25.0, account, "device-b", true),
        ];
        let index = ResolvedSampleIndex::new(samples);
        assert_eq!(index.quarantined(), 1);
        assert!(
            index
                .bucket_for_key("antigravity", "antigravity:default")
                .is_none()
        );
        let bucket = index
            .bucket_for_key("antigravity", account)
            .expect("verified bucket");
        let item = compute_quota_consumption(
            &QuotaConsumptionQuery {
                provider: "antigravity",
                tool: "antigravity",
                label: "Antigravity",
                account_key: account,
                bucket: &bucket,
                window: "session",
                from_ms: parse_iso_ms("2026-12-14T00:00:00Z"),
                to_ms: parse_iso_ms("2026-12-14T01:00:00Z"),
                attribution_supported: false,
                share_attribution_supported: false,
                selected_tools: None,
                tool_labels: None,
            },
            &index,
            &[],
        );
        assert_eq!(item.sample_count, 2);
        assert_eq!(item.delta_percent, Some(15.0));
        assert_eq!(item.reset_count, 0);
    }

    #[test]
    fn antigravity_belongs_to_provider_handles_hyphen_and_underscore_3p_windows() {
        let mut gemini = mk_usage("2026-12-14T00:00:00Z", 10.0, 0.0, 5.0, 0.1);
        gemini.tool = Tool::Antigravity;
        gemini.tool_key = Tool::Antigravity.id().to_owned();
        gemini.model_resolved = "gemini-2.5-pro".into();

        let mut claude = gemini.clone();
        claude.model_resolved = "claude-sonnet-4".into();

        for window in ["bucket:3p-5h", "bucket:3p_5h", "bucket:3P_weekly"] {
            assert!(
                !belongs_to_provider(&gemini, "antigravity", window),
                "{window} should not attribute Gemini usage"
            );
            assert!(
                belongs_to_provider(&claude, "antigravity", window),
                "{window} should attribute Claude usage"
            );
        }
        for window in ["session", "weekly"] {
            assert!(belongs_to_provider(&gemini, "antigravity", window));
            assert!(!belongs_to_provider(&claude, "antigravity", window));
        }
    }
}
