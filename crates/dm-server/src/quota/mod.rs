//! Quota monitoring, 60-second background sampler, and equivalent capacity API.

pub(crate) mod antigravity;
pub mod estimator;
mod identity;
mod kimi_auth;
mod probe;

use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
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
use chrono::{DateTime, Days, Local, NaiveDate, TimeZone, Utc};
use dm_core::Tool;
use dm_store::{Filter, RecordPage};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::sync::Mutex as AsyncMutex;
use tokio::time::{MissedTickBehavior, interval};
use tokio_util::sync::CancellationToken;

use self::estimator::{
    ALGORITHM_VERSION, CapacitySnapshot, QuotaConsumptionItem, QuotaConsumptionQuery, QuotaSample,
    UsageEntry, compute_quota_consumption, estimate_capacity_with_tools,
};
use self::identity::{AccountIdentity, ingest_account};
use crate::app_settings::{AppSettings, QuotaEstimationSourceConfig};
use crate::routes::AppState;
use crate::usage::UsageState;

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
struct KimiMeInfo {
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
    #[serde(default = "default_local_device")]
    pub device: String,
    #[serde(default = "default_local_device_label")]
    pub device_label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_state: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CalibrationSession {
    pub id: String,
    pub provider: String,
    pub window: String,
    pub started_at: String,
    pub start_used_percent: f64,
    pub start_resets_at: Option<String>,
    pub account_key: String,
}

#[derive(Default)]
struct CachedSnapshot {
    fetched_at: Option<Instant>,
    providers: Vec<ProviderQuota>,
}

#[derive(Default, Clone)]
struct SampleStatus {
    last_sampled_at: Option<String>,
    last_error: Option<String>,
    sample_generation: u64,
}

#[derive(Default)]
struct CapacityCache {
    key: String,
    capacities: BTreeMap<String, CapacitySnapshot>,
}

const PEER_QUOTAS_CACHE_FILE: &str = "peer-quotas-cache.json";
const PEER_QUOTAS_STALE_SECS: u64 = 30;
const PEER_SAMPLES_STALE_SECS: u64 = 30;

#[derive(Default)]
struct RemotePeersState {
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
    capacity_cache: Mutex<CapacityCache>,
    remote_peers_cache: Mutex<RemotePeersState>,
    remote_samples_cache: Mutex<RemoteSamplesCache>,
    kimi_me_cache: Mutex<KimiMeCache>,
    reset_credits_cache: Mutex<BTreeMap<String, (Instant, ResetCredits)>>,
}

impl QuotaService {
    #[must_use]
    pub fn new(usage: UsageState) -> Arc<Self> {
        let http = reqwest::Client::builder()
            .timeout(HTTP_TIMEOUT)
            .redirect(reqwest::redirect::Policy::none())
            .user_agent("TokenPulse")
            .build()
            .expect("quota HTTP client configuration is valid");
        Arc::new(Self {
            usage,
            http,
            fetch_gate: AsyncMutex::new(()),
            cache: Mutex::new(CachedSnapshot::default()),
            storage: Mutex::new(()),
            sample_status: Mutex::new(SampleStatus::default()),
            capacity_cache: Mutex::new(CapacityCache::default()),
            remote_peers_cache: Mutex::new(RemotePeersState::default()),
            remote_samples_cache: Mutex::new(BTreeMap::new()),
            kimi_me_cache: Mutex::new(BTreeMap::new()),
            reset_credits_cache: Mutex::new(BTreeMap::new()),
        })
    }

    pub fn invalidate_cache(&self) {
        let mut cache = self
            .cache
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        cache.fetched_at = None;
    }

    pub(crate) fn invalidate_device_cache(&self) {
        self.capacity_cache
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .key
            .clear();
        self.remote_peers_cache
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .updated_at = None;
        self.remote_samples_cache
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clear();
    }

    pub(crate) fn store_remote_peers(&self, peers: &[(String, Vec<ProviderQuota>)]) {
        let data_dir = self.usage.snapshot().data_dir;
        let to_persist = {
            let mut guard = self
                .remote_peers_cache
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            guard.loaded_from_disk = true;
            guard.verified_since_boot = true;
            guard.updated_at = Some(Instant::now());
            guard.peers = peers.to_vec();
            guard.peers.clone()
        };
        persist_remote_peers_cache(&data_dir, &to_persist);
    }

    /// Return cached remote peer quotas immediately (`(peers, needs_background_refresh)`),
    /// loading `<data_dir>/peer-quotas-cache.json` once on cold boot so restarts are instant.
    pub(crate) fn read_cached_remote_peers(&self) -> (Vec<(String, Vec<ProviderQuota>)>, bool) {
        let need_load = {
            let guard = self
                .remote_peers_cache
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            !guard.loaded_from_disk
        };
        if need_load {
            let data_dir = self.usage.snapshot().data_dir;
            let loaded = load_remote_peers_cache(&data_dir);
            let mut guard = self
                .remote_peers_cache
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if !guard.loaded_from_disk {
                guard.loaded_from_disk = true;
                if guard.peers.is_empty() {
                    guard.peers = loaded;
                }
            }
        }
        let guard = self
            .remote_peers_cache
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let stale = !guard.verified_since_boot
            || guard
                .updated_at
                .is_none_or(|ts| ts.elapsed() >= Duration::from_secs(PEER_QUOTAS_STALE_SECS));
        (guard.peers.clone(), stale)
    }

    pub(crate) fn read_cached_remote_samples(&self, key: &str) -> Option<(Vec<QuotaSample>, bool)> {
        let guard = self
            .remote_samples_cache
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let (ts, list) = guard.get(key)?;
        let stale = ts.elapsed() >= Duration::from_secs(PEER_SAMPLES_STALE_SECS);
        Some((list.clone(), stale))
    }

    pub(crate) fn store_remote_samples(&self, key: String, samples: Vec<QuotaSample>) {
        let mut guard = self
            .remote_samples_cache
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        guard.insert(key, (Instant::now(), samples));
        if guard.len() > 64 {
            let oldest_key = guard
                .iter()
                .min_by_key(|(_, (ts, _))| *ts)
                .map(|(k, _)| k.clone());
            if let Some(k) = oldest_key {
                guard.remove(&k);
            }
        }
    }

    pub async fn run_sampler(self: Arc<Self>, shutdown: CancellationToken) {
        let mut ticker = interval(SAMPLE_INTERVAL);
        ticker.set_missed_tick_behavior(MissedTickBehavior::Skip);
        ticker.tick().await;
        tokio::select! {
            () = shutdown.cancelled() => return,
            () = tokio::time::sleep(Duration::from_secs(2)) => {}
        }
        loop {
            let providers = self.sample_once(false).await;
            // Pre-warm capacity estimation cache in the background so opening QuotaPage is instant.
            let svc = Arc::clone(&self);
            let _ = tokio::task::spawn_blocking(move || {
                let (remote_peers, _) = svc.read_cached_remote_peers();
                let mut all = providers;
                let visibility = svc.usage.query().device_visibility();
                for (name, list) in remote_peers {
                    if visibility.is_peer_visible(&name) {
                        all.extend(list);
                    }
                }
                let _ = svc.compute_capacities(&all, "all");
            })
            .await;
            tokio::select! {
                () = shutdown.cancelled() => break,
                _ = ticker.tick() => {}
            }
        }
    }

    /// Read the most recent cached provider snapshots without triggering network requests or writes.
    pub async fn read_cached_providers(&self) -> Vec<ProviderQuota> {
        self.cached_provider_views().await.0
    }

    // Keep disk-only metadata available to consumption without counting old
    // accounts as active providers or reading the same files twice.
    async fn cached_provider_views(&self) -> (Vec<ProviderQuota>, Vec<ProviderQuota>) {
        let mut providers = {
            let cache = self
                .cache
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            cache.providers.clone()
        };
        let snap = self.usage.snapshot();
        tokio::task::spawn_blocking(move || {
            let disk = load_disk_cached_providers(&snap.data_dir);
            if providers.is_empty() {
                return (disk, Vec::new());
            }
            let placeholder = |p: &ProviderQuota| {
                !p.available
                    && p.provider == "antigravity"
                    && p.account_key == "antigravity:default"
            };
            let identified = |q: &ProviderQuota| {
                q.provider == "antigravity" && q.account_key != "antigravity:default"
            };
            let recover_hubs = providers.iter().any(placeholder) && disk.iter().any(identified);
            providers.retain_mut(|p| {
                if recover_hubs && placeholder(p) {
                    return false;
                }
                // CLI snapshots must still match the current credential fingerprint.
                if p.source.as_deref() == Some("agy-cli") && p.available {
                    let Some(current) = antigravity::cached_cli(&snap.data_dir) else {
                        return false;
                    };
                    *p = current;
                }
                if let Some(q) = disk
                    .iter()
                    .find(|q| q.provider == p.provider && q.account_key == p.account_key)
                {
                    if !p.available {
                        p.clone_from(q);
                    } else if p.plan_type.is_none() && p.account_key != "antigravity:default" {
                        p.plan_type.clone_from(&q.plan_type);
                    }
                }
                true
            });
            if recover_hubs {
                for q in disk.iter().filter(|q| identified(q)) {
                    if !providers
                        .iter()
                        .any(|p| p.provider == q.provider && p.account_key == q.account_key)
                    {
                        providers.push(q.clone());
                    }
                }
            }
            (providers, disk)
        })
        .await
        .unwrap_or_default()
    }

    fn current_sample_status(&self) -> SampleStatus {
        self.sample_status
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }

    fn note_sample_result(&self, result: Result<usize>) {
        let mut status = self
            .sample_status
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        match result {
            Ok(written) => {
                status.last_sampled_at = Some(Utc::now().to_rfc3339());
                status.last_error = None;
                if written > 0 {
                    status.sample_generation = status.sample_generation.saturating_add(1);
                }
            }
            Err(err) => {
                status.last_error = Some(sanitize_sample_error(&err));
            }
        }
    }

    pub async fn current_providers(&self, force: bool) -> Vec<ProviderQuota> {
        let _gate = self.fetch_gate.lock().await;
        if !force {
            let cache = self
                .cache
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if cache
                .fetched_at
                .is_some_and(|t| t.elapsed() < FETCH_CACHE_TTL)
                && !cache
                    .providers
                    .iter()
                    .any(|p| p.source.as_deref() == Some("agy-cli"))
            {
                return cache.providers.clone();
            }
        }

        let snap = self.usage.snapshot();
        let app = AppSettings::load_from_dir(&snap.data_dir).unwrap_or_default();
        let codex_roots: Vec<PathBuf> = snap
            .source_roots
            .get(&Tool::Codex)
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .map(PathBuf::from)
            .collect();
        let kimi_roots: Vec<PathBuf> = snap
            .source_roots
            .get(&Tool::KimiCode)
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .map(PathBuf::from)
            .collect();
        let antigravity_roots = snap
            .source_roots
            .get(&Tool::Antigravity)
            .into_iter()
            .flatten()
            .map(PathBuf::from)
            .collect();

        let (codex, kimi, extra_kimi, antigravity) = tokio::join!(
            self.fetch_codex(&snap.data_dir, &codex_roots, app.codex_quota_oauth),
            self.fetch_kimi(&snap.data_dir, &kimi_roots, &app.kimi_api_key),
            futures_util::future::join_all(
                app.kimi_quota_accounts
                    .iter()
                    .filter(|(_, account)| !account.api_key.is_empty())
                    .map(|(key, account)| {
                        self.fetch_named_kimi_account(
                            &snap.data_dir,
                            &account.api_key,
                            format!("kimi:{key}"),
                            format!("Kimi Code · {}", account.label),
                        )
                    })
            ),
            antigravity::fetch_all(
                &snap.data_dir,
                antigravity_roots,
                app.enable_agy_cli_quota,
                force,
            ),
        );
        let mut providers = vec![codex, kimi];
        providers.extend(antigravity);
        providers.extend(extra_kimi);
        {
            let mut cache = self
                .cache
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            cache.fetched_at = Some(Instant::now());
            cache.providers.clone_from(&providers);
        }
        providers
    }

    async fn sample_once(self: &Arc<Self>, force: bool) -> Vec<ProviderQuota> {
        let providers = self.current_providers(force).await;
        if self.usage.is_legacy() {
            return providers;
        }
        let data_dir = self.usage.snapshot().data_dir;
        let svc = Arc::clone(self);
        let to_store = providers.clone();
        let outcome = tokio::task::spawn_blocking(move || {
            let _guard = svc
                .storage
                .lock()
                .map_err(|_| anyhow::anyhow!("quota storage lock poisoned"))?;
            record_auto_samples(&data_dir, &to_store)
        })
        .await;
        match outcome {
            Ok(result) => self.note_sample_result(result),
            Err(_) => self.note_sample_result(Err(anyhow::anyhow!("quota sampler task failed"))),
        }
        providers
    }

    async fn fetch_codex(
        &self,
        data_dir: &Path,
        roots: &[PathBuf],
        use_oauth: bool,
    ) -> ProviderQuota {
        let roots_owned = roots.to_vec();
        let auth = tokio::task::spawn_blocking(move || {
            roots_owned.iter().find_map(|root| read_codex_auth(root))
        })
        .await
        .ok()
        .flatten();
        let account_key = codex_account_key(auth.as_ref());

        let oauth_reason = if use_oauth {
            match self
                .fetch_codex_wham(data_dir, auth.as_ref(), &account_key)
                .await
            {
                Ok(wham) => return wham,
                Err(reason) => reason,
            }
        } else {
            "oauth_disabled_no_rollout".into()
        };

        let roots_owned = roots.to_vec();
        let account_clone = account_key.clone();
        let rollout = tokio::task::spawn_blocking(move || {
            scan_codex_rollout_quota(&roots_owned, &account_clone)
        })
        .await
        .unwrap_or(Err("rollout_read_failed"));
        let reason = match rollout {
            Ok(q) => return q,
            Err("rollout_empty") if !use_oauth || oauth_reason == "not_signed_in" => {
                "rollout_empty".into()
            }
            Err("rollout_read_failed") => "rollout_read_failed".into(),
            Err(_) => oauth_reason,
        };

        if let Some(cached) = read_cached_provider(&data_dir.join("codex-quota.json"), &account_key)
        {
            return cached;
        }

        ProviderQuota {
            provider: "openai".to_owned(),
            tool: "codex".to_owned(),
            label: "Codex (OpenAI)".to_owned(),
            available: false,
            reason: Some(reason),
            source: None,
            plan_type: None,
            credits_balance: None,
            reset_credits: None,
            account_key,
            fetched_at: None,
            windows: Vec::new(),
            device: default_local_device(),
            device_label: default_local_device_label(),
            account_state: None,
        }
    }

    async fn fetch_codex_wham(
        &self,
        data_dir: &Path,
        auth: Option<&CodexAuth>,
        account_key: &str,
    ) -> Result<ProviderQuota, String> {
        self.fetch_codex_wham_at(
            data_dir,
            account_key,
            auth.ok_or("not_signed_in")?,
            CODEX_WHAM_URL,
            CODEX_RESET_CREDITS_URL,
            Duration::from_secs(5),
        )
        .await
    }

    async fn fetch_codex_wham_at(
        &self,
        data_dir: &Path,
        account_key: &str,
        auth: &CodexAuth,
        usage_url: &str,
        detail_url: &str,
        detail_timeout: Duration,
    ) -> Result<ProviderQuota, String> {
        let request = |url: &str| {
            let mut req = self.http.get(url).bearer_auth(&auth.access_token);
            if let Some(ref acct) = auth.account_id {
                req = req.header("ChatGPT-Account-Id", acct);
            }
            req
        };
        let body = fetch_quota_json(request(usage_url)).await?;
        let now = Utc::now();
        let mut quota = parse_codex_wham_at(&body, account_key, now).ok_or("empty")?;
        if let Some(credits) = quota.reset_credits.as_mut() {
            self.enrich_reset_credits(
                account_key,
                credits,
                now,
                request(detail_url).timeout(detail_timeout),
            )
            .await;
        }
        write_cached_provider(&data_dir.join("codex-quota.json"), &quota);
        archive_verified_provider(data_dir, &quota);
        Ok(quota)
    }

    async fn enrich_reset_credits(
        &self,
        account_key: &str,
        credits: &mut ResetCredits,
        now: DateTime<Utc>,
        request: reqwest::RequestBuilder,
    ) {
        use ResetCreditDetailState::{Available, SignInExpired, Unavailable};
        // Never share detail across logins when the account has no verified identity.
        let cacheable = account_key != "openai:default";
        if cacheable {
            let mut cache = self
                .reset_credits_cache
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Some((at, cached)) = cache.get(account_key)
                && at.elapsed() < RESET_CREDITS_TTL
                && cached.available_count == credits.available_count
                && cached.detail_state == Available
            {
                credits.clone_from(cached);
                credits.observed_at = now.to_rfc3339();
                credits.expiring_within_7d = Some(credits.expiring_soon(now));
                return;
            }
            // Invalidate on any count change, including a transition through zero.
            cache.remove(account_key);
        }
        if credits.available_count == 0 {
            return;
        }
        credits.detail_state = match fetch_quota_json(request).await {
            Ok(body) => credits.apply_detail(&body, now).unwrap_or(Unavailable),
            Err(reason) if matches!(reason.as_str(), "http_401" | "http_403") => SignInExpired,
            Err(_) => Unavailable,
        };
        if cacheable && credits.detail_state == Available {
            let mut cache = self
                .reset_credits_cache
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if cache.len() >= 32
                && let Some(oldest) = cache
                    .iter()
                    .min_by_key(|(_, (at, _))| *at)
                    .map(|(key, _)| key.clone())
            {
                cache.remove(&oldest);
            }
            cache.insert(account_key.to_owned(), (Instant::now(), credits.clone()));
        }
    }

    async fn fetch_kimi_me(&self, usage_url: &str, bearer: &str) -> KimiMeInfo {
        let me_url = kimi_me_url(usage_url);
        let cache_key = hex::encode(Sha256::digest(format!("{me_url}\n{bearer}").as_bytes()));
        if let Some(hit) = self
            .kimi_me_cache
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(&cache_key)
            .filter(|(ts, _)| ts.elapsed() < KIMI_ME_CACHE_TTL)
            .map(|(_, info)| info.clone())
        {
            return hit;
        }
        let info = match self.http.get(&me_url).bearer_auth(bearer).send().await {
            Ok(resp) if resp.status().is_success() => resp
                .json::<Value>()
                .await
                .ok()
                .map(|val| parse_kimi_me_body(&val))
                .unwrap_or_default(),
            _ => KimiMeInfo::default(),
        };
        if info.user_id.is_some() || info.user_level_name.is_some() {
            let mut guard = self
                .kimi_me_cache
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if guard.len() >= 32 {
                guard.clear();
            }
            guard.insert(cache_key, (Instant::now(), info.clone()));
        }
        info
    }

