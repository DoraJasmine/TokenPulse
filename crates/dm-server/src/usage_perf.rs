//! Weighted aggregates, percentiles (`P25`/`P50`/`P75`/`P95`), and prompt-cache
//! composition buckets for the `Tok/s`, `TTFT`, and `Cache` trend views.

use std::collections::BTreeMap;

use chrono::{Datelike, Local, TimeZone, Timelike};
use dm_core::PriceSettings;
use dm_store::{PerfSample, TimedPoint};
use serde_json::{Value, json};

const MINUTE_MS: i64 = 60_000;
const HOUR_MS: i64 = 3_600_000;
const DAY_MS: i64 = 86_400_000;
const MAX_PERF_BUCKETS: usize = 96;

/// Pick an adaptive bucket size targeting ~20–60 rich points across the active sample span.
fn choose_perf_bucket(span_ms: i64) -> (&'static str, i64) {
    if span_ms <= 8 * HOUR_MS {
        ("10m", 10 * MINUTE_MS)
    } else if span_ms <= 16 * HOUR_MS {
        ("15m", 15 * MINUTE_MS)
    } else if span_ms <= 36 * HOUR_MS {
        ("30m", 30 * MINUTE_MS)
    } else if span_ms <= 72 * HOUR_MS {
        ("1h", HOUR_MS)
    } else if span_ms <= 8 * DAY_MS {
        ("2h", 2 * HOUR_MS)
    } else if span_ms <= 16 * DAY_MS {
        ("6h", 6 * HOUR_MS)
    } else if span_ms <= 45 * DAY_MS {
        ("12h", 12 * HOUR_MS)
    } else {
        ("1d", DAY_MS)
    }
}

fn format_bucket_labels(bucket_starts: &[i64], bucket_ms: i64) -> Vec<String> {
    let first = bucket_starts
        .first()
        .and_then(|&t| Local.timestamp_millis_opt(t).single());
    let last = bucket_starts
        .last()
        .and_then(|&t| Local.timestamp_millis_opt(t).single());
    let same_day = matches!(
        (first, last),
        (Some(a), Some(b)) if a.year() == b.year() && a.ordinal() == b.ordinal()
    );
    bucket_starts
        .iter()
        .map(|&ts| {
            let Some(dt) = Local.timestamp_millis_opt(ts).single() else {
                return String::new();
            };
            if bucket_ms >= DAY_MS {
                dt.format("%m-%d").to_string()
            } else if same_day {
                dt.format("%H:%M").to_string()
            } else if bucket_ms >= 12 * HOUR_MS {
                format!(
                    "{} {}",
                    dt.format("%m-%d"),
                    if dt.hour() < 12 { "上午" } else { "下午" }
                )
            } else {
                dt.format("%m-%d %H:%M").to_string()
            }
        })
        .collect()
}

