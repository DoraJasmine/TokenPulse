//! Equivalent quota capacity estimation engine (ported from legacy `src/quota-estimator.js`).
//!
//! Converts observed `(delta_used_percent, delta_usage)` intervals into full-window (100%)
//! monetary & token capacity estimates at 85% / 90% / 95% / 98% cache hit rates, with
//! log-MAD outlier exclusion and 0–100 confidence scoring.

use std::collections::BTreeMap;

use chrono::{DateTime, Utc};
use dm_core::{PriceSettings, Pricer, Record, RecordMetadata, Tokens, Tool};
use serde::{Deserialize, Serialize};

use crate::quota::index::{ResolvedSampleIndex, SampleBucket};

pub const ALGORITHM_VERSION: u32 = 12;
pub const CACHE_TARGETS: [f64; 4] = [0.85, 0.90, 0.95, 0.98];
const DAY_MS: f64 = 86_400_000.0;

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

#[derive(Debug, Default, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelUsage {
    pub input_other: f64,
    pub input_cache_read: f64,
    pub input_cache_creation: f64,
    pub output: f64,
    pub total_tokens: f64,
    pub cost_cny: f64,
}

impl ModelUsage {
    fn add_entry(&mut self, entry: &UsageEntry) {
        self.input_other += entry.input_other;
        self.input_cache_read += entry.input_cache_read;
        self.input_cache_creation += entry.input_cache_creation;
        self.output += entry.output;
        self.total_tokens += entry.total_tokens();
        self.cost_cny += entry.cost_cny;
    }

    fn add_usage(&mut self, other: &Self) {
        self.input_other += other.input_other;
        self.input_cache_read += other.input_cache_read;
        self.input_cache_creation += other.input_cache_creation;
        self.output += other.output;
        self.total_tokens += other.total_tokens;
        self.cost_cny += other.cost_cny;
    }
}

