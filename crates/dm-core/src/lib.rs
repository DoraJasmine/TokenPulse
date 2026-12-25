//! Usage records, model identity, and query-time pricing.

mod pricing;

pub use pricing::{
    CatalogEntry, CustomPrice, PriceSettings, Pricer, Quote, canonical_model_id, catalog_entries,
    is_known_catalog_model, model_display, model_identity_variants, model_pricing_key,
    models_share_identity,
};

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;

use chrono::{Local, TimeZone};
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// A local usage source.
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[serde(rename_all = "kebab-case")]
pub enum Tool {
    /// Codex rollout logs.
    Codex,
    /// Kimi Code wire logs.
    KimiCode,
    ClaudeCode,
    Dsh,
    Omp,
    Zcode,
    Cursor,
    Antigravity,
}

impl Tool {
    /// Sources supported by the local usage service.
    pub const ALL: [Self; 8] = [
        Self::Codex,
        Self::KimiCode,
        Self::ClaudeCode,
        Self::Dsh,
        Self::Omp,
        Self::Zcode,
        Self::Cursor,
        Self::Antigravity,
    ];

    /// Resolve a stored provider identifier.
    #[must_use]
    pub fn from_id(id: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|tool| tool.id() == id)
    }

    /// Stable API and storage identifier.
    #[must_use]
    pub const fn id(self) -> &'static str {
        match self {
            Self::Codex => "codex",
            Self::KimiCode => "kimi-code",
            Self::ClaudeCode => "claude-code",
            Self::Dsh => "dsh",
            Self::Omp => "omp",
            Self::Zcode => "zcode",
            Self::Cursor => "cursor",
            Self::Antigravity => "antigravity",
        }
    }

    /// Human-readable tool name.
    #[must_use]
    pub const fn label(self) -> &'static str {
        match self {
            Self::Codex => "Codex",
            Self::KimiCode => "Kimi Code",
            Self::ClaudeCode => "Claude Code",
            Self::Dsh => "dsh",
            Self::Omp => "Oh My Pi",
            Self::Zcode => "ZCode",
            Self::Cursor => "Grok Build",
            Self::Antigravity => "Antigravity",
        }
    }
}

/// Separator joining a base tool ID with a Kettu sandbox directory slug, e.g.
/// `antigravity@kettu:antigravity~agent` or `kimi-code@kettu:kimi2`.
pub const KETTU_TOOL_SEPARATOR: &str = "@kettu:";

/// Validate a Kettu sandbox slug (leaf directory name under `~/.kettu/agents/<slug>`).
#[must_use]
pub fn is_valid_kettu_slug(slug: &str) -> bool {
    !slug.is_empty()
        && slug.len() <= 128
        && slug.trim() == slug
        && slug != "."
        && slug != ".."
        && !slug.contains("..")
        && !slug.contains(['/', '\\', ':', '@'])
        && !slug.chars().any(char::is_control)
}

/// Validated tool identifier value type separating base [`Tool`] and optional
/// Kettu sandbox slug (`<base>` or `<base>@kettu:<slug>`).
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct ToolKey {
    base: Tool,
    instance: Option<String>,
}

impl ToolKey {
    /// Construct a native (non-sandbox) tool key.
    #[must_use]
    pub const fn native(base: Tool) -> Self {
        Self {
            base,
            instance: None,
        }
    }

    /// Construct a tool key with an optional Kettu sandbox slug (invalid slugs drop to native).
    #[must_use]
    pub fn new(base: Tool, instance: Option<&str>) -> Self {
        let valid = instance
            .map(str::trim)
            .filter(|slug| is_valid_kettu_slug(slug))
            .map(str::to_owned);
        Self {
            base,
            instance: valid,
        }
    }

