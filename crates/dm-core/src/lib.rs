//! Usage records, model identity, and query-time pricing.

mod pricing;

pub use pricing::{
    CatalogEntry, CustomPrice, PriceSettings, Pricer, Quote, catalog_entries, model_display,
    model_pricing_key,
};

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;

use chrono::{Local, TimeZone};
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// A local usage source.
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq, PartialOrd, Ord)]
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

/// Attribution, timing, and estimation supplied by the source, not by pricing.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct RecordMetadata {
    pub device: Option<String>,
    pub model_provider: Option<String>,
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

/// Source metadata, separate from the conversation and usage rows.
#[derive(Debug, PartialEq, Eq)]
pub struct IndexedSession {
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