/// Build a dedicated high-resolution `perfTrend` payload trimmed to the active sample span.
///
/// Unlike additive volume charts (`Token`/`Cost`), performance charts hide idle midnight/future
/// padding and increase time resolution (`10m`/`15m`/`30m`/`1h`/`2h`/`6h`/`12h`/`1d`) so sparse
/// sessions still expose rich intra-day and multi-day curves.
#[expect(
    clippy::too_many_lines,
    reason = "Buckets active samples at adaptive resolution and emits tool/model percentile series"
)]
pub(crate) fn build_perf_trend(
    samples: &[PerfSample],
    model_displays: &BTreeMap<String, (String, std::collections::BTreeSet<String>)>,
    pricing: &PriceSettings,
    kettu_labels: &BTreeMap<String, String>,
) -> Option<Value> {
    let mut min_t = i64::MAX;
    let mut max_t = i64::MIN;
    for s in samples {
        if s.time > 0 {
            min_t = min_t.min(s.time);
            max_t = max_t.max(s.time);
        }
    }
    if min_t == i64::MAX || max_t < min_t {
        return None;
    }
    let span = (max_t - min_t).max(MINUTE_MS);
    let (mut granularity, mut bucket_ms) = choose_perf_bucket(span);
    let mut start = min_t.div_euclid(bucket_ms) * bucket_ms;
    let mut end = (max_t.div_euclid(bucket_ms) + 1) * bucket_ms;
    // Widen if span hits the safety cap (e.g. multi-year `all` range).
    while usize::try_from((end - start) / bucket_ms).unwrap_or(MAX_PERF_BUCKETS + 1)
        > MAX_PERF_BUCKETS
    {
        bucket_ms *= 2;
        granularity = if bucket_ms >= DAY_MS { "1d" } else { "12h" };
        start = min_t.div_euclid(bucket_ms) * bucket_ms;
        end = (max_t.div_euclid(bucket_ms) + 1) * bucket_ms;
    }
    let mut bucket_starts = Vec::new();
    let mut cursor = start;
    while cursor < end && bucket_starts.len() < MAX_PERF_BUCKETS {
        bucket_starts.push(cursor);
        cursor += bucket_ms;
    }
    if bucket_starts.is_empty() {
        return None;
    }
    let count = bucket_starts.len();
    let labels = format_bucket_labels(&bucket_starts, bucket_ms);

    let mut by_tool: BTreeMap<&str, SeriesAcc> = BTreeMap::new();
    let mut by_model: BTreeMap<&str, SeriesAcc> = BTreeMap::new();
    for s in samples {
        if s.time < start {
            continue;
        }
        let idx = usize::try_from((s.time - start) / bucket_ms).unwrap_or(count);
        if idx >= count {
            continue;
        }
        by_tool
            .entry(s.tool_key.as_str())
            .or_insert_with(|| SeriesAcc::new(count))
            .push(
                idx,
                s.speed,
                s.ttft_ms,
                s.cache_read,
                s.cache_write,
                s.input_other,
            );
        by_model
            .entry(s.model.as_str())
            .or_insert_with(|| SeriesAcc::new(count))
            .push(
                idx,
                s.speed,
                s.ttft_ms,
                s.cache_read,
                s.cache_write,
                s.input_other,
            );
    }

    let mut tool_list: Vec<_> = by_tool.into_iter().collect();
    tool_list.sort_by_key(|(_, acc)| std::cmp::Reverse(acc.cache_total.total()));
    let by_tool_json: Vec<Value> = tool_list
        .into_iter()
        .map(|(tool_key, acc)| {
            json!({
                "key": tool_key,
                "label": crate::usage_paths::display_tool_label(tool_key, kettu_labels),
                "values": [],
                "valuesCost": [],
                "perf": acc.into_json(),
            })
        })
        .collect();

    let mut model_list: Vec<_> = by_model.into_iter().collect();
    model_list.sort_by_key(|(_, acc)| std::cmp::Reverse(acc.cache_total.total()));
    model_list.truncate(8);
    let by_model_json: Vec<Value> = model_list
        .into_iter()
        .map(|(model, acc)| {
            let display = model_displays.get(model).map_or(model, |(d, _)| d.as_str());
            let label = pricing.display_alias(model).unwrap_or(display);
            json!({
                "key": model,
                "label": label,
                "values": [],
                "valuesCost": [],
                "perf": acc.into_json(),
            })
        })
        .collect();

    Some(json!({
        "granularity": granularity,
        "bucketMs": bucket_ms,
        "labels": labels,
        "bucketStarts": bucket_starts,
        "byTool": by_tool_json,
        "byModel": by_model_json,
    }))
}

#[derive(Default)]
struct SpeedAcc {
    output_sum: i64,
    duration_sum_ms: i64,
    samples: Vec<f64>,
}

impl SpeedAcc {
    fn push(&mut self, speed: (i64, i64)) {
        let (out, dur_ms) = speed;
        if out <= 0 || dur_ms <= 0 {
            return;
        }
        self.output_sum = self.output_sum.saturating_add(out);
        self.duration_sum_ms = self.duration_sum_ms.saturating_add(dur_ms);
        #[expect(clippy::cast_precision_loss, reason = "display ratio")]
        let tps = (out as f64) * 1000.0 / (dur_ms as f64);
        if tps.is_finite() && tps > 0.0 {
            self.samples.push(tps);
        }
    }

    fn weighted_avg(&self) -> Option<f64> {
        if self.output_sum <= 0 || self.duration_sum_ms <= 0 {
            return None;
        }
        #[expect(clippy::cast_precision_loss, reason = "display ratio")]
        let tps = (self.output_sum as f64) * 1000.0 / (self.duration_sum_ms as f64);
        (tps.is_finite() && tps > 0.0).then_some(round1(tps))
    }

    fn bucket_json(&mut self) -> Value {
        if self.samples.is_empty() {
            return Value::Null;
        }
        self.samples.sort_by(f64::total_cmp);
        json!({
            "avg": self.weighted_avg(),
            "p25": percentile(&self.samples, 0.25).map(round1),
            "p50": percentile(&self.samples, 0.50).map(round1),
            "p75": percentile(&self.samples, 0.75).map(round1),
            "p95": percentile(&self.samples, 0.95).map(round1),
            "n": self.samples.len(),
        })
    }
}

#[derive(Default)]
struct TtftAcc {
    sum_ms: i64,
    count: i64,
    samples: Vec<f64>,
}

impl TtftAcc {
    fn push(&mut self, ms: i64) {
        if ms <= 0 {
            return;
        }
        self.sum_ms = self.sum_ms.saturating_add(ms);
        self.count = self.count.saturating_add(1);
        #[expect(clippy::cast_precision_loss, reason = "display ratio")]
        self.samples.push(ms as f64);
    }