    async fn fetch_kimi(&self, data_dir: &Path, roots: &[PathBuf], api_key: &str) -> ProviderQuota {
        let cache = data_dir.join("kimi-quota.json");
        let label = "Kimi Code".to_owned();
        let quota = if api_key.is_empty() {
            match kimi_auth::access_token(&self.http, roots, false).await {
                Ok(auth) => {
                    let jwt_uid = kimi_auth::extract_jwt_user_id(&auth.bearer);
                    let fallback_key = match jwt_uid.as_deref() {
                        Some(uid) => private_account_key("kimi", uid.as_bytes()),
                        None => private_account_key("kimi", auth.root.to_string_lossy().as_bytes()),
                    };
                    let (mut first, me) = tokio::join!(
                        self.fetch_kimi_account_at(
                            &auth.usage_url,
                            &auth.bearer,
                            fallback_key.clone(),
                            label.clone(),
                            "oauth",
                        ),
                        self.fetch_kimi_me(&auth.usage_url, &auth.bearer),
                    );
                    if let Some(uid) = me.user_id.as_deref() {
                        first.account_key = private_account_key("kimi", uid.as_bytes());
                    }
                    if me.user_level_name.is_some() {
                        first.plan_type.clone_from(&me.user_level_name);
                    }
                    // If the 15-minute access token was rejected with 401 before local `expires_at`,
                    // force one serialized OAuth refresh and retry once.
                    if !first.available && first.reason.as_deref() == Some("http_401") {
                        match kimi_auth::access_token(&self.http, roots, true).await {
                            Ok(refreshed) => {
                                let (mut retried, retry_me) = tokio::join!(
                                    self.fetch_kimi_account_at(
                                        &refreshed.usage_url,
                                        &refreshed.bearer,
                                        first.account_key,
                                        label,
                                        "oauth",
                                    ),
                                    self.fetch_kimi_me(&refreshed.usage_url, &refreshed.bearer),
                                );
                                if let Some(uid) = retry_me.user_id.as_deref() {
                                    retried.account_key =
                                        private_account_key("kimi", uid.as_bytes());
                                }
                                if retry_me.user_level_name.is_some() {
                                    retried.plan_type = retry_me.user_level_name;
                                }
                                retried
                            }
                            Err(reason) => {
                                first.reason = Some(reason);
                                first
                            }
                        }
                    } else {
                        first
                    }
                }
                Err(reason) => {
                    let key = kimi_auth::peek_jwt_user_id(roots).map_or_else(
                        || "kimi:default".to_owned(),
                        |uid| private_account_key("kimi", uid.as_bytes()),
                    );
                    unavailable_kimi(key, label, "oauth", &reason)
                }
            }
        } else {
            let fallback_key = private_account_key("kimi", api_key.as_bytes());
            let (mut quota, me) = tokio::join!(
                self.fetch_kimi_account_at(
                    KIMI_USAGES_URL,
                    api_key,
                    fallback_key,
                    label,
                    "api-key",
                ),
                self.fetch_kimi_me(KIMI_USAGES_URL, api_key),
            );
            // Resolve canonical user_id from `/me` so API-key and OAuth devices on the same Kimi
            // account share the exact same `account_key` and merge seamlessly across devices.
            if let Some(uid) = me.user_id.as_deref() {
                quota.account_key = private_account_key("kimi", uid.as_bytes());
            }
            if me.user_level_name.is_some() {
                quota.plan_type = me.user_level_name;
            }
            quota
        };
        if quota.available {
            write_cached_provider(&cache, &quota);
            archive_verified_provider(data_dir, &quota);
            quota
        } else {
            read_cached_provider(&cache, &quota.account_key).unwrap_or(quota)
        }
    }

    async fn fetch_named_kimi_account(
        &self,
        data_dir: &Path,
        api_key: &str,
        account_key: String,
        label: String,
    ) -> ProviderQuota {
        let cache = named_kimi_cache_path(data_dir, &account_key);
        let (mut quota, me) = tokio::join!(
            self.fetch_kimi_account_at(
                KIMI_USAGES_URL,
                api_key,
                account_key.clone(),
                label,
                "api-key",
            ),
            self.fetch_kimi_me(KIMI_USAGES_URL, api_key),
        );
        if me.user_level_name.is_some() {
            quota.plan_type = me.user_level_name;
        }
        if quota.available {
            write_cached_provider(&cache, &quota);
            archive_verified_provider(data_dir, &quota);
            quota
        } else {
            read_cached_provider(&cache, &account_key).unwrap_or(quota)
        }
    }

    async fn fetch_kimi_account_at(
        &self,
        usage_url: &str,
        bearer: &str,
        account_key: String,
        label: String,
        source: &str,
    ) -> ProviderQuota {
        let body = match fetch_quota_json(self.http.get(usage_url).bearer_auth(bearer)).await {
            Ok(body) => body,
            Err(reason) => return unavailable_kimi(account_key, label, source, &reason),
        };
        let mut quota = unavailable_kimi(account_key, label, source, "empty");
        quota.windows = parse_kimi_usage_body(&body);
        quota.available = !quota.windows.is_empty();
        if quota.available {
            quota.reason = None;
        }
        quota.fetched_at = Some(Utc::now().to_rfc3339());
        quota
    }

    #[allow(clippy::too_many_lines)]
    fn compute_capacities(
        &self,
        providers: &[ProviderQuota],
        device_scope: &str,
    ) -> BTreeMap<String, CapacitySnapshot> {
        let snap = self.usage.snapshot();
        let app_settings = AppSettings::load_from_dir(&snap.data_dir).unwrap_or_default();
        let enabled = |device: &str| session_peer_enabled(&app_settings, device) != Some(false);
        let eligible = |p: &&ProviderQuota| {
            matches!(p.provider.as_str(), "openai" | "kimi" | "antigravity")
                && !is_named_kimi(p)
                && enabled(&p.device)
        };
        let keys: Vec<String> = providers
            .iter()
            .filter(eligible)
            .map(|p| format!("{}:{}:{}", p.device, p.provider, p.account_key))
            .collect();
        if keys.is_empty() {
            return BTreeMap::new();
        }
        let sample_gen = self.current_sample_status().sample_generation;
        let usage_rev = self.usage.status().revision;
        let peer_gen = self
            .usage
            .query()
            .peer_cache()
            .map_or(0, crate::sync::PeerCache::generation);
        let visibility = self.usage.query().visibility_for(&app_settings);
        let visibility_version = visibility.visibility_version();
        let sources_key =
            serde_json::to_string(&app_settings.quota_estimation_sources).unwrap_or_default();
        let pricing = self.usage.query().current_pricing().unwrap_or_default();
        let pricing_key = serde_json::to_string(&pricing).unwrap_or_default();
        let cache_key = format!(
            "v{ALGORITHM_VERSION}|{device_scope}|{sample_gen}|{usage_rev}|{peer_gen}|{visibility_version}|{}|{}|{}",
            keys.join(","),
            pricing_key,
            sources_key
        );
        {
            let guard = self
                .capacity_cache
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if guard.key == cache_key {
                return guard.capacities.clone();
            }
        }
        let mut all_samples = load_samples(&snap.data_dir);
        all_samples.retain(|s| {
            let device = s.device.as_deref().unwrap_or("local");
            enabled(device) && visibility.matches(device, None)
        });
        let peer_summaries: Vec<_> = visibility
            .summaries
            .iter()
            .filter(|peer| enabled(&peer.device) && visibility.is_peer_visible(&peer.device))
            .collect();
        let now_ms = Utc::now().timestamp_millis();

        for peer in &peer_summaries {
            all_samples.extend(peer.peer_quota_samples());
        }
        dedupe_samples(&mut all_samples);
        let (min_ms, max_ms) = all_samples
            .iter()
            .filter(|sample| {
                providers.iter().filter(eligible).any(|provider| {
                    provider.provider == sample.provider
                        && estimator::account_key_matches(
                            &provider.provider,
                            &sample.account_key,
                            &provider.account_key,
                        )
                })
            })
            .map(|sample| sample_time(&sample.sampled_at))
            .fold((i64::MAX, i64::MIN), |(lo, hi), t| (lo.min(t), hi.max(t)));

        let local_tagged_records = if min_ms < max_ms {
            self.load_usage_entries_tagged(min_ms, max_ms.saturating_add(1), &pricing)
        } else {
            Vec::new()
        };

        let mut out = BTreeMap::new();
        for p in providers.iter().filter(eligible) {
            if out.contains_key(&p.account_key) {
                continue;
            }
            let custom = app_settings.quota_estimation_sources.get(&p.account_key);
            let selected_devices: Option<Vec<String>> = match custom {
                Some(cfg) if !cfg.devices.is_empty() => Some(cfg.devices.clone()),
                _ if device_scope == "all" => None,
                _ => Some(
                    device_scope
                        .split(',')
                        .map(|s| s.trim().to_owned())
                        .collect(),
                ),
            };
            let allowed_tools: Option<Vec<dm_core::Tool>> = custom
                .filter(|cfg| !cfg.tools.is_empty())
                .map(|cfg| {
                    cfg.tools
                        .iter()
                        .filter_map(|id| dm_core::Tool::from_id(id))
                        .collect::<Vec<_>>()
                })
                .filter(|v| !v.is_empty());

            let account_devices: Vec<_> = providers
                .iter()
                .filter(eligible)
                .filter(|card| card.provider == p.provider && card.account_key == p.account_key)
                .map(|card| card.device.clone())
                .collect();
            let selected = |device: &str| {
                matches_account_device(Some(device), &account_devices)
                    && selected_devices.as_deref().is_none_or(|devices| {
                        devices.iter().any(|d| visibility.matches(device, Some(d)))
                    })
            };
            let samples: Vec<_> = all_samples
                .iter()
                .filter(|sample| selected(sample.device.as_deref().unwrap_or("local")))
                .cloned()
                .collect();

            let mut records: Vec<UsageEntry> = local_tagged_records
                .iter()
                .filter(|entry| {
                    matches_account_device(entry.device.as_deref(), &account_devices)
                        && entry.device.as_deref().is_none_or(|dev| {
                            matches_selected_local_device(dev, selected_devices.as_deref())
                        })
                })
                .cloned()
                .collect();

            if min_ms < max_ms {
                for peer in &peer_summaries {
                    if !selected(&peer.device) {
                        continue;
                    }
                    records.extend(peer.peer_quota_usage_entries(min_ms, max_ms.saturating_add(1)));
                }
            }
            records.sort_unstable_by_key(|r| r.time);

            let cap = estimate_capacity_with_tools(
                &p.provider,
                &samples,
                &records,
                Some(&p.account_key),
                now_ms,
                &pricing,
                allowed_tools.as_deref(),
            );
            out.insert(p.account_key.clone(), cap);
        }
        let mut guard = self
            .capacity_cache
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        guard.key = cache_key;
        guard.capacities.clone_from(&out);
        out
    }

    #[allow(clippy::cast_precision_loss)]
    fn load_usage_entries_tagged(
        &self,
        from: i64,
        to: i64,
        pricing: &dm_core::PriceSettings,
    ) -> Vec<UsageEntry> {
        let allowed = self.usage.query().device_visibility().visible_sql_devices();
        let filter = Filter {
            empty: allowed.as_ref().is_some_and(Vec::is_empty),
            local_device: allowed.unwrap_or_default(),
            from: Some(from),
            to: Some(to),
            ..Filter::default()
        };
        let query = self.usage.query();
        let mut records = Vec::new();
        let mut position = RecordPage::Offset(0);
        let mut total = None;
        loop {
            let Ok(page) = query
                .reader()
                .records_with_total(&filter, 4096, position, pricing, total)
            else {
                return Vec::new();
            };
            records.extend(page.rows.into_iter().map(|row| {
                UsageEntry {
                    device: Some(
                        row.record
                            .metadata
                            .device
                            .filter(|id| !id.is_empty())
                            .unwrap_or_else(default_local_device),
                    ),
                    time: row.record.time,
                    tool: row.record.tool,
                    model_resolved: row.record.model_resolved,
                    input_other: row.record.tokens.input_other as f64,
                    input_cache_read: row.record.tokens.input_cache_read as f64,
                    input_cache_creation: row.record.tokens.input_cache_creation as f64,
                    output: row.record.tokens.output as f64,
                    cost_cny: row.quote.cost_cny,
                }
            }));
            let Some(cursor) = page.next_cursor else {
                break;
            };
            position = RecordPage::After(cursor);
            total = Some(page.total);
        }
        records
    }
}

fn matches_selected_local_device(device_id: &str, selected: Option<&[String]>) -> bool {
    let Some(devs) = selected else {
        return true;
    };
    if device_id.is_empty() {
        return devs.iter().any(|d| d == "local");
    }
    let lower = device_id.to_ascii_lowercase();
    devs.iter().any(|d| {
        let dl = d.to_ascii_lowercase();
        dl == lower
            || (lower.starts_with("wsl:")
                && (dl == "wsl" || lower.starts_with(&format!("wsl:{dl}:"))))
    })
}

fn private_account_key(provider: &str, identifier: &[u8]) -> String {
    let digest = hex::encode(Sha256::digest(identifier));
    format!("{provider}:default:{digest:.16}")
}

fn is_named_kimi(quota: &ProviderQuota) -> bool {
    quota.provider == "kimi"
        && quota.account_key != "kimi:default"
        && !quota.account_key.starts_with("kimi:default:")
}

fn request_reason(error: &reqwest::Error) -> String {
    if error.is_timeout() {
        "timeout".into()
    } else if let Some(status) = error.status() {
        format!("http_{}", status.as_u16())
    } else {
        "fetch_failed".into()
    }
}

async fn fetch_quota_json(request: reqwest::RequestBuilder) -> Result<Value, String> {
    let response = request.send().await.map_err(|e| request_reason(&e))?;
    if !response.status().is_success() {
        return Err(format!("http_{}", response.status().as_u16()));
    }
    response.json().await.map_err(|e| request_reason(&e))
}

fn unavailable_kimi(
    account_key: String,
    label: String,
    source: &str,
    reason: &str,
) -> ProviderQuota {
    ProviderQuota {
        provider: "kimi".to_owned(),
        tool: "kimi-code".to_owned(),
        label,
        available: false,
        reason: Some(reason.to_owned()),
        source: Some(source.to_owned()),
        plan_type: None,
        credits_balance: None,
        reset_credits: None,
        account_key,
        fetched_at: None,
        windows: Vec::new(),
        device: default_local_device(),
        device_label: default_local_device_label(),
        account_state: None,
    }
}

struct CodexAuth {
    access_token: String,
    account_id: Option<String>,
}

fn read_codex_auth(home: &Path) -> Option<CodexAuth> {
    let text = fs::read_to_string(home.join("auth.json")).ok()?;
    let val: Value = serde_json::from_str(&text).ok()?;
    let tokens = val.get("tokens")?;
    let access_token = tokens.get("access_token")?.as_str()?.trim().to_owned();
    if access_token.is_empty() {
        return None;
    }
    let account_id = tokens
        .get("account_id")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    Some(CodexAuth {
        access_token,
        account_id,
    })
}

fn codex_account_key(auth: Option<&CodexAuth>) -> String {
    let Some(account_id) = auth.and_then(|a| a.account_id.as_deref()) else {
        return "openai:default".to_owned();
    };
    let hex_str = hex::encode(Sha256::digest(account_id.as_bytes()));
    format!("openai:{hex_str:.16}")
}

fn normalize_codex_plan(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 40 {
        return None;
    }
    let normalized = match trimmed.to_ascii_lowercase().as_str() {
        "free" => "Free".to_owned(),
        "go" => "Go".to_owned(),
        "plus" => "Plus".to_owned(),
        "prolite" | "pro_lite" | "pro-lite" | "pro_5x" | "pro-5x" | "pro100" | "pro_100" => {
            "Pro 5x".to_owned()
        }
        "pro" | "pro_20x" | "pro-20x" | "pro200" | "pro_200" => "Pro 20x".to_owned(),
        "team" => "Team".to_owned(),
        "edu" => "Edu".to_owned(),
        "enterprise" => "Enterprise".to_owned(),
        _ => {
            let mut chars = trimmed.chars();
            let first = chars.next()?;
            format!("{}{}", first.to_uppercase(), chars.as_str())
        }
    };
    Some(normalized)
}

fn extract_codex_plan_from_id_token(id_token: &str) -> Option<String> {
    let payload_b64 = id_token.split('.').nth(1)?;
    let decoded = URL_SAFE_NO_PAD.decode(payload_b64).ok()?;
    let claims: Value = serde_json::from_slice(&decoded).ok()?;
    claims
        .get("https://api.openai.com/auth")
        .and_then(|auth| auth.get("chatgpt_plan_type"))
        .and_then(Value::as_str)
        .and_then(normalize_codex_plan)
}

fn extract_codex_auth_plan(roots: &[PathBuf]) -> Option<String> {
    for root in roots {
        let Ok(text) = fs::read_to_string(root.join("auth.json")) else {
            continue;
        };
        let Ok(val) = serde_json::from_str::<Value>(&text) else {
            continue;
        };
        if let Some(plan) = val
            .pointer("/tokens/id_token")
            .and_then(Value::as_str)
            .and_then(extract_codex_plan_from_id_token)
        {
            return Some(plan);
        }
    }
    None
}

fn kimi_me_url(usage_url: &str) -> String {
    let base = usage_url.trim_end_matches('/');
    if let Some(prefix) = base.strip_suffix("/usages") {
        format!("{prefix}/me")
    } else {
        format!("{base}/me")
    }
}

fn parse_kimi_me_body(body: &Value) -> KimiMeInfo {
    let data = body.get("data").filter(|v| v.is_object()).unwrap_or(body);
    let user_id = ["user_id", "userId", "id"]
        .iter()
        .find_map(|key| data.get(*key).and_then(Value::as_str))
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 128)
        .map(str::to_owned);
    let user_level_name = data
        .get("user_level_name")
        .or_else(|| data.get("userLevelName"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 40)
        .map(str::to_owned);
    KimiMeInfo {
        user_id,
        user_level_name,
    }
}

fn parse_epoch_iso(val: Option<&Value>) -> Option<String> {
    let val = val?;
    if let Some(s) = val.as_str() {
        let trimmed = s.trim();
        if !trimmed.is_empty() {
            if let Ok(dt) = DateTime::parse_from_rfc3339(trimmed) {
                return Some(dt.with_timezone(&Utc).to_rfc3339());
            }
        }
    }
    let raw = val.as_f64().or_else(|| val.as_str()?.trim().parse().ok())?;
    if !raw.is_finite() || raw <= 0.0 {
        return None;
    }
    #[allow(clippy::cast_possible_truncation)]
    let ms = if raw < 20_000_000_000.0 {
        (raw * 1000.0) as i64
    } else {
        raw as i64
    };
    DateTime::from_timestamp_millis(ms).map(|dt| dt.to_rfc3339())
}

fn parse_codex_window(obj: Option<&Value>, kind: &str, label: &str) -> Option<QuotaWindow> {
    let obj = obj?.as_object()?;
    let used = obj
        .get("used_percent")
        .or_else(|| obj.get("usedPercent"))
        .and_then(Value::as_f64)?;
    if !used.is_finite() {
        return None;
    }
    let resets_at = parse_epoch_iso(
        obj.get("resets_at")
            .or_else(|| obj.get("reset_at"))
            .or_else(|| obj.get("resetsAt")),
    );
    Some(QuotaWindow {
        kind: kind.to_owned(),
        label: label.to_owned(),
        used_percent: used.clamp(0.0, 100.0),
        resets_at,
    })
}

impl ResetCredits {
    pub(crate) fn valid_for_sync(&self) -> bool {
        let valid_time = |s: &str| s.len() <= 40 && DateTime::parse_from_rfc3339(s).is_ok();
        self.available_count <= 10_000
            && valid_time(&self.observed_at)
            && self.next_expiry_at.as_deref().is_none_or(valid_time)
            && self
                .expiring_within_7d
                .is_none_or(|n| n <= self.available_count)
            && self.expires.as_ref().is_none_or(|groups| {
                groups.len() <= 64
                    && groups.iter().all(|g| {
                        g.count > 0
                            && g.count <= self.available_count
                            && g.expires_at.as_deref().is_none_or(valid_time)
                    })
                    && groups.iter().map(|g| g.count).sum::<u32>() == self.available_count
            })
    }

