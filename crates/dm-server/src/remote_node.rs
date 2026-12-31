//! Independent, default-off read-only `RemoteNode` for cross-device session & extensions browsing.
//!
//! Security boundaries:
//! - Completely decoupled lifecycle & TCP listener from the main loopback dashboard server.
//! - Default OFF (`enabled = false`, `allow_remote_read = false`).
//! - Constant-time token comparison via `ring::constant_time::verify_slices_are_equal`.
//! - Strict read-only GET method + path whitelist (`/api/remote/health`, `/api/remote/sessions`,
//!   `/api/remote/sessions/preview`, `/api/remote/extensions`). Zero remote write routes.
//! - Bounded concurrency (`Semaphore`) and bounded timeout/response size; tokens are never logged.

use std::collections::{BTreeMap, BTreeSet};
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use axum::Json;
use axum::Router;
use axum::extract::{Path, Query, Request, State};
use axum::http::{HeaderMap, Method, StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use chrono::Utc;
use ring::hmac;
use ring::rand::{SecureRandom, SystemRandom};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::sync::{Notify, Semaphore};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use crate::app_settings::{
    AliyunQuotaPatch, AppSettings, AppSettingsPatch, KimiQuotaAccountPatch, SessionPeerEntry,
    SshTunnelConfig,
};
use crate::extensions::{ExtensionRoots, scan_with_roots};
use crate::quota::estimator::QuotaSample;
use crate::quota::{ProviderQuota, QuotaService, SamplesQuery};
use crate::remote_provision::{MAX_PEER_AUTO_RETRIES, ProvisionTracker, TunnelManager};
use crate::routes::AppState;
use crate::usage::UsageState;
use crate::usage_query::{SessionPreviewQuery, SessionQuery};

pub const TOKEN_HEADER: &str = "x-dora-session-token";
const MAX_CONCURRENT_REQUESTS: usize = 16;
const PROXY_TIMEOUT: Duration = Duration::from_secs(12);
const MAX_PROXY_BYTES: usize = 8 * 1024 * 1024;
const SUMMARY_TIMEOUT: Duration = Duration::from_secs(20);
const MAX_SUMMARY_BYTES: usize = 32 * 1024 * 1024;
const MIN_REMOTE_POLL_INTERVAL_SEC: u64 = 5;
const MAX_REMOTE_POLL_INTERVAL_SEC: u64 = 3600;

#[derive(Clone, Debug)]
struct PeerSummarySyncState {
    status: &'static str,
    synced_at: Option<String>,
    error: Option<String>,
    remote_version: Option<String>,
    health_checked: bool,
    consecutive_failures: u32,
    paused_unreachable: bool,
}

impl Default for PeerSummarySyncState {
    fn default() -> Self {
        Self {
            status: "idle",
            synced_at: None,
            error: None,
            remote_version: None,
            health_checked: false,
            consecutive_failures: 0,
            paused_unreachable: false,
        }
    }
}

impl PeerSummarySyncState {
    fn update_available(&self, local_version: &str) -> bool {
        if let Some(remote_ver) = self.remote_version.as_deref() {
            return crate::updater::is_newer_version(local_version, remote_ver);
        }
        self.status == "upgrade_required" || self.health_checked
    }
}

struct RunningNode {
    listen_addr: SocketAddr,
    cancel: CancellationToken,
    task: JoinHandle<()>,
}

impl Drop for RunningNode {
    fn drop(&mut self) {
        self.cancel.cancel();
    }
}

struct NodeRuntime {
    running: Option<RunningNode>,
    last_error: Option<String>,
}

pub(crate) struct RemoteNodeService {
    usage: UsageState,
    quota: Arc<QuotaService>,
    data_dir: PathBuf,
    shutdown: CancellationToken,
    runtime: Mutex<NodeRuntime>,
    lifecycle: tokio::sync::Mutex<()>,
    tunnels: TunnelManager,
    provision: Arc<ProvisionTracker>,
    summary_states: Mutex<BTreeMap<String, PeerSummarySyncState>>,
    summary_wake: Notify,
}

struct RemoteAppState {
    usage: UsageState,
    quota: Arc<QuotaService>,
    data_dir: PathBuf,
    token_key: hmac::Key,
    expected_tag: hmac::Tag,
    semaphore: Arc<Semaphore>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteNodeConfigPatch {
    pub enabled: Option<bool>,
    pub allow_remote_read: Option<bool>,
    pub bind_host: Option<String>,
    pub port: Option<u16>,
    pub advertise_url: Option<String>,
    pub remote_poll_interval_sec: Option<u64>,
}

fn is_loopback_http_url(target: &str) -> bool {
    let Ok(url) = reqwest::Url::parse(target) else {
        return false;
    };
    if !matches!(url.scheme(), "http" | "https") {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    if host.eq_ignore_ascii_case("localhost") {
        return true;
    }
    let bare = host
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(host);
    bare.parse::<std::net::IpAddr>()
        .is_ok_and(|ip| ip.is_loopback())
}

fn shared_peer_http_client(target: &str) -> Option<&'static reqwest::Client> {
    static LOOPBACK_CLIENT: std::sync::OnceLock<Option<reqwest::Client>> =
        std::sync::OnceLock::new();
    static DIRECT_CLIENT: std::sync::OnceLock<Option<reqwest::Client>> = std::sync::OnceLock::new();
    if is_loopback_http_url(target) {
        LOOPBACK_CLIENT
            .get_or_init(|| {
                reqwest::Client::builder()
                    .redirect(reqwest::redirect::Policy::none())
                    .no_proxy()
                    .build()
                    .ok()
            })
            .as_ref()
    } else {
        DIRECT_CLIENT
            .get_or_init(|| {
                reqwest::Client::builder()
                    .redirect(reqwest::redirect::Policy::none())
                    .build()
                    .ok()
            })
            .as_ref()
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerEntryPatch {
    pub device: String,
    pub base_url: String,
    #[serde(default)]
    pub token: Option<String>,
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub ssh_tunnel: Option<SshTunnelConfig>,
    #[serde(default)]
    pub ssh_target: Option<SshTunnelConfig>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdatePeersPayload {
    pub peers: Vec<PeerEntryPatch>,
}

impl RemoteNodeService {
    pub(crate) fn new(
        usage: UsageState,
        quota: Arc<QuotaService>,
        shutdown: CancellationToken,
    ) -> Arc<Self> {
        let data_dir = usage.snapshot().data_dir;
        let tunnels = TunnelManager::new(shutdown.clone());
        Arc::new(Self {
            usage,
            quota,
            data_dir,
            shutdown,
            runtime: Mutex::new(NodeRuntime {
                running: None,
                last_error: None,
            }),
            lifecycle: tokio::sync::Mutex::new(()),
            tunnels,
            provision: Arc::new(ProvisionTracker::new()),
            summary_states: Mutex::new(BTreeMap::new()),
            summary_wake: Notify::new(),
        })
    }

    pub(crate) fn wake_summary_sync(&self) {
        self.summary_wake.notify_one();
    }

    pub(crate) fn provision_tracker(&self) -> Arc<ProvisionTracker> {
        Arc::clone(&self.provision)
    }

    pub(crate) fn sync_tunnels(&self) {
        if self.usage.is_legacy() {
            return;
        }
        let app = AppSettings::load_from_dir(&self.data_dir).unwrap_or_default();
        self.tunnels.sync_peers(&app.sync.session_peers);
    }

    pub(crate) async fn wait_tunnel_ready(&self, device: &str, timeout: Duration) -> bool {
        self.tunnels.wait_ready(device, timeout).await
    }

    pub(crate) fn resolve_peer_base_url(&self, peer: &SessionPeerEntry) -> Option<String> {
        if !peer.enabled {
            return None;
        }
        if peer.ssh_tunnel.is_some() {
            if self.tunnels.is_paused_unreachable(&peer.device) {
                return None;
            }
            if let Some(local_url) = self.tunnels.local_url_for(&peer.device) {
                return Some(local_url);
            }
            self.sync_tunnels();
            return self.tunnels.local_url_for(&peer.device);
        }
        let trimmed = peer.base_url.trim().trim_end_matches('/');
        (!trimmed.is_empty()).then(|| trimmed.to_owned())
    }

    pub(crate) async fn probe_peer_sessions(&self, device: &str) -> Result<u64, String> {
        let app = AppSettings::load_from_dir(&self.data_dir).unwrap_or_default();
        let peer = app
            .sync
            .session_peers
            .into_iter()
            .find(|p| p.device == device.trim())
            .ok_or_else(|| "peer_not_configured".to_owned())?;
        let base = self
            .resolve_peer_base_url(&peer)
            .ok_or_else(|| "tunnel_not_ready".to_owned())?;
        let target = format!("{base}/api/remote/sessions?limit=1");
        let client =
            shared_peer_http_client(&target).ok_or_else(|| "http_client_error".to_owned())?;
        let mut headers = HeaderMap::new();
        if let Ok(val) = reqwest::header::HeaderValue::from_str(peer.token.trim()) {
            headers.insert(TOKEN_HEADER, val);
        }
        let resp = client
            .get(&target)
            .timeout(Duration::from_secs(6))
            .headers(headers)
            .send()
            .await
            .map_err(|err| {
                if err.is_timeout() {
                    "连接超时".to_owned()
                } else {
                    "无法建立 HTTP 连接".to_owned()
                }
            })?;
        if !resp.status().is_success() {
            return Err(format!("HTTP {}", resp.status().as_u16()));
        }
        let body: Value = resp.json().await.map_err(|_| "响应格式无效".to_owned())?;
        Ok(body.get("total").and_then(Value::as_u64).unwrap_or(0))
    }

    fn lock(&self) -> MutexGuard<'_, NodeRuntime> {
        self.runtime
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Start the independent remote listener ONLY if both `enabled` and `allow_remote_read` are true
    /// and a non-empty token is configured.
    pub(crate) async fn sync_with_settings(&self) -> Result<Option<SocketAddr>, String> {
        let _lifecycle = self.lifecycle.lock().await;
        self.stop_listener_unlocked().await;
        if self.usage.is_legacy() {
            return Ok(None);
        }
        let app = AppSettings::load_from_dir(&self.data_dir).unwrap_or_default();
        let cfg = app.sync.session_node;
        if !cfg.enabled || !cfg.allow_remote_read {
            self.lock().last_error = None;
            return Ok(None);
        }
        if cfg.token.trim().is_empty() {
            self.lock().last_error = Some("missing_remote_token".to_owned());
            return Err("missing_remote_token".to_owned());
        }
        let ip: IpAddr = cfg
            .bind_host
            .trim()
            .parse()
            .unwrap_or(IpAddr::V4(Ipv4Addr::LOCALHOST));
        let Ok(listener) = TcpListener::bind((ip, cfg.port)).await else {
            self.lock().last_error = Some("remote_bind_failed".to_owned());
            return Err("remote_bind_failed".to_owned());
        };
        let Ok(listen_addr) = listener.local_addr() else {
            self.lock().last_error = Some("remote_bind_failed".to_owned());
            return Err("remote_bind_failed".to_owned());
        };
        let node_cancel = self.shutdown.child_token();
        let mut ephemeral = [0_u8; 32];
        if SystemRandom::new().fill(&mut ephemeral).is_err() {
            self.lock().last_error = Some("remote_rng_failed".to_owned());
            return Err("remote_rng_failed".to_owned());
        }
        let token_key = hmac::Key::new(hmac::HMAC_SHA256, &ephemeral);
        let expected_tag = hmac::sign(&token_key, cfg.token.trim().as_bytes());
        let state = Arc::new(RemoteAppState {
            usage: self.usage.clone(),
            quota: Arc::clone(&self.quota),
            data_dir: self.data_dir.clone(),
            token_key,
            expected_tag,
            semaphore: Arc::new(Semaphore::new(MAX_CONCURRENT_REQUESTS)),
        });
        let router = remote_router(state);
        let cancel_clone = node_cancel.clone();
        let task = tokio::spawn(async move {
            let _ = axum::serve(listener, router)
                .with_graceful_shutdown(cancel_clone.cancelled_owned())
                .await;
        });
        let mut guard = self.lock();
        guard.running = Some(RunningNode {
            listen_addr,
            cancel: node_cancel,
            task,
        });
        guard.last_error = None;
        Ok(Some(listen_addr))
    }

    pub(crate) async fn stop_listener(&self) {
        let _lifecycle = self.lifecycle.lock().await;
        self.stop_listener_unlocked().await;
    }

    async fn stop_listener_unlocked(&self) {
        let prev = self.lock().running.take();
        if let Some(mut node) = prev {
            node.cancel.cancel();
            let _ = tokio::time::timeout(Duration::from_secs(3), &mut node.task).await;
        }
    }

    pub(crate) fn status_json(&self) -> Value {
        let app = AppSettings::load_from_dir(&self.data_dir).unwrap_or_default();
        let cfg = &app.sync.session_node;
        let visibility = self.usage.query().visibility_for(&app);
        let guard = self.lock();
        let listen_addr = guard.running.as_ref().map(|r| r.listen_addr.to_string());
        let local_version = env!("CARGO_PKG_VERSION");
        let summary_states = self
            .summary_states
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone();
        let wsl_distros: Vec<String> = if cfg!(target_os = "windows") {
            crate::extensions::cache::cached_wsl_distros()
                .into_iter()
                .filter(|d| d.reachable)
                .map(|d| d.name)
                .collect()
        } else {
            Vec::new()
        };
        let mut outdated_peer_count = 0_usize;
        let peers: Vec<Value> = app
            .sync
            .session_peers
            .iter()
            .map(|p| {
                let tunnel = p
                    .ssh_tunnel
                    .as_ref()
                    .map(|cfg| self.tunnels.status_for(&p.device, cfg));
                let summary_state = summary_states.get(&p.device).cloned().unwrap_or_default();
                let update_available = p.enabled && summary_state.update_available(local_version);
                if update_available {
                    outdated_peer_count += 1;
                }
                let tunnel_paused = tunnel.as_ref().is_some_and(|t| t.paused_unreachable);
                let tunnel_failures = tunnel.as_ref().map_or(0, |t| t.consecutive_failures);
                let unreachable = p.enabled && (tunnel_paused || summary_state.paused_unreachable);
                let retry_count = if p.enabled {
                    tunnel_failures.max(summary_state.consecutive_failures)
                } else {
                    0
                };
                let ssh_target = p.effective_ssh_target();
                let wsl_distro =
                    if ssh_target.is_none() && tunnel.is_none() && !wsl_distros.is_empty() {
                        detect_wsl_distro_for_peer(&p.device, &p.base_url, &wsl_distros)
                    } else {
                        None
                    };
                json!({
                    "device": p.device,
                    "baseUrl": p.base_url,
                    "enabled": p.enabled,
                    "visible": visibility.is_peer_visible(&p.device),
                    "unreachable": unreachable,
                    "retryCount": retry_count,
                    "maxRetries": MAX_PEER_AUTO_RETRIES,
                    "hasToken": !p.token.trim().is_empty(),
                    "mode": if p.ssh_tunnel.is_some() { "tunnel" } else { "direct" },
                    "tunnel": tunnel,
                    "sshTarget": ssh_target,
                    "wslUpgradeable": wsl_distro.is_some(),
                    "wslDistro": wsl_distro,
                    "remoteVersion": summary_state.remote_version,
                    "updateAvailable": update_available,
                    "summary": {
                        "status": if p.enabled { summary_state.status } else { "disabled" },
                        "syncedAt": summary_state.synced_at,
                        "error": if p.enabled { summary_state.error } else { None },
                    },
                })
            })
            .collect();
        json!({
            "running": guard.running.is_some(),
            "enabled": cfg.enabled,
            "allowRemoteRead": cfg.allow_remote_read,
            "bindHost": cfg.bind_host,
            "port": cfg.port,
            "listenAddr": listen_addr,
            "listenUrl": listen_addr.as_ref().map(|a| format!("http://{a}")),
            "advertiseUrl": cfg.advertise_url,
            "hasToken": !cfg.token.trim().is_empty(),
            "error": guard.last_error,
            "localVersion": local_version,
            "outdatedPeerCount": outdated_peer_count,
            "remotePollIntervalSec": app
                .sync
                .remote_poll_interval_sec
                .clamp(MIN_REMOTE_POLL_INTERVAL_SEC, MAX_REMOTE_POLL_INTERVAL_SEC),
            "peers": peers,
            "otherDevices": visibility.other_devices(&app),
        })
    }

    pub(crate) async fn rotate_token(&self) -> Result<String, &'static str> {
        if self.usage.is_legacy() {
            return Err("read_only");
        }
        let mut raw = [0_u8; 32];
        SystemRandom::new()
            .fill(&mut raw)
            .map_err(|_| "token_generation_failed")?;
        let token = hex::encode(raw);
        let token_copy = token.clone();
        AppSettings::update_in_dir(&self.data_dir, |app| {
            app.sync.session_node.token = token_copy;
            Ok(())
        })
        .map_err(|_| "settings_save_failed")?;
        let _ = self.sync_with_settings().await;
        Ok(token)
    }
}

pub(crate) fn detect_wsl_distro_for_peer(
    device: &str,
    base_url: &str,
    reachable_distros: &[String],
) -> Option<String> {
    if reachable_distros.is_empty() {
        return None;
    }
    let dev_lower = device.trim().to_ascii_lowercase();
    // Exact or substring match against a reachable WSL distro name
    if let Some(exact) = reachable_distros
        .iter()
        .find(|d| d.eq_ignore_ascii_case(&dev_lower) || dev_lower.contains(&d.to_ascii_lowercase()))
    {
        return Some(exact.clone());
    }
    // Loopback direct URL (WSL2 localhost forwarding) or device name containing "wsl"
    let is_loopback = reqwest::Url::parse(base_url.trim())
        .ok()
        .and_then(|u| u.host_str().map(str::to_ascii_lowercase))
        .is_some_and(|h| h == "127.0.0.1" || h == "localhost" || h == "::1");
    if is_loopback || dev_lower.contains("wsl") {
        return reachable_distros.first().cloned();
    }
    None
}

fn remote_router(state: Arc<RemoteAppState>) -> Router {
    Router::new()
        .route("/api/remote/health", get(remote_health))
        .route("/api/remote/summary", get(remote_summary))
        .route("/api/remote/sessions", get(remote_sessions))
        .route("/api/remote/sessions/preview", get(remote_session_preview))
        .route("/api/remote/extensions", get(remote_extensions))
        .route("/api/remote/quota", get(remote_quota))
        .route("/api/remote/quota/samples", get(remote_quota_samples))
        .route(
            "/api/remote/quota/config",
            get(remote_quota_config_get).post(remote_quota_config_post),
        )
        .with_state(Arc::clone(&state))
        .layer(middleware::from_fn_with_state(state, remote_auth_guard))
}

async fn remote_auth_guard(
    State(state): State<Arc<RemoteAppState>>,
    request: Request,
    next: Next,
) -> Response {
    // Strictly read-only on all routes except the explicitly whitelisted remote quota config endpoint.
    let allowed_write =
        *request.method() == Method::POST && request.uri().path() == "/api/remote/quota/config";
    if *request.method() != Method::GET && !allowed_write {
        return (
            StatusCode::METHOD_NOT_ALLOWED,
            Json(json!({ "error": "remote_read_only" })),
        )
            .into_response();
    }
    let Ok(_permit) = Arc::clone(&state.semaphore).try_acquire_owned() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({ "error": "remote_concurrency_limit" })),
        )
            .into_response();
    };
    let supplied = request
        .headers()
        .get(TOKEN_HEADER)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .unwrap_or_default();
    if supplied.is_empty()
        || hmac::verify(
            &state.token_key,
            supplied.as_bytes(),
            state.expected_tag.as_ref(),
        )
        .is_err()
    {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "invalid_remote_token" })),
        )
            .into_response();
    }
    next.run(request).await
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct RemoteQuotaConfigPatch {
    kimi_api_key: Option<String>,
    clear_kimi_api_key: Option<bool>,
    kimi_quota_account: Option<KimiQuotaAccountPatch>,
    remove_kimi_quota_account: Option<String>,
    aliyun_quota: Option<AliyunQuotaPatch>,
    clear_aliyun_quota: Option<bool>,
    codex_quota_oauth: Option<bool>,
    enable_agy_cli_quota: Option<bool>,
    hidden_quota_tools: Option<Vec<String>>,
    hidden_quota_cards: Option<Vec<String>>,
}