    /// Parse a wire tool key (`antigravity` or `antigravity@kettu:antigravity~agent`).
    #[must_use]
    pub fn parse(raw: &str) -> Option<Self> {
        if let Some((base, slug)) = raw.split_once(KETTU_TOOL_SEPARATOR) {
            let tool = Tool::from_id(base)?;
            is_valid_kettu_slug(slug).then(|| Self {
                base: tool,
                instance: Some(slug.to_owned()),
            })
        } else {
            Tool::from_id(raw).map(Self::native)
        }
    }

    #[must_use]
    pub const fn base(&self) -> Tool {
        self.base
    }

    #[must_use]
    pub fn instance(&self) -> Option<&str> {
        self.instance.as_deref()
    }

    #[must_use]
    pub const fn is_sandbox(&self) -> bool {
        self.instance.is_some()
    }

    #[must_use]
    pub fn as_wire(&self) -> String {
        match self.instance.as_deref() {
            Some(slug) => format!("{}{KETTU_TOOL_SEPARATOR}{slug}", self.base.id()),
            None => self.base.id().to_owned(),
        }
    }
}

impl std::fmt::Display for ToolKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self.instance.as_deref() {
            Some(slug) => write!(f, "{}{KETTU_TOOL_SEPARATOR}{slug}", self.base.id()),
            None => f.write_str(self.base.id()),
        }
    }
}

impl std::str::FromStr for ToolKey {
    type Err = ();

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        Self::parse(s).ok_or(())
    }
}

impl Serialize for ToolKey {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.as_wire())
    }
}

impl<'de> Deserialize<'de> for ToolKey {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = String::deserialize(deserializer)?;
        Self::parse(&raw).ok_or_else(|| serde::de::Error::custom("invalid tool key"))
    }
}

/// Format a canonical tool key for either a native tool or a Kettu sandbox instance.
#[must_use]
pub fn format_tool_key(tool: Tool, instance: Option<&str>) -> String {
    ToolKey::new(tool, instance).as_wire()
}

/// Parse a tool key into `(base_tool, optional_kettu_slug)`.
#[must_use]
pub fn parse_tool_key(raw: &str) -> Option<(Tool, Option<&str>)> {
    if let Some((base, slug)) = raw.split_once(KETTU_TOOL_SEPARATOR) {
        let tool = Tool::from_id(base)?;
        is_valid_kettu_slug(slug).then_some((tool, Some(slug)))
    } else {
        Tool::from_id(raw).map(|tool| (tool, None))
    }
}

/// Extract the base `Tool` from either a bare tool ID or a Kettu sandbox tool key.
#[must_use]
pub fn base_tool_from_key(raw: &str) -> Option<Tool> {
    ToolKey::parse(raw).map(|key| key.base())
}

/// Extract the Kettu sandbox slug from any path containing `.kettu/agents/<slug>`.
#[must_use]
pub fn kettu_slug_from_path(path: &str) -> Option<&str> {
    let mut parts = path.split(['/', '\\']).filter(|seg| !seg.is_empty());
    while let Some(seg) = parts.next() {
        if seg.eq_ignore_ascii_case(".kettu")
            && parts
                .next()
                .is_some_and(|next| next.eq_ignore_ascii_case("agents"))
        {
            return parts.next().filter(|slug| is_valid_kettu_slug(slug));
        }
    }
    None
}

fn kettu_prefix_matches_tool(prefix: &str, base: Tool) -> bool {
    let lower = prefix.trim().to_ascii_lowercase();
    match base {
        Tool::Antigravity => matches!(lower.as_str(), "antigravity" | "agy"),
        Tool::KimiCode => matches!(lower.as_str(), "kimi" | "kimi-code" | "kimicode"),
        Tool::Codex => matches!(lower.as_str(), "codex" | "openai"),
        Tool::ClaudeCode => matches!(lower.as_str(), "claude" | "claude-code" | "claudecode"),
        Tool::Omp => matches!(lower.as_str(), "omp" | "pi"),
        Tool::Dsh => matches!(lower.as_str(), "dsh" | "deepseek"),
        Tool::Zcode => matches!(lower.as_str(), "zcode" | "zhipu"),
        Tool::Cursor => matches!(lower.as_str(), "cursor" | "grok"),
    }
}

