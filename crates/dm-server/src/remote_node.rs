//! Independent, default-off read-only `RemoteNode` for cross-device session & extensions browsing.
//!
//! Security boundaries:
//! - Completely decoupled lifecycle & TCP listener from the main loopback dashboard server.
//! - Default OFF (`enabled = false`, `allow_remote_read = false`).
//! - Constant-time token comparison via `ring::constant_time::verify_slices_are_equal`.
//! - Strict read-only GET method + path whitelist (`/api/remote/health`, `/api/remote/sessions`,
//!   `/api/remote/sessions/preview`, `/api/remote/extensions`). Zero remote write routes.
//! - Bounded concurrency (`Semaphore`) and bounded timeout/response size; tokens are never logged.

use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use axum::Json;
use axum::Router;
use axum::extract::{Path, Query, Request, State};
use axum::http::{HeaderMap, Method, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use ring::hmac;
use ring::rand::{SecureRandom, SystemRandom};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::sync::Semaphore;
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use crate::app_settings::{AppSettings, SessionPeerEntry, SshTunnelConfig};
use crate::extensions::{ExtensionRoots, scan_with_roots};
use crate::quota::estimator::QuotaSample;
use crate::quota::{ProviderQuota, QuotaService, SamplesQuery};
use crate::remote_provision::{ProvisionTracker, TunnelManager};
use crate::routes::AppState;
use crate::usage::UsageState;
use crate::usage_query::{SessionPreviewQuery, SessionQuery};

pub const TOKEN_HEADER: &str = "x-dora-session-token";
const MAX_CONCURRENT_REQUESTS: usize = 16;
const PROXY_TIMEOUT: Duration = Duration::from_secs(12);
const MAX_PROXY_BYTES: usize = 8 * 1024 * 1024;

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
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerEntryPatch {
    pub device: String,
    pub base_url: String,
    #[serde(default)]
    pub token: Option<String>,
    #[serde(default)]
    pub ssh_tunnel: Option<SshTunnelConfig>,
}

#[derive(Debug, Deserialize)]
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
        })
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
        if peer.ssh_tunnel.is_some() {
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
        let is_loopback =
            target.starts_with("http://127.0.0.1") || target.starts_with("http://localhost");
        let mut builder = reqwest::Client::builder()
            .timeout(Duration::from_secs(6))
            .redirect(reqwest::redirect::Policy::none());
        if is_loopback {
            builder = builder.no_proxy();
        }
        let client = builder
            .build()
            .map_err(|_| "http_client_error".to_owned())?;
        let mut headers = HeaderMap::new();
        if let Ok(val) = reqwest::header::HeaderValue::from_str(peer.token.trim()) {
            headers.insert(TOKEN_HEADER, val);
        }
        let resp = client
            .get(&target)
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
        let guard = self.lock();
        let listen_addr = guard.running.as_ref().map(|r| r.listen_addr.to_string());
        let peers: Vec<Value> = app
            .sync
            .session_peers
            .iter()
            .map(|p| {
                let tunnel = p
                    .ssh_tunnel
                    .as_ref()
                    .map(|cfg| self.tunnels.status_for(&p.device, cfg));
                json!({
                    "device": p.device,
                    "baseUrl": p.base_url,
                    "hasToken": !p.token.trim().is_empty(),
                    "mode": if p.ssh_tunnel.is_some() { "tunnel" } else { "direct" },
                    "tunnel": tunnel,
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
            "peers": peers,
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

fn remote_router(state: Arc<RemoteAppState>) -> Router {
    Router::new()
        .route("/api/remote/health", get(remote_health))
        .route("/api/remote/sessions", get(remote_sessions))
        .route("/api/remote/sessions/preview", get(remote_session_preview))
        .route("/api/remote/extensions", get(remote_extensions))
        .route("/api/remote/quota", get(remote_quota))
        .route("/api/remote/quota/samples", get(remote_quota_samples))
        .with_state(Arc::clone(&state))
        .layer(middleware::from_fn_with_state(state, remote_auth_guard))
}

async fn remote_auth_guard(
    State(state): State<Arc<RemoteAppState>>,
    request: Request,
    next: Next,
) -> Response {
    // Strictly read-only: reject every non-GET HTTP method.
    if *request.method() != Method::GET {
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

async fn remote_health() -> impl IntoResponse {
    Json(json!({ "ok": true, "mode": "remote-read-only" }))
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

async fn remote_extensions(State(state): State<Arc<RemoteAppState>>) -> Response {
    let data_dir = state.data_dir.clone();
    match tokio::task::spawn_blocking(move || {
        let Some(home) = dirs::home_dir() else {
            return Err("home_unavailable");
        };
        let roots = ExtensionRoots {
            home,
            data_dir,
            authorized_projects: std::collections::BTreeSet::new(),
        };
        let mut inv = scan_with_roots(&roots);
        // Strip local filesystem paths & project configs from remote read responses.
        inv.mcp_servers.retain(|s| s.scope == "global");
        for srv in &mut inv.mcp_servers {
            srv.source_file.clear();
            srv.writable = false;
        }
        for sk in &mut inv.skills {
            sk.path.clear();
            sk.read_only = true;
        }
        inv.authorized_projects.clear();
        Ok(inv)
    })
    .await
    {
        Ok(Ok(inv)) => Json(inv).into_response(),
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
    let providers = if refresh {
        state.quota.current_providers(true).await
    } else {
        state.quota.read_cached_providers().await
    };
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
        let base_url = item.base_url.trim().trim_end_matches('/');
        if item.device.trim().is_empty() || base_url.is_empty() {
            continue;
        }
        let existing_has_tunnel = existing_peers
            .iter()
            .find(|p| p.device == item.device.trim())
            .is_some_and(|p| p.ssh_tunnel.is_some());
        if (item.ssh_tunnel.is_some() || existing_has_tunnel)
            && base_url.starts_with("ssh-tunnel://")
        {
            continue;
        }
        let Ok(parsed) = reqwest::Url::parse(base_url) else {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "invalid_peer_url" })),
            )
                .into_response();
        };
        if !matches!(parsed.scheme(), "http" | "https") {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "invalid_peer_url" })),
            )
                .into_response();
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
            let token = item
                .token
                .as_deref()
                .map(str::trim)
                .filter(|t| !t.is_empty())
                .map_or(existing_token, ToOwned::to_owned);
            next_peers.push(SessionPeerEntry {
                device: device.to_owned(),
                base_url: base_url.to_owned(),
                token,
                ssh_tunnel,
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
    state.remote_node.sync_tunnels();
    Json(state.remote_node.status_json()).into_response()
}

async fn proxy_peer_get(state: &AppState, device: &str, path_and_query: &str) -> Response {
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
    let Some(base) = state.remote_node.resolve_peer_base_url(peer) else {
        return (
            StatusCode::BAD_GATEWAY,
            Json(json!({ "error": "peer_tunnel_unavailable" })),
        )
            .into_response();
    };
    let target = format!("{base}{path_and_query}");
    let is_loopback =
        target.starts_with("http://127.0.0.1") || target.starts_with("http://localhost");
    let mut builder = reqwest::Client::builder()
        .timeout(PROXY_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none());
    if is_loopback {
        builder = builder.no_proxy();
    }
    let Ok(client) = builder.build() else {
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
    let resp = match client.get(&target).headers(headers).send().await {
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
    while let Ok(Some(chunk)) = resp.chunk().await {
        if bytes.len().saturating_add(chunk.len()) > MAX_PROXY_BYTES {
            return (
                StatusCode::BAD_GATEWAY,
                Json(json!({ "error": "peer_response_too_large" })),
            )
                .into_response();
        }
        bytes.extend_from_slice(&chunk);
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

pub async fn peer_sessions_get(
    State(state): State<Arc<AppState>>,
    Path(device): Path<String>,
    request: Request,
) -> Response {
    let qs = request
        .uri()
        .query()
        .map_or_else(String::new, |q| format!("?{q}"));
    proxy_peer_get(&state, &device, &format!("/api/remote/sessions{qs}")).await
}

pub async fn peer_session_preview_get(
    State(state): State<Arc<AppState>>,
    Path(device): Path<String>,
    request: Request,
) -> Response {
    let qs = request
        .uri()
        .query()
        .map_or_else(String::new, |q| format!("?{q}"));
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
) -> Response {
    proxy_peer_get(&state, &device, "/api/remote/extensions").await
}

pub async fn peer_quota_get(
    State(state): State<Arc<AppState>>,
    Path(device): Path<String>,
    request: Request,
) -> Response {
    let qs = request
        .uri()
        .query()
        .map_or_else(String::new, |q| format!("?{q}"));
    proxy_peer_get(&state, &device, &format!("/api/remote/quota{qs}")).await
}

pub async fn peer_quota_samples_get(
    State(state): State<Arc<AppState>>,
    Path(device): Path<String>,
    request: Request,
) -> Response {
    let qs = request
        .uri()
        .query()
        .map_or_else(String::new, |q| format!("?{q}"));
    proxy_peer_get(&state, &device, &format!("/api/remote/quota/samples{qs}")).await
}

async fn fetch_peer_json_raw(
    base_url: &str,
    token: &str,
    path_and_query: &str,
    timeout: Duration,
) -> Option<Value> {
    let target = format!("{}{}", base_url.trim_end_matches('/'), path_and_query);
    let is_loopback =
        target.starts_with("http://127.0.0.1") || target.starts_with("http://localhost");
    let mut builder = reqwest::Client::builder()
        .timeout(timeout)
        .redirect(reqwest::redirect::Policy::none());
    if is_loopback {
        builder = builder.no_proxy();
    }
    let client = builder.build().ok()?;
    let mut headers = HeaderMap::new();
    if let Ok(val) = reqwest::header::HeaderValue::from_str(token.trim()) {
        headers.insert(TOKEN_HEADER, val);
    }
    let mut resp = client.get(&target).headers(headers).send().await.ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let mut bytes = Vec::new();
    while let Ok(Some(chunk)) = resp.chunk().await {
        if bytes.len().saturating_add(chunk.len()) > MAX_PROXY_BYTES {
            return None;
        }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes).ok()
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
            Duration::from_secs(5)
        } else {
            Duration::from_millis(2500)
        };
        let resolved: Vec<(String, String, String)> = peers
            .into_iter()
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
                    p.source = Some("remote-node".to_owned());
                }
                Some((device, providers))
            });
        futures_util::future::join_all(tasks)
            .await
            .into_iter()
            .flatten()
            .collect()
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
            .map(|p| p.device)
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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

        // Valid token -> 200 on health, sessions, extensions, quota, quota/samples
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
}
