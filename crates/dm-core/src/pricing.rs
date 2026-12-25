use std::borrow::Cow;
use std::collections::{BTreeMap, HashMap};
use std::sync::OnceLock;

use chrono::{Datelike, TimeZone, Timelike, Utc};
use fancy_regex::Regex;
use serde::{Deserialize, Serialize};

use crate::Record;

const FALLBACK_FX: f64 = 6.67;
const MAX_MODEL_LEN: usize = 256;
const MAX_MODIFIER_PASSES: usize = 6;

const BEDROCK_REGIONS: &[&str] = &["us.", "eu.", "apac.", "global.", "us-gov."];
const BEDROCK_VENDORS: &[&str] = &[
    "anthropic.",
    "amazon.",
    "meta.",
    "deepseek.",
    "google.",
    "mistral.",
    "cohere.",
    "ai21.",
];
const OPENROUTER_ESTIMATED_ROUTING_TAGS: &[&str] = &["nitro", "floor", "exacto", "online"];
const OPENROUTER_DISTINCT_VARIANT_TAGS: &[&str] = &["extended", "batch"];
const PROVIDER_COLON_PREFIXES: &[&str] = &[
    "openrouter",
    "openai",
    "anthropic",
    "google",
    "vertex",
    "vertex-ai",
    "vertex_ai",
    "bedrock",
    "azure",
    "azure-openai",
    "azure_openai",
    "moonshot",
    "kimi",
    "deepseek",
    "zhipu",
    "glm",
    "qwen",
    "dashscope",
    "alibaba",
    "minimax",
    "xai",
    "grok",
    "meta",
    "mistral",
    "cohere",
    "perplexity",
    "together",
    "fireworks",
    "groq",
    "cerebras",
    "nvidia",
    "ollama",
    "litellm",
    "kettu-provider",
];
const SAFE_EFFORT_SUFFIXES: &[&str] = &["minimal", "low", "medium", "high", "xhigh"];
const SAFE_DISPLAY_EFFORTS: &[&str] = &[
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
    "thinking",
    "orchestrator",
    "worker",
];
const PROXY_PREFIXES: &[&str] = &["sn", "sd", "sv"];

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

    /// Resolve a user display alias with precedence: raw model → resolved model → canonical identity.
    #[must_use]
    pub fn display_alias_for<'a>(&'a self, raw: &str, resolved: &str) -> Option<&'a str> {
        self.display_alias(raw)
            .or_else(|| self.display_alias(resolved))
            .or_else(|| {
                canonical_model_id(resolved)
                    .or_else(|| canonical_model_id(raw))
                    .and_then(|canonical| self.display_alias(canonical))
            })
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
    #[serde(default)]
    aliases: Vec<String>,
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MatchConfidence {
    Exact,
    Estimated,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct PriceMatch {
    row: usize,
    confidence: MatchConfidence,
}

#[derive(Debug, Clone)]
struct ParsedModel {
    normalized_full: String,
    stripped_name: String,
    is_free_variant: bool,
    routing_estimated: bool,
}

struct Catalog {
    source: CatalogSource,
    patterns: Vec<Vec<Regex>>,
    /// O(1) lookup from normalized canonical ID or explicit alias to catalog row index.
    exact_rows: HashMap<String, usize>,
    /// Normalized identity aliases (canonical ID + explicit `aliases`) to canonical `row.id`.
    /// Only rows declaring explicit `aliases` participate in query-time identity merging.
    identity_aliases: HashMap<String, String>,
    /// Canonical `row.id` → all registered identity keys (canonical + aliases + displays).
    identity_groups: HashMap<String, Vec<String>>,
    /// Normalized `pricingKeys` routing codes → target pricing key (pricing only, not identity).
    pricing_key_map: HashMap<String, String>,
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

            let mut exact_rows = HashMap::new();
            let mut identity_aliases = HashMap::new();
            let mut identity_groups: HashMap<String, Vec<String>> = HashMap::new();

            for (index, entry) in source.rows.iter().enumerate() {
                let canonical_key = normalize_segment_key(&entry.row.id);
                let prev = exact_rows.insert(canonical_key.clone(), index);
                assert!(
                    prev.is_none(),
                    "duplicate canonical price row id in prices.json: {}",
                    entry.row.id
                );

                if !entry.aliases.is_empty() {
                    let canonical_id = entry.row.id.clone();
                    let group = identity_groups
                        .entry(canonical_id.clone())
                        .or_insert_with(|| vec![canonical_id.clone()]);
                    identity_aliases.insert(canonical_key, canonical_id.clone());
                    for alias in &entry.aliases {
                        let norm_alias = normalize_segment_key(alias);
                        assert!(
                            !norm_alias.is_empty(),
                            "empty alias for {} in prices.json",
                            entry.row.id
                        );
                        if let Some(prev_idx) = exact_rows.insert(norm_alias.clone(), index) {
                            assert_eq!(
                                prev_idx, index,
                                "conflicting alias '{alias}' in prices.json for {}",
                                entry.row.id
                            );
                        }
                        if let Some(prev_id) =
                            identity_aliases.insert(norm_alias.clone(), canonical_id.clone())
                        {
                            assert_eq!(
                                prev_id, canonical_id,
                                "conflicting identity alias '{alias}' in prices.json"
                            );
                        }
                        if !group.iter().any(|item| item == &norm_alias) {
                            group.push(norm_alias);
                        }
                    }
                    if let Some(display) = source.displays.get(&canonical_id) {
                        if !group.iter().any(|item| item == display) {
                            group.push(display.clone());
                        }
                    }
                }
            }

            let mut pricing_key_map = HashMap::new();
            for (raw_key, target) in &source.pricing_keys {
                let norm_key = normalize_segment_key(raw_key);
                let norm_target = normalize_segment_key(target);
                assert!(
                    exact_rows.contains_key(&norm_target),
                    "pricingKeys entry '{raw_key}' points to unknown catalog row '{target}'"
                );
                pricing_key_map.insert(norm_key, target.clone());
            }

            Self {
                source,
                patterns,
                exact_rows,
                identity_aliases,
                identity_groups,
                pricing_key_map,
            }
        })
    }

    /// Match a normalized candidate against O(1) exact/alias/pricing-key index first,
    /// then against full-string anchored catalog regexes.
    fn match_exact_or_anchored(&self, candidate: &str) -> Option<usize> {
        if candidate.is_empty() {
            return None;
        }
        if let Some(&idx) = self.exact_rows.get(candidate) {
            return Some(idx);
        }
        if let Some(target) = self.pricing_key_map.get(candidate) {
            let target_norm = normalize_segment_key(target);
            if let Some(&idx) = self.exact_rows.get(&target_norm) {
                return Some(idx);
            }
        }
        self.full_pattern_match(candidate)
    }

    fn full_pattern_match(&self, candidate: &str) -> Option<usize> {
        self.patterns.iter().position(|patterns| {
            patterns.iter().any(|pattern| {
                pattern
                    .find(candidate)
                    .ok()
                    .flatten()
                    .is_some_and(|m| m.start() == 0 && m.end() == candidate.len())
            })
        })
    }

    /// Multi-stage deterministic model-to-catalog resolver:
    /// 1. Lexical normalization & platform routing adapter (`OpenRouter` / Bedrock / Vertex / proxy).
    /// 2. Guard against `:free` / `-free` variants inheriting paid prices.
    /// 3. O(1) exact & alias `HashMap` lookup (+ full-string anchored regex fallback).
    /// 4. Allowlisted safe-modifier stripping (dates, context sizes, explicit effort, thinking/eap)
    ///    without ever dropping model tier/family/version tokens.
    fn resolve_price(&self, model: &str) -> Option<PriceMatch> {
        let trimmed = model.trim();
        if trimmed.is_empty() || trimmed.len() > MAX_MODEL_LEN {
            return None;
        }
        let parsed = parse_model(trimmed);
        if parsed.is_free_variant {
            // Free routing variants never silently inherit paid catalog rates;
            // only an explicit catalog row or custom price for the free key matches.
            let direct = self
                .exact_rows
                .get(&parsed.stripped_name)
                .or_else(|| self.exact_rows.get(&parsed.normalized_full))
                .copied();
            return direct.map(|row| PriceMatch {
                row,
                confidence: MatchConfidence::Exact,
            });
        }

        let base_confidence = if parsed.routing_estimated {
            MatchConfidence::Estimated
        } else {
            MatchConfidence::Exact
        };

        // Stage 3: direct full-string match on stripped name or full normalized key.
        if let Some(row) = self
            .match_exact_or_anchored(&parsed.stripped_name)
            .or_else(|| self.match_exact_or_anchored(&parsed.normalized_full))
            .or_else(|| self.full_pattern_match(trimmed))
        {
            return Some(PriceMatch {
                row,
                confidence: base_confidence,
            });
        }

        // Stage 4: iteratively strip strictly allowlisted non-identity modifiers.
        for candidate in safe_modifier_candidates(&parsed.stripped_name) {
            if let Some(row) = self.match_exact_or_anchored(&candidate) {
                return Some(PriceMatch {
                    row,
                    confidence: base_confidence,
                });
            }
        }
        None
    }

    /// Resolve a model string to its explicit canonical identity (only for rows with `aliases`).
    fn resolve_canonical_identity(&self, model: &str) -> Option<&'static str> {
        let trimmed = model.trim();
        if trimmed.is_empty() || trimmed.len() > MAX_MODEL_LEN {
            return None;
        }
        let parsed = parse_model(trimmed);
        if parsed.is_free_variant {
            return None;
        }
        if let Some(id) = self
            .identity_aliases
            .get(&parsed.stripped_name)
            .or_else(|| self.identity_aliases.get(&parsed.normalized_full))
        {
            return Some(self.static_row_id(id));
        }
        for candidate in safe_modifier_candidates(&parsed.stripped_name) {
            if let Some(id) = self.identity_aliases.get(&candidate) {
                return Some(self.static_row_id(id));
            }
        }
        None
    }

    fn static_row_id(&self, id: &str) -> &'static str {
        let idx = self.exact_rows[&normalize_segment_key(id)];
        Catalog::get().source.rows[idx].row.id.as_str()
    }
}