/// Default display label for a Kettu sandbox tool when Kettu's custom display name
/// is not configured or unavailable:
/// - `<tool>~<suffix>` (e.g. `antigravity~agent`) -> `<Base Label> · <suffix>` (`Antigravity · agent`)
/// - plain directory names (e.g. `antigravity2`, `kimi2`) -> `<slug>` directly.
#[must_use]
pub fn default_kettu_tool_label(base: Tool, slug: &str) -> String {
    if let Some((prefix, suffix)) = slug.split_once('~') {
        let suffix = suffix.trim();
        if !suffix.is_empty() && kettu_prefix_matches_tool(prefix, base) {
            return format!("{} · {suffix}", base.label());
        }
    }
    slug.to_owned()
}

/// Token categories used in the existing usage ledger.
#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
pub struct Tokens {
    pub input_other: i64,
    pub output: i64,
    pub input_cache_read: i64,
    pub input_cache_creation: i64,
}

impl Tokens {
    /// Return the sum of the four disjoint categories.
    #[must_use]
    pub fn total(self) -> i64 {
        self.input_other
            .saturating_add(self.output)
            .saturating_add(self.input_cache_read)
            .saturating_add(self.input_cache_creation)
    }
}

/// One billable request, without its prompt, response or stored price.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Record {
    pub tool: Tool,
    pub time: i64,
    pub day: String,
    pub model: String,
    pub model_display: String,
    pub model_resolved: String,
    pub workspace_key: String,
    pub workspace_name: String,
    pub session: Option<String>,
    pub native_id: Option<String>,
    #[serde(flatten)]
    pub tokens: Tokens,
    pub cache_creation_short: Option<i64>,
    pub cache_creation_long: Option<i64>,
    pub requests: i64,
    #[serde(flatten)]
    pub metadata: RecordMetadata,
    #[serde(skip)]
    pub rate_key: Option<String>,
}

impl Record {
    /// Typed effective tool key separating base tool and validated Kettu sandbox slug.
    #[must_use]
    pub fn tool_key_typed(&self) -> ToolKey {
        ToolKey::new(self.tool, self.metadata.tool_instance.as_deref())
    }

    /// Effective tool key: `<base>` for native roots or `<base>@kettu:<slug>` for Kettu sandboxes.
    #[must_use]
    pub fn tool_key(&self) -> String {
        self.tool_key_typed().as_wire()
    }
}

/// Attribution, timing, and estimation supplied by the source, not by pricing.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct RecordMetadata {
    pub device: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_instance: Option<String>,
    pub model_provider: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
    pub latency_ms: Option<i64>,
    pub first_token_ms: Option<i64>,
    pub duration_ms: Option<i64>,
    pub latency_approx: bool,
    pub ttft_approx: bool,
    pub credits: f64,
    pub estimated_requests: i64,
    #[serde(rename = "sourceCostEstimated")]
    pub cost_estimated: bool,
    #[serde(flatten, default, skip_serializing_if = "BTreeMap::is_empty")]
    pub extra: BTreeMap<String, Value>,
}

/// Exclude pauses longer than ten minutes from time-to-first-token averages.
pub const MAX_PLAUSIBLE_TTFT_MS: i64 = 600_000;

/// Return (milliseconds, sample count, approximate count) for a single observed request.
#[must_use]
pub fn ttft_contribution(
    first_token_ms: Option<i64>,
    requests: i64,
    estimated_requests: i64,
    ttft_approx: bool,
) -> Option<(i64, i64, i64)> {
    let ft = first_token_ms?;
    (requests == 1 && estimated_requests == 0 && (1..=MAX_PLAUSIBLE_TTFT_MS).contains(&ft))
        .then_some((ft, 1, i64::from(ttft_approx)))
}