    fn from_usage(body: &Value, now: DateTime<Utc>) -> Option<Self> {
        let count = body
            .get("rate_limit_reset_credits")?
            .get("available_count")?;
        let available_count = if let Some(n) = count.as_u64() {
            u32::try_from(n).ok()?
        } else {
            let n = count.as_f64()?;
            if !(0.0..=f64::from(u32::MAX)).contains(&n) || n.fract() != 0.0 {
                return None;
            }
            #[expect(
                clippy::cast_possible_truncation,
                clippy::cast_sign_loss,
                reason = "checked integral u32 range above"
            )]
            let count = n as u32;
            count
        };
        let empty = available_count == 0;
        Some(Self {
            available_count,
            observed_at: now.to_rfc3339(),
            detail_state: if empty {
                ResetCreditDetailState::Available
            } else {
                ResetCreditDetailState::NotRequested
            },
            next_expiry_at: None,
            expiring_within_7d: empty.then_some(0),
            expires: empty.then(Vec::new),
        })
    }

    fn expiring_soon(&self, now: DateTime<Utc>) -> u32 {
        let cutoff = now + Days::new(7);
        self.expires
            .iter()
            .flatten()
            .filter(|group| {
                group
                    .expires_at
                    .as_deref()
                    .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
                    .is_some_and(|at| at >= now && at <= cutoff)
            })
            .map(|group| group.count)
            .sum()
    }

    fn apply_detail(&mut self, body: &Value, now: DateTime<Utc>) -> Option<ResetCreditDetailState> {
        let mut groups = BTreeMap::new();
        let mut permanent = 0;
        let mut seen = 0_u32;
        for credit in body.get("credits")?.as_array()? {
            if credit.get("status").and_then(Value::as_str) != Some("available")
                || credit
                    .get("id")
                    .and_then(Value::as_str)
                    .is_none_or(|id| id.trim().is_empty())
            {
                continue;
            }
            seen = seen.checked_add(1)?;
            match credit.get("expires_at") {
                None | Some(Value::Null) => permanent += 1,
                Some(value) => {
                    let iso = parse_epoch_iso(Some(value))?;
                    let at = DateTime::parse_from_rfc3339(&iso).ok()?.to_utc();
                    *groups.entry(at).or_insert(0) += 1;
                }
            }
        }
        if seen != self.available_count {
            return Some(ResetCreditDetailState::Partial);
        }
        let mut expires: Vec<_> = groups
            .into_iter()
            .map(|(at, count)| ResetCreditExpiry {
                count,
                expires_at: Some(at.to_rfc3339()),
            })
            .collect();
        self.next_expiry_at = expires.first().and_then(|g| g.expires_at.clone());
        if permanent > 0 {
            expires.push(ResetCreditExpiry {
                count: permanent,
                expires_at: None,
            });
        }
        self.expires = Some(expires);
        self.expiring_within_7d = Some(self.expiring_soon(now));
        Some(ResetCreditDetailState::Available)
    }
}

fn parse_codex_wham_at(
    body: &Value,
    account_key: &str,
    now: DateTime<Utc>,
) -> Option<ProviderQuota> {
    let rl = body.get("rate_limit")?;
    let mut windows = Vec::new();
    if let Some(w) = parse_codex_window(rl.get("primary_window"), "session", "5-hour") {
        windows.push(w);
    }
    if let Some(w) = parse_codex_window(rl.get("secondary_window"), "weekly", "Weekly") {
        windows.push(w);
    }
    if windows.is_empty() {
        return None;
    }
    let credits_balance = body.get("credits").and_then(|c| pick_f64(c, &["balance"]));
    let plan_type = body
        .get("plan_type")
        .and_then(Value::as_str)
        .and_then(normalize_codex_plan);
    Some(ProviderQuota {
        provider: "openai".to_owned(),
        tool: "codex".to_owned(),
        label: "Codex (OpenAI)".to_owned(),
        available: true,
        reason: None,
        source: Some("wham".to_owned()),
        plan_type,
        credits_balance,
        reset_credits: ResetCredits::from_usage(body, now),
        account_key: account_key.to_owned(),
        fetched_at: Some(now.to_rfc3339()),
        windows,
        device: default_local_device(),
        device_label: default_local_device_label(),
        account_state: None,
    })
}

fn scan_codex_rollout_quota(
    roots: &[PathBuf],
    account_key: &str,
) -> Result<ProviderQuota, &'static str> {
    let auth_plan = extract_codex_auth_plan(roots);
    let mut candidates: Vec<(std::time::SystemTime, PathBuf)> = Vec::new();
    for root in roots {
        let sessions = root.join("sessions");
        collect_jsonl_files(&sessions, 0, &mut candidates);
    }
    if candidates.is_empty() {
        return Err("no_rollout");
    }
    candidates.sort_unstable_by_key(|a| std::cmp::Reverse(a.0));

    for (_, path) in candidates.into_iter().take(10) {
        if let Some((windows, fetched_at, rollout_plan)) = extract_latest_codex_rate_limits(&path) {
            return Ok(ProviderQuota {
                provider: "openai".to_owned(),
                tool: "codex".to_owned(),
                label: "Codex (OpenAI)".to_owned(),
                available: true,
                reason: None,
                source: Some("rollout".to_owned()),
                plan_type: rollout_plan.or(auth_plan),
                credits_balance: None,
                reset_credits: None,
                account_key: account_key.to_owned(),
                fetched_at: Some(fetched_at),
                windows,
                device: default_local_device(),
                device_label: default_local_device_label(),
                account_state: None,
            });
        }
    }
    Err("rollout_empty")
}

fn collect_jsonl_files(dir: &Path, depth: u8, out: &mut Vec<(std::time::SystemTime, PathBuf)>) {
    if depth > 4 {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if meta.is_dir() {
            collect_jsonl_files(&path, depth + 1, out);
        } else if path
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("jsonl"))
        {
            if let Ok(mtime) = meta.modified() {
                out.push((mtime, path));
            }
        }
    }
}

fn extract_latest_codex_rate_limits(
    path: &Path,
) -> Option<(Vec<QuotaWindow>, String, Option<String>)> {
    const TAIL_BYTES: u64 = 256 * 1024;
    let mut file = File::open(path).ok()?;
    let start = file.metadata().ok()?.len().saturating_sub(TAIL_BYTES);
    file.seek(SeekFrom::Start(start)).ok()?;
    let mut buf = Vec::new();
    file.take(TAIL_BYTES).read_to_end(&mut buf).ok()?;

    for line in buf.split(|&byte| byte == b'\n').rev() {
        let Ok(line) = std::str::from_utf8(line) else {
            continue;
        };
        let trimmed = line.trim();
        if !trimmed.contains("rate_limits") {
            continue;
        }
        let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let payload = val.get("payload").unwrap_or(&val);
        let Some(rl) = payload.get("rate_limits") else {
            continue;
        };
        let mut windows = Vec::new();
        if let Some(w) = parse_codex_window(rl.get("primary"), "session", "5-hour") {
            windows.push(w);
        }
        if let Some(w) = parse_codex_window(rl.get("secondary"), "weekly", "Weekly") {
            windows.push(w);
        }
        if let Some(ts) = parse_epoch_iso(val.get("timestamp")).filter(|_| !windows.is_empty()) {
            let plan = rl
                .get("plan_type")
                .and_then(Value::as_str)
                .and_then(normalize_codex_plan);
            return Some((windows, ts, plan));
        }
    }
    None
}

fn quota_path_matches(provider: &str, tool: &str) -> bool {
    match tool {
        "" | "all" => true,
        "codex" => provider == "openai",
        "kimi-code" => provider == "kimi",
        _ => provider == tool,
    }
}

fn pick_f64(obj: &Value, keys: &[&str]) -> Option<f64> {
    for key in keys {
        if let Some(v) = obj.get(*key) {
            if let Some(n) = v.as_f64() {
                if n.is_finite() {
                    return Some(n);
                }
            }
            if let Some(s) = v.as_str() {
                if let Ok(n) = s.trim().replace([',', '$'], "").parse::<f64>() {
                    if n.is_finite() {
                        return Some(n);
                    }
                }
            }
        }
    }
    None
}

fn kimi_used_percent(detail: &Value) -> Option<f64> {
    let used = pick_f64(
        detail,
        &[
            "used",
            "usedValue",
            "used_value",
            "usedAmount",
            "used_amount",
            "currentValue",
            "current_value",
        ],
    );
    let limit = pick_f64(
        detail,
        &[
            "limit",
            "limitValue",
            "limit_value",
            "total",
            "totalValue",
            "total_value",
            "quota",
            "max",
        ],
    );
    if let Some(lim) = limit {
        if lim > 0.0 {
            if let Some(u) = used {
                return Some((u / lim * 100.0).clamp(0.0, 100.0));
            }
            if let Some(rem) = pick_f64(detail, &["remaining", "remainingValue", "remaining_value"])
            {
                return Some(((lim - rem) / lim * 100.0).clamp(0.0, 100.0));
            }
        }
    }
    pick_f64(
        detail,
        &[
            "percent",
            "percentage",
            "usedPercent",
            "used_percent",
            "usagePercentage",
        ],
    )
    .map(|p| p.clamp(0.0, 100.0))
}

fn parse_kimi_usage_body(body: &Value) -> Vec<QuotaWindow> {
    let data = body.get("data").filter(|v| v.is_object()).unwrap_or(body);
    let mut windows = Vec::new();
    let reset_keys = ["reset_at", "resetAt", "resetTime", "reset_time"];

    if let Some(usage) = data.get("usage").filter(|v| v.is_object()) {
        if let Some(pct) = kimi_used_percent(usage) {
            let resets_at = reset_keys
                .iter()
                .find_map(|k| parse_epoch_iso(usage.get(*k)));
            windows.push(QuotaWindow {
                kind: "weekly".to_owned(),
                label: usage
                    .get("name")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("Weekly")
                    .to_owned(),
                used_percent: pct,
                resets_at,
            });
        }
    }

    let limits = [
        "limits",
        "limitInfos",
        "limit_infos",
        "rateLimits",
        "rate_limits",
    ]
    .iter()
    .find_map(|k| data.get(*k).and_then(Value::as_array));
    if let Some(entries) = limits {
        for entry in entries {
            let detail = ["detail", "usage", "quota"]
                .iter()
                .find_map(|k| entry.get(*k).filter(|v| v.is_object()))
                .unwrap_or(entry);
            let Some(pct) = kimi_used_percent(detail) else {
                continue;
            };
            let win = ["window", "period", "rateLimit", "rate_limit"]
                .iter()
                .find_map(|k| entry.get(*k).filter(|v| v.is_object()))
                .unwrap_or(entry);
            let dur = pick_f64(
                win,
                &[
                    "duration",
                    "windowDuration",
                    "window_duration",
                    "size",
                    "value",
                ],
            );
            let unit = ["timeUnit", "time_unit", "unit", "windowUnit"]
                .iter()
                .find_map(|k| win.get(*k).and_then(Value::as_str))
                .unwrap_or_default()
                .to_ascii_uppercase();
            let minutes = dur.and_then(|d| {
                if unit.contains("MIN") {
                    Some(d)
                } else if unit.contains("HOUR") {
                    Some(d * 60.0)
                } else if unit.contains("DAY") {
                    Some(d * 1440.0)
                } else if unit.contains("WEEK") {
                    Some(d * 10_080.0)
                } else {
                    None
                }
            });
            let is_session = minutes.is_some_and(|m| m <= 360.0);
            let resets_at = reset_keys
                .iter()
                .find_map(|k| parse_epoch_iso(detail.get(*k).or_else(|| win.get(*k))));
            windows.push(QuotaWindow {
                kind: if is_session { "session" } else { "weekly" }.to_owned(),
                label: if is_session { "5-hour" } else { "Weekly" }.to_owned(),
                used_percent: pct,
                resets_at,
            });
        }
    }

    // Deduplicate by window kind, preferring entries with resets_at.
    let mut by_kind: BTreeMap<String, QuotaWindow> = BTreeMap::new();
    for w in windows {
        let replace = by_kind
            .get(&w.kind)
            .is_none_or(|prev| prev.resets_at.is_none() && w.resets_at.is_some());
        if replace {
            by_kind.insert(w.kind.clone(), w);
        }
    }
    by_kind.into_values().collect()
}

fn estimator_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("quota-estimator")
}

fn read_cached_provider(path: &Path, account_key: &str) -> Option<ProviderQuota> {
    let mut quota: ProviderQuota = serde_json::from_str(&fs::read_to_string(path).ok()?).ok()?;
    if !estimator::account_key_matches(&quota.provider, &quota.account_key, account_key)
        || !quota.available
        || quota.windows.is_empty()
    {
        return None;
    }
    // Legacy window matching treats openai:default as a wildcard. Account balances cannot.
    if quota.provider == "openai" && quota.account_key != account_key {
        quota.reset_credits = None;
        quota.credits_balance = None;
    }
    if account_key != "kimi:default" && account_key != "antigravity:default" {
        account_key.clone_into(&mut quota.account_key);
    }
    quota.reason = Some("stale".to_owned());
    Some(quota)
}

fn write_cached_provider(path: &Path, quota: &ProviderQuota) {
    write_cache(path, quota);
}

const QUOTA_ACCOUNTS_DIR: &str = "quota-accounts";

/// Validates `(provider, account_key)` for the verified historical account archive.
/// Rejects default/unverified keys and any path-traversal characters.
fn verified_archive_slot(provider: &str, account_key: &str) -> Option<(&'static str, String)> {
    let key = account_key.trim();
    match provider.trim() {
        "antigravity" => {
            let suffix = key.strip_prefix("antigravity:")?;
            if suffix.len() == 16 && suffix.bytes().all(|b| b.is_ascii_hexdigit()) {
                Some(("antigravity", suffix.to_ascii_lowercase()))
            } else {
                None
            }
        }
        "openai" => {
            let suffix = key.strip_prefix("openai:")?;
            if !suffix.is_empty()
                && suffix.len() <= 64
                && suffix != "default"
                && suffix
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
            {
                Some(("openai", suffix.to_ascii_lowercase()))
            } else {
                None
            }
        }
        "kimi" => {
            let suffix = key.strip_prefix("kimi:")?;
            if !suffix.is_empty()
                && suffix.len() <= 64
                && suffix != "default"
                && !suffix.contains("..")
                && suffix
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
            {
                Some(("kimi", suffix.to_ascii_lowercase()))
            } else {
                None
            }
        }
        _ => None,
    }
}

fn archive_path(data_dir: &Path, provider: &str, account_key: &str) -> Option<PathBuf> {
    let (prov, suffix) = verified_archive_slot(provider, account_key)?;
    Some(
        data_dir
            .join(QUOTA_ACCOUNTS_DIR)
            .join(prov)
            .join(format!("{suffix}.json")),
    )
}

/// Persists a verified live provider snapshot into `quota-accounts/{provider}/{hash}.json`
/// so previously observed accounts survive account switches as read-only historical cards.
pub(super) fn archive_verified_provider(data_dir: &Path, quota: &ProviderQuota) {
    if !quota.available || quota.windows.is_empty() {
        return;
    }
    match quota.provider.as_str() {
        "antigravity" => {
            if !antigravity::trusted_cache(quota.source.as_deref()) {
                return;
            }
        }
        "openai" => {
            if quota.source.as_deref() != Some("wham") {
                return;
            }
        }
        "kimi" => {}
        _ => return,
    }
    let Some(path) = archive_path(data_dir, &quota.provider, &quota.account_key) else {
        return;
    };
    let mut clean = quota.clone();
    clean.reason = None;
    clean.account_state = None;
    clean.device = default_local_device();
    clean.device_label = default_local_device_label();
    write_cache(&path, &clean);
}

fn read_archived_providers(data_dir: &Path) -> Vec<ProviderQuota> {
    let mut out = Vec::new();
    let root = data_dir.join(QUOTA_ACCOUNTS_DIR);
    for provider in ["antigravity", "openai", "kimi"] {
        let dir = root.join(provider);
        let Ok(entries) = fs::read_dir(dir) else {
            continue;
        };
        let mut paths: Vec<PathBuf> = entries
            .flatten()
            .map(|entry| entry.path())
            .filter(|path| {
                path.extension()
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("json"))
            })
            .collect();
        paths.sort();
        for path in paths {
            let Ok(bytes) = fs::read(path) else {
                continue;
            };
            let Ok(mut quota) = serde_json::from_slice::<ProviderQuota>(&bytes) else {
                continue;
            };
            if quota.provider != provider
                || verified_archive_slot(&quota.provider, &quota.account_key).is_none()
                || !quota.available
                || quota.windows.is_empty()
            {
                continue;
            }
            if quota.provider == "antigravity"
                && !antigravity::trusted_cache(quota.source.as_deref())
            {
                continue;
            }
            quota.device = default_local_device();
            quota.device_label = default_local_device_label();
            out.push(quota);
        }
    }
    out
}

fn collect_historical_providers(
    data_dir: &Path,
    active_providers: &[ProviderQuota],
    device_filter: Option<&str>,
    provider_filter: Option<&str>,
    account_key_filter: Option<&str>,
) -> Vec<ProviderQuota> {
    // Historical archives belong to local disk; respect explicit non-local device filters.
    if let Some(dev) = device_filter
        && dev != "local"
    {
        return Vec::new();
    }

    let mut active_accounts = BTreeSet::new();
    let mut active_providers_present = BTreeSet::new();
    for p in active_providers {
        if p.available {
            active_accounts.insert((p.provider.clone(), p.account_key.clone()));
            if p.device == "local" {
                active_providers_present.insert(p.provider.clone());
            }
        }
    }

    let mut merged: Vec<ProviderQuota> = Vec::new();
    let mut candidates = read_archived_providers(data_dir);
    candidates.extend(antigravity::read_all_antigravity_caches(data_dir));

    for mut candidate in candidates {
        if verified_archive_slot(&candidate.provider, &candidate.account_key).is_none()
            || !candidate.available
            || candidate.windows.is_empty()
        {
            continue;
        }
        candidate.device = default_local_device();
        candidate.device_label = default_local_device_label();

        if provider_filter.is_some_and(|tool| !quota_path_matches(&candidate.provider, tool)) {
            continue;
        }
        if account_key_filter.is_some_and(|key| {
            !estimator::account_key_matches(&candidate.provider, &candidate.account_key, key)
        }) {
            continue;
        }
        if active_accounts.contains(&(candidate.provider.clone(), candidate.account_key.clone())) {
            continue;
        }

        if let Some(existing) = merged.iter_mut().find(|old| {
            old.provider == candidate.provider && old.account_key == candidate.account_key
        }) {
            if candidate.fetched_at > existing.fetched_at {
                let fallback_plan = existing.plan_type.clone();
                *existing = candidate;
                if existing.plan_type.is_none() {
                    existing.plan_type = fallback_plan;
                }
            } else if existing.plan_type.is_none() {
                existing.plan_type = candidate.plan_type;
            }
        } else {
            merged.push(candidate);
        }
    }

    for item in &mut merged {
        if active_providers_present.contains(&item.provider) {
            item.account_state = Some("switched".to_owned());
            item.reason = Some("historical_switched".to_owned());
        } else {
            item.account_state = Some("cached".to_owned());
            item.reason = Some("stale".to_owned());
        }
    }

    merged.sort_by(|a, b| {
        b.fetched_at
            .cmp(&a.fetched_at)
            .then_with(|| a.provider.cmp(&b.provider))
            .then_with(|| a.account_key.cmp(&b.account_key))
    });
    merged
}