/// Normalize whitespace, underscores, and repeated hyphens into a canonical ASCII lowercase token.
fn normalize_segment_key(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut last_dash = false;
    for ch in raw.trim().chars() {
        let mapped = match ch {
            ' ' | '_' | '\t' => '-',
            c => c.to_ascii_lowercase(),
        };
        if mapped == '-' {
            if !last_dash && !out.is_empty() {
                out.push('-');
                last_dash = true;
            }
        } else {
            out.push(mapped);
            last_dash = false;
        }
    }
    while out.ends_with('-') {
        out.pop();
    }
    out
}

/// Stage 1 & 2: lexical normalization plus platform routing prefix/suffix adapters.
fn parse_model(raw: &str) -> ParsedModel {
    let normalized_full = normalize_segment_key(raw);
    let mut work = raw.trim().to_ascii_lowercase();
    let mut is_free_variant = false;
    let mut routing_estimated = false;

    // Unwrap wrapper forms like `orchestrator (neon)` or `worker (gemini 4 neon)`.
    if let Some(inner) = unwrap_role_parens(&work) {
        work = inner.to_owned();
    }
    // Strip trailing display effort parentheses like `gemini neon (high)` or `(thinking)`.
    while let Some(prefix) = strip_trailing_effort_parens(&work) {
        work = prefix.to_owned();
    }
    // Strip bare surrounding parentheses like `(carbon)`.
    if let Some(inner) = work.strip_prefix('(').and_then(|s| s.strip_suffix(')')) {
        let inner = inner.trim();
        if !inner.is_empty() && !inner.contains(['(', ')']) {
            work = inner.to_owned();
        }
    }

    // Strip bracket context marker like `claude-opus-5-5[1m]` or `[200k]`.
    if let Some(prefix) = strip_bracket_context_suffix(&work) {
        work = prefix.to_owned();
    }

    // Strip Vertex revision suffix like `@20260101`, `@default`, `@001`.
    if let Some(prefix) = strip_vertex_revision(&work) {
        work = prefix.to_owned();
    }

    // Handle OpenRouter / Bedrock colon suffixes BEFORE splitting routing prefixes.
    if let Some((left, tag)) = work.rsplit_once(':') {
        let tag = tag.trim();
        if !left.is_empty() && !tag.is_empty() && !tag.contains('/') {
            if tag == "free" {
                is_free_variant = true;
            } else if OPENROUTER_ESTIMATED_ROUTING_TAGS.contains(&tag) {
                routing_estimated = true;
                work = left.trim().to_owned();
            } else if tag == "thinking" {
                work = left.trim().to_owned();
            } else if is_bedrock_revision_colon(left, tag) {
                work = strip_bedrock_version_v(left).to_owned();
            } else if !OPENROUTER_DISTINCT_VARIANT_TAGS.contains(&tag)
                && !left.contains('/')
                && PROVIDER_COLON_PREFIXES.contains(&left.trim())
            {
                // Strip only known provider namespace prefixes like `openrouter:gpt-4.1` so
                // arbitrary labels such as `vendor:carbon` or `custom:o3` never hijack pricing.
                work = tag.to_owned();
            }
        }
    }

    // Strip slash-delimited routing/provider namespaces (e.g. `openrouter/anthropic/...`,
    // `kettu-provider:tokenrouter/deepseek/...`, `vertex_ai/...`, `bedrock/...`).
    if let Some((_, tail)) = work.rsplit_once('/') {
        let tail = tail.trim();
        if !tail.is_empty() {
            work = tail.to_owned();
        }
    }

    // Re-check bracket/Vertex/colon suffixes after slash stripping in case of nested paths.
    if let Some(prefix) = strip_bracket_context_suffix(&work) {
        work = prefix.to_owned();
    }
    if let Some(prefix) = strip_vertex_revision(&work) {
        work = prefix.to_owned();
    }

    // Strip Bedrock region & vendor dotted prefixes (`us.anthropic.claude-sonnet-5`).
    for region in BEDROCK_REGIONS {
        if let Some(rest) = work.strip_prefix(region) {
            work = rest.to_owned();
            break;
        }
    }
    for vendor in BEDROCK_VENDORS {
        if let Some(rest) = work.strip_prefix(vendor) {
            work = rest.to_owned();
            break;
        }
    }

    // Normalize whitespace/underscores/hyphens.
    let mut stripped = normalize_segment_key(&work);

    // Strip known domestic proxy prefixes (`sn-`, `sd-`, `sv-`).
    for prefix in PROXY_PREFIXES {
        if let Some(rest) = stripped.strip_prefix(prefix) {
            if let Some(after) = rest.strip_prefix('-') {
                if !after.is_empty() {
                    stripped = after.to_owned();
                    break;
                }
            }
        }
    }

    // Check trailing `-free` suffix (e.g. `deepseek-v4.1-flash-1214-free`).
    if stripped.ends_with("-free") {
        is_free_variant = true;
    }

    ParsedModel {
        normalized_full,
        stripped_name: stripped,
        is_free_variant,
        routing_estimated,
    }
}