#[derive(Debug, Clone)]
pub struct QuotaInterval {
    pub window: String,
    pub start: i64,
    pub end: i64,
    pub dp: f64,
    pub duration_ms: i64,
    pub models: BTreeMap<String, ModelUsage>,
    pub total_tokens: f64,
    pub cost_cny: f64,
    pub cache_hit_rate: f64,
    pub dominant_model_share: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelShape {
    pub mix: f64,
    pub cache_create: f64,
    pub output: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CapacityTarget {
    pub window: String,
    pub estimate_kind: &'static str,
    pub cache_hit_rate: f64,
    pub confidence: &'static str,
    pub confidence_score: u32,
    pub confidence_reasons: Vec<&'static str>,
    pub method: &'static str,
    pub sample_count: usize,
    pub outlier_count: usize,
    pub percent_span: f64,
    pub full_window_cost_cny: Option<f64>,
    pub low_cost_cny: Option<f64>,
    pub high_cost_cny: Option<f64>,
    pub full_window_tokens: Option<f64>,
    pub low: Option<f64>,
    pub high: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CapacitySnapshot {
    pub provider: String,
    pub generated_at: String,
    pub algorithm_version: u32,
    pub targets: Vec<CapacityTarget>,
    pub long_term_targets: Vec<CapacityTarget>,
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
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub devices: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan_type: Option<String>,
}

fn collect_window_observations<'a>(
    query: &QuotaConsumptionQuery<'_>,
    samples: &'a ResolvedSampleIndex,
) -> Vec<(i64, &'a QuotaSample)> {
    let mut series: Vec<(i64, &QuotaSample)> = samples
        .samples_for(query.bucket)
        .filter(|s| {
            s.provider == query.provider && s.window == query.window && s.used_percent.is_finite()
        })
        .map(|s| (parse_iso_ms(&s.sampled_at), s))
        .filter(|(t, _)| *t > 0)
        .collect();
    series.sort_by_key(|(t, _)| *t);

    let in_range: Vec<(i64, &QuotaSample)> = series
        .iter()
        .copied()
        .filter(|(t, _)| *t >= query.from_ms && *t <= query.to_ms)
        .collect();
    let before = series
        .iter()
        .rev()
        .copied()
        .find(|(t, _)| *t < query.from_ms);
    let after = series.iter().copied().find(|(t, _)| *t > query.to_ms);

    let mut obs: Vec<(i64, &QuotaSample)> = Vec::new();
    let needs_start_anchor = in_range.first().is_none_or(|(t, _)| *t > query.from_ms);
    if needs_start_anchor {
        if let Some(prev) = before {
            let chain_matches = in_range
                .first()
                .or(after.as_ref())
                .is_some_and(|(_, next)| same_reset_chain(prev.1, next));
            if chain_matches && query.from_ms.saturating_sub(prev.0) <= 6 * 3_600_000 {
                obs.push(prev);
            }
        }
    }
    obs.extend(in_range.iter().copied());
    if let Some(next) = after.filter(|_| obs.last().is_some_and(|(t, _)| *t < query.to_ms)) {
        let chain_matches = obs
            .last()
            .is_some_and(|(_, prev)| same_reset_chain(prev, next.1));
        if chain_matches && next.0.saturating_sub(query.to_ms) <= 30 * 60_000 {
            obs.push(next);
        }
    }
    obs
}

fn empty_consumption_item(
    query: &QuotaConsumptionQuery<'_>,
    status: &'static str,
    sample_coverage: &'static str,
    only: Option<&QuotaSample>,
    usage: (Option<i64>, Option<f64>, &'static str),
) -> QuotaConsumptionItem {
    QuotaConsumptionItem {
        provider: query.provider.to_owned(),
        tool: query.tool.to_owned(),
        label: query.label.to_owned(),
        account_key: query.account_key.to_owned(),
        window: query.window.to_owned(),
        status,
        attribution_status: usage.2,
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
        usage_tokens: usage.0,
        usage_cost_cny: usage.1,
        devices: Vec::new(),
        plan_type: None,
    }
}

#[must_use]
#[allow(clippy::cast_possible_truncation)]
pub fn compute_quota_consumption<'a>(
    query: &QuotaConsumptionQuery<'_>,
    samples: &ResolvedSampleIndex,
    records: impl IntoIterator<Item = &'a UsageEntry>,
) -> QuotaConsumptionItem {
    let usage = if query.attribution_supported {
        let mut tok = 0.0;
        let mut cost = 0.0;
        for entry in records {
            if entry.time >= query.from_ms
                && entry.time <= query.to_ms
                && belongs_to_provider_with_tools(entry, query.provider, query.window, None)
            {
                tok += entry.total_tokens();
                cost += entry.cost_cny;
            }
        }
        (
            Some(tok.round() as i64),
            Some((cost * 10_000.0).round() / 10_000.0),
            "attributed",
        )
    } else {
        (None, None, "no_attribution")
    };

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
    for pair in obs.windows(2) {
        let (t0, prev) = pair[0];
        let (t1, curr) = pair[1];
        let gap = t1.saturating_sub(t0);
        max_gap_ms = max_gap_ms.max(gap);
        let exceeded_cycle = prev.used_percent > 0.05
            && (prev.resets_at.is_none() || curr.resets_at.is_none())
            && cycle_ms.is_some_and(|c| gap >= c);
        if !exceeded_cycle && same_reset_chain(prev, curr) {
            // Net out small reservation jitter. A larger correction must not
            // erase usage already observed or count its recovery twice.
            if prev.used_percent - curr.used_percent > 1.0 {
                confirmed_used = confirmed_used.max(prev.used_percent);
            }
            seg_end_used = confirmed_used.max(curr.used_percent);
        } else {
            delta += (seg_end_used - seg_start_used).max(0.0);
            reset_count += 1;
            seg_start_used = 0.0;
            confirmed_used = 0.0;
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
        attribution_status: usage.2,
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
        usage_tokens: usage.0,
        usage_cost_cny: usage.1,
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
    let gap_threshold_ms = if is_weekly_window(query.window) {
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

fn window_cycle_ms(window: &str) -> Option<i64> {
    let lower = window.to_ascii_lowercase();
    if lower.contains("week") || lower.contains("7d") {
        Some(7 * 24 * 3_600_000)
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
        // Ignore <= 2 min server clock / rounding drift; real resets jump by hours/days.
        (tb - ta).abs() > 120_000
    } else {
        true
    }
}

fn same_reset_chain(prev: &QuotaSample, curr: &QuotaSample) -> bool {
    // When the previous sample had effectively zero usage (idle sliding window, e.g. Antigravity
    // rolling `resetsAt = now + 5h` while at 0%), advancing `resetsAt` is NOT a quota reset.
    if prev.used_percent <= 0.05 {
        return true;
    }
    if prev.resets_at.is_none() && curr.resets_at.is_none() {
        return !(prev.used_percent - curr.used_percent >= 20.0 && curr.used_percent <= 10.0);
    }
    !resets_differ(prev.resets_at.as_deref(), curr.resets_at.as_deref())
}

fn parse_iso_ms(raw: &str) -> i64 {
    DateTime::parse_from_rfc3339(raw).map_or(0, |dt| dt.timestamp_millis())
}

pub(super) fn belongs_to_provider_with_tools(
    entry: &UsageEntry,
    provider: &str,
    window: &str,
    allowed_tools: Option<&[Tool]>,
) -> bool {
    let selected = allowed_tools
        .filter(|tools| !tools.is_empty())
        .map(|tools| tools.contains(&entry.tool));
    if provider == "antigravity" {
        return selected.unwrap_or(entry.tool == Tool::Antigravity)
            && entry.model_resolved.to_ascii_lowercase().contains("gemini")
                != window.starts_with("bucket:3p-");
    }
    if let Some(matches) = selected {
        return matches;
    }
    let model = entry.model_resolved.to_ascii_lowercase();
    match provider {
        "openai" => {
            entry.tool == Tool::Codex
                || (entry.tool == Tool::Omp
                    && (model.contains("gpt") || model.starts_with('o') || model.contains("codex")))
        }
        "kimi" => entry.tool == Tool::KimiCode || model.contains("kimi"),
        _ => false,
    }
}

fn summarize_window(
    entries: &[&UsageEntry],
    start: i64,
    end: i64,
) -> (BTreeMap<String, ModelUsage>, f64, f64, f64, f64) {
    let mut models: BTreeMap<String, ModelUsage> = BTreeMap::new();
    let mut total_tokens = 0.0;
    let mut cost_cny = 0.0;
    let mut total_input = 0.0;
    let mut total_cache_read = 0.0;

    for entry in entries {
        if entry.time <= start || entry.time > end {
            continue;
        }
        let m = models.entry(entry.model_resolved.clone()).or_default();
        m.add_entry(entry);
        total_tokens += entry.total_tokens();
        cost_cny += entry.cost_cny;
        total_input += entry.input_other + entry.input_cache_read + entry.input_cache_creation;
        total_cache_read += entry.input_cache_read;
    }

    let cache_hit_rate = if total_input > 0.0 {
        total_cache_read / total_input
    } else {
        0.0
    };
    let dominant_model_share = if total_tokens > 0.0 {
        models
            .values()
            .map(|m| m.total_tokens)
            .fold(0.0_f64, f64::max)
            / total_tokens
    } else {
        0.0
    };
    (
        models,
        total_tokens,
        cost_cny,
        cache_hit_rate,
        dominant_model_share,
    )
}

#[cfg(test)]
#[must_use]
pub fn build_intervals(
    samples: &[QuotaSample],
    records: &[UsageEntry],
    provider: &str,
    window: &str,
    account_key: Option<&str>,
) -> Vec<QuotaInterval> {
    let index = ResolvedSampleIndex::new(samples.to_vec());
    let bucket = account_key.and_then(|key| index.bucket_for_key(provider, key));
    build_intervals_with_tools(&index, records, provider, window, bucket.as_ref(), None)
}

#[must_use]
pub fn build_intervals_with_tools(
    samples: &ResolvedSampleIndex,
    records: &[UsageEntry],
    provider: &str,
    window: &str,
    bucket: Option<&SampleBucket>,
    allowed_tools: Option<&[Tool]>,
) -> Vec<QuotaInterval> {
    match bucket {
        Some(bucket) => build_intervals_from_samples(
            samples.samples_for(bucket),
            records,
            provider,
            window,
            allowed_tools,
        ),
        None => build_intervals_from_samples(
            samples.samples().map(|resolved| &resolved.sample),
            records,
            provider,
            window,
            allowed_tools,
        ),
    }
}

fn build_intervals_from_samples<'a>(
    samples: impl Iterator<Item = &'a QuotaSample>,
    records: &[UsageEntry],
    provider: &str,
    window: &str,
    allowed_tools: Option<&[Tool]>,
) -> Vec<QuotaInterval> {
    let mut filtered: Vec<_> = samples
        .filter(|s| s.provider == provider && s.window == window)
        .map(|s| (parse_iso_ms(&s.sampled_at), s))
        .filter(|(t, s)| *t > 0 && (0.0..=100.0).contains(&s.used_percent))
        .collect();
    filtered.sort_by(|a, b| {
        a.0.cmp(&b.0)
            .then_with(|| a.1.used_percent.total_cmp(&b.1.used_percent))
    });

    let mut eligible: Vec<&UsageEntry> = records
        .iter()
        .filter(|r| {
            r.time > 0 && belongs_to_provider_with_tools(r, provider, window, allowed_tools)
        })
        .collect();
    eligible.sort_unstable_by_key(|r| r.time);

    let mut intervals = Vec::new();
    let mut anchor: Option<(i64, &QuotaSample)> = None;

    for sample in filtered {
        let Some(prev) = anchor else {
            anchor = Some(sample);
            continue;
        };
        let dp = sample.1.used_percent - prev.1.used_percent;
        // Re-anchor after a downward reconciliation without emitting a negative interval.
        if sample.0 <= prev.0 || !same_reset_chain(prev.1, sample.1) || dp < 0.0 {
            anchor = Some(sample);
            continue;
        }
        if dp == 0.0 {
            continue;
        }
        let left = eligible.partition_point(|r| r.time <= prev.0);
        let right = eligible.partition_point(|r| r.time <= sample.0);
        let (models, total_tokens, cost_cny, cache_hit_rate, dominant_model_share) =
            summarize_window(&eligible[left..right], prev.0, sample.0);
        intervals.push(QuotaInterval {
            window: window.to_owned(),
            start: prev.0,
            end: sample.0,
            dp,
            duration_ms: sample.0 - prev.0,
            models,
            total_tokens,
            cost_cny,
            cache_hit_rate,
            dominant_model_share,
        });
        anchor = Some(sample);
    }

    intervals
}

#[allow(clippy::cast_precision_loss)]
fn base_weight(interval: &QuotaInterval, now_ms: i64) -> f64 {
    let age_days = ((now_ms - interval.end).max(0) as f64) / DAY_MS;
    let time_weight = 0.5_f64.powf(age_days / 21.0);
    let span_weight = (interval.dp / 2.0).clamp(0.1, 1.0);
    let duration_weight = if interval.window == "session" {
        (3_600_000.0 / (interval.duration_ms.max(3_600_000) as f64)).min(1.0)
    } else {
        1.0
    };
    time_weight * span_weight * duration_weight
}

#[must_use]
pub fn weighted_quantile(values: &[f64], weights: &[f64], q: f64) -> Option<f64> {
    if values.is_empty() {
        return None;
    }
    let mut rows: Vec<(f64, f64)> = values
        .iter()
        .enumerate()
        .map(|(i, &v)| (v, weights.get(i).copied().unwrap_or(0.0).max(0.0001)))
        .collect();
    rows.sort_by(|a, b| a.0.total_cmp(&b.0));
    let total: f64 = rows.iter().map(|(_, w)| *w).sum();
    let threshold = total * q;
    let mut cumulative = 0.0;
    for (v, w) in &rows {
        cumulative += *w;
        if cumulative >= threshold {
            return Some(*v);
        }
    }
    rows.last().map(|(v, _)| *v)
}

#[must_use]
pub fn exclude_cost_outliers(intervals: Vec<QuotaInterval>) -> (Vec<QuotaInterval>, usize) {
    let costed_indices: Vec<usize> = intervals
        .iter()
        .enumerate()
        .filter_map(|(i, it)| {
            (it.cost_cny.is_finite() && it.cost_cny > 0.0 && it.dp > 0.0).then_some(i)
        })
        .collect();
    if costed_indices.len() < 5 {
        return (intervals, 0);
    }
    let log_costs: Vec<f64> = costed_indices
        .iter()
        .map(|&i| (intervals[i].cost_cny / intervals[i].dp).ln())
        .collect();
    let ones = vec![1.0; log_costs.len()];
    let Some(median) = weighted_quantile(&log_costs, &ones, 0.5) else {
        return (intervals, 0);
    };
    let deviations: Vec<f64> = log_costs.iter().map(|v| (v - median).abs()).collect();
    let mad = weighted_quantile(&deviations, &ones, 0.5).unwrap_or(0.0);
    let scale = (1.4826 * mad).max(0.25);

    let mut is_outlier = vec![false; intervals.len()];
    let mut excluded = 0usize;
    for (pos, &idx) in costed_indices.iter().enumerate() {
        if (log_costs[pos] - median).abs() > 3.5 * scale {
            is_outlier[idx] = true;
            excluded += 1;
        }
    }
    let kept = intervals
        .into_iter()
        .enumerate()
        .filter_map(|(i, it)| (!is_outlier[i]).then_some(it))
        .collect();
    (kept, excluded)
}

fn model_profile(intervals: &[QuotaInterval]) -> BTreeMap<String, ModelShape> {
    let mut models: BTreeMap<String, ModelUsage> = BTreeMap::new();
    for interval in intervals {
        for (name, usage) in &interval.models {
            models.entry(name.clone()).or_default().add_usage(usage);
        }
    }
    let total_input: f64 = models
        .values()
        .map(|u| u.input_other + u.input_cache_read + u.input_cache_creation)
        .sum();
    if total_input <= 0.0 {
        return BTreeMap::new();
    }
    models
        .into_iter()
        .filter_map(|(name, usage)| {
            let input = usage.input_other + usage.input_cache_read + usage.input_cache_creation;
            (input > 0.0).then_some((
                name,
                ModelShape {
                    mix: input / total_input,
                    cache_create: usage.input_cache_creation / input,
                    output: usage.output / input,
                },
            ))
        })
        .collect()
}

struct CapacityRange {
    total: f64,
    low: Option<f64>,
    high: Option<f64>,
}

impl CapacityRange {
    fn scaled(&self, divisor: f64) -> Self {
        Self {
            total: self.total / divisor,
            low: self.low.map(|v| v / divisor),
            high: self.high.map(|v| v / divisor),
        }
    }

    fn fit(&self) -> f64 {
        self.low.zip(self.high).map_or(0.0, |(low, high)| {
            20.0 * (1.0 - (high - low) / self.total).clamp(0.0, 1.0)
        })
    }
}

fn cost_capacity(intervals: &[QuotaInterval], now_ms: i64) -> Option<CapacityRange> {
    let costed: Vec<&QuotaInterval> = intervals
        .iter()
        .filter(|i| i.cost_cny > 0.0 && i.dp > 0.0)
        .collect();
    if costed.is_empty() {
        return None;
    }
    let weights: Vec<f64> = costed.iter().map(|i| base_weight(i, now_ms)).collect();
    let values: Vec<f64> = costed.iter().map(|i| i.cost_cny * 100.0 / i.dp).collect();
    let weighted_cost: f64 = costed
        .iter()
        .zip(&weights)
        .map(|(i, w)| w * i.cost_cny)
        .sum();
    let weighted_dp: f64 = costed.iter().zip(&weights).map(|(i, w)| w * i.dp).sum();
    if weighted_dp <= 0.0 {
        return None;
    }
    Some(CapacityRange {
        total: weighted_cost * 100.0 / weighted_dp,
        low: weighted_quantile(&values, &weights, 0.25),
        high: weighted_quantile(&values, &weights, 0.75),
    })
}

fn observed_token_capacity(intervals: &[QuotaInterval], now_ms: i64) -> Option<CapacityRange> {
    if intervals.is_empty() {
        return None;
    }
    let weights: Vec<_> = intervals.iter().map(|i| base_weight(i, now_ms)).collect();
    let totals: Vec<_> = intervals
        .iter()
        .map(|i| i.total_tokens * 100.0 / i.dp)
        .collect();
    Some(CapacityRange {
        total: weighted_quantile(&totals, &weights, 0.5)?,
        low: weighted_quantile(&totals, &weights, 0.25),
        high: weighted_quantile(&totals, &weights, 0.75),
    })
}

#[allow(clippy::cast_possible_truncation, clippy::cast_precision_loss)]
fn target_cost_per_token(
    tool: Tool,
    profile: &BTreeMap<String, ModelShape>,
    cache_hit_rate: f64,
    pricing: &PriceSettings,
) -> f64 {
    let mut pricer = Pricer::new(pricing);
    let mut mixed = 0.0;
    let base_input = 1_000_000.0;
    for (model, shape) in profile {
        let cache_create = shape.cache_create.min(1.0 - cache_hit_rate).max(0.0) * base_input;
        let cache_read = cache_hit_rate * base_input;
        let input_other = (base_input - cache_read - cache_create).max(0.0);
        let output = (shape.output * base_input).max(0.0);
        let total = input_other + cache_read + cache_create + output;
        if total <= 0.0 {
            continue;
        }
        let synthetic = Record {
            tool,
            time: 0,
            day: "2026-01-01".to_owned(),
            model: model.clone(),
            model_display: model.clone(),
            model_resolved: model.clone(),
            workspace_key: String::new(),
            workspace_name: String::new(),
            session: None,
            native_id: None,
            tokens: Tokens {
                input_other: input_other.round() as i64,
                output: output.round() as i64,
                input_cache_read: cache_read.round() as i64,
                input_cache_creation: cache_create.round() as i64,
            },
            cache_creation_short: None,
            cache_creation_long: None,
            requests: 1,
            metadata: RecordMetadata::default(),
            rate_key: Some("std".to_owned()),
        };
        let cost = pricer.quote(&synthetic).cost_cny;
        mixed += shape.mix * (cost / total);
    }
    mixed
}

#[allow(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    clippy::cast_precision_loss
)]
fn score_confidence(
    sample_count: usize,
    percent_span: f64,
    method: &'static str,
    outlier_count: usize,
    has_estimate: bool,
    residual_score: f64,
) -> (&'static str, u32, Vec<&'static str>) {
    if !has_estimate || sample_count == 0 {
        let mut reasons = vec!["insufficient_samples"];
        if outlier_count > 0 {
            reasons.push("outliers_excluded");
        }
        return ("insufficient", 0, reasons);
    }
    let mut reasons = Vec::new();
    if sample_count < 5 {
        reasons.push("few_samples");
    }
    if percent_span < 5.0 {
        reasons.push("small_percent_span");
    }
    if method == "extrapolated" {
        reasons.push("cache_extrapolation");
    } else if method == "modeled" {
        reasons.push("price_prior");
    }
    if outlier_count > 0 {
        reasons.push("outliers_excluded");
    }
    let method_score: f64 = match method {
        "interpolated" => 15.0,
        "local" => 12.0,
        "modeled" => 8.0,
        _ => 4.0,
    };
    let raw_score = (sample_count as f64 * 5.0).min(25.0)
        + (percent_span * 4.0).min(20.0)
        + 20.0
        + method_score
        + residual_score
        - ((outlier_count as f64) * 2.0).min(10.0);
    let score = raw_score.clamp(0.0, 100.0).round() as u32;
    let label = if sample_count >= 5 && percent_span >= 5.0 && score >= 70 {
        "high"
    } else if sample_count >= 2 && percent_span >= 2.0 {
        "medium"
    } else {
        "low"
    };
    (label, score, reasons)
}

fn estimate_window(
    tool: Tool,
    window: &str,
    estimate_kind: &'static str,
    raw_intervals: Vec<QuotaInterval>,
    now_ms: i64,
    pricing: &PriceSettings,
) -> Vec<CapacityTarget> {
    let candidates: Vec<QuotaInterval> = raw_intervals
        .into_iter()
        .filter(|i| i.dp > 0.0 && i.duration_ms > 0 && i.total_tokens > 0.0)
        .collect();
    let (complete, outlier_count) = exclude_cost_outliers(candidates);
    let sample_count = complete.len();
    let percent_span: f64 = complete.iter().map(|i| i.dp).sum();

    let monetary = cost_capacity(&complete, now_ms);
    let profile = monetary.as_ref().map(|_| model_profile(&complete));
    let (obs_min, obs_max) = complete
        .iter()
        .map(|i| i.cache_hit_rate)
        .fold((f64::INFINITY, f64::NEG_INFINITY), |(lo, hi), rate| {
            (lo.min(rate), hi.max(rate))
        });
    let fallback = std::cell::OnceCell::new();
    CACHE_TARGETS
        .into_iter()
        .map(|cache_hit_rate| {
            let priced = monetary
                .as_ref()
                .zip(profile.as_ref())
                .and_then(|(cost, profile)| {
                    let cpt = target_cost_per_token(tool, profile, cache_hit_rate, pricing);
                    (cpt > 0.0).then(|| cost.scaled(cpt))
                });
            let (tokens, method, fit) = if let Some(estimate) = &priced {
                let method = if !(obs_min..=obs_max).contains(&cache_hit_rate) {
                    "extrapolated"
                } else if sample_count >= 5 && percent_span >= 5.0 {
                    "interpolated"
                } else {
                    "modeled"
                };
                (Some(estimate), method, estimate.fit())
            } else {
                let estimate = fallback
                    .get_or_init(|| observed_token_capacity(&complete, now_ms))
                    .as_ref();
                (
                    estimate,
                    if estimate.is_some() {
                        "local"
                    } else {
                        "insufficient"
                    },
                    0.0,
                )
            };
            let (confidence, confidence_score, confidence_reasons) = score_confidence(
                sample_count,
                percent_span,
                method,
                outlier_count,
                tokens.is_some(),
                fit,
            );
            CapacityTarget {
                window: window.to_owned(),
                estimate_kind,
                cache_hit_rate,
                confidence,
                confidence_score,
                confidence_reasons,
                method,
                sample_count,
                outlier_count,
                percent_span,
                full_window_cost_cny: monetary.as_ref().map(|c| c.total),
                low_cost_cny: monetary.as_ref().and_then(|c| c.low),
                high_cost_cny: monetary.as_ref().and_then(|c| c.high),
                full_window_tokens: tokens.map(|t| t.total),
                low: tokens.and_then(|t| t.low),
                high: tokens.and_then(|t| t.high),
            }
        })
        .collect()
}

fn merge_long_intervals(intervals: Vec<QuotaInterval>, min_duration_ms: i64) -> Vec<QuotaInterval> {
    let mut merged = Vec::new();
    let mut current: Option<QuotaInterval> = None;

    let finalize = |item: QuotaInterval, out: &mut Vec<QuotaInterval>| {
        if item.duration_ms < min_duration_ms {
            return;
        }
        let mut total_input = 0.0;
        let mut total_cache_read = 0.0;
        let mut max_model = 0.0_f64;
        for u in item.models.values() {
            total_input += u.input_other + u.input_cache_read + u.input_cache_creation;
            total_cache_read += u.input_cache_read;
            max_model = max_model.max(u.total_tokens);
        }
        let mut finished = item;
        finished.cache_hit_rate = if total_input > 0.0 {
            total_cache_read / total_input
        } else {
            0.0
        };
        finished.dominant_model_share = if finished.total_tokens > 0.0 {
            max_model / finished.total_tokens
        } else {
            0.0
        };
        out.push(finished);
    };

    for interval in intervals {
        if interval.duration_ms <= 0 {
            continue;
        }
        match current.take() {
            Some(mut cur) if cur.end == interval.start => {
                cur.end = interval.end;
                cur.duration_ms += interval.duration_ms;
                cur.dp += interval.dp;
                cur.total_tokens += interval.total_tokens;
                cur.cost_cny += interval.cost_cny;
                for (name, usage) in interval.models {
                    cur.models.entry(name).or_default().add_usage(&usage);
                }
                if cur.duration_ms >= min_duration_ms {
                    finalize(cur, &mut merged);
                } else {
                    current = Some(cur);
                }
            }
            Some(cur) => {
                finalize(cur, &mut merged);
                if interval.duration_ms >= min_duration_ms {
                    finalize(interval, &mut merged);
                } else {
                    current = Some(interval);
                }
            }
            None => {
                if interval.duration_ms >= min_duration_ms {
                    finalize(interval, &mut merged);
                } else {
                    current = Some(interval);
                }
            }
        }
    }
    if let Some(cur) = current {
        finalize(cur, &mut merged);
    }
    merged
}

#[cfg(test)]
#[must_use]
pub fn estimate_capacity(
    provider: &str,
    samples: &[QuotaSample],
    records: &[UsageEntry],
    account_key: Option<&str>,
    now_ms: i64,
    pricing: &PriceSettings,
) -> CapacitySnapshot {
    let index = ResolvedSampleIndex::new(samples.to_vec());
    let bucket = account_key.and_then(|key| index.bucket_for_key(provider, key));
    estimate_capacity_with_tools(
        provider,
        &index,
        records,
        bucket.as_ref(),
        now_ms,
        pricing,
        None,
    )
}

#[must_use]
pub fn estimate_capacity_with_tools(
    provider: &str,
    samples: &ResolvedSampleIndex,
    records: &[UsageEntry],
    bucket: Option<&SampleBucket>,
    now_ms: i64,
    pricing: &PriceSettings,
    allowed_tools: Option<&[Tool]>,
) -> CapacitySnapshot {
    let mut targets = Vec::new();
    let mut long_term_targets = Vec::new();
    let tool = if provider == "kimi" {
        Tool::KimiCode
    } else if provider == "antigravity" {
        Tool::Antigravity
    } else {
        Tool::Codex
    };
    for window in ["session", "weekly"] {
        let intervals =
            build_intervals_with_tools(samples, records, provider, window, bucket, allowed_tools);
        targets.extend(estimate_window(
            tool, window, "standard", intervals, now_ms, pricing,
        ));

        let min_dur = if window == "session" {
            30 * 60_000
        } else {
            6 * 3_600_000
        };
        let auto_intervals = match bucket {
            Some(bucket) => build_intervals_from_samples(
                samples
                    .samples_for(bucket)
                    .filter(|sample| sample.source != "manual-calibration"),
                records,
                provider,
                window,
                allowed_tools,
            ),
            None => build_intervals_from_samples(
                samples
                    .samples()
                    .map(|resolved| &resolved.sample)
                    .filter(|sample| sample.source != "manual-calibration"),
                records,
                provider,
                window,
                allowed_tools,
            ),
        };
        let long_intervals = merge_long_intervals(auto_intervals, min_dur);
        long_term_targets.extend(estimate_window(
            tool,
            window,
            "long-term",
            long_intervals,
            now_ms,
            pricing,
        ));
    }

    CapacitySnapshot {
        provider: provider.to_owned(),
        generated_at: Utc::now().to_rfc3339(),
        algorithm_version: ALGORITHM_VERSION,
        targets,
        long_term_targets,
    }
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
            model_resolved: "gpt-5".into(),
            input_other: input,
            input_cache_read: cache_read,
            input_cache_creation: 0.0,
            output,
            cost_cny: cost,
        }
    }

    #[test]
    fn build_intervals_splits_on_reset_and_monotonic_drops() {
        let samples = vec![
            mk_sample("2026-06-01T10:00:00Z", 10.0, "2026-06-01T15:00:00Z"),
            mk_sample("2026-06-01T10:15:00Z", 20.0, "2026-06-01T15:00:00Z"),
            // Reset boundary: should NOT stitch across reset!
            mk_sample("2026-06-01T15:05:00Z", 5.0, "2026-06-01T20:00:00Z"),
            mk_sample("2026-06-01T15:20:00Z", 15.0, "2026-06-01T20:00:00Z"),
        ];
        let records = vec![
            mk_usage("2026-06-01T10:05:00Z", 10_000.0, 90_000.0, 2_000.0, 2.0),
            mk_usage("2026-06-01T15:10:00Z", 10_000.0, 90_000.0, 2_000.0, 2.0),
        ];
        let intervals = build_intervals(&samples, &records, "openai", "session", None);
        assert_eq!(intervals.len(), 2);
        assert!((intervals[0].dp - 10.0).abs() < 1e-9);
        assert!((intervals[1].dp - 10.0).abs() < 1e-9);
    }

    #[test]
    fn outlier_exclusion_drops_extreme_cost_spike_and_higher_cache_yields_more_tokens() {
        let samples = vec![
            mk_sample("2026-06-01T10:00:00Z", 0.0, "2026-06-01T15:00:00Z"),
            mk_sample("2026-06-01T10:10:00Z", 10.0, "2026-06-01T15:00:00Z"),
            mk_sample("2026-06-01T10:20:00Z", 20.0, "2026-06-01T15:00:00Z"),
            mk_sample("2026-06-01T10:30:00Z", 30.0, "2026-06-01T15:00:00Z"),
            mk_sample("2026-06-01T10:40:00Z", 40.0, "2026-06-01T15:00:00Z"),
            mk_sample("2026-06-01T10:50:00Z", 50.0, "2026-06-01T15:00:00Z"),
            mk_sample("2026-06-01T11:00:00Z", 60.0, "2026-06-01T15:00:00Z"),
        ];
        let records = vec![
            mk_usage("2026-06-01T10:05:00Z", 10_000.0, 90_000.0, 2_000.0, 1.0),
            mk_usage("2026-06-01T10:15:00Z", 10_000.0, 90_000.0, 2_000.0, 1.05),
            mk_usage("2026-06-01T10:25:00Z", 10_000.0, 90_000.0, 2_000.0, 0.98),
            mk_usage("2026-06-01T10:35:00Z", 10_000.0, 90_000.0, 2_000.0, 1.02),
            mk_usage("2026-06-01T10:45:00Z", 10_000.0, 90_000.0, 2_000.0, 1.01),
            // Extreme outlier (100x cost for same 10% dp):
            mk_usage("2026-06-01T10:55:00Z", 10_000.0, 90_000.0, 2_000.0, 100.0),
        ];
        let pricing = PriceSettings::default();
        let now_ms = parse_iso_ms("2026-06-01T11:05:00Z");
        let snap = estimate_capacity("openai", &samples, &records, None, now_ms, &pricing);
        let session_targets: Vec<&CapacityTarget> = snap
            .targets
            .iter()
            .filter(|t| t.window == "session")
            .collect();
        assert_eq!(session_targets.len(), 4);
        assert_eq!(session_targets[0].outlier_count, 1);
        assert_eq!(session_targets[0].sample_count, 5);
        assert!(session_targets[0].confidence_score >= 70);

        // Full window cost should stay close to ~10 CNY (not pulled up by 100 CNY outlier).
        let est_cost = session_targets[0].full_window_cost_cny.expect("cost");
        assert!((8.0..=12.0).contains(&est_cost), "est_cost={est_cost}");

        // Higher cache hit rate (98% vs 85%) must yield strictly more tokens per 100% quota!
        let t85 = session_targets[0].full_window_tokens.expect("85% tokens");
        let t98 = session_targets[3].full_window_tokens.expect("98% tokens");
        assert!(t98 > t85, "expected t98 ({t98}) > t85 ({t85})");
    }

    #[test]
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
            },
            &index,
            &records,
        );
        assert_eq!(empty.status, "no_samples");
        assert_eq!(empty.delta_percent, None);
    }

    #[test]
    fn custom_allowed_tools_combines_selected_tools_for_estimation() {
        let reset = "2026-06-01T15:00:00Z";
        let samples = vec![
            QuotaSample {
                provider: "kimi".into(),
                window: "session".into(),
                account_key: "kimi:default:1111222233334444".into(),
                used_percent: 10.0,
                resets_at: Some(reset.into()),
                sampled_at: "2026-06-01T10:00:00Z".into(),
                source: "api".into(),
                device: None,
                capture_source: None,
                identity_kind: None,
            },
            QuotaSample {
                provider: "kimi".into(),
                window: "session".into(),
                account_key: "kimi:default:1111222233334444".into(),
                used_percent: 30.0,
                resets_at: Some(reset.into()),
                sampled_at: "2026-06-01T11:00:00Z".into(),
                source: "api".into(),
                device: None,
                capture_source: None,
                identity_kind: None,
            },
        ];
        let records = vec![
            UsageEntry {
                device: None,
                time: parse_iso_ms("2026-06-01T10:15:00Z"),
                tool: Tool::KimiCode,
                model_resolved: "kimi-k2".into(),
                input_other: 10_000.0,
                input_cache_read: 90_000.0,
                input_cache_creation: 0.0,
                output: 5_000.0,
                cost_cny: 1.0,
            },
            UsageEntry {
                device: None,
                time: parse_iso_ms("2026-06-01T10:30:00Z"),
                tool: Tool::Omp,
                model_resolved: "custom-model".into(),
                input_other: 10_000.0,
                input_cache_read: 90_000.0,
                input_cache_creation: 0.0,
                output: 5_000.0,
                cost_cny: 1.0,
            },
            UsageEntry {
                device: None,
                time: parse_iso_ms("2026-06-01T10:45:00Z"),
                tool: Tool::Codex,
                model_resolved: "gpt-5".into(),
                input_other: 50_000.0,
                input_cache_read: 0.0,
                input_cache_creation: 0.0,
                output: 5_000.0,
                cost_cny: 5.0,
            },
        ];
        // Default kimi attribution excludes non-kimi model on Omp & Codex -> 105K tokens.
        let index = ResolvedSampleIndex::new(samples);
        let bucket = index
            .bucket_for_key("kimi", "kimi:default:1111222233334444")
            .expect("credential bucket");
        let default_iv =
            build_intervals_with_tools(&index, &records, "kimi", "session", Some(&bucket), None);
        assert_eq!(default_iv.len(), 1);
        assert!((default_iv[0].total_tokens - 105_000.0).abs() < 1.0);

        // Custom tools [KimiCode, Omp] combines both KimiCode & Omp -> 210K tokens, excluding Codex.
        let custom_iv = build_intervals_with_tools(
            &index,
            &records,
            "kimi",
            "session",
            Some(&bucket),
            Some(&[Tool::KimiCode, Tool::Omp]),
        );
        assert_eq!(custom_iv.len(), 1);
        assert!((custom_iv[0].total_tokens - 210_000.0).abs() < 1.0);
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
    fn quota_antigravity_reanchors_after_dips_and_separates_third_party_models() {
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
        let intervals = build_intervals_with_tools(
            &index,
            &records,
            "antigravity",
            "bucket:3p-5h",
            Some(&bucket),
            Some(&[Tool::Antigravity]),
        );
        assert_eq!(intervals.len(), 1);
        assert_eq!(intervals[0].start, parse_iso_ms(&samples[1].sampled_at));
        assert!((intervals[0].dp - 2.0).abs() < 1e-9);
        assert!((intervals[0].total_tokens - 123.0).abs() < 1e-9);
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
            },
            &index,
            &[],
        );
        assert_eq!(item.sample_count, 2);
        assert_eq!(item.delta_percent, Some(15.0));
        assert_eq!(item.reset_count, 0);

        let intervals =
            build_intervals_with_tools(&index, &[], "antigravity", "session", Some(&bucket), None);
        assert_eq!(intervals.len(), 1);
        assert_eq!(intervals[0].dp, 15.0);
    }
}
