use std::borrow::Cow;
use std::collections::{BTreeMap, HashMap};
use std::sync::OnceLock;

use chrono::{Datelike, TimeZone, Timelike, Utc};
use fancy_regex::Regex;
use serde::{Deserialize, Serialize};

use crate::Record;

const FALLBACK_FX: f64 = 6.67;

/// A user-defined per-million-token pricing override for a model.
#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct CustomPrice {
    pub model: String,
    pub currency: String,
    pub input: Option<f64>,
    pub output: Option<f64>,
    pub cache_hit: Option<f64>,
    pub cache_write: Option<f64>,
    pub cache_write_long: Option<f64>,
}

/// Read-only view of a built-in price catalog entry.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogEntry {
    pub id: String,
    pub currency: String,
    pub input: f64,
    pub output: f64,
    pub cache_hit: f64,
    pub cache_write: Option<f64>,
    pub cache_write_long: Option<f64>,
    pub estimated: bool,
}

/// User-supplied pricing overrides and query-time model labels.
#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct PriceSettings {
    pub fx_rate: f64,
    pub custom_prices: Vec<CustomPrice>,
    pub model_aliases: BTreeMap<String, String>,
}

impl PriceSettings {
    /// Look up a display label by its exact recorded model name.
    #[must_use]
    pub fn display_alias(&self, model: &str) -> Option<&str> {
        self.model_aliases.get(model).map(String::as_str)
    }

    /// Return the configured USD→CNY exchange rate or the built-in fallback.
    #[must_use]
    pub fn effective_fx_rate(&self) -> f64 {
        if self.fx_rate.is_finite() && self.fx_rate > 0.0 {
            self.fx_rate
        } else {
            FALLBACK_FX
        }
    }
}