fn unwrap_role_parens(value: &str) -> Option<&str> {
    let rest = value
        .strip_prefix("orchestrator")
        .or_else(|| value.strip_prefix("worker"))?
        .trim_start();
    let inner = rest.strip_prefix('(')?.strip_suffix(')')?.trim();
    (!inner.is_empty() && !inner.contains(['(', ')'])).then_some(inner)
}

fn strip_trailing_effort_parens(value: &str) -> Option<&str> {
    let trimmed = value.trim_end();
    let body = trimmed.strip_suffix(')')?;
    let (prefix, inner) = body.rsplit_once('(')?;
    let inner = inner.trim();
    let prefix = prefix.trim_end();
    (!prefix.is_empty() && SAFE_DISPLAY_EFFORTS.contains(&inner)).then_some(prefix)
}

fn strip_bracket_context_suffix(value: &str) -> Option<&str> {
    let body = value.strip_suffix(']')?;
    let (prefix, inner) = body.rsplit_once('[')?;
    let prefix = prefix.trim_end();
    (!prefix.is_empty() && is_context_size_token(inner.trim())).then_some(prefix)
}

fn strip_vertex_revision(value: &str) -> Option<&str> {
    let (prefix, rev) = value.rsplit_once('@')?;
    let rev = rev.trim();
    let prefix = prefix.trim_end();
    if prefix.is_empty() || rev.is_empty() {
        return None;
    }
    let valid_rev = matches!(rev, "default" | "latest")
        || (rev.len() <= 8 && rev.bytes().all(|b| b.is_ascii_digit()))
        || is_compact_date(rev)
        || is_hyphenated_iso_date(rev);
    valid_rev.then_some(prefix)
}