    fn avg(&self) -> Option<f64> {
        if self.sum_ms <= 0 || self.count <= 0 {
            return None;
        }
        #[expect(clippy::cast_precision_loss, reason = "display ratio")]
        let avg = (self.sum_ms as f64) / (self.count as f64);
        (avg.is_finite() && avg > 0.0).then_some(avg.round())
    }

    fn bucket_json(&mut self) -> Value {
        if self.samples.is_empty() {
            return Value::Null;
        }
        self.samples.sort_by(f64::total_cmp);
        json!({
            "avg": self.avg(),
            "p25": percentile(&self.samples, 0.25).map(f64::round),
            "p50": percentile(&self.samples, 0.50).map(f64::round),
            "p75": percentile(&self.samples, 0.75).map(f64::round),
            "p95": percentile(&self.samples, 0.95).map(f64::round),
            "n": self.samples.len(),
        })
    }
}

#[derive(Clone, Copy, Default)]
struct CacheAcc {
    read: i64,
    write: i64,
    other: i64,
}

impl CacheAcc {
    fn push(&mut self, read: i64, write: i64, other: i64) {
        self.read = self.read.saturating_add(read.max(0));
        self.write = self.write.saturating_add(write.max(0));
        self.other = self.other.saturating_add(other.max(0));
    }

    fn total(&self) -> i64 {
        self.read
            .saturating_add(self.write)
            .saturating_add(self.other)
    }

    fn rate(&self) -> Option<f64> {
        let total = self.total();
        if total <= 0 {
            return None;
        }
        #[expect(clippy::cast_precision_loss, reason = "display ratio")]
        let r = (self.read as f64) / (total as f64);
        r.is_finite().then_some(r.clamp(0.0, 1.0))
    }

    fn bucket_json(self) -> Value {
        let Some(rate) = self.rate() else {
            return Value::Null;
        };
        json!({
            "rate": rate,
            "read": self.read,
            "write": self.write,
            "other": self.other,
        })
    }
}

struct SeriesAcc {
    speed: Vec<SpeedAcc>,
    speed_total: SpeedAcc,
    ttft: Vec<TtftAcc>,
    ttft_total: TtftAcc,
    cache: Vec<CacheAcc>,
    cache_total: CacheAcc,
}

impl SeriesAcc {
    fn new(len: usize) -> Self {
        let mut speed = Vec::with_capacity(len);
        let mut ttft = Vec::with_capacity(len);
        for _ in 0..len {
            speed.push(SpeedAcc::default());
            ttft.push(TtftAcc::default());
        }
        Self {
            speed,
            speed_total: SpeedAcc::default(),
            ttft,
            ttft_total: TtftAcc::default(),
            cache: vec![CacheAcc::default(); len],
            cache_total: CacheAcc::default(),
        }
    }

    fn push(
        &mut self,
        idx: usize,
        speed: Option<(i64, i64)>,
        ttft_ms: Option<i64>,
        read: i64,
        write: i64,
        other: i64,
    ) {
        if let Some(s) = speed {
            self.speed[idx].push(s);
            self.speed_total.push(s);
        }
        if let Some(ms) = ttft_ms {
            self.ttft[idx].push(ms);
            self.ttft_total.push(ms);
        }
        self.cache[idx].push(read, write, other);
        self.cache_total.push(read, write, other);
    }

    fn into_json(mut self) -> Value {
        let speed_buckets: Vec<Value> = self.speed.iter_mut().map(SpeedAcc::bucket_json).collect();
        let ttft_buckets: Vec<Value> = self.ttft.iter_mut().map(TtftAcc::bucket_json).collect();
        let cache_buckets: Vec<Value> = self.cache.into_iter().map(CacheAcc::bucket_json).collect();

        self.speed_total.samples.sort_by(f64::total_cmp);
        self.ttft_total.samples.sort_by(f64::total_cmp);

        json!({
            "speed": {
                "avg": self.speed_total.weighted_avg(),
                "p50": percentile(&self.speed_total.samples, 0.50).map(round1),
                "p95": percentile(&self.speed_total.samples, 0.95).map(round1),
                "count": self.speed_total.samples.len(),
                "buckets": speed_buckets,
            },
            "ttft": {
                "avg": self.ttft_total.avg(),
                "p50": percentile(&self.ttft_total.samples, 0.50).map(f64::round),
                "p95": percentile(&self.ttft_total.samples, 0.95).map(f64::round),
                "count": self.ttft_total.samples.len(),
                "buckets": ttft_buckets,
            },
            "cache": {
                "rate": self.cache_total.rate(),
                "read": self.cache_total.read,
                "write": self.cache_total.write,
                "other": self.cache_total.other,
                "buckets": cache_buckets,
            }
        })
    }
}