/// Return all built-in catalog pricing entries in catalog order.
#[must_use]
pub fn catalog_entries() -> Vec<CatalogEntry> {
    Catalog::get()
        .source
        .rows
        .iter()
        .map(|entry| CatalogEntry {
            id: entry.row.id.clone(),
            currency: entry
                .row
                .currency
                .clone()
                .unwrap_or_else(|| "USD".to_owned()),
            input: entry.row.rates.input,
            output: entry.row.rates.output,
            cache_hit: entry.row.rates.cache_hit,
            cache_write: entry.row.rates.cache_write,
            cache_write_long: entry.row.rates.cache_write_long,
            estimated: entry.row.estimated,
        })
        .collect()
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Rates {
    input: f64,
    output: f64,
    cache_hit: f64,
    cache_write: Option<f64>,
    cache_write_long: Option<f64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PriceRow {
    id: String,
    currency: Option<String>,
    #[serde(flatten)]
    rates: Rates,
    #[serde(default)]
    estimated: bool,
    off_peak_multiplier: Option<f64>,
    long_context_threshold: Option<i64>,
    long_context_input_multiplier: Option<f64>,
    long_context_output_multiplier: Option<f64>,
}

#[derive(Debug, Deserialize)]
struct PriceEntry {
    #[serde(flatten)]
    row: PriceRow,
    patterns: Vec<String>,
}

#[derive(Debug, Deserialize)]
struct CatalogSource {
    rows: Vec<PriceEntry>,
    displays: BTreeMap<String, String>,
    #[serde(rename = "pricingKeys")]
    pricing_keys: BTreeMap<String, String>,
    holidays: Vec<String>,
}

struct Catalog {
    source: CatalogSource,
    patterns: Vec<Vec<Regex>>,
}

impl Catalog {
    fn get() -> &'static Self {
        static CATALOG: OnceLock<Catalog> = OnceLock::new();
        CATALOG.get_or_init(|| {
            let source: CatalogSource = serde_json::from_str(include_str!("../data/prices.json"))
                .expect("the checked-in price catalog must be valid JSON");
            let patterns = source
                .rows
                .iter()
                .map(|entry| {
                    entry
                        .patterns
                        .iter()
                        .map(|pattern| {
                            Regex::new(pattern).expect("the checked-in price patterns must compile")
                        })
                        .collect()
                })
                .collect();
            Self { source, patterns }
        })
    }

    fn exact_pattern(&self, model: &str) -> Option<usize> {
        self.patterns.iter().position(|patterns| {
            patterns
                .iter()
                .any(|pattern| pattern.is_match(model).unwrap_or(false))
        })
    }

    fn find_row(&self, model: &str) -> Option<(usize, bool)> {
        let model = model.trim();
        let bare = bare_model(model);
        if let Some(found) = self
            .exact_pattern(bare)
            .or_else(|| self.exact_pattern(model))
        {
            return Some((found, false));
        }
        let bare_lower = bare.to_ascii_lowercase();
        let prefix = ["sn", "sd", "sv"].into_iter().find(|prefix| {
            bare_lower
                .strip_prefix(prefix)
                .is_some_and(|tail| tail.starts_with(['-', '_', '/']))
        });
        let mut confident = prefix.is_some();
        let candidate = if confident { &bare[3..] } else { bare };
        if confident && let Some(found) = self.exact_pattern(candidate) {
            return Some((found, false));
        }
        let mut segments: Vec<_> = candidate
            .split(['-', '_', ' '])
            .filter(|part| !part.is_empty())
            .collect();
        while segments.len() > 1 {
            if segments.len() > 3
                && is_iso_date_segments(
                    segments[segments.len() - 3],
                    segments[segments.len() - 2],
                    segments[segments.len() - 1],
                )
            {
                segments.truncate(segments.len() - 3);
                confident = true;
                if let Some(found) = self.exact_pattern(&segments.join("-")) {
                    return Some((found, !confident));
                }
                continue;
            }
            let last = segments.pop()?.to_ascii_lowercase();
            if short_version(&last)
                || matches!(
                    last.as_str(),
                    "model"
                        | "router"
                        | "default"
                        | "auto"
                        | "chat"
                        | "base"
                        | "mini"
                        | "latest"
                        | "preview"
                )
            {
                break;
            }
            confident |= serving_suffix(&last);
            if let Some(found) = self.exact_pattern(&segments.join("-")) {
                return Some((found, !confident));
            }
        }
        None
    }
}

fn is_iso_date_segments(year: &str, month: &str, day: &str) -> bool {
    year.len() == 4
        && month.len() == 2
        && day.len() == 2
        && year.bytes().all(|b| b.is_ascii_digit())
        && month.parse::<u8>().is_ok_and(|m| (1..=12).contains(&m))
        && day.parse::<u8>().is_ok_and(|d| (1..=31).contains(&d))
}

fn short_version(value: &str) -> bool {
    let mut parts = value.split('.');
    let digits = |part: &str, max| {
        !part.is_empty() && part.len() <= max && part.bytes().all(|byte| byte.is_ascii_digit())
    };
    parts.next().is_some_and(|part| digits(part, 3))
        && parts.next().is_none_or(|part| digits(part, 2))
        && parts.next().is_none()
}

fn serving_suffix(value: &str) -> bool {
    value.strip_suffix(['k', 'm']).map_or_else(
        || matches!(value.len(), 4 | 8) && value.bytes().all(|byte| byte.is_ascii_digit()),
        |digits| {
            !digits.is_empty()
                && digits.len() <= 4
                && digits.bytes().all(|byte| byte.is_ascii_digit())
        },
    )
}

/// Resolve display aliases without changing the recorded model name.
#[must_use]
pub fn model_display(model: &str) -> String {
    let model = model.trim();
    let key = model_key(model);
    let bare = bare_model(&key);
    let displays = &Catalog::get().source.displays;
    displays
        .get(bare)
        .or_else(|| displays.get(key.as_ref()))
        .map_or_else(|| model.to_owned(), Clone::clone)
}

/// Return the canonical pricing alias, if the legacy model catalog defines one.
#[must_use]
pub fn model_pricing_key(model: &str) -> Option<&'static str> {
    let key = model_key(model);
    let aliases = &Catalog::get().source.pricing_keys;
    if let Some(value) = aliases
        .get(bare_model(&key))
        .or_else(|| aliases.get(key.as_ref()))
    {
        return Some(value);
    }

    let mut variant = bare_model(&key);
    while let Some(candidate) = model_variant(variant) {
        if let Some(value) = aliases.get(candidate) {
            return Some(value);
        }
        variant = candidate;
    }
    None
}