fn is_bedrock_revision_colon(left: &str, tag: &str) -> bool {
    tag.len() <= 2
        && tag.bytes().all(|b| b.is_ascii_digit())
        && (left.contains("-v") || left.contains('.'))
}

fn strip_bedrock_version_v(left: &str) -> &str {
    if let Some((prefix, ver)) = left.rsplit_once("-v") {
        if !prefix.is_empty()
            && !ver.is_empty()
            && ver.len() <= 2
            && ver.bytes().all(|b| b.is_ascii_digit())
        {
            return prefix;
        }
    }
    left
}

/// Generate strictly allowlisted modifier-stripped candidates, peeling one verified
/// non-identity modifier at a time. Never strips model tiers (`mini`, `lite`, `codex`,
/// `fast`, `pro`, `max`, `plus`, `flash`, `coder`, etc.) or version numbers.
fn safe_modifier_candidates(base: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut current = base.to_owned();
    for _ in 0..MAX_MODIFIER_PASSES {
        let Some(next) = peel_one_safe_modifier(&current) else {
            break;
        };
        if next.is_empty() || next == current {
            break;
        }
        out.push(next.clone());
        current = next;
    }
    out
}

fn peel_one_safe_modifier(value: &str) -> Option<String> {
    let segments: Vec<&str> = value.split('-').filter(|s| !s.is_empty()).collect();
    if segments.len() <= 1 {
        return None;
    }

    // 1. ISO date suffix: `-YYYY-MM-DD`
    if segments.len() > 3
        && is_iso_date_segments(
            segments[segments.len() - 3],
            segments[segments.len() - 2],
            segments[segments.len() - 1],
        )
    {
        return Some(segments[..segments.len() - 3].join("-"));
    }

    // 2. Context-size + `-internal` (e.g. `-1m-internal`, `-256k-internal`)
    if segments.len() > 2
        && segments[segments.len() - 1] == "internal"
        && is_context_size_token(segments[segments.len() - 2])
    {
        return Some(segments[..segments.len() - 2].join("-"));
    }

    let last = segments[segments.len() - 1];
    let safe_single = is_compact_date(last)
        || is_mmdd_snapshot(last)
        || is_context_size_token(last)
        || SAFE_EFFORT_SUFFIXES.contains(&last)
        || matches!(last, "thinking" | "nothinking" | "reasoning" | "eap");
    if safe_single {
        return Some(segments[..segments.len() - 1].join("-"));
    }

    None
}

fn is_iso_date_segments(year: &str, month: &str, day: &str) -> bool {
    year.len() == 4
        && month.len() == 2
        && day.len() == 2
        && year
            .parse::<u16>()
            .is_ok_and(|y| (2020..=2099).contains(&y))
        && month.parse::<u8>().is_ok_and(|m| (1..=12).contains(&m))
        && day.parse::<u8>().is_ok_and(|d| (1..=31).contains(&d))
}

