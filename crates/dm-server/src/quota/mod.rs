//! Quota monitoring service, shared DTOs, and module wiring.

mod aliyun;
pub(crate) mod antigravity;
mod backoff;
mod collect;
mod collector;
mod consumption;
mod deepseek;
pub mod estimator;
pub(crate) mod identity;
pub mod index;
mod kimi_auth;
mod legacy;
mod omp_history;
mod probe;
mod project;
pub(crate) mod projector;
pub(crate) mod registry;
mod samples;
mod service;
mod store;
#[cfg(test)]
mod tests;
pub(crate) mod visibility;
mod zcode_plan;

use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::Result;
use axum::Json;
use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use chrono::{DateTime, Days, Utc};
use dm_core::Tool;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::sync::Mutex as AsyncMutex;
use tokio::time::{MissedTickBehavior, interval};
use tokio_util::sync::CancellationToken;

use self::estimator::QuotaSample;
use crate::app_settings::AppSettings;
use crate::routes::AppState;
use crate::usage::UsageState;

use collect::{parse_epoch_iso, pick_f64, quota_path_matches};
use identity::{AccountIdentity, ingest_account};
use project::{
    archive_verified_provider, estimator_dir, load_remote_peers_cache, persist_remote_peers_cache,
    spawn_background_peer_quota_refresh, write_cache,
};
#[cfg(test)]
use samples::load_samples;
use samples::{
    load_disk_cached_providers, record_auto_samples, sample_identity, sanitize_sample_error,
};
use store::{read_cached_provider, write_cached_provider, write_cached_provider_with_lane};

pub(crate) use consumption::query_local_samples;
pub use consumption::{SamplesQuery, quota_consumption_get, quota_samples_get};
pub(crate) use omp_history::OmpAccountState;
pub use project::{quota_get, quota_historical_remove_post, quota_refresh_post};
pub(crate) use samples::{providers_for_sync, samples_for_sync};
pub use visibility::QuotaVisibility;
pub(crate) use zcode_plan::ONE_TIME_LABEL;

#[cfg(test)]
use chrono::Local;
#[cfg(test)]
use collect::{
    CodexAuth, extract_codex_plan_from_id_token, fetch_quota_json, kimi_me_url,
    normalize_codex_plan, parse_codex_wham_at, parse_kimi_me_body, unavailable_kimi,
};
#[cfg(test)]
use consumption::{
    ConsumptionQuery, build_consumption_items, resolve_consumption_window, sample_device_label,
};
#[cfg(test)]
use project::{
    collect_historical_providers, dedupe_samples, remove_archived_provider, verified_archive_slot,
};
#[cfg(test)]
pub(crate) use samples::append_sample;

const SAMPLE_INTERVAL: Duration = Duration::from_secs(60);
const FETCH_CACHE_TTL: Duration = Duration::from_secs(60);
const HTTP_TIMEOUT: Duration = Duration::from_secs(8);
const RETENTION_MS: i64 = 90 * 86_400_000;
const CODEX_WHAM_URL: &str = "https://chatgpt.com/backend-api/wham/usage";
const CODEX_RESET_CREDITS_URL: &str =
    "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits";
const RESET_CREDITS_TTL: Duration = Duration::from_secs(15 * 60);
const KIMI_USAGES_URL: &str = "https://api.kimi.com/coding/v1/usages";
const KIMI_ME_CACHE_TTL: Duration = Duration::from_secs(6 * 3600);