fn model_key(model: &str) -> Cow<'_, str> {
    let model = model.trim();
    if model.bytes().any(|b| b.is_ascii_uppercase()) {
        Cow::Owned(model.to_ascii_lowercase())
    } else {
        Cow::Borrowed(model)
    }
}

fn bare_model(key: &str) -> &str {
    key.rsplit_once('/')
        .or_else(|| key.rsplit_once(':'))
        .map_or(key, |(_, bare)| bare)
}

fn model_variant(key: &str) -> Option<&str> {
    let mut candidate = key;
    if let Some((prefix, model)) = candidate.split_once(['-', '_', '/']) {
        if matches!(prefix, "sn" | "sd" | "sv") {
            candidate = model;
        }
    }
    if let Some((model, suffix)) = candidate.rsplit_once(['-', '_']) {
        if let Some(digits) = suffix.strip_suffix('k') {
            if matches!(digits.len(), 3 | 4) && digits.bytes().all(|b| b.is_ascii_digit()) {
                candidate = model;
            }
        }
    }
    if let Some((model, suffix)) = candidate.rsplit_once(['-', '_']) {
        if suffix.len() == 4 && suffix.bytes().all(|b| b.is_ascii_digit()) {
            candidate = model;
        }
    }
    (!candidate.is_empty() && candidate.len() < key.len()).then_some(candidate)
}

/// Query-time price for one record.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Quote {
    pub cost_cny: f64,
    pub cache_saved_cny: f64,
    pub price_id: String,
    pub cost_estimated: bool,
    /// Requests in this record whose model has no price. Their cost is not in
    /// `cost_cny`: it is zero for them because nothing was counted.
    pub unpriced_requests: i64,
}

/// Resolves current rates and caches model matches within a query.
pub struct Pricer<'a> {
    settings: &'a PriceSettings,
    matches: HashMap<String, Option<(usize, bool)>>,
}

impl<'a> Pricer<'a> {
    /// Start a pricing pass with one settings snapshot.
    #[must_use]
    pub fn new(settings: &'a PriceSettings) -> Self {
        Self {
            settings,
            matches: HashMap::new(),
        }
    }

    fn matched_row(&mut self, model: &str) -> Option<(&'static PriceRow, bool)> {
        let catalog = Catalog::get();
        let matched = self.matches.get(model).copied().unwrap_or_else(|| {
            let matched = catalog.find_row(model);
            self.matches.insert(model.to_owned(), matched);
            matched
        });
        matched.map(|(index, guessed)| (&catalog.source.rows[index].row, guessed))
    }