async fn remote_quota_config_json(state: &Arc<RemoteAppState>, app: &AppSettings) -> Value {
    let mut providers = state.quota.read_cached_providers().await;
    let mut historical = Vec::new();
    let visibility = crate::quota::QuotaVisibility::from_settings(app);
    let quota_tools = crate::quota::visibility::apply_tool_visibility(
        &mut providers,
        &mut historical,
        &visibility,
    );
    let omp_accounts = state.quota.omp_accounts();
    json!({
        "codexQuotaOauth": app.codex_quota_oauth,
        "enableAgyCliQuota": app.enable_agy_cli_quota,
        "hasKimiApiKey": !app.kimi_api_key.is_empty(),
        "kimiQuotaAccounts": app.kimi_quota_accounts.iter().map(|(key, account)| json!({
            "accountKey": key,
            "label": account.label,
            "hasApiKey": !account.api_key.is_empty(),
        })).collect::<Vec<_>>(),
        "aliyunQuota": app.aliyun_quota.redacted_json(),
        "hiddenQuotaTools": app.hidden_quota_tools,
        "hiddenQuotaCards": app.hidden_quota_cards,
        "quotaTools": quota_tools,
        "ompAccounts": omp_accounts,
    })
}

async fn remote_quota_config_get(State(state): State<Arc<RemoteAppState>>) -> Response {
    let data_dir = state.data_dir.clone();
    match tokio::task::spawn_blocking(move || AppSettings::load_from_dir(&data_dir)).await {
        Ok(Ok(app)) => Json(remote_quota_config_json(&state, &app).await).into_response(),
        _ => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "remote_quota_config_unavailable" })),
        )
            .into_response(),
    }
}