#[derive(Debug, Clone, Default)]
pub(super) struct KimiMeInfo {
    user_id: Option<String>,
    user_level_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaWindow {
    pub kind: String,
    pub label: String,
    pub used_percent: f64,
    pub resets_at: Option<String>,
    /// What `used_percent` was computed from, when the source reports amounts
    /// instead of a share.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub amounts: Option<WindowAmounts>,
}

/// The amounts behind a window's percentage.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowAmounts {
    pub used: f64,
    pub total: f64,
    /// What the amounts count, such as `token`.
    pub unit: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ResetCreditDetailState {
    NotRequested,
    Available,
    Partial,
    Unavailable,
    SignInExpired,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResetCreditExpiry {
    pub count: u32,
    pub expires_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResetCredits {
    pub available_count: u32,
    pub observed_at: String,
    pub detail_state: ResetCreditDetailState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_expiry_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expiring_within_7d: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires: Option<Vec<ResetCreditExpiry>>,
}

fn default_local_device() -> String {
    "local".to_owned()
}

fn default_local_device_label() -> String {
    "本机".to_owned()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderQuota {
    pub provider: String,
    pub tool: String,
    pub label: String,
    pub available: bool,
    pub reason: Option<String>,
    pub source: Option<String>,
    pub plan_type: Option<String>,
    pub credits_balance: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reset_credits: Option<ResetCredits>,
    pub account_key: String,
    pub fetched_at: Option<String>,
    pub windows: Vec<QuotaWindow>,
    /// Money or credit the account still holds, for providers whose quota is a
    /// balance rather than a window. Such a card carries no windows.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub balances: Option<Vec<QuotaBalance>>,
    #[serde(default = "default_local_device")]
    pub device: String,
    #[serde(default = "default_local_device_label")]
    pub device_label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_state: Option<String>,
    /// How this card arrived (`local`, `remote-node`, `sync-peer`), distinct from
    /// the collection `source` (`wham`, `omp-history`, `zcode-log`, etc.).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transport_source: Option<String>,
    /// Unified health badge computed by the backend projector.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub freshness: Option<String>,
    /// Latest probe/refresh error code, orthogonal to any cached reading.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
}

impl ProviderQuota {
    /// Whether this card carries any readable quota data (windows or balances).
    #[must_use]
    pub fn has_reading(&self) -> bool {
        !self.windows.is_empty() || self.balances.as_ref().is_some_and(|list| !list.is_empty())
    }
}

/// One labeled breakdown entry inside a balance hover detail list.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaBalanceDetail {
    pub label: String,
    pub value: String,
}

/// What an account still holds, in one currency.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaBalance {
    /// Three-letter currency code, such as `CNY`.
    pub currency: String,
    pub total: f64,
    /// The part that was given rather than paid for, when the source says.
    pub granted: Option<f64>,
    /// The part that was paid for, when the source says.
    pub topped_up: Option<f64>,
    /// Optional total/nominal ceiling when the balance has a known upper bound
    /// (for example, the combined face value of active cash vouchers).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<f64>,
    /// Optional explicit display label for cards carrying multiple balances in one currency.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    /// Optional short subtitle shown under the balance figure.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub caption: Option<String>,
    /// Optional structured rows displayed in the balance hover card.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub details: Option<Vec<QuotaBalanceDetail>>,
}

#[derive(Default)]
pub(super) struct CachedSnapshot {
    fetched_at: Option<Instant>,
    providers: Vec<ProviderQuota>,
}

#[derive(Clone, Default)]
pub(super) struct SampleStatus {
    last_sampled_at: Option<String>,
    last_error: Option<String>,
}

const PEER_QUOTAS_CACHE_FILE: &str = "peer-quotas-cache.json";
const PEER_QUOTAS_STALE_SECS: u64 = 30;
const PEER_SAMPLES_STALE_SECS: u64 = 30;

#[derive(Default)]
pub(super) struct RemotePeersState {
    loaded_from_disk: bool,
    verified_since_boot: bool,
    updated_at: Option<Instant>,
    peers: Vec<(String, Vec<ProviderQuota>)>,
}

type RemoteSamplesCache = BTreeMap<String, (Instant, Vec<QuotaSample>)>;
type KimiMeCache = BTreeMap<String, (Instant, KimiMeInfo)>;

pub struct QuotaService {
    usage: UsageState,
    http: reqwest::Client,
    fetch_gate: AsyncMutex<()>,
    cache: Mutex<CachedSnapshot>,
    storage: Mutex<()>,
    sample_status: Mutex<SampleStatus>,
    remote_peers_cache: Mutex<RemotePeersState>,
    remote_samples_cache: Mutex<RemoteSamplesCache>,
    kimi_me_cache: Mutex<KimiMeCache>,
    reset_credits_cache: Mutex<BTreeMap<String, (Instant, ResetCredits)>>,
    /// Per-instance `DeepSeek` balance cache keyed by `account_key`.
    deepseek_cache: AsyncMutex<BTreeMap<String, (Instant, ProviderQuota)>>,
    aliyun_cache: Mutex<BTreeMap<String, (Instant, ProviderQuota)>>,
    /// Lightweight in-memory retry backoff per source lane.
    backoff: backoff::BackoffTable,
    /// How the readings omp recorded were resolved in the last sampling round.
    omp_accounts: Mutex<Vec<OmpAccountState>>,
    store: Arc<dm_store::quota_db::QuotaStore>,
    sample_index: consumption::SampleIndexCache,
    attributed_usage: consumption::AttributionCache,
}

fn sample_time(iso: &str) -> i64 {
    DateTime::parse_from_rfc3339(iso).map_or(0, |dt| dt.timestamp_millis())
}