fn remove_archived_provider(data_dir: &Path, provider: &str, account_key: &str) -> usize {
    let mut removed = 0_usize;
    if let Some(path) = archive_path(data_dir, provider, account_key)
        && path.is_file()
        && fs::remove_file(&path).is_ok()
    {
        removed += 1;
    }
    if provider == "antigravity" {
        for path in antigravity::hub_cache_paths(data_dir) {
            let Ok(bytes) = fs::read(&path) else {
                continue;
            };
            let Ok(quota) = serde_json::from_slice::<ProviderQuota>(&bytes) else {
                continue;
            };
            if quota.provider == "antigravity"
                && quota.account_key == account_key
                && fs::remove_file(&path).is_ok()
            {
                removed += 1;
            }
        }
    }
    removed
}

fn write_cache(path: &Path, quota: &impl Serialize) {
    let Some(parent) = path.parent() else {
        return;
    };
    if fs::create_dir_all(parent).is_err() {
        return;
    }
    // A unique sibling avoids collisions between refreshes. persist atomically
    // replaces an existing file on Windows too, and drop cleans up failed writes.
    let Ok(mut tmp) = tempfile::NamedTempFile::new_in(parent) else {
        return;
    };
    if serde_json::to_writer_pretty(&mut tmp, quota).is_ok() && tmp.flush().is_ok() {
        let _ = tmp.persist(path);
    }
}

fn load_samples(data_dir: &Path) -> Vec<QuotaSample> {
    let path = estimator_dir(data_dir).join("samples.jsonl");
    let Ok(file) = File::open(path) else {
        return Vec::new();
    };
    let cutoff = Utc::now().timestamp_millis() - RETENTION_MS;
    let mut out = Vec::new();
    for line in BufReader::new(file).lines().map_while(Result::ok) {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Ok(sample) = serde_json::from_str::<QuotaSample>(trimmed) {
            if sample_time(&sample.sampled_at) >= cutoff
                && (sample.provider != "antigravity"
                    || antigravity::trusted_cache(sample.capture_source.as_deref()))
            {
                out.push(sample);
            }
        }
    }
    out
}

fn append_sample(data_dir: &Path, sample: &QuotaSample) -> Result<()> {
    let dir = estimator_dir(data_dir);
    fs::create_dir_all(&dir)?;
    let path = dir.join("samples.jsonl");
    let mut file = OpenOptions::new().create(true).append(true).open(path)?;
    writeln!(file, "{}", serde_json::to_string(sample)?)?;
    Ok(())
}

fn named_kimi_cache_path(data_dir: &Path, account_key: &str) -> PathBuf {
    let hash = hex::encode(Sha256::digest(account_key.as_bytes()));
    estimator_dir(data_dir).join(format!("kimi-account-{hash:.16}.json"))
}

fn load_disk_cached_providers(data_dir: &Path) -> Vec<ProviderQuota> {
    let app = AppSettings::load_from_dir(data_dir).unwrap_or_default();
    let mut out = Vec::new();
    let mut seen = BTreeSet::new();
    for (filename, provider) in [("codex-quota.json", "openai"), ("kimi-quota.json", "kimi")] {
        if let Ok(bytes) = fs::read(data_dir.join(filename))
            && let Ok(mut quota) = serde_json::from_slice::<ProviderQuota>(&bytes)
            && quota.provider == provider
            && quota.available
            && !quota.windows.is_empty()
        {
            seen.insert((quota.provider.clone(), quota.account_key.clone()));
            quota.reason = Some("stale".into());
            out.push(quota);
        }
    }
    out.extend(antigravity::read_all_antigravity_caches(data_dir));
    if app.enable_agy_cli_quota {
        if let Some(mut q) = antigravity::cached_cli(data_dir) {
            if let Some(hub) = out
                .iter_mut()
                .find(|p| p.provider == q.provider && p.account_key == q.account_key)
            {
                if hub.plan_type.is_none() {
                    hub.plan_type = q.plan_type;
                }
            } else {
                q.reason = Some("stale".into());
                out.push(q);
            }
        }
    }
    for key in app.kimi_quota_accounts.keys() {
        let account_key = format!("kimi:{key}");
        let path = named_kimi_cache_path(data_dir, &account_key);
        if let Some(quota) = read_cached_provider(&path, &account_key) {
            if seen.insert((quota.provider.clone(), quota.account_key.clone())) {
                out.push(quota);
            }
        }
    }
    out
}

fn sanitize_sample_error(err: &anyhow::Error) -> String {
    let msg = err.to_string();
    let short: String = msg.chars().take(160).collect();
    format!("quota_sample_write_failed: {short}")
}

fn sample_identity(identity: &AccountIdentity, source: Option<&str>) -> &'static str {
    if matches!(identity, AccountIdentity::DeviceLocal { .. }) {
        "device-fallback"
    } else if identity::source_requires_verified(source) {
        "verified-account"
    } else if source.is_some() {
        "observed-account"
    } else {
        "legacy-unknown"
    }
}

fn record_auto_samples(data_dir: &Path, providers: &[ProviderQuota]) -> Result<usize> {
    let existing = load_samples(data_dir);
    let history = load_history(data_dir);
    let mut written = 0_usize;

    for p in providers {
        // All annotated snapshots (including cached_*, stale, and historical) are replays.
        if !p.available
            || p.reason.is_some()
            || p.account_state
                .as_deref()
                .is_some_and(|state| state != "current")
        {
            continue;
        }
        let Some(observed_at) = p.fetched_at.as_ref() else {
            continue;
        };
        let Ok(account) = ingest_account("local", &p.provider, &p.account_key, p.source.as_deref())
        else {
            continue;
        };
        let observed_ms = sample_time(observed_at);
        if observed_ms < Utc::now().timestamp_millis() - RETENTION_MS {
            continue;
        }
        for w in &p.windows {
            let last = existing.iter().rev().find(|s| {
                s.provider == p.provider
                    && estimator::account_key_matches(&p.provider, &s.account_key, &p.account_key)
                    && s.window == w.kind
            });
            let should_write = match last {
                None => true,
                Some(prev) => {
                    let prev_ms = sample_time(&prev.sampled_at);
                    observed_ms > prev_ms
                        && ((prev.used_percent - w.used_percent).abs() >= 0.05
                            || prev.resets_at != w.resets_at
                            || observed_ms - prev_ms >= 10 * 60_000)
                }
            };
            if should_write {
                let sample = QuotaSample {
                    provider: p.provider.clone(),
                    window: w.kind.clone(),
                    sampled_at: observed_at.clone(),
                    used_percent: w.used_percent,
                    resets_at: w.resets_at.clone(),
                    account_key: account.identity.to_wire(),
                    source: "auto".to_owned(),
                    capture_source: Some(p.source.as_deref().unwrap_or("unknown").to_owned()),
                    identity_kind: Some(
                        sample_identity(&account.identity, p.source.as_deref()).to_owned(),
                    ),
                    device: Some(account.device.clone()),
                };
                append_sample(data_dir, &sample)?;
                written += 1;
                if matches!(w.kind.as_str(), "session" | "weekly") && !is_named_kimi(p) {
                    record_auto_anchor(data_dir, &history, &existing, &sample)?;
                }
            }
        }
    }
    Ok(written)
}

fn record_auto_anchor(
    data_dir: &Path,
    history: &[Value],
    samples: &[QuotaSample],
    end: &QuotaSample,
) -> Result<()> {
    let end_ms = sample_time(&end.sampled_at);
    let last_ended_at = history
        .iter()
        .find(|item| {
            item["accountKey"]
                .as_str()
                .is_some_and(|k| estimator::account_key_matches(&end.provider, k, &end.account_key))
                && item["window"] == end.window
        })
        .and_then(|item| item["endedAt"].as_str())
        .map(str::to_owned);
    let last_checkpoint = last_ended_at.as_deref().map_or(0, sample_time);
    let mut anchor = end;
    for earlier in samples.iter().rev().filter(|sample| {
        estimator::account_key_matches(&end.provider, &sample.account_key, &end.account_key)
            && sample.window == end.window
    }) {
        let earlier_ms = sample_time(&earlier.sampled_at);
        if earlier_ms < last_checkpoint
            || earlier.resets_at != end.resets_at
            || earlier.used_percent > anchor.used_percent
        {
            break;
        }
        anchor = earlier;
    }
    let dp = end.used_percent - anchor.used_percent;
    let span = end_ms - sample_time(&anchor.sampled_at);
    if dp >= 10.0 || (dp >= 4.0 && span >= 3_600_000) {
        append_history(
            data_dir,
            &json!({
                "id": format!("{}-{}-{end_ms}", end.account_key, end.window),
                "provider": end.provider,
                "accountKey": end.account_key,
                "window": end.window,
                "source": "auto",
                "scope": "local",
                "algorithmVersion": ALGORITHM_VERSION,
                "previousEndAt": last_ended_at,
                "startedAt": anchor.sampled_at,
                "endedAt": end.sampled_at,
                "startUsedPercent": anchor.used_percent,
                "endUsedPercent": end.used_percent,
                "deltaPercent": dp,
            }),
        )?;
    }
    Ok(())
}

fn load_calibrations(data_dir: &Path) -> Vec<CalibrationSession> {
    let path = estimator_dir(data_dir).join("calibration.json");
    fs::read_to_string(path)
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default()
}

fn save_calibrations(data_dir: &Path, items: &[CalibrationSession]) -> Result<()> {
    let dir = estimator_dir(data_dir);
    fs::create_dir_all(&dir)?;
    let path = dir.join("calibration.json");
    let tmp = dir.join("calibration.json.tmp");
    fs::write(&tmp, serde_json::to_string_pretty(items)?)?;
    fs::rename(&tmp, &path)?;
    Ok(())
}

fn load_history(data_dir: &Path) -> Vec<Value> {
    let path = estimator_dir(data_dir).join("history.jsonl");
    let Ok(file) = File::open(path) else {
        return Vec::new();
    };
    let mut items: Vec<Value> = BufReader::new(file)
        .lines()
        .map_while(Result::ok)
        .filter_map(|line| serde_json::from_str::<Value>(line.trim()).ok())
        .collect();
    items.reverse();
    items
}

fn append_history(data_dir: &Path, entry: &Value) -> Result<()> {
    let dir = estimator_dir(data_dir);
    fs::create_dir_all(&dir)?;
    let path = dir.join("history.jsonl");
    let mut file = OpenOptions::new().create(true).append(true).open(path)?;
    writeln!(file, "{entry}")?;
    Ok(())
}

// ── HTTP Route Handlers ────────────────────────────────────────────────────────

#[derive(Default, Deserialize)]
pub struct QuotaQuery {
    #[serde(alias = "tool")]
    pub provider: Option<String>,
    #[serde(rename = "accountKey")]
    pub account_key: Option<String>,
    pub device: Option<String>,
    #[serde(rename = "deviceScope")]
    pub device_scope: Option<String>,
}

fn dedupe_samples(samples: &mut Vec<QuotaSample>) {
    samples.sort_by_key(|s| sample_time(&s.sampled_at));
    let mut seen = BTreeSet::new();
    samples.retain(|s| {
        seen.insert((
            s.provider.clone(),
            s.account_key.clone(),
            s.window.clone(),
            sample_time(&s.sampled_at),
            sample_device_label(s).to_owned(),
        ))
    });
}

fn load_remote_peers_cache(data_dir: &Path) -> Vec<(String, Vec<ProviderQuota>)> {
    let path = data_dir.join(PEER_QUOTAS_CACHE_FILE);
    let Ok(bytes) = fs::read(path) else {
        return Vec::new();
    };
    serde_json::from_slice::<Vec<(String, Vec<ProviderQuota>)>>(&bytes).unwrap_or_default()
}

fn persist_remote_peers_cache(data_dir: &Path, peers: &[(String, Vec<ProviderQuota>)]) {
    if fs::create_dir_all(data_dir).is_err() {
        return;
    }
    let Ok(bytes) = serde_json::to_vec(peers) else {
        return;
    };
    let path = data_dir.join(PEER_QUOTAS_CACHE_FILE);
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let tmp = data_dir.join(format!(".{PEER_QUOTAS_CACHE_FILE}.{stamp}.tmp"));
    if fs::write(&tmp, &bytes).is_err() {
        let _ = fs::remove_file(&tmp);
        return;
    }
    if fs::rename(&tmp, &path).is_err() {
        let _ = fs::remove_file(&tmp);
    }
}

fn spawn_background_peer_quota_refresh(state: &Arc<AppState>) {
    let key = format!("peer-quotas:{}", state.usage.snapshot().data_dir.display());
    let Some(guard) = crate::extensions::cache::try_begin_refresh(key) else {
        return;
    };
    let bg_state = Arc::clone(state);
    tokio::spawn(async move {
        let _guard = guard;
        let fetched = bg_state.remote_node.fetch_peer_quotas(false).await;
        if !fetched.is_empty() {
            bg_state.quota.store_remote_peers(&fetched);
        }
    });
}

#[allow(clippy::too_many_lines)]
async fn build_quota_response(
    state: Arc<AppState>,
    local_providers: Vec<ProviderQuota>,
    params: QuotaQuery,
    refresh: bool,
) -> Response {
    let configured_remote_names = state.remote_node.configured_peer_names();
    let configured_set: BTreeSet<String> = configured_remote_names.iter().cloned().collect();
    let remote_peers = if refresh {
        let fetched = state.remote_node.fetch_peer_quotas(true).await;
        if !fetched.is_empty() || configured_set.is_empty() {
            state.quota.store_remote_peers(&fetched);
        }
        fetched
    } else {
        let (mut cached, needs_refresh) = state.quota.read_cached_remote_peers();
        cached.retain(|(dev, _)| configured_set.contains(dev));
        if needs_refresh && !configured_remote_names.is_empty() {
            spawn_background_peer_quota_refresh(&state);
        }
        cached
    };
    let svc = Arc::clone(&state.quota);
    let data_dir = state.usage.snapshot().data_dir;
    let sample_status = svc.current_sample_status();
    let device_filter = params
        .device
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "all")
        .map(str::to_owned);
    let device_scope = params
        .device_scope
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("all")
        .to_owned();

    match tokio::task::spawn_blocking(move || {
        let visibility = svc.usage.query().device_visibility();
        let mut device_map: BTreeMap<String, (String, &'static str)> = BTreeMap::new();
        device_map.insert("local".to_owned(), ("本机".to_owned(), "local"));
        for name in configured_remote_names {
            if !visibility.is_peer_visible(&name) {
                continue;
            }
            device_map
                .entry(name.clone())
                .or_insert((name, "remote-node"));
        }

        let mut providers = local_providers;
        let mut seen_peer_keys = BTreeSet::new();
        let mut live_antigravity = BTreeSet::new();
        for (dev, list) in remote_peers {
            if !visibility.is_peer_visible(&dev) {
                continue;
            }
            device_map.insert(dev.clone(), (dev.clone(), "remote-node"));
            for p in list {
                if p.provider == "antigravity" && p.available && p.reason.is_none() {
                    live_antigravity.insert(dev.clone());
                }
                if seen_peer_keys.insert((dev.clone(), p.provider.clone(), p.account_key.clone())) {
                    providers.push(p);
                }
            }
        }
        for summary in visibility.visible_summaries().iter() {
            device_map
                .entry(summary.device.clone())
                .or_insert_with(|| (summary.device.clone(), "sync"));
            for p in summary.peer_provider_quotas() {
                // The saved summary can still contain a previous IDE login.
                if p.provider == "antigravity" && live_antigravity.contains(&summary.device) {
                    continue;
                }
                if seen_peer_keys.insert((
                    summary.device.clone(),
                    p.provider.clone(),
                    p.account_key.clone(),
                )) {
                    providers.push(p);
                }
            }
        }

        providers.retain(|p| {
            visibility.matches(&p.device, device_filter.as_deref())
                && params
                    .provider
                    .as_deref()
                    .is_none_or(|tool| quota_path_matches(&p.provider, tool))
                && params.account_key.as_deref().is_none_or(|key| {
                    estimator::account_key_matches(&p.provider, &p.account_key, key)
                })
        });

        let historical_providers = collect_historical_providers(
            &data_dir,
            &providers,
            device_filter.as_deref(),
            params.provider.as_deref(),
            params.account_key.as_deref(),
        );
        let capacity = svc.compute_capacities(&providers, &device_scope);
        let calibrations = load_calibrations(&data_dir);
        let mut app = AppSettings::load_from_dir(&data_dir).unwrap_or_default();
        for config in app.quota_estimation_sources.values_mut() {
            config
                .devices
                .retain(|device| visibility.matches(device, None));
        }
        let observed_at = providers
            .iter()
            .filter_map(|p| p.fetched_at.as_deref())
            .max()
            .map(str::to_owned);
        let mut devices = Vec::with_capacity(device_map.len());
        if let Some((label, source)) = device_map.remove("local") {
            devices.push(json!({ "id": "local", "label": label, "source": source }));
        }
        for (id, (label, source)) in device_map {
            devices.push(json!({ "id": id, "label": label, "source": source }));
        }
        let available_tools: Vec<Value> = dm_collect::SOURCES
            .iter()
            .map(|src| json!({ "id": src.tool.id(), "label": src.tool.label() }))
            .collect();
        json!({
            "fetchedAt": observed_at.unwrap_or_else(|| Utc::now().to_rfc3339()),
            "lastSampledAt": sample_status.last_sampled_at,
            "sampleError": sample_status.last_error,
            "devices": devices,
            "availableTools": available_tools,
            "estimationSources": app.quota_estimation_sources,
            "deviceScope": device_scope,
            "providers": providers,
            "historicalProviders": historical_providers,
            "capacity": capacity,
            "activeCalibrations": calibrations,
            "hiddenQuotaCards": app.hidden_quota_cards,
            "hiddenHistoricalQuotaCards": app.hidden_historical_quota_cards,
        })
    })
    .await
    {
        Ok(body) => Json(body).into_response(),
        Err(_) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "quota_unavailable" })),
        )
            .into_response(),
    }
}

/// Pure read-only quota snapshot endpoint (no external network requests or sample writes).
pub async fn quota_get(
    State(state): State<Arc<AppState>>,
    Query(params): Query<QuotaQuery>,
) -> Response {
    let providers = state.quota.read_cached_providers().await;
    build_quota_response(state, providers, params, false).await
}