async fn remote_quota_config_post(
    State(state): State<Arc<RemoteAppState>>,
    Json(patch): Json<RemoteQuotaConfigPatch>,
) -> Response {
    let app_patch = AppSettingsPatch {
        kimi_api_key: patch.kimi_api_key,
        clear_kimi_api_key: patch.clear_kimi_api_key,
        kimi_quota_account: patch.kimi_quota_account,
        remove_kimi_quota_account: patch.remove_kimi_quota_account,
        aliyun_quota: patch.aliyun_quota,
        clear_aliyun_quota: patch.clear_aliyun_quota,
        codex_quota_oauth: patch.codex_quota_oauth,
        enable_agy_cli_quota: patch.enable_agy_cli_quota,
        hidden_quota_tools: patch.hidden_quota_tools,
        hidden_quota_cards: patch.hidden_quota_cards,
        ..AppSettingsPatch::default()
    };
    if !app_patch.has_valid_quota_account() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "invalid_quota_account" })),
        )
            .into_response();
    }
    let data_dir = state.data_dir.clone();
    let updated = tokio::task::spawn_blocking(move || {
        AppSettings::update_in_dir(&data_dir, |app| {
            app.apply_patch(app_patch);
            Ok(())
        })
    })
    .await;
    match updated {
        Ok(Ok(app)) => {
            state.quota.invalidate_cache();
            Json(remote_quota_config_json(&state, &app).await).into_response()
        }
        _ => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "remote_quota_config_save_failed" })),
        )
            .into_response(),
    }
}

async fn remote_health() -> impl IntoResponse {
    Json(json!({
        "ok": true,
        "mode": "remote-read-only",
        "version": env!("CARGO_PKG_VERSION"),
    }))
}

#[derive(Default, Deserialize)]
struct RemoteSummaryQuery {
    #[serde(default)]
    refresh: Option<String>,
}

async fn remote_summary(
    State(state): State<Arc<RemoteAppState>>,
    Query(params): Query<RemoteSummaryQuery>,
) -> Response {
    let want_refresh = params
        .refresh
        .as_deref()
        .is_some_and(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"));
    if want_refresh {
        state
            .usage
            .trigger_refresh_and_wait(Duration::from_secs(3))
            .await;
    }
    let usage = state.usage.clone();
    let data_dir = state.data_dir.clone();
    match tokio::task::spawn_blocking(move || {
        let summary = crate::sync::build_remote_summary(&usage, &data_dir)?;
        serde_json::to_vec(&summary).map_err(anyhow::Error::from)
    })
    .await
    {
        Ok(Ok(bytes)) => ([(header::CONTENT_TYPE, "application/json")], bytes).into_response(),
        _ => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "remote_summary_failed" })),
        )
            .into_response(),
    }
}

async fn remote_sessions(
    State(state): State<Arc<RemoteAppState>>,
    Query(params): Query<SessionQuery>,
) -> Response {
    let query = state.usage.query().clone();
    match tokio::task::spawn_blocking(move || query.sessions(&params)).await {
        Ok(Ok(body)) => Json(body).into_response(),
        _ => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "remote_sessions_failed" })),
        )
            .into_response(),
    }
}

async fn remote_session_preview(
    State(state): State<Arc<RemoteAppState>>,
    Query(params): Query<SessionPreviewQuery>,
) -> Response {
    let query = state.usage.query().clone();
    match tokio::task::spawn_blocking(move || query.session_preview(&params)).await {
        Ok(Ok(mut body)) => {
            if let Some(obj) = body.as_object_mut() {
                obj.insert("sourcePath".to_owned(), Value::Null);
            }
            Json(body).into_response()
        }
        _ => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "remote_preview_failed" })),
        )
            .into_response(),
    }
}

fn scan_remote_extensions_value(
    data_dir: &std::path::Path,
    usage: &UsageState,
    force: bool,
) -> Option<Arc<Value>> {
    let home = dirs::home_dir()?;
    let authorized_projects = crate::extensions::collect_authorized_projects(usage, &home);
    let roots = ExtensionRoots {
        home: home.clone(),
        data_dir: data_dir.to_path_buf(),
        authorized_projects,
    };
    crate::extensions::cache::refresh_local_incremental(data_dir, &roots, true, force, |r| {
        let mut inv = scan_with_roots(r);
        // Keep both global and project-level configs for read-only remote visibility,
        // normalizing `$HOME` prefixes to `~/` and stripping Windows verbatim prefixes.
        for srv in &mut inv.mcp_servers {
            srv.source_file =
                crate::extensions::sanitize_remote_display_path(&home, &srv.source_file);
            if let Some(proj) = srv.project_path.as_deref() {
                srv.project_path =
                    Some(crate::extensions::sanitize_remote_display_path(&home, proj));
            }
            srv.writable = false;
        }
        for sk in &mut inv.skills {
            sk.path = crate::extensions::sanitize_remote_display_path(&home, &sk.path);
            if let Some(proj) = sk.project_path.as_deref() {
                sk.project_path =
                    Some(crate::extensions::sanitize_remote_display_path(&home, proj));
            }
            sk.read_only = true;
        }
        inv.authorized_projects = inv
            .authorized_projects
            .into_iter()
            .map(|p| crate::extensions::sanitize_remote_display_path(&home, &p))
            .collect();
        inv
    })
}

async fn remote_extensions(
    State(state): State<Arc<RemoteAppState>>,
    Query(params): Query<RemoteQuotaQuery>,
) -> Response {
    let refresh = matches!(
        params.refresh.as_deref(),
        Some("1" | "true" | "TRUE" | "yes")
    );
    let data_dir = state.data_dir.clone();
    let usage = state.usage.clone();
    if !refresh
        && let Some((cached, stale)) = crate::extensions::cache::read_local_cached(&data_dir, true)
    {
        if stale {
            let bg_dir = data_dir.clone();
            let bg_usage = usage.clone();
            let key = format!("remote-ext:{}", bg_dir.display());
            if let Some(guard) = crate::extensions::cache::try_begin_refresh(key) {
                tokio::task::spawn_blocking(move || {
                    let _guard = guard;
                    let _ = scan_remote_extensions_value(&bg_dir, &bg_usage, false);
                });
            }
        }
        return Json(cached).into_response();
    }
    match tokio::task::spawn_blocking(move || {
        scan_remote_extensions_value(&data_dir, &usage, refresh)
    })
    .await
    {
        Ok(Some(payload)) => Json(payload).into_response(),
        _ => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "remote_extensions_failed" })),
        )
            .into_response(),
    }
}

#[derive(Default, Deserialize)]
struct RemoteQuotaQuery {
    refresh: Option<String>,
}

async fn remote_quota(
    State(state): State<Arc<RemoteAppState>>,
    Query(params): Query<RemoteQuotaQuery>,
) -> Response {
    let refresh = matches!(
        params.refresh.as_deref(),
        Some("1" | "true" | "TRUE" | "yes")
    );
    let mut providers = if refresh {
        state.quota.current_providers(true).await
    } else {
        state.quota.read_cached_providers().await
    };
    let now_ms = chrono::Utc::now().timestamp_millis();
    for p in &mut providers {
        crate::quota::projector::annotate_card(p, now_ms);
    }
    let observed_at = providers
        .iter()
        .filter_map(|p| p.fetched_at.as_deref())
        .max()
        .map_or_else(|| chrono::Utc::now().to_rfc3339(), str::to_owned);
    Json(json!({
        "fetchedAt": observed_at,
        "providers": providers,
    }))
    .into_response()
}

async fn remote_quota_samples(
    State(state): State<Arc<RemoteAppState>>,
    Query(params): Query<SamplesQuery>,
) -> Response {
    let data_dir = state.data_dir.clone();
    match tokio::task::spawn_blocking(move || crate::quota::query_local_samples(&data_dir, &params))
        .await
    {
        Ok((samples, total)) => Json(json!({ "samples": samples, "total": total })).into_response(),
        Err(_) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "remote_quota_samples_failed" })),
        )
            .into_response(),
    }
}

// --- Local loopback management & authenticated peer proxy handlers ---

pub async fn status_get(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    Json(state.remote_node.status_json())
}

pub async fn config_post(
    State(state): State<Arc<AppState>>,
    Json(patch): Json<RemoteNodeConfigPatch>,
) -> Response {
    if state.usage.is_legacy() {
        return (StatusCode::FORBIDDEN, Json(json!({ "error": "read_only" }))).into_response();
    }
    let data_dir = state.usage.snapshot().data_dir;
    if let Some(host) = patch.bind_host.as_deref() {
        if host.trim().parse::<IpAddr>().is_err() {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "invalid_bind_host" })),
            )
                .into_response();
        }
    }
    let updated = AppSettings::update_in_dir(&data_dir, |app| {
        if let Some(enabled) = patch.enabled {
            app.sync.session_node.enabled = enabled;
        }
        if let Some(allow) = patch.allow_remote_read {
            app.sync.session_node.allow_remote_read = allow;
        }
        if let Some(host) = patch.bind_host {
            host.trim().clone_into(&mut app.sync.session_node.bind_host);
        }
        if let Some(port) = patch.port {
            app.sync.session_node.port = port;
        }
        if let Some(url) = patch.advertise_url {
            url.trim()
                .clone_into(&mut app.sync.session_node.advertise_url);
        }
        if let Some(sec) = patch.remote_poll_interval_sec {
            app.sync.remote_poll_interval_sec =
                sec.clamp(MIN_REMOTE_POLL_INTERVAL_SEC, MAX_REMOTE_POLL_INTERVAL_SEC);
        }
        if app.sync.session_node.enabled
            && app.sync.session_node.allow_remote_read
            && app.sync.session_node.token.trim().is_empty()
        {
            let mut raw = [0_u8; 32];
            if SystemRandom::new().fill(&mut raw).is_ok() {
                app.sync.session_node.token = hex::encode(raw);
            }
        }
        Ok(())
    });
    if updated.is_err() {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "settings_save_failed" })),
        )
            .into_response();
    }
    let _ = state.remote_node.sync_with_settings().await;
    Json(state.remote_node.status_json()).into_response()
}

pub async fn rotate_token_post(State(state): State<Arc<AppState>>) -> Response {
    match state.remote_node.rotate_token().await {
        Ok(token) => Json(json!({
            "ok": true,
            "token": token,
            "status": state.remote_node.status_json(),
        }))
        .into_response(),
        Err(code) => {
            let status = if code == "read_only" {
                StatusCode::FORBIDDEN
            } else {
                StatusCode::INTERNAL_SERVER_ERROR
            };
            (status, Json(json!({ "error": code }))).into_response()
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PeerStatePatch {
    device: String,
    enabled: Option<bool>,
    visible: Option<bool>,
}

pub async fn peer_state_patch(
    State(state): State<Arc<AppState>>,
    Json(patch): Json<PeerStatePatch>,
) -> Response {
    if state.usage.is_legacy() {
        return (StatusCode::FORBIDDEN, Json(json!({ "error": "read_only" }))).into_response();
    }
    let device = patch.device.trim().to_owned();
    if device.is_empty() || (patch.enabled.is_none() && patch.visible.is_none()) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "invalid_peer_state" })),
        )
            .into_response();
    }
    tokio::task::spawn_blocking(move || {
        let data_dir = state.usage.snapshot().data_dir;
        let mut previous = Vec::new();
        let mut unknown = false;
        let result = AppSettings::update_in_dir(&data_dir, |app| {
            let index = app
                .sync
                .session_peers
                .iter()
                .position(|p| p.device == device);
            if let Some(enabled) = patch.enabled {
                let Some(i) = index else {
                    unknown = true;
                    anyhow::bail!("peer_not_configured");
                };
                previous.clone_from(&app.sync.session_peers);
                app.sync.session_peers[i].enabled = enabled;
            }
            if let Some(visible) = patch.visible {
                let alias = if index.is_some() {
                    format!("peer:{device}")
                } else {
                    device.clone()
                };
                if !state
                    .usage
                    .query()
                    .visibility_for(app)
                    .set_visible(app, &alias, visible)
                {
                    unknown = true;
                    anyhow::bail!("unknown_device");
                }
            }
            Ok(())
        });
        if unknown {
            return (
                StatusCode::NOT_FOUND,
                Json(json!({ "error": "unknown_device" })),
            )
                .into_response();
        }
        if result.is_err() {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "error": "settings_save_failed" })),
            )
                .into_response();
        }
        if patch.enabled.is_some() {
            state.remote_node.reset_reenabled_peers(&previous);
            state.remote_node.sync_tunnels();
            state.remote_node.wake_summary_sync();
        }
        state.quota.invalidate_device_cache();
        state.usage.notify_sync_updated(true);
        Json(state.remote_node.status_json()).into_response()
    })
    .await
    .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