fn is_hyphenated_iso_date(value: &str) -> bool {
    let mut parts = value.split('-');
    let (Some(y), Some(m), Some(d), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return false;
    };
    is_iso_date_segments(y, m, d)
}

fn is_compact_date(value: &str) -> bool {
    value.len() == 8
        && value.is_ascii()
        && is_iso_date_segments(&value[0..4], &value[4..6], &value[6..8])
}

fn is_mmdd_snapshot(value: &str) -> bool {
    value.len() == 4
        && value.is_ascii()
        && value[0..2]
            .parse::<u8>()
            .is_ok_and(|m| (1..=12).contains(&m))
        && value[2..4]
            .parse::<u8>()
            .is_ok_and(|d| (1..=31).contains(&d))
}

fn is_context_size_token(value: &str) -> bool {
    if let Some(digits) = value.strip_suffix('k') {
        return matches!(digits.len(), 2..=4)
            && digits.bytes().all(|b| b.is_ascii_digit())
            && digits.parse::<u32>().is_ok_and(|n| n >= 16);
    }
    if let Some(digits) = value.strip_suffix('m') {
        return matches!(digits.len(), 1..=2)
            && digits.bytes().all(|b| b.is_ascii_digit())
            && digits.parse::<u32>().is_ok_and(|n| n >= 1);
    }
    false
}

/// Return whether the given model string directly matches a built-in catalog ID or alias
/// (before stripping ambiguous effort suffixes like `-max`).
#[must_use]
pub fn is_known_catalog_model(model: &str) -> bool {
    let trimmed = model.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_MODEL_LEN {
        return false;
    }
    let parsed = parse_model(trimmed);
    if parsed.is_free_variant {
        return false;
    }
    let catalog = Catalog::get();
    catalog
        .match_exact_or_anchored(&parsed.stripped_name)
        .or_else(|| catalog.match_exact_or_anchored(&parsed.normalized_full))
        .is_some()
}

/// Return the explicit canonical identity ID if the model belongs to a registered alias group
/// (for example `gemini-neon` / `Gemini Neon` → `Some("gemini-4-neon")`).
#[must_use]
pub fn canonical_model_id(model: &str) -> Option<&'static str> {
    Catalog::get().resolve_canonical_identity(model)
}

/// Return all registered storage/query variants that share the same explicit canonical identity
/// as `model` (always including `model` itself).
#[must_use]
pub fn model_identity_variants(model: &str) -> Vec<String> {
    let mut variants = Vec::new();
    let trimmed = model.trim();
    if !trimmed.is_empty() {
        variants.push(trimmed.to_owned());
    }
    if let Some(canonical) = canonical_model_id(trimmed) {
        if let Some(group) = Catalog::get().identity_groups.get(canonical) {
            for item in group {
                if !variants.iter().any(|v| v == item) {
                    variants.push(item.clone());
                }
                // Also include space-separated title-case equivalents (e.g. `Gemini Neon`)
                // for historical records stored before normalization.
                let spaced = item.replace('-', " ");
                if !variants.iter().any(|v| v == &spaced) {
                    variants.push(spaced);
                }
                let underscored = item.replace('-', "_");
                if !variants.iter().any(|v| v == &underscored) {
                    variants.push(underscored);
                }
            }
        }
    }
    variants
}

/// Return whether two stored model keys refer to the same model (exact match or same explicit
/// canonical identity).
#[must_use]
pub fn models_share_identity(a: &str, b: &str) -> bool {
    if a == b {
        return true;
    }
    match (canonical_model_id(a), canonical_model_id(b)) {
        (Some(ca), Some(cb)) => ca == cb,
        _ => false,
    }
}

/// Resolve display aliases without changing the recorded model name.
#[must_use]
pub fn model_display(model: &str) -> String {
    let model = model.trim();
    let key = model_key(model);
    let bare = bare_model(&key);
    let catalog = Catalog::get();
    let displays = &catalog.source.displays;
    if let Some(display) = displays.get(bare).or_else(|| displays.get(key.as_ref())) {
        return display.clone();
    }
    let parsed = parse_model(model);
    if !parsed.is_free_variant {
        if let Some(display) = displays.get(&parsed.stripped_name).or_else(|| {
            catalog
                .resolve_canonical_identity(model)
                .and_then(|canonical| displays.get(canonical))
        }) {
            return display.clone();
        }
    }
    model.to_owned()
}