/// Explicit official quota refresh endpoint (triggers network fetch and sample persistence).
pub async fn quota_refresh_post(
    State(state): State<Arc<AppState>>,
    Query(params): Query<QuotaQuery>,
) -> Response {
    if state.usage.is_legacy() {
        return (StatusCode::FORBIDDEN, Json(json!({ "error": "read_only" }))).into_response();
    }
    let providers = state.quota.sample_once(true).await;
    build_quota_response(state, providers, params, true).await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoveHistoricalQuotaRequest {
    pub provider: String,
    pub account_key: String,
}

/// Deletes an archived historical account snapshot JSON without touching samples, sessions, or credentials.
pub async fn quota_historical_remove_post(
    State(state): State<Arc<AppState>>,
    Json(req): Json<RemoveHistoricalQuotaRequest>,
) -> Response {
    if state.usage.is_legacy() {
        return (StatusCode::FORBIDDEN, Json(json!({ "error": "read_only" }))).into_response();
    }
    let Some((canonical_provider, _)) = verified_archive_slot(&req.provider, &req.account_key)
    else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "invalid_historical_account" })),
        )
            .into_response();
    };
    let account_key = req.account_key.trim().to_owned();
    let active_providers = state.quota.read_cached_providers().await;
    if active_providers
        .iter()
        .any(|p| p.available && p.provider == canonical_provider && p.account_key == account_key)
    {
        return (
            StatusCode::CONFLICT,
            Json(json!({ "error": "account_currently_active" })),
        )
            .into_response();
    }

    let data_dir = state.usage.snapshot().data_dir;
    let card_id = format!("{canonical_provider}::{account_key}");
    match tokio::task::spawn_blocking(move || {
        let removed = remove_archived_provider(&data_dir, canonical_provider, &account_key);
        let _ = AppSettings::update_in_dir(&data_dir, |app| {
            app.hidden_historical_quota_cards
                .retain(|entry| entry != &card_id);
            Ok(())
        });
        removed
    })
    .await
    {
        Ok(removed) => Json(json!({ "ok": true, "removed": removed > 0 })).into_response(),
        Err(_) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "remove_failed" })),
        )
            .into_response(),
    }
}

#[derive(Default, Deserialize)]
pub struct ConsumptionQuery {
    pub device: Option<String>,
    pub range: Option<String>,
    pub start: Option<String>,
    pub end: Option<String>,
    pub day: Option<String>,
    pub from: Option<i64>,
    pub to: Option<i64>,
    #[serde(alias = "tool")]
    pub provider: Option<String>,
    #[serde(rename = "accountKey")]
    pub account_key: Option<String>,
}

fn resolve_consumption_window(
    params: &ConsumptionQuery,
    now: DateTime<Local>,
) -> Option<(i64, i64)> {
    // A day drill-down can inherit the parent chart's exact bounds.
    if let Some(day_raw) = params.day.as_deref() {
        let day = NaiveDate::parse_from_str(day_raw, "%Y-%m-%d").ok()?;
        let from = Local
            .from_local_datetime(&day.and_hms_opt(0, 0, 0)?)
            .earliest()?
            .timestamp_millis();
        let next_day = day.checked_add_days(Days::new(1))?;
        let to = Local
            .from_local_datetime(&next_day.and_hms_opt(0, 0, 0)?)
            .earliest()?
            .timestamp_millis();
        return Some((from, to.checked_sub(1)?));
    }
    if let (Some(from), Some(to)) = (params.from, params.to) {
        return (from <= to).then_some((from, to));
    }
    if let Some(from) = params.from {
        let to = now.timestamp_millis();
        return (from <= to).then_some((from, to));
    }
    if params.to.is_some() {
        return None;
    }
    if let (Some(start_raw), Some(end_raw)) = (params.start.as_deref(), params.end.as_deref()) {
        let start = NaiveDate::parse_from_str(start_raw, "%Y-%m-%d").ok()?;
        let end = NaiveDate::parse_from_str(end_raw, "%Y-%m-%d").ok()?;
        if start > end {
            return None;
        }
        let from = Local
            .from_local_datetime(&start.and_hms_opt(0, 0, 0)?)
            .earliest()?
            .timestamp_millis();
        let end_next = end.checked_add_days(Days::new(1))?;
        let to = Local
            .from_local_datetime(&end_next.and_hms_opt(0, 0, 0)?)
            .earliest()?
            .timestamp_millis();
        return Some((from, to.checked_sub(1)?));
    }
    let now_ms = now.timestamp_millis();
    let today = now.date_naive();
    let start_of_day = |date: NaiveDate| -> Option<i64> {
        Some(
            Local
                .from_local_datetime(&date.and_hms_opt(0, 0, 0)?)
                .earliest()?
                .timestamp_millis(),
        )
    };
    let from = match params.range.as_deref().unwrap_or("today") {
        "24h" => now_ms - 86_400_000,
        "today" => start_of_day(today)?,
        "7d" => start_of_day(today.checked_sub_days(Days::new(6))?)?,
        "14d" => start_of_day(today.checked_sub_days(Days::new(13))?)?,
        "30d" => start_of_day(today.checked_sub_days(Days::new(29))?)?,
        "90d" | "all" => now_ms - RETENTION_MS,
        _ => return None,
    };
    Some((from, now_ms))
}

fn provider_tool_and_label(provider: &str, account_key: &str) -> (&'static str, String) {
    match provider {
        "openai" => ("codex", "Codex (OpenAI)".to_owned()),
        "kimi" => ("kimi-code", "Kimi Code".to_owned()),
        "antigravity" => ("antigravity", "Antigravity".to_owned()),
        _ => ("unknown", format!("{provider} ({account_key})")),
    }
}

fn device_label(device: &str) -> &str {
    match device.trim() {
        "" | "local" => "本机",
        other => other,
    }
}

fn sample_device_label(sample: &QuotaSample) -> &str {
    device_label(sample.device.as_deref().unwrap_or("local"))
}

fn matches_account_device(device: Option<&str>, devices: &[String]) -> bool {
    devices.is_empty()
        || device.is_none_or(|id| devices.iter().any(|d| device_label(d) == device_label(id)))
}

// Directory-sync devices need not have a configured session peer.
fn session_peer_enabled(app: &AppSettings, device: &str) -> Option<bool> {
    app.sync
        .session_peers
        .iter()
        .find(|p| p.device == device)
        .map(|p| p.enabled)
}

fn push_device_label(
    map: &mut BTreeMap<(String, String), Vec<String>>,
    provider: &str,
    account_key: &str,
    label: &str,
) {
    let trimmed = label.trim();
    if trimmed.is_empty() {
        return;
    }
    let list = map
        .entry((provider.to_owned(), account_key.to_owned()))
        .or_default();
    if !list.iter().any(|existing| existing == trimmed) {
        if trimmed == "本机" {
            list.insert(0, trimmed.to_owned());
        } else {
            list.push(trimmed.to_owned());
        }
    }
}

#[derive(Default)]
struct DeviceAccounts {
    observed: BTreeMap<(String, String), BTreeSet<String>>,
    configured: BTreeMap<(String, String), BTreeSet<String>>,
    verified: BTreeSet<(String, String)>,
}

impl DeviceAccounts {
    fn note(&mut self, device: &str, provider: &str, key: &str, observed: bool) {
        if AccountIdentity::decode(provider, key, None).is_ok_and(|id| id.is_verified()) {
            self.verified
                .insert((device.to_owned(), provider.to_owned()));
        }
        if key.is_empty()
            || key.starts_with("antigravity:cli")
            || key.ends_with(":default")
            || (provider == "kimi" && !key.starts_with("kimi:default:"))
        {
            return;
        }
        let map = if observed {
            &mut self.observed
        } else {
            &mut self.configured
        };
        map.entry((device.to_owned(), provider.to_owned()))
            .or_default()
            .insert(key.to_owned());
    }

    fn has_verified(&self, device: &str, provider: &str) -> bool {
        self.verified
            .contains(&(device.to_owned(), provider.to_owned()))
    }

    fn resolve(&self, device: &str, provider: &str, key: &str) -> String {
        if key.ends_with(":default") {
            let id = (device.to_owned(), provider.to_owned());
            if let Some(keys) = self.observed.get(&id).or_else(|| self.configured.get(&id)) {
                if let Some(only) = keys.first().filter(|_| keys.len() == 1) {
                    return only.clone();
                }
            }
        }
        if key.ends_with(":default") || key == "antigravity:cli" {
            return format!("{key}@{device}");
        }
        key.to_owned()
    }
}

#[allow(clippy::too_many_arguments, clippy::too_many_lines)]
fn build_consumption_items(
    cached_providers: &[ProviderQuota],
    remote_peers: &[(String, Vec<ProviderQuota>)],
    peer_summaries: &[Arc<crate::sync::Summary>],
    mut samples: Vec<QuotaSample>,
    records: &[UsageEntry],
    from_ms: i64,
    to_ms: i64,
    filter_provider: Option<&str>,
    filter_account_key: Option<&str>,
) -> Vec<QuotaConsumptionItem> {
    // A legacy default is evidence about one device only. Prefer a unique
    // observed identity there, then a unique configured identity. Never use
    // the first account from another node to fill a gap.
    let mut accounts = DeviceAccounts::default();
    for p in cached_providers {
        accounts.note("local", &p.provider, &p.account_key, false);
    }
    for (device, list) in remote_peers {
        for p in list {
            accounts.note(device, &p.provider, &p.account_key, false);
        }
    }
    for summary in peer_summaries {
        for p in summary.peer_provider_quotas() {
            accounts.note(&summary.device, &p.provider, &p.account_key, false);
        }
    }
    for s in &samples {
        accounts.note(
            s.device.as_deref().unwrap_or("local"),
            &s.provider,
            &s.account_key,
            true,
        );
    }
    // A sourced anonymous Hub observation is always invalid. A legacy anonymous
    // observation remains readable only when no verified identity exists on
    // that device/provider; otherwise it can subtract across switched accounts.
    samples.retain(|s| {
        let device = s.device.as_deref().unwrap_or("local");
        let Ok(identity) =
            AccountIdentity::decode(&s.provider, &s.account_key, s.capture_source.as_deref())
        else {
            return true;
        };
        !identity.is_legacy_default()
            || (!accounts.has_verified(device, &s.provider)
                && s.capture_source.is_none()
                && s.identity_kind.is_none())
    });
    for s in &mut samples {
        s.account_key = accounts.resolve(
            s.device.as_deref().unwrap_or("local"),
            &s.provider,
            &s.account_key,
        );
    }

    let mut devices_by_account: BTreeMap<(String, String), Vec<String>> = BTreeMap::new();
    let mut plan_type_by_account: BTreeMap<(String, String), String> = BTreeMap::new();
    let mut identities: BTreeMap<(String, String, String), (String, String, bool)> =
        BTreeMap::new();

    let mut note_plan = |provider: &str, key: &str, plan: Option<&str>| {
        if let Some(plan) = plan.map(str::trim).filter(|s| !s.is_empty()) {
            plan_type_by_account
                .entry((provider.to_owned(), key.to_owned()))
                .or_insert_with(|| plan.to_owned());
        }
    };

    for p in cached_providers {
        let key = accounts.resolve("local", &p.provider, &p.account_key);
        note_plan(&p.provider, &key, p.plan_type.as_deref());
        if p.available && !p.windows.is_empty() {
            push_device_label(&mut devices_by_account, &p.provider, &key, "本机");
        }
        let attribution =
            matches!(p.provider.as_str(), "openai" | "kimi" | "antigravity") && !is_named_kimi(p);
        for w in &p.windows {
            identities
                .entry((p.provider.clone(), key.clone(), w.kind.clone()))
                .or_insert_with(|| (p.tool.clone(), p.label.clone(), attribution));
        }
    }

    for (dev, list) in remote_peers {
        for p in list {
            let key = accounts.resolve(dev, &p.provider, &p.account_key);
            note_plan(&p.provider, &key, p.plan_type.as_deref());
            if p.available && !p.windows.is_empty() {
                push_device_label(&mut devices_by_account, &p.provider, &key, dev);
            }
        }
    }
    for summary in peer_summaries {
        for p in summary.peer_provider_quotas() {
            let key = accounts.resolve(&summary.device, &p.provider, &p.account_key);
            note_plan(&p.provider, &key, p.plan_type.as_deref());
            if p.available && !p.windows.is_empty() {
                push_device_label(&mut devices_by_account, &p.provider, &key, &summary.device);
            }
        }
    }

    let mut active_accounts_by_device_provider: BTreeMap<(String, String), BTreeSet<String>> =
        BTreeMap::new();
    for ((provider, key), devs) in &devices_by_account {
        for dev in devs {
            active_accounts_by_device_provider
                .entry((dev.clone(), provider.clone()))
                .or_default()
                .insert(key.clone());
        }
    }

    let is_fallback = |key: &str| key.contains(":default@") || key.starts_with("antigravity:cli");
    // Sourced samples can identify an account before the provider cache is populated.
    for s in &samples {
        if s.capture_source.is_some() && !is_fallback(&s.account_key) {
            active_accounts_by_device_provider
                .entry((sample_device_label(s).to_owned(), s.provider.clone()))
                .or_default()
                .insert(s.account_key.clone());
        }
    }
    // Anonymous cards alone cannot contradict a device's legacy history.
    active_accounts_by_device_provider.retain(|_, keys| keys.iter().any(|key| !is_fallback(key)));

    let mut filtered_samples = samples;
    filtered_samples.retain(|s| {
        s.capture_source.is_some()
            || active_accounts_by_device_provider
                .get(&(sample_device_label(s).to_owned(), s.provider.clone()))
                .is_none_or(|keys| keys.contains(&s.account_key))
    });
    for s in &filtered_samples {
        let dev_label = sample_device_label(s);
        let ts = sample_time(&s.sampled_at);
        if ts >= from_ms && ts <= to_ms {
            push_device_label(
                &mut devices_by_account,
                &s.provider,
                &s.account_key,
                dev_label,
            );
        }
        identities
            .entry((s.provider.clone(), s.account_key.clone(), s.window.clone()))
            .or_insert_with(|| {
                let (tool, label) = provider_tool_and_label(&s.provider, &s.account_key);
                let is_named = s.provider == "kimi"
                    && s.account_key
                        .strip_prefix("kimi:")
                        .is_some_and(|rest| rest != "default" && !rest.starts_with("default:"));
                let attribution =
                    matches!(s.provider.as_str(), "openai" | "kimi" | "antigravity") && !is_named;
                (tool.to_owned(), label, attribution)
            });
    }

    let mut items: Vec<QuotaConsumptionItem> = Vec::new();
    for ((provider, account_key, window), (tool, label, attribution_supported)) in identities {
        if !filter_provider.is_none_or(|p| quota_path_matches(&provider, p)) {
            continue;
        }
        if filter_account_key.is_some_and(|k| k != account_key) {
            continue;
        }
        let acct_pair = (provider, account_key);
        let (provider, account_key) = &acct_pair;
        let devices = devices_by_account.get(&acct_pair);
        // Active cards and in-window samples both supply a device label.
        if devices.is_none()
            && is_fallback(account_key)
            && active_accounts_by_device_provider
                .keys()
                .any(|(_, p)| p == provider)
        {
            continue;
        }
        let devices = devices.map(Vec::as_slice).unwrap_or_default();
        let mut item = compute_quota_consumption(
            &QuotaConsumptionQuery {
                provider,
                tool: &tool,
                label: &label,
                account_key,
                window: &window,
                from_ms,
                to_ms,
                attribution_supported,
            },
            &filtered_samples,
            records
                .iter()
                .filter(|entry| matches_account_device(entry.device.as_deref(), devices)),
        );
        item.devices = devices.to_vec();
        item.plan_type = plan_type_by_account.get(&acct_pair).cloned();
        items.push(item);
    }
    items
}

/// Pure read-only interval quota consumption endpoint for Insights and Quota drilldowns.
pub async fn quota_consumption_get(
    State(state): State<Arc<AppState>>,
    Query(params): Query<ConsumptionQuery>,
) -> Response {
    let Some((from_ms, to_ms)) = resolve_consumption_window(&params, Local::now()) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "invalid_range" })),
        )
            .into_response();
    };
    let (mut cached_providers, disk) = state.quota.cached_provider_views().await;
    let (mut remote_peers, needs_refresh) = state.quota.read_cached_remote_peers();
    if needs_refresh && !state.remote_node.configured_peer_names().is_empty() {
        spawn_background_peer_quota_refresh(&state);
    }
    let svc = Arc::clone(&state.quota);
    let data_dir = state.usage.snapshot().data_dir;
    match tokio::task::spawn_blocking(move || {
        let app = AppSettings::load_from_dir(&data_dir).unwrap_or_default();
        let visibility = svc.usage.query().visibility_for(&app);
        let selected = |device: &str| {
            visibility.matches(device, params.device.as_deref())
                && session_peer_enabled(&app, device) != Some(false)
        };
        cached_providers.retain(|p| selected(&p.device));
        remote_peers
            .retain(|(dev, _)| selected(dev) && session_peer_enabled(&app, dev) == Some(true));
        let mut samples = load_samples(&data_dir);
        samples.retain(|s| selected(s.device.as_deref().unwrap_or("local")));
        let peer_summaries: Vec<_> = visibility
            .summaries
            .iter()
            .filter(|peer| selected(&peer.device))
            .cloned()
            .collect();
        for peer in &peer_summaries {
            samples.extend(peer.peer_quota_samples());
        }
        dedupe_samples(&mut samples);
        let pricing = svc.usage.query().current_pricing().unwrap_or_default();
        let mut records: Vec<_> = svc
            .load_usage_entries_tagged(from_ms, to_ms.saturating_add(1), &pricing)
            .into_iter()
            .filter(|entry| entry.device.as_deref().is_none_or(selected))
            .collect();
        for peer in &peer_summaries {
            records.extend(peer.peer_quota_usage_entries(from_ms, to_ms.saturating_add(1)));
        }
        records.sort_unstable_by_key(|r| r.time);
        let mut items = build_consumption_items(
            &cached_providers,
            &remote_peers,
            &peer_summaries,
            samples,
            &records,
            from_ms,
            to_ms,
            params.provider.as_deref(),
            params.account_key.as_deref(),
        );
        // Historical accounts may no longer have a live card. Only recover
        // metadata here so old snapshots cannot introduce active devices.
        if selected("local") {
            for item in items.iter_mut().filter(|item| item.plan_type.is_none()) {
                item.plan_type = disk
                    .iter()
                    .find(|p| p.provider == item.provider && p.account_key == item.account_key)
                    .and_then(|p| p.plan_type.clone());
            }
        }
        json!({
            "from": from_ms,
            "to": to_ms,
            "items": items,
        })
    })
    .await
    {
        Ok(body) => Json(body).into_response(),
        Err(_) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "consumption_unavailable" })),
        )
            .into_response(),
    }
}

#[derive(Default, Deserialize)]
pub struct SamplesQuery {
    #[serde(alias = "tool")]
    pub provider: Option<String>,
    pub window: Option<String>,
    pub hours: Option<i64>,
    pub range: Option<String>,
    #[serde(rename = "accountKey")]
    pub account_key: Option<String>,
    #[serde(rename = "changesOnly")]
    pub changes_only: Option<String>,
    pub device: Option<String>,
    pub limit: Option<usize>,
    pub offset: Option<usize>,
}