pub async fn peers_put(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<UpdatePeersPayload>,
) -> Response {
    if state.usage.is_legacy() {
        return (StatusCode::FORBIDDEN, Json(json!({ "error": "read_only" }))).into_response();
    }
    let data_dir = state.usage.snapshot().data_dir;
    let existing_peers = AppSettings::load_from_dir(&data_dir)
        .map(|a| a.sync.session_peers)
        .unwrap_or_default();
    for item in &payload.peers {
        if let Err(code) = validate_peer_item(item, &existing_peers) {
            return (StatusCode::BAD_REQUEST, Json(json!({ "error": code }))).into_response();
        }
    }
    let updated = AppSettings::update_in_dir(&data_dir, |app| {
        let mut next_peers = Vec::new();
        for item in payload.peers {
            let device = item.device.trim();
            let base_url = item.base_url.trim().trim_end_matches('/');
            if device.is_empty() || base_url.is_empty() {
                continue;
            }
            let existing = app.sync.session_peers.iter().find(|p| p.device == device);
            let existing_token = existing.map(|p| p.token.clone()).unwrap_or_default();
            let ssh_tunnel = if item.ssh_tunnel.is_some() {
                item.ssh_tunnel
            } else if base_url.starts_with("ssh-tunnel://") {
                existing.and_then(|p| p.ssh_tunnel.clone())
            } else {
                None
            };
            let ssh_target = item
                .ssh_target
                .or_else(|| existing.and_then(|p| p.ssh_target.clone()))
                .or_else(|| ssh_tunnel.clone());
            let token = item
                .token
                .as_deref()
                .map(str::trim)
                .filter(|t| !t.is_empty())
                .map_or(existing_token, ToOwned::to_owned);
            let enabled = item
                .enabled
                .unwrap_or_else(|| existing.is_none_or(|p| p.enabled));
            next_peers.push(SessionPeerEntry {
                device: device.to_owned(),
                base_url: base_url.to_owned(),
                token,
                enabled,
                ssh_tunnel,
                ssh_target,
            });
        }
        app.sync.session_peers = next_peers;
        Ok(())
    });
    if updated.is_err() {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "settings_save_failed" })),
        )
            .into_response();
    }
    state.remote_node.reset_reenabled_peers(&existing_peers);
    state.remote_node.sync_tunnels();
    state.remote_node.prune_removed_remote_summaries();
    state.remote_node.wake_summary_sync();
    state.quota.invalidate_device_cache();
    state.usage.notify_sync_updated(true);
    Json(state.remote_node.status_json()).into_response()
}

fn validate_peer_item(
    item: &PeerEntryPatch,
    existing_peers: &[SessionPeerEntry],
) -> Result<(), &'static str> {
    let base_url = item.base_url.trim().trim_end_matches('/');
    if item.device.trim().is_empty() || base_url.is_empty() {
        return Ok(());
    }
    if item
        .ssh_tunnel
        .as_ref()
        .is_some_and(|cfg| !is_valid_ssh_cfg(cfg))
        || item
            .ssh_target
            .as_ref()
            .is_some_and(|cfg| !is_valid_ssh_cfg(cfg))
    {
        return Err("invalid_ssh_target");
    }
    let existing_has_tunnel = existing_peers
        .iter()
        .find(|p| p.device == item.device.trim())
        .is_some_and(|p| p.ssh_tunnel.is_some());
    if (item.ssh_tunnel.is_some() || existing_has_tunnel) && base_url.starts_with("ssh-tunnel://") {
        return Ok(());
    }
    let parsed = reqwest::Url::parse(base_url).map_err(|_| "invalid_peer_url")?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("invalid_peer_url");
    }
    Ok(())
}

fn is_valid_ssh_cfg(cfg: &crate::app_settings::SshTunnelConfig) -> bool {
    cfg.port != 0
        && cfg.remote_port != 0
        && crate::remote_provision::validate_ssh_target(&cfg.host, &cfg.user, &cfg.identity_file)
            .is_ok()
}

pub async fn peer_retry_post(
    State(state): State<Arc<AppState>>,
    Path(device): Path<String>,
) -> Response {
    if state.usage.is_legacy() {
        return (StatusCode::FORBIDDEN, Json(json!({ "error": "read_only" }))).into_response();
    }
    let dev = device.trim();
    match state.remote_node.retry_peer_connection(dev).await {
        Ok(status) => Json(status).into_response(),
        Err("peer_not_configured") => (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "peer_not_configured" })),
        )
            .into_response(),
        Err(code) => (StatusCode::BAD_REQUEST, Json(json!({ "error": code }))).into_response(),
    }
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncSummariesRequest {
    #[serde(default)]
    pub device: Option<String>,
}

pub async fn sync_summaries_post(
    State(state): State<Arc<AppState>>,
    body: Option<Json<SyncSummariesRequest>>,
) -> Response {
    if state.usage.is_legacy() {
        return (StatusCode::FORBIDDEN, Json(json!({ "error": "read_only" }))).into_response();
    }
    let device = body
        .and_then(|Json(req)| req.device)
        .map(|d| d.trim().to_owned())
        .filter(|d| !d.is_empty());
    if let Some(device) = device {
        let _ = state.remote_node.sync_peer_summary_by_name(&device).await;
    } else {
        let ((), _) = tokio::join!(
            state.usage.trigger_refresh_and_wait(Duration::from_secs(2)),
            state.remote_node.sync_all_peer_summaries_with_refresh(true),
        );
    }
    Json(state.remote_node.status_json()).into_response()
}

#[expect(
    clippy::too_many_lines,
    reason = "Handles peer lookup, HTTP forwarding, size limits, and chunk error mapping cleanly in one handler."
)]
async fn proxy_peer_request(
    state: &AppState,
    device: &str,
    path_and_query: &str,
    post_body: Option<Value>,
) -> Response {
    let data_dir = state.usage.snapshot().data_dir;
    let app = AppSettings::load_from_dir(&data_dir).unwrap_or_default();
    let Some(peer) = app
        .sync
        .session_peers
        .iter()
        .find(|p| p.device == device.trim())
    else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "peer_not_configured" })),
        )
            .into_response();
    };
    if path_and_query != "/api/remote/quota/config"
        && !state
            .usage
            .query()
            .visibility_for(&app)
            .is_peer_visible(&peer.device)
    {
        return (StatusCode::NOT_FOUND, Json(json!({"error":"peer_hidden"}))).into_response();
    }
    if !peer.enabled {
        return (
            StatusCode::BAD_GATEWAY,
            Json(json!({ "error": "peer_disabled" })),
        )
            .into_response();
    }
    let Some(base) = state.remote_node.resolve_peer_base_url(peer) else {
        return (
            StatusCode::BAD_GATEWAY,
            Json(json!({ "error": "peer_tunnel_unavailable" })),
        )
            .into_response();
    };
    let target = format!("{base}{path_and_query}");
    let Some(client) = shared_peer_http_client(&target) else {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "http_client_error" })),
        )
            .into_response();
    };
    let mut headers = HeaderMap::new();
    if let Ok(val) = reqwest::header::HeaderValue::from_str(peer.token.trim()) {
        headers.insert(TOKEN_HEADER, val);
    }
    let req = if let Some(body) = post_body {
        client
            .post(&target)
            .timeout(PROXY_TIMEOUT)
            .headers(headers)
            .json(&body)
    } else {
        client.get(&target).timeout(PROXY_TIMEOUT).headers(headers)
    };
    let resp = match req.send().await {
        Ok(r) => r,
        Err(err) => {
            let code = if err.is_timeout() {
                "peer_timeout"
            } else {
                "peer_unreachable"
            };
            return (StatusCode::BAD_GATEWAY, Json(json!({ "error": code }))).into_response();
        }
    };
    let status = StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    if resp
        .content_length()
        .is_some_and(|len| len > MAX_PROXY_BYTES as u64)
    {
        return (
            StatusCode::BAD_GATEWAY,
            Json(json!({ "error": "peer_response_too_large" })),
        )
            .into_response();
    }
    let mut bytes = Vec::new();
    let mut resp = resp;
    loop {
        match resp.chunk().await {
            Ok(Some(chunk)) => {
                if bytes.len().saturating_add(chunk.len()) > MAX_PROXY_BYTES {
                    return (
                        StatusCode::BAD_GATEWAY,
                        Json(json!({ "error": "peer_response_too_large" })),
                    )
                        .into_response();
                }
                bytes.extend_from_slice(&chunk);
            }
            Ok(None) => break,
            Err(_) => {
                return (
                    StatusCode::BAD_GATEWAY,
                    Json(json!({ "error": "peer_read_failed" })),
                )
                    .into_response();
            }
        }
    }
    match serde_json::from_slice::<Value>(&bytes) {
        Ok(val) => (status, Json(val)).into_response(),
        Err(_) => (
            StatusCode::BAD_GATEWAY,
            Json(json!({ "error": "peer_invalid_json" })),
        )
            .into_response(),
    }
}

async fn proxy_peer_get(state: &AppState, device: &str, path_and_query: &str) -> Response {
    proxy_peer_request(state, device, path_and_query, None).await
}

pub async fn peer_quota_config_get(
    State(state): State<Arc<AppState>>,
    Path(device): Path<String>,
) -> Response {
    proxy_peer_get(&state, &device, "/api/remote/quota/config").await
}

pub async fn peer_quota_config_post(
    State(state): State<Arc<AppState>>,
    Path(device): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    if state.usage.is_legacy() {
        return (StatusCode::FORBIDDEN, Json(json!({ "error": "read_only" }))).into_response();
    }
    proxy_peer_request(&state, &device, "/api/remote/quota/config", Some(body)).await
}