/// Minimum output tokens required for a request to contribute to streaming speed metrics.
/// Short replies are dominated by framing/timestamp jitter rather than steady-state decode rate.
pub const MIN_SPEED_OUTPUT_TOKENS: i64 = 100;

/// Minimum effective generation duration (milliseconds) required for speed metrics.
/// Sub-250ms windows are dominated by buffering bursts and clock granularity.
pub const MIN_SPEED_DURATION_MS: i64 = 250;

/// Maximum plausible streaming output speed (tokens/sec). Requests exceeding this
/// threshold usually indicate buffered proxy/relay bursts and are excluded from speed averages.
pub const MAX_PLAUSIBLE_SPEED_TOK_PER_SEC: i64 = 1_000;

/// Compute the effective token-generation duration in milliseconds for a single request.
///
/// Prefers explicit streaming `duration_ms`; otherwise uses `latency_ms - first_token_ms`
/// when both are positive and `latency_ms > first_token_ms`, falling back to `latency_ms`.
#[must_use]
pub fn effective_generation_ms(
    duration_ms: Option<i64>,
    latency_ms: Option<i64>,
    first_token_ms: Option<i64>,
) -> Option<i64> {
    if let Some(dur) = duration_ms.filter(|&v| v > 0) {
        return Some(dur);
    }
    let lat = latency_ms.filter(|&v| v > 0)?;
    match first_token_ms.filter(|&ft| ft > 0 && ft < lat) {
        Some(ft) => Some(lat - ft),
        None => Some(lat),
    }
}

/// Return `(output_tokens, generation_ms)` if this request qualifies for weighted speed aggregation.
///
/// Excludes untimed requests, short replies (`< 100` output tokens), sub-250ms bursts,
/// and implausible speeds (`> 1,000 tok/s`).
#[must_use]
pub fn speed_contribution(
    output: i64,
    duration_ms: Option<i64>,
    latency_ms: Option<i64>,
    first_token_ms: Option<i64>,
) -> Option<(i64, i64)> {
    if output < MIN_SPEED_OUTPUT_TOKENS {
        return None;
    }
    let gen_ms = effective_generation_ms(duration_ms, latency_ms, first_token_ms)?;
    if gen_ms < MIN_SPEED_DURATION_MS {
        return None;
    }
    // `output / (gen_ms / 1000) <= MAX_PLAUSIBLE_SPEED_TOK_PER_SEC`
    // <=> `output * 1000 <= gen_ms * MAX_PLAUSIBLE_SPEED_TOK_PER_SEC`
    let lhs = i128::from(output) * 1000;
    let rhs = i128::from(gen_ms) * i128::from(MAX_PLAUSIBLE_SPEED_TOK_PER_SEC);
    (lhs <= rhs).then_some((output, gen_ms))
}

/// Normalize a raw thinking / reasoning effort label into a canonical lowercase token.
#[must_use]
pub fn normalize_reasoning_effort(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 32 {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    match lower.as_str() {
        "xhigh" | "extra_high" | "extra-high" | "very_high" | "very-high" => Some("xhigh".into()),
        "max" => Some("max".into()),
        "high" => Some("high".into()),
        "medium" | "med" => Some("medium".into()),
        "low" => Some("low".into()),
        "minimal" | "min" => Some("minimal".into()),
        "none" | "off" | "disabled" => Some("none".into()),
        "thinking" | "think" => Some("thinking".into()),
        "default" | "auto" | "orchestrator" | "worker" => None,
        _ => lower
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
            .then_some(lower),
    }
}

/// A normalized usage row with its internal, tool-scoped ledger identity.
#[derive(Debug, PartialEq)]
pub struct UsageRow {
    pub key: Vec<u8>,
    pub record: Record,
    pub session_key: Option<Arc<SessionKey>>,
}

/// A source-backed workspace identity and its independent display name.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct Workspace {
    pub key: String,
    pub name: String,
}