    /// Classify one request for aggregation before resolving prices or overrides.
    #[must_use]
    pub fn rate_key(&mut self, record: &Record) -> &'static str {
        self.matched_row(&record.model_resolved)
            .map_or("std", |(row, _)| classify(row, record).0)
    }

    /// Price the record in CNY without modifying its stored token counts.
    pub fn quote(&mut self, record: &Record) -> Quote {
        let model = &record.model_resolved;
        let Some((row, guessed)) = self.matched_row(model) else {
            return self.uncatalogued(model, record);
        };
        let (key, guessed_time) = record.rate_key.as_deref().map_or_else(
            || classify(row, record),
            |key| {
                (
                    key,
                    key == "peak" && record.time <= 0 && row.off_peak_multiplier.is_some(),
                )
            },
        );
        let (input_mult, output_mult) = match key {
            "long" => (
                row.long_context_input_multiplier.unwrap_or(2.0),
                row.long_context_output_multiplier.unwrap_or(1.5),
            ),
            "off" => {
                let multiplier = row.off_peak_multiplier.unwrap_or(0.5);
                (multiplier, multiplier)
            }
            _ => (1.0, 1.0),
        };
        let fx = self.fx();
        let conversion = if row.currency.as_deref() == Some("USD") {
            fx
        } else {
            1.0
        };
        let input_factor = input_mult * conversion;
        let mut rates = Rates {
            input: row.rates.input * input_factor,
            output: row.rates.output * output_mult * conversion,
            cache_hit: row.rates.cache_hit * input_factor,
            cache_write: row.rates.cache_write.map(|rate| rate * input_factor),
            cache_write_long: row.rates.cache_write_long.map(|rate| rate * input_factor),
        };
        let mut estimated = row.estimated || guessed || guessed_time;
        let mut price_id = row.id.clone();
        if let Some(custom) = best_custom(model, &self.settings.custom_prices) {
            let factor = if custom.currency == "USD" { fx } else { 1.0 };
            let input = positive(custom.input);
            let output = positive(custom.output);
            let cache_hit = positive(custom.cache_hit);
            estimated &= input.is_none() || output.is_none() || cache_hit.is_none();
            rates.input = input.map_or(rates.input, |rate| rate * factor);
            rates.output = output.map_or(rates.output, |rate| rate * factor);
            rates.cache_hit = cache_hit.map_or(rates.cache_hit, |rate| rate * factor);
            rates.cache_write = positive(custom.cache_write)
                .map(|rate| rate * factor)
                .or(rates.cache_write);
            rates.cache_write_long = positive(custom.cache_write_long)
                .map(|rate| rate * factor)
                .or(rates.cache_write_long);
            price_id = format!("custom:{}", custom.model);
        }
        cost(record, &rates, price_id, estimated)
    }

    /// The configured USD → CNY rate, or the built-in one.
    fn fx(&self) -> f64 {
        let fx = self.settings.fx_rate;
        if fx.is_finite() && fx > 0.0 {
            fx
        } else {
            FALLBACK_FX
        }
    }

    /// Price a model that no catalog row matches. Only a custom price that
    /// states the input, output and cache-hit rates can price it. Anything
    /// else leaves the record unpriced: no price is guessed for it.
    fn uncatalogued(&self, model: &str, record: &Record) -> Quote {
        let unpriced = |unpriced_requests| Quote {
            cost_cny: 0.0,
            cache_saved_cny: 0.0,
            price_id: String::new(),
            cost_estimated: false,
            unpriced_requests,
        };
        // A request paid in credits has no money cost to miss.
        if record.metadata.credits > 0.0 {
            return unpriced(0);
        }
        let complete = |rate: Option<f64>| positive(rate).is_some();
        let Some(custom) = best_custom(model, &self.settings.custom_prices).filter(|custom| {
            complete(custom.input) && complete(custom.output) && complete(custom.cache_hit)
        }) else {
            // A record that states no request count still stands for one request.
            return unpriced(record.requests.max(1));
        };
        let factor = if custom.currency == "USD" {
            self.fx()
        } else {
            1.0
        };
        let rate = |value: Option<f64>| positive(value).map_or(0.0, |rate| rate * factor);
        let input = rate(custom.input);
        let rates = Rates {
            input,
            output: rate(custom.output),
            cache_hit: rate(custom.cache_hit),
            // Without a write rate, writes cost what input costs, as in a catalog row.
            cache_write: Some(positive(custom.cache_write).map_or(input, |rate| rate * factor)),
            cache_write_long: positive(custom.cache_write_long).map(|rate| rate * factor),
        };
        let price_id = format!("custom:{}", custom.model);
        Quote {
            unpriced_requests: 0,
            ..cost(record, &rates, price_id, false)
        }
    }
}

fn positive(value: Option<f64>) -> Option<f64> {
    value.filter(|value| value.is_finite() && *value >= 0.0)
}

fn best_custom<'a>(model: &str, prices: &'a [CustomPrice]) -> Option<&'a CustomPrice> {
    let model = model.to_lowercase();
    prices
        .iter()
        .rev()
        .filter(|price| !price.model.is_empty() && model.contains(&price.model.to_lowercase()))
        .max_by_key(|price| price.model.len())
}

fn classify(row: &PriceRow, record: &Record) -> (&'static str, bool) {
    let tokens = record.tokens;
    let all_input = tokens
        .input_other
        .saturating_add(tokens.input_cache_read)
        .saturating_add(tokens.input_cache_creation);
    if row
        .long_context_threshold
        .is_some_and(|threshold| all_input > threshold)
    {
        return ("long", false);
    }
    if row.off_peak_multiplier.is_some() {
        let Some(date) = Utc
            .timestamp_millis_opt(record.time.saturating_add(8 * 3_600_000))
            .single()
            .filter(|_| record.time > 0)
        else {
            return ("peak", true);
        };
        let peak = date.weekday().number_from_monday() <= 5
            && ((9..12).contains(&date.hour()) || (14..18).contains(&date.hour()))
            && !Catalog::get()
                .source
                .holidays
                .contains(&date.format("%Y-%m-%d").to_string());
        return (if peak { "peak" } else { "off" }, false);
    }
    ("std", false)
}