fn rebuild_encoded_query(raw_query: Option<&str>, strip_refresh: bool) -> (bool, String) {
    let Some(raw) = raw_query.filter(|q| !q.is_empty()) else {
        return (false, String::new());
    };
    let Ok(mut url) = reqwest::Url::parse(&format!("http://localhost/?{raw}")) else {
        return (false, String::new());
    };
    let mut refresh = false;
    let pairs: Vec<(String, String)> = url
        .query_pairs()
        .filter_map(|(k, v)| {
            if strip_refresh && k == "refresh" {
                if v.is_empty() || matches!(v.as_ref(), "1" | "true" | "TRUE" | "yes") {
                    refresh = true;
                }
                return None;
            }
            Some((k.into_owned(), v.into_owned()))
        })
        .collect();
    if pairs.is_empty() {
        return (refresh, String::new());
    }
    url.set_query(None);
    {
        let mut qp = url.query_pairs_mut();
        for (k, v) in pairs {
            qp.append_pair(&k, &v);
        }
    }
    let encoded = url.query().map_or_else(String::new, |q| format!("?{q}"));
    (refresh, encoded)
}

fn parse_refresh_and_strip_query(raw_query: Option<&str>) -> (bool, String) {
    rebuild_encoded_query(raw_query, true)
}

fn resolve_enabled_peer(
    state: &AppState,
    device: &str,
) -> Result<(std::path::PathBuf, Option<String>, String), Response> {
    let data_dir = state.usage.snapshot().data_dir;
    let app = AppSettings::load_from_dir(&data_dir).unwrap_or_default();
    let Some(peer) = app
        .sync
        .session_peers
        .iter()
        .find(|p| p.device == device.trim())
    else {
        return Err((
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "peer_not_configured" })),
        )
            .into_response());
    };
    if !state
        .usage
        .query()
        .visibility_for(&app)
        .is_peer_visible(&peer.device)
    {
        return Err((StatusCode::NOT_FOUND, Json(json!({"error":"peer_hidden"}))).into_response());
    }
    if !peer.enabled {
        return Err((
            StatusCode::BAD_GATEWAY,
            Json(json!({ "error": "peer_disabled" })),
        )
            .into_response());
    }
    let base = state.remote_node.resolve_peer_base_url(peer);
    Ok((data_dir, base, peer.token.clone()))
}