impl Workspace {
    #[must_use]
    pub fn from_path(path: Option<&str>) -> Self {
        let Some(path) = path.map(str::trim).filter(|path| !path.is_empty()) else {
            return Self {
                key: "__unknown__".into(),
                name: "未知工作区".into(),
            };
        };
        let bytes = path.as_bytes();
        let drive_path = bytes.first().is_some_and(u8::is_ascii_alphabetic)
            && bytes.get(1) == Some(&b':')
            && bytes.get(2).is_none_or(|&b| matches!(b, b'/' | b'\\'));
        let key = if drive_path {
            let mut key = path.replace('/', "\\");
            key[..1].make_ascii_uppercase();
            key.truncate(key.trim_end_matches('\\').len());
            if key.len() == 2 {
                key.push('\\');
            }
            key
        } else {
            let trimmed = path.trim_end_matches('/');
            if trimmed.is_empty() {
                path.into()
            } else {
                trimmed.into()
            }
        };
        let name = key
            .trim_end_matches(['/', '\\'])
            .rsplit(['/', '\\'])
            .next()
            .filter(|name| !name.is_empty())
            .unwrap_or(&key)
            .to_owned();
        Self { key, name }
    }

    #[must_use]
    pub fn with_name(mut self, name: Option<&str>) -> Self {
        if let Some(name) = name.map(str::trim).filter(|name| !name.is_empty()) {
            name.clone_into(&mut self.name);
        }
        self
    }
}

/// Session identity within a tool and source namespace.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct SessionKey {
    pub scope: Vec<u8>,
    pub id: String,
}

/// Native thread lineage. Parent IDs are descriptive and never roll up usage.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
pub struct SessionRelation {
    pub parent_session_id: Option<String>,
    pub session_origin: Option<String>,
    pub thread_source: Option<String>,
}

/// Source metadata, separate from the conversation and usage rows.
#[derive(Debug, PartialEq, Eq)]
pub struct IndexedSession {
    pub relation: SessionRelation,
    pub key: SessionKey,
    pub workspace: Workspace,
    pub title: Option<String>,
    pub created_at: Option<i64>,
    pub updated_at: Option<i64>,
    pub archived: bool,
}

/// One tool invocation event, tracked separately from billable requests.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct ToolEvent {
    pub day: String,
    pub name: String,
}

/// Opaque parser output associated with each file in a committed scan.
pub struct ScanCheckpoint {
    pub identity: Vec<u8>,
    pub files: BTreeMap<Vec<u8>, Vec<u8>>,
}

/// File cache changes to commit with the matching usage rows.
pub struct CheckpointUpdate {
    pub identity: Vec<u8>,
    pub reset: bool,
    pub changed: BTreeMap<Vec<u8>, Vec<u8>>,
    pub removed: Vec<Vec<u8>>,
}

/// Lightweight per-file checkpoint persisted in `source_files` (no historical records).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SourceFileCheckpoint {
    pub path: Vec<u8>,
    pub priority: usize,
    pub mtime_ns: i64,
    pub size: u64,
    pub deps_hash: Vec<u8>,
    pub format: u8,
    pub record_count: u64,
    pub cursor_blob: Option<Vec<u8>>,
}

/// Persisted lightweight checkpoint state for one tool.
#[derive(Clone, Debug, Default)]
pub struct ToolCheckpoint {
    pub parser_version: u32,
    pub config_hash: Vec<u8>,
    pub files: Vec<SourceFileCheckpoint>,
}

/// One source file's metadata observation for a session identity.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SessionObservationRow {
    pub relation: SessionRelation,
    pub key: SessionKey,
    pub workspace: Workspace,
    pub title: Option<String>,
    pub created_at: Option<i64>,
    pub updated_at: Option<i64>,
    pub archived: bool,
    pub from_state: bool,
}