// SQLite and the old Node ledger represent prices as binary floating point.
#[expect(
    clippy::cast_precision_loss,
    reason = "matches the Node numeric pricing representation"
)]
fn cost(record: &Record, rates: &Rates, price_id: String, mut estimated: bool) -> Quote {
    let tokens = record.tokens;
    let short = record.cache_creation_short.unwrap_or(0);
    let long = record.cache_creation_long.unwrap_or(0);
    let untyped = tokens
        .input_cache_creation
        .saturating_sub(short)
        .saturating_sub(long)
        .max(0);
    let short_rate = rates.cache_write.unwrap_or(rates.input);
    let long_rate = rates.cache_write_long.unwrap_or(short_rate);
    estimated |= rates.cache_write_long.is_some() && untyped > 0;
    let creation = (short as f64 * short_rate
        + long as f64 * long_rate
        + untyped as f64 * f64::midpoint(short_rate, long_rate))
        / 1e6;
    let cost_cny = tokens.input_other as f64 / 1e6 * rates.input
        + tokens.input_cache_read as f64 / 1e6 * rates.cache_hit
        + creation
        + tokens.output as f64 / 1e6 * rates.output;
    let cache_saved_cny = if record.metadata.credits > 0.0 || rates.input <= rates.cache_hit {
        0.0
    } else {
        tokens.input_cache_read as f64 / 1e6 * (rates.input - rates.cache_hit)
    };
    Quote {
        cost_cny: if record.metadata.credits > 0.0 {
            0.0
        } else {
            cost_cny
        },
        cache_saved_cny,
        price_id,
        cost_estimated: estimated || record.metadata.cost_estimated,
        unpriced_requests: 0,
    }
}

#[cfg(test)]
mod tests {
    use super::PriceSettings;