fn filter_and_page_samples(
    mut samples: Vec<QuotaSample>,
    params: &SamplesQuery,
) -> (Vec<QuotaSample>, usize) {
    let hours = params
        .hours
        .unwrap_or(if params.range.as_deref() == Some("7d") {
            168
        } else {
            24
        })
        .clamp(1, 24 * 90);
    let cutoff = Utc::now().timestamp_millis() - hours * 3_600_000;
    let mut last_values = BTreeMap::new();
    dedupe_samples(&mut samples);
    samples.retain(|s| {
        sample_time(&s.sampled_at) >= cutoff
            && quota_matches(params, &s.provider, &s.account_key, &s.window)
            && (params.changes_only.as_deref() != Some("1")
                || last_values
                    .insert(
                        (s.provider.clone(), s.account_key.clone(), s.window.clone()),
                        (s.used_percent, s.resets_at.clone()),
                    )
                    .is_none_or(|prev| prev != (s.used_percent, s.resets_at.clone())))
    });
    let total = samples.len();
    if let Some(limit) = params.limit {
        samples = samples
            .into_iter()
            .rev()
            .skip(params.offset.unwrap_or(0))
            .take(limit.clamp(1, 500))
            .collect();
    }
    (samples, total)
}

pub(crate) fn query_local_samples(
    data_dir: &Path,
    params: &SamplesQuery,
) -> (Vec<QuotaSample>, usize) {
    let mut samples = load_samples(data_dir);
    for s in &mut samples {
        if s.device.is_none() {
            s.device = Some("local".to_owned());
        }
    }
    filter_and_page_samples(samples, params)
}

fn samples_query_string(params: &SamplesQuery) -> String {
    let Ok(mut url) = reqwest::Url::parse("http://localhost/") else {
        return String::new();
    };
    {
        let mut pairs = url.query_pairs_mut();
        if let Some(p) = params.provider.as_deref() {
            pairs.append_pair("provider", p);
        }
        if let Some(w) = params.window.as_deref() {
            pairs.append_pair("window", w);
        }
        if let Some(h) = params.hours {
            pairs.append_pair("hours", &h.to_string());
        }
        if let Some(r) = params.range.as_deref() {
            pairs.append_pair("range", r);
        }
        if let Some(a) = params.account_key.as_deref() {
            pairs.append_pair("accountKey", a);
        }
        if let Some(c) = params.changes_only.as_deref() {
            pairs.append_pair("changesOnly", c);
        }
    }
    url.query().map_or_else(String::new, |q| format!("?{q}"))
}

async fn peer_samples(state: &Arc<AppState>, device: String, qs: &str) -> Vec<QuotaSample> {
    let cache_key = format!("{device}|{qs}");
    if let Some((cached, stale)) = state.quota.read_cached_remote_samples(&cache_key) {
        if stale {
            let bg_key = format!("peer-qsamples:{cache_key}");
            if let Some(guard) = crate::extensions::cache::try_begin_refresh(bg_key) {
                let bg_state = Arc::clone(state);
                let bg_dev = device.clone();
                let bg_qs = qs.to_owned();
                let bg_cache_key = cache_key.clone();
                tokio::spawn(async move {
                    let _guard = guard;
                    if let Some(fresh) = bg_state
                        .remote_node
                        .fetch_peer_quota_samples(&bg_dev, &bg_qs)
                        .await
                    {
                        bg_state.quota.store_remote_samples(bg_cache_key, fresh);
                    }
                });
            }
        }
        cached
    } else {
        let fetched = state
            .remote_node
            .fetch_peer_quota_samples(&device, qs)
            .await;
        if let Some(ref fresh) = fetched {
            state.quota.store_remote_samples(cache_key, fresh.clone());
        }
        fetched.unwrap_or_default()
    }
}

pub async fn quota_samples_get(
    State(state): State<Arc<AppState>>,
    Query(params): Query<SamplesQuery>,
) -> Response {
    let device = params
        .device
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("local")
        .to_owned();
    let qs = samples_query_string(&params);
    let query = state.usage.query().clone();
    let Ok(visibility) = tokio::task::spawn_blocking(move || query.device_visibility()).await
    else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    let mut remote_samples = Vec::new();
    if device != "local" && device != "all" {
        for name in state.remote_node.configured_peer_names() {
            if visibility.matches(&name, Some(&device)) {
                remote_samples.extend(peer_samples(&state, name, &qs).await);
            }
        }
    }

    let data_dir = state.usage.snapshot().data_dir;
    match tokio::task::spawn_blocking(move || {
        let mut samples = load_samples(&data_dir);
        for s in &mut samples {
            s.device.get_or_insert_with(|| "local".to_owned());
        }
        samples.extend(remote_samples);
        for peer in visibility.visible_summaries().iter() {
            if visibility.matches(&peer.device, Some(&device)) {
                samples.extend(peer.peer_quota_samples());
            }
        }
        samples
            .retain(|s| visibility.matches(s.device.as_deref().unwrap_or("local"), Some(&device)));
        let (samples, total) = filter_and_page_samples(samples, &params);
        json!({ "samples": samples, "total": total })
    })
    .await
    {
        Ok(body) => Json(body).into_response(),
        Err(_) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "samples_unavailable" })),
        )
            .into_response(),
    }
}

fn sample_time(iso: &str) -> i64 {
    DateTime::parse_from_rfc3339(iso).map_or(0, |ts| ts.timestamp_millis())
}

fn quota_matches(params: &SamplesQuery, provider: &str, account_key: &str, window: &str) -> bool {
    params
        .provider
        .as_deref()
        .is_none_or(|tool| quota_path_matches(provider, tool))
        && params
            .account_key
            .as_deref()
            .is_none_or(|key| estimator::account_key_matches(provider, account_key, key))
        && params
            .window
            .as_deref()
            .is_none_or(|kind| matches!(kind, "" | "all") || kind == window)
}

pub async fn quota_history_get(
    State(state): State<Arc<AppState>>,
    Query(params): Query<SamplesQuery>,
) -> Response {
    let data_dir = state.usage.snapshot().data_dir;
    match tokio::task::spawn_blocking(move || {
        let items: Vec<_> = load_history(&data_dir)
            .into_iter()
            .filter(|item| {
                quota_matches(
                    &params,
                    item["provider"].as_str().unwrap_or_default(),
                    item["accountKey"].as_str().unwrap_or_default(),
                    item["window"].as_str().unwrap_or_default(),
                )
            })
            .collect();
        let total = items.len();
        let items: Vec<_> = items
            .into_iter()
            .skip(params.offset.unwrap_or(0))
            .take(params.limit.unwrap_or(30).clamp(1, 100))
            .collect();
        json!({ "items": items, "total": total })
    })
    .await
    {
        Ok(body) => Json(body).into_response(),
        Err(_) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "history_unavailable" })),
        )
            .into_response(),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CalibrationAction {
    pub action: String,
    #[serde(alias = "tool")]
    pub provider: String,
    pub account_key: Option<String>,
    #[serde(default = "default_window")]
    pub window: String,
}

fn default_window() -> String {
    "session".to_owned()
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EstimationSourcesPatch {
    pub account_key: String,
    #[serde(default)]
    pub devices: Vec<String>,
    #[serde(default)]
    pub tools: Vec<String>,
}

/// Persist custom per-account devices & tools used for quota capacity estimation.
pub async fn quota_estimation_sources_put(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<EstimationSourcesPatch>,
) -> Response {
    if state.usage.is_legacy() {
        return (StatusCode::FORBIDDEN, Json(json!({ "error": "read_only" }))).into_response();
    }
    let key = payload.account_key.trim().to_owned();
    if key.is_empty() || key.len() > 160 {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "invalid_account_key" })),
        )
            .into_response();
    }
    let mut devices: Vec<String> = payload
        .devices
        .into_iter()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty() && s != "all")
        .collect();
    devices.sort();
    devices.dedup();

    let mut tools: Vec<String> = payload
        .tools
        .into_iter()
        .filter_map(|s| dm_core::Tool::from_id(s.trim()).map(|t| t.id().to_owned()))
        .collect();
    tools.sort();
    tools.dedup();

    let data_dir = state.usage.snapshot().data_dir;
    let updated = AppSettings::update_in_dir(&data_dir, |app| {
        if devices.is_empty() && tools.is_empty() {
            app.quota_estimation_sources.remove(&key);
        } else {
            app.quota_estimation_sources.insert(
                key.clone(),
                QuotaEstimationSourceConfig {
                    devices: devices.clone(),
                    tools: tools.clone(),
                },
            );
        }
        Ok(())
    });
    match updated {
        Ok(app) => Json(json!({
            "ok": true,
            "estimationSources": app.quota_estimation_sources,
        }))
        .into_response(),
        Err(_) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "settings_save_failed" })),
        )
            .into_response(),
    }
}

pub async fn quota_calibration_post(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<CalibrationAction>,
) -> Response {
    if state.usage.is_legacy() {
        return (StatusCode::FORBIDDEN, Json(json!({ "error": "read_only" }))).into_response();
    }
    let providers = match payload.action.as_str() {
        "start" | "end" => state.quota.current_providers(true).await,
        "cancel" => Vec::new(),
        _ => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "invalid_action" })),
            )
                .into_response();
        }
    };
    let svc = Arc::clone(&state.quota);
    let data_dir = state.usage.snapshot().data_dir;

    match tokio::task::spawn_blocking(move || {
        let _guard = svc.storage.lock().map_err(|_| "io_error")?;
        let active = update_calibration(&svc, &data_dir, &providers, &payload)?;
        Ok::<_, &'static str>(json!({
            "ok": true,
            "activeCalibrations": active,
            "capacity": svc.compute_capacities(&providers, "all"),
            "history": load_history(&data_dir).into_iter().take(30).collect::<Vec<_>>(),
        }))
    })
    .await
    {
        Ok(Ok(body)) => Json(body).into_response(),
        Ok(Err(code)) => (
            if code == "io_error" {
                StatusCode::INTERNAL_SERVER_ERROR
            } else {
                StatusCode::BAD_REQUEST
            },
            Json(json!({ "error": code })),
        )
            .into_response(),
        Err(_) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "calibration_failed" })),
        )
            .into_response(),
    }
}

fn update_calibration(
    svc: &QuotaService,
    data_dir: &Path,
    providers: &[ProviderQuota],
    action: &CalibrationAction,
) -> Result<Vec<CalibrationSession>, &'static str> {
    let mut active = load_calibrations(data_dir);
    let matches_account = |key: &str| {
        action
            .account_key
            .as_deref()
            .is_none_or(|expected| expected == key)
    };
    let pos = active.iter().position(|c| {
        quota_path_matches(&c.provider, &action.provider)
            && c.window == action.window
            && matches_account(&c.account_key)
    });
    if action.action == "cancel" {
        if let Some(index) = pos {
            active.remove(index);
            save_calibrations(data_dir, &active).map_err(|_| "io_error")?;
        }
        return Ok(active);
    }

    let provider = providers
        .iter()
        .find(|p| {
            p.available
                && p.reason.is_none()
                && quota_path_matches(&p.provider, &action.provider)
                && matches_account(&p.account_key)
        })
        .ok_or("quota_unavailable")?;
    if is_named_kimi(provider)
        || !matches!(
            provider.provider.as_str(),
            "openai" | "kimi" | "antigravity"
        )
    {
        return Err("usage_account_unavailable");
    }
    let window = provider
        .windows
        .iter()
        .find(|w| w.kind == action.window)
        .ok_or("window_not_found")?;
    let account = ingest_account(
        "local",
        &provider.provider,
        &provider.account_key,
        provider.source.as_deref(),
    )
    .map_err(|_| "quota_unavailable")?;
    let sample = QuotaSample {
        provider: provider.provider.clone(),
        window: window.kind.clone(),
        sampled_at: provider.fetched_at.clone().ok_or("quota_unavailable")?,
        used_percent: window.used_percent,
        resets_at: window.resets_at.clone(),
        account_key: account.identity.to_wire(),
        source: "manual-calibration".to_owned(),
        capture_source: Some(provider.source.as_deref().unwrap_or("unknown").to_owned()),
        identity_kind: Some(
            sample_identity(&account.identity, provider.source.as_deref()).to_owned(),
        ),
        device: Some(account.device),
    };
    let end = sample_time(&sample.sampled_at);
    if end == 0 || Utc::now().timestamp_millis() - end > 5 * 60_000 {
        return Err("stale_quota");
    }
    if action.action == "start" {
        if pos.is_some() {
            return Err("calibration_already_active");
        }
        // Settle any valid prior auto observation segment before resetting start point.
        let existing = load_samples(data_dir);
        let history = load_history(data_dir);
        let _ = record_auto_anchor(data_dir, &history, &existing, &sample);
        active.push(CalibrationSession {
            id: format!("{}-{}-{end}", sample.account_key, sample.window),
            provider: sample.provider.clone(),
            window: sample.window.clone(),
            started_at: sample.sampled_at.clone(),
            start_used_percent: sample.used_percent,
            start_resets_at: sample.resets_at.clone(),
            account_key: sample.account_key.clone(),
        });
    } else {
        let index = pos.ok_or("no_active_calibration")?;
        finish_calibration(svc, data_dir, &active[index], &sample)?;
        active.remove(index);
    }
    append_sample(data_dir, &sample).map_err(|_| "io_error")?;
    svc.note_sample_result(Ok(1));
    save_calibrations(data_dir, &active).map_err(|_| "io_error")?;
    Ok(active)
}

fn finish_calibration(
    svc: &QuotaService,
    data_dir: &Path,
    session: &CalibrationSession,
    sample: &QuotaSample,
) -> Result<(), &'static str> {
    let dp = calibration_delta(session, sample)?;
    let start = sample_time(&session.started_at);
    let end = sample_time(&sample.sampled_at);
    let pricing = svc
        .usage
        .query()
        .current_pricing()
        .map_err(|_| "io_error")?;
    let app = AppSettings::load_from_dir(data_dir).unwrap_or_default();
    let custom = app.quota_estimation_sources.get(&session.account_key);
    let selected_devices = custom
        .filter(|c| !c.devices.is_empty())
        .map(|c| c.devices.clone());
    let allowed_tools: Option<Vec<dm_core::Tool>> = custom
        .filter(|c| !c.tools.is_empty())
        .map(|c| {
            c.tools
                .iter()
                .filter_map(|id| dm_core::Tool::from_id(id))
                .collect::<Vec<_>>()
        })
        .filter(|v| !v.is_empty());

    let mut entries: Vec<UsageEntry> =
        svc.load_usage_entries_tagged(start, end.saturating_add(1), &pricing)
            .into_iter()
            .filter(|entry| {
                entry.device.as_deref().is_none_or(|dev| {
                    matches_selected_local_device(dev, selected_devices.as_deref())
                })
            })
            .collect();
    for peer in svc
        .usage
        .query()
        .device_visibility()
        .visible_summaries()
        .iter()
    {
        if selected_devices
            .as_deref()
            .is_some_and(|devs| !devs.iter().any(|d| d == &peer.device))
        {
            continue;
        }
        entries.extend(peer.peer_quota_usage_entries(start, end.saturating_add(1)));
    }
    let tokens: f64 = entries
        .iter()
        .filter(|entry| {
            entry.time > start
                && entry.time <= end
                && estimator::belongs_to_provider_with_tools(
                    entry,
                    &sample.provider,
                    &sample.window,
                    allowed_tools.as_deref(),
                )
        })
        .map(UsageEntry::total_tokens)
        .sum();
    if tokens < 10_000.0 {
        return Err("calibration_usage_too_low");
    }
    let previous_end = load_history(data_dir)
        .into_iter()
        .find(|item| item["accountKey"] == session.account_key && item["window"] == session.window)
        .and_then(|item| item["endedAt"].as_str().map(str::to_owned));
    append_history(
        data_dir,
        &json!({
            "id": session.id,
            "provider": session.provider,
            "accountKey": session.account_key,
            "window": session.window,
            "source": "manual-calibration",
            "scope": "local",
            "algorithmVersion": ALGORITHM_VERSION,
            "previousEndAt": previous_end,
            "startedAt": session.started_at,
            "endedAt": sample.sampled_at,
            "startUsedPercent": session.start_used_percent,
            "endUsedPercent": sample.used_percent,
            "deltaPercent": dp,
            "totalTokens": tokens,
        }),
    )
    .map_err(|_| "io_error")
}