/// In-place timing update emitted when late stream blocks or request timestamps arrive.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TimingPatch {
    pub record_key: Vec<u8>,
    pub latency_ms: Option<i64>,
    pub latency_approx: bool,
    pub first_token_ms: Option<i64>,
    pub ttft_approx: bool,
}

/// Incremental or full contribution parsed from a single source file.
#[derive(Debug)]
pub struct FileContribution {
    pub checkpoint: SourceFileCheckpoint,
    pub rows: Vec<UsageRow>,
    pub events: Vec<ToolEvent>,
    pub observations: Vec<SessionObservationRow>,
    pub timing_patches: Vec<TimingPatch>,
    pub is_account_cache: bool,
}

/// Per-file delta emitted by `dm-collect` and applied transactionally by `dm-store`.
#[derive(Debug)]
pub enum FileAction {
    Append(FileContribution),
    Replace(FileContribution),
    TouchStamp(SourceFileCheckpoint),
    Remove { path: Vec<u8> },
}

/// One tool's incremental delta to commit into SQLite.
#[derive(Debug)]
pub struct SourceDelta {
    pub tool: Tool,
    pub parser_version: u32,
    pub config_hash: Vec<u8>,
    pub order_by_mtime: bool,
    pub reset: bool,
    pub actions: Vec<FileAction>,
}

/// Outcome of committing one [`SourceDelta`] transaction.
#[derive(Debug, Default)]
pub struct SyncOutcome {
    pub changed: bool,
    pub rescan_paths: Vec<PathBuf>,
}

/// Split an opaque Cursor account daily token total into assumed 10% input / 90% cache read.
#[must_use]
pub fn cursor_assumed_split(total: i64) -> Tokens {
    let read = total - (total / 10 + i64::from(total % 10 > 5));
    Tokens {
        input_other: total - read,
        input_cache_read: read,
        ..Tokens::default()
    }
}

/// Return the day in the local calendar, using the same epoch fallback as the old store.
#[must_use]
pub fn local_day(time: i64) -> String {
    Local
        .timestamp_millis_opt(time)
        .single()
        .or_else(|| Local.timestamp_millis_opt(0).single())
        .map_or_else(String::new, |date| date.format("%Y-%m-%d").to_string())
}

#[cfg(test)]
mod tests {
    use super::{
        effective_generation_ms, normalize_reasoning_effort, speed_contribution, ttft_contribution,
    };

    #[test]
    fn ttft_only_counts_plausible_single_observed_requests() {
        assert_eq!(ttft_contribution(Some(1), 1, 0, false), Some((1, 1, 0)));
        assert_eq!(
            ttft_contribution(Some(600_000), 1, 0, true),
            Some((600_000, 1, 1))
        );
        for ft in [None, Some(-1), Some(0), Some(600_001)] {
            assert_eq!(ttft_contribution(ft, 1, 0, true), None);
        }
        for (requests, estimated) in [(0, 0), (2, 0), (1, 1), (1, -1)] {
            assert_eq!(
                ttft_contribution(Some(100), requests, estimated, false),
                None
            );
        }
    }