    #[test]
    fn model_aliases_match_only_the_exact_raw_model() {
        let settings: PriceSettings =
            serde_json::from_str(r#"{"modelAliases":{"Model-V2":"Friendly Label"}}"#)
                .expect("valid price settings");
        assert_eq!(settings.display_alias("Model-V2"), Some("Friendly Label"));
        assert_eq!(settings.display_alias("model-v2"), None);
        assert_eq!(settings.display_alias("Model"), None);
    }

    #[test]
    fn gpt_6_3_astra_catalog_entry_and_long_context_pricing() {
        let entry = super::catalog_entries()
            .into_iter()
            .find(|e| e.id == "gpt-6.3-astra")
            .expect("gpt-6.3-astra must exist in built-in catalog");
        assert_eq!(entry.currency, "USD");
        assert!((entry.input - 8.0).abs() < 1e-9);
        assert!((entry.output - 40.0).abs() < 1e-9);
        assert!((entry.cache_hit - 0.4).abs() < 1e-9);
        assert_eq!(entry.cache_write, Some(10.0));
        assert_eq!(entry.cache_write_long, Some(20.0));
        assert!(!entry.estimated);

        let settings = PriceSettings {
            fx_rate: 1.0,
            ..PriceSettings::default()
        };
        let mut pricer = super::Pricer::new(&settings);
        let std_rec = crate::Record {
            tool: crate::Tool::Codex,
            time: 0,
            day: "2026-12-14".to_owned(),
            model: "gpt-6.3-astra".to_owned(),
            model_display: "gpt-6.3-astra".to_owned(),
            model_resolved: "gpt-6.3-astra".to_owned(),
            workspace_key: String::new(),
            workspace_name: String::new(),
            session: None,
            native_id: None,
            tokens: crate::Tokens {
                input_other: 100_000,
                input_cache_read: 100_000,
                output: 10_000,
                ..crate::Tokens::default()
            },
            cache_creation_short: None,
            cache_creation_long: None,
            requests: 1,
            metadata: crate::RecordMetadata::default(),
            rate_key: None,
        };
        let std_quote = pricer.quote(&std_rec);
        assert_eq!(std_quote.price_id, "gpt-6.3-astra");
        // 0.1M * 8 + 0.1M * 0.4 + 0.01M * 40 = 0.8 + 0.04 + 0.4 = 1.24 USD
        assert!((std_quote.cost_cny - 1.24).abs() < 1e-6);

        let long_rec = crate::Record {
            tokens: crate::Tokens {
                input_other: 200_000,
                input_cache_read: 100_000, // total input 300k > 272k
                output: 10_000,
                ..crate::Tokens::default()
            },
            ..std_rec
        };
        let long_quote = pricer.quote(&long_rec);
        assert_eq!(long_quote.price_id, "gpt-6.3-astra");
        // 0.2M * 16 + 0.1M * 0.8 + 0.01M * 60 = 3.2 + 0.08 + 0.6 = 3.88 USD
        assert!((long_quote.cost_cny - 3.88).abs() < 1e-6);
    }

    fn request(model: &str) -> crate::Record {
        crate::Record {
            tool: crate::Tool::Codex,
            time: 0,
            day: "2026-12-14".to_owned(),
            model: model.to_owned(),
            model_display: model.to_owned(),
            model_resolved: model.to_owned(),
            workspace_key: String::new(),
            workspace_name: String::new(),
            session: None,
            native_id: None,
            tokens: crate::Tokens {
                input_other: 100_000,
                input_cache_read: 100_000,
                output: 10_000,
                ..crate::Tokens::default()
            },
            cache_creation_short: None,
            cache_creation_long: None,
            requests: 1,
            metadata: crate::RecordMetadata::default(),
            rate_key: None,
        }
    }

    #[test]
    fn a_model_outside_the_catalog_is_unpriced_unless_a_custom_price_is_complete() {
        let custom = |model: &str, cache_hit: Option<f64>| super::CustomPrice {
            model: model.to_owned(),
            currency: "USD".to_owned(),
            input: Some(2.0),
            output: Some(10.0),
            cache_hit,
            cache_write: None,
            cache_write_long: None,
        };
        let settings = PriceSettings {
            fx_rate: 2.0,
            custom_prices: vec![
                custom("partial-proxy", None),
                custom("priced-proxy", Some(0.2)),
            ],
            ..PriceSettings::default()
        };
        let mut pricer = super::Pricer::new(&settings);

        // No price is guessed: the record says so instead of borrowing a rate.
        let absent = pricer.quote(&request("no-such-model"));
        assert_eq!(absent.unpriced_requests, 1);
        assert_eq!(absent.cost_cny, 0.0);
        assert_eq!(absent.cache_saved_cny, 0.0);
        assert_eq!(absent.price_id, "");
        assert!(!absent.cost_estimated);

        // A custom price without a cache-hit rate has nothing to fall back to.
        let incomplete = pricer.quote(&request("partial-proxy"));
        assert_eq!(incomplete.unpriced_requests, 1);

        let complete = pricer.quote(&request("priced-proxy"));
        assert_eq!(complete.unpriced_requests, 0);
        assert_eq!(complete.price_id, "custom:priced-proxy");
        assert!(!complete.cost_estimated);
        // (0.1M * 2 + 0.1M * 0.2 + 0.01M * 10) USD = 0.32 USD, at 2 CNY to the dollar.
        assert!((complete.cost_cny - 0.64).abs() < 1e-9);
        // 0.1M * (2 - 0.2) USD = 0.18 USD of cache savings.
        assert!((complete.cache_saved_cny - 0.36).abs() < 1e-9);
    }

    #[test]
    fn a_request_paid_in_credits_has_no_price_to_miss() {
        let settings = PriceSettings::default();
        let mut pricer = super::Pricer::new(&settings);
        let mut record = request("no-such-model");
        record.metadata.credits = 3.0;
        let quote = pricer.quote(&record);
        assert_eq!(quote.unpriced_requests, 0);
        assert_eq!(quote.cost_cny, 0.0);
    }

    #[test]
    fn gemini_4_helium_catalog_entry_matches_official_pricing() {
        let settings = PriceSettings {
            fx_rate: 1.0,
            ..PriceSettings::default()
        };
        let mut pricer = super::Pricer::new(&settings);
        for alias in ["gemini-helium", "gemini-4-helium", "gemini-4-helium-eap"] {
            let quote = pricer.quote(&request(alias));
            assert_eq!(quote.price_id, "gemini-4-helium", "{alias}");
            assert!(!quote.cost_estimated, "{alias}");
            assert_eq!(quote.unpriced_requests, 0, "{alias}");
            // 0.1M * 1.5 + 0.1M * 0.075 + 0.01M * 7.5 = 0.2325 USD
            assert!((quote.cost_cny - 0.2325).abs() < 1e-9, "{alias}");
        }
    }

    #[test]
    fn gemini_4_hydrogen_and_neon_match_shorthand_aliases_without_4() {
        let settings = PriceSettings {
            fx_rate: 1.0,
            ..PriceSettings::default()
        };
        let mut pricer = super::Pricer::new(&settings);
        for (alias, expected_id, expected_cost) in [
            ("gemini-hydrogen", "gemini-4-hydrogen", 0.2325),
            ("gemini-4-hydrogen", "gemini-4-hydrogen", 0.2325),
            ("gemini-neon", "gemini-4-neon", 0.465),
            ("gemini-4-neon", "gemini-4-neon", 0.465),
        ] {
            let quote = pricer.quote(&request(alias));
            assert_eq!(quote.price_id, expected_id, "{alias}");
            assert!(!quote.cost_estimated, "{alias}");
            assert_eq!(quote.unpriced_requests, 0, "{alias}");
            assert!((quote.cost_cny - expected_cost).abs() < 1e-9, "{alias}");
        }
    }

    #[test]
    fn dated_prefixed_and_gpt5_variant_models_price_accurately() {
        let settings = PriceSettings {
            fx_rate: 1.0,
            ..PriceSettings::default()
        };
        let mut pricer = super::Pricer::new(&settings);

        for (model, expected_id, expected_estimated) in [
            ("gpt-4.1-2025-04-14", "gpt-4.1", false),
            ("o3-2025-04-16", "o3", false),
            ("gpt-5.4-2026-03-05", "gpt-5.4", false),
            ("gpt-5.5-2026-06-01", "gpt-5.5", false),
            ("gpt-5.4-high", "gpt-5.4", true),
            ("gpt-5.2-codex-high", "gpt-5.3-codex", true),
            ("sn-gpt-5.4", "gpt-5.4", false),
            ("sn-gpt-4.1", "gpt-4.1", false),
            ("sn-glm-5.3", "glm-5.3", false),
            ("openrouter:gpt-4.1", "gpt-4.1", false),
            ("gpt-5-2025-08-07", "gpt-5", false),
        ] {
            let quote = pricer.quote(&request(model));
            assert_eq!(quote.price_id, expected_id, "{model}");
            assert_eq!(quote.unpriced_requests, 0, "{model}");
            assert_eq!(quote.cost_estimated, expected_estimated, "{model}");
        }

        assert_eq!(
            super::model_pricing_key("vendor/sn-gfmodel-1017-512k"),
            Some("glm-5.3-flash")
        );
    }

    #[test]
    fn custom_input_override_propagates_to_unspecified_cache_write() {
        let settings = PriceSettings {
            fx_rate: 1.0,
            custom_prices: vec![super::CustomPrice {
                model: "gpt-5.4".to_owned(),
                currency: "USD".to_owned(),
                input: Some(10.0),
                output: None,
                cache_hit: None,
                cache_write: None,
                cache_write_long: None,
            }],
            ..PriceSettings::default()
        };
        let mut pricer = super::Pricer::new(&settings);
        let mut rec = request("gpt-5.4");
        rec.tokens = crate::Tokens {
            input_other: 0,
            input_cache_read: 0,
            input_cache_creation: 1_000_000,
            output: 0,
        };
        let quote = pricer.quote(&rec);
        assert_eq!(quote.price_id, "custom:gpt-5.4");
        assert!((quote.cost_cny - 10.0).abs() < 1e-9);
    }
}