/// Return the canonical pricing alias, if the model catalog defines one via `pricingKeys` or
/// explicit identity `aliases`.
#[must_use]
pub fn model_pricing_key(model: &str) -> Option<&'static str> {
    let trimmed = model.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_MODEL_LEN {
        return None;
    }
    let catalog = Catalog::get();
    let parsed = parse_model(trimmed);
    if parsed.is_free_variant {
        return None;
    }
    let lookup_pricing_key = |candidate: &str| -> Option<&'static str> {
        if let Some(target) = catalog.pricing_key_map.get(candidate) {
            return Some(catalog.static_row_id(target));
        }
        if let Some(canonical) = catalog.identity_aliases.get(candidate) {
            return Some(catalog.static_row_id(canonical));
        }
        None
    };

    if let Some(hit) = lookup_pricing_key(&parsed.stripped_name)
        .or_else(|| lookup_pricing_key(&parsed.normalized_full))
    {
        return Some(hit);
    }
    for candidate in safe_modifier_candidates(&parsed.stripped_name) {
        if let Some(hit) = lookup_pricing_key(&candidate) {
            return Some(hit);
        }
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
    matches: HashMap<String, Option<PriceMatch>>,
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
            let matched = catalog.resolve_price(model);
            self.matches.insert(model.to_owned(), matched);
            matched
        });
        matched.map(|m| {
            (
                &catalog.source.rows[m.row].row,
                m.confidence == MatchConfidence::Estimated,
            )
        })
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
            return self.uncatalogued(record);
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
        if let Some(custom) = best_custom(
            &record.model,
            model,
            Some(row.id.as_str()),
            &self.settings.custom_prices,
        ) {
            let factor = if custom.currency.eq_ignore_ascii_case("USD") {
                fx
            } else {
                1.0
            };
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
    fn uncatalogued(&self, record: &Record) -> Quote {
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
        let Some(custom) = best_custom(
            &record.model,
            &record.model_resolved,
            None,
            &self.settings.custom_prices,
        )
        .filter(|custom| {
            complete(custom.input) && complete(custom.output) && complete(custom.cache_hit)
        }) else {
            // A record that states no request count still stands for one request.
            return unpriced(record.requests.max(1));
        };
        let factor = if custom.currency.eq_ignore_ascii_case("USD") {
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

/// Match user custom prices strictly by ordered candidate keys (never arbitrary substring
/// containment, so a custom rule for `gpt-5` can never hijack `gpt-5.4-mini` or `gpt-5-nano`).
fn best_custom<'a>(
    raw_model: &str,
    resolved_model: &str,
    matched_catalog_id: Option<&str>,
    prices: &'a [CustomPrice],
) -> Option<&'a CustomPrice> {
    if prices.is_empty() {
        return None;
    }

    let mut candidates: Vec<String> = Vec::with_capacity(8);
    let mut push_unique = |value: &str| {
        let lower = value.trim().to_ascii_lowercase();
        if !lower.is_empty() && !candidates.iter().any(|c| c == &lower) {
            candidates.push(lower);
        }
    };

    // Priority 1–2: exact raw & stored resolved model names.
    push_unique(raw_model);
    push_unique(resolved_model);

    // Priority 3–4: normalized full key & routing-stripped key.
    let parsed_resolved = parse_model(resolved_model);
    let parsed_raw = parse_model(raw_model);
    push_unique(&parsed_resolved.normalized_full);
    push_unique(&parsed_raw.normalized_full);
    if !parsed_resolved.is_free_variant
        || parsed_resolved.stripped_name.ends_with(":free")
        || parsed_resolved.stripped_name.ends_with("-free")
    {
        push_unique(&parsed_resolved.stripped_name);
    }
    if !parsed_raw.is_free_variant
        || parsed_raw.stripped_name.ends_with(":free")
        || parsed_raw.stripped_name.ends_with("-free")
    {
        push_unique(&parsed_raw.stripped_name);
    }

    // Priority 5: explicit canonical identity & matched catalog row ID.
    if let Some(canonical) =
        canonical_model_id(resolved_model).or_else(|| canonical_model_id(raw_model))
    {
        push_unique(canonical);
    }
    if let Some(catalog_id) = matched_catalog_id {
        push_unique(catalog_id);
    }

    // Priority 6: safe-modifier-stripped keys (dates, context sizes, effort).
    if !parsed_resolved.is_free_variant {
        for cand in safe_modifier_candidates(&parsed_resolved.stripped_name) {
            push_unique(&cand);
        }
    }

    for candidate in &candidates {
        if let Some(found) = prices.iter().rev().find(|price| {
            let key = price.model.trim();
            if key.is_empty() {
                return false;
            }
            key.eq_ignore_ascii_case(candidate) || normalize_segment_key(key) == *candidate
        }) {
            return Some(found);
        }
    }
    None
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
        let std_rec = request("gpt-6.3-astra");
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

        let absent = pricer.quote(&request("no-such-model"));
        assert_eq!(absent.unpriced_requests, 1);
        assert_eq!(absent.cost_cny, 0.0);
        assert_eq!(absent.cache_saved_cny, 0.0);
        assert_eq!(absent.price_id, "");
        assert!(!absent.cost_estimated);

        let incomplete = pricer.quote(&request("partial-proxy"));
        assert_eq!(incomplete.unpriced_requests, 1);

        let complete = pricer.quote(&request("priced-proxy"));
        assert_eq!(complete.unpriced_requests, 0);
        assert_eq!(complete.price_id, "custom:priced-proxy");
        assert!(!complete.cost_estimated);
        assert!((complete.cost_cny - 0.64).abs() < 1e-9);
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
    fn gemini_4_family_aliases_match_official_pricing_and_canonical_identity() {
        let settings = PriceSettings {
            fx_rate: 1.0,
            ..PriceSettings::default()
        };
        let mut pricer = super::Pricer::new(&settings);
        for (alias, expected_id, expected_display, expected_cost) in [
            ("gemini-carbon", "gemini-4-carbon", "Gemini 4 Carbon", 0.31),
            ("Gemini Carbon", "gemini-4-carbon", "Gemini 4 Carbon", 0.31),
            (
                "gemini-4-carbon",
                "gemini-4-carbon",
                "Gemini 4 Carbon",
                0.31,
            ),
            (
                "gemini_4_carbon",
                "gemini-4-carbon",
                "Gemini 4 Carbon",
                0.31,
            ),
            ("carbon", "gemini-4-carbon", "Gemini 4 Carbon", 0.31),
            ("gemini-argon", "gemini-4-argon", "Gemini 4 Argon", 0.31),
            ("Gemini Argon", "gemini-4-argon", "Gemini 4 Argon", 0.31),
            ("gemini-4-argon", "gemini-4-argon", "Gemini 4 Argon", 0.31),
            ("gemini-neon", "gemini-4-neon", "Gemini 4 Neon", 0.465),
            ("Gemini Neon", "gemini-4-neon", "Gemini 4 Neon", 0.465),
            ("Gemini 4 Neon", "gemini-4-neon", "Gemini 4 Neon", 0.465),
            ("gemini-4-neon", "gemini-4-neon", "Gemini 4 Neon", 0.465),
            (
                "Gemini Neon (High)",
                "gemini-4-neon",
                "Gemini 4 Neon",
                0.465,
            ),
            (
                "google-ai-ultra/gemini-4-neon",
                "gemini-4-neon",
                "Gemini 4 Neon",
                0.465,
            ),
            (
                "gemini-hydrogen",
                "gemini-4-hydrogen",
                "Gemini 4 Hydrogen",
                0.2325,
            ),
            (
                "gemini-4-hydrogen",
                "gemini-4-hydrogen",
                "Gemini 4 Hydrogen",
                0.2325,
            ),
            (
                "gemini-helium",
                "gemini-4-helium",
                "Gemini 4 Helium",
                0.2325,
            ),
            (
                "gemini-4-helium",
                "gemini-4-helium",
                "Gemini 4 Helium",
                0.2325,
            ),
            (
                "gemini-4-helium-eap",
                "gemini-4-helium",
                "Gemini 4 Helium",
                0.2325,
            ),
        ] {
            let quote = pricer.quote(&request(alias));
            assert_eq!(quote.price_id, expected_id, "{alias}");
            assert!(!quote.cost_estimated, "{alias}");
            assert_eq!(quote.unpriced_requests, 0, "{alias}");
            assert!((quote.cost_cny - expected_cost).abs() < 1e-9, "{alias}");
            assert_eq!(
                super::canonical_model_id(alias),
                Some(expected_id),
                "{alias}"
            );
            assert_eq!(super::model_display(alias), expected_display, "{alias}");
            // Idempotency invariant: canonicalizing a canonical ID returns itself.
            assert_eq!(
                super::canonical_model_id(expected_id),
                Some(expected_id),
                "idempotent {expected_id}"
            );
        }
    }

    #[test]
    fn platform_routes_safe_modifiers_and_dated_models_price_accurately() {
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
            ("gpt-5.4-high", "gpt-5.4", false),
            ("gpt-5.2-codex-high", "gpt-5.3-codex", false),
            ("sn-gpt-5.4", "gpt-5.4", false),
            ("sn-gpt-4.1", "gpt-4.1", false),
            ("sn-glm-5.3", "glm-5.3", false),
            ("openrouter:gpt-4.1", "gpt-4.1", false),
            ("gpt-5-2025-08-07", "gpt-5", false),
            (
                "bedrock/us.anthropic.claude-sonnet-5-v1:0",
                "claude-sonnet-5",
                false,
            ),
            ("vertex_ai/gemini-4-neon@20260101", "gemini-4-neon", false),
            ("claude-opus-5-5[1m]", "claude-opus-5-5", false),
            ("claude-sonnet-4-5-20250929", "claude-sonnet", false),
            ("kimi-code/k3.1-pro-256k", "kimi-k3.1-pro", false),
            ("bailian/deepseek-v4.1-flash-1214", "deepseek-flash", false),
            (
                "openrouter/anthropic/claude-sonnet-5:nitro",
                "claude-sonnet-5",
                true,
            ),
            ("qwen3-max", "qwen3-max", false),
        ] {
            let mut rec = request(model);
            rec.time = 1_766_534_400_000;
            let quote = pricer.quote(&rec);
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
    fn unknown_variants_free_tiers_and_invalid_dates_never_cross_match() {
        let settings = PriceSettings {
            fx_rate: 1.0,
            ..PriceSettings::default()
        };
        let mut pricer = super::Pricer::new(&settings);

        for model in [
            "gpt-5.4-codex",
            "claude-opus-5-5-fast",
            "gemini-4-neon-lite",
            "qwen3.8-coder",
            "kimi-k3.2-flash",
            "gpt-5.4-2026-13-40",
            "openrouter/anthropic/claude-sonnet-5:free",
            "kettu-provider:tokenrouter/deepseek/deepseek-v4.1-flash-1214-free",
            "claude-sonnet-5:batch",
            "gpt-5-ultra",
            "deepseek-v4-pro-lite",
        ] {
            let quote = pricer.quote(&request(model));
            assert_eq!(
                quote.unpriced_requests, 1,
                "must remain unpriced instead of cross-matching: {model} (got {})",
                quote.price_id
            );
            assert_eq!(quote.price_id, "", "{model}");
            assert_eq!(quote.cost_cny, 0.0, "{model}");
        }
    }

    #[test]
    fn custom_price_matches_exact_candidate_keys_without_substring_hijacking() {
        let settings = PriceSettings {
            fx_rate: 1.0,
            custom_prices: vec![
                super::CustomPrice {
                    model: "gpt-5".to_owned(),
                    currency: "USD".to_owned(),
                    input: Some(99.0),
                    output: Some(99.0),
                    cache_hit: Some(99.0),
                    cache_write: None,
                    cache_write_long: None,
                },
                super::CustomPrice {
                    model: "gemini-4-neon".to_owned(),
                    currency: "USD".to_owned(),
                    input: Some(4.0),
                    output: None,
                    cache_hit: None,
                    cache_write: None,
                    cache_write_long: None,
                },
            ],
            ..PriceSettings::default()
        };
        let mut pricer = super::Pricer::new(&settings);

        // `gpt-5` custom override MUST NOT hijack `gpt-5.4-mini` or `gpt-5-nano`.
        assert_eq!(
            pricer.quote(&request("gpt-5.4-mini")).price_id,
            "gpt-5.4-mini"
        );
        assert_eq!(pricer.quote(&request("gpt-5-nano")).price_id, "gpt-5-nano");
        // Exact `gpt-5` and dated `gpt-5-2025-08-07` still match the `gpt-5` override.
        assert_eq!(pricer.quote(&request("gpt-5")).price_id, "custom:gpt-5");
        assert_eq!(
            pricer.quote(&request("gpt-5-2025-08-07")).price_id,
            "custom:gpt-5"
        );
        // Canonical alias `gemini-neon` inherits the custom price configured on `gemini-4-neon`.
        assert_eq!(
            pricer.quote(&request("gemini-neon")).price_id,
            "custom:gemini-4-neon"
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

    #[test]
    fn colon_prefix_strips_only_known_providers_and_custom_handles_lowercase_usd_and_free_routes() {
        let settings = PriceSettings {
            fx_rate: 7.0,
            custom_prices: vec![
                super::CustomPrice {
                    model: "my-usd-model".to_owned(),
                    currency: "usd".to_owned(),
                    input: Some(2.0),
                    output: Some(4.0),
                    cache_hit: Some(0.5),
                    cache_write: None,
                    cache_write_long: None,
                },
                super::CustomPrice {
                    model: "my-free-model:free".to_owned(),
                    currency: "CNY".to_owned(),
                    input: Some(0.0),
                    output: Some(0.0),
                    cache_hit: Some(0.0),
                    cache_write: None,
                    cache_write_long: None,
                },
            ],
            ..PriceSettings::default()
        };
        let mut pricer = super::Pricer::new(&settings);

        // Unknown colon prefixes must NOT strip the left side and hijack flagship models.
        for raw in ["vendor:carbon", "foo:neon", "local:k3", "custom:o3"] {
            let quote = pricer.quote(&request(raw));
            assert_eq!(quote.price_id, "", "{raw}");
            assert_eq!(quote.unpriced_requests, 1, "{raw}");
        }
        assert_eq!(
            pricer.quote(&request("openrouter:gpt-4.1")).price_id,
            "gpt-4.1"
        );

        let mut usd_req = request("my-usd-model");
        usd_req.tokens = crate::Tokens {
            input_other: 1_000_000,
            ..crate::Tokens::default()
        };
        let usd_quote = pricer.quote(&usd_req);
        assert_eq!(usd_quote.price_id, "custom:my-usd-model");
        // 1M input at $2 * 7.0 = ¥14.0 (not ¥2.0).
        assert!((usd_quote.cost_cny - 14.0).abs() < 1e-9);

        let free_quote = pricer.quote(&request("openrouter/vendor/my-free-model:free"));
        assert_eq!(free_quote.price_id, "custom:my-free-model:free");
        assert_eq!(free_quote.unpriced_requests, 0);
        assert!((free_quote.cost_cny - 0.0).abs() < 1e-9);
    }
}