fn round1(value: f64) -> f64 {
    (value * 10.0).round() / 10.0
}

fn percentile(sorted: &[f64], p: f64) -> Option<f64> {
    if sorted.is_empty() {
        return None;
    }
    if sorted.len() == 1 {
        return Some(sorted[0]);
    }
    #[expect(clippy::cast_precision_loss, reason = "sample slice index")]
    let rank = p.clamp(0.0, 1.0) * ((sorted.len() - 1) as f64);
    #[expect(
        clippy::cast_possible_truncation,
        clippy::cast_sign_loss,
        reason = "bounded to 0..sorted.len()"
    )]
    let lo = rank.floor() as usize;
    let hi = (lo + 1).min(sorted.len() - 1);
    #[expect(clippy::cast_precision_loss, reason = "rank interpolation")]
    let frac = rank - (lo as f64);
    Some(sorted[lo] + (sorted[hi] - sorted[lo]) * frac)
}

/// Attach `perf` objects onto each series entry for a daily trend window.
pub(crate) fn attach_daily_perf(trend: &mut Value, dates: &[String], samples: &[PerfSample]) {
    if dates.is_empty() {
        return;
    }
    let day_index: BTreeMap<&str, usize> = dates
        .iter()
        .enumerate()
        .map(|(i, d)| (d.as_str(), i))
        .collect();
    let mut by_tool: BTreeMap<&str, SeriesAcc> = BTreeMap::new();
    let mut by_model: BTreeMap<&str, SeriesAcc> = BTreeMap::new();
    for s in samples {
        let Some(&idx) = day_index.get(s.day.as_str()) else {
            continue;
        };
        by_tool
            .entry(s.tool_key.as_str())
            .or_insert_with(|| SeriesAcc::new(dates.len()))
            .push(
                idx,
                s.speed,
                s.ttft_ms,
                s.cache_read,
                s.cache_write,
                s.input_other,
            );
        by_model
            .entry(s.model.as_str())
            .or_insert_with(|| SeriesAcc::new(dates.len()))
            .push(
                idx,
                s.speed,
                s.ttft_ms,
                s.cache_read,
                s.cache_write,
                s.input_other,
            );
    }
    attach_map(trend, "byTool", by_tool);
    attach_map(trend, "byModel", by_model);
}

/// Attach `perf` objects onto each series entry for a sub-day trend window.
pub(crate) fn attach_subday_perf(
    trend: &mut Value,
    start_ms: i64,
    bucket_ms: i64,
    count: usize,
    points: &[TimedPoint],
) {
    if count == 0 || bucket_ms <= 0 {
        return;
    }
    let mut by_tool: BTreeMap<&str, SeriesAcc> = BTreeMap::new();
    let mut by_model: BTreeMap<&str, SeriesAcc> = BTreeMap::new();
    for p in points {
        if p.time < start_ms {
            continue;
        }
        let idx = usize::try_from((p.time - start_ms) / bucket_ms).unwrap_or(count);
        if idx >= count {
            continue;
        }
        by_tool
            .entry(p.tool_key.as_str())
            .or_insert_with(|| SeriesAcc::new(count))
            .push(
                idx,
                p.speed,
                p.ttft_ms,
                p.cache_read,
                p.cache_write,
                p.input_other,
            );
        by_model
            .entry(p.model.as_str())
            .or_insert_with(|| SeriesAcc::new(count))
            .push(
                idx,
                p.speed,
                p.ttft_ms,
                p.cache_read,
                p.cache_write,
                p.input_other,
            );
    }
    attach_map(trend, "byTool", by_tool);
    attach_map(trend, "byModel", by_model);
}

fn attach_map(trend: &mut Value, field: &str, mut map: BTreeMap<&str, SeriesAcc>) {
    let Some(arr) = trend.get_mut(field).and_then(Value::as_array_mut) else {
        return;
    };
    for item in arr {
        let Some(key) = item.get("key").and_then(Value::as_str) else {
            continue;
        };
        if let Some(acc) = map.remove(key) {
            item["perf"] = acc.into_json();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn percentile_interpolates_sorted_samples() {
        let samples = vec![10.0, 20.0, 30.0, 40.0, 50.0];
        assert_eq!(percentile(&samples, 0.25), Some(20.0));
        assert_eq!(percentile(&samples, 0.50), Some(30.0));
        assert_eq!(percentile(&samples, 0.75), Some(40.0));
        assert_eq!(percentile(&samples, 0.95), Some(48.0));
        assert_eq!(percentile(&[], 0.5), None);
        assert_eq!(percentile(&[42.0], 0.95), Some(42.0));
    }
}