fn calibration_delta(
    session: &CalibrationSession,
    sample: &QuotaSample,
) -> Result<f64, &'static str> {
    if session.account_key != sample.account_key || session.start_resets_at != sample.resets_at {
        return Err("calibration_window_reset");
    }
    if sample_time(&sample.sampled_at) - sample_time(&session.started_at) < 5 * 60_000 {
        return Err("calibration_too_short");
    }
    let dp = sample.used_percent - session.start_used_percent;
    if dp < 1.0 {
        return Err("calibration_delta_too_low");
    }
    Ok(dp)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn calibration_rejects_reset_short_window_and_small_delta() {
        let session = CalibrationSession {
            id: "codex-1".into(),
            provider: "openai".into(),
            window: "session".into(),
            started_at: "2026-12-11T00:00:00Z".into(),
            start_used_percent: 10.0,
            start_resets_at: Some("2026-12-11T01:00:00Z".into()),
            account_key: "openai:default".into(),
        };
        let mut sample = QuotaSample {
            provider: session.provider.clone(),
            window: session.window.clone(),
            sampled_at: "2026-12-11T00:04:59Z".into(),
            used_percent: 11.0,
            resets_at: session.start_resets_at.clone(),
            account_key: session.account_key.clone(),
            source: "manual-calibration".into(),
            device: None,
            capture_source: None,
            identity_kind: None,
        };
        assert_eq!(
            calibration_delta(&session, &sample),
            Err("calibration_too_short")
        );
        sample.sampled_at = "2026-12-11T00:05:00Z".into();
        sample.used_percent = 10.99;
        assert_eq!(
            calibration_delta(&session, &sample),
            Err("calibration_delta_too_low")
        );
        sample.used_percent = 11.0;
        assert_eq!(calibration_delta(&session, &sample), Ok(1.0));
        sample.resets_at = Some("2026-12-11T06:00:00Z".into());
        assert_eq!(
            calibration_delta(&session, &sample),
            Err("calibration_window_reset")
        );
    }

    #[test]
    fn sampler_separates_accounts_and_preserves_expired_observations() -> Result<()> {
        let data = tempfile::tempdir()?;
        let now = Utc::now();
        let mut quota = unavailable_kimi("kimi:alpha".into(), "Kimi".into(), "api-key", "unused");
        quota.available = true;
        quota.reason = None;
        quota.fetched_at = Some(now.to_rfc3339());
        quota.windows.push(QuotaWindow {
            kind: "weekly".into(),
            label: "Weekly".into(),
            used_percent: 20.0,
            resets_at: None,
        });
        append_sample(
            data.path(),
            &QuotaSample {
                provider: "kimi".into(),
                account_key: quota.account_key.clone(),
                window: "weekly".into(),
                sampled_at: (now - chrono::Duration::days(91)).to_rfc3339(),
                used_percent: 10.0,
                resets_at: None,
                source: "auto".into(),
                device: None,
                capture_source: None,
                identity_kind: None,
            },
        )?;
        let mut other = quota.clone();
        other.account_key = "kimi:beta".into();
        record_auto_samples(data.path(), std::slice::from_ref(&quota))?;
        record_auto_samples(data.path(), &[quota, other])?;
        let raw = fs::read_to_string(estimator_dir(data.path()).join("samples.jsonl"))?;
        assert_eq!(load_samples(data.path()).len(), 2);
        assert!(raw.contains(r#""captureSource":"api-key""#));
        assert!(raw.contains(r#""identityKind":"observed-account""#));
        let samples = raw
            .lines()
            .map(serde_json::from_str::<QuotaSample>)
            .collect::<Result<Vec<_>, _>>()?;
        assert_eq!(
            samples
                .iter()
                .map(|s| s.account_key.as_str())
                .collect::<Vec<_>>(),
            ["kimi:alpha", "kimi:alpha", "kimi:beta"]
        );
        Ok(())
    }

    #[test]
    fn disk_cached_named_kimi_and_sample_write_errors_surface_cleanly() -> Result<()> {
        let data = tempfile::tempdir()?;
        let mut quota =
            unavailable_kimi("kimi:work".into(), "Kimi · Work".into(), "api-key", "err");
        quota.available = true;
        quota.reason = None;
        quota.fetched_at = Some(Utc::now().to_rfc3339());
        quota.windows.push(QuotaWindow {
            kind: "session".into(),
            label: "5-hour".into(),
            used_percent: 33.0,
            resets_at: None,
        });
        let cache_path = named_kimi_cache_path(data.path(), "kimi:work");
        write_cached_provider(&cache_path, &quota);
        let loaded = read_cached_provider(&cache_path, "kimi:work").expect("cached named kimi");
        assert_eq!(loaded.reason.as_deref(), Some("stale"));
        assert_eq!(loaded.windows[0].used_percent, 33.0);

        // Blocking quota-estimator with a regular file must yield an Err (never silently swallowed).
        let blocked = tempfile::tempdir()?;
        fs::write(blocked.path().join("quota-estimator"), b"not-a-dir")?;
        let write_res = record_auto_samples(blocked.path(), &[quota]);
        assert!(write_res.is_err());

        // Window resolver handles today/24h/7d/day and rejects invalid ranges.
        let now = Local::now();
        let (f_today, t_today) = resolve_consumption_window(
            &ConsumptionQuery {
                range: Some("today".into()),
                ..ConsumptionQuery::default()
            },
            now,
        )
        .expect("today window");
        assert!(f_today <= t_today);
        assert!(
            resolve_consumption_window(
                &ConsumptionQuery {
                    range: Some("bogus".into()),
                    ..ConsumptionQuery::default()
                },
                now,
            )
            .is_none()
        );
        Ok(())
    }

    #[test]
    fn default_quota_samples_never_inherit_another_devices_identity() {
        let mut accounts = DeviceAccounts::default();
        accounts.note("local", "antigravity", "antigravity:desktop", true);
        accounts.note("ubuntu", "antigravity", "antigravity:linux", false);
        let resolve = |d| accounts.resolve(d, "antigravity", "antigravity:default");
        assert_eq!(resolve("local"), "antigravity:desktop");
        assert_eq!(resolve("ubuntu"), "antigravity:linux");
        assert_eq!(resolve("other"), "antigravity:default@other");
        accounts.note("ubuntu", "antigravity", "antigravity:second", false);
        assert_eq!(
            accounts.resolve("ubuntu", "antigravity", "antigravity:default"),
            "antigravity:default@ubuntu"
        );
        assert_ne!(
            accounts.resolve("ubuntu", "antigravity", "antigravity:cli"),
            accounts.resolve("local", "antigravity", "antigravity:cli")
        );
    }

    fn antigravity_card(account_key: &str, label: &str, device: &str) -> ProviderQuota {
        ProviderQuota {
            provider: "antigravity".into(),
            tool: "antigravity".into(),
            label: label.into(),
            available: true,
            reason: None,
            source: Some("hub-rpc".into()),
            plan_type: None,
            credits_balance: None,
            reset_credits: None,
            account_key: account_key.into(),
            fetched_at: Some("2026-12-14T02:00:00Z".into()),
            windows: vec![QuotaWindow {
                kind: "session".into(),
                label: "Gemini · 5 小时".into(),
                used_percent: 20.0,
                resets_at: Some("2026-12-14T06:00:00Z".into()),
            }],
            device: device.into(),
            device_label: device.into(),
            account_state: None,
        }
    }

    fn quota_service(dir: &Path) -> Result<Arc<QuotaService>> {
        let (usage, _worker) = UsageState::initialize(crate::usage::Options {
            data_dir: dir.to_owned(),
            sources: dm_collect::SOURCES
                .iter()
                .map(|s| (s.tool, dm_collect::Locations::new(dir.join(s.tool.id()))))
                .collect(),
            legacy_db: None,
            pricing: None,
            include_wsl: false,
            wsl_distros: Vec::new(),
            skip_synced_distros: true,
            scan_interval_sec: 300,
            path_settings: None,
        })?;
        Ok(QuotaService::new(usage))
    }

    #[tokio::test]
    async fn cached_providers_replace_default_placeholder_and_fill_live_plan() -> Result<()> {
        let data = tempfile::tempdir()?;
        let svc = quota_service(data.path())?;
        let key = "antigravity:1111222233334444";
        let mut disk = antigravity_card(key, "Antigravity", "local");
        disk.source = Some("cli-hub-rpc".into());
        disk.plan_type = Some("Google AI Pro · Trial".into());
        write_cached_provider(&data.path().join("antigravity-quota.json"), &disk);
        let mut placeholder = antigravity_card("antigravity:default", "Antigravity", "local");
        placeholder.available = false;
        placeholder.windows.clear();
        svc.cache.lock().expect("cache").providers = vec![placeholder];
        let restored = svc.read_cached_providers().await;
        assert_eq!(restored.len(), 1);
        assert_eq!(restored[0].account_key, key);
        assert!(restored[0].available);
        assert_eq!(restored[0].plan_type, disk.plan_type);

        let mut live = antigravity_card(key, "Antigravity", "local");
        live.windows[0].used_percent = 76.0;
        svc.cache.lock().expect("cache").providers = vec![live];
        let merged = svc.read_cached_providers().await;
        assert!(merged[0].reason.is_none());
        assert!((merged[0].windows[0].used_percent - 76.0).abs() < f64::EPSILON);
        let items =
            build_consumption_items(&merged, &[], &[], vec![], &[], 0, i64::MAX, None, None);
        assert_eq!(items[0].plan_type, disk.plan_type);
        Ok(())
    }

    #[test]
    fn hub_missing_identity_never_persists_default_sample() -> Result<()> {
        let data = tempfile::tempdir()?;
        let mut card = antigravity_card("antigravity:default", "Antigravity", "local");
        card.fetched_at = Some(Utc::now().to_rfc3339());
        assert_eq!(record_auto_samples(data.path(), &[card])?, 0);
        assert!(load_samples(data.path()).is_empty());
        assert!(!estimator_dir(data.path()).join("samples.jsonl").exists());
        Ok(())
    }

    #[test]
    fn sampler_skips_cached_stale_and_unchanged_observations() -> Result<()> {
        let data = tempfile::tempdir()?;
        let mut card = antigravity_card("antigravity:1111222233334444", "Antigravity", "local");
        card.source = Some("cli-hub-rpc".into());
        card.fetched_at = Some(Utc::now().to_rfc3339());
        for reason in ["cached_hub_not_running", "cached", "stale"] {
            card.reason = Some(reason.into());
            assert_eq!(
                record_auto_samples(data.path(), std::slice::from_ref(&card))?,
                0
            );
        }
        card.reason = None;
        assert_eq!(
            record_auto_samples(data.path(), std::slice::from_ref(&card))?,
            1
        );
        card.windows[0].used_percent = 80.0;
        assert_eq!(record_auto_samples(data.path(), &[card])?, 0);
        assert_eq!(load_samples(data.path()).len(), 1);
        Ok(())
    }

    #[tokio::test]
    async fn codex_distinguishes_missing_auth_disabled_oauth_and_empty_rollout() -> Result<()> {
        let data = tempfile::tempdir()?;
        let dir = data.path();
        let svc = quota_service(dir)?;
        let roots = [dir.to_owned()];
        for (oauth, reason) in [
            (true, "not_signed_in"),
            (false, "oauth_disabled_no_rollout"),
        ] {
            let q = svc.fetch_codex(dir, &roots, oauth).await;
            assert_eq!(q.reason.as_deref(), Some(reason));
        }
        fs::create_dir_all(dir.join("sessions"))?;
        fs::write(dir.join("sessions/rollout-test.jsonl"), "{}")?;
        for oauth in [true, false] {
            let q = svc.fetch_codex(dir, &roots, oauth).await;
            assert_eq!(q.reason.as_deref(), Some("rollout_empty"));
        }
        Ok(())
    }

    #[tokio::test]
    async fn codex_quota_never_borrows_another_roots_identity_or_cached_balance() -> Result<()> {
        let data = tempfile::tempdir()?;
        let dir = data.path();
        let svc = quota_service(dir)?;
        let roots = [dir.join("first"), dir.join("second")];
        for root in &roots {
            fs::create_dir_all(root)?;
        }
        fs::write(
            roots[0].join("auth.json"),
            r#"{"tokens":{"access_token":"mock-token"}}"#,
        )?;
        fs::write(
            roots[1].join("auth.json"),
            r#"{"tokens":{"access_token":"other","account_id":"other"}}"#,
        )?;
        let quota = svc.fetch_codex(dir, &roots, false).await;
        assert_eq!(quota.account_key, "openai:default");

        let path = dir.join("codex-quota.json");
        let cached =
            parse_codex_wham_at(&usage_body(2), "openai:1111222233334444", Utc::now()).unwrap();
        write_cached_provider(&path, &cached);
        let fallback = read_cached_provider(&path, &quota.account_key).unwrap();
        assert!(fallback.reset_credits.is_none());
        assert!(fallback.credits_balance.is_none());
        Ok(())
    }

    fn usage_body(count: u32) -> Value {
        json!({
            "rate_limit": {"primary_window": {"used_percent": 12}},
            "credits": {"balance": "12.50"},
            "rate_limit_reset_credits": {"available_count": count}
        })
    }

    #[test]
    fn codex_wham_distinguishes_missing_invalid_zero_and_positive_counts() {
        let now = Utc::now();
        let parse = |body: &Value| parse_codex_wham_at(body, "openai:test", now).unwrap();
        let mut body = usage_body(3);
        let quota = parse(&body);
        assert_eq!(quota.credits_balance, Some(12.5));
        let credits = quota.reset_credits.unwrap();
        assert_eq!(credits.available_count, 3);
        assert_eq!(credits.observed_at, now.to_rfc3339());
        assert_eq!(credits.detail_state, ResetCreditDetailState::NotRequested);
        body["credits"]["balance"] = json!(12.5);
        body["rate_limit_reset_credits"] = json!({});
        assert_eq!(parse(&body).credits_balance, Some(12.5));
        assert!(parse(&body).reset_credits.is_none());
        for invalid in [json!(-1), json!(1.5), json!(4_294_967_296_u64), json!(null)] {
            body["rate_limit_reset_credits"]["available_count"] = invalid;
            assert!(parse(&body).reset_credits.is_none());
        }
        body["rate_limit_reset_credits"]["available_count"] = json!(0.0);
        assert_eq!(parse(&body).reset_credits.unwrap().available_count, 0);
    }

    async fn mock_wham(
        svc: &QuotaService,
        account_key: &str,
        count: u32,
        status: StatusCode,
        detail: Value,
        expected_probes: usize,
    ) -> Result<ResetCredits> {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let probes = Arc::new(AtomicUsize::new(0));
        let counter = Arc::clone(&probes);
        let app = axum::Router::new().fallback(move |req: axum::extract::Request| {
            let detail = detail.clone();
            let counter = Arc::clone(&counter);
            async move {
                assert_eq!(req.method(), "GET");
                assert_eq!(req.headers()["authorization"], "Bearer mock-token");
                assert_eq!(req.headers()["chatgpt-account-id"], "mock-account");
                match req.uri().path() {
                    "/wham/usage" => (StatusCode::OK, Json(usage_body(count))),
                    "/wham/rate-limit-reset-credits" => {
                        counter.fetch_add(1, Ordering::SeqCst);
                        if status == StatusCode::REQUEST_TIMEOUT {
                            std::future::pending::<()>().await;
                        }
                        (status, Json(detail))
                    }
                    _ => panic!("unexpected WHAM request"),
                }
            }
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let base = format!("http://{}/wham", listener.local_addr()?);
        let server = tokio::spawn(async move { axum::serve(listener, app).await });
        let auth = CodexAuth {
            access_token: "mock-token".into(),
            account_id: Some("mock-account".into()),
        };
        let dir = svc.usage.snapshot().data_dir;
        let timeout = if status == StatusCode::REQUEST_TIMEOUT {
            Duration::from_millis(150)
        } else {
            Duration::from_secs(3)
        };
        let quota = svc
            .fetch_codex_wham_at(
                &dir,
                account_key,
                &auth,
                &format!("{base}/usage"),
                &format!("{base}/rate-limit-reset-credits"),
                timeout,
            )
            .await
            .map_err(anyhow::Error::msg)?;
        server.abort();
        assert_eq!(probes.load(Ordering::SeqCst), expected_probes);
        let path = dir.join("codex-quota.json");
        let disk = fs::read_to_string(&path)?;
        for secret in ["mock-id", "mock-account", "mock-token", "@example.com"] {
            assert!(!disk.contains(secret));
        }
        let cached = read_cached_provider(&path, account_key).unwrap();
        assert_eq!(quota.reset_credits, cached.reset_credits);
        let credits = quota.reset_credits.unwrap();
        assert_eq!(credits.available_count, count);
        Ok(credits)
    }

    fn mock_quota_service(dir: &Path) -> Result<Arc<QuotaService>> {
        let mut svc = quota_service(dir)?;
        Arc::get_mut(&mut svc).unwrap().http = reqwest::Client::builder().no_proxy().build()?;
        Ok(svc)
    }

    #[tokio::test]
    async fn codex_reset_credits_group_expiries_and_cache_by_account_and_count() -> Result<()> {
        let data = tempfile::tempdir()?;
        let svc = mock_quota_service(data.path())?;
        let now = Utc::now();
        let soon = (now + Days::new(2)).to_rfc3339();
        let later = (now + Days::new(9)).to_rfc3339();
        let detail = json!({"credits": [
            {"id":"mock-id-1", "status":"available", "expires_at":null},
            {"id":"mock-id-2", "status":"available", "expires_at":later},
            {"id":"mock-id-3", "status":"available", "expires_at":soon, "email":"x@example.com"},
            {"id":"mock-id-4", "status":"available", "expires_at":soon},
            {"id":"mock-id-5", "status":"used","expires_at":"bad"},
            {"id":" ", "status":"available"}
        ]});
        let key = "openai:1111222233334444";
        let credits = mock_wham(&svc, key, 4, StatusCode::OK, detail.clone(), 1).await?;
        assert_eq!(credits.detail_state, ResetCreditDetailState::Available);
        assert_eq!(credits.next_expiry_at, Some(soon.clone()));
        assert_eq!(credits.expiring_within_7d, Some(2));
        assert_eq!(
            serde_json::to_value(&credits)?["expires"],
            json!([
                {"count":2, "expiresAt":soon}, {"count":1, "expiresAt":later}, {"count":1, "expiresAt":null}
            ])
        );
        let cached = mock_wham(&svc, key, 4, StatusCode::OK, Value::Null, 0).await?;
        assert_eq!(cached.expires, credits.expires);
        {
            let mut cache = svc.reset_credits_cache.lock().unwrap();
            let earlier = Instant::now()
                .checked_sub(Duration::from_secs(60))
                .unwrap_or_else(Instant::now);
            for i in 0..31 {
                cache.insert(format!("openai:seed-{i}"), (earlier, credits.clone()));
            }
        }
        mock_wham(
            &svc,
            "openai:5555666677778888",
            4,
            StatusCode::OK,
            detail.clone(),
            1,
        )
        .await?;
        {
            let mut cache = svc.reset_credits_cache.lock().unwrap();
            assert_eq!(cache.len(), 32);
            let ts = &mut cache.get_mut(key).unwrap().0;
            *ts = ts.checked_sub(RESET_CREDITS_TTL).unwrap_or(*ts);
        }
        mock_wham(&svc, key, 4, StatusCode::OK, detail.clone(), 1).await?;
        let zero = mock_wham(&svc, key, 0, StatusCode::OK, Value::Null, 0).await?;
        assert_eq!(zero.detail_state, ResetCreditDetailState::Available);
        assert_eq!(zero.expiring_within_7d, Some(0));
        assert_eq!(zero.expires, Some(vec![]));
        mock_wham(&svc, key, 4, StatusCode::OK, detail.clone(), 1).await?;
        let mismatch = mock_wham(&svc, key, 3, StatusCode::OK, detail, 1).await?;
        assert_eq!(mismatch.detail_state, ResetCreditDetailState::Partial);
        assert_eq!(mismatch.next_expiry_at, None);
        assert_eq!(mismatch.expiring_within_7d, None);
        assert_eq!(mismatch.expires, None);
        Ok(())
    }

    #[tokio::test]
    async fn codex_reset_credit_detail_failures_keep_usage_count_and_retry() -> Result<()> {
        use ResetCreditDetailState::{SignInExpired, Unavailable};
        let data = tempfile::tempdir()?;
        let svc = mock_quota_service(data.path())?;
        let malformed =
            json!({"credits":[{"id":"mock-id","status":"available","expires_at":"bad"}]});
        for (status, state) in [
            (StatusCode::UNAUTHORIZED, SignInExpired),
            (StatusCode::FORBIDDEN, SignInExpired),
            (StatusCode::TOO_MANY_REQUESTS, Unavailable),
            (StatusCode::OK, Unavailable),
            (StatusCode::REQUEST_TIMEOUT, Unavailable),
        ] {
            let credits = mock_wham(
                &svc,
                "openai:1111222233334444",
                1,
                status,
                malformed.clone(),
                1,
            )
            .await?;
            assert_eq!(credits.detail_state, state);
            assert_eq!(credits.expires, None);
        }
        Ok(())
    }

    #[tokio::test]
    async fn quota_requests_preserve_http_status_and_timeout() -> Result<()> {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt};
        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(3))
            .build()?;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let url = format!("http://{}", listener.local_addr()?);
        for status in [401, 403, 429] {
            let serve = async {
                let (stream, _) = listener.accept().await?;
                let mut reader = tokio::io::BufReader::new(stream);
                let mut line = String::new();
                while reader.read_line(&mut line).await? > 0 && !line.trim().is_empty() {
                    line.clear();
                }
                let response = format!(
                    "HTTP/1.1 {status} Error\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                );
                reader.get_mut().write_all(response.as_bytes()).await
            };
            let (served, result) = tokio::join!(serve, fetch_quota_json(client.get(&url)));
            served?;
            assert_eq!(result.unwrap_err(), format!("http_{status}"));
        }
        let timeout = fetch_quota_json(client.get(&url).timeout(Duration::from_millis(50))).await;
        assert_eq!(timeout.unwrap_err(), "timeout");
        Ok(())
    }

    fn legacy_antigravity_sample(account_key: &str) -> QuotaSample {
        QuotaSample {
            sampled_at: "2026-12-14T00:30:00Z".into(),
            provider: "antigravity".into(),
            account_key: account_key.into(),
            window: "session".into(),
            used_percent: 5.0,
            resets_at: Some("2026-12-14T06:00:00Z".into()),
            source: "auto".into(),
            device: None,
            capture_source: None,
            identity_kind: None,
        }
    }

    #[test]
    fn dedupe_samples_normalizes_instants_and_preserves_device_provenance() {
        let sample = legacy_antigravity_sample("antigravity:ultra");
        let mut samples = vec![
            QuotaSample {
                sampled_at: "2026-12-14T00:30:00+00:00".into(),
                ..sample.clone()
            },
            QuotaSample {
                sampled_at: "2026-12-14T00:30:00.000Z".into(),
                device: Some("local".into()),
                ..sample.clone()
            },
            QuotaSample {
                sampled_at: "2026-12-14T00:30:00+00:00".into(),
                device: Some("wsl".into()),
                used_percent: 15.0,
                ..sample
            },
        ];
        dedupe_samples(&mut samples);
        assert_eq!(samples.len(), 2);
        assert_eq!(sample_device_label(&samples[0]), "本机");
        assert_eq!(sample_device_label(&samples[1]), "wsl");
        assert!((samples[1].used_percent - 15.0).abs() < f64::EPSILON);
    }

    fn gemini_usage(device: Option<&str>, tokens: f64, cost_cny: f64) -> UsageEntry {
        UsageEntry {
            device: device.map(str::to_owned),
            time: sample_time("2026-12-14T01:00:00Z"),
            tool: Tool::Antigravity,
            model_resolved: "gemini".into(),
            input_other: tokens,
            input_cache_read: 0.0,
            input_cache_creation: 0.0,
            output: 0.0,
            cost_cny,
        }
    }

    #[test]
    fn consumption_isolates_legacy_samples_and_usage_by_account_device() {
        let pro = "antigravity:pro";
        let ultra = "antigravity:ultra";
        let wsl = QuotaSample {
            device: Some("wsl".into()),
            ..legacy_antigravity_sample(ultra)
        };
        let samples = vec![
            legacy_antigravity_sample(pro),
            wsl.clone(),
            QuotaSample {
                sampled_at: "2026-12-14T01:30:00Z".into(),
                used_percent: 12.0,
                ..wsl
            },
            // A stale local Ultra observation would inflate the WSL delta to 85.
            QuotaSample {
                sampled_at: "2026-12-14T02:00:00Z".into(),
                used_percent: 90.0,
                ..legacy_antigravity_sample(ultra)
            },
        ];
        let records = [
            gemini_usage(Some("local"), 100.0, 1.25),
            gemini_usage(Some("wsl"), 200.0, 2.5),
        ];
        let items = build_consumption_items(
            &[antigravity_card(pro, "Pro", "local")],
            &[("wsl".into(), vec![antigravity_card(ultra, "Ultra", "wsl")])],
            &[],
            samples,
            &records,
            0,
            i64::MAX,
            None,
            None,
        );
        assert_eq!(items.len(), 2);
        let local = items.iter().find(|i| i.account_key == pro).expect("Pro");
        assert_eq!(local.devices, ["本机"]);
        assert_eq!(local.usage_tokens, Some(100));
        assert_eq!(local.usage_cost_cny, Some(1.25));
        let peer = items
            .iter()
            .find(|i| i.account_key == ultra)
            .expect("Ultra");
        assert_eq!(peer.devices, ["wsl"]);
        assert_eq!(peer.sample_count, 2);
        assert_eq!(peer.delta_percent, Some(7.0));
        assert_eq!(peer.usage_tokens, Some(200));
        assert_eq!(peer.usage_cost_cny, Some(2.5));
    }

    #[test]
    fn capacity_isolates_cached_peer_usage_and_respects_disabled_peers() -> Result<()> {
        let data = tempfile::tempdir()?;
        let dir = data.path();
        let svc = quota_service(dir)?;
        let pro = antigravity_card("antigravity:pro", "Pro", "local");
        let ultra = antigravity_card("antigravity:ultra", "Ultra", "wsl");
        let now = Utc::now();
        let samples = |key: &str| {
            [(60, 5.0), (0, 15.0)].map(|(minutes, used_percent)| QuotaSample {
                sampled_at: (now - chrono::Duration::minutes(minutes)).to_rfc3339(),
                resets_at: None,
                used_percent,
                capture_source: Some("cli-hub-rpc".into()),
                ..legacy_antigravity_sample(key)
            })
        };
        for sample in samples(&pro.account_key) {
            append_sample(dir, &sample)?;
        }
        let wire = json!({
            "version": 7, "device": "wsl", "days": {},
            "quotaSamples": samples(&ultra.account_key),
            "quotaUsage": [{
                "start": (now - chrono::Duration::minutes(30)).to_rfc3339(),
                "tool": Tool::Antigravity.id(), "model": "gemini", "i": 100, "c": 2.0
            }]
        });
        let summary = crate::sync::decode_summary(&serde_json::to_vec(&wire)?)?;
        assert_eq!(
            summary.peer_quota_usage_entries(0, i64::MAX)[0]
                .device
                .as_deref(),
            Some("wsl")
        );
        svc.usage
            .query()
            .peer_cache()
            .expect("peer cache")
            .upsert_remote_peer(dir, "wsl", summary)?;
        let configure = |enabled| {
            AppSettings::update_in_dir(dir, |app| {
                app.sync.session_peers = vec![crate::app_settings::SessionPeerEntry {
                    device: "wsl".into(),
                    enabled,
                    ..Default::default()
                }];
                Ok(())
            })
        };
        let cards = [pro, ultra];
        configure(true)?;
        let capacity = svc.compute_capacities(&cards, "all");
        assert_eq!(
            capacity["antigravity:pro"].targets[0].full_window_cost_cny,
            None
        );
        let cost = capacity["antigravity:ultra"].targets[0]
            .full_window_cost_cny
            .expect("WSL cost");
        assert!((cost - 20.0).abs() < 1e-9);
        configure(false)?;
        let capacity = svc.compute_capacities(&cards, "all");
        assert!(!capacity.contains_key("antigravity:ultra"));
        Ok(())
    }

    #[test]
    fn consumption_combines_shared_devices_and_untagged_usage_only() {
        let key = "antigravity:shared";
        let records = [
            gemini_usage(Some("本机"), 100.0, 1.0),
            gemini_usage(Some("wsl"), 200.0, 2.0),
            gemini_usage(None, 50.0, 0.5),
            gemini_usage(Some("other"), 900.0, 9.0),
        ];
        let items = build_consumption_items(
            &[antigravity_card(key, "Pro", "local")],
            &[("wsl".into(), vec![antigravity_card(key, "Pro", "wsl")])],
            &[],
            vec![],
            &records,
            0,
            i64::MAX,
            None,
            None,
        );
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].devices, ["本机", "wsl"]);
        assert_eq!(items[0].usage_tokens, Some(350));
        assert_eq!(items[0].usage_cost_cny, Some(3.5));
    }

    #[test]
    fn consumption_skips_conflicting_legacy_antigravity_identities() {
        let active = "antigravity:a4c8ac0a5f1979d6";
        let samples = [
            "antigravity:default",
            "antigravity:2b4f892c984933f1",
            active,
            "antigravity:cli:34b3c34fc97f402f",
        ]
        .into_iter()
        .map(legacy_antigravity_sample)
        .collect();
        let items = build_consumption_items(
            &[antigravity_card(active, "Antigravity", "local")],
            &[],
            &[],
            samples,
            &[],
            0,
            i64::MAX,
            None,
            None,
        );

        assert_eq!(items.len(), 1);
        assert_eq!(items[0].account_key, active);
        assert_eq!(items[0].devices, ["本机"]);
    }

    #[test]
    fn consumption_uses_sourced_antigravity_identity_before_cache_warms() {
        let active = "antigravity:a4c8ac0a5f1979d6";
        let samples = vec![
            legacy_antigravity_sample("antigravity:default"),
            legacy_antigravity_sample("antigravity:2b4f892c984933f1"),
            QuotaSample {
                device: Some("local".into()),
                capture_source: Some("hub-rpc".into()),
                identity_kind: Some("verified-account".into()),
                ..legacy_antigravity_sample(active)
            },
        ];
        let items = build_consumption_items(&[], &[], &[], samples, &[], 0, i64::MAX, None, None);

        assert_eq!(items.len(), 1);
        assert_eq!(items[0].account_key, active);
        assert_eq!(items[0].devices, ["本机"]);
    }

    #[test]
    fn pro_ultra_and_polluted_default_project_exactly_two_accounts() {
        let pro = "antigravity:a4c8ac0a5f1979d6";
        let ultra = "antigravity:2b4f892c984933f1";
        let mut pro_card = antigravity_card(pro, "Antigravity Pro", "local");
        pro_card.plan_type = Some("Google AI Pro · Trial".into());
        pro_card.account_state = Some("switched".into());
        let mut ultra_card = antigravity_card(ultra, "Antigravity Ultra", "local");
        ultra_card.plan_type = Some("Google AI Ultra 5x".into());
        let sourced = |key: &str, sampled_at: &str, used_percent: f64| QuotaSample {
            sampled_at: sampled_at.into(),
            used_percent,
            capture_source: Some("hub-rpc".into()),
            identity_kind: Some("verified-account".into()),
            ..legacy_antigravity_sample(key)
        };
        let polluted = |sampled_at: &str, used_percent: f64| QuotaSample {
            sampled_at: sampled_at.into(),
            used_percent,
            capture_source: Some("hub-rpc".into()),
            identity_kind: Some("device-fallback".into()),
            ..legacy_antigravity_sample("antigravity:default")
        };
        let items = build_consumption_items(
            &[pro_card, ultra_card],
            &[],
            &[],
            vec![
                sourced(pro, "2026-12-14T00:30:00Z", 10.0),
                sourced(pro, "2026-12-14T01:30:00Z", 20.0),
                sourced(ultra, "2026-12-14T00:30:00Z", 30.0),
                sourced(ultra, "2026-12-14T01:30:00Z", 40.0),
                polluted("2026-12-14T00:45:00Z", 50.0),
                polluted("2026-12-14T01:45:00Z", 90.0),
            ],
            &[],
            0,
            i64::MAX,
            None,
            None,
        );
        assert_eq!(items.len(), 2);
        let pro_item = items
            .iter()
            .find(|item| item.account_key == pro)
            .expect("Pro");
        assert_eq!(pro_item.plan_type.as_deref(), Some("Google AI Pro · Trial"));
        assert_eq!(pro_item.delta_percent, Some(10.0));
        let ultra_item = items
            .iter()
            .find(|item| item.account_key == ultra)
            .expect("Ultra");
        assert_eq!(ultra_item.plan_type.as_deref(), Some("Google AI Ultra 5x"));
        assert_eq!(ultra_item.delta_percent, Some(10.0));
        assert!(
            !items
                .iter()
                .any(|item| item.account_key.contains("default"))
        );
    }

    #[test]
    fn consumption_keeps_anonymous_history_on_a_device_without_active_accounts() {
        let peer = antigravity_card("antigravity:a4c8ac0a5f1979d6", "Antigravity", "wsl");
        let items = build_consumption_items(
            &[],
            &[("wsl".into(), vec![peer])],
            &[],
            vec![legacy_antigravity_sample("antigravity:default")],
            &[],
            0,
            i64::MAX,
            None,
            None,
        );

        assert_eq!(items.len(), 1);
        assert_eq!(items[0].account_key, "antigravity:default@local");
        assert_eq!(items[0].devices, ["本机"]);
    }

    #[test]
    fn legacy_single_account_history_still_computes_consumption() {
        let samples = vec![
            legacy_antigravity_sample("antigravity:default"),
            QuotaSample {
                sampled_at: "2026-12-14T01:30:00Z".into(),
                used_percent: 12.0,
                ..legacy_antigravity_sample("antigravity:default")
            },
        ];
        let items = build_consumption_items(&[], &[], &[], samples, &[], 0, i64::MAX, None, None);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].account_key, "antigravity:default@local");
        assert_eq!(items[0].delta_percent, Some(7.0));
    }

    #[test]
    fn consumption_skips_fallbacks_without_devices_outside_the_window() {
        let active = "antigravity:a4c8ac0a5f1979d6";
        let samples = [
            "antigravity:default@local",
            "antigravity:cli:34b3c34fc97f402f",
        ]
        .into_iter()
        .map(|key| QuotaSample {
            capture_source: Some("unknown".into()),
            ..legacy_antigravity_sample(key)
        })
        .collect();
        let items = build_consumption_items(
            &[antigravity_card(active, "Antigravity", "local")],
            &[],
            &[],
            samples,
            &[],
            sample_time("2026-12-14T01:00:00Z"),
            sample_time("2026-12-14T03:00:00Z"),
            None,
            None,
        );

        assert_eq!(items.len(), 1);
        assert_eq!(items[0].account_key, active);
    }

    #[test]
    fn consumption_quarantines_legacy_default_and_merges_peer_devices() {
        let local_ide = antigravity_card("antigravity:1111222233334444", "Antigravity", "local");
        let local_cli =
            antigravity_card("antigravity:9999888877776666", "Antigravity CLI", "local");
        let wsl_same = antigravity_card("antigravity:1111222233334444", "Antigravity", "wsl");

        let from_ms = chrono::DateTime::parse_from_rfc3339("2026-12-14T00:00:00Z")
            .unwrap()
            .timestamp_millis();
        let to_ms = chrono::DateTime::parse_from_rfc3339("2026-12-14T03:00:00Z")
            .unwrap()
            .timestamp_millis();

        let samples = vec![
            legacy_antigravity_sample("antigravity:default"),
            QuotaSample {
                sampled_at: "2026-12-14T01:30:00Z".into(),
                used_percent: 20.0,
                ..legacy_antigravity_sample("antigravity:1111222233334444")
            },
        ];

        let items = build_consumption_items(
            &[local_ide, local_cli],
            &[("wsl".into(), vec![wsl_same])],
            &[],
            samples,
            &[],
            from_ms,
            to_ms,
            None,
            None,
        );

        // Must have exactly 2 items (IDE + CLI), NEVER a 3rd duplicate `antigravity:default`.
        assert_eq!(items.len(), 2);
        let ide_item = items
            .iter()
            .find(|i| i.account_key == "antigravity:1111222233334444")
            .expect("ide item");
        assert_eq!(ide_item.delta_percent, None);
        assert_eq!(ide_item.sample_count, 1);
        assert_eq!(ide_item.devices, vec!["本机".to_owned(), "wsl".to_owned()]);

        // Secondary CLI account must NOT inherit legacy `antigravity:default` samples.
        let cli_item = items
            .iter()
            .find(|i| i.account_key == "antigravity:9999888877776666")
            .expect("cli item");
        assert_eq!(cli_item.status, "no_samples");
        assert_eq!(cli_item.devices, vec!["本机".to_owned()]);
    }

    #[test]
    fn extracts_codex_and_kimi_membership_tiers_and_unified_kimi_uid() {
        assert_eq!(normalize_codex_plan("plus").as_deref(), Some("Plus"));
        assert_eq!(normalize_codex_plan("prolite").as_deref(), Some("Pro 5x"));
        assert_eq!(normalize_codex_plan("pro").as_deref(), Some("Pro 20x"));
        assert_eq!(normalize_codex_plan("pro_20x").as_deref(), Some("Pro 20x"));
        assert_eq!(
            normalize_codex_plan("enterprise").as_deref(),
            Some("Enterprise")
        );

        let payload = URL_SAFE_NO_PAD
            .encode(r#"{"https://api.openai.com/auth":{"chatgpt_plan_type":"plus"}}"#);
        let fake_jwt = format!("hdr.{payload}.sig");
        assert_eq!(
            extract_codex_plan_from_id_token(&fake_jwt).as_deref(),
            Some("Plus")
        );

        assert_eq!(
            kimi_me_url("https://api.kimi.com/coding/v1/usages"),
            "https://api.kimi.com/coding/v1/me"
        );
        let me = parse_kimi_me_body(&json!({
            "user_id": "cq8ge8mcp7f486k60lpg",
            "user_level": 25,
            "user_level_name": "Allegretto"
        }));
        assert_eq!(me.user_id.as_deref(), Some("cq8ge8mcp7f486k60lpg"));
        assert_eq!(me.user_level_name.as_deref(), Some("Allegretto"));
    }

    #[test]
    fn historical_provider_archive_retains_switched_accounts_and_removes_safely() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let dir = tmp.path();

        let mut pro = antigravity_card("antigravity:1111222233334444", "Antigravity", "local");
        pro.plan_type = Some("Google AI Pro".into());
        pro.fetched_at = Some("2026-12-15T08:00:00Z".into());

        let mut ultra = antigravity_card("antigravity:aaaa222233334444", "Antigravity", "local");
        ultra.plan_type = Some("Google AI Ultra 5x".into());
        ultra.fetched_at = Some("2026-12-16T08:00:00Z".into());

        // Legacy displaced cache file (existing disk format) + unified archive.
        write_cached_provider(&dir.join("antigravity-quota-1111222233334444.json"), &pro);
        archive_verified_provider(dir, &pro);
        archive_verified_provider(dir, &ultra);

        // Unverified default accounts must never be archived.
        let default_card = antigravity_card("antigravity:default", "Antigravity", "local");
        archive_verified_provider(dir, &default_card);
        assert!(verified_archive_slot("antigravity", "antigravity:default").is_none());
        assert!(verified_archive_slot("antigravity", "antigravity:../escape").is_none());

        // When Ultra is active, Pro appears in historicalProviders with account_state="switched".
        let historical =
            collect_historical_providers(dir, std::slice::from_ref(&ultra), None, None, None);
        assert_eq!(historical.len(), 1);
        assert_eq!(historical[0].account_key, "antigravity:1111222233334444");
        assert_eq!(historical[0].plan_type.as_deref(), Some("Google AI Pro"));
        assert_eq!(historical[0].account_state.as_deref(), Some("switched"));
        assert_eq!(historical[0].reason.as_deref(), Some("historical_switched"));

        // Historical snapshots must never write auto samples.
        let written = record_auto_samples(dir, &historical).expect("auto samples");
        assert_eq!(written, 0);

        // Switching back to Pro moves Pro out of historicalProviders and puts Ultra into it.
        let switched_back = collect_historical_providers(dir, &[pro], None, None, None);
        assert_eq!(switched_back.len(), 1);
        assert_eq!(switched_back[0].account_key, "antigravity:aaaa222233334444");

        // Removing Pro deletes both unified archive and legacy hash cache without touching Ultra.
        let removed = remove_archived_provider(dir, "antigravity", "antigravity:1111222233334444");
        assert_eq!(removed, 2);
        let after_remove = collect_historical_providers(dir, &[ultra], None, None, None);
        assert!(after_remove.is_empty());
    }
}