    #[test]
    fn speed_contribution_prefers_duration_subtracts_ttft_and_filters_bursts() {
        // Explicit streaming duration takes precedence over latency/TTFT.
        assert_eq!(
            effective_generation_ms(Some(2000), Some(9000), Some(7000)),
            Some(2000)
        );
        // Without duration_ms, subtract first_token_ms from latency_ms.
        assert_eq!(
            effective_generation_ms(None, Some(5000), Some(1500)),
            Some(3500)
        );
        // Fall back to latency_ms when first_token_ms is absent or invalid.
        assert_eq!(effective_generation_ms(None, Some(5000), None), Some(5000));
        assert_eq!(
            effective_generation_ms(None, Some(5000), Some(6000)),
            Some(5000)
        );

        // Normal streaming speed: 500 tok / 5s = 100 tok/s -> included.
        assert_eq!(
            speed_contribution(500, None, Some(6000), Some(1000)),
            Some((500, 5000))
        );
        // Short output (< 100 tok) -> excluded.
        assert_eq!(speed_contribution(99, Some(2000), None, None), None);
        // Sub-250ms generation window -> excluded.
        assert_eq!(speed_contribution(200, Some(200), None, None), None);
        // Long-context prefill (high TTFT%) with normal decode rate must stay included.
        assert_eq!(
            speed_contribution(241, Some(848), Some(5_736), Some(4_888)),
            Some((241, 848))
        );
        // Buffered burst with high TTFT and implausible speed (> 1,000 tok/s) -> excluded.
        assert_eq!(
            speed_contribution(3237, Some(1793), Some(16_371), Some(14_578)),
            None
        );
        // Implausible speed > 1,000 tok/s -> excluded.
        assert_eq!(speed_contribution(2500, Some(1000), None, None), None);
        // Relay burst: 5000 tok / 10ms = 500,000 tok/s -> excluded.
        assert_eq!(speed_contribution(5000, Some(10), None, None), None);
        // Untimed or zero output -> excluded.
        assert_eq!(speed_contribution(500, None, None, None), None);
        assert_eq!(speed_contribution(0, Some(2000), None, None), None);
    }

    #[test]
    fn normalize_reasoning_effort_canonicalizes_levels() {
        assert_eq!(normalize_reasoning_effort("High"), Some("high".into()));
        assert_eq!(
            normalize_reasoning_effort("extra-high"),
            Some("xhigh".into())
        );
        assert_eq!(normalize_reasoning_effort("MEDIUM"), Some("medium".into()));
        assert_eq!(
            normalize_reasoning_effort("Thinking"),
            Some("thinking".into())
        );
        assert_eq!(normalize_reasoning_effort("orchestrator"), None);
        assert_eq!(normalize_reasoning_effort("default"), None);
    }

    #[test]
    fn kettu_tool_key_parsing_path_extraction_and_labels() {
        use super::{
            Tool, default_kettu_tool_label, format_tool_key, kettu_slug_from_path, parse_tool_key,
        };
        assert_eq!(
            format_tool_key(Tool::Antigravity, None),
            "antigravity".to_owned()
        );
        assert_eq!(
            format_tool_key(Tool::Antigravity, Some("antigravity~agent")),
            "antigravity@kettu:antigravity~agent".to_owned()
        );
        assert_eq!(
            parse_tool_key("antigravity@kettu:antigravity~agent"),
            Some((Tool::Antigravity, Some("antigravity~agent")))
        );
        assert_eq!(parse_tool_key("kimi-code"), Some((Tool::KimiCode, None)));
        assert_eq!(parse_tool_key("kimi-code@kettu:../evil"), None);
        assert_eq!(parse_tool_key("unknown@kettu:foo"), None);

        assert_eq!(
            kettu_slug_from_path(
                r"\\?\C:\Users\doras\.kettu\agents\antigravity~agent\.gemini\antigravity-cli\brain"
            ),
            Some("antigravity~agent")
        );
        assert_eq!(
            kettu_slug_from_path("/home/dora/.kettu/agents/kimi2/.kimi-code/sessions"),
            Some("kimi2")
        );
        assert_eq!(
            kettu_slug_from_path(r"C:\Users\doras\.gemini\antigravity-cli"),
            None
        );

        assert_eq!(
            default_kettu_tool_label(Tool::Antigravity, "antigravity~agent"),
            "Antigravity · agent"
        );
        assert_eq!(
            default_kettu_tool_label(Tool::Antigravity, "antigravity2"),
            "antigravity2"
        );
        assert_eq!(default_kettu_tool_label(Tool::KimiCode, "kimi2"), "kimi2");
    }
}