pub async fn peer_sessions_get(
    State(state): State<Arc<AppState>>,
    Path(device): Path<String>,
    request: Request,
) -> Response {
    let (refresh, clean_qs) = parse_refresh_and_strip_query(request.uri().query());
    let (data_dir, base, token) = match resolve_enabled_peer(&state, &device) {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let remote_path = format!("/api/remote/sessions{clean_qs}");
    let cache_key = format!("{}|{clean_qs}", device.trim());
    if !refresh
        && let Some((cached, stale)) =
            crate::extensions::cache::read_peer_sessions(&data_dir, &cache_key)
    {
        if stale && let Some(base_url) = base {
            let bg_key = format!("peer-sess:{}:{}", data_dir.display(), cache_key);
            if let Some(guard) = crate::extensions::cache::try_begin_refresh(bg_key) {
                let bg_dir = data_dir.clone();
                let bg_cache_key = cache_key.clone();
                tokio::spawn(async move {
                    let _guard = guard;
                    if let Some(val) =
                        fetch_peer_json_raw(&base_url, &token, &remote_path, PROXY_TIMEOUT).await
                    {
                        crate::extensions::cache::write_peer_sessions(
                            &bg_dir,
                            &bg_cache_key,
                            Arc::new(val),
                        );
                    }
                });
            }
        }
        return Json(cached).into_response();
    }
    let peer_error = if let Some(base_url) = base {
        match fetch_peer_json_result(&base_url, &token, &remote_path, PROXY_TIMEOUT).await {
            Ok(val) => {
                let shared = Arc::new(val);
                crate::extensions::cache::write_peer_sessions(
                    &data_dir,
                    &cache_key,
                    Arc::clone(&shared),
                );
                return Json(shared).into_response();
            }
            Err(err) => err,
        }
    } else {
        (
            StatusCode::BAD_GATEWAY,
            json!({ "error": "peer_tunnel_unavailable" }),
        )
    };
    if let Some((cached, _)) = crate::extensions::cache::read_peer_sessions(&data_dir, &cache_key) {
        return Json(cached).into_response();
    }
    (peer_error.0, Json(peer_error.1)).into_response()
}

pub async fn peer_session_preview_get(
    State(state): State<Arc<AppState>>,
    Path(device): Path<String>,
    request: Request,
) -> Response {
    let (_, qs) = rebuild_encoded_query(request.uri().query(), false);
    proxy_peer_get(
        &state,
        &device,
        &format!("/api/remote/sessions/preview{qs}"),
    )
    .await
}

pub async fn peer_extensions_get(
    State(state): State<Arc<AppState>>,
    Path(device): Path<String>,
    request: Request,
) -> Response {
    let (refresh, _) = parse_refresh_and_strip_query(request.uri().query());
    let (data_dir, base, token) = match resolve_enabled_peer(&state, &device) {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let dev_key = device.trim().to_owned();
    let remote_path = if refresh {
        "/api/remote/extensions?refresh=1"
    } else {
        "/api/remote/extensions"
    };
    if !refresh
        && let Some((cached, stale)) =
            crate::extensions::cache::read_peer_extensions(&data_dir, &dev_key)
    {
        if stale && let Some(base_url) = base {
            let bg_key = format!("peer-ext:{}:{}", data_dir.display(), dev_key);
            if let Some(guard) = crate::extensions::cache::try_begin_refresh(bg_key) {
                let bg_dir = data_dir.clone();
                let bg_dev = dev_key.clone();
                tokio::spawn(async move {
                    let _guard = guard;
                    if let Some(val) = fetch_peer_json_raw(
                        &base_url,
                        &token,
                        "/api/remote/extensions",
                        PROXY_TIMEOUT,
                    )
                    .await
                    {
                        crate::extensions::cache::write_peer_extensions(
                            &bg_dir,
                            &bg_dev,
                            Arc::new(val),
                        );
                    }
                });
            }
        }
        return Json(cached).into_response();
    }
    let peer_error = if let Some(base_url) = base {
        match fetch_peer_json_result(&base_url, &token, remote_path, PROXY_TIMEOUT).await {
            Ok(val) => {
                let shared = Arc::new(val);
                crate::extensions::cache::write_peer_extensions(
                    &data_dir,
                    &dev_key,
                    Arc::clone(&shared),
                );
                return Json(shared).into_response();
            }
            Err(err) => err,
        }
    } else {
        (
            StatusCode::BAD_GATEWAY,
            json!({ "error": "peer_tunnel_unavailable" }),
        )
    };
    if let Some((cached, _)) = crate::extensions::cache::read_peer_extensions(&data_dir, &dev_key) {
        return Json(cached).into_response();
    }
    (peer_error.0, Json(peer_error.1)).into_response()
}

pub async fn peer_quota_get(
    State(state): State<Arc<AppState>>,
    Path(device): Path<String>,
    request: Request,
) -> Response {
    let (_, qs) = rebuild_encoded_query(request.uri().query(), false);
    proxy_peer_get(&state, &device, &format!("/api/remote/quota{qs}")).await
}

pub async fn peer_quota_samples_get(
    State(state): State<Arc<AppState>>,
    Path(device): Path<String>,
    request: Request,
) -> Response {
    let (_, qs) = rebuild_encoded_query(request.uri().query(), false);
    proxy_peer_get(&state, &device, &format!("/api/remote/quota/samples{qs}")).await
}

async fn fetch_peer_json_result(
    base_url: &str,
    token: &str,
    path_and_query: &str,
    timeout: Duration,
) -> Result<Value, (StatusCode, Value)> {
    let target = format!("{}{}", base_url.trim_end_matches('/'), path_and_query);
    let Some(client) = shared_peer_http_client(&target) else {
        return Err((
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({ "error": "http_client_error" }),
        ));
    };
    let mut headers = HeaderMap::new();
    if let Ok(val) = reqwest::header::HeaderValue::from_str(token.trim()) {
        headers.insert(TOKEN_HEADER, val);
    }
    let mut resp = client
        .get(&target)
        .timeout(timeout)
        .headers(headers)
        .send()
        .await
        .map_err(|err| {
            let code = if err.is_timeout() {
                "peer_timeout"
            } else {
                "peer_unreachable"
            };
            (StatusCode::BAD_GATEWAY, json!({ "error": code }))
        })?;
    let status = StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    if resp
        .content_length()
        .is_some_and(|len| len > MAX_PROXY_BYTES as u64)
    {
        return Err((
            StatusCode::BAD_GATEWAY,
            json!({ "error": "peer_response_too_large" }),
        ));
    }
    let mut bytes = Vec::new();
    loop {
        match resp.chunk().await {
            Ok(Some(chunk)) => {
                if bytes.len().saturating_add(chunk.len()) > MAX_PROXY_BYTES {
                    return Err((
                        StatusCode::BAD_GATEWAY,
                        json!({ "error": "peer_response_too_large" }),
                    ));
                }
                bytes.extend_from_slice(&chunk);
            }
            Ok(None) => break,
            Err(_) => {
                return Err((
                    StatusCode::BAD_GATEWAY,
                    json!({ "error": "peer_read_failed" }),
                ));
            }
        }
    }
    let val = serde_json::from_slice::<Value>(&bytes).map_err(|_| {
        (
            StatusCode::BAD_GATEWAY,
            json!({ "error": "peer_invalid_json" }),
        )
    })?;
    if status.is_success() {
        Ok(val)
    } else {
        Err((status, val))
    }
}

async fn fetch_peer_json_raw(
    base_url: &str,
    token: &str,
    path_and_query: &str,
    timeout: Duration,
) -> Option<Value> {
    fetch_peer_json_result(base_url, token, path_and_query, timeout)
        .await
        .ok()
}

fn retain_missing_peer_quotas(
    fetched: &mut Vec<(String, Vec<ProviderQuota>)>,
    missing: &BTreeSet<String>,
    cached: Vec<(String, Vec<ProviderQuota>)>,
) {
    for (device, mut providers) in cached {
        if missing.contains(&device) {
            for provider in &mut providers {
                if provider.available {
                    provider.reason = Some("stale".into());
                }
            }
            fetched.push((device, providers));
        }
    }
}

impl RemoteNodeService {
    /// Fetch live quota snapshots from all configured `RemoteNode` peers in parallel (best-effort).
    pub(crate) async fn fetch_peer_quotas(
        &self,
        refresh: bool,
    ) -> Vec<(String, Vec<ProviderQuota>)> {
        let app = AppSettings::load_from_dir(&self.data_dir).unwrap_or_default();
        let peers = app.sync.session_peers;
        if peers.is_empty() {
            return Vec::new();
        }
        let path = if refresh {
            "/api/remote/quota?refresh=1"
        } else {
            "/api/remote/quota"
        };
        let timeout = if refresh {
            Duration::from_secs(10)
        } else {
            Duration::from_millis(3500)
        };
        let mut missing: BTreeSet<_> = peers
            .iter()
            .filter(|p| p.enabled)
            .map(|p| p.device.clone())
            .collect();
        let resolved: Vec<(String, String, String)> = peers
            .into_iter()
            .filter(|peer| peer.enabled && !self.is_peer_paused_unreachable(&peer.device))
            .filter_map(|peer| {
                let base = self.resolve_peer_base_url(&peer)?;
                Some((peer.device, base, peer.token))
            })
            .collect();
        let tasks = resolved
            .into_iter()
            .map(|(device, base, token)| async move {
                let val = fetch_peer_json_raw(&base, &token, path, timeout).await?;
                let mut providers: Vec<ProviderQuota> =
                    serde_json::from_value(val.get("providers")?.clone()).ok()?;
                for p in &mut providers {
                    p.device.clone_from(&device);
                    p.device_label.clone_from(&device);
                    p.transport_source = Some("remote-node".to_owned());
                    if p.source.as_deref().is_none_or(|s| s.trim().is_empty()) {
                        p.source = Some("remote-node".to_owned());
                    }
                    p.reset_credits = p
                        .reset_credits
                        .take()
                        .filter(crate::quota::ResetCredits::valid_for_sync);
                }
                Some((device, providers))
            });
        let mut fetched: Vec<_> = futures_util::future::join_all(tasks)
            .await
            .into_iter()
            .flatten()
            .collect();
        for (device, _) in &fetched {
            missing.remove(device);
        }
        // Retain cached cards for any peer that failed, including when every peer failed.
        if !missing.is_empty() {
            retain_missing_peer_quotas(
                &mut fetched,
                &missing,
                self.quota.read_cached_remote_peers().0,
            );
        }
        fetched
    }

    /// Fetch live quota samples from a specific paired `RemoteNode` peer (best-effort).
    pub(crate) async fn fetch_peer_quota_samples(
        &self,
        device: &str,
        qs: &str,
    ) -> Option<Vec<QuotaSample>> {
        let app = AppSettings::load_from_dir(&self.data_dir).unwrap_or_default();
        let peer = app
            .sync
            .session_peers
            .into_iter()
            .find(|p| p.device == device.trim())?;
        let base = self.resolve_peer_base_url(&peer)?;
        let path = format!("/api/remote/quota/samples{qs}");
        let val = fetch_peer_json_raw(&base, &peer.token, &path, Duration::from_secs(3)).await?;
        let mut samples: Vec<QuotaSample> =
            serde_json::from_value(val.get("samples")?.clone()).ok()?;
        for s in &mut samples {
            s.device = Some(peer.device.clone());
        }
        Some(samples)
    }

    pub(crate) fn configured_peer_names(&self) -> Vec<String> {
        let app = AppSettings::load_from_dir(&self.data_dir).unwrap_or_default();
        app.sync
            .session_peers
            .into_iter()
            .filter(|p| p.enabled)
            .map(|p| p.device)
            .collect()
    }

    pub(crate) fn is_peer_paused_unreachable(&self, device: &str) -> bool {
        if self.tunnels.is_paused_unreachable(device) {
            return true;
        }
        self.summary_states
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(device)
            .is_some_and(|s| s.paused_unreachable)
    }

    pub(crate) fn reset_reenabled_peers(&self, prev_peers: &[SessionPeerEntry]) {
        let app = AppSettings::load_from_dir(&self.data_dir).unwrap_or_default();
        let mut states = self
            .summary_states
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        for peer in &app.sync.session_peers {
            let was_disabled = prev_peers
                .iter()
                .find(|p| p.device == peer.device)
                .is_some_and(|p| !p.enabled);
            let prev_state = states.get(&peer.device).cloned().unwrap_or_default();
            if !peer.enabled {
                states.insert(
                    peer.device.clone(),
                    PeerSummarySyncState {
                        status: "disabled",
                        error: None,
                        consecutive_failures: 0,
                        paused_unreachable: false,
                        ..prev_state
                    },
                );
            } else if was_disabled {
                states.insert(
                    peer.device.clone(),
                    PeerSummarySyncState {
                        status: "idle",
                        error: None,
                        consecutive_failures: 0,
                        paused_unreachable: false,
                        ..prev_state
                    },
                );
            }
        }
    }

    pub(crate) async fn retry_peer_connection(&self, device: &str) -> Result<Value, &'static str> {
        let app = AppSettings::load_from_dir(&self.data_dir).unwrap_or_default();
        let peer = app
            .sync
            .session_peers
            .iter()
            .find(|p| p.device == device)
            .cloned()
            .ok_or("peer_not_configured")?;
        if !peer.enabled {
            return Err("peer_disabled");
        }
        {
            let mut states = self
                .summary_states
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let prev = states.get(device).cloned().unwrap_or_default();
            states.insert(
                device.to_owned(),
                PeerSummarySyncState {
                    status: "idle",
                    error: None,
                    consecutive_failures: 0,
                    paused_unreachable: false,
                    ..prev
                },
            );
        }
        if peer.ssh_tunnel.is_some() {
            self.tunnels.retry_peer(device, &app.sync.session_peers);
            let _ = self.wait_tunnel_ready(device, Duration::from_secs(6)).await;
        }
        let changed = self.pull_peer_summary(&peer, true).await;
        if changed {
            self.usage.sync_updated();
        }
        Ok(self.status_json())
    }

    fn set_summary_state(&self, device: &str, state: PeerSummarySyncState) {
        self.summary_states
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(device.to_owned(), state);
    }

    pub(crate) fn prune_removed_remote_summaries(&self) -> bool {
        if self.usage.is_legacy() {
            return false;
        }
        let Ok(app) = AppSettings::load_from_dir(&self.data_dir) else {
            return false;
        };
        self.retain_peer_summaries(&app.sync.session_peers)
    }

    fn retain_peer_summaries(&self, peers: &[SessionPeerEntry]) -> bool {
        let active: BTreeSet<String> = peers
            .iter()
            .map(|p| p.device.trim().to_owned())
            .filter(|d| !d.is_empty())
            .collect();
        self.summary_states
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .retain(|name, _| active.contains(name));
        let changed = self
            .usage
            .query()
            .peer_cache()
            .and_then(|cache| cache.retain_remote_peers(&self.data_dir, &active).ok())
            .unwrap_or(false);
        if changed {
            self.usage.sync_updated();
        }
        changed
    }

    async fn fetch_peer_summary_bytes(
        base: &str,
        token: &str,
        force_refresh: bool,
    ) -> Result<Vec<u8>, (&'static str, String)> {
        let target = if force_refresh {
            format!("{base}/api/remote/summary?refresh=1")
        } else {
            format!("{base}/api/remote/summary")
        };
        let client = shared_peer_http_client(&target)
            .ok_or_else(|| ("error", "http_client_error".to_owned()))?;
        let mut headers = HeaderMap::new();
        if let Ok(val) = reqwest::header::HeaderValue::from_str(token.trim()) {
            headers.insert(TOKEN_HEADER, val);
        }
        let resp = client
            .get(&target)
            .timeout(SUMMARY_TIMEOUT)
            .headers(headers)
            .send()
            .await
            .map_err(|err| {
                let msg = if err.is_timeout() {
                    "拉取远端用量摘要超时".to_owned()
                } else {
                    "无法连接远端只读节点".to_owned()
                };
                ("unreachable", msg)
            })?;
        if resp.status() == reqwest::StatusCode::NOT_FOUND {
            return Err((
                "upgrade_required",
                "远端版本较旧，尚未提供用量摘要接口；升级远端后即可同步总览与洞察".to_owned(),
            ));
        }
        if !resp.status().is_success() {
            let code = resp.status().as_u16();
            let msg = if code == 401 || code == 403 {
                "访问令牌无效或被拒绝".to_owned()
            } else {
                format!("HTTP {code}")
            };
            return Err(("error", msg));
        }
        if resp
            .content_length()
            .is_some_and(|len| len > MAX_SUMMARY_BYTES as u64)
        {
            return Err(("error", "远端摘要体积超过上限".to_owned()));
        }
        let mut bytes = Vec::new();
        let mut resp = resp;
        loop {
            match resp.chunk().await {
                Ok(Some(chunk)) => {
                    if bytes.len().saturating_add(chunk.len()) > MAX_SUMMARY_BYTES {
                        return Err(("error", "远端摘要体积超过上限".to_owned()));
                    }
                    bytes.extend_from_slice(&chunk);
                }
                Ok(None) => break,
                Err(_) => return Err(("unreachable", "读取远端摘要流中断".to_owned())),
            }
        }
        Ok(bytes)
    }

    async fn fetch_peer_health_version(base: &str, token: &str) -> (bool, Option<String>) {
        let Some(val) =
            fetch_peer_json_raw(base, token, "/api/remote/health", Duration::from_secs(5)).await
        else {
            return (false, None);
        };
        let ver = val
            .get("version")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .map(ToOwned::to_owned);
        (true, ver)
    }

    #[allow(clippy::too_many_lines)]
    async fn pull_peer_summary(&self, peer: &SessionPeerEntry, force_refresh: bool) -> bool {
        let device = peer.device.trim();
        if device.is_empty()
            || device.eq_ignore_ascii_case("local")
            || device.eq_ignore_ascii_case("all")
        {
            return false;
        }
        let prev = self
            .summary_states
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(device)
            .cloned()
            .unwrap_or_default();
        if !peer.enabled {
            self.set_summary_state(
                device,
                PeerSummarySyncState {
                    status: "disabled",
                    error: None,
                    consecutive_failures: 0,
                    paused_unreachable: false,
                    ..prev
                },
            );
            return false;
        }
        if !force_refresh && (prev.paused_unreachable || self.tunnels.is_paused_unreachable(device))
        {
            return false;
        }
        let Some(base) = self.resolve_peer_base_url(peer) else {
            let failures = prev.consecutive_failures.saturating_add(1);
            let paused =
                self.tunnels.is_paused_unreachable(device) || failures >= MAX_PEER_AUTO_RETRIES;
            self.set_summary_state(
                device,
                PeerSummarySyncState {
                    status: "unreachable",
                    error: Some(if paused {
                        "多次重连失败，已停止自动重试".to_owned()
                    } else {
                        "SSH 隧道尚未就绪".to_owned()
                    }),
                    consecutive_failures: failures,
                    paused_unreachable: paused,
                    ..prev
                },
            );
            return false;
        };
        let ((health_ok, health_ver), summary_res) = tokio::join!(
            Self::fetch_peer_health_version(&base, &peer.token),
            Self::fetch_peer_summary_bytes(&base, &peer.token, force_refresh),
        );
        let base_state = PeerSummarySyncState {
            remote_version: if health_ok {
                health_ver
            } else {
                prev.remote_version
            },
            health_checked: health_ok || prev.health_checked,
            ..prev
        };
        let bytes = match summary_res {
            Ok(bytes) => bytes,
            Err((status, msg)) => {
                let failures = if status == "unreachable" {
                    base_state.consecutive_failures.saturating_add(1)
                } else {
                    0
                };
                let paused = status == "unreachable" && failures >= MAX_PEER_AUTO_RETRIES;
                self.set_summary_state(
                    device,
                    PeerSummarySyncState {
                        status,
                        error: Some(msg),
                        consecutive_failures: failures,
                        paused_unreachable: paused,
                        ..base_state
                    },
                );
                return false;
            }
        };

        let usage = self.usage.clone();
        let data_dir = self.data_dir.clone();
        let device_owned = device.to_owned();
        let commit = tokio::task::spawn_blocking(move || -> anyhow::Result<bool> {
            let summary = crate::sync::decode_summary(&bytes)?;
            let cache = usage
                .query()
                .peer_cache()
                .ok_or_else(|| anyhow::anyhow!("peer_cache_unavailable"))?;
            cache.upsert_remote_peer(&data_dir, &device_owned, summary)
        })
        .await;

        match commit {
            Ok(Ok(changed)) => {
                self.set_summary_state(
                    device,
                    PeerSummarySyncState {
                        status: "ok",
                        synced_at: Some(Utc::now().to_rfc3339()),
                        error: None,
                        consecutive_failures: 0,
                        paused_unreachable: false,
                        ..base_state
                    },
                );
                changed
            }
            Ok(Err(err)) => {
                self.set_summary_state(
                    device,
                    PeerSummarySyncState {
                        status: "error",
                        error: Some(format!("摘要校验或写入失败：{err}")),
                        ..base_state
                    },
                );
                false
            }
            Err(_) => {
                self.set_summary_state(
                    device,
                    PeerSummarySyncState {
                        status: "error",
                        error: Some("摘要处理任务中断".to_owned()),
                        ..base_state
                    },
                );
                false
            }
        }
    }

    pub(crate) async fn sync_peer_summary_by_name(&self, device: &str) -> Result<bool, String> {
        if self.usage.is_legacy() {
            return Err("read_only".to_owned());
        }
        let app = AppSettings::load_from_dir(&self.data_dir).unwrap_or_default();
        let peer = app
            .sync
            .session_peers
            .into_iter()
            .find(|p| p.device == device.trim())
            .ok_or_else(|| "peer_not_configured".to_owned())?;
        let changed = self.pull_peer_summary(&peer, true).await;
        if changed {
            self.usage.sync_updated();
        }
        Ok(changed)
    }

    pub(crate) async fn sync_all_peer_summaries(&self) -> bool {
        self.sync_all_peer_summaries_with_refresh(false).await
    }

    pub(crate) async fn sync_all_peer_summaries_with_refresh(&self, force_refresh: bool) -> bool {
        let (_, peers) = self.summary_targets();
        self.pull_peer_summaries(peers, force_refresh).await
    }

    fn summary_targets(&self) -> (u64, Vec<SessionPeerEntry>) {
        let Ok(app) = AppSettings::load_from_dir(&self.data_dir) else {
            // An unreadable settings file is not evidence that peers were removed.
            return (15, Vec::new());
        };
        let interval = app.sync.remote_poll_interval_sec;
        if self.usage.is_legacy() {
            return (interval, Vec::new());
        }
        let mut peers = app.sync.session_peers;
        self.retain_peer_summaries(&peers);
        peers.retain(|peer| peer.enabled);
        (interval, peers)
    }

    async fn pull_peer_summaries(&self, peers: Vec<SessionPeerEntry>, force_refresh: bool) -> bool {
        use futures_util::stream::{self, StreamExt};
        if peers.is_empty() {
            return false;
        }
        // Fold rather than short-circuit: every enabled peer must finish its pull.
        let any_changed = stream::iter(peers)
            .map(|peer| async move { self.pull_peer_summary(&peer, force_refresh).await })
            .buffer_unordered(3)
            .fold(false, |any, changed| std::future::ready(any || changed))
            .await;
        if any_changed {
            self.usage.sync_updated();
        }
        any_changed
    }

    #[expect(
        clippy::too_many_lines,
        reason = "Coordinates startup warmup across local extensions, peer quotas, peer extensions, and default sessions."
    )]
    async fn warm_extensions_and_sessions_caches(self: Arc<Self>) {
        let data_dir = self.data_dir.clone();
        let usage = self.usage.clone();
        // 1. Warm local extensions cache incrementally (skips parsing if mtime fingerprint matches).
        if let Some(guard) =
            crate::extensions::cache::try_begin_refresh(format!("local-ext:{}", data_dir.display()))
        {
            let bg_dir = data_dir.clone();
            let bg_usage = usage.clone();
            let _ = tokio::task::spawn_blocking(move || {
                let _guard = guard;
                if let Some(home) = dirs::home_dir() {
                    let authorized_projects =
                        crate::extensions::collect_authorized_projects(&bg_usage, &home);
                    let roots = ExtensionRoots {
                        home,
                        data_dir: bg_dir.clone(),
                        authorized_projects,
                    };
                    let _ = crate::extensions::cache::refresh_local_incremental(
                        &bg_dir,
                        &roots,
                        false,
                        false,
                        scan_with_roots,
                    );
                }
            })
            .await;
        }
        // 2. Warm enabled peers' extensions & default sessions caches in parallel.
        let app = AppSettings::load_from_dir(&data_dir).unwrap_or_default();
        let peers: Vec<_> = app
            .sync
            .session_peers
            .into_iter()
            .filter(|p| p.enabled)
            .collect();
        if peers.is_empty() {
            return;
        }
        let default_sess_qs = "?sortBy=updatedAt&order=desc&limit=2000";
        let default_sess_path = format!("/api/remote/sessions{default_sess_qs}");
        let quota_warm_svc = Arc::clone(&self);
        let quota_warm = async move {
            let fetched = quota_warm_svc.fetch_peer_quotas(false).await;
            if !fetched.is_empty() {
                quota_warm_svc.quota.store_remote_peers(&fetched);
            }
        };
        let peers_warm = futures_util::future::join_all(peers.into_iter().map(|peer| {
            let svc = Arc::clone(&self);
            let dir = data_dir.clone();
            let sess_path = default_sess_path.clone();
            async move {
                let Some(base) = svc.resolve_peer_base_url(&peer) else {
                    return;
                };
                let ext_fut = async {
                    if let Some(guard) = crate::extensions::cache::try_begin_refresh(format!(
                        "peer-ext:{}:{}",
                        dir.display(),
                        peer.device
                    )) {
                        let _guard = guard;
                        if let Some(val) = fetch_peer_json_raw(
                            &base,
                            &peer.token,
                            "/api/remote/extensions",
                            PROXY_TIMEOUT,
                        )
                        .await
                        {
                            crate::extensions::cache::write_peer_extensions(
                                &dir,
                                &peer.device,
                                Arc::new(val),
                            );
                        }
                    }
                };
                let sess_fut = async {
                    let cache_key = format!("{}|{default_sess_qs}", peer.device);
                    if let Some(guard) = crate::extensions::cache::try_begin_refresh(format!(
                        "peer-sess:{}:{}",
                        dir.display(),
                        cache_key
                    )) {
                        let _guard = guard;
                        if let Some(val) =
                            fetch_peer_json_raw(&base, &peer.token, &sess_path, PROXY_TIMEOUT).await
                        {
                            crate::extensions::cache::write_peer_sessions(
                                &dir,
                                &cache_key,
                                Arc::new(val),
                            );
                        }
                    }
                };
                tokio::join!(ext_fut, sess_fut);
            }
        }));
        tokio::join!(quota_warm, peers_warm);
    }

    pub(crate) async fn run_summary_sync(self: Arc<Self>) {
        // Give SSH tunnels a brief moment to establish on startup.
        tokio::select! {
            () = self.shutdown.cancelled() => return,
            () = tokio::time::sleep(Duration::from_millis(2500)) => {},
            () = self.summary_wake.notified() => {},
        }
        self.sync_all_peer_summaries().await;
        // Kick off non-blocking startup warm-up for local & peer extensions/sessions caches.
        tokio::spawn(Arc::clone(&self).warm_extensions_and_sessions_caches());

        // If any tunnel peer was still connecting on cold boot, retry once shortly after.
        let has_unreachable_tunnel = {
            let app = AppSettings::load_from_dir(&self.data_dir).unwrap_or_default();
            let states = self
                .summary_states
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            app.sync.session_peers.iter().any(|p| {
                p.enabled
                    && p.ssh_tunnel.is_some()
                    && states
                        .get(&p.device)
                        .is_none_or(|s| s.status == "unreachable")
            })
        };
        if has_unreachable_tunnel {
            tokio::select! {
                () = self.shutdown.cancelled() => return,
                () = tokio::time::sleep(Duration::from_secs(5)) => {},
                () = self.summary_wake.notified() => {},
            }
            self.sync_all_peer_summaries().await;
        }

        let mut idle_interval = None;
        loop {
            // Re-read the interval after potentially long network pulls, but not
            // when the previous settings read found no enabled peers.
            let poll_sec = idle_interval
                .take()
                .unwrap_or_else(|| {
                    AppSettings::load_from_dir(&self.data_dir)
                        .map_or(15, |a| a.sync.remote_poll_interval_sec)
                })
                .clamp(MIN_REMOTE_POLL_INTERVAL_SEC, MAX_REMOTE_POLL_INTERVAL_SEC);
            if !self
                .wait_for_summary_poll(Duration::from_secs(poll_sec))
                .await
            {
                break;
            }
            let service = Arc::clone(&self);
            let Ok((interval, peers)) =
                tokio::task::spawn_blocking(move || service.summary_targets()).await
            else {
                continue;
            };
            if peers.is_empty() {
                idle_interval = Some(interval);
            } else {
                self.pull_peer_summaries(peers, false).await;
            }
        }
    }

    async fn wait_for_summary_poll(&self, interval: Duration) -> bool {
        use futures_util::FutureExt;

        tokio::select! {
            () = self.shutdown.cancelled() => return false,
            () = tokio::time::sleep(interval) => {},
            () = self.summary_wake.notified() => {
                tokio::select! {
                    () = self.shutdown.cancelled() => return false,
                    () = tokio::time::sleep(Duration::from_millis(150)) => {},
                }
            }
        }
        // Notify stores at most one permit. Absorb a burst only before reading
        // settings; a wake during the read or any network pull must survive.
        let _ = self.summary_wake.notified().now_or_never();
        !self.shutdown.is_cancelled()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn partial_quota_refresh_retains_only_missing_enabled_peers() -> anyhow::Result<()> {
        let card: ProviderQuota = serde_json::from_value(serde_json::json!({
            "provider":"openai", "tool":"codex", "label":"Codex", "available":true,
            "accountKey":"openai:1111222233334444", "windows":[],
            "resetCredits":{"availableCount":3,"observedAt":"2026-12-15T10:00:00Z","detailState":"partial"}
        }))?;
        let mut fetched = vec![("live".to_owned(), Vec::new())];
        let cached =
            ["live", "offline", "removed"].map(|name| (name.to_owned(), vec![card.clone()]));
        retain_missing_peer_quotas(
            &mut fetched,
            &BTreeSet::from(["offline".into()]),
            cached.into(),
        );
        assert_eq!(fetched.len(), 2);
        assert!(fetched[0].1.is_empty());
        assert_eq!(fetched[1].0, "offline");
        let stale = &fetched[1].1[0];
        assert_eq!(stale.reason.as_deref(), Some("stale"));
        assert_eq!(stale.reset_credits.as_ref().unwrap().available_count, 3);
        Ok(())
    }

    fn test_usage(dir: &std::path::Path) -> anyhow::Result<UsageState> {
        let (usage, _worker) = UsageState::initialize(crate::usage::Options {
            data_dir: dir.to_path_buf(),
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
        Ok(usage)
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn remote_node_is_default_off_enforces_token_readonly_and_revocation()
    -> anyhow::Result<()> {
        let dir = tempfile::tempdir()?;
        let usage = test_usage(dir.path())?;
        let quota = QuotaService::new(usage.clone());
        let shutdown = CancellationToken::new();
        let node = RemoteNodeService::new(usage, quota, shutdown.clone());

        // Default OFF
        assert!(node.sync_with_settings().await.unwrap().is_none());
        assert_eq!(node.status_json()["running"], false);

        // Enable + allow_remote_read + rotate token
        AppSettings::update_in_dir(dir.path(), |app| {
            app.sync.session_node.enabled = true;
            app.sync.session_node.allow_remote_read = true;
            app.sync.session_node.bind_host = "127.0.0.1".into();
            app.sync.session_node.port = 0;
            Ok(())
        })?;

        let token = node.rotate_token().await.unwrap();
        let status = node.status_json();
        assert_eq!(status["running"], true);
        let base = status["listenUrl"].as_str().unwrap().to_owned();
        // Status must NEVER echo plaintext token
        assert!(!status.to_string().contains(&token));

        let client = reqwest::Client::builder().no_proxy().build()?;

        // Missing token -> 401
        let r_unauth = client
            .get(format!("{base}/api/remote/health"))
            .send()
            .await?;
        assert_eq!(r_unauth.status(), reqwest::StatusCode::UNAUTHORIZED);

        // Wrong token -> 401
        let r_wrong = client
            .get(format!("{base}/api/remote/health"))
            .header(TOKEN_HEADER, "wrong-token")
            .send()
            .await?;
        assert_eq!(r_wrong.status(), reqwest::StatusCode::UNAUTHORIZED);

        // Non-GET method -> 405 even with valid token
        let r_post = client
            .post(format!("{base}/api/remote/sessions"))
            .header(TOKEN_HEADER, &token)
            .send()
            .await?;
        assert_eq!(r_post.status(), reqwest::StatusCode::METHOD_NOT_ALLOWED);

        // Valid token -> 200 on health, summary, sessions, extensions, quota, quota/samples
        let r_summary = client
            .get(format!("{base}/api/remote/summary"))
            .header(TOKEN_HEADER, &token)
            .send()
            .await?;
        assert_eq!(r_summary.status(), reqwest::StatusCode::OK);
        let summary_bytes = r_summary.bytes().await?;
        assert!(crate::sync::decode_summary(&summary_bytes).is_ok());
        let r_ok = client
            .get(format!("{base}/api/remote/sessions"))
            .header(TOKEN_HEADER, &token)
            .send()
            .await?;
        assert_eq!(r_ok.status(), reqwest::StatusCode::OK);
        let r_quota = client
            .get(format!("{base}/api/remote/quota"))
            .header(TOKEN_HEADER, &token)
            .send()
            .await?;
        assert_eq!(r_quota.status(), reqwest::StatusCode::OK);
        let r_samples = client
            .get(format!("{base}/api/remote/quota/samples?hours=24"))
            .header(TOKEN_HEADER, &token)
            .send()
            .await?;
        assert_eq!(r_samples.status(), reqwest::StatusCode::OK);

        // Remote quota config GET & POST work with valid token
        let r_cfg_get = client
            .get(format!("{base}/api/remote/quota/config"))
            .header(TOKEN_HEADER, &token)
            .send()
            .await?;
        assert_eq!(r_cfg_get.status(), reqwest::StatusCode::OK);
        let cfg_before: Value = r_cfg_get.json().await?;
        assert_eq!(cfg_before["enableAgyCliQuota"], json!(false));

        let r_cfg_post = client
            .post(format!("{base}/api/remote/quota/config"))
            .header(TOKEN_HEADER, &token)
            .json(&json!({ "enableAgyCliQuota": true, "codexQuotaOauth": true }))
            .send()
            .await?;
        assert_eq!(r_cfg_post.status(), reqwest::StatusCode::OK);
        let cfg_after: Value = r_cfg_post.json().await?;
        assert_eq!(cfg_after["enableAgyCliQuota"], json!(true));
        assert_eq!(cfg_after["codexQuotaOauth"], json!(true));
        assert!(cfg_after["quotaTools"].is_array());
        assert!(cfg_after["ompAccounts"].is_array());

        let r_cfg_vis = client
            .post(format!("{base}/api/remote/quota/config"))
            .header(TOKEN_HEADER, &token)
            .json(&json!({
                "hiddenQuotaTools": ["kimi", "unknown-vendor"],
                "hiddenQuotaCards": ["openai:1111222233334444"]
            }))
            .send()
            .await?;
        assert_eq!(r_cfg_vis.status(), reqwest::StatusCode::OK);
        let cfg_vis: Value = r_cfg_vis.json().await?;
        assert_eq!(cfg_vis["hiddenQuotaTools"], json!(["kimi"]));
        assert_eq!(
            cfg_vis["hiddenQuotaCards"],
            json!(["openai:1111222233334444"])
        );

        // Rotate token -> old token immediately rejected with 401
        let token2 = node.rotate_token().await.unwrap();
        assert_ne!(token, token2);
        let base2 = node.status_json()["listenUrl"].as_str().unwrap().to_owned();
        let r_revoked = client
            .get(format!("{base2}/api/remote/health"))
            .header(TOKEN_HEADER, &token)
            .send()
            .await?;
        assert_eq!(r_revoked.status(), reqwest::StatusCode::UNAUTHORIZED);
        let r_new = client
            .get(format!("{base2}/api/remote/health"))
            .header(TOKEN_HEADER, &token2)
            .send()
            .await?;
        assert_eq!(r_new.status(), reqwest::StatusCode::OK);

        // Disable -> listener stops
        AppSettings::update_in_dir(dir.path(), |app| {
            app.sync.session_node.allow_remote_read = false;
            Ok(())
        })?;
        assert!(node.sync_with_settings().await.unwrap().is_none());
        assert_eq!(node.status_json()["running"], false);

        shutdown.cancel();
        Ok(())
    }

    #[tokio::test]
    async fn summary_wakes_coalesce_before_but_not_during_a_pull() -> anyhow::Result<()> {
        use futures_util::FutureExt;

        let dir = tempfile::tempdir()?;
        let usage = test_usage(dir.path())?;
        let quota = QuotaService::new(usage.clone());
        let shutdown = CancellationToken::new();
        let node = RemoteNodeService::new(usage, quota, shutdown.clone());
        let poll = node.wait_for_summary_poll(Duration::from_secs(60));
        tokio::pin!(poll);
        node.wake_summary_sync();
        assert!(futures_util::poll!(&mut poll).is_pending());
        node.wake_summary_sync();
        assert!(poll.await);
        assert!(node.summary_wake.notified().now_or_never().is_none());

        node.wake_summary_sync();
        assert!(node.summary_wake.notified().now_or_never().is_some());
        shutdown.cancel();
        assert!(!node.wait_for_summary_poll(Duration::from_secs(60)).await);
        Ok(())
    }

    #[tokio::test]
    async fn pulling_remote_peer_summary_surfaces_device_in_overview_without_directory_sync()
    -> anyhow::Result<()> {
        let remote_dir = tempfile::tempdir()?;
        let remote_usage = test_usage(remote_dir.path())?;
        let remote_quota = QuotaService::new(remote_usage.clone());
        let remote_shutdown = CancellationToken::new();
        let remote_node =
            RemoteNodeService::new(remote_usage, remote_quota, remote_shutdown.clone());

        AppSettings::update_in_dir(remote_dir.path(), |app| {
            app.sync.session_node.enabled = true;
            app.sync.session_node.allow_remote_read = true;
            app.sync.session_node.bind_host = "127.0.0.1".into();
            app.sync.session_node.port = 0;
            Ok(())
        })?;
        let token = remote_node.rotate_token().await.unwrap();
        let remote_url = remote_node.status_json()["listenUrl"]
            .as_str()
            .unwrap()
            .to_owned();

        let local_dir = tempfile::tempdir()?;
        let local_usage = test_usage(local_dir.path())?;
        let local_quota = QuotaService::new(local_usage.clone());
        let local_shutdown = CancellationToken::new();
        let local_node =
            RemoteNodeService::new(local_usage.clone(), local_quota, local_shutdown.clone());

        // Directory sync stays OFF; configure only a session_peers entry like an SSH-connected device.
        AppSettings::update_in_dir(local_dir.path(), |app| {
            app.sync.enabled = false;
            app.sync.session_peers = vec![SessionPeerEntry {
                device: "xiaoxin".into(),
                base_url: remote_url,
                token,
                enabled: true,
                ssh_tunnel: None,
                ssh_target: None,
            }];
            Ok(())
        })?;

        assert!(local_node.sync_all_peer_summaries().await);
        let status = local_node.status_json();
        assert_eq!(status["peers"][0]["summary"]["status"], "ok");
        assert_eq!(
            status["peers"][0]["remoteVersion"],
            env!("CARGO_PKG_VERSION")
        );
        assert_eq!(status["peers"][0]["updateAvailable"], false);
        assert_eq!(status["outdatedPeerCount"], 0);

        // Verify outdated detection helper for older semver and legacy (no-version) remote nodes.
        let older = PeerSummarySyncState {
            status: "ok",
            synced_at: None,
            error: None,
            remote_version: Some("2.8.0".to_owned()),
            health_checked: true,
            ..PeerSummarySyncState::default()
        };
        assert!(older.update_available("2.8.9"));
        assert!(!older.update_available("2.8.0"));
        let legacy_no_ver = PeerSummarySyncState {
            status: "upgrade_required",
            synced_at: None,
            error: None,
            remote_version: None,
            health_checked: true,
            ..PeerSummarySyncState::default()
        };
        assert!(legacy_no_ver.update_available("2.8.9"));

        // Local Overview/Insights device list must now include "xiaoxin".
        let devices = local_usage.query().devices();
        assert!(
            devices
                .iter()
                .any(|d| d.get("label").and_then(Value::as_str) == Some("xiaoxin")),
            "expected xiaoxin in devices list: {devices:?}"
        );

        // Removing the remote peer and pruning must remove it from devices list too.
        AppSettings::update_in_dir(local_dir.path(), |app| {
            app.sync.session_peers.clear();
            Ok(())
        })?;
        assert!(local_node.prune_removed_remote_summaries());
        let devices_after = local_usage.query().devices();
        assert!(
            !devices_after
                .iter()
                .any(|d| d.get("label").and_then(Value::as_str) == Some("xiaoxin")),
            "expected xiaoxin removed from devices list: {devices_after:?}"
        );

        local_shutdown.cancel();
        remote_shutdown.cancel();
        Ok(())
    }

    #[test]
    fn loopback_host_check_and_encoded_query_rebuilder() {
        assert!(is_loopback_http_url(
            "http://127.0.0.1:4319/api/remote/health"
        ));
        assert!(is_loopback_http_url(
            "http://localhost:4319/api/remote/health"
        ));
        assert!(is_loopback_http_url("http://[::1]:4319/api/remote/health"));
        assert!(is_loopback_http_url(
            "https://LOCALHOST:4319/api/remote/health"
        ));
        assert!(!is_loopback_http_url("http://localhost.example.com/api"));
        assert!(!is_loopback_http_url("http://127.0.0.1.example.com/api"));
        assert!(!is_loopback_http_url("http://192.168.1.10:4319/api"));
        assert!(!is_loopback_http_url("file:///localhost/etc/passwd"));

        let (refresh, qs) =
            rebuild_encoded_query(Some("refresh=1&q=hello+world&path=a%2Fb&tag=c&d"), true);
        assert!(refresh);
        assert_eq!(qs, "?q=hello+world&path=a%2Fb&tag=c&d=");

        let (refresh_kept, qs_kept) = rebuild_encoded_query(Some("session=s1&extra=a%20b"), false);
        assert!(!refresh_kept);
        assert_eq!(qs_kept, "?session=s1&extra=a+b");
    }
}
